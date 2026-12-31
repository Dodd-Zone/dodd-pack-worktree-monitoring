// dodd wt: one worktree tool for every harness (docs/worktrees.md).
//
// Every function takes the workspace (`home`) and the environment explicitly,
// so self-tests and later MCP tools never touch the real workspace by accident.

import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./core.ts";
import { stateDirOf } from "./core.ts";
import { activeHold } from "./core.ts";
import { listPresence } from "./core.ts";
import { findLinks, holdsRepos, isLinkedFolder, removeLinks } from "./links.ts";
import { redactLocal } from "./core.ts";
import { parseGhAccounts } from "./core.ts";
import { readMachineRegistry } from "./core.ts";
import { gh, ghDisabled, ghTokenFor, git, gitOut, gitStatus, runShell, tail } from "./exec.ts";
import { maskText, safeRemote } from "./mask.ts";
import { findRepo, loadProfiles, mayHold, maySame, normPath, ownerRepo, placeOf, ProfileError, samePath, withoutLinks, type Profiles, type RepoProfile } from "./profiles.ts";
import { projectScope, scopeProfiles } from "./scope.ts";
import { pathState } from "./fsstate.ts";
import { filesInTheWay, isSharedBranch, mergesWithChanges, rebaseLeft, remoteBranch } from "./land-checks.ts";
import { quotePath } from "./provider.ts";
import { appendLedger, appendRecord, callerSession, CANT_TELL, loadRecords, notMadeHere, readRecords, writeMarker, type LedgerLine, type WorktreeRecord } from "./records.ts";
import { askDecision, listDecisions } from "./core.ts";
import { findProject, loadTaskSettings, openTaskStore } from "./core.ts";
import { reviewMarkdown, reviewTier, type ReviewTierResult, type Tier } from "./review.ts";
import { approvedList, checksOf } from "./pin.ts";
import { deepRan, freshEvidence, refusedLines, verify as verifyLevel, type VerifyMode } from "./verify.ts";
import { addFolderHint, type AddFolderHint } from "./add-folder.ts";
import { taskIdOf, taskKeys } from "./tasks.ts";
import { notePresence } from "./presence.ts";
import { anotherRun, clearResidualEvidence, cutOffReason, inUseReason, leftoverNote, markRemoving, prepareResidual, recordRemovalOutcome, recoverResidual, someGone, type RecoveryResult } from "./residual.ts";
import { folderNote, ignoredFiles, takenOffReason, unsavedReason } from "./unsaved.ts";

export class WtError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WtError";
  }
}

export interface WtOptions {
  /** The workspace; default DODD_HOME. */
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Progress lines (the CLI prints them). */
  log?: (line: string) => void;
  now?: () => Date;
}

export interface Ctx {
  home: string;
  env: NodeJS.ProcessEnv;
  profiles: Profiles;
  log: (line: string) => void;
  now: () => Date;
}

export function resolveHome(opts: WtOptions = {}): string {
  const env = opts.env ?? process.env;
  const home = (opts.home ?? env.DODD_HOME ?? env.JARVIS_HOME)?.trim();
  if (!home) throw new WtError("DODD_HOME is not set: wt needs the workspace (where profiles/ and .dodd/ live). Set DODD_HOME or pass --home.");
  const abs = path.resolve(home);
  if (!fs.existsSync(abs)) throw new WtError(`Workspace not found: ${abs}`);
  return abs;
}

/** Set in a Git hook, for one: they would send every Git call here to that repository, whatever folder it names. */
const GIT_PLACE = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"];

export function context(opts: WtOptions): Ctx {
  const home = resolveHome(opts);
  const env = { ...(opts.env ?? process.env) };
  for (const name of GIT_PLACE) delete env[name];
  return {
    home,
    env,
    profiles: scopeProfiles(loadProfiles(home)),
    log: opts.log ?? (() => {}),
    now: opts.now ?? (() => new Date()),
  };
}

/**
 * Git for Windows stops at 260 characters unless this is set: `status` then leaves out untracked files
 * with a longer path, and `worktree remove` stops halfway, after it took the worktree off its list.
 */
export const LONG_NAMES = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];

const SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/i;

function isGitRepo(dir: string, env: NodeJS.ProcessEnv): boolean {
  return fs.existsSync(dir) && gitOut(dir, ["rev-parse", "--git-dir"], env) !== null;
}

function checkCanonicalRemote(repo: RepoProfile, dir: string, env: NodeJS.ProcessEnv, pushing = false): void {
  if (!repo.canonical) return;
  const remote = gitOut(dir, ["remote", "get-url", ...(pushing ? ["--push", "--all"] : []), repo.remoteName], env);
  const matches = (url: string) => {
    const slug = /^(?:https:\/\/github\.com\/|ssh:\/\/git@(?:github\.com|ssh\.github\.com)(?::443)?\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)\/?$/i.exec(url)?.[1];
    return slug?.replace(/\.git$/i, "").toLowerCase() === repo.remote.toLowerCase();
  };
  if (!remote || remote.split(/\r?\n/).some((url) => !matches(url))) {
    throw new WtError(`The bound clone's ${repo.remoteName} does not match repository ${repo.remote}.`);
  }
}

function checkCanonicalBase(repo: RepoProfile, env: NodeJS.ProcessEnv): void {
  if (!repo.canonical) return;
  const top = gitOut(repo.base, ["rev-parse", "--show-toplevel"], env);
  if (!top || !samePath(fs.realpathSync(top), fs.realpathSync(repo.base))) {
    throw new WtError(`The clone binding for ${repo.project}/${repo.name} must be the checkout root.`);
  }
  checkCanonicalRemote(repo, repo.base, env);
}

/**
 * A canonical repository may be worked on only when every binding agrees on one
 * project: the linked task (by key, name or alias), the machine registry (no other
 * project's directories or clones overlap this clone) and the profile itself.
 */
function checkCanonicalBindings(repo: RepoProfile, home: string, taskId: string | undefined): void {
  if (!repo.canonical) return;
  const content = path.join(home, "content");
  const settings = loadTaskSettings(content);
  if (settings.error) throw new WtError("Task project settings are invalid; fix them before creating a worktree.");
  if (taskId) {
    const store = openTaskStore({ contentDir: content, stateDir: stateDirOf(home) });
    const task = store.get(taskId);
    if (!task) throw new WtError(`Task ${taskId} does not identify a compatible work record for repository ${repo.project}/${repo.name}.`);
    if (task.project) {
      const linked = findProject(settings, task.project);
      if (!linked || linked.key !== repo.project) {
        throw new WtError(`Task ${taskId} does not identify a compatible work record for repository ${repo.project}/${repo.name}: it belongs to a different project.`);
      }
    }
  }
  const physical = (dir: string) => { try { return normPath(fs.realpathSync(dir)); } catch { return normPath(dir); } };
  const inside = (outer: string, inner: string) => inner === outer || inner.startsWith(`${outer}/`);
  const base = physical(repo.base);
  let machine: ReturnType<typeof readMachineRegistry>;
  try { machine = readMachineRegistry(home); } catch { throw new WtError("The private machine registry is invalid."); }
  for (const [key, binding] of Object.entries(machine.registry.projects ?? {})) {
    if (key === repo.project) continue;
    const others = [...(binding.dirs ?? []), ...Object.values(binding.repos ?? {}).map((r) => r.base)].filter((d): d is string => !!d);
    if (others.some((dir) => { const other = physical(dir); return inside(other, base) || inside(base, other); })) {
      throw new WtError(`The clone for ${repo.project}/${repo.name} overlaps a directory bound to project ${key}.`);
    }
  }
}

/**
 * What the push itself will authenticate as, which is not the GitHub CLI account.
 * Only verifiable for HTTPS remotes whose credential helper is the GitHub CLI's:
 * then it is that CLI's active account. Otherwise it says so and verifies nothing.
 */
export function transportIdentity(dir: string, repo: RepoProfile, env: NodeJS.ProcessEnv): { transport: "https" | "ssh" | "unknown"; verified: string | null; text: string } {
  const url = gitOut(dir, ["remote", "get-url", "--push", repo.remoteName], env) ?? "";
  const transport: "https" | "ssh" | "unknown" = /^https:\/\//i.test(url) ? "https" : /^(?:ssh:\/\/|git@)/i.test(url) ? "ssh" : "unknown";
  if (transport === "https") {
    const helper = gitOut(dir, ["config", "--get-urlmatch", "credential.helper", url], env) ?? "";
    if (/gh(?:\.exe)?"?\s+auth\s+git-credential/.test(helper)) {
      const user = gh(["api", "user", "--hostname", "github.com", "--jq", ".login"], { ...env, GH_HOST: "github.com" }, dir);
      const login = user?.code === 0 ? user.stdout.trim() : "";
      if (/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(login)) return { transport, verified: login, text: `Git push over HTTPS uses the GitHub CLI credential helper as @${login}` };
    }
    return { transport, verified: null, text: "Git push over HTTPS; the account comes from the credential helper and is not verified" };
  }
  if (transport === "ssh") return { transport, verified: null, text: "Git push over SSH; the account comes from the SSH key and is not verified" };
  return { transport, verified: null, text: "Git push identity is not verified" };
}

function isIgnored(worktree: string, rel: string, env: NodeJS.ProcessEnv): boolean {
  return git(worktree, ["check-ignore", "-q", "--no-index", rel.replace(/\\/g, "/")], env).code === 0;
}

export function wtPathFor(profiles: Profiles, repo: RepoProfile, slug: string): string {
  return path.join(profiles.defaults.wtRoot, repo.name, slug);
}

// ---------------------------------------------------------------- validate

export interface RepoCheck {
  repo: string;
  project: string;
  base: string;
  ok: boolean;
  problems: string[];
  notes: string[];
}

