// The pack's only door into the Dodd core. The engine files copied from core's
// services/wt import from here instead of from @dodd/core-lib and @dodd/tasks
// (each import line was replaced by one that names this file).
//
// The engine reads and writes core state (tasks, decisions, presence, activity)
// through core's own modules, as the installed jobs do. Core 0.51 grants cover
// only the MCP tools' `task.get`, not these imports. The manifest records them
// (`x-core-internals`) and `host.core` pins the core range this was tested with.
// A grant-backed adapter will replace them.
//
// The core is the checkout named by DODD_CORE_ROOT; core passes it to scheduled
// jobs, and the `dodd wt` command will pass it too. Each module is found through
// the core package's own `exports` map, so a file moving inside the core does
// not break the pack. Core's TypeScript modules need tsx registered first, which
// bin/wt.mjs and the self-test runner do.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type * as FsAtomic from "@dodd/core-lib/fs-atomic";
import type * as GhAccounts from "@dodd/core-lib/gh-accounts";
import type * as LegacyNames from "@dodd/core-lib/legacy-names";
import type * as Notices from "@dodd/core-lib/notices";
import type * as Presence from "@dodd/core-lib/presence";
import type * as ProjectIdentity from "@dodd/core-lib/project-identity";
import type * as RedactLocal from "@dodd/core-lib/redact-local";
import type * as Tasks from "@dodd/tasks";
import type * as Decisions from "@dodd/tasks/decisions";

const configured = process.env.DODD_CORE_ROOT?.trim();
if (!configured) throw new Error("Set DODD_CORE_ROOT to the installed Dodd core checkout.");
export const coreRoot = path.resolve(configured);

/** The file a core workspace package exports under `subpath` ("." or "./name"). */
export function coreModulePath(pkg: "core-lib" | "tasks", subpath: string): string {
  const dir = path.join(coreRoot, "packages", pkg);
  let manifest: { exports?: Record<string, unknown> };
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  } catch {
    throw new Error(`DODD_CORE_ROOT (${coreRoot}) is not a Dodd core checkout: packages/${pkg}/package.json is missing.`);
  }
  const target = manifest.exports?.[subpath];
  if (typeof target !== "string") throw new Error(`@dodd/${pkg} in ${coreRoot} has no export "${subpath}"; this core is older or newer than the pack supports.`);
  return path.join(dir, target);
}

const load = <T>(pkg: "core-lib" | "tasks", subpath: string) => import(pathToFileURL(coreModulePath(pkg, subpath)).href) as Promise<T>;

const [fsAtomic, ghAccounts, legacyNames, notices, presence, projectIdentity, redact, tasks, decisions] = await Promise.all([
  load<typeof FsAtomic>("core-lib", "./fs-atomic"),
  load<typeof GhAccounts>("core-lib", "./gh-accounts"),
  load<typeof LegacyNames>("core-lib", "./legacy-names"),
  load<typeof Notices>("core-lib", "./notices"),
  load<typeof Presence>("core-lib", "./presence"),
  load<typeof ProjectIdentity>("core-lib", "./project-identity"),
  load<typeof RedactLocal>("core-lib", "./redact-local"),
  load<typeof Tasks>("tasks", "."),
  load<typeof Decisions>("tasks", "./decisions"),
]);

export const { writeFileAtomic } = fsAtomic;
export const { ghEnvFor, parseGhAccounts } = ghAccounts;
export const { stateDirOf } = legacyNames;
export const { activeHold } = notices;
export const { gitInfo, isSessionId, listPresence, patchPresence, presenceDir, presenceFile, presenceState, readPresence, touchPresence } = presence;
export const { readMachineRegistry, readProjectDocuments, ProjectManifestSchema, MachineRegistrySchema } = projectIdentity;
export const { redactLocal } = redact;
export const { findProject, loadTaskSettings, openTaskStore } = tasks;
export const { askDecision, listDecisions } = decisions;

// Protected activation (core 0.52 and later): the Stop-hook check pin. A core without the package
// (core 0.51) has none, and the pack then behaves as before (0.3.0; docs/worktrees.md, "Pinned checks").
export interface CheckCommand { label: string; command: string }
export type CheckPin =
  | { run: true; commands: CheckCommand[]; state: "match" | "differs"; digest: string }
  | { run: false; state: "new" | "paused" | "damaged" };
export interface ActivationApi {
  observeCheck(ws: string, args: { key: string; commands: CheckCommand[] }): { recorded: boolean; state: "match" | "differs" | "new" | "invalid" };
  approvedCheck(ws: string, args: { key: string; commands: CheckCommand[] }): CheckPin;
}
export interface ActivationLoad {
  /** The check API, when the core has the package and it loads. */
  api: ActivationApi | null;
  /**
   * Why a package that IS there could not be used (an import error, a changed export shape): the Stop hook then runs
   * nothing in pinned mode. null when the core has no activation package at all, which is the old behaviour.
   */
  unusable: string | null;
}

/** Look for protected activation in a core checkout. Absent is not the same as broken: only absent means "an older core". */
export async function loadActivationFrom(root: string): Promise<ActivationLoad> {
  const dir = path.join(root, "packages", "activation");
  const manifestFile = path.join(dir, "package.json");
  if (!fs.existsSync(manifestFile)) return { api: null, unusable: null };
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as { exports?: Record<string, string | { default?: string }> };
    const entry = manifest.exports?.["."];
    const target = typeof entry === "string" ? entry : entry?.default;
    if (typeof target !== "string") return { api: null, unusable: "packages/activation exports no entry point" };
    const api = (await import(pathToFileURL(path.join(dir, target)).href)) as Partial<ActivationApi>;
    if (typeof api.observeCheck !== "function" || typeof api.approvedCheck !== "function") return { api: null, unusable: "packages/activation has no observeCheck and approvedCheck" };
    return { api: api as ActivationApi, unusable: null };
  } catch (e) {
    return { api: null, unusable: `packages/activation could not be loaded: ${(e as Error).message.split("\n")[0]}` };
  }
}
const loaded = await loadActivationFrom(coreRoot);
export const activation = loaded.api;
export const activationUnusable = loaded.unusable;

