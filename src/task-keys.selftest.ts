// A task by its project's key (ATLAS-12) as well as by its id (T-0001): in `wt create --task`, in what `wt list` and
// `wt status` print, in the scan and on the Worktrees page. Hermetic: a throwaway workspace and repository.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { main } from "./cli.ts";
import { chipsOf, detailOf, factOf, tableOf } from "./provider.ts";
import { readRecords } from "./records.ts";
import { runScan } from "./scan.ts";
import { create, WtError } from "./wt.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-keys-")));
let count = 0;
const test = async (name: string, run: () => void | Promise<void>) => {
  await run();
  process.stdout.write(`ok ${++count}: ${name}\n`);
};
const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

try {
  const home = path.join(tmp, "ws"), base = path.join(tmp, "app");
  // The command reads the process's own environment.
  for (const name of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "AGY_SESSION_ID", "ANTIGRAVITY_SESSION_ID", "JARVIS_HOME"]) delete process.env[name];
  Object.assign(process.env, { DODD_HOME: home, DODD_WT_GH: "off", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" });
  const sh = (...args: string[]) => {
    const r = spawnSync("git", args, { encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
  };
  sh("init", "-q", "-b", "main", base);
  put(path.join(base, "README.md"), "one\n");
  sh("-C", base, "add", "-A");
  sh("-C", base, "commit", "-qm", "init");
  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "ATLAS", name: "Atlas" }, { key: "BETA", name: "Beta" }] }));
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot: path.join(tmp, "wt"), baseRef: "main" }));
  put(path.join(home, "profiles", "ATLAS.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app" }] }));
  const task = (id: string, key: string | null, more = "") => put(path.join(home, "content", "tasks", `${id}-sample.md`),
    `---\nid: ${id}\n${key ? `key: ${key}\n` : ""}title: Sample ${id}\nstatus: todo\nowner: me\ncreated: 2026-12-01T10:00:00.000Z\nupdated: 2026-12-01T10:00:00.000Z\n${more}---\n`);
  task("T-0001", "ATLAS-12", "project: ATLAS\n");
  task("T-0002", null);

  const opts = { home };
  const make = (slug: string, named?: string) => create({ repo: "app", slug, task: named, noFetch: true }, opts);
  const run = async (...argv: string[]) => {
    const lines: string[] = [];
    const code = await main(argv, (s) => lines.push(s), (s) => lines.push(s));
    return { code, text: lines.join("\n") };
  };

  await test("create --task takes a key, in small letters too, records the id and names the key", async () => {
    const made = await run("create", "app", "by-key", "--task", "atlas-12", "--no-fetch");
    assert.equal(made.code, 0, made.text);
    assert.match(made.text, /^task: +ATLAS-12$/m);
    assert.equal([...readRecords(home).values()][0].task, "T-0001");
    const json = JSON.parse((await run("create", "app", "by-key-json", "--task", "ATLAS-12", "--no-fetch", "--json")).text);
    assert.deepEqual([json.record.task, json.taskKey], ["T-0001", "ATLAS-12"]);
  });
  await test("an id is taken as before, whether its task is there or not", () => {
    assert.equal(make("by-id", "T-0001").record.task, "T-0001");
    assert.equal(make("no-key", "T-0002").record.task, "T-0002");
    assert.equal(make("deleted", "T-0099").record.task, "T-0099");
    assert.equal(make("without").record.task, null);
  });
  await test("a key that no task has makes nothing", () => {
    for (const named of ["ATLAS-99", "GAMMA-1", "nonsense"]) assert.throws(() => make("nothing", named), (e: Error) => e instanceof WtError && e.message.includes(`No task "${named}" here`));
    assert(!fs.existsSync(path.join(tmp, "wt", "app", "nothing")));
  });
  await test("wt list and wt status show the key, else the id; --json has both", async () => {
    const line = (text: string, slug: string) => text.split("\n").find((l) => l.includes(` feat/${slug} |`)) ?? "";
    const list = (await run("list")).text;
    assert.match(line(list, "by-id"), / \| ATLAS-12 \| /);
    assert.match(line(list, "no-key"), / \| T-0002 \| /);
    assert.match(line(list, "deleted"), / \| T-0099 \| /);
    assert.doesNotMatch(list, /T-0001/);
    const rows = JSON.parse((await run("list", "--json")).text) as { branch: string; task: string | null; taskKey: string | null }[];
    assert.deepEqual(["by-id", "no-key", "without"].map((s) => rows.find((r) => r.branch === `feat/${s}`)).map((r) => [r!.task, r!.taskKey]), [["T-0001", "ATLAS-12"], ["T-0002", null], [null, null]]);
    assert.match((await run("status", path.join(tmp, "wt", "app", "by-id"))).text, / \| ATLAS-12 \| /);
  });
  await test("the page shows the key, has the id in the detail and gives the core the id", () => {
    const { scan } = runScan(opts);
    const row = (slug: string) => scan.rows.find((r) => r.branch === `feat/${slug}`)!;
    const cells = (slug: string, of = scan) => tableOf(of).items[row(slug).path].cells[0].filter((c) => c.icon === "task").map((c) => c.text);
    const fact = (slug: string) => detailOf(row(slug), scan.at).facts!.find((f) => f.label === "Task")!.cells.map((c) => c.text);
    assert.deepEqual(cells("by-id"), ["ATLAS-12"]);
    assert.deepEqual(fact("by-id"), ["ATLAS-12", "T-0001"]);
    assert.deepEqual([cells("no-key"), fact("no-key"), cells("without"), fact("without")], [["T-0002"], ["T-0002"], [], ["none"]]);
    assert.equal(factOf(row("by-id")).task, "T-0001");
    assert.equal(chipsOf(scan, ["T-0001"])["T-0001"].length > 0, true);
    // A scan from before the key was in it.
    const old = { ...scan, rows: scan.rows.map(({ linkedTaskKey: _, ...r }) => r) };
    assert.deepEqual(cells("by-id", old), ["T-0001"]);
  });
  await test("a task that moved to another project shows its new key, and its old one finds nothing", async () => {
    task("T-0001", "BETA-3", "project: BETA\n");
    assert.match((await run("status", path.join(tmp, "wt", "app", "by-id"))).text, / \| BETA-3 \| /);
    assert.throws(() => make("nothing", "ATLAS-12"), WtError);
  });
  console.log(`${count} task key tests passed`);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${(e as Error).message})`); // never in place of what failed above
  }
}