/** Read-only: schema (by loading), base exists and is a repo, baseRef resolves locally. No fetch. */
export function validateProfiles(opts: WtOptions = {}): { home: string; wtRoot: string; repos: RepoCheck[]; warnings: string[] } {
  const c = context(opts);
  const repos = c.profiles.repos.map((r): RepoCheck => {
    const problems: string[] = [];
    const notes: string[] = [];
    if (!fs.existsSync(r.base)) problems.push(`base not found: ${r.base}`);
    else if (!isGitRepo(r.base, c.env)) problems.push(`base is not a git repository: ${r.base}`);
    else {
      if (r.worktrees && gitOut(r.base, ["rev-parse", "--verify", "--quiet", `${r.baseRef}^{commit}`], c.env) === null)
        problems.push(`baseRef ${r.baseRef} does not resolve in the base (fetch it, or fix baseRef)`);
      const url = gitOut(r.base, ["remote", "get-url", r.remoteName], c.env);
      const want = ownerRepo(r.remote);
      const have = url ? ownerRepo(url) : null;
      if (r.canonical) {
        try { checkCanonicalBase(r, c.env); } catch (error) { problems.push((error as Error).message); }
      } else if (!url) problems.push(`the base has no remote "${r.remoteName}"`);
      else if (want && have && want.toLowerCase() !== have.toLowerCase()) problems.push(`remote ${safeRemote(r.remote)} does not match the base's ${r.remoteName} (${have})`);
      for (const cp of r.copy) {
        const src = path.isAbsolute(cp.from) ? cp.from : path.join(r.base, cp.from);
        notes.push(`copy ${cp.from} -> ${cp.to}: ${fs.existsSync(src) ? "present" : "missing (will be skipped)"}`);
      }
      if (r.setup === "link-node-modules") notes.push(`node_modules in base: ${fs.existsSync(path.join(r.base, "node_modules")) ? "present" : "missing"}`);
    }
    for (const p of r.protected) if (!fs.existsSync(p)) notes.push(`protected path not found: ${p}`);
    if (!ownerRepo(r.remote)) notes.push(`remote "${safeRemote(r.remote)}" is not owner/name or a GitHub URL: gh calls will be skipped`);
    return { repo: r.name, project: r.project, base: r.base, ok: problems.length === 0, problems, notes };
  });
  return { home: c.home, wtRoot: c.profiles.defaults.wtRoot, repos, warnings: c.profiles.warnings };
}

// ---------------------------------------------------------------- create

export interface CreateArgs {
  repo: string;
  slug: string;
  task?: string;
  fix?: boolean;
  from?: string;
  noFetch?: boolean;
}

export interface CreateResult {
  repo: string;
  path: string;
  branch: string;
  from: string;
  copied: Array<{ from: string; to: string; status: "copied" | "missing" | "not-a-file" | "not-ignored" | "exists" }>;
  setup: { kind: string; status: "ok" | "skipped" | "failed"; detail?: string };
  warnings: string[];
  record: WorktreeRecord;
  /** How to add the worktree folder to the session working on it (docs/worktrees.md). */
  addFolder: AddFolderHint;
}

export function create(args: CreateArgs, opts: WtOptions = {}): CreateResult {
  const c = context(opts);
  const repo = findRepo(c.profiles, args.repo);
  if (!repo.worktrees) throw new WtError(`${repo.name} is worked on in place (worktrees: false in ${repo.file}); wt does not make worktrees of it.`);
  if (!SLUG_RE.test(args.slug)) throw new WtError(`Bad slug "${args.slug}": letters, digits, '.', '_' and '-' only, no slashes.`);
  const task = args.task ? taskIdOf(c.home, args.task) : null;
  if (args.task && !task) throw new WtError(`No task "${args.task}" here: give its key, like ATLAS-12, or its id, T-NNNN.`);
  if (!isGitRepo(repo.base, c.env)) throw new WtError(`Base clone not found or not a git repo: ${repo.base}`);
  checkCanonicalBase(repo, c.env);
  checkCanonicalBindings(repo, c.home, args.task);

  const warnings: string[] = [];
  const wtPath = wtPathFor(c.profiles, repo, args.slug);
  const branch = (args.fix ? repo.branchPrefix.fix : repo.branchPrefix.feature) + args.slug;
  if (fs.existsSync(wtPath)) throw new WtError(`Already exists: ${wtPath}`);
  if (gitOut(repo.base, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], c.env) !== null)
    throw new WtError(`Branch ${branch} already exists in ${repo.base}; pick another slug or use the existing branch.`);

  if (!args.noFetch) {
    c.log(`fetch ${repo.remoteName} in ${repo.base}`);
    const f = git(repo.base, ["fetch", repo.remoteName, "--prune"], c.env);
    if (f.code !== 0) warnings.push(`git fetch ${repo.remoteName} failed; using the last fetched ${repo.baseRef} (${tail(f.stderr, 2)})`);
  }
  const from = args.from ?? repo.baseRef;
  if (gitOut(repo.base, ["rev-parse", "--verify", "--quiet", `${from}^{commit}`], c.env) === null)
    throw new WtError(`${from} does not resolve in ${repo.base}.`);

  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  c.log(`git -C ${repo.base} worktree add --no-track -b ${branch} ${wtPath} ${from}`);
  const add = git(repo.base, ["worktree", "add", "--no-track", "-b", branch, wtPath, from], c.env);
  if (add.code !== 0) throw new WtError(`git worktree add failed:\n${tail(add.stderr || add.stdout, 10)}`);

  // What proves later that this worktree is the recorded one, and not one made by hand at the same path.
  let marker: string | undefined;
  try {
    marker = writeMarker(wtPath);
  } catch (error) {
    warnings.push(`could not mark the worktree as made by dodd wt (${(error as Error).message}); cleanup may keep it`);
  }
  // A file list that a cut-off cleanup saved for an earlier worktree here says nothing about this one.
  try {
    clearResidualEvidence(c, wtPath);
  } catch (error) {
    warnings.push(`could not delete what an earlier cleanup saved for this path: ${(error as Error).message}`);
  }

  // Recorded before the copies and the setup command: cleanup removes only recorded worktrees, so one
  // whose setup is interrupted must not end up without a record.
  const who = callerSession(c.env);
  const at = c.now().toISOString();
  const record: WorktreeRecord = {
    event: "create",
    at,
    repo: repo.name,
    path: wtPath,
    branch,
    task,
    taskKey: taskKeys(c.home, [task]).get(task ?? ""),
    session: who.session,
    harness: who.harness,
    created: at,
    ...(marker ? { marker } : {}),
  };
  appendRecord(c.home, record);

  // Copy listed files. Never print contents; refuse a target git would track.
  const copied: CreateResult["copied"] = [];
  for (const cp of repo.copy) {
    const src = path.isAbsolute(cp.from) ? cp.from : path.join(repo.base, cp.from);
    const dst = path.join(wtPath, cp.to);
    if (!fs.existsSync(src)) {
      copied.push({ from: cp.from, to: cp.to, status: "missing" });
      warnings.push(`copy skipped: ${cp.from} not found`);
      continue;
    }
    if (!fs.statSync(src).isFile()) {
      copied.push({ from: cp.from, to: cp.to, status: "not-a-file" });
      warnings.push(`copy skipped: ${cp.from} is a folder; list the files in it one by one`);
      continue;
    }
    if (fs.existsSync(dst)) {
      copied.push({ from: cp.from, to: cp.to, status: "exists" });
      warnings.push(`copy skipped: ${cp.to} already exists in the worktree (tracked file?)`);
      continue;
    }
    if (!isIgnored(wtPath, cp.to, c.env)) {
      copied.push({ from: cp.from, to: cp.to, status: "not-ignored" });
      warnings.push(`copy refused: ${cp.to} is not gitignored in ${repo.name}, so it could be committed`);
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    copied.push({ from: cp.from, to: cp.to, status: "copied" });
  }

  // Setup step.
  let setup: CreateResult["setup"] = { kind: repo.setup, status: "skipped" };
  if (repo.setup === "link-node-modules") {
    const target = path.join(repo.base, "node_modules");
    const link = path.join(wtPath, "node_modules");
    if (!fs.existsSync(target)) {
      setup = { kind: repo.setup, status: "skipped", detail: `no node_modules in ${repo.base}` };
      warnings.push(`setup skipped: no node_modules in the base; install there first`);
    } else if (!isIgnored(wtPath, "node_modules/", c.env)) {
      // (trailing slash: the path does not exist yet, so git must be told it is a folder)
      setup = { kind: repo.setup, status: "skipped", detail: "node_modules is not gitignored" };
      warnings.push("setup skipped: node_modules is not gitignored in this repo");
    } else {
      // A junction on Windows (no admin rights needed); a directory symlink elsewhere.
      fs.symlinkSync(target, link, "junction");
      setup = { kind: repo.setup, status: "ok", detail: `junction ${link} -> ${target}` };
      // A folder-only pattern ("node_modules/") matches a Windows junction but not
      // a symlink, which git sees as a file: the link would show as untracked and
      // could be committed. Exclude it in the repo's info/exclude (local, never
      // committed, matches both forms) so the worktree stays clean.
      const shown = gitOut(wtPath, ["status", "--porcelain", "--", "node_modules"], c.env);
      if (shown) {
        const exclude = gitOut(wtPath, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], c.env);
        if (exclude) {
          fs.mkdirSync(path.dirname(exclude), { recursive: true });
          const prev = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
          fs.appendFileSync(exclude, `${prev && !prev.endsWith("\n") ? "\n" : ""}/node_modules\n`, "utf8");
        }
        const still = gitOut(wtPath, ["status", "--porcelain", "--", "node_modules"], c.env);
        if (still) {
          fs.unlinkSync(link);
          setup = { kind: repo.setup, status: "failed", detail: "the node_modules link showed as untracked; link removed" };
          warnings.push("setup undone: git would track the node_modules link; install in the worktree instead");
        } else {
          setup.detail += " (added /node_modules to info/exclude: the repo's folder-only ignore pattern does not match a link)";
          warnings.push(`added /node_modules to ${exclude} so git ignores the link`);
        }
      }
    }
  } else if (repo.setup !== "none") {
    c.log(`setup: ${repo.setup}`);
    const r = runShell(repo.setup, wtPath, c.env);
    setup = { kind: "command", status: r.code === 0 ? "ok" : "failed", detail: `exit ${r.code}\n${tail(r.stdout + r.stderr, 15)}` };
    if (r.code !== 0) warnings.push(`setup command failed (exit ${r.code}); the worktree is there, fix and rerun it by hand`);
  }

  notePresence({ home: c.home, env: c.env, worktree: wtPath, branch, at });
  return { repo: repo.name, path: wtPath, branch, from, copied, setup, warnings, record, addFolder: addFolderHint(wtPath) };
}

// ---------------------------------------------------------------- list / status

export interface PrInfo {
  number: number;
  state: string;
  url: string;
  isDraft?: boolean;
  /** The last commit of the PR's branch, as GitHub has it. */
  headRefOid?: string;
  /** The branch it goes into, or was merged into. */
  baseRefName?: string;
  /** gh's updatedAt: the PR's last activity (commit, comment, review, edit). Missing in scans made before this field. */
  updatedAt?: string;
}

/** An open PR with no activity for this many days needs a person (docs/worktrees.md, "Attention report"). */
export const STALE_PR_DAYS = 7;

/**
 * Whole days since an open PR's last activity when that is STALE_PR_DAYS or
 * more, else null: not open, active, or no updatedAt (an older scan), which
 * counts as not stale.
 */
