// Recovery is a separate, explicit cleanup of one Windows directory. Git's
// removal attempt is the only source of evidence that can authorize it.
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { presenceDir, presenceState, stateDirOf, writeFileAtomic } from "./core.ts";
import { z } from "zod";
import { git, gitOut } from "./exec.ts";
import { mayHold, maySame, normPath, placeOf, samePath, type RepoProfile } from "./profiles.ts";
import { psQuote, quotePath, shQuote } from "./provider.ts";
import { appendRecord, callerSession } from "./records.ts";
import { unfinished } from "./unsaved.ts";
import type { Ctx, WtEntry } from "./wt.ts";

// A worktree with its packages installed has tens of thousands of entries. ResidualTree.cs has the same limit.
const MAX_ENTRIES = 100_000;
const MAX_DEPTH = 64;
/** `file`: the 128-bit file ID, on ReFS only. */
const entrySchema = z.object({ name: z.string(), directory: z.boolean(), identity: z.string(), file: z.string().optional() });
const evidenceSchema = z.object({
  version: z.literal(1),
  attempt: z.string().uuid(),
  // removing: Git was about to start. When it stays so, the run was cut off, and Git may still list the worktree.
  state: z.enum(["prepared", "removing", "deregistered"]),
  /** The worktree's commit; missing in evidence of an older version. */
  head: z.string().optional(),
  /** Its branch, null without one; for the texts only. Missing in evidence of an older version, like `pid`. */
  branch: z.string().nullable().optional(),
  /** The process that saved this. */
  pid: z.number().optional(),
  target: z.string(),
  root: z.string(),
  repo: z.string(),
  common: z.string(),
  commonIdentity: z.string(),
  admin: z.string(),
  entries: z.array(entrySchema).min(1).max(MAX_ENTRIES),
});
type Evidence = z.infer<typeof evidenceSchema>;
type Entry = z.infer<typeof entrySchema>;

type RecoveryStatus = "ready" | "removed" | "absent" | "refused";
export interface RecoveryResult {
  path: string;
  dryRun: boolean;
  status: RecoveryStatus;
  message: string;
}

function evidenceFile(c: Ctx, target: string): string {
  const key = createHash("sha256").update(normPath(target)).digest("hex");
  return path.join(stateDirOf(c.home), "wt", "residual", key + ".json");
}

