// What `wt cleanup` keeps when something is not certain: a folder that may not be read, files in an ignored
// folder with an everyday name, a worktree whose Git answers are about another place, commits that only a log
// knows, and the branch of a pull request that was closed without a merge. Everything lives in a temp folder
// made here: its own workspace, records, worktree root and repositories.
import assert from "node:assert/strict";
import child, { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { scanRows } from "./contract.ts";
import { presenceDir, presenceFile, stateDirOf } from "./core.ts";
import { findLinks, removeLinks } from "./links.ts";
import { normPath } from "./profiles.ts";
import { recordsFile } from "./records.ts";
import { cleanup, create, type CleanupResult } from "./wt.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-keep-")));
const windows = process.platform === "win32";
const home = path.join(tmp, "ws");
const wtRoot = path.join(tmp, "wt");
const remote = path.join(tmp, "remote.git");
const base = path.join(tmp, "app");
const env: NodeJS.ProcessEnv = {
  ...process.env, DODD_HOME: home, DODD_WT_GH: "off", GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmp, "empty.gitconfig"),
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
for (const k of ["DODD_GH_ACCOUNTS", "GH_TOKEN", "JARVIS_HOME"]) delete env[k];

// `node src/keep.selftest.ts <text>` runs only the tests whose name holds the text.
const only = process.argv[2];
let count = 0;
const failed: string[] = [];
const test = async (name: string, run: () => void | Promise<void>) => {
  if (only && !name.includes(only)) return;
  try {
    await run();
    process.stdout.write(`ok ${++count}: ${name}\n`);
  } catch (error) {
    // The next tests still run, so that one run shows every rule that does not hold.
    failed.push(name);
    process.stdout.write(`NOT OK: ${name}\n   ${String((error as Error).message).split("\n").slice(0, 6).join("\n   ")}\n`);
  } finally {
    clear();
  }
};
const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const make = (slug: string) => create({ repo: "app", slug, noFetch: true }, { env }).path;
const run = (args: { yes?: boolean; all?: boolean } = {}, log?: (line: string) => void, more: NodeJS.ProcessEnv = {}) => cleanup({ minAgeDays: 0, ...args }, { env: { ...env, ...more }, log });
const same = (a: string, b: string) => path.resolve(a) === path.resolve(b);
const reasons = (r: CleanupResult, dir: string) => r.attention.find((x) => same(x.entry.path, dir))?.reasons.join("; ") ?? "(not kept)";
const removal = (r: CleanupResult, dir: string) => r.removable.find((x) => same(x.entry.path, dir));
const notes = (r: CleanupResult, dir: string) => removal(r, dir)?.notes.join("\n") ?? "(not removable)";
/** Everything a test left behind goes, whether it passed or not. */
function clear(): void {
  for (const dir of [wtRoot, path.join(tmp, "elsewhere")]) if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  spawnSync("git", ["-C", base, "worktree", "prune"], { env });
  for (const branch of sh(base, "for-each-ref", "--format=%(refname:short)", "refs/heads").split(/\r?\n/)) if (branch !== "main") spawnSync("git", ["-C", base, "branch", "-D", branch], { env });
  spawnSync("git", ["-C", base, "stash", "clear"], { env });
}
/** The dry run and the real run both keep the worktree with this reason, and the file is still there. */
function kept(dir: string, why: string | RegExp, ...files: string[]): void {
  for (const args of [{}, { yes: true }]) {
    const got = reasons(run(args), dir);
    if (typeof why === "string") assert.equal(got, why); else assert.match(got, why);
  }
  for (const file of files) assert(fs.existsSync(file), `${file} is still there`);
}

