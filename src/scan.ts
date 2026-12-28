// The worktree scan: `wt list --all` with the contract fields, written to
// <state>/packs/worktree-monitoring/scan.json for the dashboard provider. It runs
// as the `worktree-scan` job (and `wt scan`), never in the dashboard's render
// path: gh takes about a minute for 40 worktrees, and fingerprints hash files.
//
// A failure never replaces a good scan with an empty one: when the worktrees
// cannot be listed at all, the last rows stay, with their own time, and the
// error is recorded beside them. When only gh fails, the rows are written with
// PR state unknown and the gh error is recorded.
//
// While it runs, <state>/packs/worktree-monitoring/looking.json says so. Before the
// first scan that file also gets every worktree at once, without what takes long
// (gh, the fingerprints), so the page has the whole list before the scan has ended.

import fs from "node:fs";
import path from "node:path";
import { stateDirOf, writeFileAtomic } from "./core.ts";
import { scanRows, type EnrichOptions, type WtRow } from "./contract.ts";
import { resolveHome } from "./wt.ts";

export const PACK_ID = "worktree-monitoring";
export const SCAN_VERSION = 1;

export interface ScanFile {
  version: typeof SCAN_VERSION;
  /** When the rows were read. */
  at: string;
  rows: WtRow[];
  skipped?: { name: string; reason: string }[];
  skippedCount?: number;
  /** Why the last attempt could not list worktrees; the rows are then those of `at`. */
  error?: string;
  errorAt?: string;
  /** Why PR state could not be read (gh); the rows' PR state is then unknown. */
  prError?: string;
}

/** A scan that is under way. One that is cut off leaves the file behind: whether `pid` still runs tells. */
export interface LookingFile {
  version: typeof SCAN_VERSION;
  /** When it began. */
  at: string;
  pid: number;
  /** Before the first scan: the worktrees, with pull requests and proof not looked at. */
  rows?: WtRow[];
}

export function lookingFile(home: string): string {
  return path.join(stateDirOf(home), "packs", PACK_ID, "looking.json");
}

export function scanFile(home: string): string {
  return path.join(stateDirOf(home), "packs", PACK_ID, "scan.json");
}

function previous(file: string): ScanFile | null {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8")) as ScanFile;
    return s?.version === SCAN_VERSION && Array.isArray(s.rows) ? s : null;
  } catch {
    return null;
  }
}

/** Say that a scan runs, and before the first one also what there is. Returns what takes the word back. Never fails the scan. */
function sayLooking(home: string, at: string, opts: EnrichOptions, first: boolean): () => void {
  const file = lookingFile(home);
  const say = (rows?: WtRow[]) => {
    const looking: LookingFile = { version: SCAN_VERSION, at, pid: process.pid, ...(rows ? { rows } : {}) };
    writeFileAtomic(file, `${JSON.stringify(looking)}\n`);
  };
  try {
    say();
    if (first) say(scanRows({ ...opts, home, noPr: true, fingerprintBudgetMs: 0 }).rows);
  } catch {
    // What stops the listing stops the scan too, which records it.
  }
  return () => {
    try {
      // Another scan may have begun since, and says so itself.
      if ((JSON.parse(fs.readFileSync(file, "utf8")) as LookingFile).pid === process.pid) fs.rmSync(file);
    } catch {
      // It is gone, or can't be read: the page does not count it once this process has ended.
    }
  };
}

/** Scan and write; returns the file's content. A failed listing is recorded, not thrown. */
export function runScan(opts: EnrichOptions = {}): { file: string; scan: ScanFile } {
  const home = resolveHome(opts);
  const file = scanFile(home);
  const now = (opts.now?.() ?? new Date()).toISOString();
  const last = previous(file);
  const looked = sayLooking(home, now, opts, !last || (!!last.error && !last.rows.length));
  let scan: ScanFile;
  try {
    const { rows, skipped, prError } = scanRows({ ...opts, home });
    scan = { version: SCAN_VERSION, at: now, rows, skipped, skippedCount: skipped.length, ...(prError ? { prError } : {}) };
  } catch (e) {
    const error = (e as Error).message;
    scan = last?.rows.length
      ? { version: SCAN_VERSION, at: last.at, rows: last.rows, error, errorAt: now }
      : { version: SCAN_VERSION, at: now, rows: [], error, errorAt: now };
  }
  try {
    writeFileAtomic(file, `${JSON.stringify(scan, null, 1)}\n`);
  } finally {
    looked();
  }
  return { file, scan };
}
