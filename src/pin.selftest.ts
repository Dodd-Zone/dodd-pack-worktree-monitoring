// Self-test for the check pin's failure paths (src/pin.ts, src/core.ts):
//   - a core with no activation package is the old behaviour (unavailable);
//   - a core that HAS the package but cannot use it (an import error, a changed export shape) is invalid, and a pinned run runs nothing;
//   - a core that throws for this repo (a key it refuses, such as an over-long repo name) is invalid, never unavailable.
// Runs with DODD_CORE_ROOT set (scripts/build.mjs does). A throwaway folder stands in for the core's packages/activation.
//   node --import tsx src/pin.selftest.ts

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadActivationFrom } from "./core.ts";
import { checkKeyOf, readPin, resolvedCommands } from "./pin.ts";
import type { RepoProfile } from "./profiles.ts";

let pass = 0;
let total = 0;
function check(name: string, cond: boolean, detail = "") {
  total++;
  if (cond) pass++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${detail && !cond ? `  (${detail})` : ""}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dodd-pin-"));
const fakeCore = (name: string, files: Record<string, string> | null) => {
  const root = path.join(tmp, name);
  fs.mkdirSync(root, { recursive: true });
  if (files) for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, "packages", "activation", rel)), { recursive: true });
    fs.writeFileSync(path.join(root, "packages", "activation", rel), text);
  }
  return root;
};
const manifest = JSON.stringify({ name: "@dodd/activation", type: "module", exports: { ".": { default: "./src/index.mjs" } } });
const repo = (name: string): RepoProfile => ({ name, project: "AA", setup: "none", verify: { quick: ["node -e \"1\""], full: [], deep: [] } } as unknown as RepoProfile);

try {
  const absent = await loadActivationFrom(fakeCore("old", null));
  check("a core without the package is the old behaviour: no api, nothing unusable", absent.api === null && absent.unusable === null);

  const throwing = await loadActivationFrom(fakeCore("throws", { "package.json": manifest, "src/index.mjs": "throw new Error('boom: import failed');\n" }));
  check("a package that throws on import is unusable, and says why", throwing.api === null && /could not be loaded: boom: import failed/.test(throwing.unusable ?? ""), JSON.stringify(throwing));

  const renamed = await loadActivationFrom(fakeCore("renamed", { "package.json": manifest, "src/index.mjs": "export const observeChecks = () => {};\n" }));
  check("a package whose functions were renamed is unusable", renamed.api === null && /no observeCheck and approvedCheck/.test(renamed.unusable ?? ""), JSON.stringify(renamed));

  const noEntry = await loadActivationFrom(fakeCore("noentry", { "package.json": JSON.stringify({ name: "x" }) }));
  check("a package with no export entry is unusable", noEntry.api === null && /exports no entry/.test(noEntry.unusable ?? ""));

  const good = await loadActivationFrom(fakeCore("good", { "package.json": manifest, "src/index.mjs": "export const observeCheck = () => ({ recorded: false, state: 'new' });\nexport const approvedCheck = () => ({ run: false, state: 'new' });\n" }));
  check("a working package loads", good.api !== null && good.unusable === null);

  // readPin: the three outcomes
  const r = repo("app");
  const none = readPin(tmp, r, { api: null, unusable: null });
  check("no package: unavailable and no pin, so the working profile runs", none.info.state === "unavailable" && none.pin === null);
  const broken = readPin(tmp, r, { api: null, unusable: "packages/activation could not be loaded: boom" });
  check("a package that is there but unusable: invalid with the reason, and a pin that runs nothing", broken.info.state === "invalid" && /boom/.test(broken.info.reason ?? "") && broken.pin?.run === false);
  const thrower = { observeCheck: () => ({ recorded: false, state: "new" as const }), approvedCheck: () => { throw new Error("not a check key"); } };
  const refused = readPin(tmp, repo("x".repeat(160)), { api: thrower, unusable: null });
  check("a core that throws for this repo (an over-long name): invalid, nothing runs, never unavailable", refused.info.state === "invalid" && refused.pin?.run === false && /not a check key/.test(refused.info.reason ?? ""), JSON.stringify(refused));
  check("…the key it was asked about is long (the probe is real)", checkKeyOf(repo("x".repeat(160))).length > 160);
  check("the resolved list keeps the labels in order", resolvedCommands({ setup: "pnpm install", verify: { quick: ["a"], full: ["b"], deep: ["c"], generated: [], seed: "env" } } as never).map((c) => c.label).join() === "setup,verify.quick,verify.full,verify.deep");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\npin: ${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
