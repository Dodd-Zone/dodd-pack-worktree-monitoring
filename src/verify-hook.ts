// Claude Code hook (Stop): run `wt verify --quick --if-changed` (as `wt hook-verify`: only the
// commands the owner approved on the dashboard's Review page) in the `dodd wt`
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
// approved list, and one line says the edit waits in Review. When the core
// cannot check the list, or refuses the repo's check key, nothing runs.
//
// Fail open, always: a missing workspace, no profiles, a wt error or a timeout
// allows the stop (and notes it on stderr or as a system message).
//   DODD_VERIFY_ON_STOP=0          off
//   DODD_VERIFY_TIMEOUT_S=<sec>    deadline for one worktree's verify (default 480)

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { CheckPinInfo } from "./pin.ts";
import { loadProfiles, normPath } from "./profiles.ts";
import { readRecords } from "./records.ts";
import type { VerifyResult } from "./verify.ts";

export const MAX_BLOCKS = 2;
const TAIL_IN_REASON = 15;
const HERE = path.dirname(fileURLToPath(import.meta.url));
// From dist/wt.mjs, and from src/ in the self-tests.
const WT_BIN = path.resolve(HERE, "..", "dist", "wt.mjs");

/** What the agent program sends when a turn ends. */
export interface StopInput {
  session_id?: string;
  cwd?: string;
  stop_hook_active?: boolean;
}
export interface StopOutput {
  decision?: "block";
  reason?: string;
  systemMessage?: string;
}

const isDir = (p: string) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** The folder for worktrees, or null when the workspace has no usable worktree settings. */
function wtRootOf(home: string): string | null {
  try {
    return loadProfiles(home).defaults.wtRoot;
  } catch {
    return null;
  }
}

/** <wtRoot>/<repo>/<slug> for a path inside it, else null. */
export function worktreeRootFor(p: string, wtRoot: string): string | null {
  const rel = path.relative(wtRoot, path.resolve(p));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const parts = rel.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? path.join(wtRoot, parts[0]!, parts[1]!) : null;
}

/** The folder behind a link; the path as given when it can't be followed. */
const real = (p: string): string => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

/** The worktrees to check: cwd's, plus the ones recorded for this session. */
export function candidates(home: string, wtRoot: string, cwd?: string, sessionId?: string): string[] {
  const out = new Map<string, string>();
  const add = (p: string) => {
    // The root may go through a link while a record names the folder behind it, or the other way round.
    const root = worktreeRootFor(p, wtRoot) ?? worktreeRootFor(real(p), real(wtRoot));
    if (root && isDir(root)) out.set(normPath(real(root)), root);
  };
  if (cwd) add(cwd);
  if (sessionId) for (const r of readRecords(home).values()) if (r.session === sessionId && r.event !== "remove") add(r.path);
  return [...out.values()];
}

interface State { blocks: number; at?: string }

function stateFile(home: string, sessionId?: string): string {
  return path.join(home, ".dodd", "verify", "sessions", `${String(sessionId || "unknown").replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

function readState(file: string): State {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { blocks: 0 };
  }
}

function writeState(file: string, state: State): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state));
  } catch {
    // best effort
  }
}

function runVerify(home: string, wt: string, env: NodeJS.ProcessEnv): { error?: string; result?: VerifyResult } {
  const timeoutS = Number(env.DODD_VERIFY_TIMEOUT_S) > 0 ? Number(env.DODD_VERIFY_TIMEOUT_S) : 480;
  const r = spawnSync(process.execPath, [WT_BIN, "hook-verify", "--home", home, wt], {
    env: { ...env, DODD_HOME: home },
    encoding: "utf8",
    windowsHide: true,
    timeout: timeoutS * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") return { error: `timed out after ${timeoutS} s` };
  if (r.error) return { error: r.error.message };
  // Exit 2: not a worktree of a profiled repo, or a profile error. Not this hook's business.
  if (r.status === 2) return {};
  try {
    return { result: JSON.parse(r.stdout) };
  } catch {
    return { error: `unreadable wt output (exit ${r.status}): ${(r.stderr || r.stdout || "").trim().split(/\r?\n/).slice(-2).join(" ")}` };
  }
}

/** The one line a check pin adds (null when the commands were the approved ones, or there is no pin). */
export function pinNote(r: { path: string; skipped?: string | null; checkPin?: CheckPinInfo; failed?: VerifyResult["failed"] }): string | null {
  const pin = r.checkPin;
  if (!pin) return null;
  if (pin.state === "new" || pin.state === "paused" || pin.state === "damaged" || pin.state === "invalid") {
    // A worktree with nothing to verify skipped for its own reason; only a changed one has something to say.
    if (r.skipped && !/not approved|could not be checked/.test(r.skipped)) return null;
    return pin.state === "invalid"
      ? `dodd verify: ${r.path}: the Stop-hook checks could not be checked (${pin.reason ?? "invalid"}), so nothing ran. See the Review page (/review/activation).`
      : `dodd verify: ${r.path}: the Stop-hook checks are not approved (${pin.state}), so nothing ran. Approve them on the Review page (/review/activation).`;
  }
  if (pin.state === "differs" && !r.skipped) return `dodd verify: ${r.path}: this repo's check commands differ from the approved list, so the approved list ${r.failed?.refused ? "counts" : "ran"}. The change waits on the Review page (/review/activation).`;
  return null;
}

/** One failure, short: the top failing command and its tail, or the gaming findings. */
function describeFailure(r: VerifyResult): string {
  const lines: string[] = [];
  const refused = r.commands.filter((x) => x.refused);
  if (refused.length) {
    const one = refused.length === 1;
    lines.push(one ? `A verify line of ${r.repo} can't run as it is written:` : `${refused.length} verify lines of ${r.repo} can't run as they are written:`);
    for (const x of refused) lines.push(`verify.${x.level}: ${x.tail}`);
    lines.push(`Change ${one ? "it" : "them"} in the project's profile; the changed list then waits for approval on the Review page (/review/activation).`);
  } else if (r.failed) {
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
export function decide(input: StopInput, env: NodeJS.ProcessEnv = process.env): StopOutput | null {
  if (env.DODD_VERIFY_ON_STOP === "0") return null;
  const home = env.DODD_HOME;
  if (!home) return null;
  const wtRoot = wtRootOf(home);
  if (!wtRoot) return null;
  const list = candidates(home, wtRoot, input.cwd, input.session_id);
  if (!list.length) return null;

  const sf = stateFile(home, input.session_id);
  const state = readState(sf);
  if (!input.stop_hook_active) state.blocks = 0;

  const failures: VerifyResult[] = [];
  const notes: string[] = [];
  for (const wt of list) {
    const v = runVerify(home, wt, env);
    if (v.error) notes.push(`dodd verify: ${wt}: ${v.error}; not blocking`);
    else if (v.result) {
      const note = pinNote(v.result);
      if (note) notes.push(note);
      if (!v.result.skipped && !v.result.ok) failures.push(v.result);
    }
  }
  let output: StopOutput | null = null;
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
