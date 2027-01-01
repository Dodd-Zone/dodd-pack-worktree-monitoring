import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { presenceFile, presenceDir } from "./core.ts";
import { stringify } from "yaml";

// Three parts that need nothing from each other, so scripts/build.mjs runs them side by side:
// node --import tsx src/residual.selftest.ts [1|2|3]. Without a number all of them run.
const only = process.argv[2];
const runs = (part: string) => !only || only === part;

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-residual-")));
const home = path.join(tmp, "workspace");
const base = path.join(tmp, "base");
const root = path.join(tmp, "root");
const target = path.join(root, "app", "fixture");
const remote = path.join(tmp, "remote.git");
const cli = fileURLToPath(new URL("../bin/wt.mjs", import.meta.url));
const env = {
  ...process.env,
  DODD_HOME: home, DODD_WT_GH: "off",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com",
};

// As long as the cleanup gives its Windows helper. GitHub's Windows machines sometimes take over a minute to start
// PowerShell and compile the helper, and a run that is cut off there leaves it behind with the folder open.
const WAIT = 300_000;
const READY = 120_000;
/** This test's own scripts must run whatever Windows allows: part 2 forbids script files for a moment, on GitHub's machine. */
const BYPASS = ["-ExecutionPolicy", "Bypass"];

