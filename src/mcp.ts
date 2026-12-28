// The pack's MCP tools (dist/mcp.mjs): wt_list, wt_status, wt_attention, wt_create and wt_cleanup, declared by the
// dodd.tool/1 descriptors in tools/. The core's dispatcher (core 0.51) runs this file once per call,
// only while the owner has granted that tool and the pack's task.get grant, and passes a request on
// stdin: { protocol: "dodd.tool-call/1", tool, arguments, grant: { actions, projects } }. The
// arguments are already checked against the descriptor. The reply is one JSON value on stdout.
//
// Scope: the grant's project keys go to scope.ts before anything reads profiles, so git, gh and
// task lookups touch only those projects' repos and tasks. A path, repo or task outside them is
// refused before git runs. `wt land` is never a tool: it stays a CLI step.
//
// Effects: wt_create makes a worktree as `wt create` does and records the task id in the pack's
// worktree record; like the CLI it never writes the task file (the result names the fields for the
// core's task_update). wt_cleanup is a dry run unless confirm is true, and confirm needs the
// confirm_token of a dry run that matches what would be removed now. Its candidates are the granted
// repos' worktrees under the wt root (there is no `all`), and min_age_days can only raise the profile's
// age floor. A worktree that Git has locked, or that `wt create` has no record of, is never one. The engine writes each undo line to the ledger before it removes anything, removes every
// link in the worktree (node_modules or any other) as a link without following it, and never forces a
// removal.

import { createHash } from "node:crypto";
import path from "node:path";
import { readTasks, scanRows, type WtRow } from "./contract.ts";
import { findRepo, loadProfiles, ownerRepo, ProfileError, samePath, withoutLinks } from "./profiles.ts";
import { needsOf } from "./provider.ts";
import { scopeProfiles, setProjectScope } from "./scope.ts";
import { taskIdOf } from "./tasks.ts";
import { cleanup, create, isUnder, resolveHome, status, WtError } from "./wt.ts";

export const TOOL_CALL_PROTOCOL = "dodd.tool-call/1";
const OUT_OF_SCOPE = "out-of-scope: that path is not a worktree of a project this pack is granted";
// Fingerprints hash files; keep a call well inside the descriptor's timeout.
const FINGERPRINT_BUDGET_MS = 20_000;

type Args = Record<string, unknown>;

function prOf(r: Pick<WtRow, "pr">) {
  return r.pr === undefined ? "unknown" : r.pr ? { number: r.pr.number, state: r.pr.state.toLowerCase(), url: r.pr.url } : null;
}

function rowOf(r: WtRow) {
  return {
    path: r.path, repo: r.repo, project: r.project, kind: r.kind, branch: r.branch,
    managed: r.managed, missing: r.missing, dirty: r.dirty, unpushed: r.unpushed, upstream: r.upstream,
    merged: r.mergedIntoBase, pr: prOf(r), task: r.linkedTask, task_key: r.linkedTaskKey ?? null,
    session: r.session, session_state: r.sessionState.word, session_seen: r.sessionState.at,
    verify: r.verify, proof_stale: r.proofStale, cleanup: r.cleanup, tier: r.tier, age_days: r.ageDays,
  };
}

/** What makes a worktree need someone: the reasons in the dashboard's brief plus the worktree's own loose ends. */
export function reasonsOf(r: WtRow): string[] {
  const out = needsOf(r).map((a) => a.title.slice(a.title.indexOf(": ") + 2));
  if (r.dirty) out.push(`uncommitted ${r.dirty}`);
  if (r.unpushed) out.push(`unpushed ${r.unpushed}`);
  if (r.kind === "wt" && !r.missing && r.upstream && r.mergedIntoBase === false && r.pr === null) out.push("pushed, no PR");
  if (r.managed && r.cleanup.eligible) out.push("merged: ready for cleanup");
  return out;
}

function rows(home: string, noPr: boolean): WtRow[] {
  return scanRows({ home, noPr, fingerprintBudgetMs: FINGERPRINT_BUDGET_MS }).rows;
}

function wtList(home: string, a: Args) {
  const repo = typeof a.repo === "string" ? a.repo.toLowerCase() : null;
  const r = rows(home, a.no_pr === true)
    .filter((x) => (a.all === true || x.kind === "wt") && (!repo || x.repo.toLowerCase() === repo));
  return { total: r.length, worktrees: r.map(rowOf) };
}

function wtStatus(home: string, a: Args) {
  const target = withoutLinks(String(a.path));
  // Refuse before any git call: the path must be a scoped repo's base or lie under its worktree folder.
  const profiles = scopeProfiles(loadProfiles(home));
  const ok = profiles.repos.some((r) => samePath(target, r.base) || isUnder(target, path.join(profiles.defaults.wtRoot, r.name)));
  if (!ok) throw new WtError(OUT_OF_SCOPE);
  let s: ReturnType<typeof status>;
  try {
    s = status(target, { home });
  } catch (e) {
    // A folder under a granted repo's worktree folder can really be another repo's worktree (misplaced,
    // or a link): status then names that repo's base path. That path is never shown to a scoped caller.
    if (e instanceof WtError && /no profile lists as a base/.test(e.message)) throw new WtError(OUT_OF_SCOPE);
    throw e;
  }
  const task = readTasks(home).find((t) => t.id === s.task);
  return { ...s, task: task?.id ?? null, task_key: task?.key ?? null, pr: prOf(s) };
}

function wtAttention(home: string, a: Args) {
  const all = rows(home, a.no_pr === true).map((r) => ({ ...rowOf(r), reasons: reasonsOf(r) }));
  all.sort((x, y) => Number(y.reasons.length > 0) - Number(x.reasons.length > 0));
  const needing = all.filter((x) => x.reasons.length);
  return { total: all.length, needing_attention: needing.length, worktrees: a.only_needing === true ? needing : all };
}

