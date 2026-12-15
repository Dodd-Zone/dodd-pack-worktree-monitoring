// wt's part of the presence feed (design 2026-11-08-agent-coordination, section
// 4, "Writers"): `wt create` and `wt land` set the calling session's worktree and
// branch, and a landing adds to its landed[] and writes one session.landed
// activity line.
//
// Best effort only. wt never creates a presence record (the hooks do), and a
// missing session id, a missing record or any error is ignored: presence never
// fails or slows a wt command.

import fs from "node:fs";
import path from "node:path";
import { stateDirOf } from "./core.ts";
import { gitInfo, isSessionId, patchPresence, readPresence } from "./core.ts";
import { callerSession } from "./records.ts";

/** landed[] keeps the newest this many, deduped by PR URL. */
export const LANDED_MAX = 5;

export interface LandedEntry {
  branch: string;
  pr: string;
  at: string;
}

export interface PresenceUpdate {
  home: string;
  env: NodeJS.ProcessEnv;
  /** The worktree; its realpath (as the hooks write it) is recorded. */
  worktree: string;
  branch: string;
  at: string;
  /** Set on a real landing: the PR that was opened or updated. */
  pr?: string;
}

/** The new landed[]: this landing first, an older entry for the same PR dropped, at most LANDED_MAX. */
export function nextLanded(prev: unknown, entry: LandedEntry): LandedEntry[] {
  const old = Array.isArray(prev) ? (prev as LandedEntry[]).filter((x) => x && typeof x.pr === "string" && x.pr !== entry.pr) : [];
  return [entry, ...old].slice(0, LANDED_MAX);
}

/**
 * Patch the calling session's presence record. Returns true when a record was
 * patched; false (never a throw) when there is no valid session id, no record,
 * or anything went wrong.
 */
export function notePresence(u: PresenceUpdate): boolean {
  try {
    const { session } = callerSession(u.env);
    if (!isSessionId(session)) return false;
    const stateDir = stateDirOf(u.home);
    const prev = readPresence(stateDir, session);
    if (!prev) return false;
    const worktree = gitInfo(u.worktree).worktree ?? path.resolve(u.worktree);
    const patch: Record<string, unknown> = { worktree, branch: u.branch };
    if (u.pr) patch.landed = nextLanded(prev.landed, { branch: u.branch, pr: u.pr, at: u.at });
    if (!patchPresence(stateDir, session, patch)) return false;
    if (u.pr) {
      // The activity line format of @dodd/tasks recordActivity (ActivityEvent),
      // written here rather than imported: loading the @dodd/tasks index costs
      // about 0.3 s per wt command. One appendFileSync per line, as the hooks do.
      const line = {
        at: u.at,
        kind: "session.landed",
        ref: session,
        title: `Session ${session.slice(0, 8)} landed ${u.branch}: ${u.pr}`,
        detail: `PR ${u.pr} from ${u.branch}`,
        actor: "wt",
        pr: u.pr,
        branch: u.branch,
      };
      const dir = path.join(stateDir, "activity");
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, `${u.at.slice(0, 7)}.jsonl`), `${JSON.stringify(line)}\n`);
    }
    return true;
  } catch {
    return false;
  }
}