export function prStaleDays(pr: PrInfo | null | undefined, now: Date = new Date()): number | null {
  if (!pr || pr.state !== "OPEN" || !pr.updatedAt) return null;
  const t = Date.parse(pr.updatedAt);
  if (!Number.isFinite(t)) return null;
  const days = (now.getTime() - t) / 86_400_000;
  return days >= STALE_PR_DAYS ? Math.floor(days) : null;
}

export interface WtEntry {
  repo: string;
  project: string;
  path: string;
  /** wt: under wtRoot; other: another linked worktree; base: the base clone; unknown: a folder under wtRoot git does not know. */
  kind: "wt" | "other" | "base" | "unknown";
  exists: boolean;
  prunable: boolean;
  branch: string | null;
  head: string | null;
  dirty: number | null;
  /** What `git status` said it may not read; then `dirty` is null. */
  unreadable?: string;
  unpushed: number | null;
  upstream: string | null;
  upstreamGone: boolean;
  mergedIntoBase: boolean | null;
  /** null: no PR; undefined: unknown (gh unavailable or no branch). */
  pr: PrInfo | null | undefined;
  /** Only for a merged or closed PR: whether it holds HEAD (true), HEAD has work it does not (false),
   *  or that can't be told (null). Missing in scans made before this field. */
  prHasHead?: boolean | null;
  /** Only for a merged PR: whether it was merged into the profile's base branch, or null when gh does not say. A PR of a
   *  stack goes into another branch first. Missing in scans made before this field. */
  prIntoBase?: boolean | null;
  task: string | null;
  session: string | null;
  harness: string | null;
  created: string | null;
  ageDays: number | null;
  isProtected: boolean;
  /** Git's worktree lock: its reason, masked, on one line ("" when none was given); null when it is not locked. */
  locked: string | null;
  /** Why it does not count as made by `wt create`; null when it does (records.ts, notMadeHere). */
  notMadeHere: string | null;
}

interface PorcelainEntry {
  /** Below the real folder it lies in (placeOf). */
  path: string;
  /** The path as Git keeps it: where the worktree was made, also when that goes through a link since (a folder moved to another disk). */
  listed: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  prunable: boolean;
  locked: string | null;
}

/** A lock reason for display. Git quotes one with special characters in C style; anyone can write it, so it is masked. */
function lockReason(raw: string): string {
  const quoted = /^"(.*)"$/.exec(raw);
  const text = !quoted ? raw : quoted[1].replace(/((?:\\[0-7]{3})+)|\\(.)/g, (_, octal?: string, char?: string) =>
    octal ? Buffer.from(octal.slice(1).split("\\").map((o) => parseInt(o, 8))).toString("utf8") : /[abfnrtv]/.test(char!) ? " " : char!);
  return maskText(text).replace(/[\s\x00-\x1f\x7f]+/g, " ").trim().slice(0, 200);
}

/** The clone's worktrees, or null when git cannot list them. */
function worktreeList(base: string, env: NodeJS.ProcessEnv): PorcelainEntry[] | null {
  const out = gitOut(base, ["worktree", "list", "--porcelain"], env);
  if (out === null) return null;
  const entries: PorcelainEntry[] = [];
  let cur: PorcelainEntry | null = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (cur) entries.push(cur);
      const listed = path.resolve(line.slice(9));
      cur = { path: placeOf(listed), listed, head: null, branch: null, bare: false, prunable: false, locked: null };
    } else if (cur && line.startsWith("HEAD ")) cur.head = line.slice(5);
    else if (cur && line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (cur && line === "bare") cur.bare = true;
    else if (cur && line.startsWith("prunable")) cur.prunable = true;
    else if (cur && /^locked(?: |$)/.test(line)) cur.locked = lockReason(line.slice(7));
  }
  if (cur) entries.push(cur);
  return entries;
}

/** What Git says about one worktree now: null when it does not list it, undefined when it cannot say. */
function askGit(base: string, dir: string, env: NodeJS.ProcessEnv): PorcelainEntry | null | undefined {
  const all = worktreeList(base, env);
  return all?.length ? all.find((p) => samePath(p.path, dir)) ?? null : undefined;
}

/**
 * What a listed worktree is to the profiles. `wt`, which cleanup may remove, only when both the path that Git keeps and the
 * folder behind it lie under the worktree root. When only one does, `doubt` says so and cleanup keeps it.
 */
function kindOf(c: Ctx, repo: RepoProfile, p: PorcelainEntry): { kind: "wt" | "other" | "base"; doubt: string | null } {
  if (maySame(p.path, repo.base) || maySame(p.listed, repo.base)) return { kind: "base", doubt: null };
  const [listed, real] = [p.listed, p.path].map((dir) => [c.profiles.defaults.wtRoot, c.profiles.wtRootWritten].some((root) => isUnder(dir, root)));
  return { kind: real ? "wt" : "other", doubt: listed === real ? null : `${CANT_TELL}Git keeps it as ${p.listed}, and the folder is ${p.path}${real ? `; git worktree repair ${quotePath(p.path)}, run in ${repo.base}, makes them the same` : ""}` };
}

export function isUnder(child: string, parent: string): boolean {
  const c = normPath(child);
  const p = normPath(parent);
  return c.startsWith(p + "/");
}

/**
 * The environment for gh calls about one repo: with the profile's `ghUser`,
 * GH_TOKEN is that account's token (over any GH_TOKEN or DODD_GH_ACCOUNTS
 * routing). A missing account is an error, never a fallback to the default one.
 */
export function repoGhEnv(repo: Pick<RepoProfile, "name" | "ghUser">, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!repo.ghUser || ghDisabled(env)) return env;
  try {
    return { ...env, GH_TOKEN: ghTokenFor(repo.ghUser, env) };
  } catch (e) {
    throw new WtError(`${repo.name}: ${(e as Error).message}`);
  }
}

/** The --assignee for a repo's PRs: its own prAssignee, else the defaults'. */
export function prAssigneeFor(c: Ctx, repo: RepoProfile): string {
  return repo.prAssignee ?? c.profiles.defaults.prAssignee;
}

class PrLookup {
  private available: boolean | null = null;
  private cache = new Map<string, PrInfo | null | undefined>();
  private commits = new Map<string, string[] | null>();
  constructor(private env: NodeJS.ProcessEnv) {}
  get(repo: RepoProfile, branch: string | null): PrInfo | null | undefined {
    if (!branch) return undefined;
    const slug = ownerRepo(repo.remote);
    if (!slug) return undefined;
    const key = `${slug}#${branch}`;
    if (this.cache.has(key)) return this.cache.get(key);
    let result: PrInfo | null | undefined = undefined;
    if (this.available !== false) {
      const r = gh(["pr", "list", "--repo", slug, "--state", "all", "--head", branch, "--json", "number,state,url,isDraft,updatedAt,headRefOid,baseRefName", "--limit", "5"], repoGhEnv(repo, this.env));
      if (r === null) this.available = false;
      else if (r.code === 0) {
        this.available = true;
        try {
          const rows = JSON.parse(r.stdout || "[]") as PrInfo[];
          // Prefer an open PR, then the newest.
          result = rows.find((x) => x.state === "OPEN") ?? rows.sort((a, b) => b.number - a.number)[0] ?? null;
        } catch {
          result = undefined;
        }
      }
    }
    this.cache.set(key, result);
    return result;
  }

  /** Whether a merged or closed PR holds `head`: it is the PR's last commit or came before it; null when that can't be told. */
  holds(repo: RepoProfile, pr: PrInfo, head: string | null): boolean | null {
    const last = pr.headRefOid;
    if (!head || !last || !/^[0-9a-f]{40,64}$/i.test(last)) return null;
    if (last === head) return true;
    if (gitOut(repo.base, ["cat-file", "-e", `${last}^{commit}`], this.env) !== null) {
      const code = git(repo.base, ["merge-base", "--is-ancestor", head, last], this.env).code;
      return code === 0 ? true : code === 1 ? false : null;
    }
    // Somebody moved the branch on GitHub, and that commit is not here: ask for the PR's commits.
    const commits = this.commitsOf(repo, pr.number);
    if (!commits) return null;
    if (commits.includes(head)) return true;
    // A full page may not be all of them.
    return commits.length < 100 ? false : null;
  }

  private commitsOf(repo: RepoProfile, number: number): string[] | null {
    const slug = ownerRepo(repo.remote);
    if (!slug) return null;
    const key = `${slug}#${number}`;
    const cached = this.commits.get(key);
    if (cached !== undefined) return cached;
    let result: string[] | null = null;
    try {
      const r = gh(["pr", "view", String(number), "--repo", slug, "--json", "commits"], repoGhEnv(repo, this.env));
      const rows = r && r.code === 0 ? (JSON.parse(r.stdout) as { commits?: { oid?: unknown }[] }).commits : undefined;
      if (Array.isArray(rows)) result = rows.map((c) => String(c?.oid));
    } catch {
      result = null;
    }
    this.commits.set(key, result);
    return result;
  }
}