function run(cmd: string, args: string[], expected: number): string {
  const result = spawnSync(cmd, args, { env, encoding: "utf8", windowsHide: true, timeout: WAIT });
  assert.ifError(result.error);
  assert.equal(result.status, expected, `${cmd} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}

const git = (dir: string, ...args: string[]) => run("git", ["-C", dir, ...args], 0);
const wt = (expected: number, ...args: string[]) => JSON.parse(run(process.execPath, [cli, ...args, "--json"], expected));
const recover = (expected: number, dir: string, ...args: string[]) => wt(expected, "cleanup", "--recover", dir, ...args);
const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

async function holdFixture(files: string[], cwd?: string) {
  const script = path.join(tmp, "hold-files.ps1");
  put(script, [
    '$ErrorActionPreference = "Stop"',
    '$handles = @()',
    'try {',
    '  foreach ($file in $args) { $handles += [IO.File]::Open($file, "Open", "Read", "Read") }',
    '  [Console]::WriteLine("ready")',
    '  [void][Console]::ReadLine()',
    '} finally { foreach ($handle in $handles) { $handle.Dispose() } }',
  ].join("\n"));
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", ...BYPASS, "-File", script, ...files], { cwd, windowsHide: true });
  child.stdin.on("error", () => {}); // The holder may fail before reading stdin.
  let stderr = "";
  child.stderr.on("data", (s) => { stderr += String(s); });
  const close = once(child, "close");
  const reader = createInterface({ input: child.stdout });
  try {
    const ready = await Promise.race([once(reader, "line", { signal: AbortSignal.timeout(READY) }), close]);
    assert.equal(ready[0], "ready", stderr);
  } catch (error) {
    child.kill();
    await close;
    throw error;
  } finally {
    reader.close();
  }
  return async () => {
    child.stdin.end("\n");
    const [code] = await close;
    assert.equal(code, 0, stderr);
  };
}

/** Cleanup's own call of its helper, only asking for file numbers, with and without what lets a script file run. */
async function helperCalls(more: NodeJS.ProcessEnv = {}) {
  const { helper } = await import("./residual.ts");
  const { host, args, options } = helper();
  const s = fs.lstatSync(tmp, { bigint: true });
  const input = JSON.stringify({ root: path.dirname(tmp), target: tmp, identify: true, entries: [{ name: "", directory: true, identity: [s.dev, s.ino, s.birthtimeNs].join(":") }] }) + "\n";
  const call = (list: string[]) => spawnSync(host, list, { cwd: options.cwd, env: { ...options.env, ...more }, input, encoding: "utf8", windowsHide: true, timeout: WAIT });
  const at = args.indexOf("-ExecutionPolicy");
  return { asCleanup: call(args), without: call(args.filter((_, i) => at < 0 || i < at || i > at + 1)) };
}

/** Windows' standard on PCs, no script files, for one process only: nothing on this machine changes. */
async function scriptsForbiddenFixture() {
  const { asCleanup, without } = await helperCalls({ PSExecutionPolicyPreference: "Restricted" });
  assert.notEqual(without.status, 0, "Windows refuses the script file there");
  assert.equal(asCleanup.status, 0, asCleanup.stderr);
  assert.match(asCleanup.stdout, /^(NTFS|ReFS)/);
  console.log("ok: the helper starts where Windows forbids script files (for that process)");
}

/**
 * Runs `check` while Windows forbids script files for the whole user. That changes the machine, so only on one that
 * GitHub makes for this run and throws away; elsewhere `check` runs as it is.
 */
async function whileForbidden(check: () => void) {
  if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
    console.log("not run here: recovery while the user may not run script files (only on GitHub's own machine)");
    return check();
  }
  // Not with Set-ExecutionPolicy: started from PowerShell 7, as there, Windows PowerShell can't always load it.
  const reg = path.join(process.env.SystemRoot!, "System32", "reg.exe");
  const value = ["HKCU\\Software\\Microsoft\\PowerShell\\1\\ShellIds\\Microsoft.PowerShell", "/v", "ExecutionPolicy"];
  const before = /REG_SZ\s+(\S+)/.exec(spawnSync(reg, ["query", ...value], { encoding: "utf8", windowsHide: true }).stdout)?.[1];
  run(reg, ["add", ...value, "/t", "REG_SZ", "/d", "Restricted", "/f"], 0);
  try {
    assert.notEqual((await helperCalls()).without.status, 0, "the setting works: without the repair Windows refuses the script file");
    check();
    console.log("ok: recovery works while the user may not run script files");
  } finally {
    run(reg, before ? ["add", ...value, "/t", "REG_SZ", "/d", before, "/f"] : ["delete", ...value, "/f"], 0);
  }
}

// Drive the actual helper protocol to place an ordinary writer on each side
// of acquisition deterministically, without adding a test hook to the CLI.
async function handleBoundaryFixture() {
  const ancestor = path.join(tmp, "boundary");
  const dir = path.join(ancestor, "folder");
  const name = "résumé.txt";
  const file = path.join(dir, name);
  const source = path.join(tmp, "writer.txt");
  put(file, "original");
  put(source, "replacement");
  function entry(name: string) {
    const s = fs.lstatSync(path.join(dir, name), { bigint: true });
    const id = [s.dev, s.ino, s.birthtimeNs];
    if (s.isFile()) id.push(s.size, s.mtimeNs, s.ctimeNs);
    return { name, directory: s.isDirectory(), identity: id.join(":") };
  }
  const helper = fileURLToPath(new URL("./windows/remove-residual.ps1", import.meta.url));
  const args = ["-NoProfile", "-NonInteractive", ...BYPASS, "-File", helper];
  let refs = false;
  function manifest(change = (id: string) => id) {
    const body = { root: ancestor, target: dir, entries: ["", name].map(entry) };
    const p = spawnSync("powershell.exe", args, { input: JSON.stringify({ ...body, identify: true }) + "\n", encoding: "utf8", windowsHide: true, timeout: READY });
    const [system, ...ids] = p.stdout.trim().split(/\r?\n/);
    refs = system === "ReFS";
    return JSON.stringify({ ...body, entries: body.entries.map((e, i) => refs ? { ...e, file: change(ids[i]) } : e) });
  }
  const stale = manifest();
  fs.renameSync(source, file);
  function refused(input: string, reason: RegExp) {
    const p = spawnSync("powershell.exe", args, { input: input + "\napply\n", encoding: "utf8", windowsHide: true, timeout: READY });
    assert.ifError(p.error);
    assert.equal(p.status, 1, p.stderr);
    assert.match(p.stderr, reason);
    assert.equal(fs.readFileSync(file, "utf8"), "replacement");
  }
  refused(stale, /different filesystem identity/);
  const nested = manifest();
  const shifted = ancestor + "-shifted";
  fs.renameSync(ancestor, shifted);
  try {
    fs.symlinkSync(shifted, ancestor, "junction");
    try {
      refused(nested, /redirected/);
    } finally {
      fs.unlinkSync(ancestor);
    }
  } finally {
    fs.renameSync(shifted, ancestor);
  }
  const link = path.join(tmp, "second-link");
  fs.linkSync(file, link);
  const linked = JSON.stringify({ root: ancestor, target: dir, entries: ["", name].map(entry) });
  refused(linked, /link count|128-bit file ID/);
  fs.unlinkSync(link);
  // ReFS promises only the 128-bit file ID to be unique, so there a wrong or missing one refuses.
  const wrong = manifest((id) => id.replace(/.$/, (c) => (c === "0" ? "1" : "0")));
  if (refs) {
    refused(wrong, /different file ID/);
    refused(manifest(() => ""), /missing 128-bit file ID/);
    console.log("ok: on ReFS a file with another 128-bit ID survives");
  }

  put(source, "next version");
  async function applyPinned(writer: () => void, status: number) {
    const child = spawn("powershell.exe", args, { windowsHide: true });
    const close = once(child, "close");
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.on("error", () => {});
    const lines = createInterface({ input: child.stdout });
    try {
      const ready = Promise.race([once(lines, "line", { signal: AbortSignal.timeout(READY) }), close]);
      child.stdin.write(manifest() + "\n");
      assert.equal((await ready)[0], "pinned", stderr);
      writer();
      child.stdin.end("apply\n");
      assert.equal((await close)[0], status, stderr);
      if (status === 1) assert.match(stderr, /unexpected directory entry/);
    } finally {
      if (child.exitCode === null) child.kill();
      await close;
      lines.close();
    }
  }
  const late = path.join(dir, "arrived-after-pin");
  await applyPinned(() => put(late, "new"), 1);
  assert.equal(fs.readFileSync(late, "utf8"), "new");
  assert.equal(fs.readFileSync(file, "utf8"), "replacement");
  fs.unlinkSync(late);
  await applyPinned(() => {
    assert.throws(() => fs.renameSync(source, file), { code: /^(EPERM|EACCES|EBUSY)$/ });
    assert.throws(() => fs.renameSync(ancestor, ancestor + "-moved"), { code: /^(EPERM|EACCES|EBUSY)$/ });
  }, 0);
  assert.equal(fs.readFileSync(source, "utf8"), "next version");
  assert(!fs.existsSync(dir));
  assert(fs.existsSync(ancestor));
  console.log("ok: before pin a replacement survives identity refusal, after pin file and ancestor renames are blocked, late and hard-linked files survive");
}

try {
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot: root }));
  put(path.join(home, "profiles", "AA.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app" }] }));
  if (process.platform !== "win32") {
    assert.match(recover(1, target).message, /Windows only/);
    console.log("ok: residual recovery reports its Windows support boundary");
  } else {
    if (runs("1")) {
      await scriptsForbiddenFixture();
      await handleBoundaryFixture();
    }
    fs.mkdirSync(base);
    git(tmp, "init", "--bare", "-b", "main", remote);
    git(base, "init", "-b", "main");
    git(base, "remote", "add", "origin", remote);
    put(path.join(base, "README.md"), "fixture\n");
    put(path.join(base, "run", "one.txt"), "one\n");
    put(path.join(base, "run", "two.txt"), "two\n");
    git(base, "add", ".");
    git(base, "commit", "-m", "fixture");
    git(base, "push", "-u", "origin", "main");
    const outside = path.join(tmp, "untouched");
    put(path.join(outside, "sentinel.txt"), "sentinel");
    if (runs("2")) {
      wt(0, "create", "app", "fixture", "--no-fetch");
      const residualFiles = [path.join(target, "run", "one.txt"), path.join(target, "run", "two.txt")];
      const release = await holdFixture(residualFiles);
      try {
        const removal = wt(1, "cleanup", "--yes", "--min-age", "0").removable[0];
        assert.equal(removal.removed, false);
        assert(removal.notes.some((line: string) => /Git no longer lists the worktree, but 2 files stayed in .*, the first is run\/one\.txt.* cleanup --recover /.test(line)), JSON.stringify(removal.notes));
        assert.doesNotMatch(git(base, "worktree", "list", "--porcelain"), /\/fixture(?:\n|$)/);
        assert.deepEqual(residualFiles.map((file) => fs.readFileSync(file, "utf8")), ["one\n", "two\n"]);
        const ready = recover(0, target);
        assert.equal(ready.status, "ready");
        assert.equal(ready.message, "with --yes this deletes the folder and the 2 files left in it. Every file is as the cleanup left it. The branch feat/fixture stays.");
        assert(!removal.notes.join().includes(" --yes --") && !/--recover .*--yes/.test(removal.notes.join()), "the command does not delete at once");
        assert.match(recover(1, target, "--yes").message, /a program has the folder or a file in it open/);
        assert.deepEqual(residualFiles.map((file) => fs.readFileSync(file, "utf8")), ["one\n", "two\n"]);
        console.log("ok: Git deregistered a real worktree with two locked files, and recovery removed neither while locked");
      } finally {
        await release();
      }
      const leaveDirectory = await holdFixture([], path.dirname(residualFiles[0]));
      try {
        assert.match(recover(1, target, "--yes").message, /a program has the folder or a file in it open/);
        assert.deepEqual(residualFiles.map((file) => fs.readFileSync(file, "utf8")), ["one\n", "two\n"]);
      } finally {
        await leaveDirectory();
      }
      console.log("ok: a separate process with a working directory inside the residual blocks recovery");

      const ambiguous = path.join(root, "app", "ambiguous");
      fs.mkdirSync(ambiguous);
      assert.match(recover(1, ambiguous, "--yes").message, /no cleanup has started/);
      assert.match(recover(1, outside, "--yes").message, /outside/);
      const alias = path.join(root, "app", "alias");
      fs.symlinkSync(outside, alias, "junction");
      assert.match(recover(1, alias, "--yes").message, /is a link/);
      const newFile = path.join(target, "new.txt");
      put(newFile, "new");
      assert.match(recover(1, target, "--yes").message, /new or changed since the cleanup: /);
      assert.equal(fs.readFileSync(newFile, "utf8"), "new");
      fs.unlinkSync(newFile);
      const moved = path.join(root, "app", "moved-fixture");
      fs.renameSync(target, moved);
      fs.mkdirSync(target);
      try {
        assert.match(recover(1, target, "--yes").message, /new or changed since the cleanup: the folder itself/);
        assert(fs.existsSync(target));
      } finally {
        fs.rmdirSync(target);
        fs.renameSync(moved, target);
      }
      const junction = path.join(target, "linked");
      fs.symlinkSync(outside, junction, "junction");
      assert.match(recover(1, target, "--yes").message, /holds a link or a special file: /);
      fs.unlinkSync(junction);
      assert.equal(fs.readFileSync(path.join(outside, "sentinel.txt"), "utf8"), "sentinel");

      const state = path.join(home, ".dodd");
      const session = "session-fixture";
      fs.mkdirSync(presenceDir(state), { recursive: true });
      put(presenceFile(state, session), JSON.stringify({ session, worktree: target, lastEvent: "tool", lastSeen: new Date().toISOString() }));
      assert.match(recover(1, target, "--yes").message, /live session/);
      fs.unlinkSync(presenceFile(state, session));

      const other = path.join(tmp, "other");
      git(base, "worktree", "add", "--detach", other);
      const backlink = path.join(git(other, "rev-parse", "--absolute-git-dir"), "gitdir");
      const originalBacklink = fs.readFileSync(backlink, "utf8");
      put(backlink, path.join(target, ".git").replace(/\\/g, "/") + "\n");
      try {
        assert.match(git(base, "worktree", "list", "--porcelain"), /[\\/]fixture(?:\n|$)/);
        assert.match(recover(1, target, "--yes").message, /still lists it/);
      } finally {
        put(backlink, originalBacklink);
      }
      assert.deepEqual(residualFiles.map((file) => fs.readFileSync(file, "utf8")), ["one\n", "two\n"]);
      console.log("ok: missing identity, new files, path and junction escapes, registration and live presence block recovery");

      await whileForbidden(() => assert.equal(recover(0, target, "--yes").status, "removed"));
      assert(!fs.existsSync(target));
      const saved = path.join(home, ".dodd", "wt", "residual");
      assert.deepEqual(fs.readdirSync(saved), [], "a finished recovery deletes the saved file list");
      assert.equal(recover(0, target, "--yes").status, "absent");
      assert.equal(git(base, "branch", "--list", "feat/fixture"), "feat/fixture");
      console.log("ok: recovery removes the verified directory after unlock and repeating it is harmless");
    }

    if (runs("3")) {
      // What an installed worktree holds: files hard linked to a store outside it, one file under two names,
      // read-only files, a link to a folder, and paths over 260 characters.
      put(path.join(base, ".git", "info", "exclude"), "node_modules\n");
      const full = path.join(root, "app", "full");
      const deps = path.join(full, "node_modules");
      const store = path.join(tmp, "store");
      const deep = path.join(deps, ..."abcdefgh".split("").map((c) => c.repeat(40)), "deep.txt");
      async function leaveBehind() {
        wt(0, "create", "app", "full", "--no-fetch");
        for (const name of ["shared.txt", "read-only.txt"]) {
          put(path.join(store, name), "store\n");
          fs.mkdirSync(deps, { recursive: true });
          fs.linkSync(path.join(store, name), path.join(deps, name));
        }
        fs.linkSync(path.join(store, "shared.txt"), path.join(deps, "again.txt"));
        fs.chmodSync(path.join(store, "read-only.txt"), 0o444);
        put(path.join(deps, "own.txt"), "own\n");
        fs.chmodSync(path.join(deps, "own.txt"), 0o444);
        put(deep, "deep\n");
        run("attrib", ["+r", deps, "/d"], 0);
        fs.symlinkSync(outside, path.join(deps, "folder"), "junction");
        // Git deletes in name order and stops at the first file it cannot delete, so all of these stay.
        const release = await holdFixture(["\\\\?\\" + deep]);
        const removal = wt(1, "cleanup", "--yes", "--min-age", "0").removable[0];
        await release();
        assert.match(removal.notes.at(-1), /but \d+ files stayed in .*deep\.txt.* cleanup --recover /, JSON.stringify(removal.notes));
        assert(!fs.existsSync(path.join(deps, "folder")));
        assert.match(run("attrib", [deps, "/d"], 0), /^\s*R\s/, "a read-only folder is among what stayed");
        for (const name of ["shared.txt", "again.txt", "read-only.txt", "own.txt"]) assert(fs.existsSync(path.join(deps, name)), name);
      }
      const kept = () => {
        for (const name of ["shared.txt", "read-only.txt"]) assert.equal(fs.readFileSync(path.join(store, name), "utf8"), "store\n");
        assert(!(fs.statSync(path.join(store, "read-only.txt")).mode & 0o200), "the other name stays read-only");
        assert.equal(fs.readFileSync(path.join(outside, "sentinel.txt"), "utf8"), "sentinel");
      };
      await leaveBehind();
      const shared = path.join(deps, "shared.txt");
      fs.renameSync(shared, shared + ".old");
      fs.copyFileSync(path.join(store, "shared.txt"), shared);
      fs.unlinkSync(shared + ".old");
      assert.match(recover(1, full, "--yes").message, /new or changed since the cleanup: node_modules\/shared\.txt/, "another file with the same content");
      fs.unlinkSync(shared);
      fs.linkSync(path.join(store, "shared.txt"), shared);
      fs.linkSync(path.join(store, "shared.txt"), path.join(deps, "third.txt"));
      assert.match(recover(1, full, "--yes").message, /got another name/, "a name that was not there before Git's removal");
      fs.unlinkSync(path.join(deps, "third.txt"));
      const readme = path.join(full, "README.md");
      fs.appendFileSync(readme, "more\n");
      assert.match(recover(1, full, "--yes").message, /new or changed since the cleanup: /, "an edit after Git's removal");
      fs.unlinkSync(readme);
      fs.symlinkSync(outside, path.join(deps, "folder"), "junction");
      assert.match(recover(1, full, "--yes").message, /holds a link or a special file: /, "the link is back");
      fs.unlinkSync(path.join(deps, "folder"));
      assert.equal(recover(0, full, "--yes").status, "removed");
      assert(!fs.existsSync(full));
      kept();
      // A run that is cut off while Git deletes: Git ends its own entry last, so it still lists the half worktree.
      const { context, list } = await import("./wt.ts");
      const { findRepo } = await import("./profiles.ts");
      const { markRemoving, prepareResidual } = await import("./residual.ts");
      async function cutOff(slug: string) {
        const dir = path.join(root, "app", slug);
        wt(0, "create", "app", slug, "--no-fetch");
        const c = context({ home, env });
        const entry = list({ noPr: true }, { home, env }).find((e) => path.resolve(e.path) === dir)!;
        const evidence = prepareResidual(c, findRepo(c.profiles, "app"), entry, []);
        const admin = git(dir, "rev-parse", "--absolute-git-dir");
        return { dir, admin, begin: () => markRemoving(c, evidence) };
      }
      const early = await cutOff("early");
      fs.rmSync(path.join(early.dir, "README.md"));
      assert.match(recover(1, early.dir, "--yes").message, /no cleanup has started/, "the removal had not started");
      early.begin();
      git(early.dir, "checkout", "--", "README.md");
      assert.match(recover(1, early.dir, "--yes").message, /new or changed since the cleanup: /, "a file that was written again");

      const half = await cutOff("half");
      half.begin();
      assert.match(recover(1, half.dir, "--yes").message, /nothing is missing/);
      // The .git file goes early: from then on Git itself cannot say anything about the folder.
      fs.rmSync(path.join(half.dir, ".git"));
      fs.rmSync(path.join(half.dir, "README.md"));
      const row = wt(0, "cleanup", "--min-age", "0").attention.find((x: { entry: { path: string } }) => path.resolve(x.entry.path) === half.dir);
      assert.match(row.reasons.join("; "), /its \.git file is missing.*an earlier removal was cut off\. This command shows what would go\. Add --yes to delete it: dodd wt cleanup --recover /);
      const refusedNow = (why: RegExp) => { assert.match(recover(1, half.dir, "--yes").message, why); assert(fs.existsSync(path.join(half.dir, "run", "one.txt"))); };
      git(base, "worktree", "lock", half.dir);
      refusedNow(/locked/);
      git(base, "worktree", "unlock", half.dir);
      const own = ["--git-dir", half.admin, "--work-tree", half.dir];
      run("git", [...own, "rm", "--cached", "-q", "run/two.txt"], 0);
      refusedNow(/staged changes/);
      run("git", [...own, "read-tree", "HEAD"], 0);
      const before = git(base, "rev-parse", "feat/half");
      run("git", [...own, "commit", "--allow-empty", "-q", "-m", "later"], 0);
      refusedNow(/commit changed/);
      git(base, "update-ref", "refs/heads/feat/half", before);
      put(path.join(half.admin, "MERGE_HEAD"), before + "\n");
      refusedNow(/a merge is not finished/);
      fs.rmSync(path.join(half.admin, "MERGE_HEAD"));
      put(path.join(half.dir, "run", "note.txt"), "work\n");
      refusedNow(/new or changed since the cleanup: /);
      fs.rmSync(path.join(half.dir, "run", "note.txt"));
      assert.equal(recover(0, half.dir).status, "ready");
      assert.equal(recover(0, half.dir, "--yes").status, "removed");
      assert(!fs.existsSync(half.dir) && !fs.existsSync(half.admin));
      assert.doesNotMatch(git(base, "worktree", "list", "--porcelain"), /\/half(?:\n|$)/);
      assert.equal(git(base, "rev-parse", "feat/half"), before, "the branch stays");
      console.log("ok: a removal that was cut off is named and can be finished; a lock, a commit, staged or new work since then refuses");
      console.log("ok: hard links, read-only files and long paths are recovered; the other names, and a linked folder, keep their content");
    }
  }
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${(e as Error).message})`); // never in place of what failed above
  }
}
