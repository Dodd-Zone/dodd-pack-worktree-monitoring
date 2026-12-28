// What `wt land` never does (push a shared branch, drop someone's commit, a change made in a merge, or a local file)
// and that landing again in ordinary work goes through: after an amend, a moved base, a merge of the base, and from a
// new clone. Everything lives in a temp folder made here, with a local bare repository as the remote.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { create, land, WtError } from "./wt.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-land-")));
const remote = path.join(tmp, "remote.git");
const mate = path.join(tmp, "mate");
const fakeGh = path.join(tmp, "fake-gh.mjs");
const clean: NodeJS.ProcessEnv = {
  ...process.env, DODD_WT_GH: fakeGh, GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmp, "empty.gitconfig"),
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
for (const k of ["DODD_GH_ACCOUNTS", "GH_TOKEN", "JARVIS_HOME", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]) delete clean[k];

let count = 0;
let failed = 0;
const test = (name: string, run: () => void) => {
  try {
    run();
    process.stdout.write(`ok ${++count}: ${name}\n`);
  } catch (error) {
    failed++;
    process.stdout.write(`FAILED: ${name}\n${(error as Error).stack}\n`);
  }
};
const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = (file: string) => fs.readFileSync(file, "utf8").trim();
const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { env: clean, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (dir: string, file: string, text: string, message = `change ${file}`) => {
  put(path.join(dir, file), text);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-m", message);
};
/** A workspace of its own with one clone of the remote, as on another machine. */
const workspace = (name: string, repo: object = {}) => {
  const home = path.join(tmp, name, "ws");
  const base = path.join(tmp, name, "app");
  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }] }));
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot: path.join(tmp, name, "my wt") }));
  put(path.join(home, "profiles", "AA.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app", ...repo }] }));
  sh(tmp, "clone", remote, base);
  const opts = { env: { ...clean, DODD_HOME: home } };
  return { base, make: (slug: string) => create({ repo: "app", slug }, opts).path, land: (dir: string, log?: (line: string) => void) => land({ path: dir }, { ...opts, log }) };
};
const onRemote = (ref: string) => sh(remote, "log", "--format=%s", ref).split("\n");
const lands = (r: ReturnType<typeof land>) => assert.equal(r.ok, true, r.message);
/** Runs the git command a refusal names, as a person would copy it. */
const follow = (message: string, dir: string) => {
  const args = /git -C (?:'[^']*'|\S+) (.*?)\.(?: |$)/.exec(message)?.[1]?.split(" ");
  assert(args, message);
  sh(dir, ...args);
};

