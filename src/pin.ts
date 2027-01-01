// The check pin (docs/worktrees.md, "Pinned checks"): what the Stop hook may run is the command
// list the owner approved on /review/activation, not whatever the working profile says now.
//
// One group per project repo, `check:<PROJECT>/<repo>`, holds every list the pack may run
// (setup, verify.quick, verify.full, verify.deep) as { label, command } in that order. Core's
// @dodd/activation decides. When it cannot be used, or refuses a list's key (an over-long repo name),
// the state is "invalid" and the pinned run runs nothing. The pin covers the command line, not the program
// it runs. `wt land` runs the approved list too, and stops without one. Only `wt verify` without
// `--approved` runs the working profile, and records whether it matched.

import path from "node:path";
import { activationLoad, stateDirOf, type ActivationLoad, type CheckCommand, type CheckPin } from "./core.ts";
import { pathState } from "./fsstate.ts";
import type { RepoProfile } from "./profiles.ts";

export type PinState = "match" | "differs" | "new" | "paused" | "damaged" | "invalid";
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

/** What a pinned run does when the check cannot be decided: nothing runs (the same as an unapproved list). */
const FAIL_CLOSED: CheckPin = { run: false, state: "damaged" };

/**
 * What the approval says about this repo's working commands. Read-only; never throws.
 * When the core's package cannot be used, or throws for this repo (a key it refuses), the state is invalid and a
 * pinned run runs nothing: an unapproved command must never run just because the check failed.
 */
export function readPin(home: string, repo: RepoProfile, source: ActivationLoad = activationLoad): { info: CheckPinInfo; pin: CheckPin } {
  if (!source.api) return { info: { state: "invalid", digest: null, reason: source.unusable }, pin: FAIL_CLOSED };
  try {
    const pin = source.api.approvedCheck(home, { key: checkKeyOf(repo), commands: resolvedCommands(repo) });
    return { info: { state: pin.state, digest: pin.run ? pin.digest : null }, pin };
  } catch (e) {
    return { info: { state: "invalid", digest: null, reason: `the core could not check ${checkKeyOf(repo).slice(0, 80)}: ${(e as Error).message.split("\n")[0]}` }, pin: FAIL_CLOSED };
  }
}

/** Why a run with approved commands only runs nothing, and where to approve them. */
export function notApproved(repo: Pick<RepoProfile, "project" | "name">, info: CheckPinInfo): string {
  return info.state === "invalid"
    ? `the check list for ${repo.project}/${repo.name} could not be checked (${info.reason ?? "invalid"}), so nothing ran; see the dashboard's Review page (/review/activation)`
    : `the check list for ${repo.project}/${repo.name} is not approved (${info.state}); approve it on the dashboard's Review page (/review/activation)`;
}

export interface ApprovedList {
  commands: CheckCommand[];
  /** The approved list's digest; null when the repo has no commands and none were ever approved. */
  digest: string | null;
  /** The working profile has other commands, which wait for approval. */
  differs: boolean;
}

/** The commands `wt land` may run, or why it may not land. A repo without check commands has nothing to approve: a `setup` runs only in `wt create`. */
export function approvedList(home: string, repo: RepoProfile, source?: ActivationLoad): ApprovedList | { refused: string } {
  const { info, pin } = readPin(home, repo, source);
  const checks = (list: CheckCommand[]) => list.some((x) => x.label.startsWith("verify."));
  // Only a setup was approved, and checks were added since: landing on none of them would pass over all of them.
  if (pin.run && !checks(pin.commands) && checks(resolvedCommands(repo))) return { refused: `the approved list for ${repo.project}/${repo.name} has no check commands yet; approve the changed list on the dashboard's Review page (/review/activation)` };
  if (pin.run) return { commands: pin.commands, digest: pin.digest, differs: pin.state === "differs" };
  // "paused" is also what the core says before anything was ever approved in this workspace.
  const none = info.state === "new" || (info.state === "paused" && pathState(path.join(stateDirOf(home), "activation", "state.json")) === "missing");
  if (none && !checks(resolvedCommands(repo))) return { commands: [], digest: null, differs: false };
  return { refused: notApproved(repo, info) };
}

export interface ObservedCheck {
  key: string;
  project: string;
  repo: string;
  commands: CheckCommand[];
  /** `invalid` when the core cannot check the list (too long, a bad label). */
  state: PinState;
  /** Whether this run changed what Review will show. */
  recorded: boolean;
}

/** List every profiled repo's resolved commands and, with `observe`, record them so the first approval page can show them. Records no authority. */
export function checksOf(home: string, repos: RepoProfile[], { observe }: { observe: boolean }): ObservedCheck[] {
  return repos.map((repo) => {
    const key = checkKeyOf(repo);
    const commands = resolvedCommands(repo);
    const base = { key, project: repo.project, repo: repo.name, commands };
    try {
      if (observe && activationLoad.api) {
        const r = activationLoad.api.observeCheck(home, { key, commands });
        return { ...base, state: r.state, recorded: r.recorded };
      }
      return { ...base, state: readPin(home, repo).info.state, recorded: false };
    } catch {
      return { ...base, state: "invalid" as const, recorded: false };
    }
  });
}
