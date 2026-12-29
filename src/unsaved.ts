// Work that `git status` does not show and `git worktree remove` does not ask about: files Git
// ignores, a stash made on the worktree's branch, a commit that only its own log knows, and a rebase or
// merge that is not finished.
import fs from "node:fs";
import path from "node:path";
import { git, gitOut, gitStatus } from "./exec.ts";
import type { RepoProfile } from "./profiles.ts";
import { quotePath } from "./provider.ts";

/**
 * Ignored folders that tools fill and can fill again. People use most of these names too, so one counts only when
 * the ignore rule names it: `private/out` below an ignored `private` can be anybody's work.
 */
const REBUILT = new Set([
  "node_modules", "dist", "build", "out", "target", "coverage", ".cache", ".next", ".nuxt", ".svelte-kit", ".turbo", ".vite",
  ".parcel-cache", ".nyc_output", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", "venv", ".gradle",
  ".playwright-mcp", "test-results", "playwright-report",
]);
const rebuiltFolder = (name: string) => REBUILT.has(name.toLowerCase()) || /^\.next-/i.test(name);
/** Names that only a tool gives a folder: these count inside another ignored folder too. */
const TOOL_ONLY = new Set(["node_modules", "__pycache__"]);
/** Whether an ignore rule names this folder itself: `out`, `/app/out/` or `[Oo]ut` does, `private/*` does not. */
function ruleNames(pattern: string, name: string): boolean {
  const last = pattern.toLowerCase().replace(/\/$/, "").split("/").pop()!.replace(/\[([a-z])\1\]/g, "$1");
  return last === name.toLowerCase() || (/^\.next-/i.test(name) && last.startsWith(".next"));
}

/**
 * The folders of `rels` that tools can fill again, by the rule that ignores each one. Not one in a folder where any
 * name is ignored (`mine/*` beside `out/`): what lies there is private, whatever it is called.
 */
function rebuiltByRule(dir: string, rels: string[], longNames: string[], env: NodeJS.ProcessEnv): Set<string> {
  const out = new Set<string>();
  const anyName = (rel: string) => path.posix.join(path.posix.dirname(rel), "dodd-wt-any-name/");
  const named = rels.filter((rel) => rebuiltFolder(path.posix.basename(rel)));
  if (!named.length) return out;
  const r = git(dir, [...longNames, "check-ignore", "-v", "-z", "--stdin"], env, named.flatMap((rel) => [rel, anyName(rel)]).join("\0") + "\0");
  if (r.code !== 0) return out;
  const fields = r.stdout.split("\0"); // source, line, pattern, path
  const rule = new Map<string, string>();
  for (let i = 0; i + 3 < fields.length; i += 4) if (!fields[i + 2]!.startsWith("!")) rule.set(fields[i + 3]!, fields[i + 2]!);
  for (const rel of named) if (!rule.has(anyName(rel)) && ruleNames(rule.get(rel) ?? "", path.posix.basename(rel))) out.add(rel);
  return out;
}
/**
 * What a person writes: it counts in a folder that tools fill, too. Agents put reports into `out`, and a `.env` lies in many
 * a `build`. Pictures and data do not count, because builds are full of them: the dry run gives their number.
 */
const OWN_FILE = /^\.env|\.env$|\.(?:md|markdown|pdf|docx?|docm|odt|rtf|xls[xmb]?|ods|ppt[xm]?|odp|pages|numbers|pem|key|p12|pfx|jks|keystore|ppk|kdbx|gpg)$|^id_(?:rsa|dsa|ecdsa|ed25519)$/i;
/** Texts that a tool writes into its own folder by itself: pytest, and Playwright for a failed test. */
const TOOL_TEXT = /(?:^|\/)(?:\.pytest_cache\/README\.md|test-results\/(?:.+\/)?error-context\.md|playwright-report\/data\/[0-9a-f]{40}\.md)$/i;
/** A Python virtual environment, by the file that every one has. Packages bring their own texts and certificates. */
const isVenv = (entries: fs.Dirent[]) => entries.some((ent) => ent.name.toLowerCase() === "pyvenv.cfg");

/** The files in a folder that tools fill which look like somebody's own work. Not in packages or a virtual environment. */
function ownFiles(dir: string, rel: string): string[] {
  const entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  if (isVenv(entries)) return [];
  return entries.flatMap((ent) => {
    const child = `${rel}/${ent.name}`;
    if (ent.isSymbolicLink()) return [];
    if (ent.isDirectory()) return TOOL_ONLY.has(ent.name.toLowerCase()) ? [] : ownFiles(dir, child);
    return OWN_FILE.test(ent.name) && !TOOL_TEXT.test(child) ? [child] : [];
  });
}

