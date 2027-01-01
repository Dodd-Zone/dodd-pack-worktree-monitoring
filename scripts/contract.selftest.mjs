#!/usr/bin/env node
// The pack's manifest against the core's pack host: it parses as dodd.pack/1,
// the core's gate reports the pack active, and every module part the host runs
// is declared. DODD_CORE_ROOT names the core checkout.
//
//   DODD_CORE_ROOT=<core> node scripts/contract.selftest.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import YAML from "yaml";

const PACK = fileURLToPath(new URL("..", import.meta.url));
const CORE = process.env.DODD_CORE_ROOT?.trim();
if (!CORE) throw new Error("Set DODD_CORE_ROOT to a Dodd core checkout.");
const fromCore = (rel) => import(pathToFileURL(path.join(CORE, "packages", "core-lib", "src", rel)).href);
const { parsePackManifest } = await fromCore("pack-host.mjs");
const { gatePacks } = await fromCore("pack-gate.mjs");
const { mapModuleParts } = await fromCore("pack-contributions.mjs");

let pass = 0;
let total = 0;
function check(name, cond, detail = "") {
  total++;
  if (cond) pass++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${detail && !cond ? `  (${String(detail).slice(0, 400)})` : ""}`);
}

const manifestText = fs.readFileSync(path.join(PACK, "dodd.pack.yaml"), "utf8");
const parsed = parsePackManifest(manifestText);
check("dodd.pack.yaml is a valid dodd.pack/1 manifest", parsed.ok, JSON.stringify(parsed.errors));
const m = parsed.manifest ?? {};
const pkg = JSON.parse(fs.readFileSync(path.join(PACK, "package.json"), "utf8"));
check("id is worktree-monitoring", m.id === "worktree-monitoring", m.id);
check("manifest version equals package.json version", m.version === pkg.version, `${m.version} vs ${pkg.version}`);
check("uses pack API 1", m.packApi === 1);
check("requires no capabilities during the core transition", m.requires?.capabilities?.length === 0);
for (const c of m.contributions ?? []) check(`contribution ${c.id}: entry ${c.entry} exists`, fs.existsSync(path.join(PACK, c.entry)));
for (const c of m.contributions ?? []) for (const f of c.files ?? []) check(`contribution ${c.id}: listed file ${f} exists`, fs.existsSync(path.join(PACK, f)));
const types = (m.contributions ?? []).map((c) => `${c.type}:${c.id}`).sort().join(",");
check("declares the wt command, the provider, the page, three jobs and the five MCP tools (no wt_land)",
  types === "command:wt,job:remote-heads,job:worktree-health,job:worktree-scan,page:worktrees,provider:worktrees-provider,tool:wt-attention,tool:wt-cleanup,tool:wt-create,tool:wt-list,tool:wt-status", types);

const coreVersion = JSON.parse(fs.readFileSync(path.join(CORE, "package.json"), "utf8")).version;
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "wt-pack-contract-"));
try {
  const moduleRoot = path.join(PACK, "modules");
  const packGate = (version) => gatePacks({
    workspaceRoot: ws, coreRoot: CORE, coreVersion: version, modules: [{ name: "worktrees", root: moduleRoot }],
  });
  for (const [version, supported] of [
    ["0.53.0", false],
    ["0.59.99", false],
    ["0.60.0", true],
    ["0.60.99", true],
    ["0.61.0", true],
    ["0.61.99", true],
    ["0.62.0", true],
    ["0.62.99", true],
    ["0.63.0", true],
    ["0.63.99", true],
    ["0.64.0", true],
    ["0.64.99", true],
    ["0.65.0", true],
    ["0.65.99", true],
    ["0.66.0", true],
    ["0.66.99", true],
    ["0.67.0", true],
    ["0.67.99", true],
    ["0.68.0", false],
  ]) {
    const candidate = packGate(version).decisions?.[0]?.folder;
    const compatible = candidate?.state === "active" && !candidate.held;
    const incompatible = candidate?.state === "incompatible" && candidate.held
      && candidate.reasons.some(({ code }) => code === "core-out-of-range");
    check(`core ${version} ${supported ? "activates" : "holds"} Worktrees`,
      supported ? compatible : incompatible, JSON.stringify(candidate?.reasons));
  }

  const gate = packGate(coreVersion);
  const folder = gate.decisions?.[0]?.folder;
  check(`core ${coreVersion} gate reports the pack active`, folder?.kind === "contract" && folder.state === "active" && !folder.held, `${folder?.kind} ${folder?.state} ${JSON.stringify(folder?.reasons)} ${JSON.stringify(gate.errors)}`);
  check("the gate reports no errors", (gate.errors ?? []).length === 0, JSON.stringify(gate.errors));

  // Every module folder: each job folder and page the host would run is declared.
  for (const name of fs.readdirSync(moduleRoot)) {
    const moduleDir = path.join(moduleRoot, name);
    const manifestFile = path.join(moduleDir, "dodd.module.yaml");
    if (!fs.existsSync(manifestFile)) continue;
    const manifest = YAML.parse(fs.readFileSync(manifestFile, "utf8"));
    const jobsDir = path.join(moduleDir, "jobs");
    const jobs = fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir).filter((j) => fs.existsSync(path.join(jobsDir, j, "config.yaml"))).sort() : [];
    const mapping = mapModuleParts({ folder, moduleDir, manifestFile, manifest, jobs });
    check(`module ${name}: mapped by the contract`, mapping.mapped === true);
    check(`module ${name}: every job is declared`, mapping.jobs.join(",") === jobs.join(","), `${mapping.jobs} vs ${jobs}`);
    check(`module ${name}: no undeclared parts`, mapping.problems.length === 0, mapping.problems.map((p) => p.message).join(" | "));
    if (name === "worktrees") check("module worktrees: provider and the worktrees page load", mapping.provider === true && mapping.pages.join(",") === "worktrees", JSON.stringify(mapping));
  }

  // The core resolves `dodd wt` to this pack's command through the gate.
  const commands = await fromCore("pack-commands.mjs").catch(() => null);
  check("the core has pack commands", !!commands);
  if (commands) {
    fs.writeFileSync(path.join(ws, "dodd.config.yaml"), `moduleRoots:
  - ${JSON.stringify(moduleRoot)}
`);
    const r = commands.resolvePackCommand({ name: "wt", workspaceRoot: ws, coreRoot: CORE });
    check("core resolves dodd wt to this pack's dist/wt.mjs", r.ok && r.command.pack === "worktree-monitoring" && path.resolve(r.command.file) === path.join(PACK, "dist", "wt.mjs"), JSON.stringify(r));
  }
} finally {
  try {
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${ws}: ${e.message})`); // never in place of what failed above
  }
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
