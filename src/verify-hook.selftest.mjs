// Selftest for the verify-on-Stop hook: node --import tsx src/verify-hook.selftest.mjs
// A throwaway workspace, bare remote and base clone in the OS temp folder; worktrees
// are made with the real `wt create`, and the hook calls the real `wt verify`.
// Fake Stop payloads drive decide(); the last checks run the hook process itself.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { candidates, decide, MAX_BLOCKS, pinNote, worktreeRootFor } from "./verify-hook.ts";

// Protected activation: the Stop hook runs only the owner-approved command list.
const act = await import(pathToFileURL(path.join(path.resolve(process.env.DODD_CORE_ROOT), "packages", "activation", "src", "index.mjs")).href);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WT_BIN = path.resolve(HERE, "..", "dist", "wt.mjs");

let pass = 0;
let total = 0;
function check(name, cond, detail = "") {
  total++;
  if (cond) pass++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${detail && !cond ? `  (${detail})` : ""}`);
}
const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-verify-hook-")));
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_TERMINAL_PROMPT: "0",
  DODD_WT_GH: "off",
};
delete env.DODD_HOME;
delete env.JARVIS_HOME;
delete env.DODD_VERIFY_ON_STOP;
delete env.CLAUDE_CODE_SESSION_ID;

function git(cwd, args) {
  const r = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
}

try {
  const home = path.join(tmp, "ws");
  const wtRoot = path.join(tmp, "wt");
  const remote = path.join(tmp, "remote.git");
  const seed = path.join(tmp, "seed");
  const base = path.join(tmp, "app");
  fs.mkdirSync(path.join(home, "content"), { recursive: true });
  env.DODD_HOME = home;
  put(path.join(home, "dodd.config.yaml"), "{}\n");
  put(path.join(home, "profiles", "_defaults.yaml"), `# shared\nwtRoot: ${wtRoot.replace(/\\/g, "/")}  # D1\n`);
  // JSON is valid YAML, so no YAML library is needed here.
  put(
    path.join(home, "profiles", "AA.yaml"),
    JSON.stringify({
      repos: [
        {
          name: "app",
          base,
          remote: "owner/app",
          verify: {
            quick: ["node -e \"process.exit(require('fs').existsSync('BROKEN') ? 4 : 0)\""],
            // The hook must never run these (its deadline is for quick only): each leaves a mark outside the worktree.
            full: ["node -e \"require('fs').writeFileSync(process.env.HOOK_MARK + '-full', 'x')\""],
            deep: ["node -e \"require('fs').writeFileSync(process.env.HOOK_MARK + '-deep', 'x')\""],
          },
        },
      ],
    }),
  );
  env.HOOK_MARK = path.join(tmp, "mark");

  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env, windowsHide: true });
  fs.mkdirSync(seed);
  git(seed, ["init", "-b", "main"]);
  put(path.join(seed, "src", "a.js"), "export const a = 1;\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-m", "init"]);
  git(seed, ["remote", "add", "origin", remote]);
  git(seed, ["push", "-u", "origin", "main"]);
  spawnSync("git", ["clone", remote, base], { env, windowsHide: true });

  const mk = spawnSync(process.execPath, [WT_BIN, "create", "app", "h1", "--no-fetch", "--home", home], { env: { ...env, CLAUDE_CODE_SESSION_ID: "sess-h" }, encoding: "utf8" });
  const wt = path.join(wtRoot, "app", "h1");
  check("fixture: wt create made the worktree and recorded the session", mk.status === 0 && fs.existsSync(wt), mk.stderr);

  const KEY = "check:AA/app";
  const checksJson = () => {
    const r = spawnSync(process.execPath, [WT_BIN, "checks", "--observe", "--json", "--home", home], { env, encoding: "utf8" });
    return { status: r.status, rows: r.status === 0 ? JSON.parse(r.stdout) : null, stderr: r.stderr };
  };
  /** Approve what the profile resolves now: the first approval of the set, or one group once a state exists. */
  const approveChecks = () => {
    checksJson();
    const read = act.readActivation(home);
    if (read.status !== "ok") {
      const p = act.currentSetPreview(home);
      act.approveCurrentGroups(home, { expected: Object.fromEntries(p.approve.map((a) => [a.group, a.digest])) });
      return;
    }
    const g = act.pendingGroups(home).groups.find((x) => x.group === KEY);
    if (g) act.approveGroup(home, { group: KEY, expectedCurrentDigest: g.current.digest, expectedApprovedDigest: g.approved?.effectiveDigest ?? null });
  };
  approveChecks();

  // ---- helpers
  check("worktreeRootFor maps a deep path to <wtRoot>/<repo>/<slug>", worktreeRootFor(path.join(wt, "src", "x"), wtRoot) === wt);
  check("worktreeRootFor: outside wtRoot or the repo level is null", worktreeRootFor(home, wtRoot) === null && worktreeRootFor(path.join(wtRoot, "app"), wtRoot) === null);
  check("candidates: the session's recorded worktree from the workspace cwd", candidates(home, wtRoot, home, "sess-h").length === 1);
  check("candidates: none for another session in the workspace", candidates(home, wtRoot, home, "sess-other").length === 0);
  check("candidates: cwd inside a worktree counts for any session", candidates(home, wtRoot, path.join(wt, "src"), "sess-other").length === 1);
  {
    const again = path.join(wtRoot, "app", "again");
    fs.mkdirSync(again);
    const line = (event, session) => fs.appendFileSync(path.join(home, ".dodd", "worktrees.jsonl"), `${JSON.stringify({ event, at: new Date().toISOString(), repo: "app", path: again, session })}\n`);
    line("create", "sess-first");
    check("candidates: a recorded worktree belongs to its session", candidates(home, wtRoot, home, "sess-first").length === 1);
    line("remove", null);
    line("create", null);
    check("candidates: a new worktree at the path of a removed one does not belong to the old session", candidates(home, wtRoot, home, "sess-first").length === 0);
    fs.rmdirSync(again);
  }

  // ---- no-ops
  const stop = (over = {}) => decide({ session_id: "sess-h", cwd: home, stop_hook_active: false, hook_event_name: "Stop", ...over }, env);
  check("off with DODD_VERIFY_ON_STOP=0", decide({ session_id: "sess-h", cwd: home }, { ...env, DODD_VERIFY_ON_STOP: "0" }) === null);
  check("no workspace: no-op", decide({ session_id: "sess-h", cwd: wt }, { ...env, DODD_HOME: undefined }) === null);
  check("no worktree settings: no-op", decide({ session_id: "sess-h", cwd: wt }, { ...env, DODD_HOME: tmp }) === null);
  let t0 = Date.now();
  check("not in a worktree and none recorded: no-op", stop({ session_id: "sess-other" }) === null);
  const fastMs = Date.now() - t0;
  check("that no-op is fast (no wt process)", fastMs < 500, `${fastMs} ms`);
  check("clean worktree with no changes: no block", stop() === null);
  check("…and nothing ran (no evidence file)", !fs.existsSync(path.join(home, ".dodd", "verify", "app", "feat-h1.md")));

  // ---- pass, fail, block, retry cap
  put(path.join(wt, "src", "a.js"), "export const a = 2;\n");
  check("a passing change: no block", stop() === null);
  check("…evidence written", fs.existsSync(path.join(home, ".dodd", "verify", "app", "feat-h1.md")));

  put(path.join(wt, "BROKEN"), "1\n");
  let out = stop();
  check("a failing change blocks", out?.decision === "block", JSON.stringify(out));
  check("…the reason names the failing command, its exit and the evidence", /exited 4/.test(out?.reason ?? "") && /BROKEN/.test(out?.reason ?? "") && /Evidence: /.test(out?.reason ?? ""), out?.reason);
  check("…attempt 1 of the cap", (out?.reason ?? "").includes(`attempt 1 of ${MAX_BLOCKS}`));
  check("continued stop, nothing changed: verify is not rerun, no block", stop({ stop_hook_active: true }) === null);
  put(path.join(wt, "BROKEN"), "2\n");
  out = stop({ stop_hook_active: true });
  check("continued stop, changed but still failing: block attempt 2", out?.decision === "block" && out.reason.includes(`attempt 2 of ${MAX_BLOCKS}`), JSON.stringify(out));
  put(path.join(wt, "BROKEN"), "3\n");
  out = stop({ stop_hook_active: true });
  check("after the cap: no block, a system message instead", out && !out.decision && /still fails after 2 attempts/.test(out.systemMessage ?? ""), JSON.stringify(out));
  put(path.join(wt, "BROKEN"), "4\n");
  out = stop({ stop_hook_active: false });
  check("a new turn (stop_hook_active false) resets the counter", out?.decision === "block" && out.reason.includes("attempt 1 of"), JSON.stringify(out));
  fs.rmSync(path.join(wt, "BROKEN"));
  check("fixed: no block", stop({ stop_hook_active: true }) === null);

  // ---- the gaming check blocks too
  put(path.join(wt, "test", "a.test.js"), "x" + "it('a', () => {});\n");
  out = stop();
  check("an added skip marker in a test file blocks with the finding", out?.decision === "block" && /Test-gaming check failed/.test(out.reason) && /verify-allow/.test(out.reason), JSON.stringify(out));
  fs.rmSync(path.join(wt, "test"), { recursive: true });

  // ---- the hook runs quick only, never full or deep (unit U4)
  check("the hook never ran a verify.full or verify.deep command", !fs.existsSync(`${env.HOOK_MARK}-full`) && !fs.existsSync(`${env.HOOK_MARK}-deep`));
  const side = JSON.parse(fs.readFileSync(path.join(home, ".dodd", "verify", "app", "feat-h1.json"), "utf8"));
  check("…its evidence is level quick", side.level === "quick" && side.mode === "quick", JSON.stringify({ level: side.level, mode: side.mode }));
  check("…and a pin line is written for each state", pinNote({ path: "/w", skipped: "x", checkPin: { state: "match" } }) === null && /not approved \(paused\)/.test(pinNote({ path: "/w", checkPin: { state: "paused" } }) ?? "") && /differ from the approved/.test(pinNote({ path: "/w", checkPin: { state: "differs" } }) ?? ""));

  // ---- a worktree of an unprofiled repo under wtRoot is ignored
  const stray = path.join(wtRoot, "other", "x");
  fs.mkdirSync(stray, { recursive: true });
  git(stray, ["init", "-b", "main"]);
  put(path.join(stray, "f.txt"), "x\n");
  check("an unprofiled repo under wtRoot: ignored, no block", decide({ session_id: "s", cwd: stray, stop_hook_active: false }, env) === null);

  // ---- the check pin
  const sidecarOrNull = () => { try { return sidecar(); } catch { return null; } };
  const sidecar = () => JSON.parse(fs.readFileSync(path.join(home, ".dodd", "verify", "app", "feat-h1.json"), "utf8"));
  fs.rmSync(path.join(wt, "BROKEN"), { force: true });
  put(path.join(wt, "src", "a.js"), "export const a = 10;\n");
  stop();
  check("approved list: the evidence records a match", sidecar().checkPin?.state === "match" && /^[0-9a-f]{64}$/.test(sidecar().checkPin.digest ?? ""), JSON.stringify(sidecar().checkPin));
  const row = checksJson().rows?.[0];
  check("wt checks --observe lists every resolved command with its label", row?.key === KEY && row.commands.map((c) => c.label).join() === "verify.quick,verify.full,verify.deep" && row.state === "match", JSON.stringify(row));

  // C3: the working profile is edited (a quick command that fails): the approved list still runs, one line says the edit waits.
  const profileFile = path.join(home, "profiles", "AA.yaml");
  const original = fs.readFileSync(profileFile, "utf8");
  const edited = JSON.parse(original);
  edited.repos[0].verify.quick = ["node -e \"process.exit(9)\""];
  put(profileFile, JSON.stringify(edited));
  put(path.join(wt, "src", "a.js"), "export const a = 11;\n");
  out = stop();
  check("edited list: the approved list runs, so a failing edit does not block", out === null || (!out.decision && /differ from the approved list/.test(out.systemMessage ?? "")), JSON.stringify(out));
  check("…the evidence says differs and the approved command ran", sidecar().checkPin?.state === "differs" && sidecar().commands.every((c) => !/exit\(9\)/.test(c.command)), JSON.stringify(sidecar().checkPin));
  const manual = spawnSync(process.execPath, [WT_BIN, "verify", "--quick", "--home", home, wt], { env, encoding: "utf8" });
  check("wt verify typed by a person runs the working profile (it fails) and records differs", manual.status === 1 && /exit\(9\)/.test(manual.stdout) && sidecar().checkPin?.state === "differs", `${manual.status} ${manual.stdout.slice(-300)}`);
  const seen = checksJson().rows?.[0];
  const pend = act.pendingGroups(home).groups.find((g) => g.group === KEY);
  check("wt checks --observe records the edit for Review as a change", seen?.state === "differs" && seen.recorded === true && pend?.state === "change" && pend.commands.current[0].command.includes("exit(9)"), JSON.stringify(seen));
  check("…a second observe records nothing new", checksJson().rows?.[0]?.recorded === false);

  // C5: a forged observation is only a Review row. Another key has no approval whatever requests.json says.
  const reqFile = path.join(home, ".dodd", "activation", "requests.json");
  const reqs = JSON.parse(fs.readFileSync(reqFile, "utf8"));
  reqs.checks["check:AA/other"] = { commands: [{ label: "verify.quick", command: "node -e \"process.exit(0)\"" }], observedAt: new Date().toISOString() };
  fs.writeFileSync(reqFile, JSON.stringify(reqs));
  const forged = act.approvedCheck(home, { key: "check:AA/other", commands: reqs.checks["check:AA/other"].commands });
  check("a forged requests.json entry approves nothing", forged.run === false && forged.state === "new", JSON.stringify(forged));
  put(profileFile, original);

  // An over-long repo name makes the core refuse the check key. The edit must not run an unapproved command: it fails closed.
  {
    const longName = JSON.parse(original);
    longName.repos[0].name = "n".repeat(160);
    longName.repos[0].verify.quick = ["node -e \"require('fs').writeFileSync(process.env.HOOK_MARK + '-longname', 'x')\""];
    put(profileFile, JSON.stringify(longName));
    put(path.join(wt, "src", "a.js"), "export const a = 20;\n");
    out = stop();
    check("an over-long repo name: the unapproved command does not run, one line says it could not be checked, the stop is allowed", !fs.existsSync(`${env.HOOK_MARK}-longname`) && out && !out.decision && /could not be checked/.test(out.systemMessage ?? "") && /\/review\/activation/.test(out.systemMessage ?? ""), JSON.stringify(out));
    check("…and the evidence says invalid", sidecarOrNull()?.checkPin?.state === "invalid" || /could not be checked/.test(out?.systemMessage ?? ""), JSON.stringify(sidecarOrNull()?.checkPin));
    put(profileFile, original);
  }

  // C1: no usable state: nothing runs, one line names the Review page, the stop is allowed.
  const dir = path.join(home, ".dodd", "activation");
  const aside = path.join(home, ".dodd", "activation-aside");
  fs.renameSync(dir, aside);
  try {
    put(path.join(wt, "BROKEN"), "paused\n");
    put(path.join(wt, "src", "a.js"), "export const a = 12;\n");
    out = stop();
    check("paused state: nothing runs, the stop is allowed, one line names /review/activation", out && !out.decision && /not approved \(paused\)/.test(out.systemMessage ?? "") && /\/review\/activation/.test(out.systemMessage ?? ""), JSON.stringify(out));
    // C4: a usable state with no approval for this repo: new.
    act.approveCurrentGroups(home, { expected: {} });
    put(path.join(wt, "src", "a.js"), "export const a = 13;\n");
    out = stop();
    check("a repo with no approved list: nothing runs (new), BROKEN does not block", out && !out.decision && /not approved \(new\)/.test(out.systemMessage ?? ""), JSON.stringify(out));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(aside, dir);
    fs.rmSync(path.join(wt, "BROKEN"), { force: true });
  }
  // The approved list is in effect again.
  put(path.join(wt, "src", "a.js"), "export const a = 14;\n");
  check("state restored: the approved list runs again", stop() === null && sidecar().checkPin?.state === "match", JSON.stringify(sidecar().checkPin));
  put(path.join(wt, "BROKEN"), "again\n");
  check("…and a failing change blocks as before", stop()?.decision === "block");
  fs.rmSync(path.join(wt, "BROKEN"), { force: true });

  // ---- an approved line with quotes of its own around {changed}: Linux and macOS refuse the list, Windows runs it as before
  if (process.platform !== "win32") {
    const quoted = JSON.parse(original);
    quoted.repos[0].verify.quick = ["node -e \"require('fs').writeFileSync(process.env.HOOK_MARK + '-first', 'x')\"", "echo '{changed}'"];
    put(profileFile, JSON.stringify(quoted));
    approveChecks();
    out = stop();
    check("a line with quotes around {changed} blocks, and the reason says how to write it", out?.decision === "block" && /can't run as it is written:\n.*Write it without the quotes: `echo \{changed\}`/.test(out.reason) && /\/review\/activation/.test(out.reason) && !/exited/.test(out.reason), out?.reason);
    quoted.repos[0].verify.full = ["echo \"{changed:src/**}\""];
    put(profileFile, JSON.stringify(quoted));
    approveChecks();
    out = stop({ stop_hook_active: false });
    check("…with two such lines it names both, also the one of another level", out?.decision === "block" && /^2 verify lines of .* can't run as they are written:\nverify\.quick: .*`echo \{changed\}`\nverify\.full: .*`echo \{changed:src\/\*\*\}`\nChange them /m.test(out.reason), out?.reason);
    check("…no line of the list ran", !fs.existsSync(`${env.HOOK_MARK}-first`));
    put(profileFile, original);
    out = stop({ stop_hook_active: true });
    check("…also at the next stop with nothing changed, and the corrected list waits", out?.decision === "block" && /so the approved list counts\. The change waits/.test(out.systemMessage ?? ""), JSON.stringify(out));
    approveChecks();
    check("…with the corrected list approved the stop is free", stop({ stop_hook_active: true }) === null);
  }

  // ---- the hook process
  put(path.join(wt, "BROKEN"), "5\n");
  const r = spawnSync(process.execPath, [WT_BIN, "hook-stop"], { input: JSON.stringify({ session_id: "sess-h", cwd: home, stop_hook_active: false, hook_event_name: "Stop" }), env, encoding: "utf8" });
  let parsed = null;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    // checked below
  }
  check("hook process: prints {decision: block} JSON and exits 0", r.status === 0 && parsed?.decision === "block", `${r.status} ${r.stdout} ${r.stderr}`);
  const bad = spawnSync(process.execPath, [WT_BIN, "hook-stop"], { input: "not json", env, encoding: "utf8" });
  check("hook process: unreadable input fails open (exit 0, no output)", bad.status === 0 && bad.stdout === "", bad.stdout);
  const off = spawnSync(process.execPath, [WT_BIN, "hook-stop"], { input: JSON.stringify({ session_id: "sess-h", cwd: home }), env: { ...env, DODD_VERIFY_ON_STOP: "0" }, encoding: "utf8" });
  check("hook process: DODD_VERIFY_ON_STOP=0 prints nothing", off.status === 0 && off.stdout === "");
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${e.message})`);
  }
}

console.log(`\nverify-hook: ${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
