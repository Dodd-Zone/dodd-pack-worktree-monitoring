// Review routing (plan section 5; docs/worktrees.md, "Review tiers"): one tier,
// T0 to T4, for a worktree's change, from its diff against the merge base with
// baseRef, the profile's `review` globs and the author's harness. `wt land`
// writes it into the PR body and enforces T4 (draft PR, a Needs-you question).
//
// The rules are evaluated from the highest risk down (REVIEW_ORDER), so a small
// change that deletes a test is still T4; a docs-only change is T0 unless it
// hits a T4 rule. Every rule that matched is reported, not only the winner.

import fs from "node:fs";
import path from "node:path";
import { git, gitOut } from "./exec.ts";
import { isTestFile, mergeBaseOf } from "./verify.ts";
import { context, repoForPath, type WtOptions } from "./wt.ts";
import { readRecords } from "./records.ts";
import { normPath } from "./profiles.ts";
import { globToRegExp, matchesAny } from "./glob.ts";
import { maskSecrets } from "./mask.ts";

/** Below this many changed lines (added + deleted), with nothing riskier, the change is T0. */
export const SMALL_CHANGE_LINES = 20;
/** Above this many changed lines the change is at least T2. */
export const LARGE_CHANGE_LINES = 300;

export type Tier = "T0" | "T1" | "T2" | "T3" | "T4";

export const TIERS: Record<Tier, { name: string; action: string }> = {
  T0: { name: "none", action: "verify only" },
  T1: { name: "agent review", action: "an agent review (/code-review) in a fresh context" },
  T2: { name: "cross-model", action: "a review by another model: Claude reviews Codex output; Codex reviews Claude output only as a second opinion" },
  T3: { name: "run it", action: "start the app or the failing repro and attach the proof" },
  T4: { name: "human review", action: "a person reviews it; the PR stays a draft and nothing merges without them" },
};

/** Rule groups in the order they are tried; the first group that matches sets the tier. */
export const REVIEW_ORDER: Array<{ rule: string; tier: Tier }> = [
  { rule: "high-risk", tier: "T4" },
  { rule: "docs-only", tier: "T0" },
  { rule: "run-it", tier: "T3" },
  { rule: "large-or-codex", tier: "T2" },
  { rule: "small", tier: "T0" },
  { rule: "ordinary", tier: "T1" },
];

