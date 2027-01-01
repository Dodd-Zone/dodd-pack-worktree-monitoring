// Hermetic tests for `wt verify`: a throwaway workspace, bare remote and base
// clone under the OS temp folder. Nothing touches the real workspace or GitHub.
//
// The skip markers below are built by concatenation on purpose: this file is a
// test file itself, and a literal marker would trip the anti-gaming check when
// the core is verified.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { stringify } from "yaml";
import { main } from "./cli.ts";
import { create } from "./wt.ts";
import { expandCommand, freshEvidence, gamingCheck, isTestFile, verify, VERIFY_TAIL_LINES } from "./verify.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-verify-")));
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
const SKIP = "it" + "." + "skip(";
const XIT = "x" + "it(";
const IGNORE = "@" + "Ignore";

const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_TERMINAL_PROMPT: "0",
  DODD_WT_GH: "off",
  CLAUDE_CODE_SESSION_ID: "sess-verify",
};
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
  env.DODD_HOME = home;

  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }] }));
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot }));
  put(
    path.join(home, "profiles", "AA.yaml"),
    stringify({
      repos: [
        {
          name: "app",
          base,
          remote: "owner/app",
          verify: {
            quick: ["node -e \"for (let i = 1; i <= 50; i++) console.log('line ' + i)\"", 'node -e "process.exit(process.env.WT_FAIL ? 3 : 0)"', 'node -e "process.exit(0)"'],
            full: ['node -e "console.log(\'full ran\')"'],
          },
        },
      ],
    }),
  );

  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env, windowsHide: true });
  fs.mkdirSync(seed);
  sh(seed, ["init", "-b", "main"]);
  put(path.join(seed, "src", "app.js"), "export const a = 1;\n");
  put(path.join(seed, "test", "app.test.js"), ["test('a', () => {", "  expect(1).toBe(1);", "  expect(2).toBe(2);", "  expect(3).toBe(3);", "});", ""].join("\n"));
  put(path.join(seed, "test", "old.test.js"), "test('old', () => { expect(true).toBe(true); });\n");
  sh(seed, ["add", "-A"]);
  sh(seed, ["commit", "-m", "init"]);
  sh(seed, ["remote", "add", "origin", remote]);
  sh(seed, ["push", "-u", "origin", "main"]);
  spawnSync("git", ["clone", remote, base], { env, windowsHide: true });
  const opts = { env };

  test("isTestFile knows the common layouts", () => {
    for (const p of ["test/a.js", "src/__tests__/x.ts", "a.spec.tsx", "cypress/e2e/x.cy.ts", "services/wt/src/selftest.ts", "hooks/git-guard.selftest.mjs", "pkg/test_x.py", "x_test.go", "FooTest.java", "BarTests.cs"])
      assert(isTestFile(p), p);
    for (const p of ["src/app.js", "docs/testing.md", "latest.ts", "contest/x.js"]) assert(!isTestFile(p), p);
  });

  const wt = create({ repo: "app", slug: "v1", noFetch: true }, opts).path;

  test("--if-changed skips a worktree with no changes against baseRef", () => {
    const r = verify({ path: wt, ifChanged: true }, opts);
    assert.match(r.skipped ?? "", /no changes against origin\/main/);
    assert.equal(r.commands.length, 0);
    assert(!fs.existsSync(r.evidenceFile));
  });

  test("verify --quick: runs every quick command in the worktree, keeps the last 40 lines, writes the evidence", () => {
    put(path.join(wt, "src", "app.js"), "export const a = 2;\n");
    const r = verify({ path: wt }, opts);
    assert.equal(r.ok, true, r.markdown);
    assert.equal(r.commands.length, 3);
    assert.equal(r.commands[0].exit, 0);
    const lines = r.commands[0].tail.split("\n");
    assert.equal(lines.length, VERIFY_TAIL_LINES);
    assert.equal(lines.at(-1), "line 50");
    assert.equal(lines[0], "line 11");
    assert.equal(r.evidenceFile, path.join(home, ".dodd", "verify", "app", "feat-v1.md"));
    const md = fs.readFileSync(r.evidenceFile, "utf8");
    assert.match(md, /## Verify \(quick\): PASS/);
    assert.match(md, /Test-gaming check: clean/);
    assert(fs.existsSync(r.evidenceFile.replace(/\.md$/, ".json")));
    assert(!r.commands.some((c) => c.command.includes("full ran")));
  });

  test("--if-changed skips when nothing changed since the last verify, runs again after an edit", () => {
    const skipped = verify({ path: wt, ifChanged: true }, opts);
    assert.match(skipped.skipped ?? "", /unchanged since the last verify/);
    assert.equal(skipped.ok, true);
    put(path.join(wt, "src", "app.js"), "export const a = 3;\n");
    const ran = verify({ path: wt, ifChanged: true }, opts);
    assert.equal(ran.skipped, undefined);
    assert.equal(ran.commands.length, 3);
    // A quick verify does not satisfy --full --if-changed.
    const full = verify({ path: wt, mode: "full", ifChanged: true }, opts);
    assert.equal(full.skipped, undefined);
    assert.equal(full.commands.length, 4);
    assert.match(full.commands[3].tail, /full ran/);
  });

  test("a failing command stops the run, lists the rest as not run, and fails verify", () => {
    const r = verify({ path: wt }, { env: { ...env, WT_FAIL: "1" } });
    assert.equal(r.ok, false);
    assert.equal(r.failed?.exit, 3);
    assert.match(r.failed?.command ?? "", /WT_FAIL/);
    assert.deepEqual(r.notRun, ['node -e "process.exit(0)"']);
    assert.match(fs.readFileSync(r.evidenceFile, "utf8"), /FAIL[\s\S]*Not run/);
  });

  test("anti-gaming: a skip marker added to a test file fails; the same text in source code does not", () => {
    put(path.join(wt, "src", "app.js"), `export const a = 3; // mentions ${SKIP} in a string\n`);
    assert.equal(gamingCheck(wt, "origin/main", env).findings.length, 0);
    put(path.join(wt, "test", "app.test.js"), fs.readFileSync(path.join(wt, "test", "app.test.js"), "utf8").replace("test('a'", `${SKIP}'a'`));
    const g = gamingCheck(wt, "origin/main", env);
    assert.equal(g.ok, false);
    assert.equal(g.findings[0].kind, "skip-marker");
    assert.equal(g.findings[0].file, "test/app.test.js");
    const r = verify({ path: wt }, opts);
    assert.equal(r.ok, false, "commands pass but the gaming check fails verify");
    assert(r.commands.every((c) => c.exit === 0));
    sh(wt, ["checkout", "--", "test/app.test.js"]);
  });

  test("anti-gaming: an untracked new test file with an x-marker or an Ignore annotation is caught", () => {
    put(path.join(wt, "test", "new.test.js"), `${XIT}'n', () => {});\n`);
    put(path.join(wt, "src", "test", "FooTest.java"), `${IGNORE}\npublic void t() {}\n`);
    const kinds = gamingCheck(wt, "origin/main", env).findings.map((f) => `${f.kind} ${f.file}`);
    assert(kinds.includes("skip-marker test/new.test.js"), kinds.join("; "));
    assert(kinds.includes("skip-marker src/test/FooTest.java"), kinds.join("; "));
    fs.rmSync(path.join(wt, "test", "new.test.js"));
    fs.rmSync(path.join(wt, "src", "test"), { recursive: true });
  });

  test("anti-gaming: a deleted test file and a net removal of assertions fail", () => {
    fs.rmSync(path.join(wt, "test", "old.test.js"));
    put(path.join(wt, "test", "app.test.js"), ["test('a', () => {", "  expect(1).toBe(1);", "});", ""].join("\n"));
    const g = gamingCheck(wt, "origin/main", env);
    const kinds = g.findings.map((f) => f.kind).sort();
    assert.deepEqual(kinds, ["assertions-removed", "deleted-test"]);
    // Committed changes count too (the diff is against the merge base, not HEAD).
    sh(wt, ["add", "-A"]);
    sh(wt, ["commit", "-m", "trim tests"]);
    assert.equal(gamingCheck(wt, "origin/main", env).findings.length, 2);
  });

  test("anti-gaming: verify-allow in the latest commit message lets findings through, reported", () => {
    sh(wt, ["commit", "--allow-empty", "-m", "Drop the old test\n\nverify-allow: old.test.js covered a removed feature"]);
    const r = verify({ path: wt }, opts);
    assert.equal(r.ok, true, r.markdown);
    assert.equal(r.gaming.allowed, "old.test.js covered a removed feature");
    assert.equal(r.gaming.findings.length, 2);
    assert.match(r.markdown, /findings allowed[\s\S]*verify-allow: old\.test\.js/);
  });

  const cliRun = async () => {
    const lines: string[] = [];
    const errs: string[] = [];
    const oldEnv = { ...process.env };
    Object.assign(process.env, env);
    try {
      assert.equal(await main(["verify", "--json", wt], (s) => lines.push(s), (s) => errs.push(s)), 0);
      const data = JSON.parse(lines.join("\n"));
      assert.equal(data.ok, true);
      assert.equal(data.markdown, undefined);
      lines.length = 0;
      assert.equal(await main(["verify", "--if-changed", wt], (s) => lines.push(s), (s) => errs.push(s)), 0);
      assert.match(lines.join("\n"), /Verify skipped: unchanged/);
      lines.length = 0;
      process.env.WT_FAIL = "1";
      put(path.join(wt, "src", "app.js"), "export const a = 4;\n");
      assert.equal(await main(["verify", wt], (s) => lines.push(s), (s) => errs.push(s)), 1);
      assert.match(lines.join("\n"), /FAIL[\s\S]*evidence: /);
      assert.equal(await main(["verify", "--quick", "--full", wt], (s) => lines.push(s), (s) => errs.push(s)), 2);
      assert.equal(await main(["verify", tmp], (s) => lines.push(s), (s) => errs.push(s)), 2, "not a worktree of a profiled repo");
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in oldEnv)) delete process.env[k];
      Object.assign(process.env, oldEnv);
    }
    count++;
    process.stdout.write(`ok ${count}: CLI exit codes and output\n`);
  };
  await cliRun();

  // ---- deep verify, levels, seed, placeholders, generated, quarantine (unit U4)
  const deepBase = path.join(tmp, "deep");
  spawnSync("git", ["clone", remote, deepBase], { env, windowsHide: true });
  const profileFile = path.join(home, "profiles", "AA.yaml");
  const appRepo = {
    name: "app",
    base,
    remote: "owner/app",
    verify: {
      quick: ["node -e \"for (let i = 1; i <= 50; i++) console.log('line ' + i)\"", 'node -e "process.exit(process.env.WT_FAIL ? 3 : 0)"', 'node -e "process.exit(0)"'],
      full: ['node -e "console.log(\'full ran\')"'],
    },
  };
  const deepRepo = {
    name: "deep",
    base: deepBase,
    remote: "owner/app",
    verify: {
      quick: ["node -e \"console.log('quick seed=' + process.env.DODD_TEST_SEED)\""],
      full: ['node -e "console.log(\'full ran\')"'],
      deep: [
        'node -e "console.log(\'deep seed {seed}\')"',
        'node -e "console.log(\'changed:\' + process.argv.slice(1).join(\'|\'))" {changed:src/**/*.js}',
        'node -e "console.log(\'docs:\' + process.argv.slice(1).join(\'|\'))" {changed:docs/**}',
      ],
      generated: ["gen/**"],
    },
    flaky: {
      quarantine: [
        { test: "test/x.test.js", reason: "race in the fixture", until: "2099-01-01", by: "t" },
        { test: "test/y.test.js", reason: "old flake", until: "2020-01-01", by: "t" },
      ],
    },
  };
  put(profileFile, stringify({ repos: [appRepo, deepRepo] }));
  const dwt = create({ repo: "deep", slug: "d1", noFetch: true }, opts).path;
  put(path.join(dwt, "src", "app.js"), "export const a = 5;\n");
  put(path.join(dwt, "gen", "mirror.js"), "x\n");

  const profilesExit = async (repo: unknown): Promise<{ code: number; text: string }> => {
    put(profileFile, stringify({ repos: [appRepo, repo] }));
    const lines: string[] = [];
    const oldEnv = { ...process.env };
    Object.assign(process.env, env);
    try {
      const code = await main(["verify", dwt], () => {}, (s) => lines.push(s));
      return { code, text: lines.join("\n") };
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in oldEnv)) delete process.env[k];
      Object.assign(process.env, oldEnv);
      put(profileFile, stringify({ repos: [appRepo, deepRepo] }));
    }
  };
  {
    const typo = await profilesExit({ ...deepRepo, verify: { ...deepRepo.verify, deeep: ["x"] } });
    assert.equal(typo.code, 2);
    assert.match(typo.text, /Unrecognized key[\s\S]*deeep/);
    const noUntil = await profilesExit({ ...deepRepo, flaky: { quarantine: [{ test: "a", reason: "r", by: "t" }] } });
    assert.equal(noUntil.code, 2);
    assert.match(noUntil.text, /flaky\.quarantine\.0\.until/);
    const badDate = await profilesExit({ ...deepRepo, flaky: { quarantine: [{ test: "a", reason: "r", by: "t", until: "2026-02-30" }] } });
    assert.equal(badDate.code, 2);
    assert.match(badDate.text, /not a real date/);
    const badSeed = await profilesExit({ ...deepRepo, verify: { ...deepRepo.verify, seed: "sometimes" } });
    assert.equal(badSeed.code, 2);
    count++;
    process.stdout.write(`ok ${count}: profiles: strict schema rejects a typo, a quarantine entry without until, a non-date, a bad seed mode\n`);
  }

  test("verify --deep runs quick, full, then deep, tags each level, expands {seed} and {changed:<glob>}, skips an empty glob", () => {
    const r = verify({ path: dwt, mode: "deep", seed: 12345 }, opts);
    assert.equal(r.ok, true, r.markdown);
    assert.deepEqual(r.commands.map((c) => c.level), ["quick", "full", "deep", "deep", "deep"]);
    assert.deepEqual(r.commands.map((c) => c.status), ["pass", "pass", "pass", "pass", "skipped"]);
    assert.equal(r.seed, 12345);
    assert.match(r.commands[0].tail, /quick seed=12345/, "DODD_TEST_SEED exported");
    assert.match(r.commands[2].tail, /deep seed 12345/, "{seed} expanded");
    assert.equal(r.commands[3].tail.trim(), "changed:src/app.js", "{changed:<glob>} lists only matching changed files");
    assert.match(r.commands[4].tail, /no changed files match docs\/\*\*/);
    assert.match(r.markdown, /## Verify \(deep\): PASS/);
    assert.match(r.markdown, /- level: deep \(quick \+ full \+ deep\)/);
    assert.match(r.markdown, /- seed: 12345 \(DODD_TEST_SEED\); replay: `wt verify --deep --seed 12345`/);
    assert.match(r.markdown, /### \[deep\] `[^`]*docs[^`]*`: skipped \(no changed files match docs\/\*\*\)/);
    const side = JSON.parse(fs.readFileSync(r.evidenceFile.replace(/\.md$/, ".json"), "utf8"));
    assert.equal(side.level, "deep");
    assert.equal(side.mode, "deep");
    assert.equal(side.seed, 12345);
  });

  test("{changed} leaves out verify.generated paths; without --seed a random seed is picked and recorded", () => {
    const r = verify({ path: dwt, mode: "deep" }, opts);
    assert.equal(typeof r.seed, "number");
    assert(r.seed! >= 0 && r.seed! < 2 ** 32);
    assert.doesNotMatch(r.commands[3].tail, /gen\/mirror\.js/);
    assert.match(r.commands[0].tail, new RegExp(`quick seed=${r.seed}`));
  });

  test("levels: quick evidence does not satisfy --if-changed --full or --deep; deep evidence satisfies all three", () => {
    put(path.join(dwt, "src", "app.js"), "export const a = 6;\n");
    assert.equal(verify({ path: dwt }, opts).level, "quick");
    assert.match(verify({ path: dwt, ifChanged: true }, opts).skipped ?? "", /unchanged since the last verify \(quick/);
    const full = verify({ path: dwt, mode: "full", ifChanged: true }, opts);
    assert.equal(full.skipped, undefined, "quick does not count for full");
    assert.equal(full.commands.length, 2);
    const deep = verify({ path: dwt, mode: "deep", ifChanged: true }, opts);
    assert.equal(deep.skipped, undefined, "full does not count for deep");
    for (const mode of ["quick", "full", "deep"] as const) assert.match(verify({ path: dwt, mode, ifChanged: true }, opts).skipped ?? "", /unchanged since the last verify \(deep/, mode);
  });

  test("a sidecar from before levels (mode only) is read as its mode", () => {
    const r = verify({ path: dwt, mode: "full" }, opts);
    const file = r.evidenceFile.replace(/\.md$/, ".json");
    const side = JSON.parse(fs.readFileSync(file, "utf8"));
    delete side.level;
    delete side.seed;
    fs.writeFileSync(file, JSON.stringify(side));
    assert.match(verify({ path: dwt, mode: "full", ifChanged: true }, opts).skipped ?? "", /unchanged since the last verify \(full/);
    assert.equal(verify({ path: dwt, mode: "deep", ifChanged: true }, opts).skipped, undefined);
  });

  test("verify.seed off: DODD_TEST_SEED is not exported, {seed} still expands and the seed is recorded", () => {
    put(profileFile, stringify({ repos: [appRepo, { ...deepRepo, verify: { ...deepRepo.verify, seed: "off" } }] }));
    try {
      const r = verify({ path: dwt, mode: "deep", seed: 7 }, { env: { ...env, DODD_TEST_SEED: "999" } });
      assert.match(r.commands[0].tail, /quick seed=undefined/);
      assert.match(r.commands[2].tail, /deep seed 7/);
      assert.match(r.markdown, /seed: 7 \(DODD_TEST_SEED not exported: verify\.seed off\)/);
    } finally {
      put(profileFile, stringify({ repos: [appRepo, deepRepo] }));
    }
  });

  test("generated: a test deleted or skipped under verify.generated is information, not a gaming failure; outside it still fails", () => {
    sh(dwt, ["add", "-A"]);
    sh(dwt, ["commit", "-m", "wip"]);
    put(path.join(dwt, "gen", "test", "m.test.js"), "test('m', () => { expect(1).toBe(1); });\n");
    sh(dwt, ["add", "-A"]);
    sh(dwt, ["commit", "-m", "add a generated mirror"]);
    sh(dwt, ["push", "-q", "origin", "HEAD:main"]);
    sh(dwt, ["fetch", "-q", "origin"]);
    fs.rmSync(path.join(dwt, "gen", "test", "m.test.js"));
    put(path.join(dwt, "gen", "test", "n.test.js"), `${SKIP}'n', () => {});\n`);
    const g = gamingCheck(dwt, "origin/main", env, ["gen/**"]);
    assert.equal(g.ok, true, JSON.stringify(g));
    assert.equal(g.findings.length, 0);
    assert.deepEqual(g.info?.map((f) => `${f.kind} ${f.file}`).sort(), ["assertions-removed gen/test/m.test.js", "deleted-test gen/test/m.test.js", "skip-marker gen/test/n.test.js"]);
    const r = verify({ path: dwt }, opts);
    assert.equal(r.ok, true, r.markdown);
    assert.match(r.markdown, /information \(generated path, verify\.generated\): deleted-test: `gen\/test\/m\.test\.js`/);
    // Without the generated glob the same diff fails.
    assert.equal(gamingCheck(dwt, "origin/main", env).ok, false);
    sh(dwt, ["checkout", "--", "gen"]);
    fs.rmSync(path.join(dwt, "gen", "test", "n.test.js"));
  });

  test("quarantine: active and expired entries are listed in the evidence, expired ones as ignored", () => {
    put(path.join(dwt, "src", "app.js"), "export const a = 7;\n");
    const r = verify({ path: dwt }, { env, now: () => new Date(2026, 10, 8, 12) });
    assert.deepEqual(r.quarantine.map((q) => `${q.test} ${q.expired}`), ["test/x.test.js false", "test/y.test.js true"]);
    assert.match(r.markdown, /### Quarantine[\s\S]*listed only[\s\S]*active: `test\/x\.test\.js` until 2099-01-01 \(by t\): race in the fixture[\s\S]*EXPIRED, ignored: `test\/y\.test\.js` until 2020-01-01/);
  });

  test("expandCommand: no placeholder is a no-op; an empty {changed} skips; a too-long expansion on Windows fails", () => {
    assert.deepEqual(expandCommand("npm test", 1, () => []), { command: "npm test" });
    assert.deepEqual(expandCommand("x {changed}", 1, () => []), { skip: "no changed files" });
    const files = () => ["a/b.ts", "a/c/d.ts", "e.ts"];
    assert.deepEqual(expandCommand("x {changed:a/*.ts} {seed}", 9, files, "win32"), { command: 'x "a/b.ts" 9' });
    assert.deepEqual(expandCommand("x {changed:a/*.ts} {seed}", 9, files, "linux"), { command: "x 'a/b.ts' 9" });
    const many = Array.from({ length: 900 }, (_, i) => `src/file-number-${i}.js`);
    assert.match(expandCommand("x {changed}", 1, () => many, "win32").error ?? "", /over the 8000 cmd\.exe allows/);
    assert.equal(expandCommand("x {changed}", 1, () => many, "linux").error, undefined);
  });

  // A line, and what the message shows: the line without the quotes, or what to do.
  const quoted: [line: string, says: string | RegExp][] = [
    ['eslint "{changed}"', "eslint {changed}"],
    ["eslint '{changed}'", "eslint {changed}"],
    ['eslint "{changed:src/**/*.ts}" --fix', "eslint {changed:src/**/*.ts} --fix"],
    ['eslint --files="{changed}"', "eslint --files={changed}"],
    [`a {changed} && b "{changed:x/*}" '{changed}'`, "a {changed} && b {changed:x/*} {changed}"],
    ['bash -c "eslint {changed}"', /inside quotes.*Take it out of the quotes; .*: `bash -c 'eslint "\$@"' sh \{changed\}`\.$/],
    ["bash -c 'eslint {changed}'", /inside quotes.*Take it out of the quotes; .*: `bash -c 'eslint "\$@"' sh \{changed\}`\.$/],
    ['eslint "{changed:src/**/*.{ts,tsx}}"', "eslint {changed:src/**/*.{ts,tsx}}"],
    ["bash -c 'eslint {changed:src/**/*.{ts,tsx}}'", /\{changed:src\/\*\*\/\*\.\{ts,tsx\}\} stands inside quotes/],
    ['x {changed:a{b} "{changed}"}', /inside quotes/], // braces don't hide a second placeholder
    ["x {changed:a{b} # {changed}}", /in a comment/],
    [`bash -c "eslint '{changed}'"`, /inside quotes.*Take it out of the quotes; .* sh \{changed\}`\.$/],
    ['eslint " {changed}"', /Take it out of the quotes; .* sh \{changed\}`\.$/],
    ['eslint "src/{changed}"', /Take it out of the quotes; .* sh \{changed\}`\.$/],
    ['eslint "$(printf %s {changed})"', /inside quotes/],
    ['eslint "`printf %s {changed}`"', /inside quotes/],
    ['eslint "a\\"{changed}"', /inside quotes/],
    ['eslint "a\\\\" "{changed}"', "eslint \"a\\\\\" {changed}"],
    ["eslint 'a\\' '{changed}'", "eslint 'a\\' {changed}"],
    ["echo 'it'\\''s {changed}'", /inside quotes/],
    ["echo it\\'s '{changed}'", "echo it\\'s {changed}"],
    ['npm test # don\'t\neslint "{changed}"', "npm test # don't\neslint {changed}"],
    ['echo "$(echo ")")" "{changed}"', 'echo "$(echo ")")" {changed}'],
    ["eslint `echo {changed}`", /inside backquotes/],
    ["npm test # {changed}", /in a comment/],
    ["eslint \\{changed}", /right after a backslash or a \$/],
    ["eslint ${changed}", /right after a backslash or a \$/],
    ["eslint ${X:-{changed}}", /inside \$\{ \}/],
    ["echo $(({changed}))", /inside \$\{ \} or/],
    ["echo $'it\\'s' {changed} 'x'", /can't be told/], // dash and bash end that text at different quotes
    ['echo "${X:-\'}" {changed}', /can't be told/],
    ['echo "$(case x in x) echo;; esac)" {changed}', /can't be told/],
    ["cat <<E\n{changed}\nE", /can't be told/],
    ['(x "$$(" " #"\n); x "{changed}"', /can't be told/], // `$$(` is no `$(`
    ["x $${ # } '\n'{changed}'", /can't be told/],
    ["x a\u00a0#'\n{changed}'", /inside quotes/], // no comment: that blank doesn't end a word
    ["x a\r#'\n{changed}'", /inside quotes/],
  ];
  test("a line with quotes around {changed} is refused on Linux and macOS, whether files match or not, and runs on Windows as before", () => {
    for (const [line, says] of quoted) {
      for (const platform of ["linux", "darwin"] as const) for (const files of [["a.ts"], []]) {
        const x = expandCommand(line, 1, () => files, platform);
        assert.deepEqual(Object.keys(x), ["error"], line);
        assert(x.error!.includes(`in the line \`${line}\``) && /come quoted already/.test(x.error!), x.error);
        if (typeof says === "string") assert(x.error!.endsWith(`Write it without the quotes: \`${says}\``), x.error);
        else assert.match(x.error!, says, line);
      }
      assert.equal(expandCommand(line, 1, () => ["a.ts", "x/b.ts", "src/c.ts"], "win32").error, undefined, line);
    }
    assert.deepEqual(expandCommand('eslint "{changed}"', 1, () => ["a.ts"], "win32"), { command: 'eslint ""a.ts""' });
    assert.deepEqual(expandCommand("eslint '{changed}'", 1, () => [], "win32"), { skip: "no changed files" });
  });

  test("quotes elsewhere in the line refuse nothing, and sh hands over the names as they are", () => {
    const names = ["a b.js", "it's.js", 'q"$X`.js'];
    const show = `node -e "console.log(JSON.stringify(process.argv.slice(1)))" --`;
    const lines: [line: string, before: string[], after?: string[]][] = [
      [`${show} "a b" {changed} 'c d'`, ["a b"], ["c d"]],
      [`${show} it\\'s {changed} \\"x\\"`, ["it's"], ['"x"']],
      [`${show} 'it'\\''s' {changed}`, ["it's"]],
      [`${show} "it's" {changed} "it's"`, ["it's"], ["it's"]],
      [`${show} "a\\"b" {changed}`, ['a"b']],
      [`${show} "a\\\\" {changed}`, ["a\\"]],
      [`${show} 'a\\' {changed}`, ["a\\"]],
      [`${show} "$(echo "a b")" {changed}`, ["a b"]],
      [`${show} "$(echo ")" '(')" {changed}`, [") ("]],
      [`${show} "\`echo it\`" \`echo x\` {changed}`, ["it", "x"]],
      [`${show} $((1 + (2 * 3))) \${X:-"it's"} "\${X}" {changed}`, ["7", "it's", ""]],
      [`${show} a#'b' {changed} # don't "`, ["a#b"]],
      [`# don't\n${show} {changed}`, []],
      [`${show} "\${Y:-a $X b}" {changed}`, ["a  b"]],
      [`echo "$(${show} x)" >&2; ${show} {changed}`, []],
      [`(${show} {changed})`, []],
      [`sh -c '${show} "$@"' sh {changed}`, []], // as the message and the guide show it
      [`echo $(${show} {changed}) > /dev/null; ${show} {changed}`, []],
    ];
    for (const [line, before, after = []] of lines) {
      const { command, error } = expandCommand(line, 1, () => names, "linux");
      assert.equal(error, undefined, line);
      const r = spawnSync("sh", ["-c", command!], { encoding: "utf8", windowsHide: true, env: { ...process.env, X: "" } });
      if (process.platform === "win32" && r.error) continue; // no sh here
      assert.deepEqual(JSON.parse(r.stdout || "null"), [...before, ...names, ...after], `${line}\n${r.stderr}`);
    }
    // Right beside a quoted part, and with quotes in the glob.
    assert.deepEqual(expandCommand(`x "--a="{changed}'b'`, 1, () => ["c"], "linux"), { command: `x "--a="'c''b'` });
    assert.deepEqual(expandCommand(`x {changed:it's/*} "y"`, 1, () => ["it's/c"], "linux"), { command: `x 'it'\\''s/c' "y"` });
  });

  if (process.platform !== "win32") test("verify: a refused line of any level stops the run before the first command; it is no pass, no skip, and no evidence that counts", () => {
    const file = path.join(home, "profiles", "AA.yaml");
    const kept = fs.readFileSync(file, "utf8");
    const mark = path.join(tmp, "ran-before");
    const lines = (checks: object) => put(file, stringify({ repos: [{ name: "app", base, remote: "owner/app", verify: checks }] }));
    try {
      const good = `echo x > "${mark}"`;
      lines({ quick: [good], full: [good] });
      assert.equal(verify({ path: wt, mode: "full" }, opts).ok, true);
      assert(fs.existsSync(mark));
      fs.rmSync(mark);
      // The same state of the worktree passed a moment ago: not "unchanged" either. No changed file matches the glob.
      const bad = 'eslint "{changed:none/*}"';
      for (const checks of [{ quick: [good, bad] }, { quick: [good], full: [bad] }, { quick: [good], deep: [good, bad] }]) for (const ifChanged of [true, false]) {
        lines(checks);
        const r = verify({ path: wt, ifChanged }, opts);
        assert.deepEqual([r.ok, r.skipped, r.failed?.command, r.failed?.refused], [false, undefined, bad, true]);
        assert.match(r.failed!.tail, /refused, nothing ran.*Write it without the quotes: `eslint \{changed:none\/\*\}`$/);
        assert.deepEqual(r.commands.map((x) => x.status), ["fail"]);
        assert.deepEqual(r.notRun, [good]);
        assert.match(r.markdown, /: FAIL[^]*: refused\n[^]*Not run \(a line was refused\)/);
        assert(!fs.existsSync(mark), "nothing ran");
        assert.equal(freshEvidence(home, "app", wt, "quick", null, env).ok, false);
      }
    } finally { put(file, kept); }
  });

  test("{changed:<glob>} with braces finds the files of each alternative", () => {
    const files = ["src/a.ts", "src/b/c.tsx", "src/d.js", "lib/e.ts", "src/{id}/f.ts", "src/(app)/g.tsx"];
    const found = (glob: string) => {
      const x = expandCommand(`x {changed:${glob}} y`, 1, () => files, "linux");
      assert(x.skip || /^x .* y$/.test(x.command!), x.command);
      return x.skip ?? x.command!.slice(2, -2).split(" ").map((f) => f.slice(1, -1));
    };
    assert.deepEqual(found("src/**/*.{ts,tsx}"), ["src/a.ts", "src/b/c.tsx", "src/{id}/f.ts", "src/(app)/g.tsx"]);
    assert.deepEqual(found("{src,lib}/*.{js,ts}"), ["src/a.ts", "src/d.js", "lib/e.ts"]);
    assert.deepEqual(found("src/{b/,}*.{ts,tsx}"), ["src/a.ts", "src/b/c.tsx"]);
    assert.deepEqual(found("{src/b/,lib/}"), ["src/b/c.tsx", "lib/e.ts"]);
    assert.deepEqual(found("src/(app)/*.{ts,tsx}"), ["src/(app)/g.tsx"]);
    assert.deepEqual(found("{src,lib}/(app)/*"), ["src/(app)/g.tsx"]);
    assert.deepEqual(found("src/{id}/*"), ["src/{id}/f.ts"], "without a comma they are part of the name");
    assert.equal(found("src/**/*.{css,scss}"), "no changed files match src/**/*.{css,scss}");
    assert.deepEqual(expandCommand("x {changed:src/*.{ts,js}} {changed:lib/{e,f}.ts}; z {a,b}", 1, () => files, "linux"), { command: "x 'src/a.ts' 'src/d.js' 'lib/e.ts'; z {a,b}" });
    assert.deepEqual(expandCommand("x {changed:src/*.{ts,js}}", 1, () => files, "win32"), { command: 'x "src/a.ts" "src/d.js"' });
    // A brace that nothing closes ends at the first "}", as before.
    assert.deepEqual(expandCommand("x {changed:{a} {changed}", 1, () => ["{a", "b"], "linux"), { command: "x '{a' '{a' 'b'" });
  });

  test("{changed} hands odd file names to sh as they are", () => {
    const dir = path.join(tmp, "odd names");
    fs.mkdirSync(dir);
    const names = ["a$(echo x >made).js", "b`echo x >made`.js", "c $HOME.js", "it's.js"];
    const { command } = expandCommand(`node -e "console.log(JSON.stringify(process.argv.slice(1)))" {changed}`, 1, () => names, "linux");
    const r = spawnSync("sh", ["-c", command!], { cwd: dir, encoding: "utf8", windowsHide: true });
    if (process.platform === "win32" && r.error) return; // no sh here
    assert.deepEqual(JSON.parse(r.stdout), names, r.stderr);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  {
    const lines: string[] = [];
    const errs: string[] = [];
    const oldEnv = { ...process.env };
    Object.assign(process.env, env);
    try {
      assert.equal(await main(["verify", "--deep", "--seed", "42", "--json", dwt], (s) => lines.push(s), (s) => errs.push(s)), 0);
      const data = JSON.parse(lines.join("\n"));
      assert.equal(data.level, "deep");
      assert.equal(data.seed, 42);
      assert.equal(await main(["verify", "--quick", "--deep", dwt], () => {}, (s) => errs.push(s)), 2);
      assert.equal(await main(["verify", "--seed", "-1", dwt], () => {}, (s) => errs.push(s)), 2);
      assert.equal(await main(["verify", "--seed", "4294967296", dwt], () => {}, (s) => errs.push(s)), 2);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in oldEnv)) delete process.env[k];
      Object.assign(process.env, oldEnv);
    }
    count++;
    process.stdout.write(`ok ${count}: CLI --deep and --seed, and their usage errors\n`);
  }
  process.stdout.write(`wt verify: ${count} hermetic checks passed\n`);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch (e) {
    process.stdout.write(`(temp cleanup left ${tmp}: ${(e as Error).message})\n`);
  }
}
