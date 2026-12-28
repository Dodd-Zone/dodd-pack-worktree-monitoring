#!/usr/bin/env node
// Self-test for the worktrees module: the reason grouping (against the real
// wt cleanupReasons, so a reworded reason is caught), the report, and
// worktree-health end to end against a temp workspace and a fake wt CLI.
//
//   node modules/worktrees/selftest.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { primaryGroup, reasonGroup, renderReport } from "./jobs/worktree-health/render.mjs";
import { watchedRepos } from "./jobs/remote-heads/watch.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JOB = path.join(HERE, "jobs", "worktree-health", "report.mjs");
let pass = 0;
let total = 0;
const check = (name, cond, detail = "") => {
  total++;
  if (cond) pass++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${detail && !cond ? `  (${String(detail).slice(0, 400)})` : ""}`);
};

// ---- grouping against the real reasons (this pack's engine bundle: cleanupReasons)
const { cleanupReasons, STALE_PR_DAYS } = await import(pathToFileURL(path.join(HERE, "..", "..", "dist", "index.mjs")).href);
const base = { repo: "r", project: "P", path: "/w/r/x", kind: "wt", exists: true, prunable: false, branch: "feat/x", head: "abc", dirty: 0, unpushed: 0, upstream: "origin/feat/x", upstreamGone: false, mergedIntoBase: true, pr: null, task: null, session: null, harness: null, created: null, ageDays: 10, isProtected: false, locked: null, notMadeHere: null };
const NOW = new Date("2026-11-09T12:00:00Z");
const daysAgo = (d) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
const cases = [
  ["uncommitted", { dirty: 2 }],
  ["unpushed", { unpushed: 1 }],
  ["unreadable", { dirty: null }],
  // The open-PR rule is wt's own (STALE_PR_DAYS / prStaleDays, as in the MCP attention report).
  ["pr-active", { mergedIntoBase: false, pr: { number: 4, state: "OPEN", url: "u" } }],
  ["pr-active", { mergedIntoBase: false, pr: { number: 4, state: "OPEN", url: "u", updatedAt: daysAgo(STALE_PR_DAYS - 0.1) } }],
  ["pr-stale", { mergedIntoBase: false, pr: { number: 4, state: "OPEN", url: "u", updatedAt: daysAgo(STALE_PR_DAYS) } }],
  ["pr-stale", { mergedIntoBase: false, pr: { number: 4, state: "OPEN", url: "u", updatedAt: daysAgo(STALE_PR_DAYS + 2.5) } }],
  ["no-pr", { mergedIntoBase: false, pr: null }],
  ["no-pr", { mergedIntoBase: false, pr: null, upstream: null }],
  ["pr-unknown", { mergedIntoBase: false, pr: undefined }],
  ["after-pr", { mergedIntoBase: false, prHasHead: true, prIntoBase: false, pr: { number: 4, state: "MERGED", url: "u", baseRefName: "feat/lower" } }],
  ["after-pr", { mergedIntoBase: false, prHasHead: true, prIntoBase: null, pr: { number: 4, state: "MERGED", url: "u" } }],
  ["missing", { exists: false }],
  ["unregistered", { kind: "unknown" }],
  ["locked", { locked: "" }],
  ["locked", { locked: "on a USB drive" }],
  ["external", { notMadeHere: "no creation record" }],
  ["young", { ageDays: 1 }],
  ["other", { isProtected: true }],
];
for (const [want, over] of cases) {
  const reasons = cleanupReasons({ ...base, ...over }, 3, NOW);
  const got = reasons.map(reasonGroup);
  check(`wt reason "${reasons[0]}" groups as ${want}`, reasons.length >= 1 && got[0] === want, JSON.stringify({ reasons, got }));
}
check("a clean, pushed, merged, old worktree has no reasons (removable)", cleanupReasons(base, 3).length === 0);
check("several reasons: the most serious wins, young comes last", primaryGroup(["younger than 3 days", "not merged, no PR", "unpushed (1 commit)"]) === "unpushed" && primaryGroup(["younger than 3 days"]) === "young" && primaryGroup(["something new"]) === "other");

// ---- the report
const ctx = { date: "2026-11-09", core: "/core", ws: "/ws", stalePrDays: STALE_PR_DAYS };
// Reasons for the open-PR worktrees come from the real cleanupReasons, so the
// report follows wt's STALE_PR_DAYS rule rather than a copy of it.
const prEntry = (p, n, idle, over = {}) => ({ ...base, path: p, mergedIntoBase: false, pr: { number: n, state: "OPEN", url: `https://example.test/pr/${n}`, updatedAt: daysAgo(idle) }, ...over });
const kept = (e) => ({ entry: e, reasons: cleanupReasons(e, 3, NOW) });
const fixture = {
  dryRun: true,
  minAgeDays: 3,
  removable: [{ entry: { ...base, path: "/w/r/done", branch: "feat/done", pr: { number: 9, state: "MERGED", url: "https://example.test/pr/9" } }, ledger: { reason: "merged into origin/main", undo: "git -C /base worktree add /w/r/done abc123" }, removed: false, notes: [] }],
  attention: [
    { entry: { ...base, path: "/w/r/dirty" }, reasons: ["uncommitted (2)", "younger than 3 days"] },
    { entry: { ...base, path: "/w/r/young" }, reasons: ["younger than 3 days"] },
    kept(prEntry("/w/r/open", 4, 1)),
    kept(prEntry("/w/r/stale", 5, STALE_PR_DAYS + 2)),
    kept(prEntry("/w/r/openyoung", 6, 0.5, { ageDays: 1 })),
    kept(prEntry("/w/r/opendirty", 7, 1, { dirty: 1 })),
    { entry: { ...base, path: "/w/r/nopr" }, reasons: ["not merged, no PR"] },
  ],
};
const rep = renderReport(fixture, ctx);
const b = rep.body;
const m = rep.frontmatter.metrics;
const needsPart = b.slice(b.indexOf("## Needs attention"), b.indexOf("## Information only"));
const infoPart = b.slice(b.indexOf("## Information only"), b.indexOf("## Remove the removable"));
check("report lists the removable one with its undo command", b.includes("`/w/r/done`") && b.includes("undo: `git -C /base worktree add /w/r/done abc123`"), b);
check("each worktree is listed once, under its most serious reason", (b.match(/`\/w\/r\/dirty`/g) || []).length === 1 && b.indexOf("### Uncommitted") < b.indexOf("/w/r/dirty") && b.indexOf("/w/r/dirty") < b.indexOf("### Younger"), b);
check("groups come in order: stale PR among the attention groups, active PR and young under information only", b.indexOf("### Uncommitted") < b.indexOf("### PR open, stale") && b.indexOf("### PR open, stale") < b.indexOf("### Not merged, no PR") && b.indexOf("### Not merged, no PR") < b.indexOf("## Information only") && b.indexOf("## Information only") < b.indexOf("### PR open, active") && b.indexOf("### PR open, active") < b.indexOf("### Younger"), b);
check(`an open PR idle ${STALE_PR_DAYS + 2} days needs attention, with wt's "stale Nd" reason`, needsPart.includes("`/w/r/stale`") && needsPart.includes(`stale ${STALE_PR_DAYS + 2}d`) && b.includes(`### PR open, stale (no activity for ${STALE_PR_DAYS} days or more) (1)`), needsPart);
check("an open PR active yesterday is information only", infoPart.includes("`/w/r/open`") && !needsPart.includes("`/w/r/open`") && b.includes(`### PR open, active in the last ${STALE_PR_DAYS} days (2)`), infoPart);
check("an active PR on a young worktree is information only, under the PR group", infoPart.includes("`/w/r/openyoung`") && infoPart.indexOf("/w/r/openyoung") < infoPart.indexOf("### Younger"), infoPart);
check("an active PR with uncommitted changes still needs attention (uncommitted)", needsPart.includes("`/w/r/opendirty`") && !infoPart.includes("/w/r/opendirty"), needsPart);
check("report ends with the --yes command to run by hand", /cleanup --all --yes --home "\/ws"/.test(b) && b.trimEnd().endsWith("\"Cleanup policy\")."), b.slice(-300));
check("metrics: attention counts only what needs a person; active PRs and young ones are info", m.removable === 1 && m.attention === 4 && m.kept === 7 && m.info === 3 && m.uncommitted === 2 && m.young === 1 && m.pr_stale === 1 && m.pr_active === 2 && m.no_pr === 1, JSON.stringify(m));
check("headline, title and summary count the 4 that need attention", b.includes("**1 removable, 4 need attention**, 3 kept for information only") && rep.frontmatter.title === "1 worktree(s) removable, 4 need attention" && rep.frontmatter.summary.includes("1 stale PR") && rep.frontmatter.summary.includes("2 active PR"), b.split("\n")[2] + " | " + rep.frontmatter.title + " | " + rep.frontmatter.summary);
const onlyActive = renderReport({ dryRun: true, minAgeDays: 3, removable: [], attention: [kept(prEntry("/w/r/open", 4, 1))] }, ctx);
check("only an active PR: all clear, nothing needs attention", onlyActive.frontmatter.title === "Worktree health: all clear" && onlyActive.frontmatter.metrics.attention === 0 && onlyActive.body.includes("Nothing needs attention."), onlyActive.body);
const noDays = renderReport(fixture, { ...ctx, stalePrDays: undefined });
check("without STALE_PR_DAYS the headings say 'recently' and the grouping is the same", noDays.body.includes("### PR open, active recently (2)") && noDays.body.includes("### PR open, stale (no recent activity) (1)") && noDays.frontmatter.metrics.attention === 4, noDays.body);
const none = renderReport({ dryRun: true, minAgeDays: 3, removable: [], attention: [] }, ctx);
check("nothing removable: no --yes command", !none.body.includes("--yes") && none.frontmatter.title === "Worktree health: all clear");
let threw = false;
try {
  renderReport({ ...fixture, dryRun: false }, ctx);
} catch {
  threw = true;
}
check("a result that is not a dry run is refused", threw);

// ---- end to end with a fake wt CLI
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-health-"));
{
  const sample = path.join(tmp, "project-layout");
  const project = path.join(sample, "content", "projects", "sample");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(sample, "content", "projects", "_defaults.yaml"), `wtRoot: ${JSON.stringify(path.join(tmp, "wt"))}\nbaseRef: origin/stage\n`);
  fs.writeFileSync(path.join(project, "project.yaml"), "project: APP\nrepos:\n  - name: app\n    base: /tmp/app\n    remote: example/app\n");
  const repos = watchedRepos(sample);
  check("remote-head watcher reads repository configuration from project folders", repos.length === 1 && repos[0].repo === "example/app" && repos[0].branch === "stage");
  const legacy = path.join(tmp, "legacy-layout", "profiles");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "_defaults.yaml"), `wtRoot: ${JSON.stringify(path.join(tmp, "wt"))}\nbaseRef: origin/stage\n`);
  fs.writeFileSync(path.join(legacy, "APP.yaml"), "repos:\n  - name: app\n    base: /tmp/app\n    remote: example/app\n");
  check("remote-head watcher retains legacy profile support", watchedRepos(path.dirname(legacy)).length === 1);
  const entry = (name, remote) => `  - name: ${name}\n    base: /tmp/${name}\n    remote: ${remote}\n`;
  fs.writeFileSync(path.join(legacy, "APP.yaml"), `repos:\n${entry("app", ["https://user:x", "github.com/example/app.git"].join("@"))}${entry("long", `https://github.com/example/${"a".repeat(2048)}`)}${entry("none", "not-a-repository")}`);
  check("remote-head watcher reads owner/name by the engine's rule", JSON.stringify(watchedRepos(path.dirname(legacy)).map((r) => r.repo)) === '["example/app"]');
}
try {
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(path.join(ws, "content"), { recursive: true });
  const argvFile = path.join(tmp, "argv.json");
  const fixtureFile = path.join(tmp, "fixture.json");
  fs.writeFileSync(fixtureFile, JSON.stringify(fixture));
  const fake = path.join(tmp, "fake-wt.mjs");
  fs.writeFileSync(
    fake,
    [
      'import fs from "node:fs";',
      "const a = process.argv.slice(2);",
      `fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(a));`,
      'if (a.includes("--yes") || !a.includes("--dry-run")) { console.error("not a dry run"); process.exit(3); }',
      'const mode = process.env.FAKE_MODE || "ok";',
      'if (mode === "fail") { console.error("profiles: no profiles folder"); process.exit(2); }',
      `const r = JSON.parse(fs.readFileSync(${JSON.stringify(fixtureFile)}, "utf8"));`,
      'if (mode === "real") r.dryRun = false;',
      "console.log(JSON.stringify(r));",
      "",
    ].join("\n"),
  );
  const run = (mode, extra = []) => spawnSync(process.execPath, [JOB, ...extra], { encoding: "utf8", env: { ...process.env, DODD_WORKSPACE_ROOT: ws, DODD_WT_HEALTH_CLI: fake, FAKE_MODE: mode } });
  const today = (() => {
    const n = new Date();
    const p = (x) => String(x).padStart(2, "0");
    return `${n.getFullYear()}-${p(n.getMonth() + 1)}-${p(n.getDate())}`;
  })();
  const def = path.join(ws, "content", "ops-runs", "worktree-health", today.slice(0, 7), `${today}-worktree-health.md`);

  const ok = run("ok");
  const argv = JSON.parse(fs.readFileSync(argvFile, "utf8"));
  check("the job calls cleanup --all --dry-run --json --home <workspace>, never --yes", ok.status === 0 && argv[0] === "cleanup" && argv.includes("--all") && argv.includes("--dry-run") && argv.includes("--json") && !argv.includes("--yes") && argv[argv.indexOf("--home") + 1] === ws, JSON.stringify(argv) + ok.stderr);
  const text = fs.existsSync(def) ? fs.readFileSync(def, "utf8") : "";
  check("the report lands in content/ops-runs/worktree-health/YYYY-MM/", text.startsWith("---\ntype: scheduled-run\njob: worktree-health") && text.includes("## Removable (1)"), ok.stdout + ok.stderr);

  // The report names a task by its key, as the core has it; one without a key, or gone, by its id.
  fs.mkdirSync(path.join(ws, "content", "tasks"));
  fs.writeFileSync(path.join(ws, "content", "tasks", "T-0001-sample.md"), "---\nid: T-0001\nkey: ATLAS-12\ntitle: Sample\n---\n");
  const linked = structuredClone(fixture);
  linked.attention[0].entry.task = "T-0001";
  linked.attention[1].entry.task = "T-0099";
  fs.writeFileSync(fixtureFile, JSON.stringify(linked));
  const named = run("ok");
  const namedText = fs.readFileSync(def, "utf8");
  check("the report names a task by its key, else by its id", named.status === 0 && namedText.includes("task ATLAS-12") && namedText.includes("task T-0099") && !namedText.includes("T-0001"), named.stderr + namedText);

  const out = path.join(tmp, "trial.md");
  const ok2 = run("ok", ["--out", out]);
  check("--out writes the report there instead", ok2.status === 0 && fs.existsSync(out) && fs.readFileSync(out, "utf8").includes("## Needs attention (4)") && fs.readFileSync(out, "utf8").includes(`### PR open, active in the last ${STALE_PR_DAYS} days (2)`), ok2.stderr + ok2.stdout);

  fs.rmSync(def);
  const real = run("real");
  check("a non-dry-run result is refused and nothing is written", real.status === 1 && !fs.existsSync(def) && /refusing/.test(real.stderr), real.stderr);

  const fail = run("fail");
  const ftext = fs.existsSync(def) ? fs.readFileSync(def, "utf8") : "";
  check("when wt fails the job exits 1 and the report says why", fail.status === 1 && ftext.includes("failed (exit 2)") && ftext.includes("no profiles folder"), fail.stderr + ftext);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${e.message})`); // never in place of what failed above
  }
}

console.log(`${pass}/${total} worktrees checks passed`);
process.exit(pass === total ? 0 : 1);
