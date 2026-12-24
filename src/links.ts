// Links inside a worktree that `git worktree remove` must never follow.
//
// Git for Windows 2.46 (and others) recurses through an ignored junction or symlink
// inside a worktree and deletes what it points to. `wt cleanup` therefore finds every
// link in the worktree itself (ignored and untracked included) and removes each one as
// a link, never following it, right before it asks Git to remove the worktree. A
// worktree whose links cannot all be removed this way is kept.
//
// Which entries count as links: a directory entry that `readdir` reports as a link, or
// that `lstat` does. They differ for a Windows junction or mount point whose target is a
// volume path (`\\?\Volume{GUID}\...`): `lstat` shows a plain folder, `readdir` a link.
// Such an entry cannot be unlinked (EPERM); `rmdir` removes only the junction itself, and
// refuses a real folder that has content, so a mistake keeps the worktree instead of
// deleting anything.
//
// Remaining window: a link created while Git itself is deleting the worktree, after the
// final scan, is followed by Git. No file-system call here can close that.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface LinkScan {
  /** Paths of the links found, relative to the worktree, with `/` separators. */
  links: string[];
  /** The links `lstat` shows as plain folders (volume junctions, mount points): removed with rmdir. */
  opaque: string[];
  /** Folders in the worktree that are a repository or a worktree of their own (they hold a `.git`, or are a bare repository). Git deletes them with it. */
  repos: string[];
  /** Windows: names in one folder that differ only in case. Git sees one of the files and says nothing about the other. */
  twins: string[];
  /** Set when the worktree could not be scanned completely; the caller must keep it. */
  error?: string;
}

export interface ScanOptions {
  env?: NodeJS.ProcessEnv;
  /** For tests. */
  platform?: NodeJS.Platform;
}

/** Whether a path is itself a symlink or a junction `lstat` can see (never follows it). Throws when `lstat` cannot say. */
export function isLink(file: string): boolean {
  return fs.lstatSync(file).isSymbolicLink();
}

/** Whether a folder is a link, also one that `lstat` shows as a plain folder (see above). Throws when it can't be told. */
export function isLinkedFolder(dir: string): boolean {
  if (isLink(dir)) return true;
  const name = path.basename(dir).toLowerCase();
  return fs.readdirSync(path.dirname(dir), { withFileTypes: true }).some((ent) => ent.name.toLowerCase() === name && ent.isSymbolicLink());
}

/** Paths Git tracks as symlinks (mode 120000), relative to the worktree; null when Git cannot say. */
function trackedSymlinks(root: string, env?: NodeJS.ProcessEnv): Set<string> | null {
  const r = spawnSync("git", ["-C", root, "ls-files", "-s", "-z"], { env, encoding: "utf8", windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0 || typeof r.stdout !== "string") return null;
  const out = new Set<string>();
  for (const rec of r.stdout.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab > 0 && rec.startsWith("120000 ")) out.add(rec.slice(tab + 1));
  }
  return out;
}

/** Git's own test for a repository folder: HEAD, objects and refs. A bare repository has no `.git` that would name it. */
function isGitDirectory(entries: fs.Dirent[]): boolean {
  const names = new Set(entries.map((ent) => ent.name.toLowerCase()));
  return names.has("head") && names.has("objects") && names.has("refs");
}

