// Append-only state for wt, in the workspace's state folder:
//   .dodd/worktrees.jsonl  one line per create / land / remove; the last line for a path wins
//   .dodd/wt-ledger.jsonl  one line per removal, written before the removal (rule L1)
// One appendFileSync per line, so parallel sessions interleave whole lines.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stateDirOf } from "./core.ts";
import { pathState } from "./fsstate.ts";
import { normPath, placeOf } from "./profiles.ts";

export interface WorktreeRecord {
  event: "create" | "land" | "remove";
  at: string;
  repo: string;
  path: string;
  branch?: string | null;
  task?: string | null;
  /** Its key when the worktree was made. Only the page before the first scan shows it; everything else asks for the key of today (tasks.ts). */
  taskKey?: string;
  session?: string | null;
  harness?: string | null;
  created?: string;
  /** The text of the marker in the worktree's own Git folder; missing when `wt create` was older or could not write it. */
  marker?: string;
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

/** The merged record per worktree folder (`normPath(placeOf(path))`); empty when there are none, or they cannot be read. */
export function readRecords(home: string, onGap?: (gap: RecordsGap) => void): Map<string, WorktreeRecord> {
  return loadRecords(home, onGap) ?? new Map();
}

/**
 * The merged record per worktree folder (later lines override earlier fields; the path stays as the
 * creation wrote it), or null when the file is there but cannot be read. A removal, or a line about another repository, ends what was
 * recorded before it: a later worktree at the same path does not inherit it.
 */
export function loadRecords(home: string, onGap?: (gap: RecordsGap) => void): Map<string, WorktreeRecord> | null {
  const out = new Map<string, WorktreeRecord>();
  let text = "";
  try {
    text = fs.readFileSync(recordsFile(home), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Windows answers "not found" below a file too.
    if (code === "ENOENT" && pathState(recordsFile(home)) === "missing") return out;
    onGap?.(code === "EACCES" || code === "EPERM" ? "denied" : "unreadable");
    return null;
  }
  let damaged = false;
  const keys = new Map<string, string>(); // each path is looked up on the disk once
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as WorktreeRecord;
      if (!rec || typeof rec.path !== "string") {
        damaged = true;
        continue;
      }
      const key = keys.get(rec.path) ?? normPath(placeOf(rec.path));
      keys.set(rec.path, key);
      if (rec.event === "create") {
        out.set(key, rec);
        continue;
      }
      const last = out.get(key);
      const prev = last && last.event !== "remove" && last.repo === rec.repo ? last : undefined;
      const merged: WorktreeRecord = { ...(prev ?? rec), event: rec.event, at: rec.at };
      for (const [k, v] of Object.entries(rec)) if (v !== undefined && v !== null && !(prev && k === "path")) (merged as unknown as Record<string, unknown>)[k] = v;
      out.set(key, merged);
    } catch {
      damaged = true; // a torn or foreign line: skip it
    }
  }
  if (damaged) onGap?.("damaged");
  return out;
}

/** In the worktree's own Git folder, which Git deletes with it and makes new for the next one at the same path. */
function markerFile(dir: string): string {
  const pointer = /^gitdir: (.+?)\s*$/.exec(fs.readFileSync(path.join(dir, ".git"), "utf8"));
  if (!pointer) throw new Error("not a linked worktree");
  return path.join(path.resolve(dir, pointer[1]!), "dodd-wt");
}

/** Marks a new worktree as made by `wt create`; the text goes into its creation record. */
export function writeMarker(dir: string): string {
  const marker = randomUUID();
  fs.writeFileSync(markerFile(dir), `${marker}\n`, { flag: "wx" });
  return marker;
}

/**
 * Why a worktree does not count as made by `wt create`, or null when it does: its path has a creation
 * record for this repository, and its marker is the one in that record. A worktree from before the
 * marker counts when its folder is not newer than the record. So one made by hand where a recorded
 * one used to be never counts, and one where that can't be told does not either. `listed`: the path that
 * Git keeps for it, which can go through a link. A record that names it by another path counts only with the marker.
 */
export function notMadeHere(records: Map<string, WorktreeRecord> | null, repo: string, dir: string, listed = dir): string | null {
  if (!records) return "the creation records cannot be read";
  const rec = records.get(normPath(placeOf(dir)));
  if (!rec || rec.event === "remove") return "no creation record";
  if (String(rec.repo).toLowerCase() !== repo.toLowerCase()) return "its creation record is for another repository";
  const created = Date.parse(rec.created ?? "");
  if (Number.isNaN(created)) return "no creation record";
  const folder = fs.statSync(dir, { throwIfNoEntry: false });
  // A missing or half deleted worktree: cleanup keeps it for that reason, whoever made it.
  if (!folder || pathState(path.join(dir, ".git")) === "missing") return null;
  let marker: string | undefined;
  try {
    marker = fs.readFileSync(markerFile(dir), "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return `${CANT_TELL}its marker can't be read`;
  }
  if (marker !== undefined || rec.marker) return marker === rec.marker ? null : "another worktree was made at this path since its creation record";
  if (normPath(rec.path) !== normPath(listed)) return `${CANT_TELL}it has no marker, and its creation record has another path: ${rec.path}`;
  // Without creation times a file system reports none, or the change time instead.
  if (!(folder.birthtimeMs > 0) || folder.birthtimeMs === folder.ctimeMs) return `${CANT_TELL}it has no marker, and this disk keeps no creation times`;
  return folder.birthtimeMs - created > 60_000 ? "the folder is newer than its creation record" : null;
}

/** How a reason starts when it can't be told who made a worktree. */
export const CANT_TELL = "can't tell whether dodd wt made it: ";

/** Session id and harness of the calling agent, best effort. */
export function callerSession(env: NodeJS.ProcessEnv): { session: string | null; harness: string } {
  if (env.CLAUDE_CODE_SESSION_ID) return { session: env.CLAUDE_CODE_SESSION_ID, harness: "claude" };
  const codex = env.CODEX_THREAD_ID ?? env.CODEX_SESSION_ID;
  if (codex) return { session: codex, harness: "codex" };
  const agy = env.AGY_SESSION_ID ?? env.ANTIGRAVITY_SESSION_ID;
  if (agy) return { session: agy, harness: "antigravity" };
  return { session: null, harness: env.DODD_WT_HARNESS?.trim() || "manual" };
}
