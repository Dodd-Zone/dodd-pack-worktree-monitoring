// Hermetic tests for the per-repo gh account (`ghUser`) and `prAssignee`: a
// stubbed gh logs every call with the GH_TOKEN it received, so the tests check
// that the account's token goes only to that repo's calls, that a missing
// account is an error (no fallback), and that the token is never reported.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { stringify } from "yaml";
import { approveChecks } from "./approve.testkit.ts";
import { main } from "./cli.ts";
import { resetUserTokens } from "./exec.ts";
import { loadProfiles, ProfileError } from "./profiles.ts";
import { create, land, list, WtError } from "./wt.ts";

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

const SECRET = "TOKEN-person1-do-not-print";
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-ghuser-")));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_TERMINAL_PROMPT: "0",
  // The machine's default account, as gh would see it: must never reach a ghUser repo.
  GH_TOKEN: "WORK-DEFAULT-TOKEN",
};
delete env.DODD_GH_ACCOUNTS;
delete env.JARVIS_HOME;
delete env.CLAUDE_CODE_SESSION_ID;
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
  const ghState = path.join(tmp, "gh-state.json");
  const ghCalls = path.join(tmp, "gh-calls.jsonl");
  const fakeGh = path.join(tmp, "fake-gh.mjs");
  env.DODD_HOME = home;
  env.DODD_WT_GH = fakeGh;
  env.FAKE_GH_STATE = ghState;
  env.FAKE_GH_CALLS = ghCalls;
  env.FAKE_GH_SECRET = SECRET;
  const bases = { plain: path.join(tmp, "plain"), personal: path.join(tmp, "personal"), missing: path.join(tmp, "missing"), staged: path.join(tmp, "staged") };
  const repo = (name: keyof typeof bases, extra: Record<string, unknown> = {}) => ({ name, base: bases[name], remote: `owner/${name}`, verify: { quick: ['node -e "process.exit(0)"'] }, ...extra });

  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }] }));
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot, prAssignee: "work1" }));
  put(
    path.join(home, "profiles", "AA.yaml"),
    stringify({ repos: [repo("plain"), repo("personal", { ghUser: "person1", prAssignee: "person1" }), repo("missing", { ghUser: "nobody" }), repo("staged", { baseRef: "origin/stage" })] }),
  );
  fs.writeFileSync(ghState, "[]");
  put(
    fakeGh,
    [
      'import fs from "node:fs";',
      "const a = process.argv.slice(2);",
      'fs.appendFileSync(process.env.FAKE_GH_CALLS, JSON.stringify({ args: a, token: process.env.GH_TOKEN ?? null }) + "\\n");',
      "const val = (n) => a[a.indexOf(n) + 1];",
      'if (a[0] === "auth" && a[1] === "token") {',
      '  if (val("--user") === "person1") { console.log(process.env.FAKE_GH_SECRET); process.exit(0); }',
      '  console.error("no oauth token found for github.com account " + val("--user")); process.exit(1);',
      "}",
      'const prs = JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, "utf8"));',
      'if (a[0] === "pr" && a[1] === "list") { console.log(JSON.stringify(prs.filter((p) => p.repo === val("--repo") && p.head === val("--head")).map(({ number, state, url, isDraft }) => ({ number, state, url, isDraft })))); process.exit(0); }',
      'if (a[0] === "pr" && a[1] === "create") {',
      '  const n = prs.length + 1; const url = "https://github.com/" + val("--repo") + "/pull/" + n;',
      '  prs.push({ number: n, state: "OPEN", url, isDraft: a.includes("--draft"), repo: val("--repo"), head: val("--head"), assignee: val("--assignee") });',
      "  fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(prs)); console.log(url); process.exit(0);",
      "}",
      "process.exit(1);",
    ].join("\n"),
  );
  const calls = (): Array<{ args: string[]; token: string | null }> =>
    fs.existsSync(ghCalls) ? fs.readFileSync(ghCalls, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const clearCalls = () => fs.rmSync(ghCalls, { force: true });

  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env, windowsHide: true });
  fs.mkdirSync(seed);
  sh(seed, ["init", "-b", "main"]);
  put(path.join(seed, "a.txt"), "a\n");
  sh(seed, ["add", "-A"]);
  sh(seed, ["commit", "-m", "init"]);
  sh(seed, ["remote", "add", "origin", remote]);
  sh(seed, ["push", "-u", "origin", "main"]);
  // A stage branch one commit ahead of main, for a repo whose baseRef is origin/stage.
  sh(seed, ["switch", "-c", "stage"]);
  put(path.join(seed, "s.txt"), "on stage\n");
  sh(seed, ["add", "-A"]);
  sh(seed, ["commit", "-m", "stage only"]);
  sh(seed, ["push", "-u", "origin", "stage"]);
  const stageTip = sh(seed, ["rev-parse", "HEAD"]);
  sh(seed, ["switch", "main"]);
  for (const b of Object.values(bases)) spawnSync("git", ["clone", remote, b], { env, windowsHide: true });
  const opts = { env };
  const commitIn = (wt: string, file: string) => {
    put(path.join(wt, file), "x\n");
    sh(wt, ["add", "-A"]);
    sh(wt, ["commit", "-m", `Add ${file}`]);
  };

  test("schema: ghUser and prAssignee per repo; a bad ghUser is rejected", () => {
    const p = loadProfiles(home);
    const personal = p.repos.find((r) => r.name === "personal")!;
    assert.equal(personal.ghUser, "person1");
    assert.equal(personal.prAssignee, "person1");
    assert.equal(p.repos.find((r) => r.name === "plain")!.ghUser, undefined);
    const bad = path.join(tmp, "bad-ws");
    put(path.join(bad, "profiles", "_defaults.yaml"), stringify({ wtRoot }));
    put(path.join(bad, "profiles", "AA.yaml"), stringify({ repos: [{ name: "x", base: bases.plain, remote: "o/x", ghUser: "not a login!", prAssignee: "" }] }));
    assert.throws(() => loadProfiles(bad), (e: unknown) => e instanceof ProfileError && /ghUser: a GitHub login/.test(e.message) && /prAssignee/.test(e.message));
  });

  approveChecks(home, env);

  test("land with ghUser: every gh call for that repo carries that account's token; the repo's prAssignee is used", () => {
    resetUserTokens();
    clearCalls();
    const wt = create({ repo: "personal", slug: "p1", noFetch: true }, opts).path;
    commitIn(wt, "p.txt");
    const r = land({ path: wt }, opts);
    assert.equal(r.ok, true, r.message);
    const prCalls = calls().filter((c) => c.args[0] === "pr");
    assert(prCalls.length >= 2, JSON.stringify(prCalls));
    assert(prCalls.every((c) => c.token === SECRET), "pr list and pr create both ran as person1");
    const auth = calls().filter((c) => c.args[0] === "auth");
    assert.deepEqual(auth.map((c) => c.args), [["auth", "token", "--user", "person1"]], "one lookup, cached");
    assert.equal(auth[0].token, null, "the lookup itself does not get the default GH_TOKEN");
    const create_ = prCalls.find((c) => c.args[1] === "create")!;
    assert.equal(create_.args[create_.args.indexOf("--assignee") + 1], "person1");
    assert(!JSON.stringify(r).includes(SECRET), "the token is not in the result");
    assert(!fs.readdirSync(path.join(home, ".dodd"), { recursive: true }).some((f) => fs.statSync(path.join(home, ".dodd", String(f))).isFile() && fs.readFileSync(path.join(home, ".dodd", String(f)), "utf8").includes(SECRET)), "the token is not written to state");
  });

  test("land without ghUser: gh keeps the default environment and the default prAssignee", () => {
    clearCalls();
    const wt = create({ repo: "plain", slug: "q1", noFetch: true }, opts).path;
    commitIn(wt, "q.txt");
    const r = land({ path: wt }, opts);
    assert.equal(r.ok, true, r.message);
    const prCalls = calls().filter((c) => c.args[0] === "pr");
    assert(prCalls.every((c) => c.token === "WORK-DEFAULT-TOKEN"), JSON.stringify(prCalls));
    assert(!calls().some((c) => c.args[0] === "auth"));
    const create_ = prCalls.find((c) => c.args[1] === "create")!;
    assert.equal(create_.args[create_.args.indexOf("--assignee") + 1], "work1");
  });

  test("list: PR lookups use each repo's own account", () => {
    clearCalls();
    const rows = list({}, opts);
    assert.equal(rows.find((e) => e.branch === "feat/p1")!.pr?.number, 1);
    assert.equal(rows.find((e) => e.branch === "feat/q1")!.pr?.number, 2);
    for (const c of calls().filter((x) => x.args[0] === "pr")) {
      const slug = c.args[c.args.indexOf("--repo") + 1];
      assert.equal(c.token, slug === "owner/personal" ? SECRET : "WORK-DEFAULT-TOKEN", slug);
    }
  });

  test("a ghUser gh has no token for: land stops before rebase or push, with a clear error and no fallback", () => {
    resetUserTokens();
    clearCalls();
    const wt = create({ repo: "missing", slug: "m1", noFetch: true }, opts).path;
    commitIn(wt, "m.txt");
    assert.throws(() => land({ path: wt }, opts), (e: unknown) => e instanceof WtError && /missing: gh has no token for account "nobody"/.test(e.message) && /gh auth login/.test(e.message));
    assert(!calls().some((c) => c.args[0] === "pr"), "no gh pr call with any other account");
    assert.equal(spawnSync("git", ["-C", bases.missing, "ls-remote", "--exit-code", "--heads", "origin", "feat/m1"], { env }).status, 2, "nothing pushed");
    assert.throws(() => list({}, opts), /gh has no token for account "nobody"/, "list does not silently show PR state as unknown");
    assert.equal(list({ noPr: true }, opts).length, 3, "--no-pr still works");
  });

  test("baseRef origin/stage: create branches from stage and land opens the PR into stage", () => {
    clearCalls();
    const wt = create({ repo: "staged", slug: "s1", noFetch: true }, opts).path;
    assert.equal(sh(wt, ["rev-parse", "HEAD"]), stageTip, "the worktree starts at origin/stage, not origin/main");
    commitIn(wt, "t.txt");
    const r = land({ path: wt }, opts);
    assert.equal(r.ok, true, r.message);
    const create_ = calls().find((c) => c.args[0] === "pr" && c.args[1] === "create")!;
    assert.equal(create_.args[create_.args.indexOf("--base") + 1], "stage");
    assert.equal(create_.args[create_.args.indexOf("--repo") + 1], "owner/staged");
  });

  const cliRun = async () => {
    const lines: string[] = [];
    const errs: string[] = [];
    const oldEnv = { ...process.env };
    Object.assign(process.env, env);
    try {
      assert.equal(await main(["list"], (s) => lines.push(s), (s) => errs.push(s)), 2);
      assert.match(errs.join("\n"), /gh has no token for account "nobody"/);
      assert(!errs.join("\n").includes(SECRET) && !lines.join("\n").includes(SECRET));
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in oldEnv)) delete process.env[k];
      Object.assign(process.env, oldEnv);
    }
    count++;
    process.stdout.write(`ok ${count}: CLI: a missing account is exit 2 with the message\n`);
  };
  await cliRun();
  process.stdout.write(`wt gh account: ${count} hermetic checks passed\n`);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch (e) {
    process.stdout.write(`(temp cleanup left ${tmp}: ${(e as Error).message})\n`);
  }
}