function describe(c: Ctx, repo: RepoProfile, p: PorcelainEntry | null, wtPath: string, kind: WtEntry["kind"], records: Map<string, WorktreeRecord> | null, prs: PrLookup, doubt: string | null = null): WtEntry {
  // Only "not there" is missing. A folder that may not be read throws here, as any other read error does: the
  // caller leaves the row out and names it, or stops the listing. A file in its place, or above it, is there.
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(wtPath);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
  }
  const exists = stat !== null || pathState(wtPath) !== "missing";
  const last = records?.get(normPath(placeOf(wtPath)));
  const rec = last?.event === "remove" ? undefined : last;
  const entry: WtEntry = {
    repo: repo.name,
    project: repo.project,
    path: wtPath,
    kind,
    exists,
    // git calls a file in the folder's place prunable too.
    prunable: (p?.prunable ?? false) && (stat ? stat.isDirectory() : !exists),
    branch: p?.branch ?? null,
    head: p?.head ?? null,
    dirty: null,
    unpushed: null,
    upstream: null,
    upstreamGone: false,
    mergedIntoBase: null,
    pr: undefined,
    task: rec?.task ?? null,
    session: rec?.session ?? null,
    harness: rec?.harness ?? null,
    created: rec?.created ?? null,
    ageDays: null,
    // By any profile: two of them can name the same clone.
    isProtected: [...repo.protected, ...c.profiles.repos.flatMap((r) => (r === repo ? [] : r.protected))].some((x) => maySame(x, wtPath) || (p !== null && maySame(x, p.listed))),
    locked: p?.locked ?? null,
    notMadeHere: doubt ?? notMadeHere(records, repo.name, wtPath, p?.listed),
  };
  const createdMs = rec?.created ? Date.parse(rec.created) : stat ? stat.birthtimeMs || stat.mtimeMs : NaN;
  if (!Number.isNaN(createdMs)) {
    entry.ageDays = Math.max(0, (c.now().getTime() - createdMs) / 86_400_000);
    if (!entry.created) entry.created = new Date(createdMs).toISOString();
  }
  if (!exists || kind === "unknown" || entry.prunable) return entry;
  // Asked for by name: with status.showUntrackedFiles=no in the user's settings, new files would not count.
  const status = gitStatus(wtPath, [...LONG_NAMES, "status", "--porcelain", "--untracked-files=normal"], c.env);
  if (status.denied) entry.unreadable = status.denied;
  entry.dirty = status.out === null ? null : status.out.split(/\r?\n/).filter(Boolean).length;
  const unpushed = gitOut(wtPath, ["rev-list", "--count", "HEAD", "--not", "--remotes"], c.env);
  entry.unpushed = unpushed === null ? null : Number(unpushed);
  if (entry.branch) {
    entry.upstream = gitOut(wtPath, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${entry.branch}@{u}`], c.env);
    const track = gitOut(wtPath, ["for-each-ref", "--format=%(upstream:track)", `refs/heads/${entry.branch}`], c.env);
    entry.upstreamGone = track === "[gone]";
  }
  if (gitOut(wtPath, ["rev-parse", "--verify", "--quiet", `${repo.baseRef}^{commit}`], c.env) !== null)
    entry.mergedIntoBase = git(wtPath, ["merge-base", "--is-ancestor", "HEAD", repo.baseRef], c.env).code === 0;
  if (kind !== "base") {
    entry.pr = prs.get(repo, entry.branch);
    if (entry.pr && (entry.pr.state === "MERGED" || entry.pr.state === "CLOSED")) entry.prHasHead = prs.holds(repo, entry.pr, entry.head);
    if (entry.pr?.state === "MERGED") entry.prIntoBase = entry.pr.baseRefName ? entry.pr.baseRefName === repo.baseBranch : null;
  }
  return entry;
}

export interface ListArgs {
  all?: boolean;
  onSkip?: (name: string, reason: string) => void;
  /** Skip gh (faster, offline). */
  noPr?: boolean;
}

export function list(args: ListArgs = {}, opts: WtOptions = {}): WtEntry[] {
  const c = context(opts);
  return listWith(c, args);
}

// A mounted volume can have protected folders alongside the repo folders.
const volumeFolders = new Set(["system volume information", "$recycle.bin", "_devdrive-check"]);

function listWith(c: Ctx, args: ListArgs): WtEntry[] {
  const prs = new PrLookup(args.noPr ? { ...c.env, DODD_WT_GH: "off" } : c.env);
  const wtRoot = c.profiles.defaults.wtRoot;
  const out: WtEntry[] = [];
  const known = new Set<string>();
  const skip = (name: string, reason: string) => {
    if (args.onSkip) args.onSkip(name, reason);
    else c.log(`skipped ${name} (${reason})`);
  };
  const denied = (name: string, error: unknown) => {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "EPERM" && code !== "EACCES") throw error;
    skip(name, code);
  };
  const records = loadRecords(c.home, (gap) => skip("worktree records", `records ${gap}`));
  const add = (repo: RepoProfile, p: PorcelainEntry | null, dir: string, kind: WtEntry["kind"], doubt: string | null = null) => {
    try {
      const entry = describe(c, repo, p, dir, kind, records, prs, doubt);
      out.push(entry);
      // A worktree that is there but git can't read: the row stays, and the folder is named.
      if (kind !== "unknown" && entry.exists && entry.dirty === null) skip(path.basename(dir), "worktree folder unreadable");
    } catch (error) {
      denied(path.basename(dir), error);
    }
  };
  for (const repo of c.profiles.repos) {
    // A clone that isn't listed is said: its worktrees would vanish without a word.
    const clone = pathState(repo.base);
    const listed = clone === "dir" && isGitRepo(repo.base, c.env) ? worktreeList(repo.base, c.env) : null;
    if (!listed) {
      skip(repo.name, `base clone ${clone === "missing" ? "not found" : clone === "denied" ? "not allowed" : "unreadable"}`);
      continue;
    }
    for (const p of listed) {
      if (p.bare) continue;
      known.add(normPath(p.path));
      const { kind, doubt } = kindOf(c, repo, p);
      if (!args.all && kind !== "wt" && !doubt) continue;
      add(repo, p, p.path, kind, doubt);
    }
  }
  // Folders under <wtRoot>/<repo>/ that no profiled repo lists as a worktree.
  if (pathState(wtRoot) !== "missing") {
    for (const repoDir of fs.readdirSync(wtRoot, { withFileTypes: true })) {
      if (!repoDir.isDirectory()) continue;
      const repo = c.profiles.repos.find((r) => r.name.toLowerCase() === repoDir.name.toLowerCase());
      if (!repo && projectScope()) continue; // a scoped MCP call never looks into another project's folders
      const name = process.platform === "win32" ? repoDir.name.replace(/[. ]+$/, "") : repoDir.name;
      if (volumeFolders.has(name.toLowerCase())) {
        skip(repoDir.name, "reserved volume folder");
        continue;
      }
      let children;
      try {
        children = fs.readdirSync(path.join(wtRoot, repoDir.name), { withFileTypes: true });
      } catch (error) {
        denied(repoDir.name, error);
        continue;
      }
      for (const d of children) {
        if (!d.isDirectory()) continue;
        const p = path.join(wtRoot, repoDir.name, d.name);
        if (known.has(normPath(p))) continue;
        const stub: RepoProfile = repo ?? ({ name: repoDir.name, project: "?", protected: [], remote: "", baseRef: "", remoteName: "", baseBranch: "" } as unknown as RepoProfile);
        add(stub, null, p, "unknown");
      }
    }
  }
  return out;
}

/** The profiled repo a worktree path belongs to, from git's common dir. */
export function repoForPath(c: Ctx, wtPath: string): RepoProfile {
  const common = gitOut(wtPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"], c.env);
  if (common === null) throw new WtError(`Not a git worktree: ${wtPath}`);
  const base = path.dirname(path.resolve(common));
  const repo = c.profiles.repos.find((r) => samePath(r.base, base));
  if (!repo) throw new WtError(`${wtPath} belongs to ${base}, which no profile lists as a base.`);
  return repo;
}

export interface StatusResult extends WtEntry {
  aheadOfBase: number | null;
  behindBase: number | null;
  baseRef: string;
  verify: RepoProfile["verify"];
  landing: string;
}

export function status(wtPath: string, opts: WtOptions = {}): StatusResult {
  const c = context(opts);
  const abs = withoutLinks(wtPath);
  const repo = repoForPath(c, abs);
  const p = (worktreeList(repo.base, c.env) ?? []).find((x) => maySame(x.path, abs)) ?? null;
  if (!p) throw new WtError(`${abs} is not registered as a worktree of ${repo.base}`);
  const { kind, doubt } = kindOf(c, repo, p);
  const e = describe(c, repo, p, p.path, kind, loadRecords(c.home), new PrLookup(c.env), doubt);
  const counts = gitOut(abs, ["rev-list", "--left-right", "--count", `HEAD...${repo.baseRef}`], c.env);
  const [ahead, behind] = counts ? counts.split(/\s+/).map(Number) : [null, null];
  return { ...e, aheadOfBase: ahead ?? null, behindBase: behind ?? null, baseRef: repo.baseRef, verify: repo.verify, landing: repo.landing };
}

// ---------------------------------------------------------------- land

export interface VerifyEvidence {
  command: string;
  exit: number;
  tail: string;
}

export interface LandArgs {
  path: string;
  title?: string;
  /** A file whose text goes at the top of the PR body. */
  bodyFile?: string;
  draft?: boolean;
  /** When the tier needs full or deep evidence that is missing or stale, run that verify instead of refusing. */
  runMissing?: boolean;
}

/** What `wt land` asks for besides its own quick run (decision V-N2). */
export interface LandEvidence {
  /** The level the review tier requires: T0-T2 quick, T3 full, T4 deep. */
  required: VerifyMode;
  /** How it was met: land's own quick run, saved fresh evidence, or a run by --run-missing. */
  satisfiedBy: "land-quick" | "saved" | "run";
  at?: string;
  seed?: number | null;
  evidenceFile?: string;
}

/** The evidence level a review tier requires. T4 always needs deep: a repo without `verify.deep` can't land one. */
export function requiredLevel(tier: Tier): VerifyMode {
  if (tier === "T4") return "deep";
  if (tier === "T3") return "full";
  return "quick";
}

export interface LandResult {
  repo: string;
  path: string;
  branch: string;
  stage: "verify" | "rebase" | "push" | "pr" | "done";
  ok: boolean;
  message: string;
  verify: VerifyEvidence[];
  conflicts?: string[];
  pr?: string;
  bodyFile?: string;
  /** The review tier (docs/worktrees.md, "Review tiers"), once verify passed. */
  review?: ReviewTierResult;
  /** T4: the Needs-you question raised for the PR. */
  decision?: string;
  /** Whether the PR is a draft (always for T4). */
  draft?: boolean;
  /** The evidence level the tier required and how it was met. */
  evidence?: LandEvidence;
}

/** T4: one Needs-you question per PR, asking a person to review it. Best effort. */
function askForReview(c: Ctx, repoName: string, branch: string, url: string, t: ReviewTierResult, rec: WorktreeRecord | undefined): string | undefined {
  const marker = `wt-land-review: ${url}`;
  try {
    const stateDir = stateDirOf(c.home);
    if (listDecisions(stateDir).some((d) => d.context?.split("\n").some((line) => line.trim() === marker))) return undefined;
    const asked_by = rec?.task
      ? { kind: "task" as const, ref: rec.task }
      : rec?.session
        ? { kind: "session" as const, ref: rec.session }
        : { kind: "job" as const, ref: "wt-land" };
    const d = askDecision(stateDir, {
      question: `${repoName} ${branch}: T4 PR needs your review before it is marked ready`,
      options: ["Reviewed, mark it ready", "Needs changes"],
      allow_other: true,
      context: [`PR: ${url} (opened as a draft by \`wt land\`).`, ...t.reasons.slice(0, 6).map((r) => `- ${r}`), marker].join("\n").slice(0, 2000),
      asked_by,
    });
    return d.id;
  } catch (e) {
    c.log(`could not raise the question for you: ${(e as Error).message}`);
    return undefined;
  }
}

