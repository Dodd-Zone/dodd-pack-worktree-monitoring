// The check pin (docs/worktrees.md, "Pinned checks"): what the Stop hook may run is the command
// list the owner approved on /review/activation, not whatever the working profile says now.
//
// One group per project repo, `check:<PROJECT>/<repo>`, holds every list the pack may run
// (setup, verify.quick, verify.full, verify.deep) as { label, command } in that order. Core's
// @dodd/activation (0.52 and later) decides; on a core without it every function here says
// "unavailable" and the pack behaves as before (0.3.0). A core that HAS the package but cannot use it, or a list the
// core refuses to key (an over-long repo name), is never "unavailable": the pinned run then runs nothing. The pin covers the command line, not the program
// it runs, and `wt verify` or `wt land` typed by a person keep running the working profile (they
// only record whether it matched).

import { activation, activationUnusable, type ActivationApi, type CheckCommand, type CheckPin } from "./core.ts";
import type { RepoProfile } from "./profiles.ts";

export type PinState = "match" | "differs" | "new" | "paused" | "damaged" | "unavailable" | "invalid";
export interface CheckPinInfo {
  state: PinState;
  /** The approved list's digest, when one is in effect. */
  digest: string | null;
  /** For `invalid`: why nothing could be checked (the module would not load, or the core refused the key). */
  reason?: string;
}

export const checkKeyOf = (repo: Pick<RepoProfile, "project" | "name">) => `check:${repo.project}/${repo.name}`;

/** Every list the pack may run for a repo, in the order it resolves them. A `setup` of "none" is no command. */
export function resolvedCommands(repo: Pick<RepoProfile, "setup" | "verify">): CheckCommand[] {
  const out: CheckCommand[] = [];
  if (repo.setup && repo.setup !== "none") out.push({ label: "setup", command: repo.setup });
  for (const level of ["quick", "full", "deep"] as const) for (const command of repo.verify[level]) out.push({ label: `verify.${level}`, command });
  return out;
}

const UNAVAILABLE: CheckPinInfo = { state: "unavailable", digest: null };
/** What a pinned run does when the check cannot be decided: nothing runs (the same as an unapproved list). */
const FAIL_CLOSED: CheckPin = { run: false, state: "damaged" };

export interface ActivationSource {
  api: ActivationApi | null;
  unusable: string | null;
}
const CORE_ACTIVATION: ActivationSource = { api: activation, unusable: activationUnusable };

/**
 * What the approval says about this repo's working commands. Read-only; never throws.
 *   - no activation package in the core: unavailable, and the working profile runs (an older core);
 *   - the package is there but cannot be used, or the core throws for this repo (a key it refuses): invalid, and a
 *     pinned run runs nothing, because an unapproved command must never run just because the check failed.
 */
export function readPin(home: string, repo: RepoProfile, source: ActivationSource = CORE_ACTIVATION): { info: CheckPinInfo; pin: CheckPin | null } {
  if (source.unusable) return { info: { state: "invalid", digest: null, reason: source.unusable }, pin: FAIL_CLOSED };
  if (!source.api) return { info: UNAVAILABLE, pin: null };
  try {
    const pin = source.api.approvedCheck(home, { key: checkKeyOf(repo), commands: resolvedCommands(repo) });
    return { info: { state: pin.state, digest: pin.run ? pin.digest : null }, pin };
  } catch (e) {
    return { info: { state: "invalid", digest: null, reason: `the core could not check ${checkKeyOf(repo).slice(0, 80)}: ${(e as Error).message.split("\n")[0]}` }, pin: FAIL_CLOSED };
  }
}

export interface ObservedCheck {
  key: string;
  project: string;
  repo: string;
  commands: CheckCommand[];
  /** `unavailable` without core support; `invalid` when the list cannot be a check group (too long, a bad label). */
  state: PinState | "invalid";
  /** Whether this run changed what Review will show. */
  recorded: boolean;
}

/** List every profiled repo's resolved commands and, with `observe`, record them so the first approval page can show them. Records no authority. */
export function checksOf(home: string, repos: RepoProfile[], { observe }: { observe: boolean }): ObservedCheck[] {
  return repos.map((repo) => {
    const key = checkKeyOf(repo);
    const commands = resolvedCommands(repo);
    const base = { key, project: repo.project, repo: repo.name, commands };
    if (activationUnusable) return { ...base, state: "invalid" as const, recorded: false };
    if (!activation) return { ...base, state: "unavailable" as const, recorded: false };
    try {
      if (observe) {
        const r = activation.observeCheck(home, { key, commands });
        return { ...base, state: r.state, recorded: r.recorded };
      }
      return { ...base, state: readPin(home, repo).info.state, recorded: false };
    } catch {
      return { ...base, state: "unavailable" as const, recorded: false };
    }
  });
}
