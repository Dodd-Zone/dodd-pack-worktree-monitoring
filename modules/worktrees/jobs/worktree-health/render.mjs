// worktree-health: turn a `wt cleanup --dry-run --json` result into the report.
// Pure functions (no I/O), so the self-test can feed it fixtures.
import path from "node:path";

/** Groups of kept worktrees, most serious first. A worktree is listed once, under
 *  the first group any of its reasons maps to; the line shows all its reasons.
 *  `info` groups are information only: an open PR with recent activity (the same
 *  rule as the MCP attention report: services/wt STALE_PR_DAYS / prStaleDays, which
 *  wt cleanup applies by adding ", stale Nd" to the reason), a locked worktree, one that
 *  dodd wt did not make, and one that is only younger than the minimum age. They never
 *  count as needing attention. */
export const GROUPS = [
  { id: "uncommitted", title: "Uncommitted changes" },
  { id: "unpushed", title: "Unpushed commits" },
  { id: "unreadable", title: "Can't be read" },
  { id: "pr-stale", title: "PR open, stale (no activity for {days} days or more)" },
  { id: "no-pr", title: "Not merged, no PR" },
  { id: "after-pr", title: "Merged or closed PR that may not hold the last commit, or was merged into another branch" },
  { id: "pr-unknown", title: "Not merged, PR state unknown (gh unavailable)" },
  { id: "missing", title: "Registered but missing on disk (git worktree repair, or prune)" },
  { id: "unregistered", title: "Folders under wtRoot that are not registered worktrees" },
  { id: "other", title: "Other" },
  { id: "pr-active", title: "PR open, active in the last {days} days", info: true },
  { id: "locked", title: "Locked in Git", info: true },
  { id: "external", title: "Not made by dodd wt (cleanup never removes them)", info: true },
  { id: "young", title: "Younger than the minimum age", info: true },
];

/** A group's heading; {days} is STALE_PR_DAYS when the caller passes it. */
export function groupTitle(g, stalePrDays) {
  if (stalePrDays) return g.title.replace("{days}", String(stalePrDays));
  return g.title.replace(" (no activity for {days} days or more)", " (no recent activity)").replace(" in the last {days} days", " recently");
}

const RANK = Object.fromEntries(GROUPS.map((g, i) => [g.id, i]));

/** The group of one cleanup reason. wt gives reasons as prose (services/wt
 *  cleanupReasons), so this matches their wording; anything new lands in "other". */
export function reasonGroup(reason) {
  const r = String(reason);
  if (r.startsWith("uncommitted")) return "uncommitted";
  if (r.startsWith("unpushed")) return "unpushed";
  if (r.startsWith("git state unreadable") || r.startsWith("can't be read")) return "unreadable";
  // wt marks an open PR idle for STALE_PR_DAYS: "pushed, PR open (#4), stale 9d".
  if (r.startsWith("pushed, PR open")) return /, stale \d+d\b/.test(r) ? "pr-stale" : "pr-active";
  if (/^(pushed, )?not merged, no PR/.test(r)) return "no-pr";
  if (r.startsWith("not merged; PR state unknown")) return "pr-unknown";
  if (r.startsWith("new commits after PR #") || r.startsWith("can't tell whether PR #")
    || r.startsWith("can't tell which branch PR #") || /^PR #\d+ was merged into /.test(r)) return "after-pr";
  if (r.startsWith("registered but its folder is missing")) return "missing";
  if (r.startsWith("not a registered worktree")) return "unregistered";
  if (r.startsWith("locked in Git")) return "locked";
  if (r.startsWith("not made by dodd wt") || r.startsWith("can't tell whether dodd wt")) return "external";
  if (r.startsWith("younger than")) return "young";
  return "other";
}

/** The most serious group among a worktree's reasons. */
export function primaryGroup(reasons) {
  let best = "other";
  let bestRank = Infinity;
  for (const r of reasons ?? []) {
    const g = reasonGroup(r);
    if (RANK[g] < bestRank) {
      best = g;
      bestRank = RANK[g];
    }
  }
  return best;
}

const code = (s) => `\`${String(s).replace(/`/g, "'")}\``;

function describe(e) {
  const bits = [e.repo];
  if (e.branch) bits.push(`branch ${code(e.branch)}`);
  if (e.pr && e.pr.url) bits.push(`PR #${e.pr.number} ${String(e.pr.state).toLowerCase()} (${e.pr.url})`);
  if (e.task) bits.push(`task ${e.taskKey ?? e.task}`);
  if (e.ageDays !== null && e.ageDays !== undefined) bits.push(`${Math.floor(e.ageDays)}d old`);
  return bits.join(", ");
}

/** The command that really removes the removable worktrees. */
export function removeCommand({ core, ws }) {
  return `node "${path.join(core, "ops", "scripts", "wt.mjs")}" cleanup --all --yes --home "${ws}"`;
}

/**
 * @param {object} r     the parsed `wt cleanup --json` result (must be a dry run)
 * @param {{date: string, core: string, ws: string, stalePrDays?: number}} ctx
 *        stalePrDays: services/wt STALE_PR_DAYS, for the headings only
 * @returns {{frontmatter: object, body: string, counts: Record<string, number>}}
 */
