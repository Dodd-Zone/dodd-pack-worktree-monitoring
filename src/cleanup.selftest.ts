// What `wt cleanup` never removes (locked in Git, not made by `wt create`, a submodule), that the dry
// run shows the same as the real run, and that long file names or a file in use never leave half a
// folder without a way on. Everything lives in a temp folder made here: its own workspace, records,
// worktree root and repository.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { ledgerFile, recordsFile } from "./records.ts";
import { cleanup, create, type CleanupResult } from "./wt.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-cleanup-")));
const windows = process.platform === "win32";
const home = path.join(tmp, "ws");
const wtRoot = path.join(tmp, "wt");
const remote = path.join(tmp, "remote.git");
const base = path.join(tmp, "app");
const env: NodeJS.ProcessEnv = {
  ...process.env, DODD_HOME: home, DODD_WT_GH: "off", GIT_TERMINAL_PROMPT: "0",
  // No machine or user Git settings: long names must work without core.longpaths being set there.
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmp, "empty.gitconfig"),
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
for (const k of ["DODD_GH_ACCOUNTS", "GH_TOKEN", "JARVIS_HOME"]) delete env[k];

let count = 0;
const test = async (name: string, run: () => void | Promise<void>) => {
  await run();
  process.stdout.write(`ok ${++count}: ${name}\n`);
};
const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const opts = { env };
const make = (slug: string) => create({ repo: "app", slug, noFetch: true }, opts).path;
/** A worktree made without dodd wt, clean and merged like the others. */
const byHand = (dir: string) => { sh(base, "worktree", "add", "-b", `hand/${path.basename(dir)}`, dir, "origin/main"); return dir; };
const record = (rec: object) => fs.appendFileSync(recordsFile(home), `${JSON.stringify({ event: "create", at: new Date().toISOString(), repo: "app", created: new Date().toISOString(), ...rec })}\n`);
const run = (args: { yes?: boolean; all?: boolean } = {}, log?: (line: string) => void) => cleanup({ minAgeDays: 0, ...args }, { ...opts, log });
const same = (a: string, b: string) => path.resolve(a) === path.resolve(b);
const reasons = (r: CleanupResult, dir: string) => r.attention.find((x) => same(x.entry.path, dir))?.reasons.join("; ") ?? "(not kept)";
const removal = (r: CleanupResult, dir: string) => r.removable.find((x) => same(x.entry.path, dir));
/** A file whose full path is far over 260 characters. */
const longFile = (dir: string) => { let deep = dir; while (deep.length < 420) deep = path.join(deep, "a-long-folder-name-".padEnd(40, "x")); return path.join(deep, "file.txt"); };
/** Remove what a test left, also when the code under test is an old version that kept half of it. */
const drop = (...dirs: string[]) => { for (const dir of dirs) { spawnSync("git", ["-C", base, "worktree", "unlock", dir], { env }); fs.rmSync(dir, { recursive: true, force: true }); } sh(base, "worktree", "prune"); };

