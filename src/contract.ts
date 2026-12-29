// The Worktrees contract fields (contract-worktrees.md; 4.2 inventory G2–G9,
// G15) on top of the engine's `wt list` entries. The engine files stay as
// copied from the core; this layer reads what they record:
//
//   managed       made by `wt create` (a creation record for this repo and path) under the worktree root
//   missing       registered, but the folder is gone (or git calls it prunable)
//   verify        the latest verify evidence for the branch: level, time, pass
//   proofStale    the worktree changed since that evidence (fingerprint differs)
//   cleanup       the cleanup policy's answer and its reasons (never "safe")
//   tier          the review tier of an open PR's change, and its reasons
//   reviewDecision gh's review decision for an open PR (undefined: unknown)
//   reviewAsked   an open Needs-you question `wt land` raised for this PR
//   session       the linked session's recorded state: stopped, last seen, unknown
//   linkedTask    the create record's task, else a task naming this worktree
//
// Nothing here guesses a live session: presence has a heartbeat only while a
// session runs hooks, so the words follow its presence state (presence_list):
// gone (no sign for over 24 hours) is "stopped"; working, idle and stale are
// "last seen <time>"; no presence record is "unknown". Never "running".

import path from "node:path";
import { listDecisions, openTaskStore, presenceState, readPresence, stateDirOf } from "./core.ts";
import { gh } from "./exec.ts";
import { loadProfiles, ownerRepo, placeOf, samePath } from "./profiles.ts";
import { inUseReason } from "./residual.ts";
import { reviewTier, type Tier } from "./review.ts";
import { evidencePaths, fingerprint, readSidecar, type VerifyMode } from "./verify.ts";
import { inProjectScope, projectScope } from "./scope.ts";
import { cleanupReasons, insideReason, list, repoGhEnv, type WtEntry, type WtOptions } from "./wt.ts";

export type SessionWord = "stopped" | "last seen" | "unknown";

export interface WtRow extends WtEntry {
  managed: boolean;
  missing: boolean;
  verify: { level: VerifyMode; at: string; ok: boolean } | null;
  /** null: no evidence to compare, or the worktree was not fingerprinted (missing, or the time budget ran out). */
  proofStale: boolean | null;
  cleanup: { eligible: boolean; reasons: string[] };
  tier: Tier | null;
  tierReasons: string[];
  /** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED or "" (none); undefined when unknown (gh off, failed, or the wrong account). */
  reviewDecision: string | undefined;
  reviewAsked: boolean;
  session: string | null;
  sessionState: { word: SessionWord; at: string | null };
  linkedTask: string | null;
  /** The key of that task (ATLAS-12), which people know it by; null when it has none. Missing in scans made before this field. */
  linkedTaskKey?: string | null;
  /** Only on a row that the page makes of the creation record alone, before a scan has listed it (provider.ts): when that was written. */
  recordedAt?: string;
}

export interface EnrichOptions extends WtOptions {
  /** Skip gh (PR state, review decision). */
  noPr?: boolean;
  /** Stop fingerprinting after this many milliseconds; later rows get proofStale null. */
  fingerprintBudgetMs?: number;
}

interface TaskRef { id: string; key?: string; worktree?: string; branch?: string; repo?: string; project?: string }

/** The tasks a row can link to: all of them, or only the scoped projects' (scope.ts). */
export function readTasks(home: string): TaskRef[] {
  try {
    const store = openTaskStore({ contentDir: path.join(home, "content"), stateDir: stateDirOf(home) });
    // A scoped MCP call (scope.ts) reads only the granted projects' tasks.
    return store.list().filter((t: TaskRef) => inProjectScope(t.project)).map((t: TaskRef) => ({ id: t.id, key: t.key, worktree: t.worktree, branch: t.branch, repo: t.repo }));
  } catch {
    return [];
  }
}

/** contract-worktrees.md rule 2, mapped from presence (the states presence_list shows). */
export function sessionWord(state: string | null | undefined): SessionWord {
  if (state === "gone") return "stopped";
  if (state === "working" || state === "idle" || state === "stale") return "last seen";
  return "unknown";
}

function sessionState(stateDir: string, session: string | null, now: Date): WtRow["sessionState"] {
  if (!session) return { word: "unknown", at: null };
  let rec: ReturnType<typeof readPresence> = null;
  try {
    rec = readPresence(stateDir, session);
  } catch {
    rec = null;
  }
  if (!rec?.lastSeen) return { word: "unknown", at: null };
  return { word: sessionWord(presenceState(rec, now.getTime())), at: rec.lastSeen };
}