/** Without those a build only copied: the same content is in a file Git tracks here, or in the source of the `copy` list. */
function notCopies(repo: Pick<RepoProfile, "base" | "copy">, dir: string, files: string[], longNames: string[], env: NodeJS.ProcessEnv): string[] {
  const asked = files.filter((rel) => !/[\r\n]/.test(rel)); // one name on each line
  if (!asked.length) return files;
  const hashes = git(dir, [...longNames, "hash-object", "--stdin-paths"], env, asked.join("\n") + "\n");
  const tracked = git(dir, ["ls-files", "--stage", "-z"], env);
  const ids = hashes.stdout.split(/\r?\n/).filter(Boolean);
  const known = new Set(tracked.stdout.split("\0").map((line) => line.split(" ")[1]));
  const sure = hashes.code === 0 && tracked.code === 0 && ids.length === asked.length;
  const sources = repo.copy.flatMap((cp) => { try { return [fs.readFileSync(path.resolve(repo.base, cp.from))]; } catch { return []; } });
  return files.filter((rel) => {
    if (sure && known.has(ids[asked.indexOf(rel)])) return false;
    return !sources.some((source) => source.equals(fs.readFileSync(path.join(dir, rel))));
  });
}

/** A folder that will go, for the dry run: how many files it holds, and the newest one. Packages and virtual environments by name only. */
export function folderNote(dir: string, rel: string): string {
  let files = 0;
  let newest = { name: "", at: -1 };
  const walk = (at: string): void => {
    for (const ent of fs.readdirSync(path.join(dir, rel, at), { withFileTypes: true })) {
      const child = at ? `${at}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(child);
      else if (!ent.isSymbolicLink()) {
        files++;
        const time = fs.lstatSync(path.join(dir, rel, child)).mtimeMs;
        if (time > newest.at) newest = { name: child, at: time };
      }
    }
  };
  try {
    if (TOOL_ONLY.has(path.posix.basename(rel).toLowerCase()) || isVenv(fs.readdirSync(path.join(dir, rel), { withFileTypes: true }))) return rel;
    walk("");
  } catch {
    return rel; // a build that runs changes it meanwhile: the next look decides
  }
  if (!files) return `${rel} (empty)`;
  return `${rel} (${files} file${files === 1 ? "" : "s"}, newest ${newest.name.replace(/[\x00-\x1f\x7f]/g, " ")} of ${new Date(newest.at).toISOString().slice(0, 10)})`;
}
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

/**
 * Ignored files that would be lost with the worktree, and the ignored folders that may go because tools fill them again. A
 * document, a `.env` or a key in such a folder counts as lost, unless it is a copy.
 * `links` are its links, relative with `/`: losing one loses nothing.
 */
export function ignoredFiles(repo: Pick<RepoProfile, "base" | "copy">, dir: string, links: string[], longNames: string[], env: NodeJS.ProcessEnv): { reason: string | null; rebuilt: string[] } {
  const r = gitStatus(dir, [...longNames, "status", "--porcelain", "-z", "--untracked-files=normal", "--ignored=matching"], env);
  if (r.out === null) return { reason: r.denied ? `can't be read: ${r.denied}` : "git state unreadable", rebuilt: [] };
  const isLink = new Set(links);
  const lost: string[] = [];
  const rebuilt: string[] = [];
  const own: string[] = [];
  const entries = r.out.split("\0").filter((line) => line.startsWith("!! ")).map((line) => line.slice(3).replace(/\/$/, ""));
  const byRule = rebuiltByRule(dir, entries, longNames, env);
  const visit = (rel: string, folder: boolean): void => {
    if (isLink.has(rel)) return;
    const name = path.posix.basename(rel);
    if (!folder) {
      if (!rebuiltFile(name) && !unchangedCopy(repo, dir, rel)) lost.push(rel);
      return;
    }
    if (TOOL_ONLY.has(name.toLowerCase()) || byRule.has(rel)) {
      rebuilt.push(rel);
      if (!TOOL_ONLY.has(name.toLowerCase())) own.push(...ownFiles(dir, rel));
      return;
    }
    for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (!ent.isSymbolicLink()) visit(`${rel}/${ent.name}`, ent.isDirectory());
    }
  };
  try {
    for (const rel of entries) {
      const info = fs.lstatSync(path.join(dir, rel), { throwIfNoEntry: false });
      // Git names it and it can't be found: a name that is not UTF-8, for one. Then nobody can tell what would go.
      if (!info) lost.push(rel);
      else if (!info.isSymbolicLink()) visit(rel, info.isDirectory());
    }
    lost.push(...notCopies(repo, dir, own, longNames, env));
  } catch (error) {
    return { reason: `can't be read: its ignored files (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`, rebuilt };
  }
  return { reason: lost.length ? `ignored files that would be lost (${lost.length}): ${lost.slice(0, 3).join(", ")}${lost.length > 3 ? ", ..." : ""}` : null, rebuilt };
}

/** Stashes made on this branch, or on this commit without a branch. They outlive the worktree, but say its work is not done. */
function stashReason(dir: string, common: string, branch: string | null, head: string | null, env: NodeJS.ProcessEnv): string | null {
  const out = gitOut(dir, ["stash", "list", "--format=%P %gs"], env);
  // With the stash or its log unreadable or damaged, Git says there is none.
  let there = gitOut(dir, ["rev-parse", "--verify", "--quiet", "refs/stash"], env) !== null;
  for (const file of ["refs/stash", "logs/refs/stash"]) {
    try {
      there = fs.readFileSync(path.join(common, file)).length > 0 || there;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "can't be read: the stash";
    }
  }
  if (out === null || (there && !out)) return "can't be read: the stash";
  const mine = out.split(/\r?\n/).filter((line) => {
    // "<parents> WIP on <branch>: <commit>" or "<parents> On <branch>: <message>"; without a branch "(no branch)".
    const m = /^([0-9a-f]+)(?: [0-9a-f]+)* (?:WIP on|On) (\(no branch\)|[^:]+):/.exec(line);
    // `git stash store` takes any message: then only the commit it was made on says whose it is.
    return m && m[2] !== "(no branch)" ? m[2] === branch : line.split(" ")[0] === head;
  });
  return mine.length ? `stashed work from this branch (${mine.length}): git stash list` : null;
}

/**
 * Commits that only the log of this worktree's HEAD knows, such as one made without a branch before going back to it.
 * Git deletes that log with the worktree. What the branch's own log knows, or a rebase copied, does not count.
 */
function logReason(dir: string, admin: string, branch: string | null, env: NodeJS.ProcessEnv): string | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(admin, "logs", "HEAD"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "can't be read: the worktree's own log";
    // A repository in the reftable format has no such file: ask Git, in the shape of a line of it.
    const log = gitOut(dir, ["reflog", "show", "--format=0 %H x%x09%gs", "HEAD", "--"], env);
    if (log === null) return "can't be read: the worktree's own log";
    text = log;
  }
  const copied = /^(?:rebase(?: -i)?|pull\b.*) \((?:pick|squash|fixup|start|finish|reset)\)/;
  const ids = new Set<string>();
  for (const line of text.split("\n")) {
    const m = /^[0-9a-f]+ ([0-9a-f]{40,64}) [^\t]*(?:\t(.*))?$/.exec(line);
    if (m && !/^0+$/.test(m[1]!) && !copied.test(m[2] ?? "")) ids.add(m[1]!);
  }
  if (!ids.size) return null;
  const known = branch ? gitOut(dir, ["reflog", "show", "--format=%H", `refs/heads/${branch}`], env) : "";
  const input = [...ids, ...(known ?? "").split(/\r?\n/).filter(Boolean).map((id) => `^${id}`)].join("\n") + "\n";
  // A commit Git has already cleared away cannot be lost any more: --ignore-missing.
  const r = git(dir, ["rev-list", "--ignore-missing", "--stdin", "--not", "--all"], env, input);
  if (r.code !== 0) return "can't be read: the commits in the worktree's own log";
  const only = r.stdout.split(/\r?\n/).filter(Boolean);
  return only.length ? `commits that only this worktree's log knows (${only.length}): keep them with git branch <name> ${only[0]!.slice(0, 12)}` : null;
}

