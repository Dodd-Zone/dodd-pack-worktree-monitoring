// The Worktrees page until the first scan has ended, and while a later one runs. The fake gh asks the provider for
// the page in the middle of a scan, so nothing here waits for a time. Hermetic: a throwaway workspace and repository.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stringify } from "yaml";
import { coreRoot } from "./core.ts";
import { createDashboardProvider } from "./provider.ts";
import { lookingFile, runScan, scanFile } from "./scan.ts";
import { create } from "./wt.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-first-")));
let count = 0;
const test = (name: string, run: () => void) => {
  run();
  process.stdout.write(`ok ${++count}: ${name}\n`);
};
const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const { dashboardTableSchema } = await import(pathToFileURL(path.join(coreRoot, "apps", "control-plane", "lib", "dashboard-table.ts")).href);

try {
  const home = path.join(tmp, "ws"), base = path.join(tmp, "app"), wtRoot = path.join(tmp, "wt"), during = path.join(tmp, "during.json"), fakeGh = path.join(tmp, "fake-gh.mjs");
  const cacheDir = path.join(home, ".dodd", "cache"), records = path.join(home, ".dodd", "worktrees.jsonl");
  const env: NodeJS.ProcessEnv = { ...process.env, DODD_HOME: home, DODD_WT_GH: fakeGh, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const sh = (...args: string[]) => {
    const r = spawnSync("git", args, { env, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
  };
  sh("init", "-q", "-b", "main", base);
  put(path.join(base, "README.md"), "one\n");
  sh("-C", base, "add", "-A");
  sh("-C", base, "commit", "-qm", "init");
  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "ATLAS", name: "Atlas" }] }));
  put(path.join(home, "content", "tasks", "T-0001-sample.md"), "---\nid: T-0001\nkey: ATLAS-12\ntitle: Sample\nstatus: todo\nowner: me\n---\n");
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot, baseRef: "main" }));
  put(path.join(home, "profiles", "ATLAS.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app" }] }));
  put(fakeGh, [
    'import fs from "node:fs";',
    'import { createRequire } from "node:module";',
    `const { createDashboardProvider } = createRequire(import.meta.url)(${JSON.stringify(path.join(import.meta.dirname, "..", "dist", "provider.cjs"))});`,
    `const page = createDashboardProvider({ workspace: ${JSON.stringify(home)}, cacheDir: ${JSON.stringify(cacheDir)} }).cachedSource("worktrees");`,
    `if (!fs.existsSync(${JSON.stringify(during)})) fs.writeFileSync(${JSON.stringify(during)}, JSON.stringify(page));`,
    'console.log("[]");',
  ].join("\n"));

  type Page = ReturnType<ReturnType<typeof createDashboardProvider>["cachedSource"]>;
  const page = (): Page => {
    const p = createDashboardProvider({ workspace: home, cacheDir }).cachedSource("worktrees");
    if (p.table) assert(dashboardTableSchema.safeParse(p.table).success, "the host takes the table");
    return p;
  };
  /** The page as it was at the first gh call of the scan that `run` makes. */
  const inTheMiddleOf = (run: () => unknown): Page => {
    fs.rmSync(during, { force: true });
    run();
    return JSON.parse(fs.readFileSync(during, "utf8")) as Page;
  };
  const names = (p: Page) => p.rows.map((r) => r.title);
  const texts = (p: Page, slug: string) => p.table!.items[path.join(wtRoot, "app", slug)].cells.flat().map((c) => c.text);
  /** The order of the core's list: the newest first within a group (apps/control-plane/lib/pages/source-rows.ts). */
  const drawn = (p: Page) => p.rows.map((r) => [r.key, p.table!.items[r.key].group, p.table!.items[r.key].sort]).sort((a, b) => b[2].localeCompare(a[2]));
  const opts = { home, env };
  let clock = Date.now() - 3 * 86_400_000;
  const make = (slug: string, task?: string) => create({ repo: "app", slug, task, noFetch: true }, { ...opts, now: () => new Date(clock += 60_000) });

  test("nothing scanned and nothing recorded: not read yet, never an empty list", () => {
    const p = page();
    assert.equal(p.unfetched, true);
    assert.equal(p.table, undefined);
    assert.match(p.error ?? "", /^No worktree scan yet\. /);
    assert.deepEqual(p.worktreeFacts, { unread: [] });
  });

  make("one", "T-0001");
  make("two");
  fs.rmSync(make("deleted").path, { recursive: true });
  sh("-C", base, "worktree", "prune");
  test("before the first scan: what dodd wt recorded and is still there, with its age, and that more may be missing", () => {
    const p = page();
    assert.deepEqual(names(p), ["feat/one", "feat/two"]);
    assert.match(p.error ?? "", /^No worktree scan yet, only what dodd wt recorded .* press Run now/);
    assert.equal(p.fetchedAt, undefined);
    assert.match(p.table!.note ?? "", /^There is no finished scan to show: /);
    assert(texts(p, "one").includes("ATLAS-12"), "the task by the key that it had");
    assert(texts(p, "one").includes("Recorded 3 d ago") && texts(p, "one").includes("PR not read yet"), texts(p, "one").join(" | "));
    assert.doesNotMatch(JSON.stringify(p.table!.items), /none|no evidence|Uncommitted|Managed|Land it/, "nothing is said of what nobody has looked at");
    assert.deepEqual(p.worktreeFacts?.unread, ["There is no finished scan to show, so worktrees may be missing."]);
    fs.appendFileSync(records, `${JSON.stringify({ event: "remove", at: new Date().toISOString(), repo: "app", path: path.join(wtRoot, "app", "two") })}\n{ torn`);
    assert.deepEqual(names(page()), ["feat/one"], "a removed one is gone");
  });

  // Not made by dodd wt, so in no record: only a look at the repository finds it.
  const outside = path.join(tmp, "outside");
  sh("-C", base, "worktree", "add", "-q", "-b", "by-hand", outside);
  const first = inTheMiddleOf(() => runScan(opts));
  const after = page();
  test("while the first scan runs: every worktree is there, and the page says that it still looks and what is missing", () => {
    assert.deepEqual(names(first).sort(), ["by-hand", "feat/one", "feat/two"]);
    assert.equal(first.error, undefined);
    assert.equal(first.fetchedAt, undefined);
    assert.match(first.table!.note ?? "", /^Still looking: the scan began (?:just now|\d+ min ago) \(.+\)\. Pull requests and proof are not read yet\. Reload the page/);
    assert(texts(first, "one").includes("PR not read yet") && texts(first, "one").includes("ATLAS-12"), texts(first, "one").join(" | "));
    const open = first.table!.items[path.join(wtRoot, "app", "one")].detail!;
    assert.match(open.note ?? "", /^From the scan that began .+ and still runs\. /);
    assert.equal(open.blocks?.[0].text, "Not known until its pull request is read.");
    assert.deepEqual(first.worktreeFacts?.unread, ["There is no finished scan to show, so worktrees may be missing."]);
  });
  test("when it ends, the same rows stand in the same places, and nothing says any more that it looks", () => {
    assert.deepEqual(drawn(after), drawn(first));
    assert.match(after.table!.note ?? "", /^Scanned (?:just now|\d+ min ago) \([^)]+\)\. Read-only/);
    assert(texts(after, "one").includes("none"), "now it is known that there is no pull request");
    assert(!fs.existsSync(lookingFile(home)));
  });
  test("while a later scan runs: the rows of the last one with its age, and that a new one runs", () => {
    const old = JSON.parse(fs.readFileSync(scanFile(home), "utf8"));
    fs.writeFileSync(scanFile(home), JSON.stringify({ ...old, at: new Date(Date.now() - 3 * 3_600_000).toISOString() }));
    const p = inTheMiddleOf(() => runScan(opts));
    assert.deepEqual(drawn(p), drawn(after));
    assert.equal(p.stale, true);
    assert.match(p.table!.note ?? "", /^Scanned 3 h ago \(.+\)\. A new scan began (?:just now|\d+ min ago) and still runs: /);
    assert.doesNotMatch(page().table!.note ?? "", /new scan/);
  });

  const said = (over: object) => put(lookingFile(home), JSON.stringify({ version: 1, at: new Date(Date.now() - 2 * 60_000).toISOString(), pid: process.pid, ...over }));
  /** The number of a program that has ended. */
  const ended = spawnSync(process.execPath, ["-e", ""]).pid;
  const rows = JSON.parse(fs.readFileSync(scanFile(home), "utf8")).rows;
  test("a scan that was cut off is not said to run: the page says so, with the age of what it found", () => {
    said({ pid: ended });
    assert.doesNotMatch(page().table!.note ?? "", /new scan/);
    fs.rmSync(scanFile(home));
    said({ pid: ended, rows });
    const p = page();
    assert.equal(p.rows.length, 3);
    assert.match(p.error ?? "", /^The scan began \d+ min ago \(.+\) and did not finish\. .*Run now/);
    assert.match(p.table!.note ?? "", /^Listed \d+ min ago \(.+\), by a scan that did not finish\. /);
    said({ at: new Date(Date.now() - 2 * 3_600_000).toISOString(), rows });
    assert.match(page().error ?? "", /did not finish/, "a process number may be another program's after so long");
  });
  test("a scan that has not listed anything yet: what is recorded, else that it looks, never an empty list", () => {
    said({});
    assert.match(page().table!.note ?? "", /^Still looking: .* these are the ones that dodd wt recorded\. /);
    said({ pid: ended });
    const cut = page();
    assert.match(cut.error ?? "", /did not finish/);
    assert.match(cut.table!.note ?? "", /^The scan that began .+ was cut off before it listed the worktrees: these are the ones that dodd wt recorded\. /, "no scan has listed these");
    said({});
    fs.renameSync(records, `${records}.aside`);
    const p = page();
    assert.equal(p.table, undefined);
    assert.equal(p.unfetched, true);
    assert.match(p.error ?? "", /^Still looking\. The scan began \d+ min ago /);
    fs.renameSync(`${records}.aside`, records);
    fs.rmSync(lookingFile(home));
  });
  test("a first scan that failed, and a scan file that can't be read, are said beside what is recorded", () => {
    const defaults = path.join(home, "profiles", "_defaults.yaml");
    fs.renameSync(defaults, `${defaults}.aside`);
    runScan(opts);
    assert(!fs.existsSync(lookingFile(home)));
    assert.deepEqual([names(page()), /_defaults\.yaml/.test(page().error ?? "")], [["feat/one"], true]);
    fs.renameSync(`${defaults}.aside`, defaults);
    fs.writeFileSync(scanFile(home), "{ half");
    assert.match(page().error ?? "", /^The scan file is damaged\. The worktree-scan job writes it/);
    assert.equal(inTheMiddleOf(() => runScan(opts)).rows.length, 3, "the next scan is a first one again");
  });
  console.log(`${count} first scan tests passed`);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${(e as Error).message})`); // never in place of what failed above
  }
}
