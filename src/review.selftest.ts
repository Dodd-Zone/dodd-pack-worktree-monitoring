// Hermetic tests for review routing: classify() for each tier and the boundary
// cases, reviewTier() on a real worktree, and `wt land` writing the tier into the
// PR body and enforcing T4 (draft PR, Needs-you question, back to draft).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { stringify } from "yaml";
import { approveChecks } from "./approve.testkit.ts";
import { listDecisions } from "./core.ts";
import { main } from "./cli.ts";
import { classify, globToRegExp, LARGE_CHANGE_LINES, SMALL_CHANGE_LINES, reviewTier, type ChangedFile, type ClassifyInput } from "./review.ts";
import { create, land, requiredLevel } from "./wt.ts";
import { verify } from "./verify.ts";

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
const f = (p: string, added = 1, deleted = 0, status = "M"): ChangedFile => ({ path: p, status, added, deleted });
const input = (files: ChangedFile[], over: Partial<ClassifyInput> = {}): ClassifyInput => ({
  files,
  branch: "feat/x",
  messages: ["Add x"],
  harness: "claude",
  highRisk: ["ops/scripts/release.mjs", "plugins/dodd/hooks/**"],
  runApp: ["apps/web/**"],
  fixPrefix: "fix/",
  ...over,
});

// ---- classify: one test per tier, then the boundaries
test("globs: **, *, ? and a trailing slash", () => {
  assert(globToRegExp(".github/**").test(".github/workflows/ci.yml"));
  assert(globToRegExp("**/config.yaml").test("config.yaml"));
  assert(globToRegExp("**/config.yaml").test("modules/a/jobs/b/config.yaml"));
  assert(!globToRegExp("apps/*.ts").test("apps/x/y.ts"));
  assert(globToRegExp("apps/?.ts").test("apps/a.ts"));
  assert(globToRegExp("migrations/").test("migrations/001.sql"));
});

test("T0: docs only, even when large", () => {
  const t = classify(input([f("docs/a.md", 500), f("README.md", 3)]));
  assert.equal(t.tier, "T0");
  assert.match(t.reasons[0], /docs or content only/);
  assert(t.matched.some((m) => m.tier === "T2"), "the size is still reported");
});

test("T0: a small code change with nothing riskier", () => {
  const t = classify(input([f("src/a.ts", SMALL_CHANGE_LINES - 10, 9)]));
  assert.equal(t.tier, "T0");
  assert.match(t.reasons[0], /19 changed lines/);
});

test("T1: an ordinary code change", () => {
  const t = classify(input([f("src/a.ts", SMALL_CHANGE_LINES)]));
  assert.equal(t.tier, "T1");
  assert.equal(t.name, "agent review");
});

test("T2: more than the large threshold, or authored by Codex", () => {
  assert.equal(classify(input([f("src/a.ts", LARGE_CHANGE_LINES + 1)])).tier, "T2");
  assert.equal(classify(input([f("src/a.ts", LARGE_CHANGE_LINES)])).tier, "T1");
  const codex = classify(input([f("src/a.ts", 30)], { harness: "codex" }));
  assert.equal(codex.tier, "T2");
  assert.match(codex.reasons[0], /Codex/);
  assert.equal(classify(input([f("src/a.ts", 30)], { harness: null, messages: ["Add x\n\nCo-Authored-By: Codex <codex@example.com>"] })).tier, "T2");
});

test("T3: a run-app path, a fix/ branch or a fix: commit", () => {
  assert.equal(classify(input([f("apps/web/page.tsx", 40)])).tier, "T3");
  assert.equal(classify(input([f("src/a.ts", 40)], { branch: "fix/crash" })).tier, "T3");
  assert.equal(classify(input([f("src/a.ts", 40)], { messages: ["fix(parser): handle empty input"] })).tier, "T3");
});

test("T4: profile high-risk globs and the built-in risky paths", () => {
  for (const p of ["plugins/dodd/hooks/x.mjs", "ops/scripts/release.mjs", ".github/workflows/ci.yml", "db/migrations/002.sql", "src/auth/session.ts", "lib/oauth-refresh.mjs", ".env.tc", "config/production.yaml", "Jenkinsfile"])
    assert.equal(classify(input([f(p, 30)])).tier, "T4", p);
  for (const p of ["src/author.ts", ".env.example", "docs/authoring.md", "src/production-notes.ts"])
    assert.notEqual(classify(input([f(p, 30)])).tier, "T4", p);
});

