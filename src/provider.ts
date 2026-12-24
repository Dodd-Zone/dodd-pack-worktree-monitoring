// The Worktrees dashboard provider (dist/provider.cjs): the register and its
// inspector, the brief rows and the task chips, all drawn from the scan file
// the `worktree-scan` job writes. It reads that file and nothing else: no git,
// no gh, no core module, so it is cheap and safe in the dashboard's render path.
// Wording follows contract-worktrees.md: a state is a word with an icon, "clean"
// never means verified or safe, a session is "stopped", "last seen" or
// "unknown" (never "running"), landing and removal are commands to copy, and an
// external worktree offers no action.

import fs from "node:fs";
import path from "node:path";
import { pathState } from "./fsstate.ts";
import type { DashboardCell, DashboardDetail, DashboardTable, DashboardTaskChip } from "@dodd/core-lib/dashboard-table";
import type { WtRow } from "./contract.ts";
import type { ScanFile } from "./scan.ts";

export const SOURCE = "worktrees";
export const PAGE_HREF = "/packs/worktree-monitoring/worktrees";
/** A scan older than this is labelled stale (the job runs every 30 minutes). */
export const STALE_AFTER_MS = 2 * 60 * 60 * 1000;
/** Brief rows and a task's worktree words are dropped when the scan is older than this. */
export const DROP_AFTER_MS = 24 * 60 * 60 * 1000;
/** A larger scan file is not read (about 10,000 worktrees). */
export const MAX_SCAN_BYTES = 5 * 1024 * 1024;

/** The facts of one worktree, for a page of the core. A core that does not know them ignores them. */
export interface WorktreeFact {
  repo: string;
  /** The project key of the repo's profile; null for a folder no profile lists. */
  project: string | null;
  branch: string | null;
  path: string;
  /** Uncommitted files, and commits on no remote; null when unknown. */
  changed: number | null;
  unpushed: number | null;
  /** Nothing is left to land. */
  merged: boolean;
  /** The cleanup policy would remove it. */
  removable: boolean;
  missing: boolean;
  task: string | null;
  session: string | null;
  /** The last commit; null while the scan does not record it. */
  changedAt: string | null;
}
/** Its presence on a source result says the rows carry `worktree` facts; `unread` names what the scan could not give. */
export interface WorktreeFactsNote { unread: string[] }

interface Row { key: string; type: string; source: string; srcLabel: string; title?: string; url?: string; age_iso?: string; worktree?: WorktreeFact }
interface Result { rows: Row[]; cached: boolean; fetchedAt?: string; stale?: boolean; error?: string; hint?: string; table?: DashboardTable; worktreeFacts?: WorktreeFactsNote }
type Severity = "critical" | "attention" | "notice";
interface Attention { key: string; severity: Severity; title: string; reason: string; href: string; external?: boolean }

const chip = (text: string, extra: Partial<DashboardCell> = {}): DashboardCell => ({ text, kind: "chip", ...extra });
/** Literal in PowerShell: it takes the curly quotes for single quotes, and two of a kind stand for one. */
export const psQuote = (s: string) => `'${s.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
/** Literal in a POSIX shell. */
export const shQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/** A path for a command that works in PowerShell and Git Bash: forward slashes, quoted only when needed. */
export function quotePath(p: string): string {
  const slashed = p.replace(/\\/g, "/");
  if (/^[A-Za-z0-9_./:@+-]+$/.test(slashed)) return slashed;
  // Single quotes are literal in both shells; a path with one in it (PowerShell takes the curly ones too) gets double quotes.
  if (!/['\u2018-\u201b]/.test(slashed)) return `'${slashed}'`;
  if (!/[$`!"\u201c-\u201e]/.test(slashed)) return `"${slashed}"`;
  // No quoting fits both: PowerShell's on Windows, where the other shell then finds no such path; the shell's elsewhere.
  return process.platform === "win32" ? psQuote(slashed) : shQuote(slashed);
}

/** "5 min ago", "2 h ago", "3 d ago". */
export function agoText(iso: string, now: number): string {
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "at an unknown time";
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n: number) => String(n).padStart(2, "0");
/**
 * "15 Dec 2026, 12:12": the dashboard's date and time format (shortDateTime), in the zone of this machine, which is
 * the workspace's zone (the provider runs in the dashboard's own process). The scan file keeps the UTC instant;
 * the page never shows it raw.
 */
