// Hermetic tests for dodd wt: a throwaway workspace, a bare remote and a base
// clone under the OS temp folder, and a fake gh (DODD_WT_GH=<script>). Nothing
// touches the real workspace (DODD_HOME is replaced) or GitHub.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { stringify } from "yaml";
import { approveChecks } from "./approve.testkit.ts";
import { main } from "./cli.ts";
import { loadProfiles, ProfileError } from "./profiles.ts";
import { readRecords, ledgerFile } from "./records.ts";
import { cleanup, create, land, list, status, transportIdentity, validateProfiles, WtError } from "./wt.ts";
import { addFolderHint } from "./add-folder.ts";
import { patchPresence, presenceDir, readPresence, touchPresence } from "./core.ts";
import { LANDED_MAX } from "./presence.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-")));
let count = 0;
const test = (name: string, run: () => void) => {
  run();
  count++;
  process.stdout.write(`ok ${count}: ${name}\n`);
};
const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_TERMINAL_PROMPT: "0",
  CLAUDE_CODE_SESSION_ID: "sess-selftest",
};
delete env.DODD_GH_ACCOUNTS;
delete env.GH_TOKEN;
delete env.JARVIS_HOME;

function sh(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
}

try {
  // ---- fixture: workspace, remote, seed, base clone, fake gh
  const home = path.join(tmp, "ws");
  const wtRoot = path.join(tmp, "wt");
  const remote = path.join(tmp, "remote.git");
  const seed = path.join(tmp, "seed");
  const base = path.join(tmp, "app");
  const ghState = path.join(tmp, "gh-state.json");
  const fakeGh = path.join(tmp, "fake-gh.mjs");
  env.DODD_HOME = home;
  env.DODD_WT_GH = fakeGh;
  env.FAKE_GH_STATE = ghState;

  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }, { key: "WS", name: "W" }], defaultProject: "AA" }));
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot }));
  put(
    path.join(home, "profiles", "AA.yaml"),
    stringify({
      repos: [
        {
          name: "app",
          base,
          remote: "owner/app",
          copy: [
            { from: ".env", to: ".env" },
            { from: "absent.txt", to: "absent.txt" },
            { from: "README.md", to: "copied-readme.md" },
          ],
          setup: "link-node-modules",
          verify: { quick: ['node -e "process.exit(process.env.WT_FAIL ? 3 : 0)"'] },
        },
      ],
    }),
  );
  put(path.join(home, "profiles", "WS.yaml"), stringify({ repos: [{ name: "ws", base: home, remote: "owner/ws", landing: "ff-main", worktrees: false }] }));
  fs.writeFileSync(ghState, "[]");
  put(
    fakeGh,
    [
      'import fs from "node:fs";',
      "const file = process.env.FAKE_GH_STATE;",
      'const prs = JSON.parse(fs.readFileSync(file, "utf8"));',
      "const a = process.argv.slice(2);",
      "const val = (n) => a[a.indexOf(n) + 1];",
      'if (a[0] === "auth" && a[1] === "token") { console.log("fixture-token"); process.exit(0); }',
      'if (a[0] === "api" && a[1] === "user") { console.log(process.env.GH_TOKEN ? process.env.FAKE_GH_LOGIN : (process.env.FAKE_GH_DEFAULT_LOGIN ?? process.env.FAKE_GH_LOGIN)); process.exit(0); }',
      'if (a[0] === "pr" && a[1] === "list") { console.log(JSON.stringify(prs.filter((p) => p.head === val("--head")).map(({ number, state, url, headRefOid, baseRefName = "main" }) => ({ number, state, url, headRefOid, baseRefName })))); process.exit(0); }',
      'if (a[0] === "pr" && a[1] === "create") {',
      '  const n = prs.length + 1; const url = "https://github.com/" + val("--repo") + "/pull/" + n;',
      '  prs.push({ number: n, state: "OPEN", url, head: val("--head"), assignee: val("--assignee"), body: fs.readFileSync(val("--body-file"), "utf8") });',
      "  fs.writeFileSync(file, JSON.stringify(prs)); console.log(url); process.exit(0);",
      "}",
      "process.exit(1);",
    ].join("\n"),
  );

  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env, windowsHide: true });
  fs.mkdirSync(seed);
  sh(seed, ["init", "-b", "main"]);
  // A folder-only node_modules/ pattern, as some real repos have: it matches a
  // Windows junction but not a Linux symlink, so on Linux `wt create` must add
  // /node_modules to info/exclude to keep the worktree clean.
  put(path.join(seed, ".gitignore"), "node_modules/\n.env\n");
  put(path.join(seed, "README.md"), "line one\n");
  sh(seed, ["add", "-A"]);
  sh(seed, ["commit", "-m", "init"]);
  sh(seed, ["remote", "add", "origin", remote]);
  sh(seed, ["push", "-u", "origin", "main"]);
  spawnSync("git", ["clone", remote, base], { env, windowsHide: true });
  put(path.join(base, ".env"), "SECRET_FOR_TEST=1\n");
  put(path.join(base, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  const opts = { env };

  // ---- profiles
  test("project config loads beside project content", () => {
    const fresh = path.join(tmp, "project-config-workspace");
    put(path.join(fresh, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }] }));
    put(path.join(fresh, "content", "projects", "_defaults.yaml"), stringify({ wtRoot }));
    put(path.join(fresh, "content", "projects", "sample", "project.yaml"), stringify({ project: "AA", repos: [{ name: "app", base, remote: "owner/app" }] }));
    const loaded = loadProfiles(fresh);
    assert.equal(loaded.repos[0].project, "AA");
    assert.equal(loaded.repos[0].file, path.join(fresh, "content", "projects", "sample", "project.yaml"));
  });
  test("portable profiles join private bindings and guard Git and GitHub targets", () => {
    const fresh = path.join(tmp, "canonical-workspace");
    const freshBase = path.join(tmp, "canonical-clone");
    const freshWt = path.join(tmp, "canonical-trees");
    const portable = { version: 1, key: "AA", name: "Sample App", aliases: ["old sample"], repos: [{ id: "portable", remote: "sample/application",
      packs: { worktrees: { baseRef: "origin/main", verify: { quick: ["git status --short"] } }, "fixture-pack": { enabled: false } } }] };
    const machine = { version: 1, packs: { worktrees: { wtRoot: freshWt } },
      projects: { AA: { repos: { portable: { base: freshBase, ghUser: "sample-user" } } } } };
    const manifest = path.join(fresh, "content/projects/sample/project.yaml");
    const bindings = path.join(fresh, ".dodd/machine.yaml");
    put(manifest, stringify(portable));
    put(bindings, stringify(machine));
    put(path.join(fresh, "content/tasks/settings.yaml"), stringify({ projects: [{ key: "BB", name: "Another" }] }));
    put(path.join(fresh, "content/tasks/T-0001-other.md"), "---\nid: T-0001\ntitle: Other project\nproject: BB\n---\n");
    put(path.join(fresh, "content/tasks/T-0002-former.md"), "---\nid: T-0002\ntitle: Former name\nproject: old sample\n---\n");
    sh(tmp, ["clone", remote, freshBase]);
    const profile = loadProfiles(fresh).repos[0];
    assert.equal(profile.base, freshBase);
    assert.equal(profile.ghUser, "sample-user");
    assert.deepEqual(profile.verify.quick, ["git status --short"]);
    const offline = { home: fresh, env: { ...env, GIT_ALLOW_PROTOCOL: "file" } };
    assert.throws(() => create({ repo: "portable", slug: "wrong-target", noFetch: true }, offline), /does not match repository/);
    sh(freshBase, ["remote", "set-url", "origin", "https://github.com/sample/application.git"]);
    assert.throws(() => create({ repo: "portable", slug: "wrong-task", task: "T-0001", noFetch: true }, offline), /compatible work record/);
    assert(!fs.existsSync(freshWt));
    // A task that still carries the project's former name resolves through the alias.
    const aliased = create({ repo: "portable", slug: "alias-task", task: "T-0002", noFetch: true }, offline);
    assert(fs.existsSync(aliased.path));
    // Another project's directory that contains this clone is a conflicting binding: nothing is created.
    put(bindings, stringify({ ...machine, projects: { ...machine.projects, BB: { dirs: [path.dirname(freshBase)] } } }));
    assert.throws(() => create({ repo: "portable", slug: "overlap", noFetch: true }, offline), /overlaps a directory bound to project BB/);
    assert(!fs.existsSync(path.join(freshWt, "portable", "overlap")));
    put(bindings, stringify(machine));
    const made = create({ repo: "portable", slug: "right-target", noFetch: true }, offline);
    assert(fs.existsSync(made.path));
    approveChecks(fresh, env);
    sh(freshBase, ["remote", "set-url", "--push", "origin", "https://github.com/sample/other.git"]);
    assert.throws(() => land({ path: made.path }, offline), /does not match repository/);
    sh(freshBase, ["remote", "set-url", "--push", "origin", "https://github.com/sample/application.git"]);
    assert.throws(() => land({ path: made.path }, { ...offline, env: { ...offline.env, FAKE_GH_LOGIN: "other-user" } }), /Could not verify/);
    const logs: string[] = [];
    const checked = land({ path: made.path }, { ...offline, env: { ...offline.env, FAKE_GH_LOGIN: "sample-user" }, log: (line) => logs.push(line) });
    assert.equal(checked.stage, "rebase");
    assert.equal(logs[0], "GitHub CLI account @sample-user (pull request and API calls), repository sample/application");
    // The push uses Git's own credentials: with no verifiable helper it says so instead of naming the CLI account.
    assert.match(logs[1], /Git push over (HTTPS|SSH); the account comes from the .* and is not verified/);
    assert.match(logs[2], /fetch/);
    // With a hermetic Git configuration the transport is what the remote says, and only the GitHub CLI helper is verifiable.
    const hermetic = path.join(tmp, "empty.gitconfig");
    put(hermetic, "");
    const pure = { ...offline.env, GIT_CONFIG_GLOBAL: hermetic, GIT_CONFIG_NOSYSTEM: "1", FAKE_GH_LOGIN: "sample-user" };
    assert.equal(transportIdentity(made.path, profile, pure).verified, null);
    assert.match(transportIdentity(made.path, profile, pure).text, /Git push over HTTPS; .*not verified/);
    sh(freshBase, ["config", "credential.helper", "!gh auth git-credential"]);
    assert.equal(transportIdentity(made.path, profile, pure).verified, "sample-user");
    const differs = { ...pure, FAKE_GH_DEFAULT_LOGIN: "other-user" };
    assert.equal(transportIdentity(made.path, profile, differs).verified, "other-user");
    assert.throws(() => land({ path: made.path }, { ...offline, env: differs }), /Git would push as @other-user, not the repository's account @sample-user/);
    sh(freshBase, ["config", "--unset", "credential.helper"]);
    // Fetch from the fixture bare repo through a local stand-in for SSH.
    sh(freshBase, ["remote", "set-url", "origin", "git@github.com:sample/application.git"]);
    portable.repos[0].packs.worktrees.verify.quick = ["git remote set-url --push origin https://github.com/sample/other.git"];
    put(manifest, stringify(portable));
    approveChecks(fresh, env);
    const fetchEnv = { ...pure, GIT_ALLOW_PROTOCOL: "ssh", GIT_SSH_VARIANT: "ssh",
      GIT_SSH_COMMAND: 'git upload-pack "$FIXTURE_REMOTE" #', FIXTURE_REMOTE: remote };
    assert.throws(() => land({ path: made.path }, { home: fresh, env: fetchEnv }), /does not match repository/);
    assert.equal(sh(freshBase, ["config", "--get", "remote.origin.pushurl"]), "https://github.com/sample/other.git");
    put(path.join(fresh, "profiles/AA.yaml"), stringify({ repos: [{ name: "older", base, remote: "sample/application" }] }));
    assert.throws(() => loadProfiles(fresh), /also configured/);
  });
  test("profiles load with defaults applied", () => {
    const p = loadProfiles(home);
    const app = p.repos.find((r) => r.name === "app")!;
    assert.equal(p.defaults.prAssignee, "@me");
    assert.equal(p.defaults.cleanupMinAgeDays, 3);
    assert.deepEqual(app.branchPrefix, { feature: "feat/", fix: "fix/" });
    assert.equal(app.baseRef, "origin/main");
    assert.equal(app.remoteName, "origin");
    assert.equal(app.landing, "pr");
    assert.equal(p.repos.find((r) => r.name === "ws")!.worktrees, false);
  });

  test("profile errors are collected and name the file and field", () => {
    const bad = path.join(tmp, "bad-ws");
    put(path.join(bad, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA" }] }));
    put(path.join(bad, "profiles", "_defaults.yaml"), stringify({ wtRoot: "relative/path" }));
    put(path.join(bad, "profiles", "AA.yaml"), stringify({ repos: [{ name: "x", base: "not-absolute", remote: "o/x", landing: "merge", extra: 1 }] }));
    put(path.join(bad, "profiles", "ZZ.yaml"), stringify({ repos: [] }));
    put(path.join(bad, "profiles", "lower.yaml"), "repos: []\n");
    try {
      loadProfiles(bad);
      assert.fail("expected ProfileError");
    } catch (e) {
      assert(e instanceof ProfileError);
      const m = e.message;
      assert.match(m, /wtRoot must be an absolute path/);
      assert.match(m, /repos\.0\.base: base must be an absolute path/);
      assert.match(m, /repos\.0\.landing/);
      assert.match(m, /Unrecognized key.*extra/);
      assert.match(m, /"ZZ" is not a project key/);
      assert.match(m, /lower\.yaml: the file name must be a project key/);
    }
  });

  test("validate is read-only and resolves base, remote and baseRef", () => {
    const r = validateProfiles(opts);
    const app = r.repos.find((x) => x.repo === "app")!;
    assert.equal(app.ok, true, app.problems.join("; "));
    assert(app.notes.some((n) => /absent\.txt.*missing/.test(n)));
    assert(!fs.existsSync(wtRoot));
  });

  // ---- create
  let one = "";
  test("create: worktree, branch, copies (skips missing, refuses tracked targets), junction, record", () => {
    const r = create({ repo: "app", slug: "one", task: "T-0001" }, opts);
    one = r.path;
    assert.equal(r.path, path.join(wtRoot, "app", "one"));
    assert.equal(r.branch, "feat/one");
    assert.equal(sh(one, ["symbolic-ref", "--short", "HEAD"]), "feat/one");
    assert.equal(fs.readFileSync(path.join(one, ".env"), "utf8"), "SECRET_FOR_TEST=1\n");
    assert.equal(r.copied.find((c) => c.to === "absent.txt")!.status, "missing");
    assert.equal(r.copied.find((c) => c.to === "copied-readme.md")!.status, "not-ignored");
    assert(!fs.existsSync(path.join(one, "copied-readme.md")));
    assert(!JSON.stringify(r).includes("SECRET_FOR_TEST"), "copied values are never reported");
    assert.equal(r.setup.status, "ok");
    assert(fs.lstatSync(path.join(one, "node_modules")).isSymbolicLink());
    assert(fs.existsSync(path.join(one, "node_modules", "pkg", "index.js")));
    // --no-track: the new branch does not track the base ref.
    assert.equal(spawnSync("git", ["-C", one, "rev-parse", "--abbrev-ref", "feat/one@{u}"], { env, encoding: "utf8" }).status !== 0, true);
    assert.equal(sh(one, ["status", "--porcelain"]), "", "the node_modules link is ignored (junction or symlink)");
    const excluded = r.warnings.some((w) => w.includes("info/exclude") || w.includes("info\\exclude"));
    // Windows: a junction matches node_modules/; elsewhere a symlink does not, so the exclude is added.
    assert.equal(excluded, process.platform !== "win32", `info/exclude warning: ${r.warnings.join(" | ")}`);
    const rec = readRecords(home).get(path.resolve(one).replace(/\\/g, "/").toLowerCase()) ?? [...readRecords(home).values()][0];
    assert.equal(rec.task, "T-0001");
    assert.equal(rec.session, "sess-selftest");
    assert.equal(rec.harness, "claude");
  });

  test("create refuses an existing slug, a bad slug, and a worktrees:false repo; --fix uses fix/", () => {
    assert.throws(() => create({ repo: "app", slug: "one" }, opts), WtError);
    assert.throws(() => create({ repo: "app", slug: "a/b" }, opts), WtError);
    assert.throws(() => create({ repo: "ws", slug: "x" }, opts), /worked on in place/);
    assert.throws(() => create({ repo: "nope", slug: "x" }, opts), ProfileError);
    const r = create({ repo: "app", slug: "two", fix: true }, opts);
    assert.equal(r.branch, "fix/two");
  });

  const two = path.join(wtRoot, "app", "two");
  const three = create({ repo: "app", slug: "three" }, opts).path;
  const four = create({ repo: "app", slug: "four" }, opts).path;
  fs.mkdirSync(path.join(wtRoot, "app", "stray"));

  test("list: every wt worktree with state, plus unknown folders; --all adds the base", () => {
    put(path.join(two, "scratch.txt"), "dirty\n");
    put(path.join(three, "work.txt"), "x\n");
    sh(three, ["add", "work.txt"]);
    sh(three, ["commit", "-m", "local only"]);
    const rows = list({}, opts);
    const byPath = (p: string) => rows.find((e) => path.resolve(e.path).toLowerCase() === path.resolve(p).toLowerCase())!;
    assert.equal(byPath(one).dirty, 0);
    assert.equal(byPath(one).unpushed, 0);
    assert.equal(byPath(one).pr, null);
    assert.equal(byPath(one).mergedIntoBase, true);
    assert.equal(byPath(two).dirty, 1);
    assert.equal(byPath(three).unpushed, 1);
    assert.equal(byPath(path.join(wtRoot, "app", "stray")).kind, "unknown");
    assert(!rows.some((e) => e.kind === "base"));
    assert(list({ all: true, noPr: true }, opts).some((e) => e.kind === "base"));
  });

  test("status: one worktree in detail", () => {
    const s = status(three, opts);
    assert.equal(s.aheadOfBase, 1);
    assert.equal(s.behindBase, 0);
    assert.equal(s.branch, "feat/three");
  });

  test("cleanup respects the minimum age (D6) and defaults to a dry run", () => {
    const r = cleanup({}, opts);
    assert.equal(r.dryRun, true);
    assert.equal(r.removable.length, 0);
    const a = r.attention.find((x) => path.resolve(x.entry.path) === path.resolve(one))!;
    assert(a.reasons.some((x) => /younger than 3 days/.test(x)));
  });

  // ---- land
  approveChecks(home, env);
  test("land: verify failure stops before any push", () => {
    put(path.join(four, "feature.txt"), "feature\n");
    sh(four, ["add", "feature.txt"]);
    sh(four, ["commit", "-m", "Add feature"]);
    const r = land({ path: four }, { env: { ...env, WT_FAIL: "1" } });
    assert.equal(r.ok, false);
    assert.equal(r.stage, "verify");
    assert.equal(r.verify[0].exit, 3);
    assert.equal(spawnSync("git", ["-C", base, "ls-remote", "--exit-code", "--heads", "origin", "feat/four"], { env }).status, 2);
  });

  test("land: rebase, verify, push --force-with-lease, PR with evidence and assignee, record", () => {
    const r = land({ path: four }, opts);
    assert.equal(r.ok, true, r.message);
    assert.equal(r.pr, "https://github.com/owner/app/pull/1");
    const prs = JSON.parse(fs.readFileSync(ghState, "utf8"));
    assert.equal(prs[0].assignee, "@me");
    assert.match(prs[0].body, /exit 0/);
    assert.match(prs[0].body, /process\.exit/);
    assert.equal(spawnSync("git", ["-C", base, "ls-remote", "--exit-code", "--heads", "origin", "feat/four"], { env }).status, 0);
    const rec = [...readRecords(home).values()].find((x) => x.branch === "feat/four")!;
    assert.equal(rec.pr, r.pr);
    assert.equal(list({}, opts).find((e) => e.branch === "feat/four")!.unpushed, 0);
  });

  test("land: a conflict stops the rebase, aborts it and reports the files", () => {
    const five = create({ repo: "app", slug: "five" }, opts).path;
    put(path.join(five, "README.md"), "line from five\n");
    sh(five, ["commit", "-am", "five edits readme"]);
    put(path.join(seed, "README.md"), "line from main\n");
    sh(seed, ["commit", "-am", "main edits readme"]);
    sh(seed, ["push", "origin", "main"]);
    const r = land({ path: five }, opts);
    assert.equal(r.ok, false);
    assert.equal(r.stage, "rebase");
    assert.deepEqual(r.conflicts, ["README.md"]);
    assert.equal(sh(five, ["status", "--porcelain"]), "");
    assert.equal(sh(five, ["log", "-1", "--format=%s"]), "five edits readme");
  });

  // ---- cleanup for real
  test("cleanup dry run lists merged clean worktrees and writes nothing", () => {
    const prs = JSON.parse(fs.readFileSync(ghState, "utf8"));
    prs[0].state = "MERGED"; // squash-merged: the branch is not an ancestor of main
    prs[0].headRefOid = sh(four, ["rev-parse", "HEAD"]);
    fs.writeFileSync(ghState, JSON.stringify(prs));
    const r = cleanup({ minAgeDays: 0 }, opts);
    const paths = r.removable.map((x) => path.resolve(x.entry.path));
    assert(paths.includes(path.resolve(one)));
    assert(paths.includes(path.resolve(four)));
    assert(!fs.existsSync(ledgerFile(home)));
    const reasons = (p: string) => r.attention.find((x) => path.resolve(x.entry.path) === path.resolve(p))!.reasons.join("; ");
    assert.match(reasons(two), /uncommitted/);
    assert.match(reasons(three), /unpushed/);
    assert.match(reasons(path.join(wtRoot, "app", "stray")), /not a registered worktree/);
    assert.match(reasons(path.join(wtRoot, "app", "five")), /not merged, no PR/);
  });

  test("cleanup --yes: ledger first, junction removed as a link, base node_modules intact, dirty/unpushed kept", () => {
    const r = cleanup({ yes: true, minAgeDays: 0 }, opts);
    assert.equal(r.removable.length, 2);
    assert(r.removable.every((x) => x.removed), JSON.stringify(r.removable.map((x) => x.notes)));
    assert(!fs.existsSync(one));
    assert(!fs.existsSync(four));
    assert(fs.existsSync(path.join(base, "node_modules", "pkg", "index.js")), "junction target survives");
    assert(fs.existsSync(two));
    assert(fs.existsSync(three));
    const ledger = fs.readFileSync(ledgerFile(home), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(ledger.length, 2);
    for (const l of ledger) {
      assert.match(l.head, /^[0-9a-f]{40}$/);
      assert(l.undo.includes("worktree add"));
    }
    assert.equal(ledger.find((l) => l.branch === "feat/four").remoteBranchExists, true);
    assert.equal(ledger.find((l) => l.branch === "feat/four").pr, "https://github.com/owner/app/pull/1");
    assert(!sh(base, ["worktree", "list"]).includes("one"));
  });

  // ---- presence (design 2026-11-08, section 4 "Writers"): after cleanup, so these
  // worktrees do not change what cleanup --yes removes above.
  const stateDir = path.join(home, ".dodd");
  const sid = "sess-selftest";
  const landedLines = () => {
    const dir = path.join(stateDir, "activity");
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))).filter((e) => e.kind === "session.landed");
  };
  const commitIn = (wt: string, file: string) => {
    put(path.join(wt, file), `${file}\n`);
    sh(wt, ["add", file]);
    sh(wt, ["commit", "-m", `Add ${file}`]);
  };
  const noSession = (): NodeJS.ProcessEnv => {
    const e = { ...env };
    for (const k of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID"]) delete e[k];
    return e;
  };
  let six = "";

  test("presence: create sets worktree and branch of the session's record; no record, no file", () => {
    assert.equal(readPresence(stateDir, sid), null, "earlier creates wrote no record (wt never creates one)");
    assert(!fs.existsSync(presenceDir(stateDir)));
    touchPresence(stateDir, { session: sid, event: "start", cwd: tmp });
    const r = create({ repo: "app", slug: "six" }, opts);
    six = r.path;
    const rec = readPresence(stateDir, sid)!;
    assert.equal(rec.worktree, fs.realpathSync.native(six));
    assert.equal(rec.branch, "feat/six");
    assert.equal(rec.landed, undefined);
  });

  test("presence: land adds to landed[] newest first, capped, deduped by PR URL, one activity line each", () => {
    const old = Array.from({ length: LANDED_MAX }, (_, i) => ({ branch: `feat/old${i}`, pr: `https://github.com/owner/app/pull/9${i}`, at: `2026-01-0${i + 1}T00:00:00.000Z` }));
    assert(patchPresence(stateDir, sid, { landed: old, worktree: null, branch: null }));
    commitIn(six, "six.txt");
    // A refusal (verify fails) writes nothing.
    const refused = land({ path: six }, { env: { ...env, WT_FAIL: "1" } });
    assert.equal(refused.ok, false);
    assert.deepEqual(readPresence(stateDir, sid)!.landed, old);
    assert.equal(readPresence(stateDir, sid)!.branch, null);
    assert.equal(landedLines().length, 0);

    const r = land({ path: six }, opts);
    assert.equal(r.ok, true, r.message);
    let rec = readPresence(stateDir, sid)!;
    const landed = rec.landed as { branch: string; pr: string; at: string }[];
    assert.equal(landed.length, LANDED_MAX);
    assert.deepEqual({ branch: landed[0].branch, pr: landed[0].pr }, { branch: "feat/six", pr: r.pr });
    assert.match(landed[0].at, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(landed.slice(1), old.slice(0, LANDED_MAX - 1), "the oldest entry is dropped");
    assert.equal(rec.worktree, fs.realpathSync.native(six));
    assert.equal(rec.branch, "feat/six");
    let lines = landedLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].ref, sid);
    assert.equal(lines[0].actor, "wt");
    assert.equal(lines[0].pr, r.pr);
    assert.equal(lines[0].branch, "feat/six");
    assert(lines[0].title.includes(r.pr!) && lines[0].title.includes("feat/six"), lines[0].title);

    // Landing again updates the open PR: same URL, so no duplicate entry.
    commitIn(six, "six-more.txt");
    const again = land({ path: six }, opts);
    assert.equal(again.ok, true, again.message);
    assert.equal(again.pr, r.pr);
    rec = readPresence(stateDir, sid)!;
    const after = rec.landed as { pr: string }[];
    assert.equal(after.length, LANDED_MAX);
    assert.equal(after.filter((x) => x.pr === r.pr).length, 1);
    assert.equal(after[0].pr, r.pr);
    lines = landedLines();
    assert.equal(lines.length, 2);
  });

  test("presence: land with no session id, an id with no record, or a bad id changes nothing and does not fail", () => {
    const seven = create({ repo: "app", slug: "seven" }, { env: noSession() }).path;
    const before = fs.readFileSync(path.join(presenceDir(stateDir), `${sid}.json`), "utf8");
    const files = () => fs.readdirSync(presenceDir(stateDir)).sort();
    commitIn(seven, "seven.txt");
    const a = land({ path: seven }, { env: noSession() });
    assert.equal(a.ok, true, a.message);
    commitIn(seven, "seven-b.txt");
    const b = land({ path: seven }, { env: { ...noSession(), CLAUDE_CODE_SESSION_ID: "sess-norecord1" } });
    assert.equal(b.ok, true, b.message);
    commitIn(seven, "seven-c.txt");
    const c = land({ path: seven }, { env: { ...noSession(), CLAUDE_CODE_SESSION_ID: "x" } });
    assert.equal(c.ok, true, c.message);
    assert.equal(fs.readFileSync(path.join(presenceDir(stateDir), `${sid}.json`), "utf8"), before);
    assert.deepEqual(files(), [`${sid}.json`]);
    assert.equal(landedLines().length, 2);
  });

  // The CLI checks run after the synchronous tests (main is async).
  const cliRun = async () => {
    const lines: string[] = [];
    const errs: string[] = [];
    const oldEnv = { ...process.env };
    Object.assign(process.env, env);
    try {
      // The WS fixture's base (the temp workspace) is not a git repo, so profiles exits 1 and says why.
      assert.equal(await main(["profiles"], (s) => lines.push(s), (s) => errs.push(s)), 1);
      assert(lines.some((l) => /^ok\s+AA\/app/.test(l)));
      assert(lines.some((l) => /^FAIL WS\/ws/.test(l)) && lines.some((l) => /not a git repository/.test(l)));
      lines.length = 0;
      assert.equal(await main(["list", "--json"], (s) => lines.push(s), (s) => errs.push(s)), 0);
      const rows = JSON.parse(lines.join("\n"));
      assert(Array.isArray(rows) && rows.length >= 2);
      lines.length = 0;
      assert.equal(await main(["cleanup", "--min-age", "0"], (s) => lines.push(s), (s) => errs.push(s)), 0);
      assert(lines[0].startsWith("DRY RUN"));
      assert.equal(await main(["create", "app"], (s) => lines.push(s), (s) => errs.push(s)), 2);
      // A successful create prints the add-folder block after the paths.
      lines.length = 0;
      assert.equal(await main(["create", "app", "cli-add", "--no-fetch"], (s) => lines.push(s), (s) => errs.push(s)), 0);
      const made = path.join(tmp, "wt", "app", "cli-add");
      const text = lines.join("\n");
      const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
      assert.equal(lines[0].replace(/^worktree:\s+/, ""), made, text);
      assert(at(/^Add the folder to the session/) > at(/^Use absolute paths/), text);
      assert(lines.some((l) => /Claude desktop: "\+" > "Add folder"/.test(l) && l.includes(made) && /directory-request tool/.test(l)), text);
      assert(lines.some((l) => l.includes(`/add-dir `) && l.includes(`claude --add-dir `) && l.includes(made)), text);
      assert(lines.some((l) => /Codex: .*codex --add-dir .*codex -C /.test(l)), text);
      assert(lines.some((l) => /Note: .*skills load.*CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1.*AGENTS\.md never.*hooks do not run/.test(l)), text);
      lines.length = 0;
      assert.equal(await main(["create", "app", "cli-add-json", "--no-fetch", "--json"], (s) => lines.push(s), (s) => errs.push(s)), 0);
      const j = JSON.parse(lines.join("\n"));
      assert.equal(j.addFolder.path, j.path);
      for (const k of ["desktop", "cli", "codex", "note"]) assert(typeof j.addFolder[k] === "string" && j.addFolder[k].length > 0, k);
      // A path with a space is quoted in the commands.
      const spaced = addFolderHint("C:/some dir/repo", "win32");
      assert(spaced.cli.includes('/add-dir "C:/some dir/repo"') && spaced.codex.includes('codex -C "C:/some dir/repo"'), spaced.cli);
      assert.equal(await main(["bogus"], (s) => lines.push(s), (s) => errs.push(s)), 2);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in oldEnv)) delete process.env[k];
      Object.assign(process.env, oldEnv);
    }
    count++;
    process.stdout.write(`ok ${count}: CLI exit codes and output\n`);
  };
  await cliRun();
  process.stdout.write(`wt: ${count} hermetic checks passed\n`);
} finally {
  // Junctions first, so rmSync never walks into a base node_modules.
  const wtApp = path.join(tmp, "wt", "app");
  for (const d of fs.existsSync(wtApp) ? fs.readdirSync(wtApp) : []) {
    const nm = path.join(wtApp, d, "node_modules");
    try { if (fs.lstatSync(nm).isSymbolicLink()) fs.unlinkSync(nm); } catch { /* none */ }
  }
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch (e) {
    process.stdout.write(`(temp cleanup left ${tmp}: ${(e as Error).message})\n`);
  }
}
