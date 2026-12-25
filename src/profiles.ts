// Per-project repo profiles: <DODD_HOME>/profiles/_defaults.yaml plus one
// <PROJECT-KEY>.yaml per Dodd project (the keys in content/tasks/settings.yaml),
// each listing that project's repos. The files are workspace config, not
// content, and never live in the repos themselves. docs/worktrees.md has the
// schema with an example.

import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, parseDocument } from "yaml";
import { z } from "zod";
import { MachineRegistrySchema, ProjectManifestSchema, readMachineRegistry, readProjectDocuments } from "./core.ts";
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
  /** `wtRoot` is the folder behind a link; `wtRootWritten` is what the profile says. */
  defaults: Defaults;
  wtRootWritten: string;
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

/** Problems are reported by this file, masked; the parser prints nothing itself. */
const QUIET = { logLevel: "error" } as const;

function readYaml(file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new ProfileError(`${file}: cannot be read (${(e as Error).message})`);
  }
  try {
    return parseYaml(text, QUIET) ?? {};
  } catch (e) {
    throw new ProfileError(`${file}: not valid YAML (${(e as Error).message.split("\n")[0]})`);
  }
}

/** Project keys from content/tasks/settings.yaml, or null when the file is absent or unreadable. */
export function projectKeys(home: string): Set<string> | null {
  const file = path.join(home, "content", "tasks", "settings.yaml");
  if (!fs.existsSync(file)) return null;
  try {
    const data = parseYaml(fs.readFileSync(file, "utf8"), QUIET) as { projects?: Array<{ key?: unknown }> } | null;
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

/** The deepest part of a path that is there, whether a link is on the way to it, and the whole path. */
function onDisk(p: string): { full: string; there: string; linked: boolean } {
  const full = path.resolve(p);
  const parents: string[] = [];
  for (let at = full; path.dirname(at) !== at; at = path.dirname(at)) parents.push(at);
  let linked = false;
  let there = path.parse(full).root;
  for (const at of parents.reverse()) {
    const info = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!info) break;
    linked ||= info.isSymbolicLink();
    there = at;
  }
  return { full, there, linked };
}

/**
 * The path with every link in it followed (a symbolic link, a junction), also when its last folders are not there yet.
 * A path without a link stays as it is, so a drive that stands for a folder keeps its letter.
 */
export function withoutLinks(p: string): string {
  try {
    const { full, there, linked } = onDisk(p);
    return linked ? path.join(fs.realpathSync.native(there), path.relative(there, full)) : full;
  } catch {
    return path.resolve(p); // a link that leads nowhere, or a folder that may not be looked at: what uses the path says so
  }
}

/** A worktree's folder below the real folder it lies in. When the folder itself is a link it keeps its name, so that it is still seen as one. */
export const placeOf = (p: string): string => path.join(withoutLinks(path.dirname(path.resolve(p))), path.basename(p));

/** Every name of a folder, for comparison: as written, with its links followed, and as the system has it (behind a `subst` letter or a short name). */
function namesOf(p: string): string[] {
  const names = [p, withoutLinks(p)];
  try {
    const { full, there } = onDisk(p);
    names.push(path.join(fs.realpathSync.native(there), path.relative(there, full)));
  } catch {
    // the other names have to do
  }
  return [...new Set(names.map(normPath))];
}

/**
 * Whether two paths may be the same folder, by any of their names. For what PROTECTS a folder: one match is enough.
 * What lets a folder be removed asks more: there every name has to agree (wt.ts, `kindOf`; records.ts, `notMadeHere`).
 */
export function maySame(a: string, b: string): boolean {
  const names = namesOf(b);
  return namesOf(a).some((name) => names.includes(name));
}

/** Whether `inner` may lie inside `outer`, by any of their names. */
export function mayHold(outer: string, inner: string): boolean {
  const names = namesOf(inner);
  return namesOf(outer).some((name) => names.some((n) => n.startsWith(`${name}/`)));
}

/** `withoutLinks`, but the text as configured when nothing changes. */
function realOr(configured: string): string {
  const real = withoutLinks(configured);
  return samePath(real, configured) ? configured : real;
}

/** Normalizes a path for comparison: resolved, forward slashes, lower case on Windows. */
export function samePath(a: string, b: string): boolean {
  return normPath(a) === normPath(b);
}

export function normPath(p: string): string {
  const r = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? r.toLowerCase() : r;
}

const MACHINE_PATH = ".dodd/machine.yaml";
const PROJECTS_PATH = "content/projects";

/** A symbolic link on the way to `relative`, which the core's project reader refuses. */
function isLinked(home: string, relative: string): boolean {
  let current = home;
  for (const part of relative.split("/")) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

const errorCode = (e: unknown) => (e as NodeJS.ErrnoException).code ?? "unknown error";

/**
 * One project file or the machine registry, read by the core's own rules, or why the core refuses it:
 * the core only says that it does. For the private machine registry the answer holds field names and a
 * line number, never a value.
 */
function readAsCore(home: string, relative: string, isPrivate = false): { data: unknown; legacy: boolean } | { why: string } {
  const why = (text: string) => ({ why: `${relative}: ${text}` });
  if (isLinked(home, relative)) return why("cannot be read (a symbolic link in the path)");
  let text: string;
  try {
    const stat = fs.lstatSync(path.join(home, relative));
    if (!stat.isFile()) return why("cannot be read (not a regular file)");
    // The core's own limit.
    if (stat.size > 256 * 1024) return why("too large (over 256 KB)");
    const bytes = fs.readFileSync(path.join(home, relative));
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (e) {
    return why(`cannot be read (${e instanceof TypeError ? "not UTF-8" : errorCode(e)})`);
  }
  let data: Record<string, unknown>;
  let legacy = false;
  const doc = parseDocument(text, QUIET);
  const broken = doc.errors[0];
  if (broken) {
    const at = isPrivate ? `line ${broken.linePos?.[0].line ?? "unknown"}` : broken.message.split("\n")[0];
    return why(`not valid YAML (${at})`);
  }
  try {
    legacy = !isPrivate && !doc.has("version") && doc.has("project") && !doc.has("key");
    data = doc.toJS({ maxAliasCount: legacy ? 100 : 0 });
  } catch {
    return why("not valid YAML (aliases are not allowed here)");
  }
  if (legacy) return { data, legacy };
  const folder = path.posix.basename(path.posix.dirname(relative));
  if (!isPrivate && !/^[a-z0-9][a-z0-9-]*$/.test(folder)) {
    return why(`the folder name "${folder}" must be lower-case letters, digits and "-"`);
  }
  const schema = isPrivate ? MachineRegistrySchema : ProjectManifestSchema;
  // The core carries unknown top-level keys of the machine registry through.
  if (isPrivate && data && typeof data === "object") data = Object.fromEntries(Object.entries(data).filter(([k]) => k in MachineRegistrySchema.shape));
  const parsed = schema.safeParse(data);
  if (parsed.success) return { data: parsed.data, legacy };
  if (!isPrivate) return { why: formatZod(relative, parsed.error as unknown as z.ZodError) };
  const fields = parsed.error.issues.flatMap((i) => {
    const at = i.path.map(String);
    const keys = (i as { keys?: string[] }).keys;
    return keys ? keys.map((k) => [...at, k].join(".")) : [at.join(".") || "(top level)"];
  });
  return why(`not a valid machine registry; check ${[...new Set(fields)].join(", ")}`);
}

function refusal(home: string, relative: string, isPrivate = false): string {
  const read = readAsCore(home, relative, isPrivate);
  return "why" in read ? read.why : `${relative}: refused by the core`;
}

/**
 * The projects one by one, for when the core refuses all of them because two files use the same key.
 * The first file keeps the key, in the core's own order, and the other one is named.
 */
function readEachProject(home: string, errors: string[]): ReturnType<typeof readProjectDocuments> {
  const found: ReturnType<typeof readProjectDocuments> = { canonical: [], legacy: [] };
  const folders = fs.readdirSync(path.join(home, PROJECTS_PATH), { withFileTypes: true })
    .filter((e) => e.isDirectory() && !/^[_.]/.test(e.name)).map((e) => e.name).sort((a, b) => a.localeCompare(b));
  for (const folder of folders) {
    const directory = `${PROJECTS_PATH}/${folder}`;
    const file = `${directory}/project.yaml`;
    if (pathState(path.join(home, file)) === "missing" && !isLinked(home, file)) continue;
    const read = readAsCore(home, file);
    if ("why" in read) errors.push(read.why);
    else if (read.legacy) found.legacy.push({ directory, data: read.data });
    else {
      const manifest = read.data as (typeof found.canonical)[number]["manifest"];
      const first = found.canonical.find((c) => c.manifest.key === manifest.key);
      if (first) errors.push(`${file}: project key ${manifest.key} is also used in ${first.directory}/project.yaml`);
      else found.canonical.push({ directory, manifest, revision: "" });
    }
  }
  return found;
}

export interface ProfileReading {
  dir: string;
  /** null when they are invalid, missing or without wtRoot. */
  defaults: Defaults | null;
  /** Every repo that could be read, also when something else could not. */
  repos: RepoProfile[];
  errors: string[];
  /** Problems that stop loadProfiles but not a reader that only looks at remotes: no wtRoot. */
  wtRootErrors: string[];
  warnings: string[];
  /** The projects were not read because of a symbolic link in their path (also named in `errors`). */
  linked: boolean;
  /** Whether the workspace sets up Worktrees: defaults, a profile or a readable project that opts in. */
  uses: boolean;
}

/**
 * Reads and validates every profile under <home>/profiles and the project folders. Never throws for
 * a bad file: it names it in `errors` and reads the others. The texts are masked.
 */
export function readProfiles(home: string): ProfileReading {
  const dir = path.join(home, PROFILES_DIR);
  const projectsDir = path.join(home, "content", "projects");
  const newDefaults = path.join(projectsDir, DEFAULTS_FILE);
  const errors: string[] = [];
  const wtRootErrors: string[] = [];
  const warnings: string[] = [];
  let documents: ReturnType<typeof readProjectDocuments> = { canonical: [], legacy: [] };
  let machine: ReturnType<typeof readMachineRegistry> | undefined;
  const invalid: string[] = [];
  let linked = false;
  let refused = false;
  try {
    documents = readProjectDocuments(home, ({ file }) => invalid.push(file));
  } catch (error) {
    // The whole folder was refused: a link in the path, a key used twice, or a folder that cannot be listed.
    let why = (error as Error).message;
    refused = true;
    linked = isLinked(home, PROJECTS_PATH);
    if (linked) why = `${PROJECTS_PATH}: cannot be read (a symbolic link in the path)`;
    else {
      try {
        fs.readdirSync(projectsDir);
      } catch (e) {
        why = `${PROJECTS_PATH}: cannot be listed (${errorCode(e)})`;
      }
    }
    errors.push(why);
    if (!linked && (error as { code?: string }).code === "conflict") {
      // The one-by-one reading names the invalid files too.
      invalid.length = 0;
      documents = readEachProject(home, errors);
    }
  }
  for (const file of invalid) errors.push(refusal(home, file));
  // Also when the projects were refused: the registry says whether this workspace uses Worktrees.
  if (documents.canonical.length || invalid.length || refused) {
    try {
      machine = readMachineRegistry(home);
    } catch {
      errors.push(refusal(home, MACHINE_PATH, true));
    }
  }
  // Only "not there" reads as no file: what may not be read, or stands in a folder's place, is an error.
  const stateAt = (target: string) => {
    const state = pathState(target);
    if (state === "denied" || state === "blocked") errors.push(`${target}: ${state === "denied" ? "not allowed to read it" : "cannot be read"}`);
    return state;
  };

  const defaultsFile = stateAt(newDefaults) !== "missing" ? newDefaults : path.join(dir, DEFAULTS_FILE);
  type Partly = Omit<Defaults, "wtRoot"> & { wtRoot?: string };
  // Widened by hand: it is assigned inside readDefaults, which the compiler does not follow.
  let defaults = null as Partly | null;
  const readDefaults = (source: string, data: unknown) => {
    const parsed = DefaultsSchema.safeParse(data);
    if (parsed.success) {
      defaults = parsed.data;
      return;
    }
    const rest = DefaultsSchema.partial({ wtRoot: true }).safeParse(data);
    if (rest.success && !(data as { wtRoot?: unknown }).wtRoot) {
      defaults = rest.data;
      wtRootErrors.push(formatZod(source, parsed.error));
    } else errors.push(formatZod(source, parsed.error));
  };
  const privateDefaults = machine?.registry.packs?.worktrees;
  let hasDefaults = Boolean(privateDefaults);
  if (privateDefaults) readDefaults(`${MACHINE_PATH} packs.worktrees`, privateDefaults);
  else if (!fs.existsSync(defaultsFile)) {
    wtRootErrors.push(`${defaultsFile}: missing (it sets wtRoot)`);
  } else {
    hasDefaults = true;
    try {
      readDefaults(defaultsFile, readYaml(defaultsFile));
    } catch (e) {
      errors.push((e as Error).message);
    }
  }

  const keys = projectKeys(home);
  for (const { manifest } of documents.canonical) keys?.add(manifest.key);
  const repos: RepoProfile[] = [];
  const dirState = stateAt(dir);
  if (dirState === "file") errors.push(`${dir}: a file stands where the profiles folder should be`);
  let listed: string[] = [];
  let unlisted = dirState !== "dir" && dirState !== "missing";
  if (dirState === "dir") {
    try {
      listed = fs.readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f)).sort();
    } catch (e) {
      unlisted = true;
      errors.push(`${dir}: cannot be listed (${errorCode(e)})`);
    }
  }
  const files: { file: string; key: string; data?: unknown }[] = listed
    .filter((f) => f !== DEFAULTS_FILE)
    .map((f) => ({ file: path.join(dir, f), key: f.replace(/\.ya?ml$/i, "") }));
  const uses = hasDefaults || unlisted || listed.length > 0 || pathState(newDefaults) !== "missing" || documents.legacy.length > 0
    || documents.canonical.some(({ manifest }) => manifest.repos?.some((r) => r.packs?.worktrees));
  for (const { directory, data } of documents.legacy) {
    const file = path.join(home, directory, "project.yaml");
    const project = (data as { project?: unknown }).project;
    if (typeof project !== "string") errors.push(`${file}: project: must name a task project key`);
    else files.push({ file, key: project, data });
  }
  const seenKeys = new Map<string, string>();
  // Without a readable machine registry no canonical repo can be bound; the error above says why.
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
    if (defaults?.wtRoot && samePath(r.base, defaults.wtRoot)) errors.push(`${r.file}: repo ${r.name}: base cannot be the wtRoot`);
  }
  if (!repos.length && !errors.length && !wtRootErrors.length) warnings.push(`${dir}: no project files yet`);

  return {
    dir,
    defaults: defaults?.wtRoot ? (defaults as Defaults) : null,
    repos,
    errors: errors.map(maskText),
    linked,
    wtRootErrors: wtRootErrors.map(maskText),
    warnings,
    uses,
  };
}

/**
 * The profiles for a reader that acts on them. Throws ProfileError listing every problem found
 * (all files are checked before it throws).
 */
export function loadProfiles(home: string): Profiles {
  const { dir, defaults, repos, errors, wtRootErrors, warnings } = readProfiles(home);
  const problems = [...wtRootErrors, ...errors];
  if (problems.length || !defaults) throw new ProfileError(`Invalid profiles:\n${problems.join("\n")}`);
  // Git mostly names a folder without links. `protected` stays as written: it is compared by every name (maySame).
  const real = repos.map((r) => ({ ...r, base: realOr(r.base) }));
  return { home, dir, defaults: { ...defaults, wtRoot: realOr(defaults.wtRoot) }, wtRootWritten: defaults.wtRoot, repos: real, warnings };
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