export function renderReport(r, ctx) {
  if (!r || r.dryRun !== true) throw new Error("not a dry-run result: refusing to report on a real cleanup");
  const removable = r.removable ?? [];
  const kept = r.attention ?? [];
  const groups = Object.fromEntries(GROUPS.map((g) => [g.id, []]));
  for (const a of kept) groups[primaryGroup(a.reasons)].push(a);
  const counts = Object.fromEntries(GROUPS.map((g) => [g.id, groups[g.id].length]));
  const infoCount = GROUPS.filter((g) => g.info).reduce((n, g) => n + counts[g.id], 0);
  const needsYou = kept.length - infoCount;
  const days = ctx.stalePrDays;
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  const L = [];
  L.push(`# Worktree health (${ctx.date})`, "");
  L.push(
    `**${removable.length} removable, ${needsYou} need attention**, ${infoCount} kept for information only (an open PR active ${days ? `in the last ${plural(days, "day")}` : "recently"}, locked in Git, not made by dodd wt, or younger than ${plural(r.minAgeDays, "day")}). Dry run: nothing was removed.`,
    "",
  );

  L.push(`## Removable (${removable.length})`, "");
  if (!removable.length) L.push("Nothing to remove: no worktree is clean, pushed, merged and old enough.", "");
  for (const x of removable) {
    const e = x.entry ?? {};
    L.push(`- ${code(e.path)} (${describe(e)}): ${x.ledger?.reason ?? "removable"}`);
    L.push(`  - undo: ${code(x.ledger?.undo ?? "(none recorded)")}`);
  }
  if (removable.length) L.push("");

  const section = (info) => {
    for (const g of GROUPS.filter((x) => !!x.info === info)) {
      const rows = groups[g.id];
      if (!rows.length) continue;
      L.push(`### ${groupTitle(g, days)} (${rows.length})`, "");
      for (const a of rows) L.push(`- ${code(a.entry?.path)} (${describe(a.entry ?? {})}): ${(a.reasons ?? []).join("; ")}`);
      L.push("");
    }
  };
  L.push(`## Needs attention (${needsYou})`, "");
  if (!needsYou) L.push("Nothing needs attention.", "");
  section(false);
  if (infoCount) {
    L.push(`## Information only (${infoCount})`, "");
    L.push("Kept by cleanup, nothing to do yet: an open PR with recent activity is in review, a locked worktree is held on purpose, one that dodd wt did not make belongs to whoever made it, and a young one is still in use.", "");
    section(true);
  }

  L.push("## Remove the removable ones", "");
  if (!removable.length) L.push("Nothing to run this week.", "");
  else {
    L.push("This job never removes anything. To remove them, run:", "", "```", removeCommand(ctx), "```", "");
    L.push(
      "It checks every worktree again first and removes only what is still removable, never with `--force`. Each removal is written to `.dodd/wt-ledger.jsonl` first, with its undo command (docs/worktrees.md, \"Cleanup policy\").",
      "",
    );
  }

  const frontmatter = {
    type: "scheduled-run",
    job: "worktree-health",
    date: ctx.date,
    title: needsYou || removable.length ? `${removable.length} worktree(s) removable, ${needsYou} need attention` : "Worktree health: all clear",
    summary: `${removable.length} removable, ${needsYou} need attention (${counts.uncommitted} uncommitted, ${counts.unpushed} unpushed, ${counts["pr-stale"]} stale PR, ${counts["no-pr"]} no PR); ${infoCount} information only (${counts["pr-active"]} active PR, ${counts.young} young).`,
    metrics: {
      removable: removable.length,
      attention: needsYou,
      kept: kept.length,
      info: infoCount,
      uncommitted: counts.uncommitted,
      unpushed: counts.unpushed,
      pr_stale: counts["pr-stale"],
      pr_active: counts["pr-active"],
      no_pr: counts["no-pr"],
      pr_unknown: counts["pr-unknown"],
      missing: counts.missing,
      unregistered: counts.unregistered,
      locked: counts.locked,
      external: counts.external,
      young: counts.young,
      other: counts.other + counts.unreadable,
      min_age_days: r.minAgeDays,
    },
    reviewed: false,
    tags: ["worktree-health", "weekly"],
  };
  return { frontmatter, body: L.join("\n"), counts };
}

/** The report when wt could not run (no profiles, a profile error, a crash). */
export function renderFailure({ date, code: exitCode, stderr }) {
  const tail = String(stderr ?? "").trim().split(/\r?\n/).slice(-15).join("\n");
  const body = [
    `# Worktree health (${date})`,
    "",
    `**\`wt cleanup\` failed (exit ${exitCode}); nothing was checked.** Usually the workspace has no profiles yet, or one is invalid: run \`wt profiles\` (docs/worktrees.md, "Profiles").`,
    "",
    "```",
    tail || "(no output)",
    "```",
    "",
  ].join("\n");
  const frontmatter = {
    type: "scheduled-run",
    job: "worktree-health",
    date,
    title: "Worktree health: wt cleanup failed",
    summary: `wt cleanup exited ${exitCode}; no worktree was checked.`,
    metrics: { failed: 1 },
    reviewed: false,
    tags: ["worktree-health", "weekly"],
  };
  return { frontmatter, body };
}