const SESSION_ENV = { claude: "CLAUDE_CODE_SESSION_ID", codex: "CODEX_THREAD_ID", antigravity: "AGY_SESSION_ID" } as const;

function wtCreate(home: string, a: Args) {
  const named = typeof a.task === "string" && a.task ? a.task : undefined;
  // Scope before git: the repo must be a granted project's, the task one of its readable tasks.
  const repo = findRepo(scopeProfiles(loadProfiles(home)), String(a.repo));
  const task = named ? taskIdOf(home, named) : undefined;
  const linked = task ? readTasks(home).find((t) => t.id === task) : undefined;
  if (named && !linked) throw new WtError(`out-of-scope: task ${named} is not in a project this pack is granted`);
  const sid = typeof a.session_id === "string" ? a.session_id.trim() : "";
  if (sid) {
    for (const k of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "AGY_SESSION_ID", "ANTIGRAVITY_SESSION_ID"]) delete process.env[k];
    process.env[SESSION_ENV[(a.harness as keyof typeof SESSION_ENV) ?? "claude"] ?? SESSION_ENV.claude] = sid;
  }
  const r = create({ repo: repo.name, slug: String(a.slug), task: linked?.id, fix: a.fix === true, from: typeof a.from === "string" ? a.from : undefined }, { home });
  return {
    repo: r.repo, path: r.path, branch: r.branch, from: r.from, git: `git -C ${r.path} <command>`,
    copied: r.copied, setup: r.setup, warnings: r.warnings, session: r.record.session, task: r.record.task, task_key: linked?.key ?? null,
    ...(linked ? { task_fields: { id: linked.id, branch: r.branch, worktree: r.path, repo: ownerRepo(repo.remote) ?? repo.name } } : {}),
    addFolder: r.addFolder,
    next: `Add path to this session (addFolder), then read its CLAUDE.md/AGENTS.md. Work with git -C. ${linked ? "Set the task fields with task_update (if_updated from task_get). " : ""}Land with: dodd wt land <path> (a CLI step, not an MCP tool).`,
  };
}

/** A fingerprint of what a cleanup would remove now: the paths, branches and heads, and the age floor. */
function cleanupToken(r: ReturnType<typeof cleanup>): string {
  const items = r.removable.map((x) => [path.resolve(x.entry.path), x.entry.branch, x.entry.head]).sort((p, q) => String(p[0]).localeCompare(String(q[0])));
  return createHash("sha256").update(JSON.stringify([r.minAgeDays, items])).digest("hex");
}

function wtCleanup(home: string, a: Args) {
  // The profile's age floor can be raised through the tool, never lowered. `all` is not offered: only
  // worktrees under the wt root of a granted repo are ever candidates.
  const floor = scopeProfiles(loadProfiles(home)).defaults.cleanupMinAgeDays;
  const minAgeDays = Math.max(floor, typeof a.min_age_days === "number" ? a.min_age_days : floor);
  const preview = cleanup({ minAgeDays }, { home });
  const token = cleanupToken(preview);
  const confirmed = a.confirm === true;
  if (confirmed && a.confirm_token !== token) {
    throw new WtError("confirmation-mismatch: confirm needs the confirm_token of a dry run that showed exactly what would be removed now. Call wt_cleanup without confirm, show the user the result, then repeat with confirm: true and that confirm_token.");
  }
  const r = confirmed ? cleanup({ yes: true, minAgeDays }, { home }) : preview;
  return {
    dry_run: r.dryRun,
    min_age_days: r.minAgeDays,
    removable: r.removable.map((x) => ({ path: x.entry.path, branch: x.entry.branch, reason: x.ledger.reason, undo: x.ledger.undo, removed: x.removed, notes: x.notes })),
    kept: r.attention.map((x) => ({ path: x.entry.path, branch: x.entry.branch, reasons: x.reasons })),
    ...(r.skipped.length ? { skipped: r.skipped } : {}),
    ...(r.dryRun ? { confirm_token: token } : {}),
    ...(r.dryRun && r.removable.length ? { next: "Show this to the user. Call again with confirm: true and this confirm_token only after they agree." } : {}),
  };
}

const TOOLS: Record<string, (home: string, a: Args) => unknown> = {
  wt_list: wtList, wt_status: wtStatus, wt_attention: wtAttention, wt_create: wtCreate, wt_cleanup: wtCleanup,
};

/** Answer one request. A caller-fixable problem is a tool error (isError); anything else throws. */
export function handle(request: unknown): unknown {
  const req = request as { protocol?: unknown; tool?: unknown; arguments?: unknown; grant?: { projects?: unknown } };
  const projects = Array.isArray(req?.grant?.projects) ? req.grant.projects.filter((p): p is string => typeof p === "string") : [];
  // Fail closed: no granted project means nothing is in scope.
  setProjectScope(projects);
  const run = typeof req?.tool === "string" ? TOOLS[req.tool] : undefined;
  if (req?.protocol !== TOOL_CALL_PROTOCOL || !run) throw new Error("unsupported tool request");
  try {
    return run(resolveHome(), (req.arguments ?? {}) as Args);
  } catch (e) {
    if (e instanceof WtError || e instanceof ProfileError) {
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: e.message }) }] };
    }
    throw e;
  }
}

async function main(): Promise<number> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
  try {
    process.stdout.write(JSON.stringify(handle(JSON.parse(Buffer.concat(chunks).toString("utf8")))));
    return 0;
  } catch (e) {
    process.stderr.write(`wt mcp: ${(e as Error).message}\n`);
    return 1;
  }
}

if (process.env.DODD_WT_MCP_NO_MAIN !== "1") process.exitCode = await main();
