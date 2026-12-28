// Self-test for the pack's mutating MCP tools (wt_create, wt_cleanup): project scope, the dry run,
// undo evidence before removal and link-safe removal. Run with tsx (it imports core TypeScript):
// node scripts/build.mjs selftest. Two projects: AA (granted) and BB (not). GIT_TRACE_SETUP records
// every git call. The last part runs through the core's MCP server on a core that serves pack tools.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const core = process.env.DODD_CORE_ROOT;
assert.ok(core, "DODD_CORE_ROOT is required");
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-mcp-mut-")));
const home = path.join(tmp, "ws");
const wtRoot = path.join(tmp, "wt");
const trace = path.join(tmp, "git-trace.log");
const env = {
  ...process.env, DODD_HOME: home, DODD_CORE_ROOT: core, DODD_WT_GH: "off", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
for (const k of ["JARVIS_HOME", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGY_SESSION_ID"]) delete env[k];
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const git = (cwd, args) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
let passed = 0;
const ok = (name, cond, detail = "") => { assert.ok(cond, `${name}${detail ? `: ${String(detail).slice(0, 500)}` : ""}`); passed++; console.log(`ok: ${name}`); };
const traced = () => (fs.existsSync(trace) ? fs.readFileSync(trace, "utf8") : "");

function repo(name) {
  const remote = path.join(tmp, `${name}.git`);
  const base = path.join(tmp, name);
  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env, windowsHide: true });
  spawnSync("git", ["clone", remote, base], { env, windowsHide: true });
  git(base, ["checkout", "-b", "main"]);
  put(path.join(base, "README.md"), "one\n");
  put(path.join(base, ".gitignore"), "node_modules\ncache\n");
  git(base, ["add", "-A"]);
  git(base, ["commit", "-m", "init"]);
  git(base, ["push", "-u", "origin", "main"]);
  return base;
}
/** A clean worktree at main's head, with the record `wt create` writes: merged, so cleanup may remove it. */
const merged = (base, name, slug) => {
  const p = path.join(wtRoot, name, slug);
  git(base, ["worktree", "add", "-b", `feat/${slug}`, p, "main"]);
  const at = new Date().toISOString();
  fs.appendFileSync(path.join(home, ".dodd", "worktrees.jsonl"), `${JSON.stringify({ event: "create", at, repo: name, path: p, created: at })}\n`);
  return p;
};

function call(tool, args = {}, projects = ["AA"]) {
  const request = JSON.stringify({ protocol: "dodd.tool-call/1", tool, arguments: args, grant: { actions: ["task.get"], projects } });
  const r = spawnSync(process.execPath, [path.join(root, "dist", "mcp.mjs")], { input: request, env: { ...env, GIT_TRACE_SETUP: trace }, encoding: "utf8", windowsHide: true, cwd: root });
  let value = null;
  try { value = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { code: r.status, value, stdout: r.stdout };
}

try {
  put(path.join(home, "content", "tasks", "settings.yaml"), "projects:\n  - { key: AA, name: Alpha }\n  - { key: BB, name: Beta }\ndefaultProject: AA\n");
  put(path.join(home, "profiles", "_defaults.yaml"), `wtRoot: ${JSON.stringify(wtRoot)}\ncleanupMinAgeDays: 0\n`);
  const alpha = repo("alpha-app");
  const beta = repo("beta-app");
  put(path.join(home, "profiles", "AA.yaml"), `repos:\n  - { name: alpha-app, base: ${JSON.stringify(alpha)}, remote: owner/alpha-app }\n`);
  put(path.join(home, "profiles", "BB.yaml"), `repos:\n  - { name: beta-app, base: ${JSON.stringify(beta)}, remote: owner/beta-app }\n`);
  const { openTaskStore } = await import(pathToFileURL(path.join(core, "packages", "tasks", "src", "index.ts")).href);
  const tasks = openTaskStore({ contentDir: path.join(home, "content"), stateDir: path.join(home, ".dodd") });
  const own = tasks.create({ title: "Alpha task", project: "AA" });
  const foreign = tasks.create({ title: "Beta task", project: "BB" });

  // ---- wt_create
  const made = call("wt_create", { repo: "alpha-app", slug: "new-thing", task: own.id, session_id: "sess-mcp" });
  const newPath = path.join(wtRoot, "alpha-app", "new-thing");
  ok("wt_create makes the worktree in a granted project", made.code === 0 && !made.value.isError && fs.existsSync(newPath) && made.value.branch === "feat/new-thing", made.stdout);
  const record = fs.readFileSync(path.join(home, ".dodd", "worktrees.jsonl"), "utf8");
  ok("the record links the task and this session", record.includes(own.id) && record.includes("sess-mcp"));
  ok("the task file is not changed; its fields come back for task_update", tasks.get(own.id).updated === own.updated && made.value.task_fields?.worktree === newPath);
  fs.rmSync(trace, { force: true });
  const otherRepo = call("wt_create", { repo: "beta-app", slug: "nope" });
  ok("wt_create refuses an ungranted project's repo before git runs", otherRepo.value?.isError === true && !fs.existsSync(path.join(wtRoot, "beta-app", "nope")) && !traced().includes("beta-app"), otherRepo.stdout);
  ok("the refusal does not name the ungranted repo's profile", !otherRepo.stdout.includes(beta));
  fs.rmSync(trace, { force: true });
  const otherTask = call("wt_create", { repo: "alpha-app", slug: "for-beta", task: foreign.id });
  ok("wt_create refuses a task of an ungranted project before git runs", otherTask.value?.isError === true && otherTask.stdout.includes("out-of-scope") && !fs.existsSync(path.join(wtRoot, "alpha-app", "for-beta")) && !traced());

  // The same by the task's key, as people name it. Its id is in the record; a key of another project is refused as its id is.
  const byKey = call("wt_create", { repo: "alpha-app", slug: "by-key", task: own.key.toLowerCase() });
  ok("wt_create takes the task's key", /^AA-\d+$/.test(own.key) && byKey.value?.task === own.id && byKey.value.task_key === own.key && byKey.value.task_fields?.id === own.id, byKey.stdout);
  fs.rmSync(trace, { force: true });
  const foreignKey = call("wt_create", { repo: "alpha-app", slug: "for-beta", task: foreign.key });
  ok("wt_create refuses the key of an ungranted project's task before git runs", foreignKey.value?.isError === true && foreignKey.stdout.includes("out-of-scope") && !foreignKey.stdout.includes(foreign.id) && !traced(), foreignKey.stdout);

  // ---- wt_cleanup
  const done = merged(alpha, "alpha-app", "done");
  const outside = path.join(tmp, "shared-modules");
  put(path.join(outside, "keep.txt"), "the link target\n");
  fs.symlinkSync(outside, path.join(done, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  // Any other ignored link, not only node_modules: git itself would follow it and delete the target.
  const outsideCache = path.join(tmp, "precious-cache");
  put(path.join(outsideCache, "keep.txt"), "the cache target\n");
  put(path.join(outsideCache, "deep", "more.txt"), "more\n");
  fs.symlinkSync(outsideCache, path.join(done, "cache"), process.platform === "win32" ? "junction" : "dir");
  const locked = merged(alpha, "alpha-app", "locked");
  const dirty = merged(alpha, "alpha-app", "dirty");
  put(path.join(dirty, "scratch.txt"), "uncommitted\n");
  // A merged worktree of a granted repo outside the wt root: `all` is not a tool argument, so it stays.
  const offRoot = path.join(tmp, "off-root-wt");
  git(alpha, ["worktree", "add", "-b", "feat/off-root", offRoot, "main"]);
  git(alpha, ["worktree", "lock", "--reason", "on a stick", locked]);
  // The same without a creation record: somebody made it with git.
  const byHand = path.join(wtRoot, "alpha-app", "by-hand");
  git(alpha, ["worktree", "add", "-b", "feat/by-hand", byHand, "main"]);
  const betaDone = merged(beta, "beta-app", "done");
  fs.rmSync(trace, { force: true });
  const dry = call("wt_cleanup");
  const ledger = path.join(home, ".dodd", "wt-ledger.jsonl");
  ok("wt_cleanup is a dry run by default and removes nothing", dry.value?.dry_run === true && dry.value.removable.some((x) => x.path === done) && fs.existsSync(done) && !fs.existsSync(ledger), dry.stdout);
  ok("the dry run asks for the user's yes and returns its confirm_token", /confirm: true and this confirm_token only after they agree/.test(dry.value.next ?? "") && /^[0-9a-f]{64}$/.test(dry.value.confirm_token ?? ""), dry.stdout);
  ok("a dirty worktree is kept with its reason", dry.value.kept.some((k) => k.path === dirty && k.reasons.some((r) => /uncommitted/.test(r))) && !dry.value.removable.some((x) => x.path === dirty), dry.stdout);
  const keptFor = (r, p) => r.value.kept.find((k) => k.path === p)?.reasons.join("; ");
  ok("a locked worktree and one made by hand are kept, each with its reason", keptFor(dry, locked) === "locked in Git: on a stick" && keptFor(dry, byHand) === "not made by dodd wt: no creation record", dry.stdout);
  const withAll = call("wt_cleanup", { all: true });
  ok("all is not a tool argument: a worktree outside the wt root is never a candidate", !withAll.stdout.includes("off-root-wt") && withAll.value.confirm_token === dry.value.confirm_token, withAll.stdout);
  const noToken = call("wt_cleanup", { confirm: true });
  ok("confirm without a dry run's token is refused and removes nothing", noToken.value?.isError === true && noToken.stdout.includes("confirmation-mismatch") && fs.existsSync(done) && !fs.existsSync(ledger), noToken.stdout);
  const wrongToken = call("wt_cleanup", { confirm: true, confirm_token: "0".repeat(64) });
  ok("confirm with a wrong token is refused and removes nothing", wrongToken.value?.isError === true && fs.existsSync(done) && !fs.existsSync(ledger));
  // The set changes after the dry run (another worktree becomes removable): the old token no longer fits.
  const late = merged(alpha, "alpha-app", "late");
  const stale = call("wt_cleanup", { confirm: true, confirm_token: dry.value.confirm_token });
  ok("a token from before the set changed is refused", stale.value?.isError === true && fs.existsSync(done) && fs.existsSync(late) && !fs.existsSync(ledger), stale.stdout);
  const dry2 = call("wt_cleanup");
  ok("a fresh dry run shows the changed set with a new token", dry2.value.removable.some((x) => x.path === late) && dry2.value.confirm_token !== dry.value.confirm_token);
  // Same paths, different head: main moves on and one removable worktree fast-forwards to it. The token covers heads.
  put(path.join(alpha, "moved.txt"), "main moved\n");
  git(alpha, ["add", "-A"]);
  git(alpha, ["commit", "-m", "main moves"]);
  git(alpha, ["push", "origin", "main"]);
  git(late, ["merge", "--ff-only", "main"]);
  const sameSet = call("wt_cleanup");
  ok("the token covers the branch head: same paths with a new head is a new token", sameSet.value.confirm_token !== dry2.value.confirm_token, sameSet.stdout);
  const headStale = call("wt_cleanup", { confirm: true, confirm_token: dry2.value.confirm_token });
  ok("a token from before a head moved is refused", headStale.value?.isError === true && fs.existsSync(late), headStale.stdout);
  ok("the dry run neither lists nor inspects the ungranted project", !dry.stdout.includes("beta-app") && !traced().includes("beta-app"));
  const real = call("wt_cleanup", { all: true, confirm: true, confirm_token: sameSet.value.confirm_token });
  const lines = fs.readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const byPath = (p) => real.value.removable.find((x) => x.path === p);
  ok("confirm removes the eligible worktree", real.value?.dry_run === false && byPath(done)?.removed === true && !fs.existsSync(done), real.stdout);
  ok("the node_modules link was removed as a link; its target is intact", fs.readFileSync(path.join(outside, "keep.txt"), "utf8") === "the link target\n");
  ok("the cache link too: git would have followed it; the target and its subfolders survive", fs.readFileSync(path.join(outsideCache, "keep.txt"), "utf8") === "the cache target\n" && fs.existsSync(path.join(outsideCache, "deep", "more.txt")) && !fs.existsSync(done), real.stdout);
  ok("a worktree outside the wt root survives a confirm that passes all", fs.existsSync(offRoot) && !lines.some((l) => l.path === offRoot));
  ok("the dirty worktree survives", fs.existsSync(path.join(dirty, "scratch.txt")));
  ok("the locked and the hand-made worktree survive the confirm, without a ledger line", [locked, byHand].every((p) => !byPath(p) && fs.existsSync(p) && !lines.some((l) => l.path === p)));
  ok("every removal has an undo line", lines.some((l) => l.path === done && l.undo.includes(l.head)));
  ok("the ungranted project's worktree is untouched and absent from the ledger", fs.existsSync(betaDone) && !lines.some((l) => l.repo === "beta-app"));

  // ---- the profile's age floor cannot be lowered through the tool
  put(path.join(home, "profiles", "_defaults.yaml"), `wtRoot: ${JSON.stringify(wtRoot)}\ncleanupMinAgeDays: 3\n`);
  const young = call("wt_create", { repo: "alpha-app", slug: "young" });
  const youngPath = path.join(wtRoot, "alpha-app", "young");
  ok("a fresh worktree is created for the age check", young.code === 0 && !young.value.isError && fs.existsSync(youngPath), young.stdout);
  const floor = call("wt_cleanup", { min_age_days: 0 });
  ok("min_age_days 0 cannot go below the profile's 3 days: the young worktree is kept", floor.value.min_age_days === 3 && !floor.value.removable.some((x) => x.path === youngPath) && floor.value.kept.some((k) => k.path === youngPath && k.reasons.some((r) => /younger than 3 days/.test(r))), floor.stdout);
  const raised = call("wt_cleanup", { min_age_days: 30 });
  ok("min_age_days above the profile's raises the floor", raised.value.min_age_days === 30);
  const floorRun = call("wt_cleanup", { min_age_days: 0, confirm: true, confirm_token: floor.value.confirm_token });
  ok("confirming at the floor removes nothing young", floorRun.value?.dry_run === false && floorRun.value.removable.length === 0 && fs.existsSync(youngPath), floorRun.stdout);

  // ---- through the core's MCP server, with real grants
  put(path.join(home, "dodd.config.yaml"), `moduleRoots:\n  - ${JSON.stringify(path.join(root, "modules"))}\n`);
  const { moduleCandidates, moduleRootsOf } = await import(pathToFileURL(path.join(core, "packages", "core-lib", "src", "pack-commands.mjs")).href);
  const { installedTaskSubject } = await import(pathToFileURL(path.join(core, "packages", "tasks", "src", "installed-actions.ts")).href);
  const { openInstalledTaskGrantStore } = await import(pathToFileURL(path.join(core, "packages", "tasks", "src", "installed-grants.ts")).href);
  const host = { workspaceRoot: home, coreRoot: core, coreVersion: JSON.parse(fs.readFileSync(path.join(core, "package.json"), "utf8")).version, readCandidates: (ws) => moduleCandidates(moduleRootsOf(ws, core)) };
  const subject = installedTaskSubject(host, "worktree-monitoring");
  const store = openInstalledTaskGrantStore(home);
  store.write({ packId: "worktree-monitoring", grant: { ...subject, action: "task.get", projects: ["AA"] }, ifRevision: store.snapshot().revision });
  store.writeToolGrant({ packId: "worktree-monitoring", tool: "wt_cleanup", grant: { ...subject, tool: "wt_cleanup" }, ifRevision: store.snapshot().revision });
  const sdk = (p) => pathToFileURL(path.join(core, "services", "mcp", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", ...p.split("/"))).href;
  const { Client } = await import(sdk("client/index.js"));
  const { StdioClientTransport } = await import(sdk("client/stdio.js"));
  const client = new Client({ name: "wt-pack-mutations", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(core, "services", "mcp", "bin", "dodd-mcp.mjs")], env: { ...env, DODD_NO_BROWSER: "1" }, cwd: tmp, stderr: "pipe" }));
  try {
    const names = (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith("wt_"));
    ok("only the granted mutation is listed", JSON.stringify(names) === JSON.stringify(["wt_cleanup"]), names.join(","));
    const preview = await client.callTool({ name: "wt_cleanup", arguments: {} });
    ok("wt_cleanup over MCP previews by default, with a confirm_token", !preview.isError && JSON.parse(preview.content[0].text).dry_run === true && typeof JSON.parse(preview.content[0].text).confirm_token === "string");
    const blind = await client.callTool({ name: "wt_cleanup", arguments: { confirm: true } });
    ok("wt_cleanup over MCP refuses confirm without the token", blind.isError === true && blind.content[0].text.includes("confirmation-mismatch") && fs.existsSync(youngPath));
    const create = await client.callTool({ name: "wt_create", arguments: { repo: "alpha-app", slug: "ungranted" } });
    ok("an ungranted wt_create is refused like a missing tool", create.isError === true && !fs.existsSync(path.join(wtRoot, "alpha-app", "ungranted")));
  } finally {
    await client.close();
  }

  console.log(`\nwt MCP mutations selftest: ${passed} checks passed`);
} finally {
  for (const [base, name] of [[path.join(tmp, "alpha-app"), "alpha-app"], [path.join(tmp, "beta-app"), "beta-app"]]) {
    for (const slug of ["new-thing", "locked", "done", "dirty", "late", "young"]) {
      const p = path.join(wtRoot, name, slug);
      spawnSync("git", ["-C", base, "worktree", "unlock", p], { env, windowsHide: true });
      for (const link of ["node_modules", "cache"]) try { fs.unlinkSync(path.join(p, link)); } catch { /* no link */ }
      spawnSync("git", ["-C", base, "worktree", "remove", "--force", p], { env, windowsHide: true });
    }
  }
  spawnSync("git", ["-C", path.join(tmp, "alpha-app"), "worktree", "remove", "--force", path.join(tmp, "off-root-wt")], { env, windowsHide: true });
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${e.message})`); // never in place of what failed above
  }
}