try {
  put(clean.GIT_CONFIG_GLOBAL!, "");
  put(fakeGh, 'const a = process.argv.slice(2); if (a[1] === "list") console.log("[]"); else if (a[1] === "create") console.log("https://github.com/owner/app/pull/1"); else process.exit(1);');
  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env: clean, windowsHide: true });
  sh(tmp, "clone", remote, mate);
  sh(mate, "checkout", "-b", "main");
  put(path.join(mate, ".gitignore"), "*.local\nlocal/\n");
  put(path.join(mate, "settings.cfg"), "team default\n");
  commit(mate, "README.md", "one\n", "init");
  sh(mate, "push", "-u", "origin", "main");
  const app = workspace("one");
  const moveBase = (file: string, text = "x\n") => { commit(mate, file, text); sh(mate, "push", "origin", "main"); };
  /** Someone else's commit on a branch that is already on the remote. */
  const matePushes = (branch: string, file: string) => {
    sh(mate, "fetch", "origin");
    sh(mate, "checkout", "-B", branch, `origin/${branch}`);
    commit(mate, file, "theirs\n", "theirs");
    sh(mate, "push", "origin", branch);
    sh(mate, "checkout", "main");
  };

  test("someone else's commit on the branch is never pushed over, and the named command takes it in", () => {
    const dir = app.make("shared");
    commit(dir, "mine.txt", "1\n", "mine");
    lands(app.land(dir));
    matePushes("feat/shared", "theirs.txt");
    commit(dir, "more.txt", "2\n", "more");
    moveBase("base1.txt");
    const head = sh(dir, "rev-parse", "HEAD");
    const r = app.land(dir);
    assert.equal(r.ok, false);
    assert.match(r.message, /origin\/feat\/shared has 1 commit this branch never had: \w+ theirs \(t\)/);
    assert.equal(sh(dir, "rev-parse", "HEAD"), head, "the branch is as it was");
    assert.deepEqual(onRemote("feat/shared"), ["theirs", "mine", "init"]);
    follow(r.message, dir);
    lands(app.land(dir));
    assert.deepEqual(onRemote("feat/shared").slice(0, 3), ["more", "theirs", "mine"]);
  });

  test("the button Update with rebase on GitHub does not stop the next landing", () => {
    const dir = app.make("button");
    commit(dir, "before.txt", "1\n", "before");
    commit(dir, "button.txt", "1\n", "button");
    lands(app.land(dir));
    moveBase("base-button.txt");
    sh(mate, "fetch", "origin");
    sh(mate, "checkout", "-B", "feat/button", "origin/feat/button");
    sh(mate, "rebase", "--force-rebase", "origin/main");
    sh(mate, "push", "--force", "origin", "feat/button");
    sh(mate, "checkout", "main");
    put(path.join(dir, "button.txt"), "2\n");
    sh(dir, "commit", "-a", "--amend", "--no-edit");
    lands(app.land(dir));
    assert.equal(sh(remote, "show", "feat/button:button.txt"), "2");
  });

  test("a change like mine by someone else still stops it: in another place, or added to my own commit", () => {
    const block = "start\n  one\n  two\n  value: 1\n  three\n  four\nend\n";
    moveBase("twice.txt", block + block);
    const twice = app.make("twice");
    commit(twice, "twice.txt", block.replace("1", "2") + block, "first place");
    lands(app.land(twice));
    sh(mate, "fetch", "origin");
    sh(mate, "checkout", "-B", "feat/twice", "origin/feat/twice");
    commit(mate, "twice.txt", (block + block).replaceAll("1", "2"), "second place");
    sh(mate, "push", "origin", "feat/twice");
    sh(mate, "checkout", "main");
    commit(twice, "more.txt", "1\n", "more");
    assert.match(app.land(twice).message, /1 commit this branch never had: \w+ second place/);

    // The same with my own commit amended: author, date and message stay mine.
    const moved = app.make("moved-place");
    commit(moved, "twice.txt", block.replace("1", "2") + block, "one place");
    lands(app.land(moved));
    sh(mate, "fetch", "origin");
    sh(mate, "checkout", "-B", "feat/moved-place", "origin/feat/moved-place");
    put(path.join(mate, "twice.txt"), block + block.replace("1", "2"));
    sh(mate, "commit", "-a", "--amend", "--no-edit");
    sh(mate, "push", "--force", "origin", "feat/moved-place");
    sh(mate, "checkout", "main");
    commit(moved, "more.txt", "1\n", "more");
    assert.match(app.land(moved).message, /1 commit this branch never had: \w+ one place/);

    // The same with a submodule, which a plain diff does not show here.
    const amended = app.make("amended");
    fs.mkdirSync(path.join(amended, "sub"));
    put(path.join(amended, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub.git\n\tignore = all\n');
    sh(amended, "add", ".gitmodules");
    sh(amended, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
    sh(amended, "commit", "-m", "add sub");
    commit(amended, "text.txt", "1\n", "text");
    lands(app.land(amended));
    sh(mate, "fetch", "origin");
    sh(mate, "checkout", "-B", "feat/amended", "origin/feat/amended");
    sh(mate, "update-index", "--cacheinfo", `160000,${"2".repeat(40)},sub`);
    sh(mate, "commit", "--amend", "--no-edit");
    sh(mate, "push", "--force", "origin", "feat/amended");
    sh(mate, "reset", "--hard");
    sh(mate, "checkout", "main");
    commit(amended, "more.txt", "1\n", "more");
    assert.match(app.land(amended).message, /1 commit this branch never had: \w+ text/);
  });

  test("a commit someone took off the remote branch goes up again with a note, and ordinary landings have none", () => {
    const notes = (dir: string) => { const said: string[] = []; lands(app.land(dir, (line) => said.push(line))); return said.filter((line) => line.startsWith("note:")).join("\n"); };
    const dir = app.make("taken");
    commit(dir, "taken.txt", "1\n", "taken off");
    commit(dir, "stays.txt", "1\n", "stays");
    assert.equal(notes(dir), "");
    const note = /^note: origin\/feat\/taken no longer had \w+ taken off; this landing puts it back$/;
    // Taken off while the rest moves onto the base.
    moveBase("taken-base1.txt");
    sh(mate, "fetch", "origin");
    sh(mate, "checkout", "-B", "feat/taken", "main");
    sh(mate, "cherry-pick", "origin/feat/taken");
    sh(mate, "push", "--force", "origin", "feat/taken");
    assert.match(notes(dir), note);
    // The last commit taken off, nothing moved.
    commit(dir, "last.txt", "1\n", "taken off");
    lands(app.land(dir));
    sh(remote, "update-ref", "refs/heads/feat/taken", "refs/heads/feat/taken^");
    assert.match(notes(dir), note);
    // Taken off because the base has it now: it does not go up again.
    sh(mate, "checkout", "main");
    sh(mate, "fetch", "origin");
    sh(mate, "cherry-pick", "origin/feat/taken");
    sh(mate, "push", "origin", "main");
    sh(remote, "update-ref", "refs/heads/feat/taken", "refs/heads/feat/taken^");
    assert.equal(notes(dir), "");
    // My own amend, a moved base and the button are no reason for a note.
    sh(dir, "commit", "--amend", "-m", "stays, better");
    assert.equal(notes(dir), "");
    moveBase("taken-base2.txt");
    commit(dir, "new.txt", "1\n", "new");
    assert.equal(notes(dir), "");
    moveBase("taken-base3.txt");
    sh(mate, "fetch", "origin");
    sh(mate, "checkout", "-B", "feat/taken", "origin/feat/taken");
    sh(mate, "rebase", "--force-rebase", "origin/main");
    sh(mate, "push", "--force", "origin", "feat/taken");
    sh(mate, "checkout", "main");
    commit(dir, "newer.txt", "1\n", "newer");
    assert.equal(notes(dir), "");
  });

  test("a branch of the same name with other work is never pushed over", () => {
    sh(mate, "checkout", "-b", "feat/login", "main");
    commit(mate, "login.txt", "theirs\n", "their login");
    sh(mate, "push", "origin", "feat/login");
    sh(mate, "checkout", "main");
    const dir = app.make("login");
    commit(dir, "mine.txt", "mine\n", "my login");
    const r = app.land(dir);
    assert.equal(r.ok, false);
    assert.match(r.message, /has 1 commit this branch never had: \w+ their login/);
    assert.equal(onRemote("feat/login")[0], "their login");
    sh(dir, "branch", "-m", "feat/login-2");
    lands(app.land(dir));
  });

  test("landing again goes through: amended, squashed, with a moved base, and with the base merged on the remote", () => {
    const dir = app.make("again");
    commit(dir, "a.txt", "1\n", "a");
    lands(app.land(dir));
    lands(app.land(dir));
    put(path.join(dir, "a.txt"), "2\n");
    sh(dir, "commit", "-a", "--amend", "-m", "a, better");
    lands(app.land(dir));
    moveBase("base2.txt");
    commit(dir, "b.txt", "1\n", "b");
    lands(app.land(dir));
    sh(dir, "reset", "--soft", "HEAD~2");
    sh(dir, "commit", "-m", "a and b");
    lands(app.land(dir));
    assert.equal(onRemote("feat/again")[0], "a and b");
    // What the button "Update branch" on the pull request does.
    moveBase("base3.txt");
    sh(mate, "fetch", "origin");
    sh(mate, "checkout", "-B", "feat/again", "origin/feat/again");
    sh(mate, "merge", "--no-ff", "-m", "Merge main", "main");
    sh(mate, "push", "origin", "feat/again");
    sh(mate, "checkout", "main");
    commit(dir, "c.txt", "1\n", "c");
    lands(app.land(dir));
    assert.deepEqual(onRemote("feat/again").slice(0, 3), ["c", "a and b", "change base3.txt"]);
    // The branch was deleted on the remote, as after a merge.
    sh(remote, "update-ref", "-d", "refs/heads/feat/again");
    commit(dir, "d.txt", "1\n", "d");
    lands(app.land(dir));
  });

  test("landing goes through from a new clone, also after an amend there", () => {
    const dir = app.make("moves");
    commit(dir, "a.txt", "1\n", "a");
    lands(app.land(dir));
    const other = workspace("two");
    const there = other.make("moves");
    sh(there, "reset", "--hard", "origin/feat/moves");
    put(path.join(there, "a.txt"), "2\n");
    sh(there, "commit", "-a", "--amend", "-m", "a from the other machine");
    moveBase("base4.txt");
    lands(other.land(there));
    assert.equal(onRemote("feat/moves")[0], "a from the other machine");
    // Back on the first one, whose branch does not know that commit yet.
    commit(dir, "b.txt", "1\n", "b");
    assert.match(app.land(dir).message, /1 commit this branch never had: \w+ a from the other machine/);
  });

  test("a change made inside a merge commit is kept; a plain merge of the base does not get in the way", () => {
    const dir = app.make("merge");
    commit(dir, "use.txt", "f()\n", "use f");
    moveBase("lib.txt", "g\n");
    sh(dir, "fetch", "origin");
    sh(dir, "merge", "--no-edit", "origin/main");
    commit(dir, "more.txt", "1\n", "more");
    moveBase("base5.txt");
    lands(app.land(dir));
    assert.equal(sh(dir, "rev-list", "--merges", "--count", "origin/main..HEAD"), "0", "rebased as before");
    moveBase("base6.txt");
    sh(dir, "fetch", "origin");
    sh(dir, "merge", "--no-commit", "origin/main");
    commit(dir, "use.txt", "g()\n", "merge main, use g");
    lands(app.land(dir));
    assert.equal(read(path.join(dir, "use.txt")), "g()");
    assert.equal(sh(remote, "show", "feat/merge:use.txt"), "g()");
    moveBase("base7.txt");
    const r = app.land(dir);
    assert.equal(r.ok, false);
    assert.match(r.message, /holds changes of its own, and a rebase would drop them/);
    follow(r.message, dir);
    lands(app.land(dir));
    assert.equal(sh(remote, "show", "feat/merge:use.txt"), "g()");
    assert.equal(sh(remote, "show", "feat/merge:base7.txt"), "x");
  });

  test("a submodule moved to another commit inside a merge counts as a change, also with `ignore = all`", () => {
    const dir = app.make("module");
    fs.mkdirSync(path.join(dir, "sub"));
    put(path.join(dir, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub.git\n\tignore = all\n');
    sh(dir, "add", ".gitmodules");
    sh(dir, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
    sh(dir, "commit", "-m", "add sub");
    moveBase("module1.txt");
    sh(dir, "fetch", "origin");
    sh(dir, "merge", "--no-commit", "origin/main");
    sh(dir, "update-index", "--cacheinfo", `160000,${"2".repeat(40)},sub`);
    sh(dir, "commit", "-m", "merge main, move sub");
    moveBase("module2.txt");
    assert.match(app.land(dir).message, /holds changes of its own/);
  });

  test("ignored files that a rebase would write over or delete stop it", () => {
    const refuses = (dir: string, file: string) => {
      const head = sh(dir, "rev-parse", "HEAD");
      const r = app.land(dir);
      assert.equal(r.ok, false);
      assert.match(r.message, /ignored files that exist only here \(1\)/);
      assert(r.message.includes(`(1): ${file}.`), r.message);
      assert.equal(sh(dir, "rev-parse", "HEAD"), head);
      return r;
    };
    // The branch stops tracking a file and keeps an own copy.
    const untracked = app.make("untracked");
    sh(untracked, "rm", "--cached", "settings.cfg");
    put(path.join(untracked, "settings.cfg"), "my own keys\n");
    commit(untracked, ".gitignore", "*.local\nlocal/\nsettings.cfg\n", "stop tracking settings.cfg");
    lands(app.land(untracked));
    // The branch tracked a file by mistake for one commit.
    const mistake = app.make("mistake");
    put(path.join(mistake, "keys.local"), "old keys\n");
    sh(mistake, "add", "-f", "keys.local");
    sh(mistake, "commit", "-m", "oops");
    sh(mistake, "rm", "--cached", "keys.local");
    sh(mistake, "commit", "-m", "not that one");
    put(path.join(mistake, "keys.local"), "new keys\n");
    // The base starts to track files that are ignored here: one of the same name, one where a folder has to go.
    const same = app.make("same");
    commit(same, "same.txt", "1\n");
    put(path.join(same, "notes.local"), "my only copy\n");
    const folder = app.make("folder");
    commit(folder, "folder.txt", "1\n");
    put(path.join(folder, "data.local"), "my only copy\n");
    put(path.join(mate, "notes.local"), "team\n");
    put(path.join(mate, "data.local", "x.txt"), "team\n");
    sh(mate, "add", "-f", "notes.local", "data.local/x.txt");
    moveBase("base8.txt");
    refuses(untracked, "settings.cfg");
    assert.equal(read(path.join(untracked, "settings.cfg")), "my own keys");
    refuses(mistake, "keys.local");
    assert.equal(read(path.join(mistake, "keys.local")), "new keys");
    refuses(same, "notes.local");
    assert.equal(read(path.join(same, "notes.local")), "my only copy");
    refuses(folder, "data.local");
    // Moved away, it lands.
    fs.renameSync(path.join(same, "notes.local"), path.join(tmp, "notes.local"));
    lands(app.land(same));
    // Ignored files the rebase does not touch are no reason to stop.
    const plain = app.make("plain");
    commit(plain, "plain.txt", "1\n");
    put(path.join(plain, "own.local"), "mine\n");
    moveBase("base9.txt");
    lands(app.land(plain));
    assert.equal(read(path.join(plain, "own.local")), "mine");
  });

  test("renames do not look like files in the way: another case, and a file that became a folder", () => {
    moveBase("Guide.txt", "guide\n");
    moveBase("part", "part\n");
    const dir = app.make("renames");
    sh(dir, "mv", "Guide.txt", "guide.txt");
    sh(dir, "commit", "-m", "lower case");
    sh(dir, "rm", "part");
    commit(dir, "part/one.txt", "part\n", "part is a folder now");
    moveBase("base10.txt");
    lands(app.land(dir));
    assert.equal(sh(dir, "ls-files", "guide.txt", "part"), "guide.txt\npart/one.txt");
  });

  test("the push goes to the branch of the same name only", () => {
    const dir = app.make("aim");
    commit(dir, "aim.txt", "1\n", "aim");
    sh(mate, "push", "origin", "main:refs/heads/other");
    sh(dir, "fetch", "origin");
    sh(dir, "branch", "--set-upstream-to=origin/other");
    sh(dir, "config", "push.default", "upstream");
    const other = onRemote("refs/heads/other");
    lands(app.land(dir));
    sh(dir, "config", "--unset", "push.default");
    assert.deepEqual(onRemote("refs/heads/other"), other);
    assert.equal(onRemote("refs/heads/feat/aim")[0], "aim");
    sh(dir, "switch", "-c", "+other");
    moveBase("aim-base.txt");
    lands(app.land(dir));
    assert.deepEqual(onRemote("refs/heads/other"), other);
    assert.equal(onRemote("refs/heads/+other")[0], "aim");
    sh(dir, "switch", "feat/aim");
    sh(dir, "tag", "feat/aim");
    sh(dir, "commit", "--amend", "-m", "aim, better");
    lands(app.land(dir));
    assert.equal(onRemote("refs/heads/feat/aim")[0], "aim, better");
  });

  test("the commands a refusal names lose nothing either", () => {
    const dir = app.make("advice");
    commit(dir, "call.txt", "f()\n", "use f");
    lands(app.land(dir));
    matePushes("feat/advice", "advice.txt");
    moveBase("advice-base.txt");
    sh(dir, "fetch", "origin", "main");
    sh(dir, "merge", "--no-commit", "origin/main");
    commit(dir, "call.txt", "g()\n", "merge main, use g");
    put(path.join(dir, "advice.local"), "my only copy\n");
    put(path.join(mate, "advice.local"), "team\n");
    sh(mate, "add", "-f", "advice.local");
    moveBase("advice-base2.txt");
    follow(app.land(dir).message, dir);
    assert.equal(read(path.join(dir, "call.txt")), "g()");
    assert.match(app.land(dir).message, /exist only here \(1\): advice\.local\./);
  });

  test("a rebase left by a killed land never takes later commits with it", () => {
    const dir = app.make("killed");
    commit(dir, "killed.txt", "1\n", "before");
    moveBase("killed-base.txt");
    sh(dir, "fetch", "origin");
    spawnSync("git", ["-C", dir, "rebase", "--exec", "false", "origin/main"], { env: clean, windowsHide: true });
    assert.throws(() => app.land(dir), /unfinished rebase/);
    sh(dir, "checkout", "feat/killed");
    commit(dir, "later.txt", "1\n", "later");
    assert.throws(() => app.land(dir), /rebase --quit/);
    assert.equal(sh(dir, "log", "-1", "--format=%s"), "later");
    sh(dir, "rebase", "--quit");
    lands(app.land(dir));
    assert.deepEqual(onRemote("feat/killed").slice(0, 2), ["later", "before"]);
  });

  // Last: a version that does push them would change the base for every test after it.
  test("wt land refuses the base branch, the default branch and the protected ones", () => {
    sh(mate, "push", "origin", "main:stage", "main:release");
    const staged = workspace("shared", { baseRef: "origin/stage", protectedBranches: ["release"] });
    sh(staged.base, "checkout", "-b", "parked");
    const dir = staged.make("hot");
    for (const branch of ["main", "stage", "release"]) {
      sh(dir, "checkout", "-B", branch, `origin/${branch}`);
      commit(dir, "hot.txt", branch, `only on ${branch}`);
      const before = onRemote(branch);
      assert.throws(() => staged.land(dir), (e: unknown) => e instanceof WtError && e.message.includes(`is on ${branch}, the base branch`) && /switch -c <name>/.test(e.message));
      assert.deepEqual(onRemote(branch), before);
    }
    // Also with a tag of the same name.
    sh(dir, "tag", "release");
    assert.throws(() => staged.land(dir), /is on release, the base branch/);
    // Moved to a branch of its own, the same work lands.
    sh(dir, "switch", "-c", "feat/hot-2");
    lands(staged.land(dir));
    // Without origin/HEAD the default branch is still known by its usual name.
    sh(dir, "remote", "set-head", "origin", "--delete");
    sh(dir, "checkout", "main");
    assert.throws(() => staged.land(dir), /is on main/);
  });

  process.stdout.write(`wt land self-test: ${count} checks passed, ${failed} failed\n`);
  if (failed) process.exitCode = 1;
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${(e as Error).message})`); // never in place of what failed above
  }
}
