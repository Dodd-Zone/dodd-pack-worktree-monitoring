// Self-test for the pack's read MCP tools (wt_list, wt_status, wt_attention): project scope and
// the real core round trip. Run with tsx (it imports core TypeScript): node scripts/build.mjs selftest.
//
// Part one drives dist/mcp.mjs directly, as the core dispatcher does, on a git fixture with two
// projects: AA (granted) and BB (not). GIT_TRACE_SETUP records every git call, so the test proves
// no git command ran in BB's repo. Part two installs this pack in a disposable workspace and calls
// the tools through the core's stdio MCP server with real grants; it runs only on a core that serves
// pack tools (0.51) and is skipped, with a notice, on an older core.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const core = process.env.DODD_CORE_ROOT;
assert.ok(core, "DODD_CORE_ROOT is required");
const handler = path.join(root, "dist", "mcp.mjs");
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-mcp-")));
const home = path.join(tmp, "ws");
const wtRoot = path.join(tmp, "wt");
const trace = path.join(tmp, "git-trace.log");
const env = {
  ...process.env, DODD_HOME: home, DODD_CORE_ROOT: core, DODD_WT_GH: "off", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
delete env.JARVIS_HOME;
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const git = (cwd, args) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
let passed = 0;
const ok = (name, cond, detail = "") => { assert.ok(cond, `${name}${detail ? `: ${String(detail).slice(0, 500)}` : ""}`); passed++; console.log(`ok: ${name}`); };

/** One profiled repo with a pushed main and one worktree under the wt root. */
function repo(name) {
  const remote = path.join(tmp, `${name}.git`);
  const base = path.join(tmp, name);
  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env, windowsHide: true });
  spawnSync("git", ["clone", remote, base], { env, windowsHide: true });
  git(base, ["checkout", "-b", "main"]);
  put(path.join(base, "README.md"), "one\n");
  git(base, ["add", "-A"]);
  git(base, ["commit", "-m", "init"]);
  git(base, ["push", "-u", "origin", "main"]);
  const wt = path.join(wtRoot, name, "work");
  git(base, ["worktree", "add", "-b", "feat/work", wt]);
  return { base, wt };
}