export function runVerify(commands: string[], cwd: string, env: NodeJS.ProcessEnv, log: (s: string) => void): VerifyEvidence[] {
  const out: VerifyEvidence[] = [];
  for (const command of commands) {
    log(`verify: ${command}`);
    const r = runShell(command, cwd, env);
    out.push({ command, exit: r.code, tail: tail(`${r.stdout}${r.stderr ? `\n${r.stderr}` : ""}`, 30) });
    if (r.code !== 0) break;
  }
  return out;
}

function evidenceMarkdown(ev: VerifyEvidence[]): string {
  if (!ev.length) return "No `verify.quick` commands in the approved list.\n";
  return ev
    .map((e) => `### \`${e.command}\`: exit ${e.exit}\n\n\`\`\`text\n${e.tail.replace(/```/g, "'''") || "(no output)"}\n\`\`\`\n`)
    .join("\n");
}

/**
 * Before landing: warn when a release hold is in force for the repo (decision
 * C-N3: merging into the base branch now adds commits to the release PR), and
 * name the other sessions on the repo from the presence feed, so the agent may
 * tell them (SendMessage; optional, C-N5: the stage.moved notice reaches them
 * anyway once the PR is merged). Never fails the land.
 */
export function landNotices(home: string, slug: string | null, abs: string, baseBranch: string, log: (s: string) => void): void {
  if (!slug) return;
  try {
    const stateDir = stateDirOf(home);
    const hold = activeHold(stateDir, slug);
    if (hold) log(`warning: release hold on ${slug}: ${hold.text} Landing opens or updates a PR; do not merge it into ${baseBranch} until the release is finished.`);
    const others = listPresence(stateDir, { repo: slug }).filter((r) => !(r.worktree && samePath(r.worktree, abs)));
    if (others.length) {
      const names = others.slice(0, 5).map((r) => `${r.session.slice(0, 8)} (${r.state}, ${r.branch ?? "detached"}${r.task ? `, ${r.task}` : ""})`);
      log(`other sessions on ${slug}: ${names.join("; ")}. They get a stage.moved notice once this PR is merged; you may also tell them with SendMessage.`);
    }
  } catch {
    /* notices are a courtesy */
  }
}

function landEvidenceMarkdown(e: LandEvidence): string {
  if (e.required === "quick") return "";
  const how = e.satisfiedBy === "run" ? "run by `wt land --run-missing`" : "saved evidence of the rebased worktree";
  const seed = e.seed !== undefined && e.seed !== null ? `, seed ${e.seed}` : "";
  return `\n**The review tier required \`verify --${e.required}\`:** passed (${how}, ${e.at ?? "?"}${seed}). Evidence: \`${e.evidenceFile ?? "?"}\`\n`;
}

/**
 * Land a worktree (docs/worktrees.md). When a PR was opened or updated, the
 * calling session's presence record gets the worktree, branch and landed[], and
 * one session.landed activity line is written; refusals and failures write none.
 */
export function land(args: LandArgs, opts: WtOptions = {}): LandResult {
  const c = context(opts);
  const r = landInner(c, args, opts);
  if (r.stage === "done" && r.pr) notePresence({ home: c.home, env: c.env, worktree: r.path, branch: r.branch, at: c.now().toISOString(), pr: r.pr });
  return r;
}