/** T4 paths every repo has, besides the profile's `review.high-risk` globs. */
export const BUILTIN_HIGH_RISK: Array<{ re: RegExp; why: string }> = [
  { re: /^\.github\/workflows\//, why: "CI workflow" },
  { re: /(^|\/)(\.gitlab-ci\.yml|Jenkinsfile|azure-pipelines\.ya?ml|\.circleci\/|\.teamcity\/|\.buildkite\/)/, why: "CI config" },
  { re: /(^|\/)migrations?\//i, why: "migration" },
  { re: /(^|[/._-])(auth|oauth2?|sso|saml|jwt|login|credentials?|secrets?)([/._-]|$)/i, why: "auth or secrets" },
  { re: /(^|\/)\.env(?!\.(example|sample|template)$)(\.[^/]*)?$/i, why: "environment file" },
  { re: /(^|[/._-])(prod|production)([._-][^/]*)?\.(ya?ml|json|toml|ini|env|tfvars)$|(^|\/)(prod|production)\/[^/]*\.(ya?ml|json|toml|ini|env|tfvars)$|appsettings\.Production\.json$/i, why: "production config" },
];

const DOCS_RE = [/\.(md|mdx|markdown|txt|rst|adoc)$/i, /^(docs|content)\//];
const FIX_SUBJECT_RE = /^fix(\([^)]*\))?!?:/i;
const CODEX_TRAILER_RE = /^co-authored-by:.*\bcodex\b/im;

export { globToRegExp, matchesAny };

export interface ChangedFile {
  path: string;
  /** For a rename, the old path. */
  from?: string;
  status: string;
  added: number;
  deleted: number;
}

export interface ClassifyInput {
  files: ChangedFile[];
  branch: string | null;
  /** Commit messages on the branch since the merge base. */
  messages: string[];
  /** The author's harness, when known (`codex`, `claude`, `manual`). */
  harness: string | null;
  highRisk: string[];
  runApp: string[];
  fixPrefix: string;
  /** The profile's `verify.generated` globs: a test file deleted under them is not a T4 reason (the other T4 rules still apply). */
  generated?: string[];
}

export interface TierMatch {
  tier: Tier;
  rule: string;
  reason: string;
}

export interface ReviewTier {
  tier: Tier;
  name: string;
  action: string;
  /** Why this tier: the reasons of the winning rule. */
  reasons: string[];
  /** Every rule that matched, in REVIEW_ORDER. */
  matched: TierMatch[];
  changedLines: number;
  files: number;
}

/** The tier for a change; pure, so every rule is testable without git. */
export function classify(input: ClassifyInput): ReviewTier {
  const matched: TierMatch[] = [];
  const add = (rule: string, reason: string) => matched.push({ tier: REVIEW_ORDER.find((r) => r.rule === rule)!.tier, rule, reason });
  const changedLines = input.files.reduce((n, f) => n + f.added + f.deleted, 0);
  const paths = (f: ChangedFile) => [f.path, ...(f.from ? [f.from] : [])];

  // T4
  for (const f of input.files) {
    for (const p of paths(f)) {
      const g = matchesAny(p, input.highRisk);
      if (g) add("high-risk", `${p} matches the profile's high-risk glob ${g}`);
      const b = BUILTIN_HIGH_RISK.find((x) => x.re.test(p));
      if (b) add("high-risk", `${p}: ${b.why}`);
    }
    if (f.status.startsWith("D") && isTestFile(f.path) && !matchesAny(f.path, input.generated ?? [])) add("high-risk", `${f.path}: test file deleted`);
  }
  // T0, docs only
  if (input.files.length && input.files.every((f) => paths(f).every((p) => DOCS_RE.some((re) => re.test(p)))))
    add("docs-only", `docs or content only (${input.files.length} file${input.files.length === 1 ? "" : "s"})`);
  // T3
  for (const f of input.files) {
    const g = matchesAny(f.path, input.runApp);
    if (g) add("run-it", `${f.path} matches the profile's run-app glob ${g}`);
  }
  if (input.branch?.startsWith(input.fixPrefix)) add("run-it", `bug fix (branch ${input.branch})`);
  else {
    const fix = input.messages.find((m) => FIX_SUBJECT_RE.test(m.trim()));
    if (fix) add("run-it", `bug fix (commit "${maskSecrets(fix).trim().split(/\r?\n/)[0]}")`);
  }
  // T2
  if (changedLines > LARGE_CHANGE_LINES) add("large-or-codex", `${changedLines} changed lines (> ${LARGE_CHANGE_LINES})`);
  if (input.harness === "codex") add("large-or-codex", "authored by Codex (worktree record)");
  else if (input.messages.some((m) => CODEX_TRAILER_RE.test(m))) add("large-or-codex", "authored by Codex (Co-Authored-By trailer)");
  // T0, small
  if (changedLines < SMALL_CHANGE_LINES) add("small", `${changedLines} changed line${changedLines === 1 ? "" : "s"} (< ${SMALL_CHANGE_LINES})`);
  // T1
  add("ordinary", input.files.length ? "an ordinary code change" : "no changes against the base");

  const winner = REVIEW_ORDER.find((r) => matched.some((m) => m.rule === r.rule))!;
  const tier = winner.tier;
  const reasons = matched.filter((m) => m.rule === winner.rule).map((m) => m.reason);
  return { tier, name: TIERS[tier].name, action: TIERS[tier].action, reasons: [...new Set(reasons)], matched, changedLines, files: input.files.length };
}

function changedFiles(wt: string, mergeBase: string, env: NodeJS.ProcessEnv): ChangedFile[] {
  const q = ["-c", "core.quotepath=off"];
  const counts = new Map<string, { added: number; deleted: number }>();
  for (const line of (gitOut(wt, [...q, "diff", "--numstat", "-M", "--no-color", "--no-ext-diff", mergeBase], env) ?? "").split(/\r?\n/)) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) continue;
    // A rename shows as "old => new" or "dir/{old => new}/x".
    const p = m[3].includes(" => ") ? m[3].replace(/\{([^{}]*) => ([^{}]*)\}/, "$2").replace(/^.* => /, "").replace(/\/\//g, "/") : m[3];
    counts.set(p, { added: m[1] === "-" ? 0 : Number(m[1]), deleted: m[2] === "-" ? 0 : Number(m[2]) });
  }
  const files: ChangedFile[] = [];
  for (const line of (gitOut(wt, [...q, "diff", "--name-status", "-M", "--no-color", "--no-ext-diff", mergeBase], env) ?? "").split(/\r?\n/)) {
    const parts = line.split("\t");
    if (parts.length < 2) continue;
    const status = parts[0];
    const p = parts[parts.length - 1];
    const c = counts.get(p) ?? { added: 0, deleted: 0 };
    files.push({ path: p, ...(status.startsWith("R") || status.startsWith("C") ? { from: parts[1] } : {}), status, ...c });
  }
  const others = git(wt, ["ls-files", "--others", "--exclude-standard", "-z"], env).stdout.split("\0").filter(Boolean);
  for (const rel of others) {
    let added = 0;
    try {
      const st = fs.statSync(path.join(wt, rel));
      if (st.isFile() && st.size < 2 * 1024 * 1024) added = fs.readFileSync(path.join(wt, rel), "utf8").split(/\r?\n/).filter((l, i, a) => i < a.length - 1 || l !== "").length;
    } catch {
      // unreadable: counted as a file with no lines
    }
    files.push({ path: rel.replace(/\\/g, "/"), status: "A", added, deleted: 0 });
  }
  return files;
}

export interface ReviewTierArgs {
  path?: string;
  /** Override the author's harness (else the worktree record's). */
  harness?: string;
}

export interface ReviewTierResult extends ReviewTier {
  repo: string;
  path: string;
  branch: string | null;
  baseRef: string;
  mergeBase: string | null;
  harness: string | null;
}

/** The review tier of a worktree's change (committed, uncommitted and untracked, against the merge base with baseRef). */
export function reviewTier(args: ReviewTierArgs = {}, opts: WtOptions = {}): ReviewTierResult {
  const c = context(opts);
  const top = gitOut(path.resolve(args.path ?? process.cwd()), ["rev-parse", "--show-toplevel"], c.env);
  const abs = path.resolve(top ?? args.path ?? process.cwd());
  const repo = repoForPath(c, abs);
  const branch = gitOut(abs, ["symbolic-ref", "--short", "HEAD"], c.env);
  const mergeBase = mergeBaseOf(abs, repo.baseRef, c.env);
  const harness = args.harness ?? readRecords(c.home).get(normPath(abs))?.harness ?? null;
  const files = mergeBase ? changedFiles(abs, mergeBase, c.env) : [];
  const messages = mergeBase
    ? (gitOut(abs, ["log", "--format=%B%x00", `${mergeBase}..HEAD`], c.env) ?? "").split("\0").map((m) => m.trim()).filter(Boolean)
    : [];
  const t = classify({ files, branch, messages, harness, highRisk: repo.review["high-risk"], runApp: repo.review["run-app"], fixPrefix: repo.branchPrefix.fix, generated: repo.verify.generated });
  if (!mergeBase) t.reasons.push(`no merge base with ${repo.baseRef}: the diff could not be read`);
  return { ...t, repo: repo.name, path: abs, branch, baseRef: repo.baseRef, mergeBase, harness };
}

/** The PR-body section for a tier. */
export function reviewMarkdown(t: ReviewTier, reviewer?: string): string {
  const lines = [`## Review tier: ${t.tier} (${t.name})`, "", `Needs: ${t.action}.`, "", ...t.reasons.map((r) => `- ${r}`)];
  const also = t.matched.filter((m) => !t.reasons.includes(m.reason) && m.rule !== "ordinary");
  if (also.length) lines.push("", "Also matched:", ...also.map((m) => `- ${m.tier}: ${m.reason}`));
  lines.push("", `${t.changedLines} changed lines in ${t.files} file${t.files === 1 ? "" : "s"}. Rules and thresholds: docs/worktrees.md, "Review tiers".`);
  if (t.tier === "T4") lines.push("", `**T4: opened as a draft. ${reviewer ? `${reviewer} must` : "A person must"} review it before it is marked ready or merged.**`);
  return lines.join("\n") + "\n";
}
