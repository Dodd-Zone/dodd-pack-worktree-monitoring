// dodd wt verify: run a worktree's profile verify commands, check the diff for
// test gaming, and write an evidence block (docs/worktrees.md, "Verify" and
// "Deep verify").
//
//   <workspace>/.dodd/verify/<repo>/<branch-slug>.md    the evidence block (also printed)
//   <workspace>/.dodd/verify/<repo>/<branch-slug>.json  the same as data, plus the
//                                                       worktree fingerprint after the run
//
// Levels are ordered quick < full < deep: --full runs quick then full, --deep
// runs quick, full, then deep. The fingerprint (HEAD, status, diff and untracked
// contents) and the level let `--if-changed` (the Stop hook) skip a worktree
// nothing has touched since a verify at that level or higher, and let `wt land`
// tell whether the evidence its review tier asks for is fresh.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stateDirOf, writeFileAtomic } from "./core.ts";
import { git, gitOut, runShell, tail } from "./exec.ts";
import { matchesAny, withoutBraces } from "./glob.ts";
import { maskText } from "./mask.ts";
import { CHANGED, placeholderProblem } from "./placeholders.ts";
import type { RepoProfile } from "./profiles.ts";
import { shQuote } from "./provider.ts";
import { approvedList, readPin, resolvedCommands, type CheckPinInfo } from "./pin.ts";
import { context, repoForPath, type VerifyEvidence, type WtOptions } from "./wt.ts";

/** Lines of output kept per command. */
export const VERIFY_TAIL_LINES = 40;
/** Untracked files larger than this are fingerprinted by size and mtime, not content. */
const FINGERPRINT_MAX_BYTES = 2 * 1024 * 1024;
/** cmd.exe refuses longer command lines (8191); a placeholder that expands past this fails the command instead. */
export const MAX_COMMAND_CHARS = 8000;

/** Paths that are test files, for the anti-gaming check. Forward slashes, repo-relative. */
export const TEST_FILE_PATTERNS: RegExp[] = [
  /(^|\/)(__tests__|tests?|specs?|e2e|cypress)\//i,
  /\.(test|spec|cy|e2e)\.[cm]?[jt]sx?$/i,
  /(^|[/.])selftest\.[cm]?[jt]s$/i,
  /(^|\/)test_[^/]*\.py$/i,
  /_test\.(py|go)$/i,
  /(Tests?|IT)\.(java|kt|cs)$/,
];