/** The PR's review decision, as the repo's own gh account (repoGhEnv); undefined when it cannot be read. */
function prReviewDecision(repo: { name: string; remote: string; ghUser?: string }, pr: number, env: NodeJS.ProcessEnv): string | undefined {
  const slug = ownerRepo(repo.remote);
  if (!slug) return undefined;
  try {
    const r = gh(["pr", "view", String(pr), "--repo", slug, "--json", "reviewDecision", "--jq", ".reviewDecision"], repoGhEnv(repo, env));
    return r && r.code === 0 ? r.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Whether an open `wt land` question names this PR: its marker line, matched whole (PR 1 is not PR 12). */
export function landQuestionOpen(contexts: string[], url: string): boolean {
  const marker = `wt-land-review: ${url}`;
  return contexts.some((c) => c.split("\n").some((line) => line.trim() === marker));
}

/** `wt list --all` (without base clones) with the contract fields. */
export function listRows(opts: EnrichOptions = {}): WtRow[] {
  return scanRows(opts).rows;
}

/** listRows, plus why PR state could not be read when gh failed (the rows are then listed without gh). */
export function scanRows(opts: EnrichOptions = {}): { rows: WtRow[]; prError?: string; skipped: { name: string; reason: string }[] } {
  const env = opts.env ?? process.env;
  const home = path.resolve((opts.home ?? env.DODD_HOME ?? "").trim());
  const now = opts.now?.() ?? new Date();
  const profiles = loadProfiles(home);
  const stateDir = stateDirOf(home);
  // The scan only reads: no git index refresh (GIT_OPTIONAL_LOCKS=0), so it never takes a lock a session needs.
  const env2: NodeJS.ProcessEnv = { ...env, GIT_OPTIONAL_LOCKS: "0" };
  const o: EnrichOptions = { ...opts, env: env2 };
  // A gh failure (a repo's account missing, gh not installed) must not empty the scan: list again without
  // gh, so every row stays and its PR state reads "unknown".
  let entries: WtEntry[];
  let prError: string | undefined;
  const skipped: { name: string; reason: string }[] = [];
  const onSkip = (name: string, reason: string) => skipped.push({ name, reason });
  try {
    entries = list({ all: true, noPr: opts.noPr, onSkip }, o);
  } catch (e) {
    if (opts.noPr || (e as NodeJS.ErrnoException)?.code) throw e;
    prError = (e as Error).message;
    skipped.length = 0;
    entries = list({ all: true, noPr: true, onSkip }, o);
  }
  entries = entries.filter((e) => e.kind !== "base");
  const tasks = readTasks(home).map((t) => (t.worktree ? { ...t, worktree: placeOf(t.worktree) } : t));
  const questions = (() => {
    try {
      return listDecisions(stateDir, { open: true }).map((d) => d.context ?? "");
    } catch {
      return [] as string[];
    }
  })();
  const started = Date.now();
  const budget = opts.fingerprintBudgetMs ?? 60_000;
  const others = entries.filter((e) => e.kind !== "unknown").map((e) => e.path);
  const rows = entries.map((e): WtRow => {
    const missing = !e.exists || e.prunable;
    const repo = profiles.repos.find((r) => r.name === e.repo);
    const sidecar = e.branch || e.head ? readSidecar(evidencePaths(home, e.repo, e.branch, e.head).json) : null;
    let proofStale: boolean | null = null;
    if (sidecar && !missing && Date.now() - started < budget) {
      try {
        proofStale = sidecar.fingerprint !== fingerprint(e.path, env2);
      } catch {
        proofStale = null;
      }
    }
    const reasons = cleanupReasons(e, profiles.defaults.cleanupMinAgeDays, now);
    // The same look into the folder as `wt cleanup` takes, so that nothing is called removable that it would keep.
    const inside = e.kind === "wt" && !reasons.length && repo ? insideReason(e, repo, env2, others).reason ?? inUseReason({ home, now: () => now, env: env2 }, e.path) : null;
    if (inside) reasons.push(inside);
    const open = e.pr?.state === "OPEN";
    let tier: Tier | null = null;
    let tierReasons: string[] = [];
    if (open && !missing && repo) {
      try {
        const t = reviewTier({ path: e.path }, o);
        tier = t.tier;
        tierReasons = t.reasons;
      } catch {
        tier = null;
      }
    }
    // Under a scope, a create record's task counts only when it is one of the readable tasks.
    const recorded = e.task && (!projectScope() || tasks.some((t) => t.id === e.task)) ? e.task : null;
    const linkedTask = recorded
      ?? tasks.find((t) => (t.worktree && samePath(t.worktree, e.path)) || (e.branch && t.branch === e.branch && (!t.repo || t.repo.toLowerCase().includes(e.repo.toLowerCase()))))?.id
      ?? null;
    return {
      ...e,
      task: recorded,
      managed: e.kind === "wt" && e.notMadeHere === null,
      missing,
      verify: sidecar ? { level: sidecar.level, at: sidecar.at, ok: sidecar.ok } : null,
      proofStale,
      // `wt cleanup` acts on worktrees under the root; one outside it is never offered for removal here.
      cleanup: { eligible: e.kind === "wt" && !reasons.length, reasons: e.kind === "wt" || reasons.length ? reasons : ["outside the worktree root: only cleanup --all removes it"] },
      tier,
      tierReasons,
      reviewDecision: open && repo && !opts.noPr && !prError && e.pr ? prReviewDecision(repo, e.pr.number, env2) : undefined,
      reviewAsked: !!(open && e.pr && landQuestionOpen(questions, e.pr.url)),
      sessionState: sessionState(stateDir, e.session, now),
      linkedTask,
      linkedTaskKey: tasks.find((t) => t.id === linkedTask)?.key ?? null,
    };
  });
  return { rows, skipped, ...(prError ? { prError } : {}) };
}
