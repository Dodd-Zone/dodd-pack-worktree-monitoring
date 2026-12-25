// What `wt land` asks before it rebases and pushes, so that no commit, change or file is lost on the way.

import fs from "node:fs";
import path from "node:path";
import { git, gitOut } from "./exec.ts";
import type { RepoProfile } from "./profiles.ts";

const lines = (text: string | null): string[] => (text ?? "").split(/\r?\n/).filter(Boolean);
const names = (text: string): string[] => text.split("\0").map((name) => name.replace(/^\n/, "")).filter(Boolean);

/** Whether the branch belongs to everyone: the base branch, the remote's default branch or a protected one. */
export function isSharedBranch(repo: Pick<RepoProfile, "remoteName" | "baseBranch" | "protectedBranches">, dir: string, branch: string, env: NodeJS.ProcessEnv): boolean {
  const head = gitOut(dir, ["symbolic-ref", "--quiet", `refs/remotes/${repo.remoteName}/HEAD`], env);
  // A clone that was never told the default branch: the two usual names.
  const usual = head ? [head.slice(`refs/remotes/${repo.remoteName}/`.length)] : ["main", "master"];
  return [repo.baseBranch, ...repo.protectedBranches, ...usual].includes(branch);
}

/** Whether a merge commit is exactly what Git makes of its two parents, so that nothing in it is lost without it. */
function plainMerge(dir: string, commit: string, env: NodeJS.ProcessEnv): boolean {
  if (gitOut(dir, ["rev-parse", "--verify", "--quiet", `${commit}^3`], env) !== null) return false;
  // Git before 2.35 does not know the option and fails: then it can't be told, and counts as not plain.
  const r = git(dir, ["-c", "log.showSignature=false", "show", "--remerge-diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--format=", commit], env);
  return r.code === 0 && r.stdout.trim() === "";
}

/** The merge commits since the base that hold a change of their own. A rebase leaves merge commits out, and such a change with them. */
export function mergesWithChanges(dir: string, baseRef: string, env: NodeJS.ProcessEnv): string[] {
  return lines(gitOut(dir, ["rev-list", "--merges", `${baseRef}..HEAD`], env)).filter((commit) => !plainMerge(dir, commit, env));
}

/** The commits without the merges, by what a rebase keeps: author, date and message. */
function byAuthor(dir: string, revs: string[], env: NodeJS.ProcessEnv): Map<string, string[]> {
  const r = git(dir, ["-c", "log.showSignature=false", "log", "--no-merges", "--ignore-missing", "--stdin", "-z", "--format=%H%n%an%n%ae%n%at%n%B"], env, revs.join("\n") + "\n");
  const found = new Map<string, string[]>();
  for (const entry of r.code === 0 ? r.stdout.split("\0").filter(Boolean) : []) {
    const end = entry.indexOf("\n");
    found.set(entry.slice(end), [...(found.get(entry.slice(end)) ?? []), entry.slice(0, end)]);
  }
  return found;
}

/**
 * Whether `theirs` is exactly what Git makes of `own` when it moves it onto the parent of `theirs`: the same files, byte for byte.
 * A patch ID would not do, it leaves out the place in the file. Git before 2.40 fails here: then it counts as another commit.
 */
function movedOnly(dir: string, own: string, theirs: string, env: NodeJS.ProcessEnv): boolean {
  const tree = gitOut(dir, ["rev-parse", "--verify", "--quiet", `${theirs}^{tree}`], env);
  return tree !== null && gitOut(dir, ["merge-tree", "--write-tree", `--merge-base=${own}^`, `${theirs}^`, own], env) === tree;
}

/** The commits of this branch that the remote branch once had, by its log here, and has no more. Those already in the base don't count. */
function takenOff(dir: string, remoteRef: string, baseRef: string, env: NodeJS.ProcessEnv): string[] {
  const past = lines(gitOut(dir, ["reflog", "show", "--format=%H", remoteRef, "--"], env));
  const list = (...more: string[]) => lines(git(dir, ["rev-list", "--ignore-missing", "--no-merges", "--stdin"], env, ["HEAD", `^${baseRef}`, `^${remoteRef}`, ...more].join("\n") + "\n").stdout);
  const never = new Set(list(...past.map((id) => `^${id}`)));
  const gone = list().filter((commit) => !never.has(commit));
  if (!gone.length) return gone;
  const open = new Set(lines(gitOut(dir, ["rev-list", "--no-merges", "--cherry-pick", "--right-only", `${baseRef}...HEAD`], env)));
  return gone.filter((commit) => open.has(commit));
}

