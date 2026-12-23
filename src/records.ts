// Append-only state for wt, in the workspace's state folder:
//   .dodd/worktrees.jsonl  one line per create / land / remove; the last line for a path wins
//   .dodd/wt-ledger.jsonl  one line per removal, written before the removal (rule L1)
// One appendFileSync per line, so parallel sessions interleave whole lines.

import fs from "node:fs";
import path from "node:path";
import { stateDirOf } from "./core.ts";
import { pathState } from "./fsstate.ts";
import { normPath } from "./profiles.ts";

export interface WorktreeRecord {
  event: "create" | "land" | "remove";
  at: string;
  repo: string;
  path: string;
  branch?: string | null;
  task?: string | null;
  session?: string | null;
  harness?: string | null;
  created?: string;
  pr?: string | null;
}

export interface LedgerLine {
  time: string;
  repo: string;
  path: string;
  branch: string | null;
  head: string | null;
  remoteBranchExists: boolean | null;
  pr: string | null;
  reason: string;
  undo: string;
}

export function recordsFile(home: string): string {
  return path.join(stateDirOf(home), "worktrees.jsonl");
}

export function ledgerFile(home: string): string {
  return path.join(stateDirOf(home), "wt-ledger.jsonl");
}

function appendLine(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(value) + "\n", "utf8");
}

export function appendRecord(home: string, rec: WorktreeRecord): void {
  appendLine(recordsFile(home), rec);
}

export function appendLedger(home: string, line: LedgerLine): void {
  appendLine(ledgerFile(home), line);
}

/** Why the records could not be read, or not all of them. No file yet is not a gap. */
export type RecordsGap = "denied" | "unreadable" | "damaged";

/** The merged record per worktree path (later lines override earlier fields). */
export function readRecords(home: string, onGap?: (gap: RecordsGap) => void): Map<string, WorktreeRecord> {
  const out = new Map<string, WorktreeRecord>();
  let text = "";
  try {
    text = fs.readFileSync(recordsFile(home), "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM") onGap?.("denied");
    else if (pathState(recordsFile(home)) !== "missing") onGap?.("unreadable");
    return out;
  }
  let damaged = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as WorktreeRecord;
      if (!rec || typeof rec.path !== "string") {
        damaged = true;
        continue;
      }
      const key = normPath(rec.path);
      if (rec.event === "create") {
        out.set(key, rec);
        continue;
      }
      const prev = out.get(key);
      const merged: WorktreeRecord = { ...(prev ?? rec), event: rec.event, at: rec.at };
      for (const [k, v] of Object.entries(rec)) if (v !== undefined && v !== null) (merged as unknown as Record<string, unknown>)[k] = v;
      out.set(key, merged);
    } catch {
      damaged = true; // a torn or foreign line: skip it
    }
  }
  if (damaged) onGap?.("damaged");
  return out;
}

/** Session id and harness of the calling agent, best effort. */
export function callerSession(env: NodeJS.ProcessEnv): { session: string | null; harness: string } {
  if (env.CLAUDE_CODE_SESSION_ID) return { session: env.CLAUDE_CODE_SESSION_ID, harness: "claude" };
  const codex = env.CODEX_THREAD_ID ?? env.CODEX_SESSION_ID;
  if (codex) return { session: codex, harness: "codex" };
  const agy = env.AGY_SESSION_ID ?? env.ANTIGRAVITY_SESSION_ID;
  if (agy) return { session: agy, harness: "antigravity" };
  return { session: null, harness: env.DODD_WT_HARNESS?.trim() || "manual" };
}
