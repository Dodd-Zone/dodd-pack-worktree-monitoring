// Work that `git status` does not show and `git worktree remove` does not ask about: files Git
// ignores, a stash made on the worktree's branch, and a rebase or merge that is not finished.
import fs from "node:fs";
import path from "node:path";
import { git, gitOut } from "./exec.ts";
import type { RepoProfile } from "./profiles.ts";

/** Ignored folders that tools fill and can fill again. Only a whole folder with such a name counts. */
const REBUILT = new Set([
  "node_modules", "dist", "build", "out", "target", "coverage", ".cache", ".next", ".nuxt", ".svelte-kit", ".turbo", ".vite",
  ".parcel-cache", ".nyc_output", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", "venv", ".gradle",
  ".playwright-mcp", "test-results", "playwright-report",
]);
const rebuiltFolder = (name: string) => REBUILT.has(name.toLowerCase()) || /^\.next-/i.test(name);
const rebuiltFile = (name: string) => /\.(tsbuildinfo|pyc)$/i.test(name) || /^(\.ds_store|thumbs\.db|desktop\.ini|\.eslintcache)$/i.test(name);

/** Whether `wt create` put this file there and nobody changed it since: the original is still in its place. */
function unchangedCopy(repo: Pick<RepoProfile, "base" | "copy">, dir: string, rel: string): boolean {
  const file = path.resolve(dir, rel);
  return repo.copy.some((cp) => {
    if (path.relative(path.resolve(dir, cp.to), file) !== "") return false;
    try {
      return fs.readFileSync(path.resolve(repo.base, cp.from)).equals(fs.readFileSync(file));
    } catch {
      return false;
    }
  });
}

/** Ignored files that would be lost with the worktree. `links` are its links, relative with `/`: losing one loses nothing. */
function ignoredReason(repo: Pick<RepoProfile, "base" | "copy">, dir: string, links: string[], longNames: string[], env: NodeJS.ProcessEnv): string | null {
  const r = git(dir, [...longNames, "status", "--porcelain", "-z", "--untracked-files=normal", "--ignored=matching"], env);
  if (r.code !== 0) return "git state unreadable";
  const isLink = new Set(links);
  const lost: string[] = [];
  const visit = (rel: string, folder: boolean): void => {
    if (isLink.has(rel)) return;
    const name = path.posix.basename(rel);
    if (!folder) {
      if (!rebuiltFile(name) && !unchangedCopy(repo, dir, rel)) lost.push(rel);
      return;
    }
    if (rebuiltFolder(name)) return;
    for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (!ent.isSymbolicLink()) visit(`${rel}/${ent.name}`, ent.isDirectory());
    }
  };
  try {
    for (const line of r.stdout.split("\0")) {
      if (!line.startsWith("!! ")) continue;
      const rel = line.slice(3).replace(/\/$/, "");
      const info = fs.lstatSync(path.join(dir, rel), { throwIfNoEntry: false });
      if (info && !info.isSymbolicLink()) visit(rel, info.isDirectory());
    }
  } catch (error) {
    return `could not read its ignored files: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`;
  }
  if (!lost.length) return null;
  return `ignored files that would be lost (${lost.length}): ${lost.slice(0, 3).join(", ")}${lost.length > 3 ? ", ..." : ""}`;
}

/** Stashes made on this branch, or on this commit without a branch. They outlive the worktree, but say its work is not done. */
function stashReason(dir: string, branch: string | null, head: string | null, env: NodeJS.ProcessEnv): string | null {
  const out = gitOut(dir, ["stash", "list", "--format=%P %gs"], env);
  if (out === null) return "git state unreadable";
  const mine = out.split(/\r?\n/).filter((line) => {
    // "<parents> WIP on <branch>: <commit>" or "<parents> On <branch>: <message>"; without a branch "(no branch)".
    const m = /^([0-9a-f]+)(?: [0-9a-f]+)* (?:WIP on|On) (\(no branch\)|[^:]+):/.exec(line);
    return m ? (m[2] === "(no branch)" ? m[1] === head : m[2] === branch) : false;
  });
  return mine.length ? `stashed work from this branch (${mine.length}): git stash list` : null;
}

/** What Git keeps in a worktree's own Git folder while one of these is not finished. */
const UNFINISHED: [string, string][] = [
  ["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"], ["sequencer", "cherry-pick or revert"], ["BISECT_LOG", "bisect"],
];
export function unfinished(admin: string): string | null {
  const found = UNFINISHED.find(([name]) => fs.existsSync(path.join(admin, name)));
  return found ? `a ${found[1]} is not finished` : null;
}

/** Why a worktree that Git calls clean still holds unsaved work, or null. Reads only. */
export function unsavedReason(
  repo: Pick<RepoProfile, "base" | "copy">, e: { path: string; branch: string | null; head: string | null },
  links: string[], longNames: string[], env: NodeJS.ProcessEnv,
): string | null {
  const admin = gitOut(e.path, ["rev-parse", "--absolute-git-dir"], env);
  if (!admin) return "git state unreadable";
  return unfinished(admin) ?? stashReason(e.path, e.branch, e.head, env) ?? ignoredReason(repo, e.path, links, longNames, env);
}