/** Run the handler as the dispatcher does; returns { code, value, stdout }. */
function call(tool, args = {}, projects = ["AA"], extra = {}) {
  const request = JSON.stringify({ protocol: "dodd.tool-call/1", tool, arguments: args, grant: { actions: ["task.get"], projects }, ...extra });
  const r = spawnSync(process.execPath, [handler], { input: request, env: { ...env, GIT_TRACE_SETUP: trace }, encoding: "utf8", windowsHide: true, cwd: root });
  let value = null;
  try { value = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { code: r.status, value, stdout: r.stdout };
}

try {
  put(path.join(home, "content", "tasks", "settings.yaml"), "projects:\n  - { key: AA, name: Alpha }\n  - { key: BB, name: Beta }\ndefaultProject: AA\n");
  put(path.join(home, "profiles", "_defaults.yaml"), `wtRoot: ${JSON.stringify(wtRoot)}\ncleanupMinAgeDays: 0\n`);
  const alpha = repo("alpha-app");
  const beta = repo("beta-app");
  put(path.join(home, "profiles", "AA.yaml"), `repos:\n  - { name: alpha-app, base: ${JSON.stringify(alpha.base)}, remote: owner/alpha-app }\n`);
  put(path.join(home, "profiles", "BB.yaml"), `repos:\n  - { name: beta-app, base: ${JSON.stringify(beta.base)}, remote: owner/beta-app }\n`);
  const { openTaskStore } = await import(pathToFileURL(path.join(core, "packages", "tasks", "src", "index.ts")).href);
  const tasks = openTaskStore({ contentDir: path.join(home, "content"), stateDir: path.join(home, ".dodd") });
  // Created first, so it would win a lookup that ignored the scope: a BB task naming the AA worktree.
  const foreign = tasks.create({ title: "Beta task naming the alpha worktree", project: "BB", worktree: alpha.wt, branch: "feat/work" });
  const own = tasks.create({ title: "Alpha task", project: "AA", worktree: alpha.wt });
  put(path.join(alpha.wt, "draft.txt"), "uncommitted\n");

  // ---- part one: the handler, scoped
  fs.rmSync(trace, { force: true });
  const list = call("wt_list");
  const touched = fs.existsSync(trace) ? fs.readFileSync(trace, "utf8") : "";
  ok("wt_list lists the granted project's worktree only", list.code === 0 && list.value.total === 1 && list.value.worktrees[0].repo === "alpha-app", list.stdout);
  ok("no git command ran in the ungranted project's repo", touched.includes("alpha-app") && !touched.includes("beta-app"));
  ok("nothing about the ungranted project is returned", !list.stdout.includes("beta-app") && !list.stdout.includes(foreign.id));
  ok("the linked task is the granted project's", list.value.worktrees[0].task === own.id, list.value.worktrees[0].task);
  ok("wt_list reports the uncommitted file", list.value.worktrees[0].dirty === 1);
  ok("wt_list filters by repo", call("wt_list", { repo: "beta-app" }).value.total === 0);

  const st = call("wt_status", { path: alpha.wt });
  ok("wt_status describes a granted worktree", st.code === 0 && st.value.repo === "alpha-app" && st.value.baseRef && st.value.aheadOfBase === 0, st.stdout);
  fs.rmSync(trace, { force: true });
  const refused = call("wt_status", { path: beta.wt });
  ok("wt_status refuses an ungranted worktree as a tool error", refused.code === 0 && refused.value.isError === true && refused.stdout.includes("out-of-scope") && !refused.stdout.includes("beta-app"), refused.stdout);
  ok("the refusal runs no git", !fs.existsSync(trace) || !fs.readFileSync(trace, "utf8").includes("beta-app"));
  ok("wt_status refuses a path outside every worktree folder", call("wt_status", { path: tmp }).value?.isError === true);

  const att = call("wt_attention", { only_needing: true });
  ok("wt_attention lists the granted worktree with its reasons", att.code === 0 && att.value.needing_attention === 1 && att.value.worktrees[0].reasons.includes("uncommitted 1"), att.stdout);
  ok("wt_attention keeps the ungranted project out", !att.stdout.includes("beta-app"));
  ok("with both projects granted, both repos are listed", call("wt_list", {}, ["AA", "BB"]).value.total === 2);
  ok("no granted project means nothing is in scope", call("wt_list", {}, []).value.total === 0);
  ok("wt_land is not a tool", call("wt_land", { path: alpha.wt }).code === 1);
  ok("another protocol is refused", call("wt_list", {}, ["AA"], { protocol: "dodd.tool-call/9" }).code === 1);

  // ---- scope guards (one assertion each; each survived a mutation run in council round 1)
  // listWith skips a folder under the wt root that no granted repo owns: beta's own worktree folder
  // would otherwise come back as an "unknown" row, with its path.
  const everything = call("wt_list", { all: true });
  ok("listWith: all:true never shows a folder of an ungranted repo", everything.code === 0 && everything.value.worktrees.length > 0 && everything.value.worktrees.every((w) => w.repo === "alpha-app") && !everything.stdout.includes("beta-app"), everything.stdout);
  const everyone = call("wt_attention");
  ok("listWith: wt_attention without a filter never shows a folder of an ungranted repo", everyone.code === 0 && everyone.value.total > 0 && !everyone.stdout.includes("beta-app"), everyone.stdout);
  // A create record that names another project's task: the recorded task filter and the wt_status filter.
  put(path.join(home, ".dodd", "worktrees.jsonl"), JSON.stringify({ event: "create", at: "2026-12-01T00:00:00.000Z", repo: "alpha-app", path: alpha.wt, branch: "feat/work", task: foreign.id, created: "2026-12-01T00:00:00.000Z" }) + "\n");
  const recorded = call("wt_list");
  ok("recorded task filter: a create record naming another project's task is not shown, the granted task is", recorded.code === 0 && recorded.value.worktrees[0].task === own.id && !recorded.stdout.includes(foreign.id), recorded.stdout);
  const recordedStatus = call("wt_status", { path: alpha.wt });
  ok("wt_status task filter: another project's task id is not shown", recordedStatus.code === 0 && recordedStatus.value.task === null && !recordedStatus.stdout.includes(foreign.id), recordedStatus.stdout);
  // A worktree of the ungranted repo that sits under the granted repo's folder: the path check passes,
  // so the refusal must come from the repo lookup, and must not name the other repo's base path.
  const sneaky = path.join(wtRoot, "alpha-app", "sneaky");
  git(beta.base, ["worktree", "add", "-b", "feat/sneaky", sneaky]);
  const sneak = call("wt_status", { path: sneaky });
  ok("wt_status: another project's worktree under a granted folder is out-of-scope, with no base path", sneak.code === 0 && sneak.value.isError === true && sneak.stdout.includes("out-of-scope") && !sneak.stdout.includes("beta-app") && !sneak.stdout.includes("no profile lists"), sneak.stdout);
  git(beta.base, ["worktree", "remove", "--force", sneaky]);
  fs.rmSync(path.join(home, ".dodd", "worktrees.jsonl"), { force: true });

  // ---- part two: through the core's MCP server, with real grants
  const servesTools = fs.existsSync(path.join(core, "services", "mcp", "src", "pack-tools.ts")) &&
    fs.existsSync(path.join(core, "packages", "tasks", "src", "installed-tool-grants.selftest.ts"));
  if (!servesTools) {
    console.log("SKIP: this core does not serve pack MCP tools (needs core 0.51 or later).");
  } else {
    put(path.join(home, "dodd.config.yaml"), `moduleRoots:\n  - ${JSON.stringify(path.join(root, "modules"))}\n`);
    const { moduleCandidates, moduleRootsOf } = await import(pathToFileURL(path.join(core, "packages", "core-lib", "src", "pack-commands.mjs")).href);
    const { installedTaskSubject } = await import(pathToFileURL(path.join(core, "packages", "tasks", "src", "installed-actions.ts")).href);
    const { openInstalledTaskGrantStore } = await import(pathToFileURL(path.join(core, "packages", "tasks", "src", "installed-grants.ts")).href);
    const host = { workspaceRoot: home, coreRoot: core, coreVersion: JSON.parse(fs.readFileSync(path.join(core, "package.json"), "utf8")).version, readCandidates: (ws) => moduleCandidates(moduleRootsOf(ws, core)) };
    const subject = installedTaskSubject(host, "worktree-monitoring");
    ok("the pack is installed and active in the disposable workspace", !!subject);
    const store = openInstalledTaskGrantStore(home);
    const sdk = (p) => pathToFileURL(path.join(core, "services", "mcp", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", ...p.split("/"))).href;
    const { Client } = await import(sdk("client/index.js"));
    const { StdioClientTransport } = await import(sdk("client/stdio.js"));
    const client = new Client({ name: "wt-pack-tools", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(core, "services", "mcp", "bin", "dodd-mcp.mjs")], env: { ...env, DODD_NO_BROWSER: "1" }, cwd: tmp, stderr: "pipe" }));
    try {
      const names = async () => (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith("wt_"));
      ok("no wt_ tool is listed before the owner grants it", (await names()).length === 0);
      store.write({ packId: "worktree-monitoring", grant: { ...subject, action: "task.get", projects: ["AA"] }, ifRevision: store.snapshot().revision });
      ok("the task.get grant alone exposes no tool", (await names()).length === 0);
      for (const tool of ["wt_list", "wt_status", "wt_attention"]) store.writeToolGrant({ packId: "worktree-monitoring", tool, grant: { ...subject, tool }, ifRevision: store.snapshot().revision });
      ok("each granted read tool is listed, and no create, cleanup or land", JSON.stringify((await names()).sort()) === JSON.stringify(["wt_attention", "wt_list", "wt_status"]));
      const text = (r) => r.content.map((c) => c.text ?? "").join("");
      const listed = await client.callTool({ name: "wt_list", arguments: {} });
      ok("wt_list over MCP lists only the granted project", !listed.isError && JSON.parse(text(listed)).total === 1 && !text(listed).includes("beta-app"), text(listed));
      const outside = await client.callTool({ name: "wt_status", arguments: { path: beta.wt } });
      ok("wt_status over MCP refuses the ungranted project", outside.isError === true && text(outside).includes("out-of-scope"));
      store.writeToolGrant({ packId: "worktree-monitoring", tool: "wt_list", grant: null, ifRevision: store.snapshot().revision });
      const after = await client.callTool({ name: "wt_list", arguments: {} });
      ok("a cached wt_list call after its grant is revoked is refused", after.isError === true && text(after).includes("not found"));
    } finally {
      await client.close();
    }
  }
  console.log(`\nwt MCP tools selftest: ${passed} checks passed`);
} finally {
  // Worktree folders hold no links; remove them through git first so nothing is followed.
  for (const name of ["alpha-app", "beta-app"]) spawnSync("git", ["-C", path.join(tmp, name), "worktree", "remove", "--force", path.join(wtRoot, name, "work")], { env, windowsHide: true });
  fs.rmSync(tmp, { recursive: true, force: true });
}