try {
  put(env.GIT_CONFIG_GLOBAL!, "");
  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }] }));
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot, cleanupMinAgeDays: 0 }));
  put(path.join(home, "profiles", "AA.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app" }] }));
  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env, windowsHide: true });
  sh(tmp, "clone", remote, base);
  sh(base, "checkout", "-b", "main");
  put(path.join(base, ".gitignore"), ".cache\nprivate\n*.local\n");
  put(path.join(base, "README.md"), "one\n");
  sh(base, "add", "-A");
  sh(base, "commit", "-m", "init");
  sh(base, "push", "-u", "origin", "main");

  await test("a locked worktree is never removable, with or without --all, and shows Git's reason", () => {
    const [plain, told, quoted] = ["lock-plain", "lock-told", "lock-quoted"].map(make);
    sh(base, "worktree", "lock", plain);
    sh(base, "worktree", "lock", "--reason", "on the USB drive", told);
    sh(base, "worktree", "lock", "--reason", "first \"line\"\nsecond line, é", quoted);
    for (const args of [{}, { all: true }, { yes: true }, { yes: true, all: true }]) {
      const r = run(args);
      assert.equal(reasons(r, plain), "locked in Git, no reason given");
      assert.equal(reasons(r, told), "locked in Git: on the USB drive");
      assert.equal(reasons(r, quoted), "locked in Git: first \"line\" second line, é");
      assert.equal(r.removable.length, 0);
    }
    drop(plain, told, quoted);
  });

  await test("a lock or a commit that comes after the check stops the removal before anything is touched", () => {
    const [locked, moved] = ["late-lock", "late-commit"].map(make);
    const target = path.join(tmp, "target");
    put(path.join(target, "keep.txt"), "keep\n");
    for (const dir of [locked, moved]) fs.symlinkSync(target, path.join(dir, ".cache"), "junction");
    const r = run({ yes: true }, (line) => {
      if (!line.startsWith("ledger:")) return;
      if (line.includes("late-lock")) sh(base, "worktree", "lock", "--reason", "just now", locked);
      if (line.includes("late-commit")) sh(moved, "commit", "--allow-empty", "-m", "new work");
    });
    assert(removal(r, locked)!.notes.includes("kept: locked in Git since the check: just now"), removal(r, locked)!.notes.join("; "));
    assert(removal(r, moved)!.notes.includes("kept: its branch or commit changed since the check"), removal(r, moved)!.notes.join("; "));
    for (const dir of [locked, moved]) {
      assert.equal(removal(r, dir)!.removed, false);
      assert(fs.existsSync(path.join(dir, ".cache", "keep.txt")), "its links are still there");
    }
    drop(locked, moved);
  });

  await test("only a worktree with its own creation record is removable, --all included", () => {
    const dodd = make("made");
    const hand = byHand(path.join(wtRoot, "app", "by-hand"));
    const outside = byHand(path.join(tmp, "outside"));
    const landed = byHand(path.join(wtRoot, "app", "landed"));
    record({ event: "land", path: landed, created: undefined, pr: "https://github.com/owner/app/pull/1" });
    const foreign = byHand(path.join(wtRoot, "app", "foreign"));
    record({ path: foreign, repo: "other" });
    const reused = byHand(path.join(wtRoot, "app", "reused"));
    record({ path: reused });
    record({ event: "remove", path: reused, created: undefined });
    record({ event: "land", path: reused, created: undefined });
    const newer = byHand(path.join(wtRoot, "app", "newer"));
    record({ path: newer, created: "2026-01-01T00:00:00.000Z" });
    const elsewhere = byHand(path.join(wtRoot, "app", "elsewhere"));
    record({ path: path.join(wtRoot, "app", "somewhere") });
    const expected: [string, string][] = [
      [hand, "no creation record"], [outside, "no creation record"], [landed, "no creation record"], [reused, "no creation record"], [elsewhere, "no creation record"],
      [foreign, "its creation record is for another repository"], [newer, "the folder is newer than its creation record"],
    ];
    for (const args of [{ all: true }, { yes: true, all: true }]) {
      const r = run(args);
      for (const [dir, why] of expected) {
        assert.equal(reasons(r, dir), `not made by dodd wt: ${why}`, dir);
        assert(fs.existsSync(path.join(dir, "README.md")));
      }
      assert.deepEqual(r.removable.map((x) => path.resolve(x.entry.path)), [path.resolve(dodd)]);
    }
    assert(!fs.existsSync(dodd));
    drop(...expected.map(([dir]) => dir));
  });

  await test("records that cannot be read keep every worktree", () => {
    const dir = make("unreadable");
    const file = recordsFile(home);
    fs.renameSync(file, `${file}.away`);
    fs.mkdirSync(file);
    const r = run({ yes: true, all: true });
    fs.rmdirSync(file);
    fs.renameSync(`${file}.away`, file);
    assert.equal(reasons(r, dir), "not made by dodd wt: the creation records cannot be read");
    assert.equal(r.removable.length, 0);
    drop(dir);
  });

  await test("a setup command that is cut off leaves a worktree with its record", () => {
    const profile = path.join(home, "profiles", "AA.yaml");
    const saved = fs.readFileSync(profile, "utf8");
    const seen = path.join(tmp, "seen.jsonl");
    put(path.join(tmp, "setup.mjs"), `import fs from "node:fs"; fs.copyFileSync(process.argv[2], process.argv[3]);`);
    put(profile, stringify({ repos: [{ name: "app", base, remote: "owner/app", setup: `node "${path.join(tmp, "setup.mjs")}" "${recordsFile(home)}" "${seen}"` }] }));
    const dir = make("cut-off");
    put(profile, saved);
    assert(fs.readFileSync(seen, "utf8").includes("cut-off"), "the record is there while the setup command runs");
    drop(dir);
  });

  await test("the dry run lists what the real run removes, with the same reasons", () => {
    const [clean, sub, dirty] = ["same-clean", "same-sub", "same-dirty"].map(make);
    // A submodule on the base branch: Git refuses to remove such a worktree, even a clean and merged one.
    sh(sub, "update-index", "--add", "--cacheinfo", `160000,${sh(base, "rev-parse", "HEAD")},vendored`);
    fs.mkdirSync(path.join(sub, "vendored"));
    sh(sub, "commit", "-m", "vendor");
    sh(sub, "push", "origin", "HEAD:main");
    put(path.join(dirty, "work.txt"), "work\n");
    sh(base, "fetch");
    const hand = byHand(path.join(wtRoot, "app", "same-hand"));
    const view = (r: CleanupResult) => ({
      removable: r.removable.map((x) => [x.entry.path, x.ledger.reason]),
      kept: r.attention.map((x) => [x.entry.path, x.reasons]),
    });
    const dry = run({ all: true });
    const real = run({ yes: true, all: true });
    assert.deepEqual(view(real), view(dry));
    assert.deepEqual(real.removable.map((x) => x.removed), [true], JSON.stringify(real.removable.map((x) => x.notes)));
    assert(!fs.existsSync(clean));
    assert.equal(reasons(dry, sub), "has a submodule: Git does not remove such a worktree");
    drop(sub, dirty, hand);
    sh(base, "push", "--force", "origin", "main"); // the next worktrees start without the submodule
  });

  await test("a worktree with names far over 260 characters is removed completely; an unsaved file there keeps it", () => {
    const [deep, unsaved] = ["long-names", "long-unsaved"].map(make);
    put(longFile(path.join(deep, ".cache")), "ignored\n");
    put(longFile(path.join(unsaved, "work")), "not committed\n");
    const r = run({ yes: true });
    assert.equal(removal(r, deep)?.removed, true, removal(r, deep)?.notes.join("; "));
    assert(!fs.existsSync(deep), "nothing of the folder stays");
    assert.equal(reasons(r, unsaved), "uncommitted (1)");
    assert(fs.existsSync(longFile(path.join(unsaved, "work"))));
    drop(unsaved);
  });

  await test("a new file keeps its worktree when Git's settings hide untracked files", () => {
    const dir = make("hidden-new-file");
    put(path.join(dir, "work.txt"), "work\n");
    sh(base, "config", "status.showUntrackedFiles", "no");
    try {
      assert.equal(sh(dir, "status", "--porcelain").trim(), "", "Git itself says nothing");
      assert.equal(reasons(run({ yes: true, all: true }), dir), "uncommitted (1)");
      assert(fs.existsSync(path.join(dir, "work.txt")));
    } finally { sh(base, "config", "--unset", "status.showUntrackedFiles"); }
    drop(dir);
  });

  await test("a worktree with another worktree or repository in an ignored folder is kept, also one that comes after the check", () => {
    const [outer, late] = ["nest-outer", "nest-late"].map(make);
    const inner = byHand(path.join(outer, ".cache", "agent"));
    sh(base, "worktree", "lock", inner);
    put(path.join(inner, "work.txt"), "work\n");
    const dry = run({ all: true });
    assert.equal(reasons(dry, outer), "another repository or worktree lies inside: .cache/agent");
    const r = run({ yes: true }, (line) => { if (line.includes("nest-late")) sh(late, "init", path.join(late, ".cache", "clone")); });
    assert.equal(reasons(r, outer), reasons(dry, outer));
    assert(fs.existsSync(path.join(inner, "work.txt")));
    assert(removal(r, late)!.notes.includes("kept: another repository or worktree lies inside: .cache/clone"), removal(r, late)!.notes.join("; "));
    assert(fs.existsSync(path.join(late, ".cache", "clone", ".git")));
    drop(inner, outer, late);
  });

  await test("a bare repository in an ignored folder keeps the worktree, also one that comes after the check", () => {
    const [outer, late] = ["bare-outer", "bare-late"].map(make);
    const seeded = (dir: string) => { sh(tmp, "clone", "--bare", base, dir); return sh(dir, "rev-parse", "HEAD"); };
    const inner = path.join(outer, ".cache", "store.git");
    const head = seeded(inner);
    const dry = run({ all: true });
    assert.equal(reasons(dry, outer), "another repository or worktree lies inside: .cache/store.git");
    const r = run({ yes: true }, (line) => { if (line.includes("bare-late")) seeded(path.join(late, ".cache", "late.git")); });
    assert.equal(reasons(r, outer), reasons(dry, outer));
    assert.equal(sh(inner, "rev-parse", "HEAD"), head);
    assert(removal(r, late)!.notes.includes("kept: another repository or worktree lies inside: .cache/late.git"), removal(r, late)!.notes.join("; "));
    assert.equal(sh(path.join(late, ".cache", "late.git"), "rev-parse", "HEAD"), head);
    drop(outer, late);
  });

  await test("a repository, a lock or a file that appears while the links go keeps the worktree, and the note says which links are gone", () => {
    const target = path.join(tmp, "links-target");
    put(path.join(target, "keep.txt"), "keep\n");
    const cases: [string, (dir: string) => void, RegExp][] = [
      ["mid-clone", (dir) => { sh(tmp, "init", path.join(dir, "node_modules", "clone")); }, /^kept: another repository or worktree lies inside: node_modules\/clone \(1 link is already removed: \.cache\)$/],
      ["mid-bare", (dir) => { sh(tmp, "init", "--bare", path.join(dir, "node_modules", "bare")); }, /^kept: another repository or worktree lies inside: node_modules\/bare \(1 link/],
      ["mid-lock", (dir) => { sh(base, "worktree", "lock", dir); }, /^kept: locked in Git since the check, no reason given \(1 link/],
      ["mid-note", (dir) => { put(path.join(dir, "private", "note.md"), "work\n"); }, /^kept: ignored files that would be lost \(1\): private\/note\.md \(1 link/],
    ];
    for (const [slug, appear, note] of cases) {
      const dir = make(slug);
      put(path.join(base, ".git", "info", "exclude"), "node_modules\n");
      fs.symlinkSync(target, path.join(dir, ".cache"), "junction");
      const unlink = fs.unlinkSync;
      fs.unlinkSync = (file) => { unlink(file); if (path.resolve(String(file)) === path.join(dir, ".cache")) appear(dir); };
      let r: CleanupResult;
      try { r = run({ yes: true }); } finally { fs.unlinkSync = unlink; }
      assert.equal(removal(r, dir)?.removed, false, slug);
      assert.match(removal(r, dir)!.notes.at(-1)!, note);
      assert(fs.existsSync(path.join(dir, "README.md")) && fs.existsSync(path.join(target, "keep.txt")), slug);
      drop(dir);
    }
  });

  await test("ignored files, a stash and an unfinished rebase keep the worktree and are named; what tools rebuild does not", () => {
    const [note, local, stash, rebase, rebuilt, copied, edited] = ["ig-note", "ig-local", "ig-stash", "ig-rebase", "ig-rebuilt", "ig-copied", "ig-edited"].map((slug) => {
      const profile = path.join(home, "profiles", "AA.yaml");
      const saved = fs.readFileSync(profile, "utf8");
      put(path.join(base, "env.local"), "KEY=made-up\n");
      put(profile, stringify({ repos: [{ name: "app", base, remote: "owner/app", copy: [{ from: "env.local", to: "env.local" }] }] }));
      try { return make(slug); } finally { put(profile, saved); }
    });
    const profile = path.join(home, "profiles", "AA.yaml");
    const saved = fs.readFileSync(profile, "utf8");
    put(profile, stringify({ repos: [{ name: "app", base, remote: "owner/app", copy: [{ from: "env.local", to: "env.local" }] }] }));
    put(path.join(note, "private", "deep", "plan.md"), "work\n");
    put(path.join(local, "secrets.local"), "KEY=other\n");
    put(path.join(stash, "README.md"), "half done\n");
    sh(stash, "stash", "push", "-m", "later: maybe");
    spawnSync("git", ["-C", rebase, "rebase", "-i", "HEAD"], { env: { ...env, GIT_SEQUENCE_EDITOR: "echo break >" }, windowsHide: true });
    put(path.join(rebuilt, ".cache", "blob.bin"), "cache\n");
    put(path.join(rebuilt, "private", "node_modules", "x.js"), "x\n");
    fs.appendFileSync(path.join(edited, "env.local"), "MORE=1\n");
    const dry = run();
    const r = run({ yes: true });
    put(profile, saved);
    fs.rmSync(path.join(base, "env.local"));
    for (const x of [dry, r]) {
      assert.equal(reasons(x, note), "ignored files that would be lost (1): private/deep/plan.md");
      assert.equal(reasons(x, local), "ignored files that would be lost (1): secrets.local");
      assert.equal(reasons(x, stash), "stashed work from this branch (1): git stash list");
      assert.equal(reasons(x, rebase), "a rebase is not finished");
      assert.equal(reasons(x, edited), "ignored files that would be lost (1): env.local");
      for (const dir of [rebuilt, copied]) assert(removal(x, dir), reasons(x, dir));
    }
    for (const dir of [rebuilt, copied]) assert(!fs.existsSync(dir), removal(r, dir)!.notes.join("; "));
    assert.equal(fs.readFileSync(path.join(note, "private", "deep", "plan.md"), "utf8"), "work\n");
    sh(base, "stash", "drop");
    drop(note, local, stash, rebase, edited);
  });

  await test("a merged pull request does not cover commits made after it: pushed or not, merged or closed, the worktree stays", () => {
    const state = path.join(tmp, "prs.json");
    const fake = path.join(tmp, "fake-gh.mjs");
    put(fake, [
      'import fs from "node:fs";',
      "const a = process.argv.slice(2);",
      `const prs = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));`,
      'if (a[1] === "list") console.log(JSON.stringify(prs.filter((p) => p.head === a[a.indexOf("--head") + 1]).map((p) => ({ baseRefName: "main", ...p }))));',
      'else { const p = prs.find((x) => String(x.number) === a[2]); if (!p?.commits) process.exit(1); console.log(JSON.stringify({ commits: p.commits.map((oid) => ({ oid })) })); }',
    ].join("\n"));
    const work = (dir: string, file: string) => { put(path.join(dir, file), "work\n"); sh(dir, "add", "-A"); sh(dir, "commit", "-m", file); sh(dir, "push", "origin", "HEAD"); return sh(dir, "rev-parse", "HEAD"); };
    const [done, after, closed, moved, mute] = ["pr-done", "pr-after", "pr-closed", "pr-moved", "pr-mute"].map(make);
    const heads = [done, after, closed, moved, mute].map((dir) => work(dir, "first.txt"));
    const unknown = "0".repeat(40);
    put(state, JSON.stringify([
      { number: 1, state: "MERGED", url: "u1", head: "feat/pr-done", headRefOid: heads[0] },
      { number: 2, state: "MERGED", url: "u2", head: "feat/pr-after", headRefOid: heads[1] },
      { number: 3, state: "CLOSED", url: "u3", head: "feat/pr-closed", headRefOid: heads[2] },
      { number: 4, state: "MERGED", url: "u4", head: "feat/pr-moved", headRefOid: unknown, commits: [heads[3], unknown] },
      { number: 5, state: "MERGED", url: "u5", head: "feat/pr-mute", headRefOid: unknown },
    ]));
    const late = [work(after, "second.txt"), work(closed, "second.txt")];
    const r = cleanup({ yes: true, minAgeDays: 0 }, { env: { ...env, DODD_WT_GH: fake } });
    assert.equal(reasons(r, after), "new commits after PR #2 was merged");
    assert.equal(reasons(r, closed), "new commits after PR #3 was closed");
    assert.equal(reasons(r, mute), "can't tell whether PR #5 holds the last commit");
    for (const dir of [done, moved]) assert.equal(removal(r, dir)?.removed, true, reasons(r, dir));
    assert.deepEqual([after, closed].map((dir) => sh(dir, "rev-parse", "HEAD")), late);
    drop(after, closed, mute);
  });

  await test("a new file that comes after the check keeps its worktree when Git's settings hide untracked files", () => {
    const dir = make("late-new-file");
    sh(base, "config", "status.showUntrackedFiles", "no");
    try {
      const r = run({ yes: true }, (line) => { if (line.startsWith("ledger:")) put(path.join(dir, "work.txt"), "work\n"); });
      assert.equal(removal(r, dir)?.removed, false);
      assert(fs.existsSync(path.join(dir, "work.txt")), removal(r, dir)!.notes.join("; "));
    } finally { sh(base, "config", "--unset", "status.showUntrackedFiles"); }
    drop(dir);
  });

  await test("a changed file that Git was told not to show keeps its worktree", () => {
    for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
      const dir = make(`hidden${flag}`);
      sh(dir, "update-index", flag, "README.md");
      put(path.join(dir, "README.md"), "changed\n");
      assert.equal(sh(dir, "status", "--porcelain"), "", "Git itself says nothing");
      assert.equal(reasons(run({ yes: true }), dir), "Git does not show changes in 1 file (skip-worktree or assume-unchanged): README.md");
      assert.equal(fs.readFileSync(path.join(dir, "README.md"), "utf8"), "changed\n");
      drop(dir);
    }
  });

  await test("a repository named in the environment does not answer for the worktree", () => {
    const dir = make("env-git-dir");
    sh(dir, "checkout", "--detach");
    sh(dir, "commit", "--allow-empty", "-m", "only here");
    const r = cleanup({ minAgeDays: 0, yes: true }, { env: { ...env, GIT_DIR: path.join(base, ".git") } });
    assert.match(reasons(r, dir), /unpushed \(1 commit\)/);
    assert(fs.existsSync(dir));
    drop(dir);
  });

  await test("a removal that cannot finish says what stayed and the next command, goes on, and that command works", async () => {
    const [stuck, next] = ["a-stuck", "b-next"].map(make);
    const file = path.join(stuck, ".cache", "in use", "data.txt");
    put(file, "in use\n");
    put(longFile(path.join(stuck, ".cache", "z")), "long\n");
    // Windows: another program has the file open. Elsewhere: no right to delete in that folder.
    const holder = windows ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'Read'); [Console]::WriteLine('ready'); [void][Console]::ReadLine(); $f.Dispose()`], { windowsHide: true }) : null;
    if (holder) await once(holder.stdout, "data"); else fs.chmodSync(path.dirname(file), 0o555);
    let r: CleanupResult;
    try {
      r = run({ yes: true });
    } finally {
      if (holder) { holder.stdin.end("\n"); await once(holder, "close"); } else fs.chmodSync(path.dirname(file), 0o755);
    }
    assert.equal(removal(r, next)?.removed, true, "the run goes on with the next worktree");
    assert.equal(removal(r, stuck)?.removed, false);
    const note = removal(r, stuck)!.notes.at(-1)!;
    // Windows deletes in name order, so there the first file is the one in use. Elsewhere the order is not fixed.
    assert.match(note, windows ? /^git worktree remove failed: .* Git no longer lists the worktree, but \d+ files? stayed in .*, the first is \.cache\/in use\/data\.txt\. / : /^git worktree remove failed: .* Git no longer lists the worktree, but \d+ files? stayed in .*, the first is .+\. /, note);
    assert(!note.includes("\n"), "one line");
    assert(fs.existsSync(file));
    assert(fs.readFileSync(ledgerFile(home), "utf8").includes("a-stuck"), "its undo line was written before the removal");
    const command = / (?:Add --yes to delete it: dodd wt|in PowerShell:|by hand .*: (?=rm )) ?(.*)$/.exec(note)?.[1];
    assert(command, note);
    process.stdout.write(`   ${note.slice(note.indexOf("Close"))}\n`);
    const shell = (line: string) => spawnSync(windows ? "powershell.exe" : "/bin/sh", windows ? ["-NoProfile", "-NonInteractive", "-Command", line] : ["-c", line], { env: { ...env, WT_NODE: process.execPath, WT_CLI: fileURLToPath(new URL("../bin/wt.mjs", import.meta.url)) }, encoding: "utf8", windowsHide: true });
    const done = shell(command.startsWith("cleanup ") ? `& $env:WT_NODE $env:WT_CLI ${command} --yes` : command);
    assert(!fs.existsSync(stuck), `${command}\n${done.stdout}${done.stderr}`);
    // The by-hand command on its own, for names a shell could cut off or change, beside the folder it would then hit.
    const cut = path.join(tmp, "odd", "it's");
    put(path.join(cut, "keep.txt"), "another folder\n");
    const { leftoverNote } = await import("./residual.ts"); // here, so that the tests above also run against older code
    for (const name of ["it's&more", "it's $HOME", ...(windows ? ["%OS%", "x\u2018y\u2019z", "O\u2019Brien", "a !OS! ^b"] : ["it's `id` \"b\"", "back\\slash"])]) {
      const odd = path.join(tmp, "odd", name);
      put(longFile(odd), "long\n");
      const line = / (?:in PowerShell: |by hand .*: (?=rm ))(.*)$/.exec(leftoverNote({ home, env } as Parameters<typeof leftoverNote>[0], odd, "no evidence"))![1];
      const gone = shell(line);
      assert(!fs.existsSync(odd), `${line}\n${gone.stdout}${gone.stderr}`);
      assert(fs.existsSync(path.join(cut, "keep.txt")), "the folder beside it stays");
    }
  });
  process.stdout.write(`cleanup: ${count} checks passed\n`);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${(e as Error).message})`); // never in place of what failed above
  }
}
