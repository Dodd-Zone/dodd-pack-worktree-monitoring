// Registers the Dodd core's tsx, so the core's TypeScript modules (src/core.ts
// loads them) run. Top-level code with no exports: bin/wt.mjs imports it first,
// and scripts/build.mjs puts this file's text at the top of each ESM bundle.
// tsx comes from the core named by DODD_CORE_ROOT (its services and packages
// install it), else from this pack's own dev dependencies.
//
// Before that it makes Windows start programs, such as Git and gh, only from PATH and never from the current
// folder. The value tells src/exec.ts that the pack set it, not the user.
import { createRequire as __coreTsxRequire } from "node:module";
import __coreTsxPath from "node:path";
if (process.platform === "win32") process.env.NoDefaultCurrentDirectoryInExePath ??= "dodd-wt";
{
  const core = process.env.DODD_CORE_ROOT?.trim();
  if (!core) throw new Error("Set DODD_CORE_ROOT to the installed Dodd core checkout (the core sets it when it runs this pack).");
  const places = ["services/jobs", "services/mcp", "packages/tasks"].map((p) => __coreTsxPath.join(core, p, "package.json"));
  let api = null;
  for (const place of [...places, import.meta.url]) {
    try {
      api = __coreTsxRequire(place)("tsx/esm/api");
      break;
    } catch {
      /* the next place */
    }
  }
  if (!api) throw new Error(`tsx is not installed in the core at ${core}; run its dependency install.`);
  api.register();
}