try {
  put(env.GIT_CONFIG_GLOBAL!, "");
  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }] }));
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot, cleanupMinAgeDays: 0 }));
  put(path.join(home, "profiles", "AA.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app" }] }));
  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env, windowsHide: true });
  sh(tmp, "clone", remote, base);
  sh(base, "checkout", "-b", "main");
  put(path.join(base, ".gitignore"), "private\nmine/*\ndist/\n[Bb]uild/\nnode_modules\n");
  put(path.join(base, "README.md"), "one\n");
  put(path.join(base, "src", "b.txt"), "one\n");
  sh(base, "add", "-A");
  sh(base, "commit", "-m", "init");
  sh(base, "push", "-u", "origin", "main");

  await test("an everyday folder name inside another ignored folder is not taken for a build folder, and its file is named", () => {
    const cases: [string, string][] = [["out", "private/out/plan.md"], ["target", "private/target/plan.md"], ["deep", "private/x/Build/notes.txt"], ["venv", "private/.venv/a.md"], ["star", "mine/out/plan.md"], ["both", "mine/dist/plan.md"]];
    const dirs = cases.map(([slug, file]) => { const dir = make(`name-${slug}`); put(path.join(dir, file), "work\n"); return dir; });
    for (const args of [{}, { yes: true }]) {
      const r = run(args);
      cases.forEach(([, file], i) => assert.equal(reasons(r, dirs[i]!), `ignored files that would be lost (1): ${file}`));
    }
    cases.forEach(([, file], i) => assert(fs.existsSync(path.join(dirs[i]!, file))));
  });

  await test("an ignored build folder goes when the ignore rule names it, and the dry run lists it", () => {
    const dir = make("rebuilt");
    for (const file of ["dist/a.js", "web/dist/b.js", "build/c.o", "node_modules/m/i.js", "private/node_modules/n.js"]) put(path.join(dir, file), "x\n");
    assert.match(notes(run(), dir), /will delete 5 ignored folders that tools can fill again: build \(1 file, newest c\.o of \d{4}-\d\d-\d\d\), dist \(1 file, newest a\.js of [\d-]+\), node_modules, private\/node_modules, web\/dist \(1 file, newest b\.js of [\d-]+\)$/m);
    assert.equal(removal(run({ yes: true }), dir)?.removed, true);
    assert(!fs.existsSync(dir));
  });

  /** More ignore rules, for one test only. */
  const ignoring = (rules: string[], check: () => void) => {
    const file = path.join(base, ".git", "info", "exclude");
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    put(file, `${rules.join("\n")}\n`);
    try { check(); } finally { put(file, before); }
  };

  await test("a document, a .env or a key in a folder that tools fill keeps the worktree and is named, also deep inside", () => ignoring(["out", "coverage", ".venv"], () => {
    const files = ["out/my-report.docx", "build/.env", "dist/web/.env.production", "dist/a/b/notes.md", "coverage/summary.PDF", "out/id_ed25519", "build/server.key", "out/plan.xlsx", ".venv/plan.md"];
    const dirs = files.map((file, i) => { const dir = make(`own-${i}`); put(path.join(dir, file), "work\n"); put(path.join(dir, "dist", "app.js"), "x\n"); return dir; });
    for (const args of [{}, { yes: true }]) {
      const r = run(args);
      files.forEach((file, i) => assert.equal(reasons(r, dirs[i]!), `ignored files that would be lost (1): ${file}`));
    }
    files.forEach((file, i) => assert.equal(fs.readFileSync(path.join(dirs[i]!, file), "utf8"), "work\n"));
  }));

  await test("an ordinary build goes: pictures and data are only counted; copies, packages and what test tools write do not count", () => ignoring([".env", ".venv", ".pytest_cache", "test-results", "playwright-report"], () => {
    const profile = path.join(home, "profiles", "AA.yaml");
    const saved = fs.readFileSync(profile, "utf8");
    put(path.join(base, "private", "env"), "KEY=made-up\n");
    put(profile, stringify({ repos: [{ name: "app", base, remote: "owner/app", copy: [{ from: "private/env", to: ".env" }] }] }));
    try {
      const dir = make("ordinary");
      const files = {
        "dist/app.js": "x\n", "dist/logo.png": "x\n", "dist/data.csv": "x\n", "dist/README.md": "one\n", "dist/.env": "KEY=made-up\n", "dist/node_modules/m/README.md": "a package\n",
        "node_modules/m/README.md": "a package\n", ".venv/pyvenv.cfg": "home = x\n", ".venv/lib/certifi/cacert.pem": "x\n", ".venv/lib/m/README.md": "a package\n",
        ".pytest_cache/README.md": "written by pytest\n", "test-results/a-test/error-context.md": "written by Playwright\n", [`playwright-report/data/${"0a".repeat(20)}.md`]: "written by Playwright\n",
      };
      for (const [file, text] of Object.entries(files)) { put(path.join(dir, file), text); fs.utimesSync(path.join(dir, file), new Date("2026-01-02T12:00:00Z"), new Date("2026-01-02T12:00:00Z")); }
      fs.utimesSync(path.join(dir, "dist", "logo.png"), new Date("2026-01-03T12:00:00Z"), new Date("2026-01-03T12:00:00Z"));
      const dry = notes(run(), dir);
      assert(dry.includes("will delete 6 ignored folders that tools can fill again: "), dry);
      assert(dry.includes("dist (6 files, newest logo.png of 2026-01-03)"), dry);
      assert(/(?:^|[ ,])\.venv(?:,|$)/m.test(dry), dry);
      const r = run({ yes: true });
      assert.equal(removal(r, dir)?.removed, true, reasons(r, dir) + notes(r, dir));
      assert(!fs.existsSync(dir));
      assert.equal(sh(base, "branch", "--list", "feat/ordinary"), "");
    } finally {
      put(profile, saved);
      fs.rmSync(path.join(base, "private"), { recursive: true });
    }
  }));

  await test("a changed copy, and a document saved in a build folder while cleanup runs, keep the worktree", () => {
    const [changed, late] = ["own-changed", "own-late"].map(make) as [string, string];
    put(path.join(changed, "dist", "README.md"), "one, and my notes\n");
    put(path.join(late, "dist", "app.js"), "x\n");
    const r = run({ yes: true }, (line) => { if (line.startsWith("ledger:")) put(path.join(late, "dist", "late.md"), "work\n"); });
    assert.equal(reasons(r, changed), "ignored files that would be lost (1): dist/README.md");
    assert.match(notes(r, late), /^kept: ignored files that would be lost \(1\): dist\/late\.md$/m);
    for (const file of [path.join(changed, "dist", "README.md"), path.join(late, "dist", "late.md")]) assert(fs.existsSync(file));
  });

  await test("a folder that may not be read keeps the whole worktree, and the reason names it", () => {
    const dir = make("closed");
    const src = path.join(dir, "src");
    if (windows) put(path.join(src, "work.txt"), "new\n"); else put(path.join(src, "b.txt"), "changed\n");
    // Windows: no right to list the folder. Elsewhere: it can be listed, but nothing in it can be looked at.
    const who = "*S-1-1-0";
    if (windows) assert.equal(spawnSync("icacls", [src, "/deny", `${who}:(RD)`], { windowsHide: true }).status, 0); else fs.chmodSync(src, 0o444);
    try {
      if (!windows && process.getuid?.() === 0) return; // root may read everything
      assert.equal(sh(dir, "status", "--porcelain"), "", "Git itself calls it clean");
      kept(dir, /^can't be read: .*src/, path.join(dir, "README.md"), path.join(dir, ".git"));
      assert.equal(sh(base, "worktree", "list", "--porcelain").includes("closed"), true);
    } finally {
      if (windows) spawnSync("icacls", [src, "/remove:d", who], { windowsHide: true }); else fs.chmodSync(src, 0o755);
    }
    assert.equal(fs.readFileSync(path.join(src, windows ? "work.txt" : "b.txt"), "utf8"), windows ? "new\n" : "changed\n");
  });

  await test("a worktree whose Git setting points to another folder stays, with its ignored file", () => {
    const dir = make("setting");
    const other = path.join(tmp, "elsewhere", "copy");
    sh(base, "worktree", "add", "--detach", other, "origin/main");
    sh(base, "config", "extensions.worktreeConfig", "true");
    try {
      sh(dir, "config", "--worktree", "core.worktree", other);
      put(path.join(dir, "private", "n.md"), "work\n");
      kept(dir, /^Git's answers are about another folder: .*copy$/, path.join(dir, "private", "n.md"));
    } finally { sh(base, "config", "--unset", "extensions.worktreeConfig"); }
  });

  await test("a worktree whose .git file belongs to a copy of the repository stays with its links", () => {
    const dir = make("copied-main");
    const target = path.join(tmp, "elsewhere", "target");
    put(path.join(target, "keep.txt"), "keep\n");
    fs.symlinkSync(target, path.join(dir, "node_modules"), "junction");
    const copy = path.join(tmp, "elsewhere", "app-copy");
    fs.cpSync(base, copy, { recursive: true });
    const pointer = fs.readFileSync(path.join(dir, ".git"), "utf8").replace(base.replace(/\\/g, "/"), copy.replace(/\\/g, "/"));
    fs.rmSync(path.join(dir, ".git")); // hidden on Windows, where a hidden file cannot be overwritten
    fs.writeFileSync(path.join(dir, ".git"), pointer);
    kept(dir, /^its \.git file belongs to another repository: /, path.join(dir, "node_modules", "keep.txt"));
  });

  await test("another worktree inside keeps the outer one, also when the .git file of the inner one is gone", () => {
    const outer = make("outer");
    const inner = path.join(outer, "dist", "inner");
    sh(base, "worktree", "add", "--detach", inner, "origin/main");
    put(path.join(inner, "work.txt"), "work\n");
    fs.rmSync(path.join(inner, ".git"));
    kept(outer, "another repository or worktree lies inside: dist/inner", path.join(inner, "work.txt"));
  });

  await test("a worktree folder that is itself a link stays, and so does the place it points to", () => {
    const dir = make("moved");
    const place = path.join(tmp, "elsewhere", "moved");
    fs.mkdirSync(path.dirname(place), { recursive: true });
    fs.cpSync(dir, place, { recursive: true });
    fs.rmSync(dir, { recursive: true });
    fs.symlinkSync(place, dir, "junction");
    sh(place, "status"); // Git finds it through the link
    kept(dir, "the worktree's folder is itself a link", path.join(place, "README.md"));
    fs.unlinkSync(dir);
  });

  /** A session's presence record, as the core's hooks write it. */
  const session = (id: string, worktree: string, lastEvent: string, minutesAgo = 0) => {
    const state = stateDirOf(home);
    fs.mkdirSync(presenceDir(state), { recursive: true });
    put(presenceFile(state, id), JSON.stringify({ session: id, worktree, lastEvent, lastSeen: new Date(Date.now() - minutesAgo * 60_000).toISOString() }));
    return presenceFile(state, id);
  };

  await test("a worktree that a live session works in stays, and the scan says so; so does one whose session waits for an answer; one whose session was long gone goes", () => {
    const [busy, below, waits, done, old] = ["use-busy", "use-below", "use-waits", "use-done", "use-old"].map(make) as [string, string, string, string, string];
    const files = [session("session-busy", busy, "tool"), session("session-below", path.join(below, "src"), "prompt"), session("session-waits", waits, "stop", 60), session("session-done", done, "stop", 180), session("session-old", old, "tool", 60 * 48)];
    try {
      const rows = scanRows({ home, env, noPr: true }).rows;
      for (const dir of [busy, below, waits]) {
        kept(dir, "a live session is using it", path.join(dir, "README.md"));
        assert.deepEqual(rows.find((x) => same(x.path, dir))?.cleanup, { eligible: false, reasons: ["a live session is using it"] });
      }
      for (const dir of [done, old]) {
        assert.equal(rows.find((x) => same(x.path, dir))?.cleanup.eligible, true);
        assert(!fs.existsSync(dir), "it went with the first real run");
      }
      fs.rmSync(files[0]!);
      assert.equal(removal(run({ yes: true }), busy)?.removed, true, "it goes once the session is gone");
    } finally { for (const file of files) fs.rmSync(file, { force: true }); }
  });

  await test("a session that starts in a worktree while cleanup runs keeps it with its links", () => {
    const dir = make("use-late");
    const target = path.join(tmp, "elsewhere", "target");
    put(path.join(target, "keep.txt"), "keep\n");
    fs.symlinkSync(target, path.join(dir, "node_modules"), "junction");
    let file = "";
    try {
      const r = run({ yes: true }, (line) => { if (line.startsWith("ledger:")) file = session("session-late", dir, "start"); });
      assert.equal(removal(r, dir)?.removed, false);
      assert.match(notes(r, dir), /^kept: a live session is using it$/m);
      assert(fs.existsSync(path.join(dir, "node_modules", "keep.txt")));
    } finally { fs.rmSync(file, { force: true }); }
  });

  await test("the worktree that cleanup is started in stays, and so does one when a session's record can't be read", () => {
    const dir = make("use-here");
    const before = process.cwd();
    process.chdir(path.join(dir, "src"));
    try { kept(dir, "this command runs in it: run it from another folder", path.join(dir, "README.md")); } finally { process.chdir(before); }
    const file = session("session-broken", dir, "tool");
    fs.writeFileSync(file, "{");
    try { kept(dir, /^can't tell whether a session is using it: .*session-broken\.json can't be read$/, path.join(dir, "README.md")); } finally { fs.rmSync(file); }
    assert.equal(removal(run({ yes: true }), dir)?.removed, true);
  });

  await test("a session that works from another folder keeps the worktree it just pushed or landed, but not from its own cleanup, nor after two hours", () => {
    const [fresh, long] = ["use-target", "use-target-long"].map(make) as [string, string];
    const state = stateDirOf(home);
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    fs.mkdirSync(presenceDir(state), { recursive: true });
    const file = presenceFile(state, "session-target");
    put(file, JSON.stringify({ session: "session-target", worktree: home, lastEvent: "tool", lastSeen: at(0), targets: [{ repo: "owner/app", worktree: fresh, branch: null, at: at(110) }, { repo: "owner/app", worktree: long, branch: null, at: at(130) }] }));
    const own = { CLAUDE_CODE_SESSION_ID: "session-target" };
    try {
      assert.equal(scanRows({ home, env: { ...env, CLAUDE_CODE_SESSION_ID: "" }, noPr: true }).rows.find((x) => same(x.path, fresh))?.cleanup.eligible, false);
      assert(removal(run({}, undefined, own), fresh), "the session that asks for the cleanup is not in its own way");
      for (const args of [{}, { yes: true }]) assert.equal(reasons(run(args, undefined, { CLAUDE_CODE_SESSION_ID: "session-other" }), fresh), "a live session pushed or landed it in the last two hours");
      assert(!fs.existsSync(long), "the one from longer ago went");
    } finally { fs.rmSync(file, { force: true }); }
  });

  await test("a session's record without a usable time counts from when it was written", () => {
    const dir = make("use-no-time");
    const file = session("session-no-time", dir, "tool");
    try {
      for (const lastSeen of [undefined, "soon", Date.now()]) {
        put(file, JSON.stringify({ session: "session-no-time", worktree: dir, lastEvent: "tool", lastSeen }));
        kept(dir, "a live session is using it", path.join(dir, "README.md"));
      }
      const old = new Date(Date.now() - 3 * 3_600_000);
      fs.utimesSync(file, old, old);
      assert.equal(removal(run({ yes: true }), dir)?.removed, true);
    } finally { fs.rmSync(file, { force: true }); }
  });

  await test("a stash that cannot be read keeps the worktree", () => {
    const dir = make("stash");
    put(path.join(dir, "README.md"), "half done\n");
    sh(dir, "stash");
    const log = path.join(base, ".git", "logs", "refs", "stash");
    const text = fs.readFileSync(log, "utf8");
    fs.rmSync(log);
    try {
      assert.equal(sh(dir, "stash", "list"), "", "Git itself says there is none");
      kept(dir, "can't be read: the stash");
    } finally { fs.writeFileSync(log, text); }
    assert.match(reasons(run(), dir), /^stashed work from this branch \(1\)/);
  });

  await test("a commit that only the worktree's own log knows keeps it; an amended or rebased one does not", () => {
    const [lost, usual] = ["log-lost", "log-usual"].map(make) as [string, string];
    sh(lost, "checkout", "--detach");
    put(path.join(lost, "idea.txt"), "work\n");
    sh(lost, "add", "-A");
    sh(lost, "commit", "-m", "idea");
    const idea = sh(lost, "rev-parse", "HEAD");
    sh(lost, "checkout", "feat/log-lost");
    for (const n of ["one", "two"]) { put(path.join(usual, `${n}.txt`), n); sh(usual, "add", "-A"); sh(usual, "commit", "-m", n); }
    sh(usual, "commit", "--amend", "-m", "two again");
    const r = spawnSync("git", ["-C", usual, "rebase", "-i", "origin/main"], { env: { ...env, GIT_SEQUENCE_EDITOR: "sed -i 2s/pick/fixup/" }, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    const before = sh(base, "rev-parse", "origin/main");
    sh(usual, "push", "origin", "HEAD:main");
    try {
      kept(lost, `commits that only this worktree's log knows (1): keep them with git branch <name> ${idea.slice(0, 12)}`);
      assert(!fs.existsSync(usual), "the other one went");
    } finally { sh(base, "push", "--force", "origin", `${before}:refs/heads/main`); }
  });

  /** One commit with these files; its id. */
  const commit = (dir: string, files: Record<string, string>, ...how: string[]) => {
    for (const [name, text] of Object.entries(files)) put(path.join(dir, name), text);
    sh(dir, "add", "-A");
    sh(dir, "commit", "-m", Object.keys(files).join(" "), ...how);
    return sh(dir, "rev-parse", "HEAD");
  };
  /** The worktree goes, and its branch stays with the log that alone knows `ids`: the dry run and the real run both name them. */
  function branchKept(dir: string, ids: string[], more: NodeJS.ProcessEnv = {}): void {
    const branch = `feat/${path.basename(dir)}`;
    const why = `only its log still knows ${ids.length} commit${ids.length === 1 ? "" : "s"} taken off it: ${ids.map((id) => id.slice(0, 12)).join(", ")}. To keep them for good: git -C `;
    const dry = notes(run({}, undefined, more), dir);
    assert(dry.includes(`will keep the local branch ${branch}: ${why}`), dry);
    assert(!dry.includes("will delete local branch"), dry);
    const r = run({ yes: true }, undefined, more);
    assert.equal(removal(r, dir)?.removed, true, notes(r, dir));
    assert(notes(r, dir).includes(`kept the local branch ${branch} (head `) && notes(r, dir).includes(why), notes(r, dir));
    const log = sh(base, "reflog", "show", "--format=%H", `refs/heads/${branch}`);
    for (const id of ids) assert(log.includes(id), "the branch's log still has it");
    sh(base, "branch", "saved", /branch <name> ([0-9a-f]{12})$/m.exec(notes(r, dir))![1]!);
    assert.equal(sh(base, "rev-parse", "saved"), ids[0]);
    sh(base, "branch", "-D", "saved");
  }
  /** Worktree and branch both go. */
  function bothGo(dirs: string[], more: NodeJS.ProcessEnv = {}): void {
    const dry = run({}, undefined, more);
    for (const dir of dirs) assert(!notes(dry, dir).includes("will keep"), `${path.basename(dir)}: ${notes(dry, dir)}`);
    const r = run({ yes: true }, undefined, more);
    for (const dir of dirs) {
      assert.equal(removal(r, dir)?.removed, true, `${path.basename(dir)}: ${notes(r, dir)}`);
      assert.equal(sh(base, "branch", "--list", `feat/${path.basename(dir)}`), "", notes(r, dir));
    }
  }
  const merged = (...slugs: string[]) => {
    const file = path.join(tmp, "merged.json");
    const fake = path.join(tmp, "merged-gh.mjs");
    put(file, JSON.stringify(slugs.map((slug, i) => ({ number: i + 1, state: "MERGED", url: `u${i}`, head: `feat/${slug}`, headRefOid: sh(base, "rev-parse", `feat/${slug}`), baseRefName: "main" }))));
    put(fake, `import fs from "node:fs"; const a = process.argv.slice(2); console.log(JSON.stringify(JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8")).filter((p) => p.head === a[a.indexOf("--head") + 1])));`);
    return { DODD_WT_GH: fake };
  };

  /** Runs with the base branch as it was, whatever the test pushes to it. */
  const onMain = (check: () => void) => {
    const before = sh(base, "rev-parse", "origin/main");
    try { check(); } finally { sh(base, "push", "--force", "origin", `${before}:refs/heads/main`); sh(base, "reset", "--hard", before); }
  };

  await test("commits taken off a branch: after a normal merge the branch stays with its log, and they are named", () => onMain(() => {
    const dir = make("off-merged");
    const idea = commit(dir, { "idea.txt": "work\n" });
    sh(dir, "reset", "--hard", "HEAD~1");
    commit(dir, { "done.txt": "done\n" });
    sh(dir, "push", "origin", "HEAD:main");
    branchKept(dir, [idea]);
  }));

  await test("commits taken off a branch: after a squash merge too", () => {
    const dir = make("off-squash");
    const aside = commit(dir, { "aside.txt": "aside\n" });
    sh(dir, "reset", "--hard", "HEAD~1");
    commit(dir, { "feature.txt": "feature\n" });
    sh(dir, "push", "-u", "origin", "HEAD");
    branchKept(dir, [aside], merged("off-squash"));
  });

  await test("commits taken off a branch: work that one of them took back again counts, too, unless a later commit has it", () => {
    const tried = make("off-tried");
    commit(tried, { "idea.txt": "work\n" });
    sh(tried, "revert", "--no-edit", "HEAD");
    const ids = sh(tried, "log", "--format=%H", "origin/main..HEAD").split("\n");
    sh(tried, "reset", "--hard", "origin/main");
    branchKept(tried, ids);
    // Here the work comes back, and a file of the base was deleted and restored on the way: nothing is lost.
    const next = make("off-tried-back");
    commit(next, { "idea.txt": "work\n" });
    sh(next, "revert", "--no-edit", "HEAD");
    sh(next, "rm", "README.md");
    sh(next, "commit", "-m", "without the readme");
    sh(next, "revert", "--no-edit", "HEAD");
    sh(next, "reset", "--hard", "origin/main");
    commit(next, { "idea.txt": "work\n", "more.txt": "more\n" });
    sh(next, "push", "-u", "origin", "HEAD");
    bothGo([next], merged("off-tried-back"));
  });

  await test("commits taken off a branch: by pointing it somewhere else, and one that was amended before", () => {
    const [forced, amended] = ["off-forced", "off-amended"].map(make) as [string, string];
    const [one, two] = [commit(forced, { "a.txt": "a\n" }), commit(forced, { "b.txt": "b\n" })];
    sh(forced, "checkout", "-B", "feat/off-forced", "origin/main");
    branchKept(forced, [two, one]);
    const again = make("off-amended-2");
    commit(again, { "c.txt": "c\n" });
    const last = commit(again, { "c.txt": "better\n" }, "--amend");
    sh(again, "checkout", "--detach");
    sh(again, "branch", "-f", "feat/off-amended-2", "origin/main");
    sh(again, "checkout", "feat/off-amended-2");
    branchKept(again, [last]);
    assert(!fs.existsSync(amended), "one with nothing taken off went");
  });

  await test("commits taken off a branch: this clone's copy of a branch that is gone on the remote does not hold them, the remote branch does", () => {
    const [gone, there] = ["off-gone", "off-there"].map(make) as [string, string];
    const [away] = [gone, there].map((dir) => { const id = commit(dir, { [`${path.basename(dir)}.txt`]: "pushed\n" }); sh(dir, "push", "-u", "origin", "HEAD"); sh(dir, "reset", "--hard", "origin/main"); return id; });
    sh(remote, "update-ref", "-d", "refs/heads/feat/off-gone");
    assert.equal(sh(base, "rev-parse", "refs/remotes/origin/feat/off-gone"), away, "the copy is still here");
    assert(!notes(run(), there).includes("will keep"), notes(run(), there));
    branchKept(gone, [away!]);
    assert.equal(sh(base, "branch", "--list", "feat/off-there"), "");
  });

  await test("a commit made and taken off while cleanup runs keeps the branch", () => {
    const dir = make("off-late");
    let id = "";
    const r = run({ yes: true }, (line) => { if (line.startsWith("ledger:")) { id = commit(dir, { "late.txt": "late\n" }); sh(dir, "reset", "--hard", "HEAD~1"); } });
    assert.equal(removal(r, dir)?.removed, true, notes(r, dir));
    assert(notes(r, dir).includes(`only its log still knows 1 commit taken off it: ${id.slice(0, 12)}`), notes(r, dir));
    assert.equal(sh(base, "branch", "--list", "--format=%(refname:short)", "feat/off-late"), "feat/off-late");
  });

  await test("ordinary work lets worktree and branch go: amend, rebase, squash by hand, a commit made again, a moved base and a squash merge", () => onMain(() => {
    const [amend, rebase, soft, redo, onto] = ["go-amend", "go-rebase", "go-soft", "go-redo", "go-onto"].map(make) as [string, string, string, string, string];
    for (const dir of [amend, rebase, soft, redo]) for (const n of ["1", "2", "3"]) commit(dir, { [`${path.basename(dir)}-${n}.txt`]: n, [`${path.basename(dir)}.txt`]: n });
    commit(amend, { "go-amend.txt": "better\n" }, "--amend");
    const r = spawnSync("git", ["-C", rebase, "rebase", "-i", "origin/main"], { env: { ...env, GIT_SEQUENCE_EDITOR: "sed -i 2s/pick/fixup/" }, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    sh(soft, "reset", "--soft", "origin/main");
    sh(soft, "commit", "-m", "all in one");
    sh(redo, "reset", "HEAD~1");
    commit(redo, { "more.txt": "one file more\n" });
    // Its work is in the base as one commit, with something else on top; then the branch was put there.
    commit(onto, { "onto.txt": "onto\n" });
    commit(onto, { "onto-2.txt": "onto\n" });
    const work = path.join(tmp, "elsewhere", "github");
    sh(base, "worktree", "add", "--detach", work, "origin/main");
    sh(work, "merge", "--squash", "feat/go-onto");
    sh(work, "commit", "-m", "squash merge");
    commit(work, { "onto.txt": "changed later\n" });
    for (const dir of [amend, rebase, soft, redo]) sh(work, "merge", "--no-ff", "-m", "merge", `feat/${path.basename(dir)}`);
    sh(work, "push", "origin", "HEAD:main");
    sh(base, "merge", "--ff-only", "origin/main"); // `git branch -d` asks the clone's own branch too
    sh(onto, "reset", "--hard", "origin/main");
    bothGo([amend, rebase, soft, redo, onto]);
    // Squash merged on GitHub, after an amend and a forced push.
    const squash = make("go-squash");
    commit(squash, { "s.txt": "one\n" });
    sh(squash, "push", "-u", "origin", "HEAD");
    commit(squash, { "s.txt": "two\n" }, "--amend");
    sh(squash, "push", "--force", "origin", "HEAD");
    bothGo([squash], merged("go-squash"));
  }));

  await test("a real file that takes the place of a link while the links go is not deleted", () => {
    const dir = make("swap");
    const target = path.join(tmp, "elsewhere", "target");
    put(path.join(target, "keep.txt"), "keep\n");
    for (const name of ["a", "b"]) fs.symlinkSync(target, path.join(dir, name), "junction");
    const unlink = fs.unlinkSync;
    let done;
    fs.unlinkSync = (file) => { unlink(file); if (path.basename(String(file)) === "a") { fs.rmSync(path.join(dir, "b")); fs.writeFileSync(path.join(dir, "b"), "work\n"); } };
    try { done = removeLinks(dir, { env }); } finally { fs.unlinkSync = unlink; }
    assert.equal(done.ok, false);
    assert.equal(fs.readFileSync(path.join(dir, "b"), "utf8"), "work\n");
    assert(fs.existsSync(path.join(target, "keep.txt")));
  });

  await test("two names that differ only in case are seen (Windows)", () => {
    const dir = make("case");
    if (!windows) put(path.join(dir, "src", "B.txt"), "work\n");
    const read = fs.readdirSync;
    // Not every Windows volume has case-sensitive folders, so there the second name is made up.
    if (windows) {
      fs.readdirSync = ((at: string, options: { withFileTypes: true }) => {
        const list = read(at, options);
        return path.basename(String(at)) === "src" ? [...list, Object.create(list[0]!, { name: { value: "B.TXT" } })] : list;
      }) as typeof fs.readdirSync;
    }
    try {
      if (!windows && fs.readdirSync(path.join(dir, "src")).length === 1) return; // macOS: one file
      assert.deepEqual(findLinks(dir, { env, platform: "win32" }).twins.map((x) => x.toLowerCase()), ["src/b.txt"]);
      if (windows) assert.match(reasons(run(), dir), /^names that differ only in upper and lower case/);
    } finally { fs.readdirSync = read; }
  });

  await test("a worktree made by hand where a recorded one used to be stays, also right after it", () => {
    const dir = make("again");
    sh(base, "worktree", "remove", dir);
    sh(base, "worktree", "add", "-b", "hand/again", dir, "origin/main");
    kept(dir, "not made by dodd wt: another worktree was made at this path since its creation record", path.join(dir, "README.md"));
    assert.equal(sh(base, "branch", "--list", "hand/again").replace(/^\+ /, ""), "hand/again");
  });

  await test("without a marker, on a disk without creation times, it can't be told who made a worktree: it stays", () => {
    const [none, change] = ["old-none", "old-change"].map((slug) => {
      const dir = path.join(wtRoot, "app", slug);
      sh(base, "worktree", "add", "-b", `feat/${slug}`, dir, "origin/main");
      fs.appendFileSync(recordsFile(home), `${JSON.stringify({ event: "create", at: new Date().toISOString(), repo: "app", path: dir, created: new Date().toISOString() })}\n`);
      return dir;
    }) as [string, string];
    const stat = fs.statSync;
    const files = fs as { statSync: unknown };
    files.statSync = (at: string, options: undefined) => {
      const info = stat(at, options);
      if (info && same(String(at), none)) info.birthtimeMs = 0;
      if (info && same(String(at), change)) info.birthtimeMs = info.ctimeMs;
      return info;
    };
    try {
      for (const dir of [none, change]) kept(dir, "can't tell whether dodd wt made it: it has no marker, and this disk keeps no creation times", path.join(dir, "README.md"));
    } finally { files.statSync = stat; }
    assert(removal(run(), none), "with creation times a worktree from before the marker still counts");
  });

  await test("a local branch goes when GitHub merged exactly its tip, and stays after a close, with another tip or without an answer", () => {
    const state = path.join(tmp, "prs.json");
    const fake = path.join(tmp, "fake-gh.mjs");
    put(fake, `import fs from "node:fs"; const a = process.argv.slice(2); const head = a[a.indexOf("--head") + 1]; if (head === "feat/pr-mute") process.exit(1); console.log(JSON.stringify(JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8")).filter((p) => p.head === head)));`);
    const slugs = ["pr-closed", "pr-same", "pr-behind", "pr-ahead", "pr-mute"];
    const [closed, exact, behind, ahead, mute] = slugs.map(make) as [string, string, string, string, string];
    const work = (dir: string, name: string) => { put(path.join(dir, name), `${path.basename(dir)}\n`); sh(dir, "add", "-A"); sh(dir, "commit", "-m", name); sh(dir, "push", "-u", "origin", "HEAD"); return sh(dir, "rev-parse", "HEAD"); };
    const heads = [closed, exact, behind, ahead, mute].map((dir) => work(dir, "work.txt"));
    // The pull request got one commit more than this clone's branch has, and the other way round.
    const more = work(behind, "more.txt");
    sh(behind, "reset", "--hard", "HEAD~1");
    const newer = work(ahead, "more.txt");
    put(state, JSON.stringify(slugs.map((slug, i) => ({ number: i + 1, state: i ? "MERGED" : "CLOSED", url: `u${i}`, head: `feat/${slug}`, headRefOid: i === 2 ? more : heads[i], baseRefName: "main" }))));
    // Deleted on the remote; this clone has not heard of it, so its remote-tracking branches still hold the commits.
    for (const slug of slugs) sh(remote, "update-ref", "-d", `refs/heads/feat/${slug}`);
    const gh = { DODD_WT_GH: fake };
    const dry = run({}, undefined, gh);
    assert.match(notes(dry, closed), /^will keep the local branch feat\/pr-closed: PR #1 was closed without a merge, but the branch's own commits are not in origin\/main$/m);
    assert.match(notes(dry, exact), /^will delete local branch feat\/pr-same /m);
    const r = run({ yes: true }, undefined, gh);
    for (const dir of [closed, exact, behind]) assert.equal(removal(r, dir)?.removed, true, notes(r, dir));
    assert.match(notes(r, closed), /^kept the local branch feat\/pr-closed \(head [0-9a-f]{12}\): PR #1 was closed without a merge/m);
    assert.match(notes(r, behind), /^kept the local branch feat\/pr-behind .*: PR #3 was merged with another last commit, but/m);
    assert.equal(reasons(r, ahead), "new commits after PR #4 was merged");
    assert.equal(reasons(r, mute), "not merged; PR state unknown");
    assert.deepEqual(["pr-closed", "pr-behind", "pr-ahead", "pr-mute"].map((slug) => sh(base, "rev-parse", `feat/${slug}`)), [heads[0], heads[2], newer, heads[4]]);
    // The merged one is gone, and the command in the note brings it back.
    assert.equal(sh(base, "branch", "--list", "feat/pr-same"), "");
    const back = /^deleted local branch feat\/pr-same .*PR #2 was merged with exactly this commit\. To bring it back: git -C (.+) branch (\S+) ([0-9a-f]{40})$/m.exec(notes(r, exact));
    assert(back, notes(r, exact));
    sh(back[1]!, "branch", back[2]!, back[3]!);
    assert.equal(sh(base, "rev-parse", "feat/pr-same"), heads[1]);
  });

  await test("merged counts only into the base branch: into another one, or without an answer about it, worktree and branch stay; a stack goes once its lower branch is in the base", () => {
    const state = path.join(tmp, "prs.json");
    const fake = path.join(tmp, "fake-gh.mjs");
    put(fake, `import fs from "node:fs"; const a = process.argv.slice(2); if (!a.join().includes("baseRefName")) process.exit(1); console.log(JSON.stringify(JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8")).filter((p) => p.head === a[a.indexOf("--head") + 1])));`);
    const gh = { DODD_WT_GH: fake };
    const slugs = ["into-base", "into-other", "into-unknown", "upper"];
    const dirs = slugs.map(make) as [string, string, string, string];
    const heads = dirs.map((dir) => { put(path.join(dir, `${path.basename(dir)}.txt`), "work\n"); sh(dir, "add", "-A"); sh(dir, "commit", "-m", "work"); sh(dir, "push", "-u", "origin", "HEAD"); return sh(dir, "rev-parse", "HEAD"); });
    const into = ["main", "feat/lower", undefined, "feat/lower"];
    put(state, JSON.stringify(slugs.map((slug, i) => ({ number: i + 1, state: "MERGED", url: `u${i}`, head: `feat/${slug}`, headRefOid: heads[i], baseRefName: into[i] }))));
    const [good, other, unknown, upper] = dirs;
    const r = run({ yes: true }, undefined, gh);
    assert.equal(removal(r, good)?.removed, true, notes(r, good));
    assert.equal(sh(base, "branch", "--list", "feat/into-base"), "");
    assert.equal(reasons(r, other), "PR #2 was merged into feat/lower, not into the base branch");
    assert.equal(reasons(r, unknown), "can't tell which branch PR #3 was merged into");
    assert.equal(reasons(r, upper), "PR #4 was merged into feat/lower, not into the base branch");
    for (const [i, dir] of dirs.entries()) if (i) assert.equal(sh(dir, "rev-parse", `feat/${slugs[i]}`), heads[i]);
    // The lower branch, with the upper one's commits in it, is merged into the base: Git itself then has them there.
    // A squash of the lower branch leaves no such trace (into-other), so that one stays.
    const before = sh(base, "rev-parse", "origin/main");
    const lower = path.join(tmp, "elsewhere", "lower");
    sh(base, "worktree", "add", "-b", "feat/lower", lower, "origin/main");
    sh(lower, "merge", "--no-ff", "-m", "upper into lower", heads[3]!);
    sh(lower, "checkout", "--detach", "origin/main");
    sh(lower, "merge", "--squash", heads[1]!);
    sh(lower, "commit", "-m", "squash of the other stack");
    sh(lower, "merge", "--no-ff", "-m", "lower into main", "feat/lower");
    sh(lower, "push", "origin", "HEAD:main");
    try {
      const later = run({ yes: true }, undefined, gh);
      assert.equal(removal(later, upper)?.removed, true, reasons(later, upper));
      assert.equal(reasons(later, other), "PR #2 was merged into feat/lower, not into the base branch");
      assert.equal(sh(base, "rev-parse", "feat/into-other"), heads[1]);
    } finally { sh(base, "push", "--force", "origin", `${before}:refs/heads/main`); }
  });

  await test("an ignored file saved after the last look at the links is still seen before Git starts", () => {
    const dir = make("last-moment");
    const spawnNow = child.spawnSync;
    let looks = 0;
    child.spawnSync = ((cmd: string, args: string[], options: object) => {
      const r = spawnNow(cmd, args, options);
      if (args.includes("--ignored=matching") && ++looks === 3) put(path.join(dir, "private", "late.md"), "work\n");
      return r;
    }) as typeof child.spawnSync;
    syncBuiltinESMExports();
    let r: CleanupResult;
    try { r = run({ yes: true }); } finally { child.spawnSync = spawnNow; syncBuiltinESMExports(); }
    assert.equal(removal(r, dir)?.removed, false, notes(r, dir));
    assert.match(notes(r, dir), /^kept: ignored files that would be lost \(1\): private\/late\.md/m);
    assert.equal(fs.readFileSync(path.join(dir, "private", "late.md"), "utf8"), "work\n");
  });

  await test("a clone that is not there is named in the result, so --json and the MCP tool name it too", () => {
    const profile = path.join(home, "profiles", "AA.yaml");
    const saved = fs.readFileSync(profile, "utf8");
    put(profile, stringify({ repos: [{ name: "app", base, remote: "owner/app" }, { name: "away", base: path.join(tmp, "away"), remote: "owner/away" }] }));
    try { assert.deepEqual(run().skipped, [{ name: "away", reason: "base clone not found" }]); } finally { put(profile, saved); }
  });

  await test("an ignored or assume-unchanged file whose name is not UTF-8 keeps the worktree (Linux)", () => {
    if (process.platform !== "linux") return; // the other systems have no such names
    const name = Buffer.from([0x63, 0x61, 0x66, 0xe9]); // "caf" and a Latin-1 letter
    const at = (dir: string) => Buffer.concat([Buffer.from(`${dir}/`), name]);
    const ignored = make("latin-ignored");
    fs.mkdirSync(path.join(ignored, "mine"));
    fs.writeFileSync(at(path.join(ignored, "mine")), "only copy\n");
    kept(ignored, /^ignored files that would be lost \(1\): mine\/caf/);
    fs.writeFileSync(at(base), "one\n");
    sh(base, "add", "-A");
    sh(base, "commit", "-m", "a name in Latin-1");
    sh(base, "push", "origin", "main");
    const hidden = make("latin-hidden");
    assert.equal(spawnSync("sh", ["-c", "git update-index --assume-unchanged caf*"], { cwd: hidden, env }).status, 0);
    fs.writeFileSync(at(hidden), "only copy\n");
    kept(hidden, /^Git does not show changes in 1 file /);
    assert.equal(fs.readFileSync(at(hidden), "utf8"), "only copy\n");
  });

  await test("the worktree's own log is read in the reftable format too", () => {
    const work = path.join(tmp, "elsewhere", "reftable");
    const probe = spawnSync("git", ["-c", "core.hooksPath=", "clone", "--ref-format=reftable", remote, work], { env, encoding: "utf8", windowsHide: true });
    if (probe.status !== 0 && /unknown option/.test(probe.stderr)) return; // Git before 2.45
    assert.equal(probe.status, 0, probe.stderr);
    const profile = path.join(home, "profiles", "AA.yaml");
    const saved = fs.readFileSync(profile, "utf8");
    put(profile, stringify({ repos: [{ name: "app", base: work, remote: "owner/app" }] }));
    try {
      const dir = make("own-log");
      sh(dir, "checkout", "--detach");
      put(path.join(dir, "work.txt"), "only copy\n");
      sh(dir, "add", "-A");
      sh(dir, "commit", "-m", "work without a branch");
      sh(dir, "checkout", "feat/own-log");
      kept(dir, /^commits that only this worktree's log knows \(1\): keep them with git branch <name> [0-9a-f]{12}$/);
      const plain = make("no-own-work");
      assert.equal(removal(run({ yes: true }), plain)?.removed, true, "one without such a commit still goes");
    } finally { put(profile, saved); }
  });

  await test("the local base branch, default branch and protected ones outlive a worktree that was on them", () => {
    const profile = path.join(home, "profiles", "AA.yaml");
    const saved = fs.readFileSync(profile, "utf8");
    sh(base, "push", "origin", "main:stage");
    put(profile, stringify({ repos: [{ name: "app", base, remote: "owner/app", baseRef: "origin/stage", protectedBranches: ["release"] }] }));
    sh(base, "checkout", "-b", "parked");
    try {
      const branches = ["main", "stage", "release"];
      const dirs = branches.map((branch) => { const dir = make(`on-${branch}`); sh(dir, "checkout", "-B", branch); return dir; });
      const other = make("other");
      const why = "it is the base branch, the default branch or a protected one";
      const dry = run();
      branches.forEach((branch, i) => assert(notes(dry, dirs[i]!).includes(`will keep the local branch ${branch}: ${why}`), notes(dry, dirs[i]!)));
      const r = run({ yes: true });
      branches.forEach((branch, i) => {
        assert.equal(removal(r, dirs[i]!)?.removed, true);
        assert(notes(r, dirs[i]!).includes(`kept the local branch ${branch}`), notes(r, dirs[i]!));
        assert.equal(sh(base, "branch", "--list", "--format=%(refname:short)", branch), branch);
      });
      assert.match(notes(r, other), /deleted local branch feat\/other/);
    } finally {
      put(profile, saved);
      sh(base, "checkout", "main");
    }
  });

  await test("a file saved while cleanup runs keeps the worktree with its links", () => {
    const dir = make("saved-late");
    const outside = path.join(tmp, "elsewhere", "modules");
    put(path.join(outside, "m.js"), "x\n");
    fs.symlinkSync(outside, path.join(dir, "node_modules"), "junction");
    const r = run({ yes: true }, (line) => { if (line.startsWith("ledger:")) put(path.join(dir, "new.txt"), "new work\n"); });
    assert.equal(removal(r, dir)?.removed, false);
    assert.match(notes(r, dir), /^kept: new or changed files since the check$/m);
    assert(fs.existsSync(path.join(dir, "node_modules", "m.js")), "the link is still there");
    assert.equal(fs.readFileSync(path.join(dir, "new.txt"), "utf8"), "new work\n");
  });

  await test("the undo command works as printed, also with a space in the path", () => {
    const defaults = path.join(home, "profiles", "_defaults.yaml");
    const saved = fs.readFileSync(defaults, "utf8");
    put(defaults, stringify({ wtRoot: path.join(wtRoot, "my wt"), cleanupMinAgeDays: 0 }));
    try {
      const dir = make("undo");
      const done = removal(run({ yes: true }), dir);
      assert.equal(done?.removed, true);
      const [shell, ...args] = windows ? ["powershell.exe", "-NoProfile", "-Command"] : ["sh", "-c"];
      const back = spawnSync(shell!, [...args, done!.ledger.undo], { env, encoding: "utf8", windowsHide: true });
      assert.equal(back.status, 0, back.stderr);
      assert(fs.existsSync(path.join(dir, "README.md")));
    } finally { put(defaults, saved); }
  });

  await test("a worktree whose folder is missing names repair before prune", () => {
    const dir = make("moved-away");
    const away = path.join(tmp, "elsewhere", "moved");
    fs.mkdirSync(path.dirname(away), { recursive: true });
    fs.renameSync(dir, away);
    kept(dir, /^registered but its folder is missing: if you moved it, git worktree repair <new path>; if you deleted it, git worktree prune, /);
    sh(base, "worktree", "repair", away);
    assert(!reasons(run({ all: true }), away).includes("missing"));
  });

  await test("a folder in `copy` is skipped with a warning, and the worktree is made", () => {
    const profile = path.join(home, "profiles", "AA.yaml");
    const saved = fs.readFileSync(profile, "utf8");
    put(profile, stringify({ repos: [{ name: "app", base, remote: "owner/app", copy: [{ from: "src", to: "private/src" }, { from: "README.md", to: "private/readme" }] }] }));
    try {
      const r = create({ repo: "app", slug: "copies", noFetch: true }, { env });
      assert.deepEqual(r.copied.map((c) => c.status), ["not-a-file", "copied"]);
      assert(r.warnings.includes("copy skipped: src is a folder; list the files in it one by one"), r.warnings.join("; "));
    } finally { put(profile, saved); }
  });

  if (windows) {
    const saved = (dir: string) => path.join(home, ".dodd", "wt", "residual", `${createHash("sha256").update(normPath(dir)).digest("hex")}.json`);
    const evidence = (dir: string, pid: number) => put(saved(dir), JSON.stringify({
      version: 1, attempt: "11111111-1111-4111-8111-111111111111", state: "removing", pid, target: dir, root: wtRoot, repo: "app",
      common: base, commonIdentity: "x", admin: base, entries: [{ name: "", directory: true, identity: "x" }],
    }));
    await test("what another running cleanup saved is not deleted, and its worktree is left to it (Windows)", () => {
      const dir = make("two-runs");
      const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { windowsHide: true });
      try {
        evidence(dir, other.pid!);
        const before = fs.readFileSync(saved(dir), "utf8");
        const r = run({ yes: true });
        assert.match(notes(r, dir), /^kept: another cleanup is working on it right now$/m);
        assert.equal(fs.readFileSync(saved(dir), "utf8"), before);
        assert(fs.existsSync(path.join(dir, "README.md")));
      } finally { other.kill(); }
      fs.rmSync(saved(dir));
      assert.equal(removal(run({ yes: true }), dir)?.removed, true);
    });

    await test("when only Git is stopped halfway, the note and the next run name the command, and it finishes the removal (Windows)", async () => {
      const dir = make("git-stopped");
      const spawnNow = child.spawnSync;
      child.spawnSync = ((cmd: string, args: string[], options: object) => {
        if (!args.includes("remove") || !args.includes("worktree")) return spawnNow(cmd, args, options);
        fs.rmSync(path.join(dir, "README.md"));
        return { status: null, signal: "SIGTERM", stdout: "", stderr: "" };
      }) as typeof child.spawnSync;
      syncBuiltinESMExports();
      let r: CleanupResult;
      try { r = run({ yes: true }); } finally { child.spawnSync = spawnNow; syncBuiltinESMExports(); }
      assert.match(notes(r, dir), /^git worktree remove failed and gave no reason\. Git was stopped halfway, .* Add --yes to delete it: dodd wt cleanup --recover /);
      assert.match(reasons(run(), dir), /^uncommitted \(1\); an earlier removal was cut off\. .*--recover /);
      const { recoverCleanup } = await import("./wt.ts");
      const done = await recoverCleanup(dir, true, { env });
      assert.equal(done.status, "removed", done.message);
      assert(!fs.existsSync(dir));
      assert.equal(sh(base, "branch", "--list", "feat/git-stopped").trim(), "feat/git-stopped");
    });

    await test("a new worktree does not inherit what a cut-off cleanup saved for its path (Windows)", () => {
      evidence(path.join(wtRoot, "app", "same-name"), 1);
      const dir = make("same-name");
      assert(!fs.existsSync(saved(dir)));
      put(path.join(dir, "work.txt"), "work\n");
      assert.equal(reasons(run(), dir), "uncommitted (1)");
    });
  }

  process.stdout.write(`keep: ${count} checks passed\n`);
  assert.deepEqual(failed, []);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${(e as Error).message})`); // never in place of what failed above
  }
}
