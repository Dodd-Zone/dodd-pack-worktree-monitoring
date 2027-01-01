// Self-test for the Worktrees contract (contract-worktrees.md) on a real git
// fixture: the scan's contract fields, every state word, the register and its
// inspector, the Brief rows and the task chips.
//   DODD_CORE_ROOT=<core> node --import tsx src/worktrees.selftest.ts
// The fixture has one worktree per state: clean, verified, proof stale on an open
// PR, T4 PR waiting for review (and one whose `wt land` question is open),
// uncommitted and unpushed, merged, missing on disk, and an external one.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { stringify } from "yaml";
import { askDecision, coreRoot, patchPresence, presenceState, readPresence, stateDirOf, touchPresence } from "./core.ts";
import { landQuestionOpen, listRows, sessionWord, type WtRow } from "./contract.ts";
import { runScan, scanFile } from "./scan.ts";
import { attentionOf, chipsOf, createDashboardProvider, detailOf, factOf, MAX_SCAN_BYTES, needsOf, prCells, quotePath, readScan, shortPath, stampOf, stateCells, tableOf } from "./provider.ts";
import { verify } from "./verify.ts";
import { create } from "./wt.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-contract-")));
let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok: ${name}`);
};
const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_TERMINAL_PROMPT: "0", CLAUDE_CODE_SESSION_ID: "sess-contract",
};
delete env.DODD_GH_ACCOUNTS;
delete env.GH_TOKEN;
delete env.JARVIS_HOME;
const sh = (cwd: string, args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (dir: string, file: string, text: string, msg = `change ${file}`) => {
  put(path.join(dir, file), text);
  sh(dir, ["add", "-A"]);
  sh(dir, ["commit", "-m", msg]);
};

try {
  const home = path.join(tmp, "ws");
  const wtRoot = path.join(tmp, "wt");
  const remote = path.join(tmp, "remote.git");
  const seed = path.join(tmp, "seed");
  const base = path.join(tmp, "app");
  const ghState = path.join(tmp, "gh-state.json");
  const fakeGh = path.join(tmp, "fake-gh.mjs");
  Object.assign(env, { DODD_HOME: home, DODD_WT_GH: fakeGh, FAKE_GH_STATE: ghState });
  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }], defaultProject: "AA" }));
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot, cleanupMinAgeDays: 0 }));
  put(path.join(home, "profiles", "AA.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app", verify: { quick: ['node -e "process.exit(0)"'] } }] }));
  put(fakeGh, [
    'import fs from "node:fs";',
    "const prs = JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, \"utf8\"));",
    "const a = process.argv.slice(2);",
    "const val = (n) => a[a.indexOf(n) + 1];",
    'if (a[0] === "pr" && a[1] === "list") { console.log(JSON.stringify(prs.filter((p) => p.head === val("--head")).map(({ number, state, url, headRefOid, baseRefName = "main" }) => ({ number, state, url, headRefOid, baseRefName })))); process.exit(0); }',
    'if (a[0] === "pr" && a[1] === "view") { const p = prs.find((x) => String(x.number) === a[2]); console.log(p?.reviewDecision ?? ""); process.exit(p ? 0 : 1); }',
    "process.exit(1);",
  ].join("\n"));
  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env, windowsHide: true });
  fs.mkdirSync(seed);
  sh(seed, ["init", "-b", "main"]);
  commit(seed, "README.md", "line one\n", "init");
  sh(seed, ["remote", "add", "origin", remote]);
  sh(seed, ["push", "-u", "origin", "main"]);
  spawnSync("git", ["clone", remote, base], { env, windowsHide: true });
  const opts = { env, home };
  const make = (slug: string) => create({ repo: "app", slug, noFetch: true }, opts).path;
  const pushed = (dir: string) => sh(dir, ["push", "-u", "origin", "HEAD"]);

  // One worktree per state.
  const clean = make("clean");
  const verified = make("verified");
  commit(verified, "a.txt", "a\n");
  pushed(verified);
  verify({ path: verified, mode: "quick" }, opts);
  const stale = make("stale");
  commit(stale, "b.txt", "b\n");
  pushed(stale);
  verify({ path: stale, mode: "quick" }, opts);
  put(path.join(stale, "b.txt"), "b changed\n");
  const t4 = make("t4");
  commit(t4, ".github/workflows/ci.yml", "on: push\n");
  pushed(t4);
  const asked = make("asked");
  commit(asked, ".github/workflows/other.yml", "on: push\n");
  pushed(asked);
  const busy = make("busy");
  commit(busy, "c.txt", "c\n");
  put(path.join(busy, "d.txt"), "uncommitted\n");
  const merged = make("merged");
  commit(merged, "e.txt", "e\n");
  pushed(merged);
  const gone = make("gone");
  fs.rmSync(gone, { recursive: true, force: true });
  const external = path.join(tmp, "elsewhere");
  sh(base, ["worktree", "add", "-b", "feat/external", external]);
  fs.writeFileSync(ghState, JSON.stringify([
    { number: 1, state: "OPEN", url: "https://github.com/owner/app/pull/1", head: "feat/stale", reviewDecision: "REVIEW_REQUIRED" },
    { number: 2, state: "OPEN", url: "https://github.com/owner/app/pull/2", head: "feat/t4", reviewDecision: "REVIEW_REQUIRED" },
    { number: 3, state: "OPEN", url: "https://github.com/owner/app/pull/3", head: "feat/asked", reviewDecision: "" },
    { number: 4, state: "MERGED", url: "https://github.com/owner/app/pull/4", head: "feat/merged", headRefOid: sh(merged, ["rev-parse", "HEAD"]) },
  ]));
  const stateDir = stateDirOf(home);
  // `wt land` raised its Needs-you question for PR 3: that stays the T4 source.
  askDecision(stateDir, { question: "app feat/asked: T4 PR needs your review", options: ["Reviewed, mark it ready", "Needs changes"], allow_other: true, context: "wt-land-review: https://github.com/owner/app/pull/3", asked_by: { kind: "job", ref: "wt-land" } });
  // Sessions: the create records hold sess-contract; give it a Stop.
  touchPresence(stateDir, { session: "sess-contract", event: "stop", cwd: verified });
  // A task that names the busy worktree.
  put(path.join(home, "content", "tasks", "T-0001-busy.md"), `---\nid: T-0001\ntitle: Busy work\nstatus: todo\nowner: me\ncreated: 2026-12-01T10:00:00.000Z\nupdated: 2026-12-01T10:00:00.000Z\nworktree: ${busy.replace(/\\/g, "/")}\n---\n`);

  const { file, scan } = runScan(opts);
  const rows = scan.rows;
  const row = (p: string) => {
    const r = rows.find((x) => path.resolve(x.path) === path.resolve(p));
    assert(r, `row for ${p}`);
    return r!;
  };

  test("scan writes .dodd/packs/worktree-monitoring/scan.json with every worktree but the base", () => {
    assert.equal(file, scanFile(home));
    assert(fs.existsSync(file));
    assert.equal(rows.length, 9, rows.map((r) => r.path).join(", "));
    assert(!rows.some((r) => r.kind === "base"));
  });
  test("managed vs external (G2)", () => {
    assert.equal(row(clean).managed, true);
    assert.equal(row(external).managed, false);
    assert.equal(stateCells(row(external))[0].text, "External");
  });
  test("verify evidence and proof stale (G3, G4)", () => {
    assert.deepEqual({ level: row(verified).verify?.level, ok: row(verified).verify?.ok }, { level: "quick", ok: true });
    assert.equal(row(verified).proofStale, false);
    assert.equal(row(stale).proofStale, true);
    assert.equal(row(clean).verify, null);
    assert.equal(row(clean).proofStale, null);
  });
  test("cleanup eligibility with reasons (G6)", () => {
    assert.equal(row(merged).cleanup.eligible, true, row(merged).cleanup.reasons.join("; "));
    assert.equal(row(busy).cleanup.eligible, false);
    assert(row(busy).cleanup.reasons.some((r) => r.startsWith("uncommitted")), row(busy).cleanup.reasons.join("; "));
  });
  test("review tier and decision for open PRs (G7)", () => {
    assert.equal(row(t4).tier, "T4");
    assert.equal(row(t4).reviewDecision, "REVIEW_REQUIRED");
    assert.equal(row(t4).reviewAsked, false);
    assert.equal(row(asked).reviewAsked, true);
    assert.equal(row(merged).tier, null, "no tier for a merged PR");
  });
  test("missing on disk (G8)", () => {
    assert.equal(row(gone).missing, true);
    assert(stateCells(row(gone)).some((c) => c.text === "Missing on disk"));
  });
  test("session words follow presence_list's states: gone is stopped; working, idle, stale are last seen; none is unknown (rule 2)", () => {
    for (const [state, word] of [["working", "last seen"], ["idle", "last seen"], ["stale", "last seen"], ["gone", "stopped"], [null, "unknown"], ["", "unknown"]] as const) {
      assert.equal(sessionWord(state), word, String(state));
    }
    const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
    const wordFor = () => listRows(opts).find((r) => path.resolve(r.path) === path.resolve(verified))!.sessionState.word;
    for (const [hours, state, word] of [[0, "working", "last seen"], [1, "idle", "last seen"], [5, "stale", "last seen"], [30, "gone", "stopped"]] as const) {
      patchPresence(stateDir, "sess-contract", { lastSeen: at(hours), lastEvent: "tool" });
      assert.equal(presenceState(readPresence(stateDir, "sess-contract"), Date.now()), state, `presence ${hours} h`);
      assert.equal(wordFor(), word, `${hours} h`);
    }
    assert.equal(row(external).sessionState.word, "unknown");
    assert(!JSON.stringify(rows.map((r) => r.sessionState)).includes("running"));
  });
  test("linked task from a task's worktree field (G15)", () => {
    assert.equal(row(busy).linkedTask, "T-0001");
  });
  test("a land question for PR 12 is not one for PR 1 (whole marker line)", () => {
    const ctx = "PR: https://github.com/owner/app/pull/12 (opened as a draft by `wt land`).\n- T4\nwt-land-review: https://github.com/owner/app/pull/12";
    assert.equal(landQuestionOpen([ctx], "https://github.com/owner/app/pull/1"), false);
    assert.equal(landQuestionOpen([ctx], "https://github.com/owner/app/pull/12"), true);
  });

  const now = Date.now();
  const words = (r: WtRow) => [...stateCells(r, now), ...prCells(r)].map((c) => c.text);
  test("every state word of the contract appears, as the page draws it", () => {
    const all = rows.flatMap(words).join(" | ");
    for (const w of ["Managed", "External", "Uncommitted 1", "Unpushed 1", "PR open", "PR merged", "Verified quick, ", "Proof stale (quick, ", "Missing on disk"]) assert(all.includes(w), `${w} in ${all}`);
    const offline = listRows({ ...opts, noPr: true });
    assert(offline.every((r) => r.pr === undefined) && words(offline[0]).includes("PR unknown"));
  });
  test("Verified carries its level and time, only for evidence that still matches", () => {
    assert(words(row(verified)).some((w) => /^Verified quick, (just now|\d+ min ago)$/.test(w)), words(row(verified)).join(" | "));
    assert(!words(row(stale)).some((w) => w.startsWith("Verified")), "stale proof is not verified");
    const unchecked = { ...row(verified), proofStale: null };
    assert(!words(unchecked).some((w) => w.startsWith("Verified")) && words(unchecked).some((w) => /not re-checked/.test(w)));
    const gone2 = { ...row(verified), missing: true };
    assert(!words(gone2).some((w) => w.startsWith("Verified")), "a missing worktree is never verified");
  });

  const table = tableOf(scan, now);
  const schemaFile = path.join(coreRoot, "apps", "control-plane", "lib", "dashboard-table.ts");
  const { dashboardTableSchema } = await import(pathToFileURL(schemaFile).href);
  const text = (r: WtRow) => JSON.stringify([table.items[r.path], detailOf(r, scan.at, now)]);
  test("a clean, unverified worktree says nothing of verified, safe or running", () => {
    const t = text(row(clean)).toLowerCase();
    for (const banned of ["verified", "safe", "running"]) assert(!t.includes(banned), `${banned} in ${t}`);
  });
  test("an external worktree offers no action and is not offered to cleanup", () => {
    const d = detailOf(row(external), scan.at, now);
    assert.equal(d.commands, undefined);
    assert.match(d.note ?? "", /no action is offered/);
    assert.equal(row(external).cleanup.eligible, false);
    assert(!JSON.stringify(d.blocks).includes("would remove"), JSON.stringify(d.blocks));
  });
  test("commands to copy: quoted for PowerShell and Git Bash; cleanup is a dry run first (rules 3 and 4)", () => {
    assert.equal(quotePath("C:\\Users\\me\\wt\\app\\one"), "C:/Users/me/wt/app/one");
    assert.equal(quotePath("C:\\My Work\\app"), "'C:/My Work/app'");
    assert.equal(quotePath("/tmp/it's here"), "\"/tmp/it's here\"");
    assert.equal(quotePath("/tmp/O\u2019Brien"), "\"/tmp/O\u2019Brien\"");
    assert.equal(quotePath("/tmp/it's $HOME"), process.platform === "win32" ? "'/tmp/it''s $HOME'" : "'/tmp/it'\\''s $HOME'");
    const d = detailOf(row(busy), scan.at, now);
    assert.deepEqual(d.commands?.map((c) => c.label), ["Status in a terminal", "Land it (opens or updates the PR)"]);
    assert.match(d.note ?? "", /Nothing runs from this page/);
    const m = detailOf(row(merged), scan.at, now).commands ?? [];
    // A merged branch has nothing to land; the destructive cleanup is no copy command, it has its own labelled group.
    assert.deepEqual(m.map((c) => c.text), [`dodd wt status ${quotePath(row(merged).path)}`, "dodd wt cleanup --dry-run"]);
    const group = detailOf(row(merged), scan.at, now).blocks?.find((b) => b.heading === "Removes every allowed worktree");
    assert(group?.mono && group.text.startsWith("dodd wt cleanup --yes\n"), JSON.stringify(group));
    assert(!JSON.stringify(detailOf(row(busy), scan.at, now).blocks).includes("cleanup --yes"), "a worktree cleanup keeps has no cleanup --yes");
    // "Land it" goes only when merged and nothing new came after: wt land opens a new PR when the old one is not open.
    const lands = (over: Partial<WtRow>) => (detailOf({ ...row(busy), dirty: 0, unpushed: 0, ...over }, scan.at, now).commands ?? []).some((c) => /Land it/.test(c.label));
    const openPr = { number: 9, state: "OPEN" as const, url: "https://example.com/pull/9" };
    const donePr = { ...openPr, state: "MERGED" as const };
    assert(!lands({ pr: null, mergedIntoBase: true }), "merged into the base, nothing new: no Land it");
    assert(!lands({ pr: donePr }), "merged PR, nothing new: no Land it");
    assert(lands({ pr: donePr, unpushed: 3 }), "merged PR with unpushed commits keeps Land it");
    assert(lands({ pr: donePr, dirty: 2 }), "merged PR with uncommitted work keeps Land it");
    assert(lands({ pr: null, mergedIntoBase: true, dirty: 2 }), "uncommitted work keeps Land it");
    assert(lands({ pr: openPr, mergedIntoBase: true }), "an open PR keeps Land it");
    assert(lands({ pr: donePr, dirty: null }) && lands({ pr: donePr, unpushed: null }), "an unknown count is not clean");
    assert(lands({ pr: undefined, mergedIntoBase: false }), "not merged: Land it");
  });
  test("the register shows the branch and the end of the path in one column, the inspector the whole path", () => {
    const a = "/srv/wt/dodd-zone/fix-alpha-worktree", b = "/srv/wt/dodd-zone/fix-beta-worktree";
    assert.equal(shortPath("C:/short/path"), "C:/short/path");
    assert.equal(shortPath(a, 32), "…/dodd-zone/fix-alpha-worktree");
    assert.equal(shortPath(a, 24), "…/fix-alpha-worktree");
    assert.notEqual(shortPath(a, 24), shortPath(b, 24));
    const long = shortPath("D:\\wt\\x\\y\\z-a-very-long-folder-name-indeed-yes", 28);
    assert(long.length === 28 && long.startsWith("z-a-very-long") && long.endsWith("…"), long);
    for (const r of scan.rows) {
      assert.equal(table.items[r.path].cells[0][0].text, r.branch ?? path.basename(r.path), "the branch comes first");
      assert.equal(table.items[r.path].cells[0][1].text, shortPath(r.path));
      assert.equal(table.items[r.path].cells[0][2]?.text, r.linkedTask ?? undefined, "the linked task is a chip beside the branch");
      assert.equal(detailOf(r, scan.at, now).facts?.[0].cells[0].text, r.path, "the inspector keeps the full path");
    }
  });
  test("the identity column is not mono or dim, so the core never hides it beside the inspector", () => {
    const col = table.columns[0];
    assert(col.fill && !col.mono && !col.dim && !col.optional, JSON.stringify(col));
    assert.equal(table.columns.length, table.items[scan.rows[0].path].cells.length);
    assert(table.items[row(busy).path].cells[0].some((c) => c.kind === "chip" && c.text === "T-0001"));
  });
  test("the footer and the inspector show a formatted local time, never the raw UTC instant (V61 S7)", () => {
    const at = "2026-12-15T23:31:53.967Z";
    const d = new Date(at);
    const p = (n: number) => String(n).padStart(2, "0");
    const local = `${d.getDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()]} ${d.getFullYear()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
    assert.equal(stampOf(at), local);
    assert.equal(stampOf("not a date"), "an unknown time");
    const t = tableOf({ ...scan, at }, Date.parse(at) + 3 * 60_000);
    assert(t.note?.startsWith(`Scanned 3 min ago (${local}).`), t.note);
    assert(!/\d{4}-\d{2}-\d{2}T/.test(t.note ?? ""), "no ISO instant in the footer");
    for (const r of scan.rows) {
      const note = detailOf(r, at, Date.parse(at)).note ?? "";
      assert(note.includes(`From the scan of ${local}.`) && !note.includes(at), note);
    }
  });
  test("Brief rows name the source Worktree scan", () => {
    const r = createDashboardProvider({ workspace: home, cacheDir: path.join(stateDir, "cache") }).cachedSource("worktrees");
    assert(r.rows.length > 0 && r.rows.every((x: { srcLabel: string }) => x.srcLabel === "Worktree scan"));
  });
  test("Open PR is never an unqualified zero while PR state is unchecked (V60-18)", () => {
    const filt = (t: ReturnType<typeof tableOf>) => t.filters.map((x) => x.id);
    const checked = tableOf({ ...scan, rows: scan.rows.map((r) => (r.pr === undefined ? { ...r, pr: null } : r)) }, now);
    assert(filt(checked).includes("open-pr") && !filt(checked).includes("pr-unknown"), "all PRs checked: Open PR only");
    const unchecked = scan.rows.filter((r) => r.pr === undefined).length;
    assert.equal(Object.values(table.items).filter((i) => i.filters.includes("pr-unknown")).length, unchecked);
    assert.equal(filt(table).includes("pr-unknown"), unchecked > 0);
    const offline = tableOf({ ...scan, rows: listRows({ ...opts, noPr: true }) }, now);
    assert(!filt(offline).includes("open-pr") && filt(offline).includes("pr-unknown"), filt(offline).join());
    assert.equal(Object.values(offline.items).filter((i) => i.filters.includes("pr-unknown")).length, scan.rows.length);
    const mixed = tableOf({ ...scan, rows: scan.rows.map((r, i) => (i === 0 ? { ...r, pr: undefined } : r.pr === undefined ? { ...r, pr: null } : r)) }, now);
    assert(filt(mixed).includes("open-pr") && filt(mixed).includes("pr-unknown"));
    assert.equal(Object.values(mixed.items).filter((i) => i.filters.includes("pr-unknown")).length, 1);
    assert(dashboardTableSchema.safeParse(offline).success && dashboardTableSchema.safeParse(mixed).success, "the host accepts them");
  });
  test("Brief rows: T4 waiting (not when wt land asked), proof stale on an open PR, missing on disk (rule 5)", () => {
    const titles = attentionOf(scan, now).map((a) => a.title).sort();
    assert.deepEqual(titles, ["app feat/stale: proof stale on an open PR", "app feat/t4: T4 PR waiting for your review", "app feat/gone: missing on disk"].sort(), titles.join(" | "));
    assert.equal(new Set(attentionOf(scan, now).map((a) => a.key)).size, attentionOf(scan, now).length);
    assert.match(attentionOf(scan, now).find((a) => /T4/.test(a.title))!.reason, /it has no approving review/);
  });
  test("an unknown review decision says so, not 'no approving review'", () => {
    const unknown = needsOf({ ...row(t4), reviewDecision: undefined });
    assert.match(unknown[0].reason, /review decision is unknown/);
    assert.doesNotMatch(unknown[0].reason, /no approving review/);
    assert.equal(needsOf({ ...row(t4), reviewDecision: "APPROVED" }).length, 0);
  });
  test("a stale scan labels its Brief rows and chips; one older than a day shows none", () => {
    const later = now + 3 * 3_600_000;
    assert(attentionOf(scan, later).every((a) => /it may be out of date/.test(a.reason)));
    assert.match(chipsOf(scan, ["T-0001"], later)["T-0001"][0].title ?? "", /it may be out of date/);
    const old = now + 25 * 3_600_000;
    assert.deepEqual(attentionOf(scan, old), []);
    assert.deepEqual(chipsOf(scan, ["T-0001"], old), {});
  });
  test("task chips: branch, PR, the most pressing word; none for tasks without a worktree", () => {
    const chips = chipsOf(scan, ["T-0001", "T-0404"], now);
    assert.deepEqual(chips["T-0001"].map((c) => c.label), ["feat/busy", "Uncommitted 1"]);
    assert.equal(chips["T-0404"], undefined);
  });
  const parsed = dashboardTableSchema.safeParse(table);
  assert(parsed.success, JSON.stringify(parsed.error?.issues?.slice(0, 3)));
  console.log("ok: the register parses with the host's table schema (details included)");
  passed++;
  test("the provider reads the scan file; no scan says so; bad rows and oversized files are left out", () => {
    const cacheDir = path.join(stateDir, "cache");
    const provider = createDashboardProvider({ workspace: home, cacheDir });
    const r = provider.cachedSource("worktrees");
    assert.equal(r.rows.length, 9);
    assert.equal(r.table?.items[row(gone).path].filters.includes("needs-you"), true);
    const none = createDashboardProvider({ workspace: tmp, cacheDir: path.join(tmp, "nowhere", "cache") }).cachedSource("worktrees");
    assert.match(none.error ?? "", /No worktree scan yet/);
    // The page shows the error line alone, so it must say how to fill the page now: Run now in System, Jobs, or `dodd wt scan`.
    for (const part of ["Run now", "System, Jobs", "/system?tab=jobs&job=worktree-scan", "`dodd wt scan`"]) assert(none.error?.includes(part), `the empty state names ${part}`);
    assert.equal(provider.attention("needs-you").length, 3);
    assert.deepEqual(Object.keys(provider.taskChips([{ id: "T-0001" }])), ["T-0001"]);
    const odd = path.join(tmp, "odd.json");
    fs.writeFileSync(odd, JSON.stringify({ ...scan, rows: [null, {}, 7, ...scan.rows] }));
    assert.equal(readScan(odd)?.rows.length, 9);
    fs.writeFileSync(odd, " ".repeat(MAX_SCAN_BYTES + 1));
    assert.equal(readScan(odd), null);
  });
  test("a gh failure keeps every row, with PR state unknown and the error recorded", () => {
    const profile = path.join(home, "profiles", "AA.yaml");
    const saved = fs.readFileSync(profile, "utf8");
    put(profile, stringify({ repos: [{ name: "app", base, remote: "owner/app", ghUser: "someone-else", verify: { quick: ['node -e "process.exit(0)"'] } }] }));
    try {
      const { scan: s } = runScan(opts);
      assert.equal(s.rows.length, 9);
      assert(s.rows.every((x) => x.pr === undefined && x.reviewDecision === undefined));
      assert.match(s.prError ?? "", /someone-else/);
    } finally {
      fs.writeFileSync(profile, saved);
    }
  });
  test("a scan that cannot list keeps the last good rows and records the error", () => {
    runScan(opts);
    const defaults = path.join(home, "profiles", "_defaults.yaml");
    const saved = fs.readFileSync(defaults, "utf8");
    fs.rmSync(defaults);
    try {
      const { scan: s } = runScan(opts);
      assert.equal(s.rows.length, 9);
      assert.match(s.error ?? "", /_defaults\.yaml/);
      assert.equal(typeof s.errorAt, "string");
      assert.equal(JSON.parse(fs.readFileSync(scanFile(home), "utf8")).rows.length, 9);
    } finally {
      fs.writeFileSync(defaults, saved);
    }
  });
  // ---- the facts for a page of the core (`worktree` on a row, `worktreeFacts` on the source)
  const scanOnDisk = scanFile(home);
  const source = () => createDashboardProvider({ workspace: home, cacheDir: path.join(stateDir, "cache") }).cachedSource("worktrees");
  test("facts: managed, external, merged, missing, detached and an unknown PR; the rest of the answer is as before", () => {
    const detached = make("detached");
    sh(detached, ["checkout", "--detach"]);
    const { scan: s } = runScan(opts);
    const result = source();
    const fact = (p: string) => {
      const found = result.rows.find((r) => path.resolve(r.key) === path.resolve(p))?.worktree;
      assert(found, `facts for ${p}`);
      return found;
    };
    const of = (p: string) => { const f = fact(p); return [f.branch, f.changed, f.unpushed, f.merged, f.removable, f.missing]; };
    assert.deepEqual(of(busy), ["feat/busy", 1, 1, false, false, false]);
    assert.deepEqual(of(merged), ["feat/merged", 0, 0, true, true, false]);
    assert.deepEqual(of(gone), ["feat/gone", null, null, false, false, true]);
    assert.deepEqual(of(detached), [null, 0, 0, true, true, false], "detached: no branch; already in the base, so removable");
    assert.equal(fact(external).removable, false, "an external one is never offered for removal");
    assert.deepEqual([fact(busy).repo, fact(busy).project, fact(busy).task, fact(busy).session, fact(busy).changedAt], ["app", "AA", "T-0001", "sess-contract", null]);
    assert.equal(fact(external).session, null);
    assert.equal(path.resolve(fact(busy).path), path.resolve(busy));
    const unknownPr = factOf({ ...row(t4), pr: undefined, mergedIntoBase: false });
    assert.deepEqual([unknownPr.merged, unknownPr.removable], [false, false]);
    assert.equal(factOf({ ...row(busy), project: "?" }).project, null);
    // Only additions: without them the rows, and the table, are what they were.
    for (const r of result.rows) {
      const scanned = s.rows.find((x) => x.path === r.key)!;
      const { worktree, ...before } = r;
      assert.deepEqual(before, { key: r.key, type: "worktree", source: "worktrees", srcLabel: "Worktree scan", title: scanned.branch ?? path.basename(scanned.path), ...(scanned.created ? { age_iso: scanned.created } : {}) });
    }
    assert.deepEqual(Object.keys(result).sort(), ["cached", "fetchedAt", "rows", "stale", "table", "worktreeFacts"]);
    assert.deepEqual(result.worktreeFacts, { unread: [] });
    assert(dashboardTableSchema.safeParse(result.table).success);
  });
  test("facts: removable only when cleanup would take it: an ignored note or a half folder says no, and a half folder is not gone", () => {
    const [noted, half] = ["ig-noted", "half-folder"].map(make);
    fs.appendFileSync(path.join(base, ".git", "info", "exclude"), "\nnotes-kept\n");
    fs.mkdirSync(path.join(noted!, "notes-kept"));
    fs.writeFileSync(path.join(noted!, "notes-kept", "plan.md"), "work\n");
    fs.rmSync(path.join(half!, ".git"));
    const { scan: s } = runScan({ ...opts, now: () => new Date(Date.now() + 40 * 86_400_000) });
    const at = (p: string) => s.rows.find((r) => path.resolve(r.path) === path.resolve(p))!;
    assert.deepEqual(at(noted!).cleanup.reasons, ["ignored files that would be lost (1): notes-kept/plan.md"]);
    assert.equal(factOf(at(noted!)).removable, false);
    assert.deepEqual([factOf(at(half!)).missing, factOf(at(half!)).removable, factOf(at(half!)).changed], [false, false, null]);
    assert(s.skipped?.some((x) => x.name === "half-folder" && x.reason === "worktree folder unreadable"));
    fs.rmSync(noted!, { recursive: true, force: true });
    fs.rmSync(half!, { recursive: true, force: true });
    sh(base, ["worktree", "prune"]);
    runScan(opts);
  });
  // The core's own reader of these facts, from 0.66 on: what a project's page gets.
  const reader = path.join(coreRoot, "apps", "control-plane", "lib", "project-worktrees.ts");
  if (!fs.existsSync(reader)) console.log("skip: a project's worktrees (this core has no project-worktrees.ts)");
  else {
    const { buildProjectWorktrees } = await import(pathToFileURL(reader).href);
    test("facts: the core's project page gets every row of the project, none is odd, and the state is ok", () => {
      const result = source();
      const answer = buildProjectWorktrees({
        key: "AA", limit: 100, sources: [{ id: "worktrees", label: "Worktree scan", result, href: null }],
        projectKey: (label: string) => (label === "AA" ? "AA" : null), sessions: () => ({ list: [], unread: [] }), tasks: () => ({ list: [], unread: [] }),
      });
      assert.equal(answer.state, "ok");
      assert.equal(answer.total, result.rows.filter((r) => r.worktree?.project === "AA").length);
      assert(answer.total > 0);
      assert.deepEqual(answer.unread, []);
      const { worktreeFacts: _facts, ...rest } = result;
      const before = { ...rest, rows: result.rows.map(({ worktree: _w, ...r }) => r) };
      const old = buildProjectWorktrees({
        key: "AA", limit: 5, sources: [{ id: "worktrees", label: "Worktree scan", result: before, href: null }],
        projectKey: () => "AA", sessions: () => ({ list: [], unread: [] }), tasks: () => ({ list: [], unread: [] }),
      });
      assert.equal(old.state, "old", "without the facts the core says so, as with pack 0.4.7");
    });
  }
  test("facts: no scan and no record is silent; a damaged, unreadable or partly read scan is named, without a path; then fine again", () => {
    const good = fs.readFileSync(scanOnDisk, "utf8");
    const unread = () => {
      const r = source();
      const text = JSON.stringify(r.worktreeFacts);
      assert(!text.includes(tmp) && !/[\\/]/.test(text), `no path: ${text}`);
      return [r.rows.length, r.worktreeFacts?.unread];
    };
    const total = source().rows.length;
    // Without a scan the page has what dodd wt recorded (first-scan.selftest.ts); here there is nothing else.
    const records = path.join(stateDir, "worktrees.jsonl");
    fs.renameSync(records, `${records}.aside`);
    fs.rmSync(scanOnDisk);
    assert.deepEqual(unread(), [0, []], "missing");
    fs.writeFileSync(scanOnDisk, "{ half");
    assert.deepEqual(unread(), [0, ["The scan file is damaged."]]);
    fs.writeFileSync(scanOnDisk, JSON.stringify({ version: 2 }));
    assert.deepEqual(unread(), [0, ["The scan file is damaged."]]);
    fs.rmSync(scanOnDisk);
    fs.mkdirSync(scanOnDisk);
    assert.deepEqual(unread(), [0, ["The scan file could not be opened."]], "a folder in its place");
    fs.rmdirSync(scanOnDisk);
    const parsedScan = JSON.parse(good);
    fs.writeFileSync(scanOnDisk, JSON.stringify({ ...parsedScan, rows: [...parsedScan.rows, {}], error: `failed at ${tmp}`, errorAt: parsedScan.at, prError: `gh in ${tmp}`, skipped: [{ name: "x", reason: "EACCES" }, { name: "y", reason: "reserved volume folder" }] }));
    assert.deepEqual(unread(), [total, ["Damaged rows left out of the scan: 1.", "The last scan failed; these rows are from an earlier one.", "Pull request states could not be read.", "Not allowed to read worktree folders: 1."]]);
    fs.writeFileSync(scanOnDisk, good);
    assert.deepEqual(unread(), [total, []], "fine again");
    fs.renameSync(`${records}.aside`, records);
  });
  // EACCES on the file itself needs the core's fault helper (cores before 0.65 do not have it).
  const faults = path.join(coreRoot, "ops", "scripts", "lib", "fault-preload.mjs");
  if (!fs.existsSync(faults)) console.log("skip: not allowed to read the scan (this core has no fault-preload.mjs)");
  else test("facts: a scan that may not be read is named", () => {
    const probe = path.join(tmp, "probe.cjs");
    fs.writeFileSync(probe, [
      `const { createDashboardProvider } = require(${JSON.stringify(path.join(import.meta.dirname, "..", "dist", "provider.cjs"))});`,
      `const r = createDashboardProvider({ workspace: ${JSON.stringify(home)}, cacheDir: ${JSON.stringify(path.join(stateDir, "cache"))} }).cachedSource("worktrees");`,
      "console.log(JSON.stringify([r.rows.length, r.worktreeFacts.unread]));",
    ].join("\n"));
    for (const op of ["statSync", "readFileSync"]) {
      const r = spawnSync(process.execPath, ["--import", pathToFileURL(faults).href, probe], { env: { ...env, DODD_FAULTS: JSON.stringify([{ op, match: "scan.json", code: "EACCES", times: 9 }]) }, encoding: "utf8", windowsHide: true });
      assert.equal(r.status, 0, r.stderr);
      const [shown, unread] = JSON.parse(r.stdout);
      assert(shown > 0, "what dodd wt recorded");
      assert.deepEqual(unread, ["Not allowed to read the scan file.", "There is no finished scan to show, so worktrees may be missing."], op);
    }
  });
  console.log(`worktrees contract: ${passed} checks passed`);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${(e as Error).message})`); // never in place of what failed above
  }
}
