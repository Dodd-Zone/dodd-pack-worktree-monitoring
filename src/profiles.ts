// Per-project repo profiles: <DODD_HOME>/profiles/_defaults.yaml plus one
// <PROJECT-KEY>.yaml per Dodd project (the keys in content/tasks/settings.yaml),
// each listing that project's repos. The files are workspace config, not
// content, and never live in the repos themselves. docs/worktrees.md has the
// schema with an example.

import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { readMachineRegistry, readProjectDocuments } from "./core.ts";
import { pathState } from "./fsstate.ts";
import { maskText, withoutUserInfo } from "./mask.ts";

export const PROFILES_DIR = "profiles";
export const DEFAULTS_FILE = "_defaults.yaml";

const absPath = (what: string) =>
  z.string().min(1).refine((p) => path.isAbsolute(p), { message: `${what} must be an absolute path` });

const relInside = (what: string) =>
  z.string().min(1).refine((p) => !path.isAbsolute(p) && !p.split(/[\\/]/).includes(".."), {
    message: `${what} must be a path relative to the worktree, without ".."`,
  });

const BranchPrefix = z
  .object({ feature: z.string().min(1), fix: z.string().min(1) })
  .strict();

export const DefaultsSchema = z
  .object({
    wtRoot: absPath("wtRoot"),
    branchPrefix: BranchPrefix.default({ feature: "feat/", fix: "fix/" }),
    baseRef: z.string().min(1).default("origin/main"),
    // gh's --assignee value for `wt land`; "@me" is whoever gh is signed in as.
    prAssignee: z.string().min(1).default("@me"),
    // D6: cleanup never removes a worktree younger than this.
    cleanupMinAgeDays: z.number().min(0).default(3),
  })
  .strict();

export const CopySchema = z
  .object({
    // Relative to the base clone, or absolute (a credential store elsewhere).
    from: z.string().min(1),
    to: relInside("copy.to"),
  })
  .strict();