function landInner(c: Ctx, args: LandArgs, opts: WtOptions): LandResult {
  // From a folder inside, everything still means the whole worktree: where the checks run, and which files are in the way.
  const given = withoutLinks(args.path);
  const abs = withoutLinks(gitOut(given, ["rev-parse", "--show-toplevel"], c.env) ?? given);
  const repo = repoForPath(c, abs);
  if ([repo.base, ...c.profiles.repos.flatMap((r) => r.protected)].some((p) => maySame(p, abs) || maySame(p, args.path))) throw new WtError(`${abs} is a base or protected checkout; land a wt worktree instead.`);
  if (repo.landing !== "pr") throw new WtError(`${repo.name} has landing: ${repo.landing}; wt land only opens PRs.`);
  // A worktree someone else made is theirs: no rebase, no push (as with cleanup).
  const foreign = notMadeHere(loadRecords(c.home), repo.name, abs);
  if (foreign) throw new WtError(`${foreign.startsWith(CANT_TELL) ? `${abs}: ${foreign}` : `${abs} was not made by dodd wt: ${foreign}`}. wt land only lands worktrees made by \`dodd wt create\`; nothing was changed or pushed. Push this one and open its PR with git and gh, or move the commits to a worktree from \`dodd wt create\`.`);
  checkCanonicalRemote(repo, abs, c.env);
  checkCanonicalRemote(repo, abs, c.env, true);
  landNotices(c.home, ownerRepo(repo.remote), abs, repo.baseBranch, c.log);
  // The full name: the short one is "heads/x" when a tag is called x too.
  const branch = /^refs\/heads\/(.+)$/.exec(gitOut(abs, ["symbolic-ref", "HEAD"], c.env) ?? "")?.[1];
  // An abort would set the branch back to where that rebase began, without the commits made since.
  if (rebaseLeft(abs, c.env)) throw new WtError(`${abs} has an unfinished rebase; wt land does not touch it. ${branch ? `To keep ${branch} as it is now: git -C ${quotePath(abs)} rebase --quit` : `End it first: git -C ${quotePath(abs)} rebase --continue (or --abort)`}`);
  if (!branch) throw new WtError(`${abs} is on a detached HEAD; check out a branch first.`);
  if (isSharedBranch(repo, abs, branch, c.env)) throw new WtError(`${abs} is on ${branch}, the base branch, the default branch or a protected one; wt land never pushes those. Move the work to a branch of its own first: git -C ${quotePath(abs)} switch -c <name>`);
  const base: Omit<LandResult, "stage" | "ok" | "message"> = { repo: repo.name, path: abs, branch, verify: [] };
  const dirty = gitOut(abs, ["status", "--porcelain"], c.env);
  if (dirty) return { ...base, stage: "verify", ok: false, message: `Uncommitted changes (${dirty.split(/\r?\n/).length}); commit them first.` };
  // Read once: what is approved now is what every step of this landing runs or asks for.
  const approved = approvedList(c.home, repo);
  // The messages below send the owner to Review, which shows only recorded lists: don't wait for the scan job. Records no approval.
  if ("refused" in approved || approved.differs) checksOf(c.home, [repo], { observe: true });
  if ("refused" in approved) return { ...base, stage: "verify", ok: false, message: `wt land runs only approved checks, and ${approved.refused}. Nothing was changed or pushed.` };
  if (approved.differs) c.log("note: the profile's check commands differ from the approved list; the approved ones run, and the change waits on the dashboard's Review page (/review/activation)");
  const unusable = refusedLines(approved.commands);
  if (unusable.length) return { ...base, stage: "verify", ok: false, message: `${unusable.map((x) => `verify.${x.level}: ${x.problem}`).join(" ")} ${approved.differs ? "The changed list waits for approval" : "Change it in the profile and approve the list"} on the dashboard's Review page (/review/activation), then land again. Nothing was changed or pushed.` };
  const commandsOf = (level: VerifyMode) => approved.commands.filter((x) => x.label === `verify.${level}`).map((x) => x.command);
  // The repo's gh account (ghUser), resolved before anything changes: a missing
  // account stops here, never falls back to the default one.
  const preferred = repo.ghUser ?? (repo.canonical && !c.env.GH_TOKEN
    ? parseGhAccounts(c.env.DODD_GH_ACCOUNTS).get(repo.remote.split("/")[0].toLowerCase()) : undefined);
  const ghEnv = repoGhEnv({ ...repo, ghUser: preferred }, repo.canonical ? { ...c.env, GH_HOST: "github.com" } : c.env);
  if (repo.canonical) {
    const user = gh(["api", "user", "--hostname", "github.com", "--jq", ".login"], ghEnv, abs);
    const login = user?.code === 0 ? user.stdout.trim() : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(login) || (preferred && preferred.toLowerCase() !== login.toLowerCase())) {
      throw new WtError(`Could not verify the signed-in GitHub account for ${repo.remote}.`);
    }
    // The PR and API calls use this account; the push uses Git's own credentials.
    c.log(`GitHub CLI account @${login} (pull request and API calls), repository ${repo.remote}`);
    const transport = transportIdentity(abs, repo, c.env);
    c.log(transport.text);
    if (transport.verified && preferred && transport.verified.toLowerCase() !== preferred.toLowerCase()) {
      throw new WtError(`Git would push as @${transport.verified}, not the repository's account @${preferred}; nothing was pushed.`);
    }
  }
  const assignee = prAssigneeFor(c, repo);

  // Rebase first, then verify: the evidence is for the commits that get pushed.
  c.log(`fetch ${repo.remoteName}; rebase onto ${repo.baseRef}`);
  const f = git(abs, ["fetch", repo.remoteName, "--prune"], c.env);
  if (f.code !== 0) return { ...base, stage: "rebase", ok: false, message: `git fetch failed: ${tail(f.stderr, 3)}` };
  const stop = (message: string): LandResult => ({ ...base, stage: "rebase", ok: false, message: `${message} Nothing was changed or pushed.` });
  const onRemote = remoteBranch(abs, repo.remoteName, branch, repo.baseRef, c.env);
  const wayStop = (ref: string): LandResult | null => {
    const inTheWay = filesInTheWay(abs, ref, c.env, LONG_NAMES);
    if (inTheWay === null) return stop("Git could not say which files the rebase would write.");
    return inTheWay.length ? stop(`The rebase would overwrite or delete ignored files that exist only here (${inTheWay.length}): ${inTheWay.slice(0, 3).join(", ")}${inTheWay.length > 3 ? ", ..." : ""}. Move them out of the worktree and land again.`) : null;
  };
  if (onRemote?.unseen.length) {
    // The command named below must not lose anything either.
    const theirs = `refs/remotes/${repo.remoteName}/${branch}`;
    const way = wayStop(theirs);
    if (way) return way;
    const how = mergesWithChanges(abs, theirs, c.env).length ? "merge" : "rebase";
    const shown = onRemote.unseen.slice(0, 3).map((id) => gitOut(abs, ["log", "-1", "--format=%h %s (%an)", id], c.env) ?? id.slice(0, 12)).join("; ");
    return stop(`${repo.remoteName}/${branch} has ${onRemote.unseen.length} commit${onRemote.unseen.length === 1 ? "" : "s"} this branch never had: ${maskText(shown)}. To keep them, take them in and land again: git -C ${quotePath(abs)} ${how} ${repo.remoteName}/${branch}. If they belong to other work, use another branch name.`);
  }
  // With the base already in the branch there is nothing to rebase, and the branch goes up as it is.
  const current = git(abs, ["merge-base", "--is-ancestor", repo.baseRef, "HEAD"], c.env).code === 0;
  if (!current) {
    const way = wayStop(repo.baseRef);
    if (way) return way;
    const merges = mergesWithChanges(abs, repo.baseRef, c.env);
    if (merges.length) return stop(`The merge commit ${merges[0]!.slice(0, 12)} holds changes of its own, and a rebase would drop them. Merge the base instead and land again: git -C ${quotePath(abs)} merge ${repo.baseRef}.`);
  }
  const rb = current ? null : git(abs, ["rebase", repo.baseRef], c.env);
  if (rb && rb.code !== 0) {
    const conflicts = (gitOut(abs, ["diff", "--name-only", "--diff-filter=U"], c.env) ?? "").split(/\r?\n/).filter(Boolean);
    git(abs, ["rebase", "--abort"], c.env);
    return { ...base, stage: "rebase", ok: false, conflicts, message: `Rebase onto ${repo.baseRef} stopped on conflicts and was aborted; the branch is as it was. Resolve with: git -C ${abs} rebase ${repo.baseRef}` };
  }

  const tip = () => gitOut(abs, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], c.env);
  const checked = tip();
  const verify = runVerify(commandsOf("quick"), abs, c.env, c.log);
  base.verify = verify;
  const failed = verify.find((v) => v.exit !== 0);
  if (failed) return { ...base, stage: "verify", ok: false, message: `verify.quick failed: ${failed.command} (exit ${failed.exit}); nothing pushed.` };

  // Review routing, on the rebased commits. Without a tier nobody knows which evidence is needed, so nothing lands.
  let review: ReviewTierResult;
  try {
    review = reviewTier({ path: abs }, opts);
    base.review = review;
  } catch (e) {
    return { ...base, stage: "verify", ok: false, message: `Could not work out the review tier (${(e as Error).message}), so it is not known which evidence is needed; nothing pushed.` };
  }
  const t4 = review.tier === "T4";
  const reviewer = assignee === "@me" ? undefined : `@${assignee.replace(/^@/, "")}`;
  const tierNote = ` Review tier ${review.tier} (${review.name}).`;

  // Evidence by tier: T3 needs a passing full verify of exactly the rebased worktree with
  // the approved commands, T4 a deep one. Checked before the push.
  const required = requiredLevel(review.tier);
  let evidence: LandEvidence = { required, satisfiedBy: "land-quick" };
  if (required === "deep" && !commandsOf("deep").length) {
    base.evidence = { required, satisfiedBy: "saved" };
    const why = repo.verify.deep.length ? "has none yet: approve the changed list on the dashboard's Review page (/review/activation)" : "has none: add one to the profile, approve the list on the dashboard's Review page (/review/activation)";
    return { ...base, stage: "verify", ok: false, message: `Review tier T4 needs a passing \`verify --deep\`, and the approved check list of ${repo.project}/${repo.name} ${why} and land again. Nothing pushed.` };
  }
  const allSkipped = (file: string) => `Review tier T4 needs a \`verify.deep\` command that runs, and every one was skipped, because no changed file matched it; nothing pushed. Add one without \`{changed}\` to the profile, approve the list on the dashboard's Review page (/review/activation) and land again. Evidence: ${file}`;
  if (required !== "quick") {
    const fresh = freshEvidence(c.home, repo.name, abs, required, approved.digest, c.env);
    if (fresh.ok) {
      evidence = { required, satisfiedBy: "saved", at: fresh.sidecar?.at, seed: fresh.sidecar?.seed ?? null, evidenceFile: fresh.evidenceFile };
    } else if (!args.runMissing) {
      base.evidence = { required, satisfiedBy: "saved" };
      if (fresh.deepSkipped) return { ...base, stage: "verify", ok: false, message: allSkipped(fresh.evidenceFile) };
      return {
        ...base, stage: "verify", ok: false,
        message: `Review tier ${review.tier} needs a passing \`verify --${required}\` of the rebased worktree (${fresh.reason}); nothing pushed. Run: dodd wt verify --${required}${approved.digest ? " --approved" : ""} ${quotePath(abs)} and land again, or land with --run-missing. The branch is now rebased onto ${repo.baseRef}, so evidence from before the rebase does not count unless the rebase changed nothing.`,
      };
    } else {
      c.log(`review tier ${review.tier}: running verify --${required} (${fresh.reason})`);
      const v = verifyLevel({ path: abs, mode: required, pinned: approved.digest !== null }, opts);
      // Approved a moment ago, and not any more, or another list since: what ran is not what this landing asked for.
      if (v.skipped || (v.checkPin?.digest ?? null) !== approved.digest) return { ...base, stage: "verify", ok: false, message: `The approved check list changed during the landing${v.skipped ? `: ${v.skipped}` : ""}. Nothing pushed; land again.` };
      if (!v.ok) {
        base.evidence = { required, satisfiedBy: "run", at: v.at, seed: v.seed, evidenceFile: v.evidenceFile };
        return { ...base, stage: "verify", ok: false, message: `verify --${required} failed${v.failed ? `: ${v.failed.command} (exit ${v.failed.exit})` : " (test-gaming check)"}; nothing pushed. Evidence: ${v.evidenceFile}` };
      }
      if (required === "deep" && !deepRan(v)) {
        base.evidence = { required, satisfiedBy: "run", at: v.at, seed: v.seed, evidenceFile: v.evidenceFile };
        return { ...base, stage: "verify", ok: false, message: allSkipped(v.evidenceFile) };
      }
      evidence = { required, satisfiedBy: "run", at: v.at, seed: v.seed, evidenceFile: v.evidenceFile };
    }
  }
  base.evidence = evidence;

  if (onRemote?.returning.length) {
    const shown = onRemote.returning.slice(0, 3).map((id) => gitOut(abs, ["log", "-1", "--format=%h %s", id], c.env) ?? id.slice(0, 12)).join("; ");
    c.log(`note: ${repo.remoteName}/${branch} no longer had ${maskText(shown)}${onRemote.returning.length > 3 ? ` and ${onRemote.returning.length - 3} more` : ""}; this landing puts ${onRemote.returning.length === 1 ? "it" : "them"} back`);
  }
  // The push takes the branch as it is then. A commit made while the checks ran was seen by none of them, nor by the tier.
  if (!checked || tip() !== checked || gitOut(abs, ["rev-parse", "HEAD"], c.env) !== checked) return { ...base, stage: "verify", ok: false, message: `${branch} got other commits, or another branch was checked out, while the checks ran; nothing pushed. Land again, so that the checks see them.` };
  // Taken away or changed while the checks ran: then what ran is no longer what is approved.
  const still = approvedList(c.home, repo);
  if ("refused" in still || still.digest !== approved.digest) return { ...base, stage: "verify", ok: false, message: `The approved check list changed during the landing${"refused" in still ? `: ${still.refused}` : ""}. Nothing pushed; land again.` };
  c.log(`push ${repo.remoteName} ${branch} --force-with-lease`);
  checkCanonicalRemote(repo, abs, c.env);
  checkCanonicalRemote(repo, abs, c.env, true);
  // Both sides by full name, so that no setting, tag or sign in the name decides where it goes.
  // Only over the commit looked at above, or over none: whatever came since stops the push.
  const push = git(abs, ["push", "-u", repo.remoteName, `refs/heads/${branch}:refs/heads/${branch}`, `--force-with-lease=refs/heads/${branch}:${onRemote?.tip ?? ""}`], c.env);
  if (push.code !== 0) return { ...base, stage: "push", ok: false, message: `git push failed: ${tail(push.stderr, 5)}` };

  const slug = ownerRepo(repo.remote);
  if (!slug) return { ...base, stage: "pr", ok: false, message: `Pushed, but remote "${safeRemote(repo.remote)}" is not a GitHub owner/name; open the PR by hand.` };
  const existing = new PrLookup(ghEnv).get(repo, branch);
  const rec = readRecords(c.home).get(normPath(abs));
  if (existing && existing.state === "OPEN") {
    appendRecord(c.home, { event: "land", at: c.now().toISOString(), repo: repo.name, path: abs, pr: existing.url });
    if (!t4) return { ...base, stage: "done", ok: true, pr: existing.url, draft: existing.isDraft, message: `Pushed; PR already open: ${existing.url}.${tierNote}` };
    // T4 on a PR that is already open: back to draft if it is not one, and ask for review.
    let note = "it is a draft";
    if (existing.isDraft !== true) {
      const undo = gh(["pr", "ready", existing.url, "--repo", slug, "--undo"], ghEnv, abs);
      note = undo && undo.code === 0 ? "it was ready for review and is a draft again" : `it is NOT a draft and could not be turned back into one (${undo ? tail(undo.stderr || undo.stdout, 2) : "gh unavailable"}); convert it by hand`;
    }
    const decision = askForReview(c, repo.name, branch, existing.url, review, rec);
    const ok = existing.isDraft === true || note.startsWith("it was ready");
    return {
      ...base, stage: "done", ok, pr: existing.url, draft: ok, decision,
      message: `Pushed; PR already open: ${existing.url}.${tierNote} T4: ${note}; ${reviewer ?? "a person"} must review it before it is marked ready or merged.`,
    };
  }

  const head = gitOut(abs, ["log", "-1", "--format=%s"], c.env) ?? branch;
  const intro = args.bodyFile ? fs.readFileSync(args.bodyFile, "utf8").trim() + "\n\n" : "";
  // The body quotes local command output (verify): URL user info and tokens are masked
  // (mask.ts), then this machine's paths become placeholders (core-lib redact-local). The
  // worktree is named by its folder, never its absolute path.
  const body = redactLocal(
    maskText(intro +
      (rec?.task ? `Task: ${rec.task}\n\n` : "") +
      reviewMarkdown(review, reviewer) + "\n" +
      `## Verification (verify.quick, after rebase onto ${repo.baseRef})\n\n` +
      evidenceMarkdown(verify) +
      landEvidenceMarkdown(evidence) +
      `\nOpened by \`dodd wt land\` from the worktree \`${path.basename(abs)}\`.\n`),
    { roots: [[abs, "<worktree>"], [c.home, "<workspace>"]] },
  );
  const bodyFile = path.join(stateDirOf(c.home), "wt", "pr-bodies", `${repo.name}--${branch.replace(/[\\/]/g, "-")}.md`);
  fs.mkdirSync(path.dirname(bodyFile), { recursive: true });
  writeFileAtomic(bodyFile, body);

  const prArgs = ["pr", "create", "--repo", slug, "--head", branch, "--base", repo.baseBranch, "--title", maskText(args.title ?? head), "--body-file", bodyFile, "--assignee", assignee];
  const draft = Boolean(args.draft) || t4;
  if (draft) prArgs.push("--draft");
  const r = gh(prArgs, ghEnv, abs);
  if (r === null) return { ...base, stage: "pr", ok: false, bodyFile, message: `Pushed, but gh is unavailable; open the PR by hand with --body-file ${bodyFile}${t4 ? " --draft (T4)" : ""}` };
  if (r.code !== 0) return { ...base, stage: "pr", ok: false, bodyFile, message: `gh pr create failed: ${tail(r.stderr || r.stdout, 5)}` };
  const shown = maskText(r.stdout);
  const url = (shown.match(/https?:\/\/\S+/g) ?? []).pop() ?? shown.trim();
  appendRecord(c.home, { event: "land", at: c.now().toISOString(), repo: repo.name, path: abs, pr: url });
  if (t4) {
    const decision = askForReview(c, repo.name, branch, url, review, rec);
    return {
      ...base, stage: "done", ok: true, pr: url, bodyFile, draft: true, decision,
      message: `Draft PR opened: ${url}.${tierNote} ${reviewer ?? "A person"} must review it before it is marked ready or merged${decision ? ` (question for you: ${decision})` : ""}.`,
    };
  }
  return { ...base, stage: "done", ok: true, pr: url, bodyFile, draft, message: `PR opened: ${url}.${tierNote}` };
}