/** `git log` or `git diff-tree` with --raw -z: each file a commit wrote or deleted, as "<mode> <blob> <path>". */
function writtenFiles(raw: string): Set<string> {
  const out = new Set<string>();
  const fields = raw.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const m = /^\s*:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) /.exec(fields[i]!);
    if (m) out.add(`${m[1]} ${m[2]} ${fields[++i]}`);
  }
  return out;
}

/**
 * Why a branch that could go stays: commits were taken off it, by a reset or by pointing it somewhere else, and its log is
 * the last to know them. Git deletes that log with the branch. What an amend or a rebase replaced does not count, nor work
 * that a later commit of the branch has again, as after a squash by hand; a file that one of them took back must be there, too. `tracking` is this clone's copy of the remote
 * branch: it can be long gone there, so only `onRemote`, the commit the remote has now, counts. Reads only.
 */
export function takenOffReason(base: string, branch: string, tracking: string, onRemote: string | null, env: NodeJS.ProcessEnv): string | null {
  const unknown = "can't tell whether its log is the last to know a commit";
  const log = gitOut(base, ["reflog", "show", "--format=%H%x09%gs", `refs/heads/${branch}`, "--"], env);
  if (log === null) return unknown;
  const rows = log.split(/\r?\n/).filter(Boolean).map((line) => ({ id: line.split("\t")[0]!, by: line.slice(line.indexOf("\t") + 1) })); // the newest first
  const copied = /^(?:commit \(amend\)|(?:rebase|pull)\b.*\(finish\)|rebase finished|rewritten during rebase)/;
  /** The commits behind `tips` that no ref holds. One Git has already cleared away cannot be lost any more. */
  const unheld = (tips: string[]): string[] | null => {
    const r = git(base, ["rev-list", "--ignore-missing", "--stdin", "--not", `--exclude=${tracking}`, "--all"], env, [...tips, ...(onRemote ? [`^${onRemote}`] : [])].join("\n") + "\n");
    return r.code === 0 ? r.stdout.split(/\r?\n/).filter(Boolean) : null;
  };
  // Each commit the branch pointed to, with the place in the log of what replaced it.
  const left = rows.flatMap(({ id }, i) => (i && id !== rows[i - 1]!.id && !copied.test(rows[i - 1]!.by) ? [{ id, i }] : []));
  if (!left.length) return null;
  const only = unheld(left.map((x) => x.id));
  if (!only) return unknown;
  /** What the commits after `fork` wrote and took back before `id`: the difference between the two does not show it. Null when Git can't say. */
  const takenBack = (fork: string, id: string, shown: Set<string>): string[] | null => {
    const ids = unheld([id, `^${fork}`]);
    if (!ids?.length) return ids;
    const wrote = git(base, ["log", "--no-walk=unsorted", "--stdin", "--format=", "-z", "--raw", "--no-renames", "--no-abbrev"], env, ids.join("\n") + "\n");
    const before = git(base, ["ls-tree", "-r", "-z", fork], env);
    if (wrote.code !== 0 || before.code !== 0) return null;
    const pathOf = (file: string) => file.slice(file.indexOf(" ", 7) + 1); // "<mode of six digits> <blob> <path>"
    const paths = new Set([...shown].map(pathOf));
    const had = new Set(before.stdout.split("\0").map((line) => line.replace(/^(\d+) \w+ ([0-9a-f]+)\t/, "$1 $2 ")));
    return [...writtenFiles(wrote.stdout)].filter((file) => !file.startsWith("000000 ") && !paths.has(pathOf(file)) && !had.has(file));
  };
  const lost = new Set<string>();
  for (const { id, i } of left) {
    if (!only.includes(id) || lost.has(id)) continue;
    const later = [...new Set(rows.slice(0, i).map((row) => row.id))];
    const fork = gitOut(base, ["merge-base", id, rows[i - 1]!.id], env);
    const had = fork === null ? null : git(base, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", fork, id], env);
    const has = fork === null ? null : git(base, ["log", "--ignore-missing", "--stdin", "--format=", "-z", "--raw", "--no-renames", "--no-abbrev"], env, [...later, `^${fork}`].join("\n") + "\n");
    if (fork !== null && had?.code === 0 && has?.code === 0) {
      const again = writtenFiles(has.stdout);
      const shown = writtenFiles(had.stdout);
      if ([...shown].every((file) => again.has(file)) && takenBack(fork, id, shown)?.every((file) => again.has(file))) continue;
    }
    lost.add(id);
  }
  if (!lost.size) return null;
  const commits = unheld([...lost]);
  if (!commits) return unknown;
  const names = commits.slice(0, 5).map((id) => id.slice(0, 12)).join(", ") + (commits.length > 5 ? ", ..." : "");
  return `only its log still knows ${commits.length} commit${commits.length === 1 ? "" : "s"} taken off it: ${names}. To keep them for good: git -C ${quotePath(base)} branch <name> ${commits[0]!.slice(0, 12)}`;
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

/** Why a worktree that Git calls clean still holds unsaved work, or null, and the ignored folders that may go. Reads only. */
export function unsavedReason(
  repo: Pick<RepoProfile, "base" | "copy">, e: { path: string; branch: string | null; head: string | null },
  links: string[], longNames: string[], env: NodeJS.ProcessEnv,
): { reason: string | null; rebuilt: string[] } {
  const [admin, common] = (gitOut(e.path, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], env) ?? "").split(/\r?\n/);
  if (!admin || !common) return { reason: "git state unreadable", rebuilt: [] };
  const reason = unfinished(admin) ?? stashReason(e.path, common, e.branch, e.head, env) ?? logReason(e.path, admin, e.branch, env);
  return reason ? { reason, rebuilt: [] } : ignoredFiles(repo, e.path, links, longNames, env);
}