/** A calendar date (YYYY-MM-DD) that exists; YAML may hand it over as a Date. */
const isoDate = z.preprocess(
  (v) => (v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString().slice(0, 10) : v),
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "until: a date, YYYY-MM-DD")
    .refine((s) => {
      const d = new Date(`${s}T00:00:00Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
    }, "until: not a real date"),
);

export const QuarantineSchema = z
  .object({
    test: z.string().min(1),
    reason: z.string().min(1),
    until: isoDate,
    by: z.string().min(1),
  })
  .strict();

export const RepoSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "name: letters, digits, '.', '_' and '-' only"),
    base: absPath("base"),
    remote: z.string().min(1),
    protected: z.array(absPath("protected entry")).default([]),
    branchPrefix: BranchPrefix.optional(),
    baseRef: z.string().min(1).optional(),
    copy: z.array(CopySchema).default([]),
    // "link-node-modules" | "none" | any other string = a shell command run in the new worktree.
    setup: z.string().min(1).default("none"),
    verify: z
      .object({
        quick: z.array(z.string().min(1)).default([]),
        full: z.array(z.string().min(1)).default([]),
        // Only `wt verify --deep` (and `wt land` on T4) runs these, after quick and
        // full; the Stop hook never does.
        deep: z.array(z.string().min(1)).default([]),
        // Globs of generated paths: the test-gaming check reports findings under
        // them as information only, `{changed}` leaves them out, and a test file
        // deleted under them is not a T4 reason. As sensitive as quarantine: edits
        // go through the guard lesson (docs/worktrees.md, "Deep verify").
        generated: z.array(z.string().min(1)).default([]),
        // env: export DODD_TEST_SEED (the run's seed) to every command; off: don't.
        // `{seed}` expands and the seed is recorded either way.
        seed: z.enum(["env", "off"]).default("env"),
      })
      .strict()
      .prefault({}),
    flaky: z
      .object({
        // Test files whose failure is reported but (once the runner adapters exist)
        // does not fail verify. Every entry needs reason, until and by; an expired
        // entry is ignored. Edits go through the guard lesson.
        quarantine: z.array(QuarantineSchema).default([]),
      })
      .strict()
      .prefault({}),
    review: z
      .object({ "high-risk": z.array(z.string().min(1)).default([]), "run-app": z.array(z.string().min(1)).default([]) })
      .strict()
      .prefault({}),
    landing: z.enum(["pr", "ff-main", "none"]).default("pr"),
    // The gh account for this repo: every gh call wt makes for it runs with
    // GH_TOKEN from `gh auth token --user <ghUser>` (never printed or stored).
    ghUser: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/, "ghUser: a GitHub login (letters, digits, '-')").optional(),
    // gh pr create --assignee for this repo; overrides the defaults' prAssignee.
    prAssignee: z.string().min(1).optional(),
    worktrees: z.boolean().default(true),
    // Branches of `remote` no `git push` may update, from any checkout (the git
    // guard reads this; main of Dodd-Zone/dodd is built in). wt itself ignores it.
    protectedBranches: z.array(z.string().min(1)).default([]),
  })
  .strict();

export const ProjectFileSchema = z
  .object({
    project: z.string().optional(),
    repos: z.array(RepoSchema).min(1, "repos: list at least one repo"),
  })
  .strict();

export type Defaults = z.infer<typeof DefaultsSchema>;
export type RepoProfileInput = z.infer<typeof RepoSchema>;

/** A repo profile with the defaults applied. */
export interface RepoProfile extends Omit<RepoProfileInput, "branchPrefix" | "baseRef"> {
  project: string;
  file: string;
  canonical?: true;
  branchPrefix: { feature: string; fix: string };
  baseRef: string;
  /** The remote name in baseRef ("origin" for "origin/main"). */
  remoteName: string;
  /** The branch in baseRef ("main" for "origin/main"). */
  baseBranch: string;
}

export interface Profiles {
  home: string;
  dir: string;
  defaults: Defaults;
  repos: RepoProfile[];
  warnings: string[];
}

/** A profile problem. Its text can quote the file (YAML and schema errors do), so it is masked. */
export class ProfileError extends Error {
  constructor(message: string) {
    super(maskText(message));
    this.name = "ProfileError";
  }
}

function formatZod(file: string, err: z.ZodError): string {
  const lines = err.issues.map((i) => {
    const where = i.path.length ? i.path.join(".") : "(top level)";
    return `  ${where}: ${i.message}`;
  });
  return `${file}:\n${lines.join("\n")}`;
}

function readYaml(file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new ProfileError(`${file}: cannot be read (${(e as Error).message})`);
  }
  try {
    return parseYaml(text) ?? {};
  } catch (e) {
    throw new ProfileError(`${file}: not valid YAML (${(e as Error).message.split("\n")[0]})`);
  }
}

/** Project keys from content/tasks/settings.yaml, or null when the file is absent or unreadable. */
export function projectKeys(home: string): Set<string> | null {
  const file = path.join(home, "content", "tasks", "settings.yaml");
  if (!fs.existsSync(file)) return null;
  try {
    const data = parseYaml(fs.readFileSync(file, "utf8")) as { projects?: Array<{ key?: unknown }> } | null;
    const keys = (data?.projects ?? []).map((p) => p?.key).filter((k): k is string => typeof k === "string");
    return keys.length ? new Set(keys) : null;
  } catch {
    return null;
  }
}

function splitRef(ref: string): { remoteName: string; baseBranch: string } {
  const i = ref.indexOf("/");
  if (i <= 0) return { remoteName: "origin", baseBranch: ref };
  return { remoteName: ref.slice(0, i), baseBranch: ref.slice(i + 1) };
}

/** Normalizes a path for comparison: resolved, forward slashes, lower case on Windows. */
export function samePath(a: string, b: string): boolean {
  return normPath(a) === normPath(b);
}

export function normPath(p: string): string {
  const r = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/**
 * False when nothing in the workspace sets up Worktrees: no defaults, no profile file and no
 * repository that opts in. What cannot be read counts as set up, so that loadProfiles names it.
 */
export function usesWorktrees(home: string): boolean {
  try {
    const dir = path.join(home, PROFILES_DIR);
    const state = pathState(dir);
    if (state === "dir" ? fs.readdirSync(dir).some((f) => /\.ya?ml$/i.test(f)) : state !== "missing") return true;
    if (pathState(path.join(home, "content", "projects", DEFAULTS_FILE)) !== "missing") return true;
    const { canonical, legacy } = readProjectDocuments(home);
    return legacy.length > 0 || canonical.some(({ manifest }) => manifest.repos?.some((r) => r.packs?.worktrees));
  } catch {
    return true;
  }
}

/**
 * Reads and validates every profile under <home>/profiles. Throws ProfileError
 * listing every problem found (all files are checked before it throws).
 */
export function loadProfiles(home: string): Profiles {
  const dir = path.join(home, PROFILES_DIR);
  const projectsDir = path.join(home, "content", "projects");
  const newDefaults = path.join(projectsDir, DEFAULTS_FILE);
  let documents: ReturnType<typeof readProjectDocuments>, machine: ReturnType<typeof readMachineRegistry> | undefined;
  try {
    documents = readProjectDocuments(home);
    if (documents.canonical.length) machine = readMachineRegistry(home);
  } catch (error) { throw new ProfileError((error as Error).message); }
  const errors: string[] = [];
  const warnings: string[] = [];
  // Only "not there" reads as no file: what may not be read, or stands in a folder's place, stops the load.
  const stateAt = (target: string) => {
    const state = pathState(target);
    if (state === "denied" || state === "blocked") errors.push(`${target}: ${state === "denied" ? "not allowed to read it" : "cannot be read"}`);
    return state;
  };

  const defaultsFile = stateAt(newDefaults) !== "missing" ? newDefaults : path.join(dir, DEFAULTS_FILE);
  let defaults: Defaults | null = null;
  const privateDefaults = machine?.registry.packs?.worktrees;
  if (privateDefaults) {
    const parsed = DefaultsSchema.safeParse(privateDefaults);
    if (parsed.success) defaults = parsed.data;
    else errors.push(formatZod(".dodd/machine.yaml packs.worktrees", parsed.error));
  } else if (!fs.existsSync(defaultsFile)) {
    errors.push(`${defaultsFile}: missing (it sets wtRoot)`);
  } else {
    try {
      const parsed = DefaultsSchema.safeParse(readYaml(defaultsFile));
      if (parsed.success) defaults = parsed.data;
      else errors.push(formatZod(defaultsFile, parsed.error));
    } catch (e) {
      errors.push((e as Error).message);
    }
  }

  const keys = projectKeys(home);
  for (const { manifest } of documents.canonical) keys?.add(manifest.key);
  const repos: RepoProfile[] = [];
  const dirState = stateAt(dir);
  if (dirState === "file") errors.push(`${dir}: a file stands where the profiles folder should be`);
  const files: { file: string; key: string; data?: unknown }[] = dirState === "dir"
    ? fs.readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f) && f !== DEFAULTS_FILE).sort().map((f) => ({ file: path.join(dir, f), key: f.replace(/\.ya?ml$/i, "") }))
    : [];
  for (const { directory, data } of documents.legacy) {
    const file = path.join(home, directory, "project.yaml");
    const project = (data as { project?: unknown }).project;
    if (typeof project !== "string") errors.push(`${file}: project: must name a task project key`);
    else files.push({ file, key: project, data });
  }
  const seenKeys = new Map<string, string>();
  if (machine) {
    for (const { directory, manifest } of documents.canonical) {
      const file = path.join(home, directory, "project.yaml");
      seenKeys.set(manifest.key, file);
      for (const repo of manifest.repos ?? []) {
        const portable = repo.packs?.worktrees;
        if (!portable) continue;
        if (["base", "remote", "name", "ghUser", "protected"].some((field) => Object.hasOwn(portable, field))) {
          errors.push(`${file}: repo ${repo.id}: use the manifest identity and machine bindings for repository identity, account and clone paths.`);
          continue;
        }
        const local = machine.registry.projects?.[manifest.key]?.repos?.[repo.id];
        if (!local?.base) {
          warnings.push(`Repository ${manifest.key}/${repo.id} has no local clone binding.`);
          continue;
        }
        const parsed = RepoSchema.safeParse({
          ...portable, ...local.packs?.worktrees, name: repo.id, remote: repo.remote, base: local.base, ghUser: local.ghUser,
        });
        if (!parsed.success) {
          errors.push(formatZod(file, parsed.error));
          continue;
        }
        const r = parsed.data;
        const baseRef = r.baseRef ?? defaults?.baseRef ?? "origin/main";
        repos.push({ ...r, project: manifest.key, file, canonical: true, baseRef, ...splitRef(baseRef),
          branchPrefix: r.branchPrefix ?? defaults?.branchPrefix ?? { feature: "feat/", fix: "fix/" } });
      }
    }
  }
  for (const { file, key: stem, data: document } of files) {
    const previous = seenKeys.get(stem);
    if (previous) {
      errors.push(`${file}: project ${stem} is also configured in ${previous}`);
      continue;
    }
    seenKeys.set(stem, file);
    if (!/^[A-Z][A-Z0-9_-]*$/.test(stem)) {
      errors.push(`${file}: the file name must be a project key in capitals (e.g. DODD.yaml)`);
      continue;
    }
    if (keys && !keys.has(stem)) {
      errors.push(`${file}: "${stem}" is not a project key in content/tasks/settings.yaml (known: ${[...keys].join(", ")})`);
      continue;
    }
    let data: z.infer<typeof ProjectFileSchema>;
    try {
      const parsed = ProjectFileSchema.safeParse(document ?? readYaml(file));
      if (!parsed.success) {
        errors.push(formatZod(file, parsed.error));
        continue;
      }
      data = parsed.data;
    } catch (e) {
      errors.push((e as Error).message);
      continue;
    }
    if (data.project && data.project !== stem) errors.push(`${file}: project: ${data.project} does not match the file name`);
    for (const r of data.repos) {
      const baseRef = r.baseRef ?? defaults?.baseRef ?? "origin/main";
      repos.push({
        ...r,
        project: stem,
        file,
        branchPrefix: r.branchPrefix ?? defaults?.branchPrefix ?? { feature: "feat/", fix: "fix/" },
        baseRef,
        ...splitRef(baseRef),
      });
    }
  }

  const seen = new Map<string, string>();
  const clones = new Map<string, RepoProfile>();
  for (const r of repos) {
    const prev = seen.get(r.name.toLowerCase());
    if (prev) errors.push(`repo name "${r.name}" is in both ${prev} and ${r.file}; names must be unique`);
    else seen.set(r.name.toLowerCase(), r.file);
    let base = normPath(r.base);
    try { base = normPath(fs.realpathSync(r.base)); } catch { /* the clone may be offline */ }
    const other = clones.get(base);
    if (other && (r.canonical || other.canonical)) errors.push(`The same clone is bound to both ${other.project}/${other.name} and ${r.project}/${r.name}.`);
    else clones.set(base, r);
    if (r.protected.some((p) => samePath(p, r.base))) errors.push(`${r.file}: repo ${r.name}: base is also listed as protected`);
    if (defaults && samePath(r.base, defaults.wtRoot)) errors.push(`${r.file}: repo ${r.name}: base cannot be the wtRoot`);
  }
  if (!repos.length && !errors.length) warnings.push(`${dir}: no project files yet`);

  if (errors.length || !defaults) throw new ProfileError(`Invalid profiles:\n${errors.join("\n")}`);
  return { home, dir, defaults, repos, warnings };
}

export function findRepo(profiles: Profiles, name: string): RepoProfile {
  const r = profiles.repos.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!r) {
    const names = profiles.repos.map((x) => x.name).join(", ") || "(none)";
    throw new ProfileError(`No profile for repo "${name}". Profiled repos: ${names}`);
  }
  return r;
}

/** Longer than any real remote. */
const MAX_REMOTE_CHARS = 2048;

/** "owner/name" from a profile's remote (owner/name, https URL or ssh URL), or null. Never holds the URL's user info. */
export function ownerRepo(remote: string): string | null {
  if (remote.length > MAX_REMOTE_CHARS) return null;
  const s = withoutUserInfo(remote.trim()).replace(/\.git$/, "");
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return s;
  const [name, owner, host] = s.split("/").reverse();
  if (name && owner) {
    if (host?.slice(-10) === "github.com") return `${owner}/${name}`;
    const at = owner.indexOf("github.com:");
    if (at >= 0 && owner.length > at + 11) return `${owner.slice(at + 11)}/${name}`;
  }
  const m = /^[^@]+@[^:]+:([^/]+)\/([^/]+)$/.exec(s);
  return m ? `${m[1]}/${m[2]}` : null;
}
