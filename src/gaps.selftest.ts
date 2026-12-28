// Self-test for what a finished pull request vouches for, and for every source the
// facts are read from: what is there but can't be read is named, never left out.
//   DODD_CORE_ROOT=<core> node --import tsx src/gaps.selftest.ts
// Real repositories in a temporary folder with a fake gh; the cleanup runs only there.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { type WtRow } from "./contract.ts";
import { createDashboardProvider, factOf, resultOf } from "./provider.ts";
import { readRecords, recordsFile } from "./records.ts";
import { runScan, scanFile } from "./scan.ts";
import { cleanup, cleanupReasons, create, type WtEntry } from "./wt.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-gaps-")));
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
const home = path.join(tmp, "ws");
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_TERMINAL_PROMPT: "0", CLAUDE_CODE_SESSION_ID: "sess-gaps",
};
delete env.DODD_GH_ACCOUNTS;
delete env.GH_TOKEN;
delete env.JARVIS_HOME;
// Nothing here may reach a real workspace.
process.env.DODD_HOME = home;
delete process.env.JARVIS_HOME;
const sh = (cwd: string, args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (dir: string, file: string) => {
  put(path.join(dir, file), `${file}\n`);
  sh(dir, ["add", "-A"]);
  sh(dir, ["commit", "-m", `change ${file}`]);
  return sh(dir, ["rev-parse", "HEAD"]);
};

// ---------------------------------------------------------------- the rule, over a table of cases

const entry = (over: Partial<WtEntry>): WtEntry => ({
  repo: "app", project: "AA", path: "/w/app/x", kind: "wt", exists: true, prunable: false, branch: "feat/x", head: "a".repeat(40),
  dirty: 0, unpushed: 0, upstream: null, upstreamGone: false, mergedIntoBase: false, pr: null, task: null, session: null,
  harness: null, created: null, ageDays: 10, isProtected: false, locked: null, notMadeHere: null, ...over,
});
const rowOf = (e: WtEntry, eligible: boolean) => ({ ...e, managed: true, missing: false, linkedTask: null, cleanup: { eligible, reasons: [] } }) as unknown as WtRow;

test("the rule only gets stricter: no worktree is removable or merged that was not before", () => {
  const prs = [undefined, null, ...["OPEN", "MERGED", "CLOSED"].map((state) => ({ number: 4, state, url: "u" }))];
  let cases = 0;
  let stricter = 0;
  for (const pr of prs) for (const prHasHead of [true, false, null, undefined]) for (const prIntoBase of [true, false, null, undefined]) for (const mergedIntoBase of [true, false, null])
    for (const dirty of [0, 2, null]) for (const unpushed of [0, 1, null]) {
      const e = entry({ pr, prHasHead, prIntoBase, mergedIntoBase, dirty, unpushed });
      const done = pr?.state === "MERGED" || pr?.state === "CLOSED";
      // The two rules as they were before, word for word.
      const before = dirty === 0 && unpushed === 0 && (!!mergedIntoBase || done);
      const mergedBefore = pr?.state !== "OPEN" && (pr?.state === "MERGED" || mergedIntoBase === true) && dirty === 0 && unpushed === 0;
      const after = cleanupReasons(e, 3).length === 0;
      const fact = factOf(rowOf(e, after));
      const label = JSON.stringify({ pr: pr && pr.state, prHasHead, prIntoBase, mergedIntoBase, dirty, unpushed });
      assert(!after || before, `removable only now: ${label}`);
      assert(!fact.removable || before, `fact removable only now: ${label}`);
      assert(!fact.merged || mergedBefore, `merged only now: ${label}`);
      // Where no finished PR is asked to vouch for anything, or it holds HEAD and (merged) went into the base, nothing changed.
      if (!done || mergedIntoBase === true || (prHasHead === true && (pr?.state !== "MERGED" || prIntoBase === true))) assert.equal(after, before, label);
      else assert.equal(after, false, label);
      cases++;
      if (before && !after) stricter++;
    }
  assert.equal(cases, 2160);
  assert(stricter > 0);
});

test("removable asks for no uncommitted and no unpushed work, whatever the scan says", () => {
  for (const over of [{ dirty: 1 }, { dirty: null }, { unpushed: 1 }, { unpushed: null }])
    assert.equal(factOf(rowOf(entry({ mergedIntoBase: true, ...over }), true)).removable, false, JSON.stringify(over));
  assert.equal(factOf(rowOf(entry({ mergedIntoBase: true }), true)).removable, true);
});

test("a scan made before the field reads as it did, and its rows are counted as not known", () => {
  const old = rowOf(entry({ pr: { number: 4, state: "MERGED", url: "u" } }), true);
  assert.deepEqual([factOf(old).merged, factOf(old).removable], [true, true]);
  const row = { ...old, sessionState: { word: "unknown", at: null }, tierReasons: [] } as WtRow;
  const result = resultOf({ version: 1, at: new Date().toISOString(), rows: [row] });
  assert.deepEqual(result.worktreeFacts, { unread: ["The pull request of 1 worktree isn't known."] });
});

try {
  const wtRoot = path.join(tmp, "wt");
  const remote = path.join(tmp, "remote.git");
  const seed = path.join(tmp, "seed");
  const base = path.join(tmp, "app");
  const ghState = path.join(tmp, "gh-state.json");
  const ghLog = path.join(tmp, "gh-log.txt");
  const fakeGh = path.join(tmp, "fake-gh.mjs");
  const profiles = path.join(home, "profiles");
  Object.assign(env, { DODD_HOME: home, DODD_WT_GH: fakeGh, FAKE_GH_STATE: ghState, FAKE_GH_LOG: ghLog });
  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }], defaultProject: "AA" }));
  put(path.join(profiles, "_defaults.yaml"), stringify({ wtRoot, cleanupMinAgeDays: 0 }));
  put(path.join(profiles, "AA.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app" }] }));
  put(fakeGh, [
    'import fs from "node:fs";',
    "const a = process.argv.slice(2);",
    "const val = (n) => a[a.indexOf(n) + 1];",
    'fs.appendFileSync(process.env.FAKE_GH_LOG, a.slice(0, 3).join(" ") + "\\n");',
    'if (process.env.FAKE_GH_MODE === "fail") process.exit(1);',
    'if (process.env.FAKE_GH_MODE === "damaged") { console.log("<html>"); process.exit(0); }',
    'const prs = JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, "utf8"));',
    'if (a[0] === "pr" && a[1] === "list") { console.log(JSON.stringify(prs.filter((p) => p.head === val("--head")).map(({ number, state, url, headRefOid, baseRefName = "main" }) => ({ number, state, url, headRefOid, baseRefName })))); process.exit(0); }',
    'if (a[0] === "pr" && a[1] === "view" && val("--json") === "commits") { const p = prs.find((x) => String(x.number) === a[2]); if (!p?.commits) process.exit(1); console.log(JSON.stringify({ commits: p.commits.map((oid) => ({ oid })) })); process.exit(0); }',
    "process.exit(1);",
  ].join("\n"));
  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env, windowsHide: true });
  fs.mkdirSync(seed);
  sh(seed, ["init", "-b", "main"]);
  commit(seed, "README.md");
  sh(seed, ["remote", "add", "origin", remote]);
  sh(seed, ["push", "-u", "origin", "main"]);
  spawnSync("git", ["clone", remote, base], { env, windowsHide: true });
  const opts = { env, home };
  const dirs: Record<string, string> = {};
  const prs: { number: number; state: string; url: string; head: string; headRefOid?: string; commits?: string[] }[] = [];
  const pr = (slug: string, state: string, headRefOid?: string, commits?: string[]) => {
    const number = prs.length + 1;
    prs.push({ number, state, url: `https://github.com/owner/app/pull/${number}`, head: `feat/${slug}`, ...(headRefOid ? { headRefOid } : {}), ...(commits ? { commits } : {}) });
    return number;
  };
  const make = (slug: string) => (dirs[slug] = create({ repo: "app", slug, noFetch: true }, opts).path);
  const push = (dir: string) => sh(dir, ["push", "-u", "origin", "HEAD"]);
  const started = (slug: string) => {
    const dir = make(slug);
    const first = commit(dir, `${slug}.txt`);
    push(dir);
    return { dir, first };
  };
  /** Somebody adds a commit to the branch on GitHub; the clone never fetches it. */
  const onGitHub = (slug: string) => {
    sh(seed, ["fetch", "origin", `feat/${slug}`]);
    sh(seed, ["checkout", "-B", `gh-${slug}`, "FETCH_HEAD"]);
    const oid = commit(seed, `${slug}-github.txt`);
    sh(seed, ["push", "origin", `HEAD:feat/${slug}`]);
    sh(seed, ["checkout", "main"]);
    return oid;
  };

  // equal: squash merged, HEAD is the PR's last commit.
  const equal = started("equal");
  sh(seed, ["fetch", "origin", "feat/equal"]);
  sh(seed, ["merge", "--squash", "FETCH_HEAD"]);
  sh(seed, ["commit", "-m", "squashed"]);
  sh(seed, ["push", "origin", "main"]);
  sh(base, ["fetch", "origin", "main"]);
  pr("equal", "MERGED", equal.first);
  const behind = started("behind");
  const second = commit(behind.dir, "behind-2.txt");
  push(behind.dir);
  sh(behind.dir, ["reset", "--hard", "HEAD~1"]);
  pr("behind", "MERGED", second);
  const pushed = started("pushed");
  const pushedPr = pr("pushed", "MERGED", pushed.first);
  commit(pushed.dir, "pushed-after.txt");
  push(pushed.dir);
  const local = started("local");
  pr("local", "MERGED", local.first);
  commit(local.dir, "local-after.txt");
  const updated = started("updated");
  pr("updated", "MERGED", onGitHub("updated"), [updated.first, "0".repeat(40)]);
  const ahead = started("ahead");
  pr("ahead", "MERGED", onGitHub("ahead"), [ahead.first, "0".repeat(40)]);
  commit(ahead.dir, "ahead-after.txt");
  const mute = started("mute");
  const mutePr = pr("mute", "MERGED", onGitHub("mute"));
  const late = started("late");
  const latePr = pr("late", "CLOSED", late.first);
  commit(late.dir, "late-after.txt");
  push(late.dir);
  const closed = started("closed");
  pr("closed", "CLOSED", closed.first);
  const blank = started("blank");
  pr("blank", "MERGED");
  const save = () => fs.writeFileSync(ghState, JSON.stringify(prs));
  save();

  const scanRowsNow = () => runScan(opts).scan.rows;
  const row = (rows: WtRow[], slug: string) => rows.find((r) => r.branch === `feat/${slug}`)!;

  test("a finished PR covers a worktree only when it holds HEAD (equal, behind, later commits, updated on GitHub, gh silent)", () => {
    const rows = scanRowsNow();
    const got = Object.fromEntries(Object.keys(dirs).map((slug) => {
      const r = row(rows, slug);
      return [slug, [r.prHasHead, factOf(r).merged, factOf(r).removable]];
    }));
    assert.deepEqual(got, {
      equal: [true, true, true], behind: [true, true, true], pushed: [false, false, false], local: [false, false, false],
      updated: [true, true, true], ahead: [false, false, false], mute: [null, false, false], late: [false, false, false],
      closed: [true, false, true], blank: [null, false, false],
    });
    assert.deepEqual(row(rows, "pushed").cleanup.reasons, [`new commits after PR #${pushedPr} was merged`]);
    assert.deepEqual(row(rows, "late").cleanup.reasons, [`new commits after PR #${latePr} was closed`]);
    assert.deepEqual(row(rows, "mute").cleanup.reasons, [`can't tell whether PR #${mutePr} holds the last commit`]);
    assert.equal(row(rows, "local").cleanup.reasons[0], "unpushed (1 commit)");
    // The PR's commits are asked for only when its last commit is not in the clone, once each.
    fs.writeFileSync(ghLog, "");
    scanRowsNow();
    assert.equal(fs.readFileSync(ghLog, "utf8").split("\n").filter((l) => l.startsWith("pr view")).length, 3);
  });

  test("cleanup --yes in the made-up repositories keeps every worktree with work its PR does not hold", () => {
    assert(home.startsWith(tmp) && env.DODD_HOME === home);
    const heads = Object.fromEntries(Object.entries(dirs).map(([slug, dir]) => [slug, sh(dir, ["rev-parse", "HEAD"])]));
    const r = cleanup({ yes: true, minAgeDays: 0 }, opts);
    assert.deepEqual(r.removable.map((x) => x.entry.branch).sort(), ["feat/behind", "feat/closed", "feat/equal", "feat/updated"]);
    for (const slug of ["equal", "behind", "updated", "closed"]) assert(!fs.existsSync(dirs[slug]!), `${slug} is removed`);
    for (const slug of ["pushed", "local", "ahead", "mute", "late", "blank"]) assert.equal(sh(dirs[slug]!, ["rev-parse", "HEAD"]), heads[slug], `${slug} stays`);
  });

  // ---- every source: missing, damaged, not allowed, a file in a folder's place, then fine again

  // Every finished PR can now be told, so a workspace in order says nothing.
  Object.assign(prs.find((p) => p.head === "feat/mute")!, { commits: [mute.first] });
  Object.assign(prs.find((p) => p.head === "feat/blank")!, { headRefOid: blank.first });
  save();

  /** Runs with these node:fs calls refused for a path and everything under it. */
  const refused = <T>(target: string, ops: (keyof typeof fs)[], run: () => T): T => {
    const hit = (p: unknown) => {
      const rel = path.relative(target, String(p));
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    };
    const real = ops.map((op) => [op, fs[op]] as const);
    const table = fs as unknown as Record<string, unknown>;
    for (const [op, fn] of real) {
      table[op] = (p: unknown, ...rest: unknown[]) => {
        if (!hit(p)) return (fn as (...a: unknown[]) => unknown)(p, ...rest);
        if (op === "existsSync") return false;
        throw Object.assign(new Error(`EACCES: refused, ${String(p)}`), { code: "EACCES" });
      };
    }
    syncBuiltinESMExports();
    try {
      return run();
    } finally {
      for (const [op, fn] of real) table[op] = fn;
      syncBuiltinESMExports();
    }
  };
  const folderOps: (keyof typeof fs)[] = ["statSync", "lstatSync", "readdirSync", "readFileSync", "openSync", "existsSync"];
  /** Runs while something else stands at `target`; what was there is put back. */
  const instead = <T>(target: string, make: "nothing" | "file" | "folder", run: () => T): T => {
    const aside = `${target}.aside`;
    fs.renameSync(target, aside);
    try {
      if (make === "file") fs.writeFileSync(target, "x");
      if (make === "folder") fs.mkdirSync(target);
      return run();
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(aside, target);
    }
  };
  const source = () => createDashboardProvider({ workspace: home, cacheDir: path.join(home, ".dodd", "cache") }).cachedSource("worktrees");
  const said = (result = source()) => {
    const unread = result.worktreeFacts!.unread;
    const text = JSON.stringify(unread);
    assert(!text.includes(tmp) && !/[\\/]/.test(text), `no path: ${text}`);
    return unread;
  };
  const scanned = () => {
    const { scan } = runScan(opts);
    return { scan, unread: said() };
  };
  const OLD_ROWS = ["The last scan failed; these rows are from an earlier one."];

  test("the scan file and its folder", () => {
    assert.deepEqual(scanned().unread, []);
    const file = scanFile(home);
    const rows = source().rows.length;
    assert(rows > 0);
    // Without a scan the page has what `dodd wt` recorded, and says that more may be missing.
    const recorded = ["There is no finished scan to show, so worktrees may be missing."];
    assert.deepEqual(instead(file, "nothing", () => [source().rows.length > 0, said()]), [true, recorded], "missing");
    assert.deepEqual(instead(path.dirname(file), "nothing", () => said()), recorded, "no folder yet");
    const damaged = () => {
      fs.writeFileSync(file, "{ half");
      return said();
    };
    assert.deepEqual(instead(file, "nothing", damaged), ["The scan file is damaged.", ...recorded]);
    const denied = ["Not allowed to read the scan file.", ...recorded];
    assert.deepEqual(refused(file, ["readFileSync"], () => said()), denied);
    assert.deepEqual(refused(path.dirname(file), folderOps, () => said()), denied);
    assert.deepEqual(instead(file, "folder", () => said()), ["The scan file could not be opened.", ...recorded]);
    assert.deepEqual(instead(path.dirname(file), "file", () => said()), ["A file stands where the scan's folder should be.", ...recorded]);
    const good = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(good), at: "yesterday" }));
    const odd = source();
    assert.deepEqual([said(odd), odd.stale, odd.fetchedAt], [["The time of the scan can't be read."], true, undefined]);
    fs.writeFileSync(file, good);
    assert.deepEqual([source().rows.length, said()], [rows, []], "fine again");
  });

  test("the profiles: a file or the folder that can't be read stops the scan and is said", () => {
    const rows = scanned().scan.rows.length;
    const failed = (run: () => ReturnType<typeof scanned>, label: string) => {
      const { scan, unread } = run();
      assert.deepEqual([scan.rows.length, unread], [rows, OLD_ROWS], label);
    };
    const defaults = path.join(profiles, "_defaults.yaml");
    const project = path.join(profiles, "AA.yaml");
    failed(() => instead(defaults, "nothing", scanned), "no defaults");
    failed(() => instead(project, "folder", scanned), "a folder in a file's place");
    failed(() => {
      const good = fs.readFileSync(project, "utf8");
      fs.writeFileSync(project, "repos: [");
      try { return scanned(); } finally { fs.writeFileSync(project, good); }
    }, "damaged");
    failed(() => refused(project, ["readFileSync"], scanned), "file not allowed");
    failed(() => refused(profiles, folderOps, scanned), "folder not allowed");
    failed(() => refused(profiles, ["readdirSync"], scanned), "folder not listable");
    failed(() => instead(profiles, "file", scanned), "a file in the folder's place");
    assert.deepEqual(scanned().unread, [], "fine again");
  });

  test("the worktree records", () => {
    const file = recordsFile(home);
    const full = "The worktree records can't be read in full, so sessions and tasks may be missing.";
    assert.deepEqual(instead(file, "nothing", scanned).unread, [], "missing");
    const good = fs.readFileSync(file, "utf8");
    fs.appendFileSync(file, "{ half\n");
    assert.deepEqual(scanned().unread, [full], "damaged");
    fs.writeFileSync(file, good);
    assert.deepEqual(refused(file, ["readFileSync"], scanned).unread, ["Not allowed to read the worktree records, so sessions and tasks may be missing."]);
    assert.deepEqual(instead(file, "folder", scanned).unread, [full], "a folder in its place");
    const gaps = (where: string) => {
      const out: string[] = [];
      readRecords(where, (g) => out.push(g));
      return out;
    };
    assert.deepEqual(refused(path.dirname(file), folderOps, () => gaps(home)), ["denied"]);
    const other = path.join(tmp, "other-ws");
    put(path.join(other, ".dodd"), "x");
    assert.deepEqual(gaps(other), ["unreadable"], "a file in the folder's place");
    assert.deepEqual(scanned().unread, [], "fine again");
  });

  test("the base clone: not found, damaged, not allowed and a file in its place are each said, and the repository is named in the scan", () => {
    const gone = instead(base, "nothing", scanned);
    assert.deepEqual(gone.unread, ["1 repository wasn't found, so its worktrees may be missing."]);
    assert.deepEqual(gone.scan.skipped, [{ name: "app", reason: "base clone not found" }]);
    const unread = ["1 repository couldn't be read, so its worktrees may be missing."];
    assert.deepEqual(instead(path.join(base, ".git"), "nothing", scanned).unread, unread, "damaged");
    assert.deepEqual(refused(base, folderOps, scanned).unread, ["Not allowed to read 1 repository, so its worktrees may be missing."]);
    assert.deepEqual(instead(base, "file", scanned).unread, unread, "a file in its place");
    assert.deepEqual(scanned().unread, [], "fine again");
  });

  test("a worktree's folder: only one that is not there is missing", () => {
    const dir = dirs.pushed!;
    const state = (run: () => ReturnType<typeof scanned>) => {
      const { scan, unread } = run();
      const r = row(scan.rows, "pushed") as WtRow | undefined;
      return [r ? r.missing : "left out", r ? factOf(r).removable : false, unread];
    };
    assert.deepEqual(state(() => instead(dir, "nothing", scanned)), [true, false, []]);
    assert.deepEqual(state(() => refused(dir, folderOps, scanned)), ["left out", false, ["Not allowed to read worktree folders: 1."]]);
    const unread = [false, false, ["1 worktree folder couldn't be read."]];
    assert.deepEqual(state(() => instead(dir, "file", scanned)), unread, "a file in its place");
    // Its .git file is damaged (Windows keeps it hidden, so it is moved aside and written anew).
    assert.deepEqual(state(() => instead(path.join(dir, ".git"), "file", scanned)), unread, "damaged");
    assert.deepEqual(refused(wtRoot, ["readdirSync"], scanned).unread, OLD_ROWS, "the root may not be listed: the scan stops");
    assert.deepEqual(state(scanned), [false, false, []], "fine again");
  });

  test("gh: not installed, not runnable, failing and damaged answers are counted, then fine again", () => {
    const unknown = [`The pull request of ${source().rows.length} worktrees isn't known.`];
    const withGh = (patch: Record<string, string>) => {
      Object.assign(env, patch);
      try {
        return scanned().unread;
      } finally {
        Object.assign(env, { DODD_WT_GH: fakeGh });
        delete env.FAKE_GH_MODE;
      }
    };
    assert.deepEqual(withGh({ DODD_WT_GH: path.join(tmp, "no-such-gh") }), unknown, "not installed");
    assert.deepEqual(withGh({ DODD_WT_GH: seed }), unknown, "not runnable");
    assert.deepEqual(withGh({ FAKE_GH_MODE: "fail" }), unknown);
    assert.deepEqual(withGh({ FAKE_GH_MODE: "damaged" }), unknown);
    assert.deepEqual(scanned().unread, [], "fine again");
  });
  console.log(`worktree gaps: ${passed} checks passed`);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${(e as Error).message})`); // never in place of what failed above
  }
}
