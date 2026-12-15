// Claude Code hook (Stop): run `wt verify --quick --if-changed` (as `wt hook-verify`: only the
// commands the owner approved on the dashboard's Review page, when the core supports that) in the `dodd wt`
// worktrees this session works in, and block the stop on a failure so the agent
// fixes it before handing back (docs/worktrees.md, "Verify on Stop").
//
// Which worktrees: the session's cwd when it is inside <wtRoot>/<repo>/<slug>,
// plus every worktree <workspace>/.dodd/worktrees.jsonl records for this
// session id (and not removed). `--if-changed` skips a worktree with no changes
// against its baseRef, or none since its last verify, so a turn that touched no
// code costs one file read, and a worktree is verified once per change.
//
// Loop guards: at most MAX_BLOCKS blocks in a row. The counter is per session and
// starts again on a Stop with stop_hook_active false (a turn that ended without a
// hook continuing it). After MAX_BLOCKS it only warns. Claude Code itself caps
// consecutive Stop continuations at 8 (CLAUDE_CODE_STOP_HOOK_BLOCK_CAP).
//
// A check list that is not approved (new, paused or damaged state) runs nothing: one line names the
// Review page and the stop is allowed. A working list that differs from the approved one runs the
// approved list, and one line says the edit waits in Review. On a core without protected activation
// (core 0.51) the working profile runs, as before (0.3.0). A core that has the package but cannot use it,
// or refuses the repo's check key, runs nothing.
//
// Fail open, always: a missing workspace, no profiles, a wt error or a timeout
// allows the stop (and notes it on stderr or as a system message).
//   DODD_VERIFY_ON_STOP=0          off
//   DODD_VERIFY_TIMEOUT_S=<sec>    deadline for one worktree's verify (default 480)

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./is-main.mjs";

export const MAX_BLOCKS = 2;
const TAIL_IN_REASON = 15;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WT_BIN = path.resolve(HERE, "..", "dist", "wt.mjs");

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    const done = () => resolve(data);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", done);
    process.stdin.on("error", done);
    setTimeout(done, 2000).unref();
  }).finally(() => process.stdin.destroy());
}