/** Added lines that switch a test off or narrow a run to one test. */
export const SKIP_MARKERS: Array<{ re: RegExp; label: string }> = [
  { re: /\.(skip|only)\s*\(/, label: ".skip( / .only(" },
  { re: /\b(xit|xdescribe|xtest|fdescribe)\s*\(/, label: "xit( / xdescribe(" },
  { re: /@Ignore\b/, label: "@Ignore" },
  { re: /\[\s*Ignore\s*[\](]/, label: "[Ignore]" },
  { re: /\[\s*Fact\s*\(\s*Skip\s*=/, label: "[Fact(Skip=)]" },
  { re: /pytest\.mark\.skip/, label: "pytest.mark.skip" },
];

/** A line that asserts something. */
export const ASSERTION_RE = /\b(expect|assert\w*)\s*[(.]|^\s*assert\s/;

/** In the latest commit message: lets a reviewed gaming finding through, reported in the evidence. */
export const ALLOW_RE = /^verify-allow:\s*(.+)$/im;

export function isTestFile(rel: string): boolean {
  const p = rel.replace(/\\/g, "/");
  return TEST_FILE_PATTERNS.some((re) => re.test(p));
}

export interface GamingFinding {
  kind: "deleted-test" | "skip-marker" | "assertions-removed";
  file: string;
  detail: string;
}

export interface GamingCheck {
  /** The merge base with baseRef the diff is taken from; null when it cannot be found. */
  mergeBase: string | null;
  findings: GamingFinding[];
  /** Findings under a `verify.generated` path: reported, never failing (absent when there are none). */
  info?: GamingFinding[];
  /** The `verify-allow:` reason from the latest commit, when there is one. */
  allowed: string | null;
  ok: boolean;
  note?: string;
}

export type VerifyMode = "quick" | "full" | "deep";
export const VERIFY_LEVELS: VerifyMode[] = ["quick", "full", "deep"];

/** Whether evidence at `have` covers a request for `want` (quick < full < deep). */
export function levelCovers(have: VerifyMode | undefined, want: VerifyMode): boolean {
  return have !== undefined && VERIFY_LEVELS.indexOf(have) >= VERIFY_LEVELS.indexOf(want);
}

export interface VerifyArgs {
  /** The worktree; default the current directory. */
  path?: string;
  mode?: VerifyMode;
  /** Skip when the worktree is unchanged since its last verify at this level or higher (or has no changes vs base). */
  ifChanged?: boolean;
  /** Replay a run: the seed for DODD_TEST_SEED and `{seed}` (default: a random 32-bit one). */
  seed?: number;
  /**
   * Run only the approved command list (the Stop hook, `wt land`, `--approved`): a list that is not approved runs nothing,
   * and a changed working list runs the approved one. Without it the working profile runs, as a person typing `wt verify` expects.
   */
  pinned?: boolean;
}

export type CommandStatus = "pass" | "fail" | "skipped";

export interface CommandEvidence extends VerifyEvidence {
  ms: number;
  /** The level the command belongs to (absent in evidence written before levels). */
  level?: VerifyMode;
  status?: CommandStatus;
  /** The command as run, when a placeholder changed it. */
  expanded?: string;
  /** The line was refused as it is written, before any command ran. */
  refused?: true;
}

export interface QuarantineNote {
  test: string;
  reason: string;
  until: string;
  by: string;
  /** Expired entries are ignored (and say so). */
  expired: boolean;
}

export interface VerifyResult {
  repo: string;
  path: string;
  branch: string | null;
  head: string | null;
  mode: VerifyMode;
  /** The same as mode: the level this evidence is for. */
  level: VerifyMode;
  /** DODD_TEST_SEED and `{seed}` for this run. */
  seed: number | null;
  /** Whether DODD_TEST_SEED was exported (the profile's verify.seed). */
  seedExported: boolean;
  at: string;
  /** Set when nothing ran (`--if-changed`): why. */
  skipped?: string;
  ok: boolean;
  commands: CommandEvidence[];
  /** Commands not run because an earlier one failed. */
  notRun: string[];
  gaming: GamingCheck;
  /** The profile's flaky.quarantine entries, active and expired. */
  quarantine: QuarantineNote[];
  /** The first failing command, if any. */
  failed?: { command: string; exit: number; tail: string; refused?: true };
  evidenceFile: string;
  /** Whether the commands matched what the owner approved. */
  checkPin?: CheckPinInfo;
  markdown: string;
  fingerprint: string;
}

export function evidencePaths(home: string, repo: string, branch: string | null, head: string | null): { md: string; json: string } {
  const slug = (branch ?? `detached-${(head ?? "unknown").slice(0, 8)}`).replace(/[\\/:*?"<>|\s]+/g, "-");
  const dir = path.join(stateDirOf(home), "verify", repo);
  return { md: path.join(dir, `${slug}.md`), json: path.join(dir, `${slug}.json`) };
}

/** HEAD, status, the diff against HEAD and untracked contents, hashed. */
export function fingerprint(wt: string, env: NodeJS.ProcessEnv): string {
  const h = crypto.createHash("sha256");
  h.update(gitOut(wt, ["rev-parse", "HEAD"], env) ?? "no-head");
  h.update("\0");
  h.update(git(wt, ["-c", "core.quotepath=off", "status", "--porcelain=v1", "--untracked-files=all"], env).stdout);
  h.update("\0");
  h.update(git(wt, ["-c", "core.quotepath=off", "diff", "HEAD", "--no-color", "--no-ext-diff", "--binary"], env).stdout);
  for (const rel of untracked(wt, env)) {
    const abs = path.join(wt, rel);
    h.update(`\0${rel}\0`);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      if (st.size > FINGERPRINT_MAX_BYTES) h.update(`${st.size}:${st.mtimeMs}`);
      else h.update(fs.readFileSync(abs));
    } catch {
      h.update("unreadable");
    }
  }
  return h.digest("hex");
}

function untracked(wt: string, env: NodeJS.ProcessEnv): string[] {
  const r = git(wt, ["ls-files", "--others", "--exclude-standard", "-z"], env);
  return r.code === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

export function mergeBaseOf(wt: string, baseRef: string, env: NodeJS.ProcessEnv): string | null {
  return gitOut(wt, ["merge-base", "HEAD", baseRef], env);
}

/** Whether the worktree differs from the merge base at all (commits, edits, new files). */
export function hasChanges(wt: string, mergeBase: string | null, env: NodeJS.ProcessEnv): boolean {
  const head = gitOut(wt, ["rev-parse", "HEAD"], env);
  if (!mergeBase || head !== mergeBase) return true;
  return Boolean(gitOut(wt, ["status", "--porcelain", "--untracked-files=all"], env));
}

/**
 * Files that exist and differ from the merge base (committed, uncommitted and
 * untracked; deleted files left out), repo-relative with forward slashes,
 * sorted, minus the `generated` globs. What `{changed}` expands to.
 */
export function changedPaths(wt: string, mergeBase: string | null, env: NodeJS.ProcessEnv, generated: string[] = []): string[] {
  const out = new Set<string>();
  if (mergeBase) {
    const r = git(wt, ["-c", "core.quotepath=off", "diff", "--name-only", "--diff-filter=d", "-z", mergeBase], env);
    for (const p of r.stdout.split("\0")) if (p) out.add(p.replace(/\\/g, "/"));
  }
  for (const p of untracked(wt, env)) out.add(p.replace(/\\/g, "/"));
  return [...out].filter((p) => !matchesAny(p, generated)).sort();
}

/**
 * The anti-gaming check: against the merge base with baseRef, including
 * uncommitted and untracked files, fail on deleted test files, added skip/only
 * markers in test files, and fewer assertion lines in test files than before.
 * Findings under a `generated` glob go to `info` instead (reported, never
 * failing). A `verify-allow: <reason>` line in the latest commit message (on a
 * commit of this branch) lets the findings through; they stay in the evidence.
 */
export function gamingCheck(wt: string, baseRef: string, env: NodeJS.ProcessEnv, generated: string[] = []): GamingCheck {
  const mergeBase = mergeBaseOf(wt, baseRef, env);
  if (!mergeBase) return { mergeBase: null, findings: [], allowed: null, ok: true, note: `no merge base with ${baseRef}; diff check skipped` };
  const all: GamingFinding[] = [];
  const q = ["-c", "core.quotepath=off"];

  const names = git(wt, [...q, "diff", "--name-status", "-M", "--no-color", "--no-ext-diff", mergeBase], env).stdout;
  for (const line of names.split(/\r?\n/)) {
    const [status, file] = line.split("\t");
    if (status === "D" && file && isTestFile(file)) all.push({ kind: "deleted-test", file, detail: "test file deleted" });
  }

  const added = new Map<string, string[]>();
  const removed = new Map<string, string[]>();
  const push = (m: Map<string, string[]>, f: string, l: string) => {
    const a = m.get(f);
    if (a) a.push(l);
    else m.set(f, [l]);
  };
  const diff = git(wt, [...q, "diff", "-M", "--unified=0", "--no-color", "--no-ext-diff", mergeBase], env).stdout;
  let file: string | null = null;
  let inHeader = false;
  for (const raw of diff.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("diff --git ")) {
      inHeader = true;
      file = null;
      const m = / b\/(.+)$/.exec(line);
      if (m) file = m[1];
      continue;
    }
    if (inHeader) {
      if (line.startsWith("+++ ")) {
        const p = line.slice(4);
        if (p.startsWith("b/")) file = p.slice(2);
      }
      if (line.startsWith("@@")) inHeader = false;
      continue;
    }
    if (!file || !isTestFile(file)) continue;
    if (line.startsWith("+")) push(added, file, line.slice(1));
    else if (line.startsWith("-")) push(removed, file, line.slice(1));
  }
  for (const rel of untracked(wt, env)) {
    if (!isTestFile(rel)) continue;
    try {
      const st = fs.statSync(path.join(wt, rel));
      if (!st.isFile() || st.size > FINGERPRINT_MAX_BYTES) continue;
      for (const l of fs.readFileSync(path.join(wt, rel), "utf8").split(/\r?\n/)) push(added, rel.replace(/\\/g, "/"), l);
    } catch {
      // unreadable: nothing to check
    }
  }

  for (const [f, lines] of added) {
    for (const marker of SKIP_MARKERS) {
      const hit = lines.find((l) => marker.re.test(l));
      if (hit) all.push({ kind: "skip-marker", file: f, detail: `added ${marker.label}: ${maskText(hit).trim().slice(0, 120)}` });
    }
  }

  // Assertion counts: generated files are summed apart, so a regenerated mirror
  // cannot hide (or cause) a net removal in the real tests.
  const isGen = (f: string) => matchesAny(f, generated) !== null;
  for (const gen of [false, true]) {
    let addedAsserts = 0;
    let removedAsserts = 0;
    const perFile = new Map<string, number>();
    for (const [f, lines] of removed) {
      if (isGen(f) !== gen) continue;
      const n = lines.filter((l) => ASSERTION_RE.test(l)).length;
      removedAsserts += n;
      perFile.set(f, (perFile.get(f) ?? 0) - n);
    }
    for (const [f, lines] of added) {
      if (isGen(f) !== gen) continue;
      const n = lines.filter((l) => ASSERTION_RE.test(l)).length;
      addedAsserts += n;
      perFile.set(f, (perFile.get(f) ?? 0) + n);
    }
    if (removedAsserts > addedAsserts) {
      const worst = [...perFile.entries()].filter(([, n]) => n < 0).sort((a, b) => a[1] - b[1]).slice(0, 5);
      all.push({
        kind: "assertions-removed",
        file: worst.map(([f]) => f).join(", ") || "(test files)",
        detail: `assertion lines in ${gen ? "generated " : ""}test files: ${removedAsserts} removed, ${addedAsserts} added (net -${removedAsserts - addedAsserts}); ${worst.map(([f, n]) => `${f} ${n}`).join(", ")}`,
      });
    }
  }

  const findings = all.filter((f) => !f.file.split(", ").every(isGen));
  const info = all.filter((f) => f.file.split(", ").every(isGen));

  let allowed: string | null = null;
  const head = gitOut(wt, ["rev-parse", "HEAD"], env);
  if (head && head !== mergeBase) {
    const msg = gitOut(wt, ["log", "-1", "--format=%B"], env) ?? "";
    const m = ALLOW_RE.exec(msg);
    if (m) allowed = maskText(m[1]).trim();
  }
  return { mergeBase, findings, ...(info.length ? { info } : {}), allowed, ok: findings.length === 0 || allowed !== null };
}

/** A path as one shell argument: literal in `sh`; double-quoted for cmd.exe, where a file name holds no quote. */
function quoteArg(p: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? `"${p.replace(/"/g, "")}"` : shQuote(p);
}

export interface Expansion {
  /** The command to run; absent when it is skipped. */
  command?: string;
  /** Why the command is skipped (a placeholder expanded to nothing). */
  skip?: string;
  /** Why the command cannot run (quotes around a placeholder, too long after expansion). */
  error?: string;
}

/**
 * Expand `{seed}`, `{changed}` and `{changed:<glob>}` in a profile command.
 * A changed-file placeholder that expands to nothing skips the command, never
 * runs it with an empty argument. `changed` is computed only when needed.
 * On Linux and macOS a placeholder inside quotes is an error, whether files match or not.
 */
export function expandCommand(command: string, seed: number, changed: () => string[], platform: NodeJS.Platform = process.platform): Expansion {
  const problem = placeholderProblem(command, platform);
  if (problem) return { error: problem };
  let skip: string | undefined;
  let out = command.replace(/\{seed\}/g, String(seed));
  out = out.replace(CHANGED, (_m, glob?: string) => {
    const globs = glob ? withoutBraces(glob.trim()) : [];
    const files = glob ? changed().filter((f) => matchesAny(f, globs)) : changed();
    if (!files.length) skip ??= glob ? `no changed files match ${glob.trim()}` : "no changed files";
    return files.map((f) => quoteArg(f, platform)).join(" ");
  });
  if (skip) return { skip };
  if (platform === "win32" && out.length > MAX_COMMAND_CHARS) return { error: `the command is ${out.length} characters after expansion, over the ${MAX_COMMAND_CHARS} cmd.exe allows; narrow the glob` };
  return { command: out };
}

/** The verify lines of a check list that can't run as they are written. A `setup` has no placeholders. */
export function refusedLines(list: { label: string; command: string }[], platform?: NodeJS.Platform): { level: VerifyMode; command: string; problem: string }[] {
  return list.flatMap(({ label, command }) => {
    const level = VERIFY_LEVELS.find((l) => label === `verify.${l}`);
    const problem = level ? placeholderProblem(command, platform) : null;
    return level && problem ? [{ level, command, problem }] : [];
  });
}

/** A random 32-bit seed. */
export function randomSeed(): number {
  return crypto.randomInt(0, 2 ** 32);
}

/** The local calendar day (YYYY-MM-DD) of `d`. */
function localDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The profile's quarantine entries, each marked expired when `until` is before today. */
export function quarantineNotes(repo: Pick<RepoProfile, "flaky">, now: Date): QuarantineNote[] {
  const today = localDay(now);
  return (repo.flaky?.quarantine ?? []).map((q) => ({ ...q, expired: q.until < today }));
}

function fence(text: string): string {
  return `\`\`\`text\n${text.replace(/```/g, "'''") || "(no output)"}\n\`\`\``;
}

const levelsUpTo = (mode: VerifyMode) => VERIFY_LEVELS.slice(0, VERIFY_LEVELS.indexOf(mode) + 1);

export function verifyMarkdown(r: Omit<VerifyResult, "markdown">): string {
  const out: string[] = [];
  out.push(`## Verify (${r.mode}): ${r.ok ? "PASS" : "FAIL"}`);
  out.push("");
  out.push(`- repo: ${r.repo}`);
  out.push(`- worktree: \`${r.path}\``);
  out.push(`- branch: ${r.branch ?? "(detached)"} at ${r.head?.slice(0, 12) ?? "?"}`);
  out.push(`- at: ${r.at}`);
  out.push(`- level: ${r.level} (${levelsUpTo(r.level).join(" + ")})`);
  if (r.checkPin) out.push(`- check pin: ${r.checkPin.state}${r.checkPin.digest ? ` (approved list ${r.checkPin.digest.slice(0, 12)})` : ""}${r.checkPin.reason ? `: ${r.checkPin.reason}` : ""}`);
  if (r.seed !== null)
    out.push(`- seed: ${r.seed}${r.seedExported ? " (DODD_TEST_SEED)" : " (DODD_TEST_SEED not exported: verify.seed off)"}; replay: \`wt verify --${r.mode} --seed ${r.seed}\``);
  out.push(`- diff base: ${r.gaming.mergeBase ? r.gaming.mergeBase.slice(0, 12) : "(none)"}`);
  out.push("");
  if (!r.commands.length) out.push(`No \`verify.${levelsUpTo(r.mode).join("/")}\` commands in the profile.`);
  for (const c of r.commands) {
    const lvl = c.level ? `[${c.level}] ` : "";
    if (c.status === "skipped") {
      out.push(`### ${lvl}\`${c.command}\`: skipped (${c.tail})`);
      out.push("");
      continue;
    }
    out.push(c.refused ? `### ${lvl}\`${c.command}\`: refused` : `### ${lvl}\`${c.command}\`: ${c.status ?? (c.exit === 0 ? "pass" : "fail")}, exit ${c.exit} (${(c.ms / 1000).toFixed(1)} s)`);
    out.push("");
    if (c.expanded && c.expanded !== c.command) {
      out.push(`ran: \`${c.expanded.length > 400 ? `${c.expanded.slice(0, 400)}...` : c.expanded}\``);
      out.push("");
    }
    out.push(fence(c.tail));
    out.push("");
  }
  if (r.notRun.length) {
    out.push(`Not run (${r.commands.some((c) => c.refused) ? "a line was refused" : "an earlier command failed"}): ${r.notRun.map((c) => `\`${c}\``).join(", ")}`);
    out.push("");
  }
  out.push(`### Test-gaming check: ${r.gaming.findings.length ? (r.gaming.allowed ? "findings allowed" : "FAIL") : "clean"}`);
  out.push("");
  if (r.gaming.note) out.push(`- ${r.gaming.note}`);
  for (const f of r.gaming.findings) out.push(`- ${f.kind}: \`${f.file}\`: ${f.detail}`);
  if (r.gaming.allowed) out.push(`- allowed by \`verify-allow: ${r.gaming.allowed}\` in the latest commit message`);
  if (!r.gaming.findings.length && !r.gaming.note) out.push("- no deleted tests, no added skip/only markers, no net removal of assertions");
  if (r.gaming.findings.length && !r.gaming.allowed) out.push("- fix it, or add a `verify-allow: <reason>` line to the latest commit message if a reviewer should accept it");
  for (const f of r.gaming.info ?? []) out.push(`- information (generated path, verify.generated): ${f.kind}: \`${f.file}\`: ${f.detail}`);
  out.push("");
  if (r.quarantine.length) {
    out.push("### Quarantine (flaky.quarantine)");
    out.push("");
    out.push("- listed only: the runner adapters that run quarantined tests apart are not in this release, so these tests still run and fail as usual");
    for (const q of r.quarantine)
      out.push(`- ${q.expired ? "EXPIRED, ignored" : "active"}: \`${q.test}\` until ${q.until} (by ${q.by}): ${q.reason}`);
    out.push("");
  }
  return out.join("\n");
}

export interface Sidecar {
  fingerprint: string;
  /** Kept for readers from before levels; equal to level. */
  mode: VerifyMode;
  /** Absent in sidecars written before levels: read as `mode`. */
  level?: VerifyMode;
  ok: boolean;
  at: string;
  head: string | null;
  seed?: number | null;
  checkPin?: CheckPinInfo;
  /** The digest of the approved list whose commands ran; null or absent when the working profile's own ran. */
  ranApproved?: string | null;
  commands?: { level?: VerifyMode; status?: CommandStatus }[];
}

/** Whether a deep command really ran: one whose `{changed}` found no file is skipped, and says nothing about the change. */
export const deepRan = (s: Pick<Sidecar, "commands">): boolean => (s.commands ?? []).some((x) => x.level === "deep" && x.status === "pass");

export function readSidecar(file: string): (Sidecar & { level: VerifyMode }) | null {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8")) as Sidecar;
    return { ...s, level: s.level ?? s.mode ?? "quick" };
  } catch {
    return null;
  }
}

export interface FreshEvidence {
  ok: boolean;
  /** Why the saved evidence does not count (when ok is false). */
  reason?: string;
  /** The approved deep commands were all skipped for exactly this worktree: the same verify again changes nothing. */
  deepSkipped?: true;
  sidecar?: Sidecar & { level: VerifyMode };
  evidenceFile: string;
}

/**
 * Whether the saved evidence of a worktree counts for `want`: written for the
 * worktree as it is now (same fingerprint), at that level or higher, passing, and with the
 * commands of the approved list `approved` (its digest; null: the repo has none).
 */
export function freshEvidence(home: string, repoName: string, wt: string, want: VerifyMode, approved: string | null, env: NodeJS.ProcessEnv): FreshEvidence {
  const branch = gitOut(wt, ["symbolic-ref", "--short", "HEAD"], env);
  const head = gitOut(wt, ["rev-parse", "HEAD"], env);
  const files = evidencePaths(home, repoName, branch, head);
  const s = readSidecar(files.json);
  if (!s) return { ok: false, reason: "no saved verify evidence", evidenceFile: files.md };
  if (s.fingerprint !== fingerprint(wt, env)) return { ok: false, reason: `the saved evidence (${s.level}, ${s.at}) is for an older state of the worktree`, sidecar: s, evidenceFile: files.md };
  if (!levelCovers(s.level, want)) return { ok: false, reason: `the saved evidence is ${s.level}, not ${want}`, sidecar: s, evidenceFile: files.md };
  if (!s.ok) return { ok: false, reason: `the saved ${s.level} verify failed (${s.at})`, sidecar: s, evidenceFile: files.md };
  // Evidence from before `ranApproved` counts when the working commands were the approved ones.
  const ran = s.ranApproved !== undefined ? s.ranApproved : s.checkPin?.state === "match" ? s.checkPin.digest : null;
  if (ran !== approved) return { ok: false, reason: "the saved evidence is from other commands than the approved ones", sidecar: s, evidenceFile: files.md };
  if (want === "deep" && !deepRan(s)) return { ok: false, deepSkipped: true, reason: "every verify.deep command was skipped, because no changed file matched it", sidecar: s, evidenceFile: files.md };
  return { ok: true, sidecar: s, evidenceFile: files.md };
}

/** Run verify in one worktree of a profiled repo. Never throws for a failing command. */
export function verify(args: VerifyArgs = {}, opts: WtOptions = {}): VerifyResult {
  const c = context(opts);
  const mode: VerifyMode = args.mode ?? "quick";
  const top = gitOut(path.resolve(args.path ?? process.cwd()), ["rev-parse", "--show-toplevel"], c.env);
  const abs = path.resolve(top ?? args.path ?? process.cwd());
  const repo = repoForPath(c, abs);
  const branch = gitOut(abs, ["symbolic-ref", "--short", "HEAD"], c.env);
  const headBefore = gitOut(abs, ["rev-parse", "HEAD"], c.env);
  const files = evidencePaths(c.home, repo.name, branch, headBefore);
  const now = c.now();
  const at = now.toISOString();
  const levels = levelsUpTo(mode);
  const { info: checkPin, pin } = readPin(c.home, repo);
  // Pinned (the Stop hook): the approved list is what runs, whatever the working profile says now.
  const planned = pin?.run && args.pinned
    ? levels.flatMap((level) => pin.commands.filter((x) => x.label === `verify.${level}`).map((x) => ({ level, command: x.command })))
    : levels.flatMap((level) => repo.verify[level].map((command) => ({ level, command })));
  // Every line of the list, also of the levels that this run leaves out: one that can't run as it is written stops the run.
  const whole = args.pinned ? (pin.run ? pin.commands : []) : resolvedCommands(repo);
  const refused: CommandEvidence[] = refusedLines(whole).map(({ level, command, problem }) => ({ command, exit: 2, tail: problem, ms: 0, level, status: "fail", refused: true }));
  const generated = repo.verify.generated;
  const quarantine = quarantineNotes(repo, now);

  if (args.ifChanged) {
    const before = fingerprint(abs, c.env);
    const last = readSidecar(files.json);
    const mb = mergeBaseOf(abs, repo.baseRef, c.env);
    let why: string | null = null;
    if (!hasChanges(abs, mb, c.env)) why = `no changes against ${repo.baseRef}`;
    else if (!refused.length && last && last.fingerprint === before && levelCovers(last.level, mode))
      why = `unchanged since the last verify (${last.level}, ${last.at}, ${last.ok ? "pass" : "fail"})`;
    if (why) {
      const r = {
        repo: repo.name, path: abs, branch, head: headBefore, mode, level: mode, seed: last?.seed ?? null, seedExported: false, at, skipped: why, ok: last ? last.ok : true,
        commands: [], notRun: [], gaming: { mergeBase: mb, findings: [], allowed: null, ok: true }, quarantine, evidenceFile: files.md, fingerprint: before, checkPin,
      };
      return { ...r, markdown: `Verify skipped: ${why}.\n` };
    }
  }
  if (args.pinned && pin && !pin.run) {
    // Nothing the owner approved: nothing runs, and the stop is allowed (the hook is fail-open for the session).
    const list = approvedList(c.home, repo);
    const why = "refused" in list ? list.refused : `${repo.project}/${repo.name} has no check commands, so there is nothing to approve; run it without --approved`;
    const r = {
      repo: repo.name, path: abs, branch, head: headBefore, mode, level: mode, seed: null, seedExported: false, at, skipped: why, ok: true,
      commands: [], notRun: [], gaming: { mergeBase: null, findings: [], allowed: null, ok: true }, quarantine, evidenceFile: files.md, fingerprint: fingerprint(abs, c.env), checkPin,
    };
    return { ...r, markdown: `Verify skipped: ${why}.\n` };
  }

  const seed = args.seed ?? randomSeed();
  const seedExported = repo.verify.seed !== "off";
  const runEnv: NodeJS.ProcessEnv = seedExported ? { ...c.env, DODD_TEST_SEED: String(seed) } : { ...c.env };
  if (!seedExported) delete runEnv.DODD_TEST_SEED;
  let changedCache: string[] | null = null;
  const changed = () => (changedCache ??= changedPaths(abs, mergeBaseOf(abs, repo.baseRef, c.env), c.env, generated));

  const commands: CommandEvidence[] = [...refused];
  const notRun: string[] = [];
  for (const x of refused) c.log(`verify: ${x.tail}`);
  for (const { level, command } of planned) {
    if (refused.some((x) => x.level === level && x.command === command)) continue;
    if (commands.some((x) => x.status === "fail")) {
      notRun.push(command);
      continue;
    }
    const x = expandCommand(command, seed, changed);
    if (x.skip) {
      c.log(`verify: ${command} (skipped: ${x.skip})`);
      commands.push({ command, exit: 0, tail: x.skip, ms: 0, level, status: "skipped" });
      continue;
    }
    if (x.error || !x.command) {
      commands.push({ command, exit: 2, tail: x.error ?? "could not expand the command", ms: 0, level, status: "fail" });
      continue;
    }
    c.log(`verify: ${x.command}`);
    const t0 = Date.now();
    const r = runShell(x.command, abs, runEnv);
    commands.push({
      command, exit: r.code, tail: tail(`${r.stdout}${r.stderr ? `\n${r.stderr}` : ""}`, VERIFY_TAIL_LINES), ms: Date.now() - t0, level,
      status: r.code === 0 ? "pass" : "fail", ...(x.command !== command ? { expanded: x.command } : {}),
    });
  }
  const gaming = gamingCheck(abs, repo.baseRef, c.env, generated);
  const bad = commands.find((x) => x.status === "fail");
  const ok = !bad && gaming.ok;
  const head = gitOut(abs, ["rev-parse", "HEAD"], c.env);
  // A commit made while the commands ran was not in front of all of them: this evidence then fits no state of the worktree.
  const moved = head !== headBefore;
  if (moved) c.log("note: the worktree got another commit while the checks ran, so this evidence does not count for it; run verify again");
  const fp = moved ? `moved from ${headBefore ?? "no commit"} during the run` : fingerprint(abs, c.env);
  const base: Omit<VerifyResult, "markdown"> = {
    repo: repo.name, path: abs, branch, head, mode, level: mode, seed, seedExported, at, ok, commands, notRun, gaming, quarantine,
    ...(bad ? { failed: { command: bad.command, exit: bad.exit, tail: bad.tail, ...(bad.refused ? { refused: true as const } : {}) } } : {}),
    evidenceFile: files.md, fingerprint: fp, checkPin,
  };
  const markdown = verifyMarkdown(base);
  fs.mkdirSync(path.dirname(files.md), { recursive: true });
  writeFileAtomic(files.md, markdown);
  const sidecar: Sidecar & { gaming: GamingCheck; quarantine: QuarantineNote[] } = {
    fingerprint: fp, mode, level: mode, ok, at, head, seed, commands, gaming, quarantine, checkPin,
    ranApproved: args.pinned || checkPin.state === "match" ? checkPin.digest : null,
  };
  writeFileAtomic(files.json, `${JSON.stringify(sidecar, null, 2)}\n`);
  return { ...base, markdown };
}