// ---------------------------------------------------------------- cleanup

export interface CleanupArgs {
  /** Really remove; without it this is a dry run. */
  yes?: boolean;
  /** Also consider linked worktrees outside wtRoot (never base or protected checkouts). */
  all?: boolean;
  /** Override the profile default (cleanupMinAgeDays). */
  minAgeDays?: number;
}

export interface Attention {
  entry: WtEntry;
  reasons: string[];
}

export interface Removal {
  entry: WtEntry;
  ledger: LedgerLine;
  removed: boolean;
  notes: string[];
}

export interface CleanupResult {
  dryRun: boolean;
  minAgeDays: number;
  removable: Removal[];
  attention: Attention[];
  /** What could not be looked at: a clone, a folder, or lines of the creation records. */
  skipped: { name: string; reason: string }[];
}

/** Why a worktree may not be removed; empty means it is removable. */
export function cleanupReasons(e: WtEntry, minAgeDays: number, now: Date = new Date()): string[] {
  const r: string[] = [];
  if (e.kind === "base") return ["base clone"];
  if (e.isProtected) return ["protected checkout"];
  if (e.kind === "unknown") return ["not a registered worktree of any profiled repo"];
  if (e.locked !== null) r.push(e.locked ? `locked in Git: ${e.locked}` : "locked in Git, no reason given");
  if (!e.exists) return [...r, "registered but its folder is missing: if you moved it, git worktree repair <new path>; if you deleted it, git worktree prune, which also lets go of commits made there without a branch"];
  if (e.prunable) return [...r, "registered but its .git file is missing: a damaged folder, or a removal that was cut off"];
  if (e.notMadeHere !== null) r.push(e.notMadeHere.startsWith(CANT_TELL) ? e.notMadeHere : `not made by dodd wt: ${e.notMadeHere}`);
  if (e.dirty === null || e.unpushed === null) r.push(e.unreadable ? `can't be read: ${e.unreadable}` : "git state unreadable");
  if (e.dirty) r.push(`uncommitted (${e.dirty})`);
  if (e.unpushed) r.push(`unpushed (${e.unpushed} commit${e.unpushed === 1 ? "" : "s"})`);
  const prDone = e.pr && (e.pr.state === "MERGED" || e.pr.state === "CLOSED");
  // A finished PR vouches only for the commits it holds: work committed after it has not landed. And a merged one only
  // when the base branch got it: a PR of a stack is merged into the branch below it first.
  const elsewhere = e.pr?.state === "MERGED" && e.prIntoBase !== true;
  if (!e.mergedIntoBase && !(prDone && e.prHasHead === true && !elsewhere)) {
    if (e.pr && prDone && e.prHasHead === true) {
      r.push(e.prIntoBase === false ? `PR #${e.pr.number} was merged into ${e.pr.baseRefName}, not into the base branch` : `can't tell which branch PR #${e.pr.number} was merged into`);
    }
    else if (e.pr && prDone) {
      r.push(e.prHasHead === false ? `new commits after PR #${e.pr.number} was ${e.pr.state.toLowerCase()}` : `can't tell whether PR #${e.pr.number} holds the last commit`);
    }
    else if (e.pr && e.pr.state === "OPEN") {
      // Open blocks removal either way; the suffix marks one with no activity for STALE_PR_DAYS.
      const stale = prStaleDays(e.pr, now);
      r.push(`pushed, PR open (#${e.pr.number})${stale === null ? "" : `, stale ${stale}d`}`);
    }
    else if (e.pr === null) r.push(e.upstream || e.upstreamGone ? "pushed, not merged, no PR" : "not merged, no PR");
    else r.push("not merged; PR state unknown");
  }
  if (e.ageDays !== null && e.ageDays < minAgeDays) r.push(`younger than ${minAgeDays} day${minAgeDays === 1 ? "" : "s"}`);
  return r;
}

/** What the index says against a removal, or null: a submodule, or a file whose changes Git was told not to show. */
function indexReason(dir: string, env: NodeJS.ProcessEnv): string | null {
  const r = git(dir, ["ls-files", "--stage", "-v", "-z"], env);
  if (r.code !== 0) return "git state unreadable";
  const files = r.stdout.split("\0");
  if (files.some((f) => /^\S 160000 /.test(f))) return "has a submodule: Git does not remove such a worktree";
  // "S" is skip-worktree, a small letter assume-unchanged. Files a sparse checkout leaves out are not there. A name that
  // is not UTF-8 holds U+FFFD here and can't be looked up, so such a file counts as there.
  const hidden = files.filter((f) => /^[Sa-z] /.test(f)).map((f) => f.slice(f.indexOf("\t") + 1)).filter((f) => f.includes("\ufffd") || fs.existsSync(path.join(dir, f)));
  return hidden.length ? `Git does not show changes in ${hidden.length} file${hidden.length === 1 ? "" : "s"} (skip-worktree or assume-unchanged): ${hidden[0]}` : null;
}

/**
 * Why to keep a worktree that `cleanupReasons` lets go, from a look into its folder, and the links in it. Git asks
 * nothing about an ignored folder, and deletes a locked or unsaved worktree in it with the rest. Reads only.
 */
export function insideReason(e: WtEntry, repo: RepoProfile, env: NodeJS.ProcessEnv, others: string[] = []): { reason: string | null; links: string[]; rebuilt: string[] } {
  const outside = placeReason(e, repo, env, others) ?? indexReason(e.path, env);
  if (outside) return { reason: outside, links: [], rebuilt: [] };
  const found = findLinks(e.path, { env });
  if (found.error) return { reason: found.error.startsWith("can't be read") ? found.error : `could not scan for links: ${found.error}`, links: [], rebuilt: [] };
  const twins = found.twins.length ? `names that differ only in upper and lower case, so Git sees one of them only: ${found.twins.slice(0, 3).join(", ")}` : null;
  const held = holdsRepos(found.repos) ?? twins;
  return { ...(held ? { reason: held, rebuilt: [] } : unsavedReason(repo, e, found.links, LONG_NAMES, env)), links: found.links };
}

/**
 * Whether Git's answers are about this folder and it is this repository's own: else what Git calls clean is another
 * folder. And whether Git lists a worktree inside it, also one whose `.git` file is gone (`others`: from other clones).
 */
function placeReason(e: WtEntry, repo: RepoProfile, env: NodeJS.ProcessEnv, others: string[]): string | null {
  const real = (dir: string) => fs.realpathSync.native(dir);
  try {
    if (isLinkedFolder(e.path)) return "the worktree's folder is itself a link";
    const [top, common] = (gitOut(e.path, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], env) ?? "").split(/\r?\n/);
    const own = gitOut(repo.base, ["rev-parse", "--path-format=absolute", "--git-common-dir"], env);
    if (!top || !common || !own) return "git state unreadable";
    if (!samePath(real(top), real(e.path))) return `Git's answers are about another folder: ${top}`;
    if (!samePath(real(common), real(own))) return `its .git file belongs to another repository: ${common}`;
  } catch (error) {
    return `can't be read: the worktree's folder (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`;
  }
  const listed = worktreeList(repo.base, env);
  if (!listed?.length) return "Git could not list its worktrees";
  // An old entry of Git can lead to the folder of a newer one through a link: its lock, branch and commit are not this folder's.
  const same = listed.filter((p) => samePath(p.path, e.path));
  if (same.length > 1) return `Git lists this folder more than once: ${same.map((p) => p.listed).join(", ")}`;
  const inner = [...listed.map((p) => p.path), ...others].filter((p) => mayHold(e.path, p))
    .map((p) => (isUnder(p, e.path) ? path.relative(e.path, p) : p).split(path.sep).join("/"));
  return holdsRepos([...new Set(inner)].sort());
}

/** The last question to Git before cleanup touches a folder: why to keep it after all, or null. */
function changedSince(c: Ctx, e: WtEntry, base: string): string | null {
  const env = c.env;
  const used = inUseReason(c, e.path);
  if (used) return used;
  const now = askGit(base, e.path, env);
  if (!now) return now === null ? "Git no longer lists it" : "Git could not list its worktrees";
  if (now.locked !== null) return now.locked ? `locked in Git since the check: ${now.locked}` : "locked in Git since the check, no reason given";
  if (now.head !== e.head || now.branch !== e.branch) return "its branch or commit changed since the check";
  // Git would keep it for a new file too, but only after its links are gone.
  const status = gitStatus(e.path, [...LONG_NAMES, "status", "--porcelain", "--untracked-files=normal"], env);
  return status.out === "" ? null : status.out === null ? "git state unreadable" : "new or changed files since the check";
}

/** The branch's commit on the remote now: "" when the remote has no such branch, null when it cannot say. */
function remoteHead(base: string, remote: string, branch: string | null, env: NodeJS.ProcessEnv): string | null {
  if (!branch) return null;
  const ref = `refs/heads/${branch}`;
  const r = git(base, ["ls-remote", remote, ref], env);
  if (r.code !== 0) return null;
  // The pattern also matches the end of longer names.
  return r.stdout.split(/\r?\n/).map((line) => line.split("\t")).find(([, name]) => name === ref)?.[0] ?? "";
}

/**
 * Whether GitHub says that the branch's pull request was merged into the base with exactly this commit as its last one. After a squash
 * merge that is the only proof: the base branch has the work, but not the commits.
 */
const mergedAsIs = (e: WtEntry): boolean => Boolean(e.branch && e.head) && e.pr?.state === "MERGED" && e.prIntoBase === true && e.pr.headRefOid === e.head;