/** Every symlink and junction under `root`, found without following any link. */
export function findLinks(root: string, opts: ScanOptions = {}): LinkScan {
  const links: string[] = [];
  const opaque: string[] = [];
  const repos: string[] = [];
  const twins: string[] = [];
  const windows = (opts.platform ?? process.platform) === "win32";
  const stack = [root];
  let dir = root;
  try {
    while (stack.length) {
      dir = stack.pop() as string;
      // A folder with read but no search rights can be listed, but nothing in it can be looked at.
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      if (path.basename(dir).toLowerCase() !== ".git" && isGitDirectory(entries)) repos.push(path.relative(root, dir).split(path.sep).join("/") || ".");
      const seen = new Set<string>();
      for (const ent of entries) {
        const file = path.join(dir, ent.name);
        const rel = path.relative(root, file).split(path.sep).join("/");
        if (windows && seen.has(ent.name.toLowerCase())) twins.push(rel);
        seen.add(ent.name.toLowerCase());
        if (dir !== root && ent.name.toLowerCase() === ".git") repos.push(path.posix.dirname(rel));
        if (ent.isSymbolicLink()) {
          links.push(rel);
          if (!isLink(file)) opaque.push(rel);
        } else if (ent.isDirectory()) {
          // readdir and lstat should agree; if they do not, the entry is a link.
          if (isLink(file)) links.push(rel);
          else stack.push(file);
        }
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const where = path.relative(root, dir).split(path.sep).join("/") || "the folder itself";
    return { links, opaque, repos, twins, error: code === "EACCES" || code === "EPERM" ? `can't be read: ${where} (${code})` : (error as Error).message };
  }
  links.sort();
  repos.sort();
  if (!links.length) return { links, opaque, repos, twins };
  // A symlink the repo commits is Git's own: it removes it as a link on every platform, and
  // unlinking it here would only make the worktree dirty. On Windows a committed symlink is
  // not handled (it needs core.symlinks and was never tested), so the worktree is kept.
  const tracked = trackedSymlinks(root, opts.env);
  if (tracked === null) return { links, opaque, repos, twins, error: "could not list the symlinks Git tracks" };
  const committed = links.filter((l) => tracked.has(l));
  if (windows && committed.length) {
    return { links, opaque, repos, twins, error: `contains a committed symlink on Windows (${committed.slice(0, 3).join(", ")}); remove it by hand` };
  }
  return { links: links.filter((l) => !tracked.has(l)), opaque: opaque.filter((l) => !tracked.has(l)), repos, twins };
}

/** Why a worktree with these repositories or worktrees inside is kept, or null when there are none. */
export function holdsRepos(repos: string[]): string | null {
  return repos.length ? `another repository or worktree lies inside: ${repos.slice(0, 3).join(", ")}${repos.length > 3 ? `, and ${repos.length - 3} more` : ""}` : null;
}

export interface RemoveOptions extends ScanOptions {
  /**
   * Asked after the scan and before the first link goes, where a reason to stop keeps every link, and once more after
   * the last one. A repository inside stops it at both points too.
   */
  before?: () => string | null;
}

export interface LinkRemoval {
  ok: boolean;
  /** The links removed as links. */
  removed: string[];
  /** Why it stopped. Nothing but the links in `removed` was touched. */
  stopped?: string;
  /** One line per problem: the link, and why it stayed. */
  problems: string[];
}

/**
 * Scan now and remove every link as a link. Run it as the last step before Git removes the
 * worktree, every time (also when an earlier scan found nothing): a link made since is caught
 * here. Each link is looked at once more right before it goes: a path that stopped being a link is
 * not removed (`rmdir` refuses a folder with content), and a fresh scan afterwards must find nothing left.
 */
export function removeLinks(root: string, opts: RemoveOptions = {}): LinkRemoval {
  const scan = findLinks(root, opts);
  if (scan.error) return { ok: false, removed: [], problems: [scan.error] };
  const stopped = holdsRepos(scan.repos) ?? opts.before?.();
  if (stopped) return { ok: false, removed: [], problems: [], stopped };
  const problems: string[] = [];
  const removed: string[] = [];
  for (const rel of scan.links) {
    const file = path.join(root, ...rel.split("/"));
    try {
      if (scan.opaque.includes(rel)) fs.rmdirSync(file);
      else if (isLink(file)) fs.unlinkSync(file);
      else throw new Error("it is no longer a link");
      removed.push(rel);
    } catch (error) {
      problems.push(`${rel}: ${(error as Error).message}`);
    }
  }
  const left = findLinks(root, opts);
  if (left.error) problems.push(`rescan failed: ${left.error}`);
  for (const rel of left.links) if (!problems.some((p) => p.startsWith(`${rel}:`))) problems.push(`${rel}: still a link`);
  // Removing thousands of links takes time: a repository can have appeared meanwhile, and Git would delete it.
  const late = problems.length ? null : holdsRepos(left.repos) ?? opts.before?.();
  return late ? { ok: false, removed, problems, stopped: late } : { ok: problems.length === 0, removed, problems };
}