const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** The workspace: DODD_HOME (or JARVIS_HOME) when it has content/, else the nearest folder above cwd with dodd.config.yaml and content/. */
export function workspace(cwd, env) {
  const homeVar = env.DODD_HOME || env.JARVIS_HOME;
  if (homeVar && isDir(path.join(homeVar, "content"))) return path.resolve(homeVar);
  let dir = cwd ? path.resolve(cwd) : null;
  while (dir) {
    if ((fs.existsSync(path.join(dir, "dodd.config.yaml")) || fs.existsSync(path.join(dir, "jarvis.config.yaml"))) && isDir(path.join(dir, "content"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

const norm = (p) => {
  const r = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? r.toLowerCase() : r;
};

/** wtRoot under packs.worktrees of the private machine registry, read line by line (no YAML parser in the fast path). */
function machineWtRoot(home) {
  let text;
  try {
    text = fs.readFileSync(path.join(home, ".dodd", "machine.yaml"), "utf8");
  } catch {
    return null;
  }
  // Only the top-level packs.worktrees.wtRoot counts: each key must sit at
  // indent 0 or be a direct child of the key matched above it, so a nested
  // projects.<KEY>.packs.worktrees.wtRoot is not read as the default root.
  const want = ["packs", "worktrees"];
  const indents = [];
  const childIndent = [];
  let depth = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = /^ */.exec(line)[0].length;
    while (depth > 0 && indent <= indents[depth - 1]) depth--;
    childIndent.length = depth;
    if (depth === 0 && indent !== 0) continue;
    if (depth > 0) {
      childIndent[depth - 1] ??= indent;
      if (indent !== childIndent[depth - 1]) continue;
    }
    if (depth < want.length) {
      if (new RegExp(`^ *${want[depth]}:\\s*(#.*)?$`).test(line)) indents[depth++] = indent;
      continue;
    }
    const m = /^ *wtRoot:\s*(?:"([^"]+)"|'([^']+)'|([^#\r\n]+?))\s*(?:#.*)?$/.exec(line);
    const v = m && (m[1] ?? m[2] ?? m[3]);
    if (v) return path.isAbsolute(v.trim()) ? path.resolve(v.trim()) : null;
  }
  return null;
}

/** wtRoot from the private machine registry (canonical projects), else profiles/_defaults.yaml, read with a regex. */
export function wtRootOf(home) {
  const machine = machineWtRoot(home);
  if (machine) return machine;
  let text;
  try {
    const newFile = path.join(home, "content", "projects", "_defaults.yaml");
    text = fs.readFileSync(fs.existsSync(newFile) ? newFile : path.join(home, "profiles", "_defaults.yaml"), "utf8");
  } catch {
    return null;
  }
  const m = /^wtRoot:\s*(?:"([^"]+)"|'([^']+)'|([^#\r\n]+?))\s*(?:#.*)?$/m.exec(text);
  const v = m && (m[1] ?? m[2] ?? m[3]);
  return v && path.isAbsolute(v.trim()) ? path.resolve(v.trim()) : null;
}

/** <wtRoot>/<repo>/<slug> for a path inside it, else null. */
export function worktreeRootFor(p, wtRoot) {
  const rel = path.relative(wtRoot, path.resolve(p));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const parts = rel.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? path.join(wtRoot, parts[0], parts[1]) : null;
}

/** The worktrees to check: cwd's, plus the ones recorded for this session. */
export function candidates(home, wtRoot, cwd, sessionId) {
  const out = new Map();
  const add = (p) => {
    const root = worktreeRootFor(p, wtRoot);
    if (root && isDir(root)) out.set(norm(root), root);
  };
  if (cwd) add(cwd);
  if (sessionId) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(home, ".dodd", "worktrees.jsonl"), "utf8");
    } catch {
      // no records yet
    }
    const latest = new Map();
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (!r || typeof r.path !== "string") continue;
        const k = norm(r.path);
        const prev = latest.get(k) ?? {};
        latest.set(k, { ...prev, ...Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null && v !== undefined)) });
      } catch {
        // a torn line
      }
    }
    for (const r of latest.values()) if (r.session === sessionId && r.event !== "remove") add(r.path);
  }
  return [...out.values()];
}