/**
 * Why the local branch outlives its worktree, or null when it may go too: its commits are in the base branch, or its
 * pull request was merged as it is, and its log is not the last to know a commit. What `git branch -d` goes by is no
 * proof: the last fetched state of the remote branch, which can be long gone (`onRemote` is what the remote says now).
 */
function branchStays(e: WtEntry, repo: RepoProfile, onRemote: string | null, env: NodeJS.ProcessEnv): string | null {
  if (e.branch && isSharedBranch(repo, repo.base, e.branch, env)) return "it is the base branch, the default branch or a protected one";
  if (!e.branch) return null;
  if (e.mergedIntoBase || mergedAsIs(e)) return takenOffReason(repo.base, e.branch, `refs/remotes/${repo.remoteName}/${e.branch}`, onRemote, env);
  const pr = e.pr ? `PR #${e.pr.number} was ${e.pr.state === "CLOSED" ? "closed without a merge" : "merged with another last commit"}, but ` : "";
  return `${pr}the branch's own commits are not in ${repo.baseRef}`;
}

/** Deletes a branch whose pull request was merged as it is, only while it still points to that commit. Null when done, else why not. */
function deleteMerged(base: string, branch: string, head: string, env: NodeJS.ProcessEnv): string | null {
  const listed = worktreeList(base, env);
  if (!listed || listed.some((p) => p.branch === branch)) return listed ? "another worktree uses it" : "Git could not list its worktrees";
  if (git(base, ["update-ref", "-d", `refs/heads/${branch}`, head], env).code !== 0) return "it no longer points to that commit";
  git(base, ["config", "--local", "--remove-section", `branch.${branch}`], env); // its upstream setting; often there is none
  return null;
}

export function recoverCleanup(target: string, yes: boolean, opts: WtOptions = {}): Promise<RecoveryResult> {
  return recoverResidual(context(opts), target, yes);
}

export function cleanup(args: CleanupArgs = {}, opts: WtOptions = {}): CleanupResult {
  const c = context(opts);
  const minAgeDays = args.minAgeDays ?? c.profiles.defaults.cleanupMinAgeDays;
  const dryRun = !args.yes;
  const skipped: CleanupResult["skipped"] = [];
  const onSkip = (name: string, reason: string) => {
    skipped.push({ name, reason });
    c.log(`skipped ${name} (${reason})`);
  };
  const entries = listWith(c, { all: args.all, onSkip }).filter((e) => e.kind !== "base");
  const others = entries.filter((e) => e.kind !== "unknown").map((e) => e.path);
  const result: CleanupResult = { dryRun, minAgeDays, removable: [], attention: [], skipped };
  for (const e of entries) {
    const reasons = cleanupReasons(e, minAgeDays, c.now());
    if (reasons.length) {
      const cutOff = cutOffReason(c, e.path);
      result.attention.push({ entry: e, reasons: cutOff ? [...reasons, cutOff] : reasons });
      continue;
    }
    const repo = findRepo(c.profiles, e.repo);
    // Asked in the dry run too, so that both list the same. Links (ignored and untracked included) are removed as links
    // before Git removes the worktree: Git for Windows follows them.
    const found = insideReason(e, repo, c.env, others);
    const keep = found.reason ?? inUseReason(c, e.path);
    if (keep) {
      result.attention.push({ entry: e, reasons: [keep] });
      continue;
    }
    const onRemote = remoteHead(repo.base, repo.remoteName, e.branch, c.env);
    const ledger: LedgerLine = {
      time: c.now().toISOString(),
      repo: e.repo,
      path: e.path,
      branch: e.branch,
      head: e.head,
      remoteBranchExists: onRemote === null ? null : onRemote !== "",
      pr: e.pr ? e.pr.url : null,
      reason: e.mergedIntoBase ? `merged into ${repo.baseRef}` : `PR ${e.pr?.state.toLowerCase()}`,
      undo: e.head ? `git -C ${quotePath(repo.base)} worktree add ${quotePath(e.path)} ${e.head}` : "(no head recorded)",
    };
    const removal: Removal = { entry: e, ledger, removed: false, notes: [] };
    result.removable.push(removal);
    if (found.links.length) removal.notes.push(`${dryRun ? "will remove" : "removes"} ${found.links.length} link${found.links.length === 1 ? "" : "s"} as links, never following them: ${found.links.slice(0, 5).join(", ")}${found.links.length > 5 ? ", ..." : ""}`);
    if (found.rebuilt.length) removal.notes.push(`${dryRun ? "will delete" : "deletes"} ${found.rebuilt.length} ignored folder${found.rebuilt.length === 1 ? "" : "s"} that tools can fill again: ${found.rebuilt.map((rel) => folderNote(e.path, rel)).join(", ")}`);
    let stays = branchStays(e, repo, onRemote, c.env);
    const proven = mergedAsIs(e) && !e.mergedIntoBase ? `PR #${e.pr!.number} was merged with exactly this commit. To bring it back: git -C ${quotePath(repo.base)} branch ${e.branch} ${e.head}` : null;
    if (stays && dryRun) removal.notes.push(`will keep the local branch ${e.branch}: ${stays}`);
    if (proven && !stays && dryRun) removal.notes.push(`will delete local branch ${e.branch} (head ${e.head?.slice(0, 12)}): ${proven}`);
    if (dryRun) continue;

    // Ledger line first (rule L1), then the removal.
    appendLedger(c.home, ledger);
    c.log(`ledger: ${JSON.stringify(ledger)}`);
    let evidence: ReturnType<typeof prepareResidual> | undefined;
    let noRecovery = "it is outside the worktree root";
    if (process.platform === "win32") {
      if (anotherRun(c, e.path)) {
        removal.notes.push("kept: another cleanup is working on it right now");
        continue;
      }
    }
    if (process.platform === "win32" && e.kind === "wt") {
      try {
        evidence = prepareResidual(c, repo, e, found.links);
      } catch (error) {
        noRecovery = (error as Error).message;
      }
    }
    // Last step before Git removes the worktree: scan again, ask Git again, then remove every link as a link (also when
    // the first scan found none). Nothing in the folder is touched before Git's answer, and it is asked again after the last link.
    const gone = removeLinks(e.path, { env: c.env, before: () => changedSince(c, e, repo.base) ?? insideReason(e, repo, c.env, others).reason });
    const attempt = evidence?.attempt;
    if (!gone.ok) {
      if (attempt) clearResidualEvidence(c, e.path, attempt);
      if (!fs.existsSync(e.path)) {
        removal.notes.push("already gone: another run removed it");
        continue;
      }
      const without = gone.stopped && gone.removed.length ? ` (${gone.removed.length} link${gone.removed.length === 1 ? " is" : "s are"} already removed: ${gone.removed.slice(0, 5).join(", ")})` : "";
      removal.notes.push(gone.stopped ? `kept: ${gone.stopped}${without}` : `kept: could not remove every link without following it (${gone.problems.join("; ")})`);
      continue;
    }
    // From here a run that is cut off can leave half a folder that Git still lists: the evidence says so.
    if (evidence) {
      try {
        markRemoving(c, evidence);
      } catch (error) {
        evidence = undefined;
        noRecovery = (error as Error).message;
      }
    }
    // An ignored file is the one thing Git deletes without a word, so it is looked for once more right before Git starts.
    const late = ignoredFiles(repo, e.path, [], LONG_NAMES, c.env).reason;
    if (late) {
      if (attempt) clearResidualEvidence(c, e.path, attempt);
      removal.notes.push(`kept: ${late}${gone.removed.length ? ` (its links are already removed: ${gone.removed.slice(0, 5).join(", ")})` : ""}`);
      continue;
    }
    if (gone.removed.length && !found.links.length) removal.notes.push(`removed ${gone.removed.length} link${gone.removed.length === 1 ? "" : "s"} that appeared after the scan: ${gone.removed.slice(0, 5).join(", ")}`);
    // Git looks for new files itself, also where the user's settings hide them.
    const rm = git(repo.base, [...LONG_NAMES, "-c", "status.showUntrackedFiles=normal", "worktree", "remove", e.path], { ...c.env, LC_ALL: "C" });
    // Git takes the worktree off its list even when it could not delete every file.
    let deregistered = askGit(repo.base, e.path, c.env) === null;
    const residual = fs.existsSync(e.path);
    if (evidence) {
      try {
        deregistered = recordRemovalOutcome(c, repo, evidence);
        noRecovery = "";
      } catch (error) {
        noRecovery = (error as Error).message;
      }
    }
    // Git was stopped while it deleted files, and still lists the worktree: the saved list can finish that. A refusal
    // ("use --force") comes before the first file: what was saved must not outlive it.
    const halfway = evidence && !deregistered && residual && !/--force|remove -f/.test(rm.stderr) && someGone(evidence);
    if (evidence && !halfway && !deregistered && fs.existsSync(path.join(e.path, ".git"))) clearResidualEvidence(c, e.path, evidence.attempt);
    const said = tail(rm.stderr, 3).replace(/\s+/g, " ").trim();
    const failed = rm.code === 0 ? "" : said ? `git worktree remove failed: ${said}. ` : "git worktree remove failed and gave no reason. ";
    if (residual && deregistered) removal.notes.push(`${failed}${leftoverNote(c, e.path, noRecovery)}`);
    else if (halfway) removal.notes.push(`${failed}Git was stopped halfway, so files are missing from the worktree: ${cutOffReason(c, e.path) ?? "look at it before you delete it"}`);
    else if (failed) removal.notes.push(`${failed}The worktree is kept.`);
    // Keep the branch and normal remove record on failed or partial removal.
    if (!deregistered || residual) {
      continue;
    }
    removal.removed = true;
    stays ??= branchStays(e, repo, onRemote, c.env); // a commit can have been made and taken off since
    if (stays) removal.notes.push(`kept the local branch ${e.branch} (head ${e.head?.slice(0, 12)}): ${stays}`);
    else if (proven) {
      const why = deleteMerged(repo.base, e.branch!, e.head!, c.env);
      removal.notes.push(why ? `kept the local branch ${e.branch}: ${why}` : `deleted local branch ${e.branch} (head ${e.head?.slice(0, 12)}): ${proven}`);
    } else if (e.branch) {
      const del = git(repo.base, ["branch", "-d", e.branch], c.env);
      removal.notes.push(del.code === 0 ? `deleted local branch ${e.branch} (head ${e.head?.slice(0, 12)})` : `kept local branch ${e.branch} (git branch -d refused)`);
    }
    appendRecord(c.home, { event: "remove", at: c.now().toISOString(), repo: e.repo, path: e.path });
  }
  return result;
}

export { ProfileError };
