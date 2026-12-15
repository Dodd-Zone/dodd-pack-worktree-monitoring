#!/usr/bin/env node
// Every job config in the pack, parsed by the core's own job-config loader
// (packages/job-config: the schema the scheduler and the dashboard use), so a
// config the core would reject, such as a job with no `output:`, fails here and
// not in the dashboard log. discoverJobs also checks the `exec` script paths.
//   DODD_CORE_ROOT=<core> node --import tsx scripts/job-config.selftest.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PACK = fileURLToPath(new URL("..", import.meta.url));
const CORE = process.env.DODD_CORE_ROOT?.trim();
if (!CORE) throw new Error("Set DODD_CORE_ROOT to a Dodd core checkout.");
const { discoverJobs } = await import(pathToFileURL(path.join(CORE, "packages", "job-config", "src", "load.ts")).href);

let pass = 0;
let total = 0;
function check(name, cond, detail = "") {
  total++;
  if (cond) pass++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${detail && !cond ? `  (${String(detail).slice(0, 500)})` : ""}`);
}

const modules = path.join(PACK, "modules");
let any = 0;
for (const name of fs.readdirSync(modules)) {
  const jobsDir = path.join(modules, name, "jobs");
  if (!fs.existsSync(jobsDir)) continue;
  const folders = fs.readdirSync(jobsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  const { jobs, errors } = discoverJobs(jobsDir, { module: name, codeRoot: CORE });
  any += folders.length;
  for (const e of errors) check(`job ${e.job}: the core accepts its config`, false, e.message);
  check(`module ${name}: every job folder loads (${folders.join(", ")})`, errors.length === 0 && jobs.map((j) => path.basename(j.defDir)).sort().join() === folders.join(), JSON.stringify(errors));
  for (const j of jobs) {
    const outputs = [j.output, ...(j.outputs ?? [])].filter(Boolean);
    check(`job ${j.name}: declares where it writes (${outputs.join(", ")})`, outputs.length > 0);
    check(`job ${j.name}: its outputs are workspace-relative`, outputs.every((o) => !path.isAbsolute(o) && !o.split(/[\/]/).includes("..")), outputs.join(", "));
  }
  const scan = jobs.find((j) => j.name === "worktree-scan");
  if (scan) check("worktree-scan writes its scan file", (scan.outputs ?? []).includes(".dodd/packs/worktree-monitoring/scan.json") || scan.output === ".dodd/packs/worktree-monitoring/scan.json", JSON.stringify(scan.outputs ?? scan.output));
}
check("the pack has job configs to check", any >= 3, String(any));

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