test("boundary: a small change that deletes a test is T4", () => {
  const t = classify(input([f("test/a.test.js", 0, 5, "D")]));
  assert.equal(t.tier, "T4");
  assert.match(t.reasons[0], /test file deleted/);
  assert(t.matched.some((m) => m.rule === "small"), "small also matched, lower in the order");
});

test("boundary: a docs-only change under a high-risk glob is T4", () => {
  assert.equal(classify(input([f("plugins/dodd/hooks/README.md", 2)])).tier, "T4");
});

test("boundary: a small fix/ change in a run-app path is T3, not T0", () => {
  const t = classify(input([f("apps/web/a.tsx", 2)], { branch: "fix/typo" }));
  assert.equal(t.tier, "T3");
  assert.equal(t.reasons.length, 2);
});

test("boundary: a Codex change over 20 lines is T2; under 20 lines it is still T2 (T2 is above small T0)", () => {
  assert.equal(classify(input([f("src/a.ts", 25)], { harness: "codex" })).tier, "T2");
  assert.equal(classify(input([f("src/a.ts", 5)], { harness: "codex" })).tier, "T2");
});

test("a rename is judged on both paths", () => {
  assert.equal(classify(input([{ path: "src/x.ts", from: "src/auth/x.ts", status: "R100", added: 0, deleted: 0 }])).tier, "T4");
});

