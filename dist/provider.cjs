"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/provider.ts
var provider_exports = {};
__export(provider_exports, {
  DROP_AFTER_MS: () => DROP_AFTER_MS,
  MAX_SCAN_BYTES: () => MAX_SCAN_BYTES,
  NO_SCAN: () => NO_SCAN,
  PAGE_HREF: () => PAGE_HREF,
  PATH_COLUMN_CHARS: () => PATH_COLUMN_CHARS,
  SOURCE: () => SOURCE,
  STALE_AFTER_MS: () => STALE_AFTER_MS,
  agoText: () => agoText,
  attentionOf: () => attentionOf,
  chipsOf: () => chipsOf,
  createDashboardProvider: () => createDashboardProvider,
  detailOf: () => detailOf,
  factOf: () => factOf,
  needsOf: () => needsOf,
  prCells: () => prCells,
  psQuote: () => psQuote,
  quotePath: () => quotePath,
  readScan: () => readScan,
  readScanFile: () => readScanFile,
  resultOf: () => resultOf,
  shQuote: () => shQuote,
  shortPath: () => shortPath,
  stampOf: () => stampOf,
  stateCells: () => stateCells,
  tableOf: () => tableOf,
  version: () => version,
  whenText: () => whenText
});
module.exports = __toCommonJS(provider_exports);
var import_node_fs2 = __toESM(require("node:fs"), 1);
var import_node_path2 = __toESM(require("node:path"), 1);

// src/fsstate.ts
var import_node_fs = __toESM(require("node:fs"), 1);
var import_node_path = __toESM(require("node:path"), 1);
function pathState(target) {
  for (let p = target; ; p = import_node_path.default.dirname(p)) {
    let stat;
    try {
      stat = import_node_fs.default.statSync(p);
    } catch (e) {
      const code = e?.code;
      if (code === "EACCES" || code === "EPERM") return "denied";
      if (code !== "ENOENT" && code !== "ENOTDIR") return "blocked";
      if (import_node_path.default.dirname(p) === p) return "missing";
      continue;
    }
    if (p === target) return stat.isDirectory() ? "dir" : "file";
    return stat.isDirectory() ? "missing" : "blocked";
  }
}

