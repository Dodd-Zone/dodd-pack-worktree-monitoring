// worktree-scan: run the pack's `wt scan` for this workspace (src/scan.ts).
// The scheduler sets DODD_WORKSPACE_ROOT and DODD_CORE_ROOT.
//   DODD_CORE_ROOT=<core> DODD_WORKSPACE_ROOT=<workspace> node scan.mjs
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ws = process.env.DODD_WORKSPACE_ROOT?.trim() || process.env.DODD_HOME?.trim();
if (!ws) {
  console.error("worktree-scan: no workspace (DODD_WORKSPACE_ROOT or DODD_HOME)");
  process.exit(1);
}
const cli = fileURLToPath(new URL("../../../../dist/wt.mjs", import.meta.url));
const r = spawnSync(process.execPath, [cli, "scan", "--home", ws], { stdio: "inherit", env: process.env, windowsHide: true });
// Record each repo's resolved check commands for the Review page (core 0.52 and later; a no-op before).
// Best effort: a failure here never fails the scan.
spawnSync(process.execPath, [cli, "checks", "--observe", "--home", ws], { stdio: "inherit", env: process.env, windowsHide: true });
process.exit(r.status ?? 1);
