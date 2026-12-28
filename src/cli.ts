// CLI for dodd wt. Exit codes: 0 ok, 1 the operation stopped (reported), 2 usage or config error.
import path from "node:path";
import { ProfileError } from "./profiles.ts";
import { addFolderLines } from "./add-folder.ts";
import { cleanup, create, land, list, recoverCleanup, resolveHome, status, validateProfiles, WtError, type WtEntry, type WtOptions } from "./wt.ts";
import { taskKeys } from "./tasks.ts";
import { verify } from "./verify.ts";
import { reviewTier } from "./review.ts";

const HELP = `dodd wt: worktrees of profiled repos (docs/worktrees.md)

  wt profiles                         validate profiles/ (read-only: schema, bases, baseRef; no fetch)
  wt create <repo> <slug> [--task <key or T-NNNN>] [--fix] [--from <ref>] [--no-fetch]
  wt list [--all] [--no-pr] [--json]  worktrees under wtRoot (--all: every worktree of every profiled repo)
  wt status <path> [--json]
  wt land <path> [--title <t>] [--body-file <f>] [--draft] [--run-missing] [--json]   (runs the approved checks; T3 needs full evidence, T4 deep; T4: always a draft PR)
  wt verify [--quick|--full|--deep] [--approved] [--if-changed] [--seed N] [--json] [path]   run the profile verify commands (--approved: the approved ones, as wt land asks for) + test-gaming check; evidence in .dodd/verify/
  wt review-tier [--harness <name>] [--json] [path]   the review tier T0-T4 of the change and why (docs/worktrees.md, "Review tiers")
  wt cleanup [--dry-run | --yes] [--all] [--min-age <days>] [--json]   dry run unless --yes
  wt cleanup --recover <path> [--dry-run | --yes] [--json]           one Windows residual directory

Options for all: --home <workspace> (default DODD_HOME)`;

interface Parsed {
  positional: string[];
  flags: Map<string, string | true>;
}

const VALUE_FLAGS = new Set(["task", "from", "title", "body-file", "min-age", "home", "harness", "seed", "recover"]);

/** The commands that change something, with their options and the number of values they take. Anything else stops them. */
const STRICT: Record<string, { options: string[]; values: number }> = {
  create: { options: ["task", "fix", "from", "no-fetch"], values: 2 },
  land: { options: ["title", "body-file", "draft", "run-missing"], values: 1 },
  cleanup: { options: ["dry-run", "yes", "all", "min-age", "recover"], values: 0 },
};

function refuseUnknown(cmd: string, values: string[], flags: Parsed["flags"]): void {
  const known = STRICT[cmd];
  if (!known) return;
  const stop = (what: string) => { throw new WtError(`wt ${cmd} ${what}. Nothing was done. See: dodd wt --help`); };
  for (const [name, value] of flags) {
    if (![...known.options, "json", "home"].includes(name)) stop(`has no option --${name}`);
    if (value !== true && !VALUE_FLAGS.has(name)) stop(`--${name} takes no value`);
  }
  const extra = values.find((value) => value.startsWith("-")) ?? values[known.values];
  if (extra === undefined) return;
  if (cmd === "cleanup" && !extra.startsWith("-") && !flags.has("recover")) stop("takes no path: it looks at every worktree. To see which ones would go: dodd wt cleanup --dry-run");
  stop(`does not know what to do with ${extra}`);
}

function parse(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (name === "recover" && flags.has(name)) throw new WtError("--recover takes one path");
      if (eq > 0) flags.set(name, a.slice(eq + 1));
      else if (VALUE_FLAGS.has(name)) {
        const v = argv[++i];
        if (v === undefined) throw new WtError(`--${name} needs a value`);
        flags.set(name, v);
      } else flags.set(name, true);
    } else positional.push(a);
  }
  return { positional, flags };
}