// src/provider.ts
var SOURCE = "worktrees";
var PAGE_HREF = "/packs/worktree-monitoring/worktrees";
var STALE_AFTER_MS = 2 * 60 * 60 * 1e3;
var DROP_AFTER_MS = 24 * 60 * 60 * 1e3;
var MAX_SCAN_BYTES = 5 * 1024 * 1024;
var chip = (text, extra = {}) => ({ text, kind: "chip", ...extra });
var psQuote = (s) => `'${s.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
var shQuote = (s) => `'${s.replace(/'/g, "'\\''")}'`;
function quotePath(p) {
  const slashed = p.replace(/\\/g, "/");
  if (/^[A-Za-z0-9_./:@+-]+$/.test(slashed)) return slashed;
  if (!/['\u2018-\u201b]/.test(slashed)) return `'${slashed}'`;
  if (!/[$`!"\u201c-\u201e]/.test(slashed)) return `"${slashed}"`;
  return process.platform === "win32" ? psQuote(slashed) : shQuote(slashed);
}
function agoText(iso, now) {
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "at an unknown time";
  const min = Math.max(0, Math.round(ms / 6e4));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}
var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
var pad2 = (n) => String(n).padStart(2, "0");
function stampOf(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "an unknown time";
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
var whenText = (iso, now) => Number.isFinite(Date.parse(iso)) ? `${agoText(iso, now)} (${stampOf(iso)})` : agoText(iso, now);
var label = (r) => r.branch ?? import_node_path2.default.basename(r.path);
var PATH_COLUMN_CHARS = 20;
function shortPath(p, max = PATH_COLUMN_CHARS) {
  const slashed = p.replace(/\\/g, "/").replace(/\/+$/, "");
  if (slashed.length <= max) return slashed;
  const parts = slashed.split("/");
  let tail = parts.pop() ?? "";
  while (parts.length && `\u2026/${parts[parts.length - 1]}/${tail}`.length <= max) tail = `${parts.pop()}/${tail}`;
  return tail.length + 2 > max ? `${tail.slice(0, max - 1)}\u2026` : `\u2026/${tail}`;
}
var nothingToLand = (r) => r.pr?.state !== "OPEN" && (mergedByPr(r) || r.mergedIntoBase === true) && r.dirty === 0 && r.unpushed === 0;
var mergedByPr = (r) => r.pr?.state === "MERGED" && r.prHasHead !== false && r.prHasHead !== null && r.prIntoBase !== false && r.prIntoBase !== null;
var keyOf = (s) => s.replace(/[^A-Za-z0-9._:-]+/g, "-").slice(0, 70);
function stateCells(r, now = Date.now()) {
  const c = [r.managed ? chip("Managed", { icon: "folder" }) : chip("External", { icon: "link", quiet: true })];
  if (r.missing) c.push(chip("Missing on disk", { tone: "danger" }));
  if (r.dirty) c.push(chip(`Uncommitted ${r.dirty}`, { tone: "warn" }));
  if (r.unpushed) c.push(chip(`Unpushed ${r.unpushed}`, { tone: "warn" }));
  if (r.verify && !r.missing) {
    const when = agoText(r.verify.at, now);
    if (!r.verify.ok) c.push(chip(`Verify failed (${r.verify.level}, ${when})`, { tone: "danger" }));
    else if (r.proofStale === true) c.push(chip(`Proof stale (${r.verify.level}, ${when})`, { tone: "warn", icon: "clock" }));
    else if (r.proofStale === false) c.push(chip(`Verified ${r.verify.level}, ${when}`, { tone: "ok" }));
    else c.push(chip(`Evidence ${r.verify.level}, ${when}, not re-checked`, { icon: "info", quiet: true }));
  }
  return c;
}
function prCells(r) {
  if (r.pr === void 0) return [chip("PR unknown", { icon: "info", quiet: true })];
  if (r.pr === null) return [{ text: "none" }];
  const state = r.pr.state.toLowerCase();
  return [
    /^https:\/\//.test(r.pr.url) ? { text: `#${r.pr.number}`, kind: "link", href: r.pr.url } : { text: `#${r.pr.number}` },
    chip(`PR ${state}`, state === "merged" ? { tone: "ok" } : state === "open" ? { icon: "pipeline" } : {})
  ];
}
function sessionCells(r) {
  if (r.sessionState.word === "stopped") return [{ text: "stopped" }];
  if (r.sessionState.word === "last seen" && r.sessionState.at) return [{ text: "last seen" }, { text: r.sessionState.at, kind: "age" }];
  return [{ text: "unknown" }];
}
function detailOf(r, scanAt, now = Date.now()) {
  const facts = [
    { label: "Path", cells: [{ text: r.path }] },
    { label: "Repo", cells: [{ text: `${r.repo}${r.project && r.project !== "?" ? ` (${r.project})` : ""}` }] },
    { label: "Branch", cells: [{ text: r.branch ?? `detached at ${(r.head ?? "?").slice(0, 12)}` }] },
    { label: "State", cells: stateCells(r, now) },
    { label: "Pull request", cells: [...prCells(r), ...r.reviewDecision ? [{ text: `review: ${r.reviewDecision.toLowerCase().replace(/_/g, " ")}` }] : []] },
    { label: "Verify", cells: r.verify ? [{ text: `${r.verify.level}, ${r.verify.ok ? "passed" : "failed"}` }, { text: r.verify.at, kind: "age" }] : [{ text: "no evidence recorded" }] },
    { label: "Proof", cells: [{ text: !r.verify ? "nothing to compare" : r.proofStale === null ? "not checked in this scan" : r.proofStale ? "stale: changed since the evidence" : "matches the worktree" }] }
  ];
  if (r.tier) facts.push({ label: "Review tier", cells: [{ text: r.tier }] });
  facts.push({ label: "Task", cells: [{ text: r.linkedTask ?? "none" }] });
  facts.push({ label: "Session", cells: sessionCells(r) });
  if (r.created) facts.push({ label: "Created", cells: [{ text: r.created, kind: "age" }] });
  const blocks = [{
    heading: "Cleanup",
    text: r.cleanup.eligible ? "The cleanup policy would remove this worktree. Nothing is deleted from this page." : `The cleanup policy keeps it:
${r.cleanup.reasons.map((x) => `- ${x}`).join("\n")}`
  }];
  if (r.tier && r.tierReasons.length) blocks.push({ heading: `Why ${r.tier}`, text: r.tierReasons.slice(0, 6).map((x) => `- ${x}`).join("\n") });
  const commands = [];
  if (r.managed && !r.missing) {
    commands.push({ label: "Status in a terminal", text: `dodd wt status ${quotePath(r.path)}` });
    if (!nothingToLand(r)) commands.push({ label: "Land it (opens or updates the PR)", text: `dodd wt land ${quotePath(r.path)}` });
    if (r.cleanup.eligible) {
      commands.push({ label: "See what cleanup would remove (removes nothing)", text: "dodd wt cleanup --dry-run" });
      blocks.push({
        heading: "Removes every allowed worktree",
        text: "dodd wt cleanup --yes\n\nNot only this one: every worktree the cleanup policy allows, in every repo. Read the dry run first; the undo ledger is kept.",
        mono: true
      });
    }
  }
  return {
    title: label(r),
    meta: `${r.repo} \xB7 ${r.managed ? "managed" : "external"}`,
    facts,
    blocks,
    ...commands.length ? { commands } : {},
    note: r.managed ? `From the scan of ${stampOf(scanAt)}. Nothing runs from this page: land and remove in a terminal.` : `External: not made by dodd wt, so no action is offered. From the scan of ${stampOf(scanAt)}.`
  };
}
function needsOf(r, staleNote = "") {
  const out = [];
  {
    const name = `${r.repo} ${label(r)}`;
    const open = r.pr?.state === "OPEN";
    if (open && r.tier === "T4" && r.reviewDecision !== "APPROVED" && !r.reviewAsked) {
      out.push({
        key: keyOf(`t4:${r.repo}:${label(r)}`),
        severity: "attention",
        title: `${name}: T4 PR waiting for your review`,
        reason: `PR #${r.pr.number} is T4${r.tierReasons[0] ? ` (${r.tierReasons[0]})` : ""}; ${r.reviewDecision === void 0 ? "its review decision is unknown (gh could not say)" : "it has no approving review"}.${staleNote}`,
        href: r.pr.url,
        external: true
      });
    }
    if (open && r.verify && r.proofStale === true) {
      out.push({
        key: keyOf(`stale:${r.repo}:${label(r)}`),
        severity: "attention",
        title: `${name}: proof stale on an open PR`,
        reason: `It changed since its ${r.verify.level} verify. Run dodd wt verify in it before landing.${staleNote}`,
        href: PAGE_HREF
      });
    }
    if (r.missing) {
      out.push({
        key: keyOf(`missing:${r.repo}:${label(r)}`),
        severity: "attention",
        title: `${name}: missing on disk`,
        reason: `Git still registers it, but the folder is gone. Run dodd wt cleanup to see what to do.${staleNote}`,
        href: PAGE_HREF
      });
    }
  }
  return out;
}
function freshness(scan, now) {
  const age = now - Date.parse(scan.at);
  if (!(age <= DROP_AFTER_MS)) return null;
  return { note: age > STALE_AFTER_MS ? ` (From a scan ${agoText(scan.at, now)}; it may be out of date.)` : "" };
}
function attentionOf(scan, now = Date.now()) {
  const fresh = scan ? freshness(scan, now) : null;
  if (!scan || !fresh) return [];
  const out = scan.rows.flatMap((r) => needsOf(r, fresh.note));
  const seen = /* @__PURE__ */ new Map();
  return out.map((a) => {
    const n = seen.get(a.key) ?? 0;
    seen.set(a.key, n + 1);
    return n ? { ...a, key: `${a.key}-${n}` } : a;
  });
}
function chipsOf(scan, taskIds, now = Date.now()) {
  const out = {};
  const fresh = scan ? freshness(scan, now) : null;
  if (!scan || !fresh) return out;
  const rows = scan.rows;
  for (const id of taskIds) {
    const r = rows.find((x) => x.linkedTask === id);
    if (!r) continue;
    const name = label(r);
    const chips = [{ label: name.length > 40 ? `${name.slice(0, 39)}\u2026` : name, icon: "branch", title: `${name} \u2014 ${r.path}${fresh.note}` }];
    if (r.pr) chips.push({ label: `PR ${r.pr.state.toLowerCase()}`, ...r.pr.state === "MERGED" ? { tone: "ok" } : {}, title: r.pr.url });
    else if (r.pr === void 0) chips.push({ label: "PR unknown", icon: "info" });
    const words = stateCells(r, now).slice(1).filter((c) => c.tone === "danger" || c.tone === "warn" || c.tone === "ok");
    const pressing = words.find((c) => c.tone === "danger") ?? words.find((c) => c.tone === "warn") ?? words[0];
    if (pressing) chips.push({ label: pressing.text, ...pressing.tone ? { tone: pressing.tone } : {}, ...pressing.icon ? { icon: pressing.icon } : {} });
    out[id] = chips.slice(0, 3);
  }
  return out;
}
function tableOf(scan, now = Date.now()) {
  const items = {};
  for (const r of scan.rows) {
    const filters = [""];
    if (needsOf(r).length) filters.push("needs-you");
    filters.push(r.managed ? "managed" : "external");
    if (r.pr?.state === "OPEN") filters.push("open-pr");
    else if (r.pr === void 0) filters.push("pr-unknown");
    if (r.cleanup.eligible) filters.push("removable");
    items[r.path] = {
      group: r.repo,
      sort: r.created ?? "",
      filters,
      cells: [
        // The branch first, then the end of the path and the linked task as quiet chips: one column, so the branch
        // keeps its room when the inspector narrows the register. Session and Age return as columns once the core
        // hides secondary columns beside the inspector on pack pages.
        // Not a mono column: the core hides mono and dim columns beside the inspector, and this one must stay.
        [{ text: label(r) }, chip(shortPath(r.path), { icon: "folder", quiet: true }), ...r.linkedTask ? [chip(r.linkedTask, { icon: "task", quiet: true })] : []],
        stateCells(r, now),
        prCells(r)
      ],
      detail: detailOf(r, scan.at, now)
    };
  }
  const unchecked = scan.rows.filter((r) => r.pr === void 0).length;
  const prFilters = [
    ...unchecked < scan.rows.length || !scan.rows.length ? [{ id: "open-pr", label: "Open PR" }] : [],
    ...unchecked ? [{ id: "pr-unknown", label: "PR unknown" }] : []
  ];
  return {
    version: 1,
    columns: [
      { header: "Branch and path", fill: true },
      { header: "State" },
      { header: "PR" }
    ],
    filters: [
      { id: "", label: "All" },
      { id: "needs-you", label: "Needs you" },
      { id: "managed", label: "Managed" },
      { id: "external", label: "External" },
      ...prFilters,
      { id: "removable", label: "Cleanup would remove" }
    ],
    empty: "No worktrees in the last scan.",
    note: `Scanned ${whenText(scan.at, now)}.${scan.error ? ` The last scan failed ${agoText(scan.errorAt ?? scan.at, now)}: ${scan.error.slice(0, 200)}` : ""}${scan.prError ? ` PR state unknown: ${scan.prError.slice(0, 200)}` : ""} Read-only: landing and removal stay in the terminal (dodd wt land, dodd wt cleanup).`,
    items
  };
}
var NO_SCAN = "No worktree scan yet. The worktree-scan job writes it every 30 minutes. To fill it now, press Run now on worktree-scan in System, Jobs (/system?tab=jobs&job=worktree-scan), or run `dodd wt scan`.";
function factOf(r) {
  return {
    repo: r.repo,
    project: r.project && r.project !== "?" ? r.project : null,
    branch: r.branch ?? null,
    path: r.path,
    changed: r.dirty ?? null,
    unpushed: r.unpushed ?? null,
    merged: nothingToLand(r),
    removable: r.cleanup.eligible === true && r.dirty === 0 && r.unpushed === 0,
    // A folder without its .git file is there: Git calls it prunable, a page must not call it gone.
    missing: r.missing === true && r.exists !== true,
    task: r.linkedTask ?? null,
    session: r.session ?? null,
    changedAt: null
  };
}
var prNotKnown = (r) => !!r.branch && r.missing !== true && r.mergedIntoBase !== true && (r.pr === void 0 || (r.pr?.state === "MERGED" || r.pr?.state === "CLOSED") && typeof r.prHasHead !== "boolean" || r.pr?.state === "MERGED" && typeof r.prIntoBase !== "boolean");
function gapsOf(scan) {
  const out = [];
  if (scan.error) out.push(scan.rows.length ? "The last scan failed; these rows are from an earlier one." : "The last scan failed.");
  if (scan.prError) out.push("Pull request states could not be read.");
  const skipped = Array.isArray(scan.skipped) ? scan.skipped : [];
  const count = (...reasons) => skipped.filter((s) => reasons.includes(s?.reason)).length;
  const many = (n, one, more) => (n === 1 ? one : more).replace("#", String(n));
  const denied = count("EACCES", "EPERM");
  if (denied) out.push(`Not allowed to read worktree folders: ${denied}.`);
  const unreadFolders = count("worktree folder unreadable");
  if (unreadFolders) out.push(many(unreadFolders, "# worktree folder couldn't be read.", "# worktree folders couldn't be read."));
  const gone = count("base clone not found");
  if (gone) out.push(many(gone, "# repository wasn't found, so its worktrees may be missing.", "# repositories weren't found, so their worktrees may be missing."));
  const shut = count("base clone not allowed");
  if (shut) out.push(many(shut, "Not allowed to read # repository, so its worktrees may be missing.", "Not allowed to read # repositories, so their worktrees may be missing."));
  const broken = count("base clone unreadable");
  if (broken) out.push(many(broken, "# repository couldn't be read, so its worktrees may be missing.", "# repositories couldn't be read, so their worktrees may be missing."));
  if (count("records denied")) out.push("Not allowed to read the worktree records, so sessions and tasks may be missing.");
  if (count("records unreadable", "records damaged")) out.push("The worktree records can't be read in full, so sessions and tasks may be missing.");
  const unknown = scan.rows.filter(prNotKnown).length;
  if (unknown) out.push(many(unknown, "The pull request of # worktree isn't known.", "The pull request of # worktrees isn't known."));
  return out;
}
function resultOf(scan, now = Date.now(), unread = []) {
  const at = scan ? Date.parse(scan.at) : NaN;
  const worktreeFacts = { unread: scan ? [...unread, ...gapsOf(scan), ...Number.isNaN(at) ? ["The time of the scan can't be read."] : []] : unread };
  if (!scan) return { rows: [], cached: true, error: NO_SCAN, hint: "The worktree-scan job writes it every 30 minutes; run `dodd wt scan` to write it now.", worktreeFacts };
  const rows = scan.rows.map((r) => ({ key: r.path, type: "worktree", source: SOURCE, srcLabel: "Worktree scan", title: label(r), ...r.created ? { age_iso: r.created } : {}, worktree: factOf(r) }));
  const stale = Number.isNaN(at) || now - at > STALE_AFTER_MS;
  return { rows, cached: true, ...Number.isNaN(at) ? {} : { fetchedAt: scan.at }, stale, ...scan.error && !scan.rows.length ? { error: scan.error } : {}, table: tableOf(scan, now), worktreeFacts };
}
function readScanFile(file) {
  const failed = (reason) => ({ scan: null, unread: [reason] });
  let text;
  try {
    if (import_node_fs2.default.statSync(file).size > MAX_SCAN_BYTES) return failed("The scan file is too large to read.");
    text = import_node_fs2.default.readFileSync(file, "utf8");
  } catch (e) {
    const code = e?.code;
    const denied = "Not allowed to read the scan file.";
    if (code === "ENOENT" || code === "ENOTDIR") {
      const state = pathState(file);
      if (state === "missing") return { scan: null, unread: [] };
      if (state === "blocked") return failed("A file stands where the scan's folder should be.");
      if (state === "denied") return failed(denied);
    }
    return failed(code === "EACCES" || code === "EPERM" ? denied : "The scan file could not be opened.");
  }
  try {
    const scan = JSON.parse(text);
    if (scan?.version !== 1 || !Array.isArray(scan.rows) || typeof scan.at !== "string") return failed("The scan file is damaged.");
    const rows = scan.rows.filter((r) => r && typeof r === "object" && typeof r.path === "string" && r.path && typeof r.repo === "string" && r.cleanup && Array.isArray(r.cleanup.reasons) && r.sessionState && Array.isArray(r.tierReasons));
    const left = scan.rows.length - rows.length;
    return { scan: { ...scan, rows }, unread: left ? [`Damaged rows left out of the scan: ${left}.`] : [] };
  } catch {
    return failed("The scan file is damaged.");
  }
}
var readScan = (file) => readScanFile(file).scan;
var version = 1;
function createDashboardProvider(context) {
  const file = import_node_path2.default.join(import_node_path2.default.dirname(context.cacheDir), "packs", "worktree-monitoring", "scan.json");
  const result = () => {
    const read = readScanFile(file);
    return resultOf(read.scan, Date.now(), read.unread);
  };
  return {
    readSource: async (_id) => result(),
    cachedSource: (_id) => result(),
    attention: (_id) => attentionOf(readScan(file)),
    taskChips: (tasks) => chipsOf(readScan(file), tasks.map((t) => t.id))
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  DROP_AFTER_MS,
  MAX_SCAN_BYTES,
  NO_SCAN,
  PAGE_HREF,
  PATH_COLUMN_CHARS,
  SOURCE,
  STALE_AFTER_MS,
  agoText,
  attentionOf,
  chipsOf,
  createDashboardProvider,
  detailOf,
  factOf,
  needsOf,
  prCells,
  psQuote,
  quotePath,
  readScan,
  readScanFile,
  resultOf,
  shQuote,
  shortPath,
  stampOf,
  stateCells,
  tableOf,
  version,
  whenText
});