/**
 * The branch as it is on the remote, and the commits there that this branch never had: someone else's, which a forced
 * push would erase. What the branch's own log knows was here once and was replaced here, by an amend or a rebase.
 * `returning` are this branch's commits that were on the remote once and that someone took off there: the push puts them back.
 */
export function remoteBranch(dir: string, remoteName: string, branch: string, baseRef: string, env: NodeJS.ProcessEnv): { tip: string; unseen: string[]; returning: string[] } | null {
  const tip = gitOut(dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remoteName}/${branch}`], env);
  if (!tip) return null;
  const log = lines(gitOut(dir, ["reflog", "show", "--format=%H", `refs/heads/${branch}`, "--"], env));
  const input = [tip, "^HEAD", `^${baseRef}`, ...log.map((id) => `^${id}`)].join("\n") + "\n";
  const r = git(dir, ["rev-list", "--ignore-missing", "--stdin"], env, input);
  // The button "Update branch" on GitHub adds a merge of the base: that one may go.
  const unseen = r.code === 0 ? lines(r.stdout).filter((commit) => gitOut(dir, ["rev-parse", "--verify", "--quiet", `${commit}^2`], env) === null || !plainMerge(dir, commit, env)) : [tip];
  // The button "Update with rebase" on GitHub moves this branch's commits onto the base: such a copy may go too.
  const own = unseen.length ? byAuthor(dir, ["HEAD", ...log, `^${baseRef}`], env) : new Map<string, string[]>();
  const copies = new Set<string>();
  for (const [key, commits] of unseen.length ? byAuthor(dir, input.trim().split("\n"), env) : []) {
    for (const commit of commits) for (const mine of own.get(key) ?? []) if (movedOnly(dir, mine, commit, env)) copies.add(commit).add(mine);
  }
  return { tip, unseen: unseen.filter((commit) => !copies.has(commit)), returning: takenOff(dir, `refs/remotes/${remoteName}/${branch}`, baseRef, env).filter((commit) => !copies.has(commit)) };
}

/** What stands where a file is about to be written: the path itself, or a file in place of one of its folders. */
function inPlace(dir: string, rel: string): string | null {
  // From the top down: below a file, lstat throws ENOTDIR on Linux and macOS.
  for (let end = rel.indexOf("/"); ; end = rel.indexOf("/", end + 1)) {
    const p = end < 0 ? rel : rel.slice(0, end);
    const info = fs.lstatSync(path.join(dir, p), { throwIfNoEntry: false });
    if (!info) return null;
    if (p === rel || !info.isDirectory()) return p;
  }
}

/** Whether a rebase was begun here and never ended, as after a killed `wt land`. */
export function rebaseLeft(dir: string, env: NodeJS.ProcessEnv): boolean {
  return ["rebase-merge", "rebase-apply"].some((name) => fs.existsSync(path.resolve(dir, gitOut(dir, ["rev-parse", "--git-path", name], env) ?? name)));
}

/**
 * Local files Git does not track here but the rebase writes to: files of the base, and files that a commit of this branch
 * once had. They are ignored ones (others count as uncommitted), and Git overwrites or deletes those without a word.
 * null when Git can't tell.
 */
export function filesInTheWay(dir: string, baseRef: string, env: NodeJS.ProcessEnv, longNames: string[] = []): string[] | null {
  const added = git(dir, ["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", "HEAD", baseRef], env);
  const passed = git(dir, ["log", "--no-merges", "--name-only", "--no-renames", "--format=", "-z", `${baseRef}..HEAD`], env);
  if (added.code !== 0 || passed.code !== 0) return null;
  const there = [...new Set([...names(added.stdout), ...names(passed.stdout)].map((rel) => inPlace(dir, rel)).filter((rel) => rel !== null))];
  // Windows and macOS usually don't tell README from readme: ask for either.
  const magic = process.platform === "linux" ? ":(literal)" : ":(icase,literal)";
  const found: string[] = [];
  for (let i = 0; i < there.length; i += 50) {
    const r = git(dir, [...longNames, "ls-files", "--others", "-z", "--", ...there.slice(i, i + 50).map((rel) => magic + rel)], env);
    if (r.code !== 0) return null;
    found.push(...names(r.stdout));
  }
  return [...new Set(found)];
}