function str(p: Parsed, name: string): string | undefined {
  const v = p.flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function prText(e: WtEntry): string {
  if (e.pr === undefined) return "pr ?";
  if (e.pr === null) return "no PR";
  return `PR #${e.pr.number} ${e.pr.state.toLowerCase()}`;
}

/** Each entry with its task's key, or null: people know the task by it. `task` stays the id. */
function withTaskKeys<T extends { task: string | null }>(entries: T[], opts: WtOptions): (T & { taskKey: string | null })[] {
  const keys = taskKeys(resolveHome(opts), entries.map((e) => e.task));
  return entries.map((e) => ({ ...e, taskKey: (e.task && keys.get(e.task)) ?? null }));
}

function entryLine(e: WtEntry & { taskKey: string | null }): string {
  const bits = [
    e.kind === "wt" ? "" : `[${e.kind}]`,
    e.branch ?? (e.head ? `detached ${e.head.slice(0, 8)}` : ""),
    e.dirty === null ? "" : `dirty ${e.dirty}`,
    e.unpushed === null ? "" : `unpushed ${e.unpushed}`,
    e.upstreamGone ? "upstream gone" : e.upstream ? `up ${e.upstream}` : e.kind === "unknown" ? "" : "no upstream",
    e.mergedIntoBase ? "merged" : "",
    e.kind === "unknown" ? "" : prText(e),
    e.taskKey ?? e.task ?? "",
    e.session ? `${e.harness ?? "session"} ${e.session.slice(0, 8)}` : "",
    e.ageDays === null ? "" : `${e.ageDays.toFixed(1)}d`,
  ].filter(Boolean);
  return `${e.repo.padEnd(18)} ${e.path}\n${" ".repeat(19)}${bits.join(" | ")}`;
}

export async function main(argv: string[], out: (s: string) => void = (s) => console.log(s), err: (s: string) => void = (s) => console.error(s)): Promise<number> {
  let p: Parsed;
  try {
    p = parse(argv);
  } catch (e) {
    err((e as Error).message);
    return 2;
  }
  const [first, ...rest] = p.positional;
  const cmd = p.flags.has("help") || p.positional.includes("-h") ? "help" : first;
  const json = p.flags.has("json");
  const opts: WtOptions = { home: str(p, "home"), log: json ? undefined : (s) => err(`  ${s}`) };
  try {
    refuseUnknown(cmd ?? "", rest, p.flags);
    switch (cmd) {
      case "profiles":
      case "validate": {
        const r = validateProfiles(opts);
        if (json) out(JSON.stringify(r, null, 2));
        else {
          out(`project repository configuration in ${r.home} (wtRoot ${r.wtRoot})`);
          for (const w of r.warnings) out(`warning: ${w}`);
          for (const c of r.repos) {
            out(`${c.ok ? "ok  " : "FAIL"} ${c.project}/${c.repo}  ${c.base}`);
            for (const x of c.problems) out(`       problem: ${x}`);
            for (const x of c.notes) out(`       ${x}`);
          }
        }
        return r.repos.every((c) => c.ok) ? 0 : 1;
      }
      case "create": {
        const [repo, slug] = rest;
        if (!repo || !slug) throw new WtError("usage: wt create <repo> <slug> [--task <key or T-NNNN>] [--fix] [--from <ref>]");
        const r = create({ repo, slug, task: str(p, "task"), fix: p.flags.has("fix"), from: str(p, "from"), noFetch: p.flags.has("no-fetch") }, opts);
        const [{ task, taskKey }] = withTaskKeys([{ task: r.record.task ?? null }], opts);
        if (json) out(JSON.stringify({ ...r, taskKey }, null, 2));
        else {
          out(`worktree: ${r.path}`);
          out(`branch:   ${r.branch} (from ${r.from})`);
          if (task) out(`task:     ${taskKey ?? task}`);
          for (const c of r.copied) out(`copy:     ${c.to}: ${c.status}`);
          out(`setup:    ${r.setup.kind}: ${r.setup.status}${r.setup.detail ? ` (${r.setup.detail.split("\n")[0]})` : ""}`);
          for (const w of r.warnings) out(`warning:  ${w}`);
          out(`\nUse absolute paths:  git -C ${r.path} status`);
          out("");
          for (const l of addFolderLines(r.addFolder)) out(l);
        }
        return 0;
      }
      case "list": {
        const r = withTaskKeys(list({ all: p.flags.has("all"), noPr: p.flags.has("no-pr") }, opts), opts);
        if (json) out(JSON.stringify(r, null, 2));
        else if (!r.length) out("no worktrees");
        else for (const e of r) out(entryLine(e));
        return 0;
      }
      case "status": {
        if (!rest[0]) throw new WtError("usage: wt status <path>");
        const [r] = withTaskKeys([status(rest[0], opts)], opts);
        if (json) out(JSON.stringify(r, null, 2));
        else {
          out(entryLine(r));
          out(`${" ".repeat(19)}vs ${r.baseRef}: ahead ${r.aheadOfBase ?? "?"}, behind ${r.behindBase ?? "?"} | landing ${r.landing}`);
          out(`${" ".repeat(19)}verify.quick: ${r.verify.quick.join(" ; ") || "(none)"}`);
        }
        return 0;
      }
      case "land": {
        if (!rest[0]) throw new WtError("usage: wt land <path> [--title <t>] [--body-file <f>] [--draft] [--run-missing]");
        const r = land({ path: rest[0], title: str(p, "title"), bodyFile: str(p, "body-file"), draft: p.flags.has("draft"), runMissing: p.flags.has("run-missing") },
          { ...opts, log: (line) => err(`  ${line}`) });
        if (json) out(JSON.stringify(r, null, 2));
        else {
          for (const v of r.verify) out(`verify: ${v.command} -> exit ${v.exit}${v.exit ? `\n${v.tail}` : ""}`);
          if (r.conflicts?.length) out(`conflicts: ${r.conflicts.join(", ")}`);
          if (r.review) out(`review: ${r.review.tier} (${r.review.name}): ${r.review.reasons.join("; ")}`);
          if (r.evidence && r.evidence.required !== "quick") out(`evidence: the tier requires verify --${r.evidence.required}${r.ok || r.stage !== "verify" ? ` (${r.evidence.satisfiedBy === "run" ? "run by --run-missing" : "saved, fresh"})` : ""}`);
          out(`${r.ok ? "ok" : `stopped at ${r.stage}`}: ${r.message}`);
        }
        return r.ok ? 0 : 1;
      }
      case "review-tier":
      case "tier": {
        if (rest.length > 1) throw new WtError("usage: wt review-tier [--harness <name>] [path]");
        const r = reviewTier({ path: rest[0], harness: str(p, "harness") }, opts);
        if (json) out(JSON.stringify(r, null, 2));
        else {
          out(`${r.tier} ${r.name}: ${r.action}`);
          for (const x of r.reasons) out(`  - ${x}`);
          const also = r.matched.filter((m) => !r.reasons.includes(m.reason) && m.rule !== "ordinary");
          if (also.length) out(`  also matched:\n${also.map((m) => `    ${m.tier}: ${m.reason}`).join("\n")}`);
          out(`  ${r.changedLines} changed lines in ${r.files} files against ${r.baseRef} (${r.mergeBase?.slice(0, 12) ?? "no merge base"})${r.harness ? `; harness ${r.harness}` : ""}`);
        }
        return 0;
      }
      case "verify": {
        const levels = (["quick", "full", "deep"] as const).filter((l) => p.flags.has(l));
        if (levels.length > 1) throw new WtError(`--${levels.join(" and --")} together make no sense: pick one level`);
        if (rest.length > 1) throw new WtError("usage: wt verify [--quick|--full|--deep] [--approved] [--if-changed] [--seed N] [path]");
        const approved = p.flags.has("approved");
        if (approved && p.flags.has("if-changed")) throw new WtError("--approved and --if-changed together make no sense: --if-changed also accepts a run of the working commands");
        const seedText = str(p, "seed");
        if (seedText !== undefined && (!/^\d+$/.test(seedText) || Number(seedText) >= 2 ** 32)) throw new WtError("--seed takes a whole number from 0 to 4294967295");
        const r = verify({ path: rest[0], mode: levels[0] ?? "quick", pinned: approved, ifChanged: p.flags.has("if-changed"), seed: seedText === undefined ? undefined : Number(seedText) }, opts);
        if (json) {
          const { markdown: _md, ...data } = r;
          out(JSON.stringify(data, null, 2));
        } else {
          out(r.markdown.trimEnd());
          if (!r.skipped) out(`\nevidence: ${r.evidenceFile}`);
        }
        return r.ok && !(approved && r.skipped) ? 0 : 1;
      }
      case "cleanup": {
        const minAge = str(p, "min-age");
        if (minAge !== undefined && !/^\d+(\.\d+)?$/.test(minAge)) throw new WtError("--min-age takes a number of days");
        if (p.flags.has("yes") && p.flags.has("dry-run")) throw new WtError("--yes and --dry-run together make no sense");
        if (p.flags.has("recover")) {
          const target = str(p, "recover");
          if (!target || !path.isAbsolute(target) || rest.length || p.flags.has("all") || p.flags.has("min-age")) {
            throw new WtError("usage: wt cleanup --recover <absolute-path> [--dry-run | --yes] [--json]");
          }
          if (str(p, "yes") !== undefined || str(p, "dry-run") !== undefined) throw new WtError("--yes and --dry-run take no value");
          const r = await recoverCleanup(target, p.flags.get("yes") === true, opts);
          out(json ? JSON.stringify(r, null, 2) : `${r.dryRun ? "DRY RUN " : ""}${r.status}: ${r.path}\n  ${r.message}`);
          return r.status === "refused" ? 1 : 0;
        }
        const r = cleanup({ yes: p.flags.has("yes"), all: p.flags.has("all"), minAgeDays: minAge === undefined ? undefined : Number(minAge) }, opts);
        if (json) out(JSON.stringify(r, null, 2));
        else {
          out(r.dryRun ? `DRY RUN (min age ${r.minAgeDays}d): nothing removed; rerun with --yes` : `cleanup (min age ${r.minAgeDays}d)`);
          out(`\n${r.dryRun ? "Would remove" : "Removed"} (${r.removable.length}):`);
          for (const x of r.removable) {
            out(`  ${x.entry.path}  [${x.ledger.reason}]${r.dryRun ? "" : x.removed ? "" : "  NOT REMOVED"}`);
            out(`    ledger: ${JSON.stringify(x.ledger)}`);
            for (const n of x.notes) out(`    ${n}`);
          }
          out(`\nNeeds attention (${r.attention.length}):`);
          for (const a of r.attention) out(`  ${a.entry.path}: ${a.reasons.join("; ")}`);
        }
        return r.removable.every((x) => r.dryRun || x.removed) ? 0 : 1;
      }
      case undefined:
      case "help":
      case "--help":
        out(HELP);
        return cmd === undefined ? 2 : 0;
      default:
        err(`unknown command: ${cmd}\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    if (e instanceof ProfileError || e instanceof WtError) {
      err(e.message);
      return 2;
    }
    throw e;
  }
}
