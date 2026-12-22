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

function run(cmd: string, args: string[], expected: number): string {
  const result = spawnSync(cmd, args, { env, encoding: "utf8", windowsHide: true, timeout: 60_000 });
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
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", script, ...files], { cwd, windowsHide: true });
  child.stdin.on("error", () => {}); // The holder may fail before reading stdin.
  let stderr = "";
  child.stderr.on("data", (s) => { stderr += String(s); });
  const close = once(child, "close");
  const reader = createInterface({ input: child.stdout });
  try {
    const ready = await Promise.race([once(reader, "line", { signal: AbortSignal.timeout(15_000) }), close]);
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
  const manifest = () => JSON.stringify({ root: ancestor, target: dir, entries: ["", name].map(entry) });
  const helper = fileURLToPath(new URL("./windows/remove-residual.ps1", import.meta.url));
  const args = ["-NoProfile", "-NonInteractive", "-File", helper];
  const stale = manifest();
  fs.renameSync(source, file);
  function refused(input: string, reason: RegExp) {
    const p = spawnSync("powershell.exe", args, { input: input + "\napply\n", encoding: "utf8", windowsHide: true, timeout: 30_000 });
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
  refused(manifest(), /link count/);
  fs.unlinkSync(link);

  put(source, "next version");
  async function applyPinned(writer: () => void, status: number) {
    const child = spawn("powershell.exe", args, { windowsHide: true });
    const close = once(child, "close");
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.on("error", () => {});
    const lines = createInterface({ input: child.stdout });
    try {
      const ready = Promise.race([once(lines, "line", { signal: AbortSignal.timeout(15_000) }), close]);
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
    await handleBoundaryFixture();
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
    wt(0, "create", "app", "fixture", "--no-fetch");
    const residualFiles = [path.join(target, "run", "one.txt"), path.join(target, "run", "two.txt")];
    const release = await holdFixture(residualFiles);
    try {
      const removal = wt(1, "cleanup", "--yes", "--min-age", "0").removable[0];
      assert.equal(removal.removed, false);
      assert(removal.notes.some((line: string) => /Git no longer lists the worktree, but 2 files stayed in .*, the first is run\/one\.txt.* cleanup --recover /.test(line)), JSON.stringify(removal.notes));
      assert.doesNotMatch(git(base, "worktree", "list", "--porcelain"), /\/fixture(?:\n|$)/);
      assert.deepEqual(residualFiles.map((file) => fs.readFileSync(file, "utf8")), ["one\n", "two\n"]);
      assert.equal(recover(0, target).status, "ready");
      assert.match(recover(1, target, "--yes").message, /in use|cannot be moved/);
      assert.deepEqual(residualFiles.map((file) => fs.readFileSync(file, "utf8")), ["one\n", "two\n"]);
      console.log("ok: Git deregistered a real worktree with two locked files, and recovery removed neither while locked");
    } finally {
      await release();
    }
    const leaveDirectory = await holdFixture([], path.dirname(residualFiles[0]));
    try {
      assert.match(recover(1, target, "--yes").message, /in use|cannot be moved/);
      assert.deepEqual(residualFiles.map((file) => fs.readFileSync(file, "utf8")), ["one\n", "two\n"]);
    } finally {
      await leaveDirectory();
    }
    console.log("ok: a separate process with a working directory inside the residual blocks recovery");

    const outside = path.join(tmp, "untouched");
    put(path.join(outside, "sentinel.txt"), "sentinel");
    const ambiguous = path.join(root, "app", "ambiguous");
    fs.mkdirSync(ambiguous);
    assert.match(recover(1, ambiguous, "--yes").message, /no persisted/);
    assert.match(recover(1, outside, "--yes").message, /outside/);
    const alias = path.join(root, "app", "alias");
    fs.symlinkSync(outside, alias, "junction");
    assert.match(recover(1, alias, "--yes").message, /redirected/);
    const newFile = path.join(target, "new.txt");
    put(newFile, "new");
    assert.match(recover(1, target, "--yes").message, /new, changed/);
    assert.equal(fs.readFileSync(newFile, "utf8"), "new");
    fs.unlinkSync(newFile);
    const moved = path.join(root, "app", "moved-fixture");
    fs.renameSync(target, moved);
    fs.mkdirSync(target);
    try {
      assert.match(recover(1, target, "--yes").message, /different filesystem identity/);
      assert(fs.existsSync(target));
    } finally {
      fs.rmdirSync(target);
      fs.renameSync(moved, target);
    }
    const junction = path.join(target, "linked");
    fs.symlinkSync(outside, junction, "junction");
    assert.match(recover(1, target, "--yes").message, /link, redirection/);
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
      assert.match(recover(1, target, "--yes").message, /still registered/);
    } finally {
      put(backlink, originalBacklink);
    }
    assert.deepEqual(residualFiles.map((file) => fs.readFileSync(file, "utf8")), ["one\n", "two\n"]);
    console.log("ok: missing identity, new files, path and junction escapes, registration and live presence block recovery");

    assert.equal(recover(0, target, "--yes").status, "removed");
    assert(!fs.existsSync(target));
    assert.equal(recover(0, target, "--yes").status, "absent");
    assert.equal(git(base, "branch", "--list", "feat/fixture"), "feat/fixture");
    console.log("ok: recovery removes the verified directory after unlock and repeating it is harmless");
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
