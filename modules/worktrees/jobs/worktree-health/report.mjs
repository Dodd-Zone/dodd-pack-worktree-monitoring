// worktree-health: run `wt cleanup --all` as a DRY RUN and write the weekly report
// to content/ops-runs/worktree-health/YYYY-MM/YYYY-MM-DD-worktree-health.md.
// It never removes anything: the CLI is always called with --dry-run and never
// with --yes, and a result that is not a dry run is refused.
//
// Run by the scheduler, or by hand:
//   DODD_WORKSPACE_ROOT=<workspace> node report.mjs [--out <file>]
// --out writes the report there instead of under content/ops-runs/ (trials, tests).
// DODD_WT_HEALTH_CLI=<file.mjs> runs that script with node instead of the pack's
// dist/wt.mjs (the self-test's fake).
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { renderFailure, renderReport } from "./render.mjs";
import { pathToFileURL as coreFileURL } from "node:url";

const CORE = process.env.DODD_CORE_ROOT?.trim();
if (!CORE) throw new Error("Set DODD_CORE_ROOT to the installed core checkout.");
const fromCore = file => import(coreFileURL(path.join(CORE, file)).href);
const { findWorkspace, renderDoc, today, writeFileAtomic } = await fromCore("packages/lessons/src/index.mjs");

const HERE = path.dirname(fileURLToPath(import.meta.url));
// This pack's root: its `wt` command and engine bundle are under dist/.
const PACK = path.resolve(HERE, "..", "..", "..", "..");
const env = process.env;

const argv = process.argv.slice(2);
const outIdx = argv.indexOf("--out");
const outArg = outIdx >= 0 ? argv[outIdx + 1] : undefined;
if (outIdx >= 0 && !outArg) {
  console.error("worktree-health: --out needs a file");
  process.exit(2);
}

// The scheduler sets DODD_WORKSPACE_ROOT. Pass it to wt as --home: DODD_HOME is
// user-wide, so relying on it would read the wrong workspace's profiles under staging.
const ws = env.DODD_WORKSPACE_ROOT?.trim() || findWorkspace(process.cwd(), env);
if (!ws) {
  console.error("worktree-health: no workspace (DODD_WORKSPACE_ROOT or DODD_HOME)");
  process.exit(1);
}

const cli = env.DODD_WT_HEALTH_CLI?.trim() || path.join(PACK, "dist", "wt.mjs");
const args = [cli, "cleanup", "--all", "--dry-run", "--json", "--home", ws];
const run = spawnSync(process.execPath, args, { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024, windowsHide: true });

const date = today();
const file = outArg ? path.resolve(outArg) : path.join(ws, "content", "ops-runs", "worktree-health", date.slice(0, 7), `${date}-worktree-health.md`);
const write = ({ frontmatter, body }) => writeFileAtomic(file, renderDoc(frontmatter, body));
const shown = outArg ? file : path.relative(ws, file);

if (run.error || run.status !== 0) {
  const code = run.error ? run.error.message : run.status;
  write(renderFailure({ date, code, stderr: `${run.stderr ?? ""}\n${run.stdout ?? ""}` }));
  console.error(`worktree-health: wt cleanup failed (exit ${code}); report: ${shown}`);
  process.exit(1);
}

let result;
try {
  result = JSON.parse(run.stdout);
} catch (e) {
  console.error(`worktree-health: wt cleanup did not print JSON (${e.message}); no report written`);
  process.exit(1);
}
if (result?.dryRun !== true) {
  console.error("worktree-health: wt cleanup did not report a dry run; refusing to write a report");
  process.exit(1);
}

// From this pack's engine: STALE_PR_DAYS (the rule wt cleanup already applied to
// the reasons), for the report's headings, and the keys that people know the tasks
// by. When the engine bundle cannot load, the headings say "recently", the tasks
// show by their id and the grouping is unchanged.
let stalePrDays;
try {
  const engine = await import(pathToFileURL(path.join(PACK, "dist", "index.mjs")).href);
  stalePrDays = engine.STALE_PR_DAYS;
  const entries = [...(result.removable ?? []), ...(result.attention ?? [])].flatMap((x) => (x.entry ? [x.entry] : []));
  const keys = engine.taskKeys(ws, entries.map((e) => e.task ?? null));
  for (const e of entries) e.taskKey = keys.get(e.task);
} catch {
  stalePrDays = undefined;
}

const report = renderReport(result, { date, core: CORE, ws, stalePrDays });
write(report);
const m = report.frontmatter.metrics;
console.log(`worktree-health: ${m.removable} removable, ${m.attention} need attention, ${m.info} information only; report: ${shown}`);