export function stampOf(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "an unknown time";
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
/** "3 min ago (15 Dec 2026, 12:12)": the relative time, then the formatted local time. */
export const whenText = (iso: string, now: number): string => (Number.isFinite(Date.parse(iso)) ? `${agoText(iso, now)} (${stampOf(iso)})` : agoText(iso, now));
const label = (r: WtRow) => r.branch ?? path.basename(r.path);

/** How many characters of a path the register shows (the full path stays in the inspector). */
export const PATH_COLUMN_CHARS = 20;
/**
 * The end of a path, which is the part that tells worktrees apart (they share a root). Forward
 * slashes; a path that fits is shown whole, else `…/` and the last folders that fit.
 */
export function shortPath(p: string, max = PATH_COLUMN_CHARS): string {
  const slashed = p.replace(/\\/g, "/").replace(/\/+$/, "");
  if (slashed.length <= max) return slashed;
  const parts = slashed.split("/");
  let tail = parts.pop() ?? "";
  while (parts.length && `…/${parts[parts.length - 1]}/${tail}`.length <= max) tail = `${parts.pop()}/${tail}`;
  // A single folder name too long for the column keeps its start, which is how the branch name begins too.
  return tail.length + 2 > max ? `${tail.slice(0, max - 1)}…` : `…/${tail}`;
}

/**
 * Nothing is left to land: the PR is merged (or the work is already in the base) and no new work came after it.
 * `wt land` opens a new PR when the old one is not open, so an open PR, uncommitted or unpushed work, or an
 * unknown count (null) keeps "Land it".
 */
const nothingToLand = (r: WtRow) =>
  r.pr?.state !== "OPEN" && (mergedByPr(r) || r.mergedIntoBase === true) && r.dirty === 0 && r.unpushed === 0;
/** A merged PR speaks for the worktree only when it holds HEAD and the base branch got it. An older scan has no answer and reads as before. */
const mergedByPr = (r: WtRow) => r.pr?.state === "MERGED" && r.prHasHead !== false && r.prHasHead !== null
  && r.prIntoBase !== false && r.prIntoBase !== null;
const keyOf = (s: string) => s.replace(/[^A-Za-z0-9._:-]+/g, "-").slice(0, 70);

/**
 * State words as chips (contract "States"). Several can hold at once. "Verified" appears only
 * when the evidence passed and still matches the worktree, with its level and time; evidence
 * that was not re-checked, or a worktree missing on disk, never reads as verified.
 */
export function stateCells(r: WtRow, now = Date.now()): DashboardCell[] {
  const c: DashboardCell[] = [r.managed ? chip("Managed", { icon: "folder" }) : chip("External", { icon: "link", quiet: true })];
  if (r.missing) c.push(chip("Missing on disk", { tone: "danger" }));
  if (r.dirty) c.push(chip(`Uncommitted ${r.dirty}`, { tone: "warn" }));
  if (r.unpushed) c.push(chip(`Unpushed ${r.unpushed}`, { tone: "warn" }));
  if (r.verify && !r.missing) {
    const when = agoText(r.verify.at, now);
    if (!r.verify.ok) c.push(chip(`Verify failed (${r.verify.level}, ${when})`, { tone: "danger" }));
    else if (r.proofStale === true) c.push(chip(`Proof stale (${r.verify.level}, ${when})`, { tone: "warn", icon: "clock" }));
    else if (r.proofStale === false) c.push(chip(`Verified ${r.verify.level}, ${when}`, { tone: "ok" }));
    else c.push(chip(`Evidence ${r.verify.level}, ${when}, not re-checked`, { icon: "info", quiet: true }));
  }
  return c;
}

export function prCells(r: WtRow): DashboardCell[] {
  if (r.pr === undefined) return [chip("PR unknown", { icon: "info", quiet: true })];
  if (r.pr === null) return [{ text: "none" }];
  const state = r.pr.state.toLowerCase();
  return [
    /^https:\/\//.test(r.pr.url) ? { text: `#${r.pr.number}`, kind: "link", href: r.pr.url } : { text: `#${r.pr.number}` },
    chip(`PR ${state}`, state === "merged" ? { tone: "ok" } : state === "open" ? { icon: "pipeline" } : {}),
  ];
}

function sessionCells(r: WtRow): DashboardCell[] {
  if (r.sessionState.word === "stopped") return [{ text: "stopped" }];
  if (r.sessionState.word === "last seen" && r.sessionState.at) return [{ text: "last seen" }, { text: r.sessionState.at, kind: "age" }];
  return [{ text: "unknown" }];
}

/** The inspector: the status facts, the latest verify evidence, the cleanup answer and the commands to copy. */
export function detailOf(r: WtRow, scanAt: string, now = Date.now()): DashboardDetail {
  const facts: DashboardDetail["facts"] = [
    { label: "Path", cells: [{ text: r.path }] },
    { label: "Repo", cells: [{ text: `${r.repo}${r.project && r.project !== "?" ? ` (${r.project})` : ""}` }] },
    { label: "Branch", cells: [{ text: r.branch ?? `detached at ${(r.head ?? "?").slice(0, 12)}` }] },
    { label: "State", cells: stateCells(r, now) },
    { label: "Pull request", cells: [...prCells(r), ...(r.reviewDecision ? [{ text: `review: ${r.reviewDecision.toLowerCase().replace(/_/g, " ")}` }] : [])] },
    { label: "Verify", cells: r.verify ? [{ text: `${r.verify.level}, ${r.verify.ok ? "passed" : "failed"}` }, { text: r.verify.at, kind: "age" }] : [{ text: "no evidence recorded" }] },
    { label: "Proof", cells: [{ text: !r.verify ? "nothing to compare" : r.proofStale === null ? "not checked in this scan" : r.proofStale ? "stale: changed since the evidence" : "matches the worktree" }] },
  ];
  if (r.tier) facts.push({ label: "Review tier", cells: [{ text: r.tier }] });
  facts.push({ label: "Task", cells: [{ text: r.linkedTask ?? "none" }] });
  facts.push({ label: "Session", cells: sessionCells(r) });
  if (r.created) facts.push({ label: "Created", cells: [{ text: r.created, kind: "age" }] });
  const blocks: DashboardDetail["blocks"] = [{
    heading: "Cleanup",
    text: r.cleanup.eligible
      ? "The cleanup policy would remove this worktree. Nothing is deleted from this page."
      : `The cleanup policy keeps it:\n${r.cleanup.reasons.map((x) => `- ${x}`).join("\n")}`,
  }];
  if (r.tier && r.tierReasons.length) blocks.push({ heading: `Why ${r.tier}`, text: r.tierReasons.slice(0, 6).map((x) => `- ${x}`).join("\n") });
  const commands: NonNullable<DashboardDetail["commands"]> = [];
  if (r.managed && !r.missing) {
    commands.push({ label: "Status in a terminal", text: `dodd wt status ${quotePath(r.path)}` });
    if (!nothingToLand(r)) commands.push({ label: "Land it (opens or updates the PR)", text: `dodd wt land ${quotePath(r.path)}` });
    if (r.cleanup.eligible) {
      commands.push({ label: "See what cleanup would remove (removes nothing)", text: "dodd wt cleanup --dry-run" });
      // Its own group, with no Copy button beside the safe commands: this one acts on every allowed worktree.
      blocks.push({
        heading: "Removes every allowed worktree",
        text: "dodd wt cleanup --yes\n\nNot only this one: every worktree the cleanup policy allows, in every repo. Read the dry run first; the undo ledger is kept.",
        mono: true,
      });
    }
  }
  return {
    title: label(r),
    meta: `${r.repo} · ${r.managed ? "managed" : "external"}`,
    facts,
    blocks,
    ...(commands.length ? { commands } : {}),
    note: r.managed
      ? `From the scan of ${stampOf(scanAt)}. Nothing runs from this page: land and remove in a terminal.`
      : `External: not made by dodd wt, so no action is offered. From the scan of ${stampOf(scanAt)}.`,
  };
}

/** Why one worktree needs the owner (contract rule 5): a T4 PR waiting for review, proof stale on an open PR, missing on disk. */
export function needsOf(r: WtRow, staleNote = ""): Attention[] {
  const out: Attention[] = [];
  {
    const name = `${r.repo} ${label(r)}`;
    const open = r.pr?.state === "OPEN";
    // The `wt land` Needs-you question stays the T4 source; this row only when none is open.
    if (open && r.tier === "T4" && r.reviewDecision !== "APPROVED" && !r.reviewAsked) {
      out.push({ key: keyOf(`t4:${r.repo}:${label(r)}`), severity: "attention", title: `${name}: T4 PR waiting for your review`,
        reason: `PR #${r.pr!.number} is T4${r.tierReasons[0] ? ` (${r.tierReasons[0]})` : ""}; ${r.reviewDecision === undefined ? "its review decision is unknown (gh could not say)" : "it has no approving review"}.${staleNote}`, href: r.pr!.url, external: true });
    }
    if (open && r.verify && r.proofStale === true) {
      out.push({ key: keyOf(`stale:${r.repo}:${label(r)}`), severity: "attention", title: `${name}: proof stale on an open PR`,
        reason: `It changed since its ${r.verify.level} verify. Run dodd wt verify in it before landing.${staleNote}`, href: PAGE_HREF });
    }
    if (r.missing) {
      out.push({ key: keyOf(`missing:${r.repo}:${label(r)}`), severity: "attention", title: `${name}: missing on disk`,
        reason: `Git still registers it, but the folder is gone. Run dodd wt cleanup to see what to do.${staleNote}`, href: PAGE_HREF });
    }
  }
  return out;
}

/** How old the scan is, and the note a stale one carries; null when it is too old to use. */
function freshness(scan: ScanFile, now: number): { note: string } | null {
  const age = now - Date.parse(scan.at);
  if (!(age <= DROP_AFTER_MS)) return null;
  return { note: age > STALE_AFTER_MS ? ` (From a scan ${agoText(scan.at, now)}; it may be out of date.)` : "" };
}

/** Every brief row, each with its own key. None from a scan older than DROP_AFTER_MS. */
export function attentionOf(scan: ScanFile | null, now = Date.now()): Attention[] {
  const fresh = scan ? freshness(scan, now) : null;
  if (!scan || !fresh) return [];
  const out = scan.rows.flatMap((r) => needsOf(r, fresh.note));
  const seen = new Map<string, number>();
  return out.map((a) => {
    const n = seen.get(a.key) ?? 0;
    seen.set(a.key, n + 1);
    return n ? { ...a, key: `${a.key}-${n}` } : a;
  });
}

/** Up to three chips per task: the branch, the PR state and the most pressing state word. */
export function chipsOf(scan: ScanFile | null, taskIds: string[], now = Date.now()): Record<string, DashboardTaskChip[]> {
  const out: Record<string, DashboardTaskChip[]> = {};
  const fresh = scan ? freshness(scan, now) : null;
  if (!scan || !fresh) return out;
  const rows = scan.rows;
  for (const id of taskIds) {
    const r = rows.find((x) => x.linkedTask === id);
    if (!r) continue;
    const name = label(r);
    const chips: DashboardTaskChip[] = [{ label: name.length > 40 ? `${name.slice(0, 39)}…` : name, icon: "branch", title: `${name} — ${r.path}${fresh.note}` }];
    if (r.pr) chips.push({ label: `PR ${r.pr.state.toLowerCase()}`, ...(r.pr.state === "MERGED" ? { tone: "ok" as const } : {}), title: r.pr.url });
    else if (r.pr === undefined) chips.push({ label: "PR unknown", icon: "info" });
    const words = stateCells(r, now).slice(1).filter((c) => c.tone === "danger" || c.tone === "warn" || c.tone === "ok");
    const pressing = words.find((c) => c.tone === "danger") ?? words.find((c) => c.tone === "warn") ?? words[0];
    if (pressing) chips.push({ label: pressing.text, ...(pressing.tone ? { tone: pressing.tone } : {}), ...(pressing.icon ? { icon: pressing.icon } : {}) });
    out[id] = chips.slice(0, 3);
  }
  return out;
}

/** The register: one row per worktree, grouped by repo, with filters and a detail each. */
export function tableOf(scan: ScanFile, now = Date.now()): DashboardTable {
  const items: DashboardTable["items"] = {};
  for (const r of scan.rows) {
    const filters = [""];
    if (needsOf(r).length) filters.push("needs-you");
    filters.push(r.managed ? "managed" : "external");
    if (r.pr?.state === "OPEN") filters.push("open-pr");
    else if (r.pr === undefined) filters.push("pr-unknown");
    if (r.cleanup.eligible) filters.push("removable");
    items[r.path] = {
      group: r.repo,
      sort: r.created ?? "",
      filters,
      cells: [
        // The branch first, then the end of the path and the linked task as quiet chips: one column, so the branch
        // keeps its room when the inspector narrows the register. Session and Age return as columns once the core
        // hides secondary columns beside the inspector on pack pages.
        // Not a mono column: the core hides mono and dim columns beside the inspector, and this one must stay.
        [{ text: label(r) }, chip(shortPath(r.path), { icon: "folder", quiet: true }), ...(r.linkedTask ? [chip(r.linkedTask, { icon: "task", quiet: true })] : [])],
        stateCells(r, now),
        prCells(r),
      ],
      detail: detailOf(r, scan.at, now),
    };
  }
  // An unchecked PR is not "no open PR": while any row is unchecked the zero is never shown on its own.
  const unchecked = scan.rows.filter((r) => r.pr === undefined).length;
  const prFilters = [
    ...(unchecked < scan.rows.length || !scan.rows.length ? [{ id: "open-pr", label: "Open PR" }] : []),
    ...(unchecked ? [{ id: "pr-unknown", label: "PR unknown" }] : []),
  ];
  return {
    version: 1,
    columns: [
      { header: "Branch and path", fill: true },
      { header: "State" },
      { header: "PR" },
    ],
    filters: [
      { id: "", label: "All" }, { id: "needs-you", label: "Needs you" }, { id: "managed", label: "Managed" },
      { id: "external", label: "External" }, ...prFilters, { id: "removable", label: "Cleanup would remove" },
    ],
    empty: "No worktrees in the last scan.",
    note: `Scanned ${whenText(scan.at, now)}.${scan.error ? ` The last scan failed ${agoText(scan.errorAt ?? scan.at, now)}: ${scan.error.slice(0, 200)}` : ""}${scan.prError ? ` PR state unknown: ${scan.prError.slice(0, 200)}` : ""} Read-only: landing and removal stay in the terminal (dodd wt land, dodd wt cleanup).`,
    items,
  };
}

/** The empty state before the first scan. The page shows the error line alone (the host drops the hint when there is
 *  an error), so this one line says how to fill it now: after an upgrade, or after the pack is turned on again, the
 *  first scheduled scan can be up to 30 minutes away. */
export const NO_SCAN = "No worktree scan yet. The worktree-scan job writes it every 30 minutes. To fill it now, press Run now on worktree-scan in System, Jobs (/system?tab=jobs&job=worktree-scan), or run `dodd wt scan`.";

export function factOf(r: WtRow): WorktreeFact {
  return {
    repo: r.repo,
    project: r.project && r.project !== "?" ? r.project : null,
    branch: r.branch ?? null,
    path: r.path,
    changed: r.dirty ?? null,
    unpushed: r.unpushed ?? null,
    merged: nothingToLand(r),
    removable: r.cleanup.eligible === true && r.dirty === 0 && r.unpushed === 0,
    // A folder without its .git file is there: Git calls it prunable, a page must not call it gone.
    missing: r.missing === true && r.exists !== true,
    task: r.linkedTask ?? null,
    session: r.session ?? null,
    changedAt: null,
  };
}

/**
 * A branch that is not in the base, and no word on its pull request: gh did not answer, or whether a finished
 * PR holds the last commit, or which branch got it, can't be told (an older scan never says). A missing folder is not looked up.
 */
const prNotKnown = (r: WtRow) =>
  !!r.branch && r.missing !== true && r.mergedIntoBase !== true
  && (r.pr === undefined || ((r.pr?.state === "MERGED" || r.pr?.state === "CLOSED") && typeof r.prHasHead !== "boolean")
    || (r.pr?.state === "MERGED" && typeof r.prIntoBase !== "boolean"));

/** What a scan that was read could not give. Fixed words: an error text or a folder name may hold a path. */
function gapsOf(scan: ScanFile): string[] {
  const out: string[] = [];
  if (scan.error) out.push(scan.rows.length ? "The last scan failed; these rows are from an earlier one." : "The last scan failed.");
  if (scan.prError) out.push("Pull request states could not be read.");
  const skipped = Array.isArray(scan.skipped) ? scan.skipped : [];
  const count = (...reasons: string[]) => skipped.filter((s) => reasons.includes(s?.reason)).length;
  const many = (n: number, one: string, more: string) => (n === 1 ? one : more).replace("#", String(n));
  const denied = count("EACCES", "EPERM");
  if (denied) out.push(`Not allowed to read worktree folders: ${denied}.`);
  const unreadFolders = count("worktree folder unreadable");
  if (unreadFolders) out.push(many(unreadFolders, "# worktree folder couldn't be read.", "# worktree folders couldn't be read."));
  const gone = count("base clone not found");
  if (gone) out.push(many(gone, "# repository wasn't found, so its worktrees may be missing.", "# repositories weren't found, so their worktrees may be missing."));
  const shut = count("base clone not allowed");
  if (shut) out.push(many(shut, "Not allowed to read # repository, so its worktrees may be missing.", "Not allowed to read # repositories, so their worktrees may be missing."));
  const broken = count("base clone unreadable");
  if (broken) out.push(many(broken, "# repository couldn't be read, so its worktrees may be missing.", "# repositories couldn't be read, so their worktrees may be missing."));
  if (count("records denied")) out.push("Not allowed to read the worktree records, so sessions and tasks may be missing.");
  if (count("records unreadable", "records damaged")) out.push("The worktree records can't be read in full, so sessions and tasks may be missing.");
  const unknown = scan.rows.filter(prNotKnown).length;
  if (unknown) out.push(many(unknown, "The pull request of # worktree isn't known.", "The pull request of # worktrees isn't known."));
  return out;
}

export function resultOf(scan: ScanFile | null, now = Date.now(), unread: string[] = []): Result {
  const at = scan ? Date.parse(scan.at) : NaN;
  const worktreeFacts = { unread: scan ? [...unread, ...gapsOf(scan), ...(Number.isNaN(at) ? ["The time of the scan can't be read."] : [])] : unread };
  if (!scan) return { rows: [], cached: true, error: NO_SCAN, hint: "The worktree-scan job writes it every 30 minutes; run `dodd wt scan` to write it now.", worktreeFacts };
  const rows = scan.rows.map((r) => ({ key: r.path, type: "worktree", source: SOURCE, srcLabel: "Worktree scan", title: label(r), ...(r.created ? { age_iso: r.created } : {}), worktree: factOf(r) }));
  // A time that can't be read is no proof the scan is fresh.
  const stale = Number.isNaN(at) || now - at > STALE_AFTER_MS;
  return { rows, cached: true, ...(Number.isNaN(at) ? {} : { fetchedAt: scan.at }), stale, ...(scan.error && !scan.rows.length ? { error: scan.error } : {}), table: tableOf(scan, now), worktreeFacts };
}

/** The scan file, and why it (or part of it) could not be read. A scan that is not there yet has no reason. */
export function readScanFile(file: string): { scan: ScanFile | null; unread: string[] } {
  const failed = (reason: string) => ({ scan: null, unread: [reason] });
  let text: string;
  try {
    if (fs.statSync(file).size > MAX_SCAN_BYTES) return failed("The scan file is too large to read.");
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    const denied = "Not allowed to read the scan file.";
    if (code === "ENOENT" || code === "ENOTDIR") {
      const state = pathState(file);
      if (state === "missing") return { scan: null, unread: [] };
      if (state === "blocked") return failed("A file stands where the scan's folder should be.");
      if (state === "denied") return failed(denied);
    }
    return failed(code === "EACCES" || code === "EPERM" ? denied : "The scan file could not be opened.");
  }
  try {
    const scan = JSON.parse(text) as ScanFile;
    if (scan?.version !== 1 || !Array.isArray(scan.rows) || typeof scan.at !== "string") return failed("The scan file is damaged.");
    const rows = scan.rows.filter((r) => r && typeof r === "object" && typeof r.path === "string" && r.path && typeof r.repo === "string"
      && r.cleanup && Array.isArray(r.cleanup.reasons) && r.sessionState && Array.isArray(r.tierReasons));
    const left = scan.rows.length - rows.length;
    return { scan: { ...scan, rows }, unread: left ? [`Damaged rows left out of the scan: ${left}.`] : [] };
  } catch {
    return failed("The scan file is damaged.");
  }
}

/** The scan file, or null. A file over MAX_SCAN_BYTES is not read; rows without a path are left out. */
export const readScan = (file: string): ScanFile | null => readScanFile(file).scan;

export const version = 1;

export function createDashboardProvider(context: { workspace: string; cacheDir: string }) {
  const file = path.join(path.dirname(context.cacheDir), "packs", "worktree-monitoring", "scan.json");
  const result = () => {
    const read = readScanFile(file);
    return resultOf(read.scan, Date.now(), read.unread);
  };
  return {
    readSource: async (_id: string) => result(),
    cachedSource: (_id: string) => result(),
    attention: (_id: string) => attentionOf(readScan(file)),
    taskChips: (tasks: { id: string }[]) => chipsOf(readScan(file), tasks.map((t) => t.id)),
  };
}