function stat(file: string) {
  try {
    return fs.lstatSync(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** A name for a message, on one line. */
const shown = (name: string) => name.replace(/\\/g, "/").replace(/[\x00-\x1f\x7f]/g, " ") || "the folder itself";

function under(child: string, parent: string): boolean {
  return normPath(child).startsWith(normPath(parent) + "/");
}

function canonicalDirectory(dir: string): string {
  const info = stat(dir);
  const real = info?.isDirectory() ? fs.realpathSync.native(dir) : null;
  if (!real || !samePath(real, dir)) {
    throw new Error("the folder is a link or is reached through one, or its path is not written as on the disk");
  }
  return real;
}

function scope(c: Ctx, target: string): string {
  const root = path.resolve(c.profiles.defaults.wtRoot);
  if (!under(target, root)) throw new Error("the folder is outside the worktree root");
  for (const repo of c.profiles.repos) {
    for (const configured of [repo.base, ...repo.protected]) {
      stat(configured); // one that may not be looked at stops here
      if (maySame(configured, target) || mayHold(configured, target) || mayHold(target, configured)) {
        throw new Error("the folder holds a base or protected checkout, or lies in one");
      }
    }
  }
  return canonicalDirectory(root);
}

function gitDirectory(c: Ctx, cwd: string, flag: "--git-common-dir" | "--git-dir"): string {
  const dir = gitOut(cwd, ["rev-parse", "--path-format=absolute", flag], c.env);
  if (!dir || !path.isAbsolute(dir)) throw new Error("Git can't say which repository the folder belongs to");
  return fs.realpathSync.native(dir);
}

function registrations(c: Ctx, repo: RepoProfile): string[] {
  const listed = git(repo.base, ["worktree", "list", "--porcelain", "-z"], c.env);
  const paths = listed.stdout.split("\0").filter((field) => field.startsWith("worktree ")).map((field) => field.slice(9));
  if (listed.code !== 0 || !paths.length || paths.some((dir) => !path.isAbsolute(dir))) {
    throw new Error("Git could not list its worktrees");
  }
  return paths;
}

function isRegistered(c: Ctx, repo: RepoProfile, target: string): boolean {
  return registrations(c, repo).some((dir) => maySame(dir, target));
}

/** `shared`: a file with several names, or read-only. Its change time and link count change without anyone editing it. */
function identity(info: fs.BigIntStats, shared: boolean): string {
  if (info.ino === 0n || info.birthtimeNs <= 0n) throw new Error("this disk keeps no file numbers or creation times");
  const id = [info.dev, info.ino, info.birthtimeNs];
  // Git changes directory timestamps while removing children.
  if (!info.isDirectory()) id.push(info.size, info.mtimeNs);
  return [...id, ...(info.isDirectory() ? [] : [shared ? "*" : info.ctimeNs])].join(":");
}

/**
 * Every entry under `target`. Before Git's removal (`links` is the link scan) a link is left out: cleanup
 * unlinks it, and it must be absent during recovery. Later (`previous`) any link is refused.
 */
function inventory(target: string, { links, previous }: { links?: string[]; previous?: Map<string, Entry> }): Entry[] {
  const skip = new Set(links);
  const entries: Entry[] = [];
  const seen = new Set<string>();
  function visit(file: string, depth: number): void {
    if (depth > MAX_DEPTH || entries.length >= MAX_ENTRIES) throw new Error(`the folder has more than ${MAX_ENTRIES} entries or ${MAX_DEPTH} levels`);
    const info = stat(file);
    const name = path.relative(target, file);
    if (links && (info?.isSymbolicLink() || skip.has(name.replace(/\\/g, "/")))) return;
    if (!info || (!info.isDirectory() && !info.isFile()) || !samePath(fs.realpathSync.native(file), file)) {
      throw new Error(`it holds a link or a special file: ${shown(name)}`);
    }
    const shared = info.isFile() && (previous ? previous.get(name)?.identity.endsWith(":*") === true : info.nlink > 1n || !(info.mode & 0o200n));
    if (info.isFile() && info.nlink !== 1n && !shared) throw new Error(`a file got another name since the cleanup: ${shown(name)}`);
    const key = normPath(file);
    if (seen.has(key)) throw new Error(`two names differ only in upper and lower case: ${shown(name)}`);
    seen.add(key);
    entries.push({ name, directory: info.isDirectory(), identity: identity(info, shared) });
    if (info.isDirectory()) {
      const dir = fs.opendirSync(file);
      try {
        for (let child = dir.readSync(); child; child = dir.readSync()) {
          visit(path.join(file, child.name), depth + 1);
        }
      } finally {
        dir.closeSync();
      }
    }
  }
  visit(target, 0);
  return entries;
}

/** The Windows helper: its executable, arguments and a bare environment. Windows forbids script files by default: this one is the pack's own. */
export function helper(): { host: string; args: string[]; options: SpawnOptions } {
  const { SystemRoot, TEMP, TMP } = process.env;
  if (!SystemRoot || !path.isAbsolute(SystemRoot)) throw new Error("Windows PowerShell was not found");
  const system = path.join(SystemRoot, "System32");
  return {
    host: path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", fileURLToPath(new URL("./windows/remove-residual.ps1", import.meta.url))],
    options: { cwd: system, windowsHide: true, timeout: 300_000, env: { SystemRoot, WINDIR: SystemRoot, TEMP, TMP, Path: system } },
  };
}

/** The helper's own refusal in plain words. Only its short messages are shown. */
function refusal(text: string): string {
  const said = text.trim();
  if (!/^[a-zA-Z0-9 (),-]{1,100}$/.test(said)) return "Windows PowerShell could not run the delete step, or it was stopped";
  if (/Win32 32\b/.test(said)) return "a program has the folder or a file in it open: close it, then try again";
  if (/Win32 5\b/.test(said)) return "Windows does not give the rights to a file in it";
  if (/identity|file ID|link count|directory entry|inventory changed/.test(said)) return "a file or folder in it is new or changed since the cleanup";
  return `Windows refused it: ${said}`;
}

/** Volumes known to be NTFS: there the 64-bit file ID in each identity is enough. */
const ntfs = new Set<bigint>();

/** Adds the 128-bit file ID to every entry on ReFS, and refuses a volume the recovery cannot work on. */
function addFileIds(root: string, target: string, entries: Entry[]): void {
  const volume = stat(target)!.dev;
  if (ntfs.has(volume)) return;
  const { host, args, options } = helper();
  const r = spawnSync(host, args, { ...options, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, input: JSON.stringify({ root, target, identify: true, entries }) + "\n" });
  const [system, ...ids] = String(r.stdout ?? "").trim().split(/\r?\n/);
  if (r.status !== 0 || (system !== "NTFS" && (system !== "ReFS" || ids.length !== entries.length || !ids.every((id) => /^[0-9a-f]{32}$/.test(id))))) {
    throw new Error(refusal(String(r.stderr ?? "")));
  }
  if (system === "NTFS") ntfs.add(volume);
  else entries.forEach((entry, i) => { entry.file = ids[i]; });
}

export function prepareResidual(c: Ctx, repo: RepoProfile, e: WtEntry, links: string[]): Evidence {
  const root = scope(c, e.path);
  const target = canonicalDirectory(e.path);
  const common = gitDirectory(c, repo.base, "--git-common-dir");
  const admin = gitDirectory(c, target, "--git-dir");
  if (!samePath(gitDirectory(c, target, "--git-common-dir"), common) ||
      !samePath(path.dirname(admin), path.join(common, "worktrees")) ||
      !isRegistered(c, repo, target) ||
      !e.head || e.head !== gitOut(target, ["rev-parse", "--verify", "HEAD"], c.env) ||
      !samePath(path.resolve(admin, fs.readFileSync(path.join(admin, "gitdir"), "utf8").trim()), path.join(target, ".git"))) {
    throw new Error("Git does not confirm that the folder belongs to this repository");
  }
  const evidence: Evidence = {
    version: 1, attempt: randomUUID(), state: "prepared", target, root, repo: repo.name,
    common, commonIdentity: identity(fs.lstatSync(common, { bigint: true }), false), admin, head: e.head, branch: e.branch, pid: process.pid,
    entries: inventory(target, { links }),
  };
  addFileIds(root, target, evidence.entries);
  writeFileAtomic(evidenceFile(c, target), JSON.stringify(evidence));
  return evidence;
}

/** Right before Git's removal, after the last check. */
export function markRemoving(c: Ctx, evidence: Evidence): void {
  evidence.state = "removing";
  writeFileAtomic(evidenceFile(c, evidence.target), JSON.stringify(evidence));
}

/** Whether anything that was there before Git's removal is gone. */
export const someGone = (evidence: Evidence): boolean => evidence.entries.some((entry) => !stat(path.join(evidence.target, entry.name)));

const homeFlag = (c: Ctx) => (c.env.DODD_HOME && samePath(c.env.DODD_HOME, c.home) ? "" : ` --home ${quotePath(c.home)}`);
const recoverCommand = (c: Ctx, target: string) => `dodd wt cleanup --recover ${quotePath(target)}${homeFlag(c)}`;
/** Before the command: without --yes it only shows what would go. */
const TWICE = "This command shows what would go. Add --yes to delete it: ";

/** For a folder cleanup keeps: that an earlier removal left it half deleted, with the command that finishes it; else null. */
export function cutOffReason(c: Ctx, target: string): string | null {
  if (process.platform !== "win32") return null;
  try {
    if (!stat(target)) return null;
    const state = readEvidence(c, target)?.state;
    return state === "removing" || state === "deregistered" ? `an earlier removal was cut off. ${TWICE}${recoverCommand(c, target)}` : null;
  } catch {
    return null; // evidence that cannot be read recovers nothing
  }
}

/** Deletes what a cleanup saved for this folder. With `attempt` only that run's own: another run may still need its list. */
export function clearResidualEvidence(c: Ctx, target: string, attempt?: string): void {
  if (attempt) {
    try {
      if (readEvidence(c, target)?.attempt !== attempt) return;
    } catch {
      return; // not readable as this run's own
    }
  }
  fs.rmSync(evidenceFile(c, target), { force: true });
}

/** Whether another cleanup is at work on this folder: its process runs, and it saved its list within the last hour. */
export function anotherRun(c: Ctx, target: string): boolean {
  try {
    const pid = readEvidence(c, target)?.pid;
    if (!pid || pid === process.pid || Date.now() - fs.statSync(evidenceFile(c, target)).mtimeMs > 3_600_000) return false;
    process.kill(pid, 0); // asks only whether it runs
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function recordRemovalOutcome(c: Ctx, repo: RepoProfile, evidence: Evidence): boolean {
  if (isRegistered(c, repo, evidence.target) || stat(evidence.admin)) return false;
  const file = evidenceFile(c, evidence.target);
  if (readEvidence(c, evidence.target)?.attempt !== evidence.attempt) throw new Error("another cleanup worked on the same folder");
  if (stat(evidence.target)) {
    // Git makes a file writable before it deletes it. On ReFS that changes the change time, also when the file
    // stays: take the new one where everything else is as before, so that later changes still show.
    for (const entry of evidence.entries) {
      if (!entry.file || entry.directory || entry.identity.endsWith(":*")) continue;
      const info = stat(path.join(evidence.target, entry.name));
      if (info?.isFile() && identity(info, true) === entry.identity.replace(/[^:]+$/, "*")) entry.identity = identity(info, false);
    }
    writeFileAtomic(file, JSON.stringify({ ...evidence, state: "deregistered" }));
  } else {
    fs.unlinkSync(file);
  }
  return true;
}

/**
 * For the user, when Git took a worktree off its list and left files: what stayed, and one command
 * that works here. `noRecovery`: why `--recover` has no evidence to work with, "" when it has.
 */
export function leftoverNote(c: Ctx, target: string, noRecovery: string): string {
  let files = 0;
  let first = "";
  const walk = (dir: string) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* no rights to read it: Git's error names it */ }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (!files++) first = path.relative(target, file).replace(/\\/g, "/").replace(/[\x00-\x1f\x7f]/g, " ");
    }
  };
  walk(target);
  const stayed = files ? `${files} file${files === 1 ? "" : "s"} stayed in ${target}, the first is ${first}` : `empty folders stayed in ${target}`;
  const windows = process.platform === "win32";
  const why = windows ? noRecovery : "it is for Windows";
  // Only cmd's rd takes long names without following a link. It gets the path from a variable, which it opens last
  // (/v:on), so nothing in the path means anything to it: no %NAME%, no "&".
  const rd = `$env:WT_LEFT = ${psQuote(path.toNamespacedPath(target))}; cmd /v:on /c 'rd /s /q "!WT_LEFT!"'`;
  const next = !why
    ? `. ${TWICE}${recoverCommand(c, target)}`
    : `, then delete the folder by hand (cleanup --recover cannot: ${why})${windows ? `, in PowerShell: ${rd}` : `: rm -rf -- ${shQuote(target)}`}`;
  return `Git no longer lists the worktree, but ${stayed}. Close the programs that use it, or get the rights to it${next}`;
}

function readEvidence(c: Ctx, target: string): Evidence | null {
  const file = evidenceFile(c, target);
  const info = stat(file);
  if (!info) return null;
  if (!info.isFile() || info.size > 64_000_000n) throw new Error("the file list that cleanup saved can't be read");
  return evidenceSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
}

/**
 * A removal that was cut off while Git deleted the files: Git deletes its own entry last, so it still lists the
 * worktree. Nothing in that entry may have changed since the checks: no lock, the same commit, nothing staged,
 * nothing unfinished. The files themselves are proven by the inventory.
 */
function assertCutOff(c: Ctx, evidence: Evidence, repo: RepoProfile): void {
  const listed = git(repo.base, ["worktree", "list", "--porcelain", "-z"], c.env);
  const entry = listed.code !== 0 ? undefined : listed.stdout.split("\0\0").map((text) => text.split("\0"))
    .find(([first]) => first?.startsWith("worktree ") && samePath(placeOf(first.slice(9)), evidence.target));
  if (!entry || entry.some((field) => /^locked(?: |$)/.test(field)) || stat(path.join(evidence.admin, "locked"))) {
    throw new Error("Git has locked the worktree, or does not list it as before");
  }
  const own = ["--git-dir", evidence.admin, "--work-tree", evidence.target];
  if (!evidence.head || gitOut(repo.base, [...own, "rev-parse", "--verify", "HEAD"], c.env) !== evidence.head) throw new Error("the worktree's commit changed since the removal");
  if (git(repo.base, [...own, "diff-index", "--cached", "--quiet", evidence.head], c.env).code !== 0) throw new Error("the worktree has staged changes");
  const open = unfinished(evidence.admin);
  if (open) throw new Error(open);
}

/** Git no longer knows the worktree, or a removal of it was cut off. Returns whether Git still lists it. */
function assertRemoval(c: Ctx, evidence: Evidence, repo: RepoProfile): boolean {
  assertSameRepository(c, evidence, repo);
  const listed = isRegistered(c, repo, evidence.target) || stat(evidence.admin) !== null;
  if (!listed) return false;
  if (evidence.state !== "removing") throw new Error("Git still lists it as a worktree");
  assertCutOff(c, evidence, repo);
  return true;
}

function assertSameRepository(c: Ctx, evidence: Evidence, repo: RepoProfile): void {
  const common = gitDirectory(c, repo.base, "--git-common-dir");
  if (!samePath(common, evidence.common) || !samePath(path.dirname(evidence.admin), path.join(common, "worktrees")) ||
      identity(fs.lstatSync(common, { bigint: true }), false) !== evidence.commonIdentity) {
    throw new Error("the repository in the profile is not the one that cleanup worked in");
  }
}

function assertIdle(c: Pick<Ctx, "home" | "now" | "env">, target: string): void {
  const overlaps = (dir: string) => {
    stat(dir); // one that may not be looked at stops here
    return maySame(dir, target) || mayHold(target, dir);
  };
  if (overlaps(process.cwd())) throw new Error("this command runs in it: run it from another folder");
  const dir = presenceDir(stateDirOf(c.home));
  if (!stat(dir)) return;
  const caller = callerSession(c.env).session;
  for (const name of fs.readdirSync(dir).filter((name) => name.endsWith(".json"))) {
    // Read only. The regular presence listing can prune stale records.
    let rec;
    let written: string;
    try {
      rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      written = fs.statSync(path.join(dir, name)).mtime.toISOString();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // its session has just ended
      throw new Error(`can't tell whether a session is using it: ${path.join(dir, name)} can't be read`);
    }
    // Without a usable time, the one when the record was written counts.
    const live = (lastSeen: unknown) => {
      const state = presenceState({ ...rec, lastSeen: Number.isFinite(Date.parse(String(lastSeen))) ? String(lastSeen) : written }, c.now().getTime());
      return state === "working" || state === "idle";
    };
    if (typeof rec?.worktree === "string" && live(rec.lastSeen) && overlaps(rec.worktree)) throw new Error("a live session is using it");
    // A session that stays in the workspace and works with `git -C`: the core notes what it pushed or landed, and when. The one
    // that asks for this cleanup knows that itself.
    if (!Array.isArray(rec?.targets) || (caller !== null && rec.session === caller)) continue;
    for (const pushed of rec.targets) {
      if (typeof pushed?.worktree === "string" && live(pushed.at) && overlaps(pushed.worktree)) throw new Error("a live session pushed or landed it in the last two hours");
    }
  }
}

/** Why a worktree is in use, or null. A session that waits for an answer counts, too, until the core calls its record stale. A program that is no agent session is not seen. */
export function inUseReason(c: Pick<Ctx, "home" | "now" | "env">, target: string): string | null {
  try {
    assertIdle(c, target);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

function verifiedInventory(target: string, evidence: Evidence): Entry[] {
  const previous = new Map(evidence.entries.map((entry) => [entry.name, entry]));
  if (previous.size !== evidence.entries.length) throw new Error("the file list that cleanup saved is damaged");
  const entries = inventory(target, { previous });
  for (const entry of entries) {
    const before = previous.get(entry.name);
    if (!before || entry.directory !== before.directory || entry.identity !== before.identity) {
      throw new Error(`new or changed since the cleanup: ${shown(entry.name)}`);
    }
    entry.file = before.file;
  }
  return entries;
}

async function removePinned(root: string, target: string, entries: Entry[], confirm: () => void): Promise<void> {
  const { host, args, options } = helper();
  const child = spawn(host, args, { ...options, stdio: "pipe" });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  child.on("error", () => {}); // A failed spawn also closes, without the acknowledgements.
  child.stdin.on("error", () => {}); // The verifier can refuse before it reads stdin.
  let reason = "";
  child.stderr.setEncoding("utf8").on("data", (s: string) => { reason = (reason + s).slice(-256); });
  const lines = createInterface({ input: child.stdout });
  let pinned = false;
  let removed = false;
  try {
    child.stdin.write(JSON.stringify({ root, target, entries }) + "\n");
    for await (const line of lines) {
      if (!pinned && line === "pinned") {
        confirm();
        pinned = true;
        child.stdin.end("apply\n");
      } else if (pinned && !removed && line === "removed") {
        removed = true;
      } else {
        throw new Error("the Windows delete step answered something unexpected");
      }
    }
    if (await closed !== 0 || !removed) {
      throw new Error(refusal(reason));
    }
  } finally {
    lines.close();
    if (!removed && child.exitCode === null) child.kill();
    await closed;
  }
}

export async function recoverResidual(c: Ctx, requested: string, yes: boolean): Promise<RecoveryResult> {
  const target = path.resolve(requested);
  const result = (status: RecoveryStatus, message: string): RecoveryResult => ({ path: target, dryRun: !yes, status, message });
  try {
    if (process.platform !== "win32") throw new Error("--recover works on Windows only");
    const root = scope(c, target);
    canonicalDirectory(path.dirname(target));
    if (!stat(target)) return result("absent", "the folder is already gone");
    canonicalDirectory(target);
    const evidence = readEvidence(c, target);
    if (!evidence || evidence.state === "prepared") throw new Error("no cleanup has started to delete this folder, so nothing shows which files belong to it. If you don't need it, delete it by hand");
    const repo = c.profiles.repos.find((candidate) => candidate.name === evidence.repo && candidate.worktrees);
    if (!repo || !samePath(evidence.target, target) || !samePath(evidence.root, root)) throw new Error("the profile or the worktree root changed since the cleanup");
    const listed = assertRemoval(c, evidence, repo);
    assertIdle(c, target);
    const entries = verifiedInventory(evidence.target, evidence);
    if (listed && entries.length === evidence.entries.length) throw new Error("nothing is missing from the worktree: run cleanup again");
    const files = entries.filter((entry) => !entry.directory).length;
    const what = `the folder and the ${files} file${files === 1 ? "" : "s"} left in it`;
    const branch = evidence.branch ? `The branch ${evidence.branch} stays.` : evidence.branch === null ? "It had no branch." : "Its branch stays.";
    if (!yes) return result("ready", `with --yes this deletes ${what}. Every file is as the cleanup left it. ${branch}`);
    await removePinned(root, evidence.target, entries, () => {
      if (assertRemoval(c, evidence, repo) !== listed) throw new Error("Git's list of worktrees changed during recovery");
      assertIdle(c, target);
      if (JSON.stringify(readEvidence(c, target)) !== JSON.stringify(evidence)) throw new Error("another cleanup worked on the same folder");
    });
    if (stat(target)) throw new Error("the folder is still there");
    clearResidualEvidence(c, target, evidence.attempt);
    appendRecord(c.home, { event: "remove", at: c.now().toISOString(), repo: repo.name, path: target });
    // Git ends its own entry: with the folder gone it has nothing left to delete, and it still refuses a locked one.
    if (listed && git(repo.base, ["worktree", "remove", target], c.env).code !== 0) return result("removed", `deleted ${what}. ${branch} Git still lists the worktree: git worktree prune`);
    return result("removed", `deleted ${what}. ${branch}`);
  } catch (error) {
    return result("refused", (error as Error).message);
  }
}
