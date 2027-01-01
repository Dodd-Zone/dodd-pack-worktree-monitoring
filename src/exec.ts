// Process helpers for wt: git always runs as `git -C <dir>`, never through a cd.
import { spawnSync } from "node:child_process";
import { ghEnvFor } from "./core.ts";
import { maskText } from "./mask.ts";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}): RunResult {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    input: opts.input,
    env: opts.env ?? process.env,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) return { code: 127, stdout: "", stderr: r.error.message };
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

export function git(dir: string, args: string[], env?: NodeJS.ProcessEnv, input?: string): RunResult {
  return run("git", ["-C", dir, ...args], { env, input });
}

/**
 * `git status`, which leaves out what it may not read, says so on stderr only and still exits 0. `denied` is that
 * line, masked. Git speaks English here (LC_ALL), so that its words can be recognized.
 */
export function gitStatus(dir: string, args: string[], env: NodeJS.ProcessEnv = process.env): { out: string | null; denied?: string } {
  const r = git(dir, args, { ...env, LC_ALL: "C" });
  const line = r.stderr.split(/\r?\n/).find((l) => /permission denied|access is denied|not permitted|could not open|cannot open|failed to open|unable to (?:access|open|read)/i.test(l));
  if (line) return { out: null, denied: maskText(line).replace(/^(?:warning|error|fatal): /, "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 200) };
  return { out: r.code === 0 ? r.stdout : null };
}

/** git output, trimmed, or null on a non-zero exit. */
export function gitOut(dir: string, args: string[], env?: NodeJS.ProcessEnv): string | null {
  const r = git(dir, args, env);
  return r.code === 0 ? r.stdout.trim() : null;
}

/**
 * A command line from a profile (setup, verify), through the platform shell:
 * cmd.exe on Windows, /bin/sh elsewhere. So a profile writes %VAR% on Windows.
 * There `build.cmd` without `.\` may name a file in the worktree, so what src/core-tsx.mjs set does not reach it.
 */
export function runShell(command: string, cwd: string, env?: NodeJS.ProcessEnv): RunResult {
  const own = { ...(env ?? process.env) };
  if (own.NoDefaultCurrentDirectoryInExePath === "dodd-wt") delete own.NoDefaultCurrentDirectoryInExePath;
  const r = spawnSync(command, {
    cwd,
    env: own,
    shell: true,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) return { code: 127, stdout: "", stderr: r.error.message };
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** The last lines of a command's output, masked before the cut so no part of a masked value stays. */
export function tail(text: string, lines = 40): string {
  return maskText(text).trimEnd().split(/\r?\n/).slice(-lines).join("\n");
}

const userTokens = new Map<string, string>();

/** Whether gh is switched off (DODD_WT_GH=off|0). */
export function ghDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const s = env.DODD_WT_GH?.trim();
  return s === "off" || s === "0";
}

/**
 * The token of a signed-in gh account (`gh auth token --user <user>`), cached per
 * process, never logged. Throws with a plain message when gh has no such account.
 */
export function ghTokenFor(user: string, env: NodeJS.ProcessEnv = process.env): string {
  const cached = userTokens.get(user);
  if (cached) return cached;
  const setting = env.DODD_WT_GH?.trim();
  const args = ["auth", "token", "--user", user];
  const base = { ...env };
  delete base.GH_TOKEN;
  delete base.GITHUB_TOKEN;
  const r = setting && /\.(m?js|cjs)$/.test(setting) ? run(process.execPath, [setting, ...args], { env: base }) : run(setting || "gh", args, { env: base });
  const token = r.code === 0 ? r.stdout.trim() : "";
  if (!token) {
    const why = r.code === 127 ? "gh is not installed" : maskText(r.stderr || "no token").trim().split(/\r?\n/)[0];
    throw new Error(`gh has no token for account "${user}" (${why}). Sign it in with: gh auth login (then check gh auth status), or change ghUser in the profile.`);
  }
  userTokens.set(user, token);
  return token;
}

/** Forget cached account tokens (tests). */
export function resetUserTokens(): void {
  userTokens.clear();
}

/**
 * gh, routed per owner by DODD_GH_ACCOUNTS (core-lib). DODD_WT_GH=off disables
 * it; DODD_WT_GH=<file.mjs> runs that script with node instead (self-tests).
 * Returns null when gh is disabled or not installed.
 */
export function gh(args: string[], env: NodeJS.ProcessEnv = process.env, cwd?: string): RunResult | null {
  const setting = env.DODD_WT_GH?.trim();
  if (setting === "off" || setting === "0") return null;
  const routed = ghEnvFor(args, env);
  const r = setting && /\.(m?js|cjs)$/.test(setting)
    ? run(process.execPath, [setting, ...args], { env: routed, cwd })
    : run(setting || "gh", args, { env: routed, cwd });
  if (r.code === 127) return null;
  return r;
}