// ---- reviewTier on a worktree, and land
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-review-")));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_TERMINAL_PROMPT: "0",
  CLAUDE_CODE_SESSION_ID: "sess-review",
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
  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }] }));
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot, prAssignee: "reviewer1" }));
  // Each check command writes its name, so that a test can say which ones ran.
  const ran = path.join(tmp, "ran.txt");
  const says = path.join(tmp, "says.mjs");
  env.RAN = ran;
  put(says, 'import fs from "node:fs"; fs.appendFileSync(process.env.RAN, process.argv[2] + "\\n"); if (process.env.DROP) fs.rmSync(process.env.DROP);');
  const cmd = (name: string) => `node "${says}" ${name}`;
  const names = () => { const text = fs.existsSync(ran) ? fs.readFileSync(ran, "utf8").trim() : ""; fs.rmSync(ran, { force: true }); return text ? text.split("\n") : []; };
  const profile = (checks: object) => put(
    path.join(home, "profiles", "AA.yaml"),
    stringify({ repos: [{ name: "app", base, remote: "owner/app", verify: checks, review: { "high-risk": ["infra/**"], "run-app": ["web/**"] } }] }),
  );
  profile({ quick: [cmd("quick")] });
  fs.writeFileSync(ghState, "[]");
  put(
    fakeGh,
    [
      'import fs from "node:fs";',
      "const file = process.env.FAKE_GH_STATE;",
      'const prs = JSON.parse(fs.readFileSync(file, "utf8"));',
      "const a = process.argv.slice(2);",
      "const val = (n) => a[a.indexOf(n) + 1];",
      'if (a[0] === "pr" && a[1] === "list") { console.log(JSON.stringify(prs.filter((p) => p.head === val("--head")).map(({ number, state, url, isDraft }) => ({ number, state, url, isDraft })))); process.exit(0); }',
      'if (a[0] === "pr" && a[1] === "create") {',
      '  const n = prs.length + 1; const url = "https://github.com/" + val("--repo") + "/pull/" + n;',
      '  prs.push({ number: n, state: "OPEN", url, isDraft: a.includes("--draft"), head: val("--head"), body: fs.readFileSync(val("--body-file"), "utf8") });',
      "  fs.writeFileSync(file, JSON.stringify(prs)); console.log(url); process.exit(0);",
      "}",
      'if (a[0] === "pr" && a[1] === "ready" && a.includes("--undo")) { const p = prs.find((x) => x.url === a[2]); if (!p) process.exit(1); p.isDraft = true; fs.writeFileSync(file, JSON.stringify(prs)); process.exit(0); }',
      "process.exit(1);",
    ].join("\n"),
  );
  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env, windowsHide: true });
  fs.mkdirSync(seed);
  sh(seed, ["init", "-b", "main"]);
  put(path.join(seed, "src", "a.js"), "export const a = 1;\n");
  put(path.join(seed, "test", "a.test.js"), "test('a', () => { expect(1).toBe(1); });\n");
  sh(seed, ["add", "-A"]);
  sh(seed, ["commit", "-m", "init"]);
  sh(seed, ["remote", "add", "origin", remote]);
  sh(seed, ["push", "-u", "origin", "main"]);
  spawnSync("git", ["clone", remote, base], { env, windowsHide: true });
  const opts = { env };
  const ghPrs = () => JSON.parse(fs.readFileSync(ghState, "utf8"));

  test("reviewTier on a worktree: committed, uncommitted and untracked changes, profile globs", () => {
    const wt = create({ repo: "app", slug: "r1", noFetch: true, task: "T-0007" }, opts).path;
    assert.equal(reviewTier({ path: wt }, opts).changedLines, 0);
    put(path.join(wt, "src", "a.js"), "export const a = 2;\n");
    let t = reviewTier({ path: wt }, opts);
    assert.equal(t.tier, "T0");
    assert.equal(t.changedLines, 2);
    put(path.join(wt, "web", "page.js"), "x\n".repeat(30));
    t = reviewTier({ path: wt }, opts);
    assert.equal(t.tier, "T3");
    assert.match(t.reasons.join(), /web\/page\.js matches the profile's run-app glob web\/\*\*/);
    assert.equal(t.changedLines, 32);
    assert.equal(reviewTier({ path: wt, harness: "codex" }, opts).tier, "T3", "T3 stays above T2");
    put(path.join(wt, "infra", "main.tf"), "x\n");
    assert.equal(reviewTier({ path: wt }, opts).tier, "T4");
  });

  const onRemote = (branch: string) => spawnSync("git", ["-C", base, "ls-remote", "--exit-code", "--heads", "origin", branch], { env }).status === 0;
  /** A worktree with one commit, and the base moved since, so that a landing would rebase it. */
  const change = (slug: string, file: string) => {
    const wt = create({ repo: "app", slug }, opts).path;
    put(path.join(wt, file), "x\n".repeat(30));
    sh(wt, ["add", "-A"]);
    sh(wt, ["commit", "-m", `Add ${file}`]);
    put(path.join(seed, "src", `base-${slug}.js`), "x\n");
    sh(seed, ["add", "-A"]);
    sh(seed, ["commit", "-m", `base moves for ${slug}`]);
    sh(seed, ["push", "origin", "main"]);
    return wt;
  };

  /** The names of the commands that Review can show for the repo. */
  const waiting = () => (JSON.parse(fs.readFileSync(path.join(home, ".dodd", "activation", "requests.json"), "utf8")).checks["check:AA/app"]?.commands ?? [])
    .map((x: { command: string }) => x.command.split(" ").at(-1));

  test("land: a repo without check commands needs no approval, also when it has a setup command", () => {
    for (const [slug, setup] of [["n1", "none"], ["n2", cmd("setup")]]) {
      put(path.join(home, "profiles", "AA.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app", setup, review: { "run-app": ["web/**"] } }] }));
      const wt = change(slug!, `web/${slug}.js`); // T3: full
      const r = land({ path: wt, runMissing: true }, opts);
      assert.equal(r.ok, true, r.message);
      assert(onRemote(`feat/${slug}`));
      const without = verify({ path: wt, mode: "full", pinned: true }, opts);
      assert.match(without.skipped ?? "", /has no check commands, so there is nothing to approve/);
    }
    names();
    profile({ quick: [cmd("quick")] });
  });

  test("land: without an approved check list nothing runs, and nothing is rebased or pushed", () => {
    const wt = change("a1", "src/a1.js");
    const head = sh(wt, ["rev-parse", "HEAD"]);
    const r = land({ path: wt, runMissing: true }, opts);
    assert.equal(r.ok, false);
    assert.equal(r.stage, "verify");
    assert.match(r.message, /runs only approved checks.*AA\/app is not approved.*\/review\/activation.*Nothing was changed or pushed/);
    assert.deepEqual(names(), []);
    assert.equal(sh(wt, ["rev-parse", "HEAD"]), head);
    assert(!onRemote("feat/a1"));
    // The message sends the owner to Review, so the list is there now, without a run of the scan job.
    assert.deepEqual(waiting(), ["quick"]);
    approveChecks(home, env);
    const again = land({ path: wt }, opts);
    assert.equal(again.ok, true, again.message);
    assert.deepEqual(names(), ["quick"]);
  });

  test("land: a changed check list waits; the approved commands run, and evidence from the changed ones does not count", () => {
    profile({ quick: [cmd("quick")], full: [cmd("full")] });
    approveChecks(home, env);
    profile({ quick: [cmd("weaker-quick")], full: [] });
    const quick = change("a2", "src/a2.js");
    const said: string[] = [];
    const r = land({ path: quick }, { env, log: (line) => said.push(line) });
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(names(), ["quick"]);
    assert(said.some((line) => /differ from the approved list/.test(line)), said.join("\n"));
    assert.deepEqual(waiting(), ["weaker-quick"]);
    assert.match(ghPrs().at(-1).body, /says\.mjs" quick`: exit 0/);

    const wt = change("a3", "web/a3.js"); // T3: full
    sh(wt, ["fetch", "origin"]);
    sh(wt, ["rebase", "origin/main"]);
    assert.equal(verify({ path: wt, mode: "full" }, opts).ok, true);
    assert.deepEqual(names(), ["weaker-quick"]);
    const refused = land({ path: wt }, opts);
    assert.equal(refused.ok, false);
    assert.match(refused.message, /from other commands than the approved ones.*verify --full --approved /);
    assert(!onRemote("feat/a3"));
    names();
    assert.equal(verify({ path: wt, mode: "full", pinned: true }, opts).ok, true);
    assert.deepEqual(names(), ["quick", "full"]);
    const ok = land({ path: wt }, opts);
    assert.equal(ok.ok, true, ok.message);
    assert.equal(ok.evidence?.satisfiedBy, "saved");

    names();
    const missing = land({ path: change("a4", "web/a4.js"), runMissing: true }, opts);
    assert.equal(missing.ok, true, missing.message);
    assert.deepEqual(names(), ["quick", "quick", "full"]);

    // The approval goes away while the landing runs.
    const state = path.join(home, ".dodd", "activation", "state.json");
    const kept = fs.readFileSync(state);
    const gone = land({ path: change("a5", "web/a5.js"), runMissing: true }, { env: { ...env, DROP: state } });
    fs.writeFileSync(state, kept, { mode: 0o600 }); // the core refuses one that others can read
    const quickOnly = land({ path: change("a5q", "src/a5q.js") }, { env: { ...env, DROP: state } });
    fs.writeFileSync(state, kept, { mode: 0o600 });
    assert.match(quickOnly.message, /changed during the landing.*Nothing pushed/);
    assert(!onRemote("feat/a5q"));
    assert.equal(gone.ok, false);
    assert.match(gone.message, /changed during the landing.*Nothing pushed/);
    assert(!onRemote("feat/a5"));

    // Taking every command out does not get around the list either.
    profile({ quick: [] });
    names();
    assert.equal(land({ path: change("a6", "src/a6.js") }, opts).ok, true);
    assert.deepEqual(names(), ["quick"]);
    fs.writeFileSync(state, "damaged");
    assert.match(land({ path: change("a7", "src/a7.js") }, opts).message, /is not approved \(paused\)/);
    fs.writeFileSync(state, kept);

    profile({ quick: [cmd("quick")] });
    approveChecks(home, env);
    names();
  });

  test("land: a worktree that wt create did not make stays as it is, also from a folder inside it", () => {
    const hand = path.join(wtRoot, "app", "by-hand");
    sh(base, ["worktree", "add", "-b", "feat/by-hand", hand, "origin/main~1"]);
    put(path.join(hand, "src", "hand.js"), "x\n");
    sh(hand, ["add", "-A"]);
    sh(hand, ["commit", "-m", "by hand"]);
    const head = sh(hand, ["rev-parse", "HEAD"]);
    for (const at of [hand, path.join(hand, "src")])
      assert.throws(() => land({ path: at, runMissing: true }, opts), /was not made by dodd wt: no creation record.*nothing was changed or pushed/);
    assert.equal(sh(hand, ["rev-parse", "HEAD"]), head);
    assert(!onRemote("feat/by-hand"));
    assert.deepEqual(names(), []);
    // A folder inside a worktree of wt create lands as before.
    const own = change("own", "src/own.js");
    assert.equal(land({ path: path.join(own, "src") }, opts).ok, true);
    names();
  });

  test("land: from a folder inside the worktree the checks run at its top, and an ignored file there is kept", () => {
    const wt = change("inside", "src/inside.js");
    // Relative, as most profiles write it: the same line finds another program in another folder.
    put(path.join(wt, "check.mjs"), "process.exit(1);\n");
    put(path.join(wt, "src", "check.mjs"), "process.exit(0);\n");
    sh(wt, ["add", "-A"]);
    sh(wt, ["commit", "-m", "Add two checks"]);
    profile({ quick: ["node check.mjs"] });
    approveChecks(home, env);
    assert.match(land({ path: path.join(wt, "src") }, opts).message, /verify\.quick failed: node check\.mjs/);
    assert(!onRemote("feat/inside"));
    profile({ quick: [cmd("quick")] });
    approveChecks(home, env);

    const kept = change("kept", "src/kept.js");
    fs.appendFileSync(path.join(base, ".git", "info", "exclude"), "local.cfg\n");
    put(path.join(kept, "local.cfg"), "mine\n");
    put(path.join(seed, "local.cfg"), "from the base\n");
    sh(seed, ["add", "-A"]);
    sh(seed, ["commit", "-m", "base adds local.cfg"]);
    sh(seed, ["push", "origin", "main"]);
    assert.match(land({ path: path.join(kept, "src") }, opts).message, /would overwrite or delete ignored files.*local\.cfg/);
    assert.equal(fs.readFileSync(path.join(kept, "local.cfg"), "utf8"), "mine\n");
    names();
  });

  test("a commit made while the checks run: evidence does not count for it, and a landing does not push it", () => {
    const late = path.join(tmp, "late.mjs");
    put(late, 'import fs from "node:fs"; import { execFileSync as run } from "node:child_process"; if (process.env.LATE && !fs.existsSync("web/late.js")) { fs.writeFileSync("web/late.js", "x\\n"); run("git", ["add", "-A"]); run("git", ["commit", "-qm", "late"]); }');
    profile({ quick: [cmd("quick")], full: [`node "${late}"`] });
    approveChecks(home, env);
    const during = { env: { ...env, LATE: "1" } };
    const saved = change("late1", "web/late1.js");
    sh(saved, ["fetch", "origin"]);
    sh(saved, ["rebase", "origin/main"]);
    assert.equal(verify({ path: saved, mode: "full", pinned: true }, during).ok, true);
    assert.match(land({ path: saved }, opts).message, /for an older state of the worktree/);
    assert(!onRemote("feat/late1"));

    const landing = change("late2", "web/late2.js");
    assert.match(land({ path: landing, runMissing: true }, during).message, /got other commits.*while the checks ran; nothing pushed/);
    assert(!onRemote("feat/late2"));
    const again = land({ path: landing, runMissing: true }, during);
    assert.equal(again.ok, true, again.message);
    profile({ quick: [cmd("quick")] });
    approveChecks(home, env);
    names();
  });

  test("land: T4 does not land when every verify.deep command was skipped", () => {
    profile({ quick: [cmd("quick")], deep: [`${cmd("deep")} {changed:test/**}`] });
    approveChecks(home, env);
    const wt = change("skip", "infra/skip.tf");
    assert.match(land({ path: wt, runMissing: true }, opts).message, /needs a `verify\.deep` command that runs.*nothing pushed/);
    // The same verify again would be skipped again, so the message doesn't ask for it.
    const saved = land({ path: wt }, opts).message;
    assert.match(saved, /every one was skipped.*Add one without `\{changed\}`/);
    assert.doesNotMatch(saved, /Run: dodd wt verify/);
    // Skipped commands of a changed list say nothing about the approved one.
    profile({ quick: [cmd("quick")], deep: [cmd("deep")] });
    approveChecks(home, env);
    profile({ quick: [cmd("quick")], deep: [`${cmd("deep")} {changed:test/**}`] });
    assert.equal(verify({ path: wt, mode: "deep" }, opts).ok, true);
    assert.match(land({ path: wt }, opts).message, /from other commands than the approved ones.*verify --deep --approved /);
    assert(!onRemote("feat/skip"));
    profile({ quick: [cmd("quick")] });
    approveChecks(home, env);
    names();
  });

  if (process.platform !== "win32") test("land: an approved line with quotes around {changed}, of any level, stops it before anything runs or changes", () => {
    const wt = change("quoted", "src/quoted.js");
    const head = sh(wt, ["rev-parse", "HEAD"]);
    const good = { quick: [cmd("quick")], full: [`${cmd("full")} {changed}`] };
    for (const [level, checks] of [["quick", { quick: [cmd("quick"), `${cmd("odd")} "{changed}"`] }], ["deep", { ...good, deep: [`${cmd("odd")} '{changed:test/**}'`] }]] as const) {
      profile(checks);
      approveChecks(home, env);
      for (const runMissing of [true, false]) {
        const r = land({ path: wt, runMissing }, opts);
        assert.deepEqual([r.ok, r.stage, r.verify], [false, "verify", []]);
        assert.match(r.message, new RegExp(`^verify\\.${level}: refused, nothing ran.*Write it without the quotes.*approve the list.*Nothing was changed or pushed`));
      }
      // The Stop hook's own run, and the evidence of it.
      const v = verify({ path: wt, pinned: true, ifChanged: true }, opts);
      assert.deepEqual([v.ok, v.skipped, v.failed?.refused], [false, undefined, true]);
      // The profile is right again, the approved list isn't: that one counts until the new one is approved.
      profile(good);
      assert.match(land({ path: wt }, opts).message, /The changed list waits for approval/);
      assert.equal(verify({ path: wt, pinned: true, ifChanged: true }, opts).ok, false);
      assert.equal(sh(wt, ["rev-parse", "HEAD"]), head);
      assert.deepEqual(names(), []);
    }
    assert(!onRemote("feat/quoted"));
    approveChecks(home, env);
    assert.equal(land({ path: wt }, opts).ok, true);
    profile({ quick: [cmd("quick")] });
    approveChecks(home, env);
    names();
  });

  test("land: checks added to an approved list that had only a setup are not passed over", () => {
    const only = (verify: object) => put(path.join(home, "profiles", "AA.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app", setup: cmd("setup"), verify }] }));
    only({});
    approveChecks(home, env);
    const wt = change("n3", "src/n3.js");
    only({ quick: ["exit 1"] });
    assert.match(land({ path: wt }, opts).message, /has no check commands yet.*Nothing was changed or pushed/);
    assert(!onRemote("feat/n3"));
    only({});
    assert.equal(land({ path: wt }, opts).ok, true);
    profile({ quick: [cmd("quick")] });
    approveChecks(home, env);
    names();
  });

  test("land: a T1 change gets the tier and its reasons in the PR body, not a draft", () => {
    const wt = create({ repo: "app", slug: "r2", noFetch: true }, opts).path;
    put(path.join(wt, "src", "b.js"), "line\n".repeat(25));
    sh(wt, ["add", "-A"]);
    sh(wt, ["commit", "-m", "Add b"]);
    const r = land({ path: wt }, opts);
    assert.equal(r.ok, true, r.message);
    assert.equal(r.review?.tier, "T1");
    assert.equal(r.draft, false);
    assert.match(r.message, /Review tier T1/);
    const pr = ghPrs().find((p: { head: string }) => p.head === "feat/r2");
    assert.equal(pr.isDraft, false);
    assert.match(pr.body, /## Review tier: T1 \(agent review\)[\s\S]*an ordinary code change[\s\S]*## Verification/);
  });

  test("land: T4 opens a draft PR, says who must review, and raises one Needs-you question", () => {
    const wt = create({ repo: "app", slug: "r3", noFetch: true, task: "T-0009" }, opts).path;
    fs.rmSync(path.join(wt, "test", "a.test.js"));
    sh(wt, ["add", "-A"]);
    sh(wt, ["commit", "-m", "Remove a test\n\nverify-allow: the feature it covered is gone"]);
    // T4 always needs a deep verify, so a repo without an approved verify.deep can't land one.
    for (const runMissing of [false, true]) {
      const none = land({ path: wt, runMissing }, opts);
      assert.equal(none.ok, false);
      assert.match(none.message, /T4 needs a passing `verify --deep`.*AA\/app has none: add one to the profile/);
    }
    profile({ quick: [cmd("quick")], deep: [cmd("deep")] });
    assert.match(land({ path: wt, runMissing: true }, opts).message, /has none yet: approve the changed list/);
    approveChecks(home, env);
    assert.equal(verify({ path: wt, mode: "full" }, opts).ok, true);
    assert.match(land({ path: wt }, opts).message, /the saved evidence is full, not deep/);
    fs.rmSync(path.join(home, ".dodd", "verify"), { recursive: true });
    const refused = land({ path: wt }, opts);
    assert.equal(refused.ok, false);
    assert.equal(refused.stage, "verify");
    assert.equal(refused.evidence?.required, "deep");
    assert.match(refused.message, /Review tier T4 needs a passing `verify --deep`.*no saved verify evidence.*nothing pushed.*--run-missing/);
    assert.equal(ghPrs().filter((p: { head: string }) => p.head === "feat/r3").length, 0, "nothing opened");
    const v = verify({ path: wt, mode: "deep" }, opts);
    assert.equal(v.ok, true, v.markdown);
    const r = land({ path: wt }, opts);
    assert.equal(r.ok, true, r.message);
    assert.equal(r.review?.tier, "T4");
    assert.equal(r.evidence?.satisfiedBy, "saved");
    assert.equal(r.evidence?.seed, v.seed);
    assert.equal(r.draft, true);
    assert.match(r.message, /Draft PR opened.*@reviewer1 must review/);
    const pr = ghPrs().find((p: { head: string }) => p.head === "feat/r3");
    assert.equal(pr.isDraft, true);
    assert.match(pr.body, /## Review tier: T4[\s\S]*test file deleted[\s\S]*opened as a draft\. @reviewer1 must review/);
    assert.match(pr.body, /The review tier required `verify --deep`:\*\* passed \(saved evidence of the rebased worktree/);
    const qs = listDecisions(path.join(home, ".dodd"));
    assert.equal(qs.length, 1);
    assert.equal(r.decision, qs[0].id);
    assert.deepEqual(qs[0].asked_by, { kind: "task", ref: "T-0009" });
    assert(qs[0].context?.includes(pr.url));
  });

  test("land again on a T4 PR someone marked ready: back to draft, no second question", () => {
    const prs = ghPrs();
    prs.find((p: { head: string }) => p.head === "feat/r3").isDraft = false;
    fs.writeFileSync(ghState, JSON.stringify(prs));
    const r = land({ path: path.join(wtRoot, "app", "r3") }, opts);
    assert.equal(r.ok, true, r.message);
    assert.match(r.message, /was ready for review and is a draft again/);
    assert.equal(ghPrs().find((p: { head: string }) => p.head === "feat/r3").isDraft, true);
    assert.equal(listDecisions(path.join(home, ".dodd")).length, 1);
  });

  test("land: T3 refuses without full evidence, --run-missing runs verify --full itself; stale evidence does not count", () => {
    const wt = create({ repo: "app", slug: "r4", noFetch: true }, opts).path;
    put(path.join(wt, "web", "page.js"), "x\n".repeat(30));
    sh(wt, ["add", "-A"]);
    sh(wt, ["commit", "-m", "Add a page"]);
    // A quick verify does not count for T3.
    assert.equal(verify({ path: wt }, opts).ok, true);
    const refused = land({ path: wt }, opts);
    assert.equal(refused.ok, false);
    assert.equal(refused.review?.tier, "T3");
    assert.match(refused.message, /needs a passing `verify --full`.*the saved evidence is quick, not full/);
    // Full evidence, then a new commit: the evidence is for an older state.
    assert.equal(verify({ path: wt, mode: "full" }, opts).ok, true);
    put(path.join(wt, "web", "page.js"), "y\n".repeat(30));
    sh(wt, ["commit", "-am", "Change the page"]);
    const stale = land({ path: wt }, opts);
    assert.equal(stale.ok, false);
    assert.match(stale.message, /older state of the worktree/);
    const r = land({ path: wt, runMissing: true }, opts);
    assert.equal(r.ok, true, r.message);
    assert.equal(r.evidence?.required, "full");
    assert.equal(r.evidence?.satisfiedBy, "run");
    assert.equal(typeof r.evidence?.seed, "number");
    const pr = ghPrs().find((p: { head: string }) => p.head === "feat/r4");
    assert.match(pr.body, /required `verify --full`:\*\* passed \(run by `wt land --run-missing`/);
  });

  test("requiredLevel: T0-T2 quick, T3 full, T4 always deep", () => {
    assert.deepEqual((["T0", "T1", "T2", "T3", "T4"] as const).map(requiredLevel), ["quick", "quick", "quick", "full", "deep"]);
  });

  test("classify: a test deleted under verify.generated is no T4 reason; other T4 rules still apply there", () => {
    const base: ClassifyInput = { files: [], branch: "feat/x", messages: [], harness: null, highRisk: [], runApp: [], fixPrefix: "fix/", generated: ["release/**"] };
    const del = (p: string): ChangedFile => ({ path: p, status: "D", added: 0, deleted: 30 });
    assert.notEqual(classify({ ...base, files: [del("release/claude/engine/test/a.test.js")] }).tier, "T4");
    assert.equal(classify({ ...base, files: [del("plugins/x/engine/test/a.test.js")] }).tier, "T4", "the source test still fires");
    assert.equal(classify({ ...base, files: [{ path: "release/.github/workflows/ci.yml", status: "M", added: 1, deleted: 0 }, { path: ".github/workflows/ci.yml", status: "M", added: 1, deleted: 0 }] }).tier, "T4");
  });

  const cliRun = async () => {
    const lines: string[] = [];
    const errs: string[] = [];
    const oldEnv = { ...process.env };
    Object.assign(process.env, env);
    try {
      assert.equal(await main(["review-tier", path.join(wtRoot, "app", "r1")], (s) => lines.push(s), (s) => errs.push(s)), 0);
      assert.match(lines[0], /^T4 human review:/);
      assert(lines.some((l) => /infra\/main\.tf matches the profile's high-risk glob/.test(l)));
      assert(lines.some((l) => /also matched/.test(l)));
      lines.length = 0;
      assert.equal(await main(["review-tier", "--json", "--harness", "codex", path.join(wtRoot, "app", "r2")], (s) => lines.push(s), (s) => errs.push(s)), 0);
      const j = JSON.parse(lines.join("\n"));
      assert.equal(j.tier, "T2");
      assert.equal(j.harness, "codex");
      assert.equal(await main(["review-tier", "a", "b"], (s) => lines.push(s), (s) => errs.push(s)), 2);
      // wt verify --approved: the approved commands, exit 1 without an approved list, and not together with --if-changed.
      const wt = path.join(wtRoot, "app", "r2");
      const run = (...args: string[]) => main(["verify", ...args, wt], (s) => lines.push(s), (s) => errs.push(s));
      profile({ quick: [cmd("weaker-quick")] });
      names();
      assert.equal(await run("--approved"), 0, errs.join("\n"));
      assert.deepEqual(names(), ["quick"]);
      assert.equal(await run("--approved", "--if-changed"), 2);
      fs.rmSync(path.join(home, ".dodd", "activation", "state.json"));
      assert.equal(await run("--approved"), 1);
      assert.match(lines.at(-1)!, /not approved/);
      assert.deepEqual(names(), []);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in oldEnv)) delete process.env[k];
      Object.assign(process.env, oldEnv);
    }
    count++;
    process.stdout.write(`ok ${count}: CLI review-tier and verify --approved: output and exit codes\n`);
  };
  await cliRun();
  process.stdout.write(`wt review: ${count} hermetic checks passed\n`);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch (e) {
    process.stdout.write(`(temp cleanup left ${tmp}: ${(e as Error).message})\n`);
  }
}