function stateFile(home, sessionId) {
  return path.join(home, ".dodd", "verify", "sessions", `${String(sessionId || "unknown").replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { blocks: 0 };
  }
}

function writeState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state));
  } catch {
    // best effort
  }
}

function runVerify(home, wt, env) {
  const timeoutS = Number(env.DODD_VERIFY_TIMEOUT_S) > 0 ? Number(env.DODD_VERIFY_TIMEOUT_S) : 480;
  const r = spawnSync(process.execPath, [WT_BIN, "hook-verify", "--home", home, wt], {
    env: { ...env, DODD_HOME: home },
    encoding: "utf8",
    windowsHide: true,
    timeout: timeoutS * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error && /ETIMEDOUT/.test(r.error.code ?? r.error.message)) return { error: `timed out after ${timeoutS} s` };
  if (r.error) return { error: r.error.message };
  // Exit 2: not a worktree of a profiled repo, or a profile error. Not this hook's business.
  if (r.status === 2) return { ignored: (r.stderr || "").trim().split(/\r?\n/)[0] || "not a profiled worktree" };
  try {
    return { result: JSON.parse(r.stdout) };
  } catch {
    return { error: `unreadable wt output (exit ${r.status}): ${(r.stderr || r.stdout || "").trim().split(/\r?\n/).slice(-2).join(" ")}` };
  }
}

/** The one line a check pin adds (null when the commands were the approved ones, or there is no pin). */
export function pinNote(r) {
  const pin = r.checkPin;
  if (!pin) return null;
  if (pin.state === "new" || pin.state === "paused" || pin.state === "damaged" || pin.state === "invalid") {
    // A worktree with nothing to verify skipped for its own reason; only a changed one has something to say.
    if (r.skipped && !/not approved|could not be checked/.test(r.skipped)) return null;
    return pin.state === "invalid"
      ? `dodd verify: ${r.path}: the Stop-hook checks could not be checked (${pin.reason ?? "invalid"}), so nothing ran. See the Review page (/review/activation).`
      : `dodd verify: ${r.path}: the Stop-hook checks are not approved (${pin.state}), so nothing ran. Approve them on the Review page (/review/activation).`;
  }
  if (pin.state === "differs" && !r.skipped) return `dodd verify: ${r.path}: this repo's check commands differ from the approved list, so the approved list ran. The change waits on the Review page (/review/activation).`;
  return null;
}

/** One failure, short: the top failing command and its tail, or the gaming findings. */
export function describeFailure(r) {
  const lines = [];
  if (r.failed) {
    lines.push(`\`${r.failed.command}\` exited ${r.failed.exit} in ${r.path}. Last lines:`);
    lines.push(r.failed.tail.split(/\r?\n/).slice(-TAIL_IN_REASON).join("\n"));
  }
  if (r.gaming && !r.gaming.ok) {
    lines.push(`Test-gaming check failed in ${r.path}:`);
    for (const f of r.gaming.findings.slice(0, 5)) lines.push(`- ${f.kind}: ${f.file}: ${f.detail}`);
    lines.push("Restore the tests, or (if a reviewer should accept it) add a `verify-allow: <reason>` line to the latest commit message.");
  }
  lines.push(`Evidence: ${r.evidenceFile}`);
  return lines.join("\n");
}

/** Decide for one Stop payload. Returns the hook's JSON output, or null for none. */
export function decide(input, env = process.env) {
  if (env.DODD_VERIFY_ON_STOP === "0") return null;
  const home = workspace(input.cwd || process.cwd(), env);
  if (!home) return null;
  const wtRoot = wtRootOf(home);
  if (!wtRoot) return null;
  const list = candidates(home, wtRoot, input.cwd, input.session_id);
  if (!list.length) return null;

  const sf = stateFile(home, input.session_id);
  const state = readState(sf);
  if (!input.stop_hook_active) state.blocks = 0;

  const failures = [];
  const notes = [];
  for (const wt of list) {
    const v = runVerify(home, wt, env);
    if (v.error) notes.push(`dodd verify: ${wt}: ${v.error}; not blocking`);
    else if (v.result) {
      const note = pinNote(v.result);
      if (note) notes.push(note);
      if (!v.result.skipped && !v.result.ok) failures.push(v.result);
    }
  }
  let output = null;
  if (failures.length) {
    if (state.blocks >= MAX_BLOCKS) {
      notes.push(`dodd verify --quick still fails after ${MAX_BLOCKS} attempts (${failures.map((f) => f.path).join(", ")}); not blocking again. Evidence: ${failures.map((f) => f.evidenceFile).join(", ")}`);
    } else {
      state.blocks = (state.blocks ?? 0) + 1;
      output = {
        decision: "block",
        reason: `Dodd verify --quick failed (attempt ${state.blocks} of ${MAX_BLOCKS}). Fix it before you finish, or say plainly why it cannot be fixed now.\n\n${failures.map(describeFailure).join("\n\n")}`,
      };
    }
  }
  writeState(sf, { ...state, at: new Date().toISOString() });
  if (notes.length) output = { ...(output ?? {}), systemMessage: notes.join("\n") };
  return output;
}

async function main() {
  if (process.env.DODD_VERIFY_ON_STOP === "0") return;
  const raw = await readStdin();
  let input;
  try {
    input = JSON.parse(raw || "{}");
  } catch (e) {
    process.stderr.write(`dodd verify-hook: unreadable hook input, allowed (${e.message})\n`);
    return;
  }
  try {
    const out = decide(input, process.env);
    if (out) process.stdout.write(JSON.stringify(out));
  } catch (e) {
    process.stderr.write(`dodd verify-hook: ${e.message}; allowed\n`);
  }
}

if (isMainModule(import.meta.url)) await main();
