// The pack's `wt` command (dist/wt.mjs; the manifest's `command` contribution).
// The engine CLI (cli.ts, copied from the core) plus two subcommands:
//
//   wt scan [--home <ws>] [--no-pr] [--json]   write the dashboard's scan file
//   wt hook-stop                                 the Stop hook: verify --quick the
//                                                session's changed worktrees
//   wt hook-verify [--home <ws>] <path>          what the Stop hook runs per worktree: verify --quick
//                                                --if-changed --json with only the owner-approved commands
//   wt checks [--observe] [--json] [--home <ws>] every profiled repo's resolved commands, and with
//                                                --observe record them for the Review page (core 0.52)
//
// The core runs it with DODD_CORE_ROOT set (dodd wt, the Stop hook shim); the
// bundle registers the core's tsx before anything loads (scripts/build.mjs).
// hook-stop loads src/verify-hook.mjs as its own file rather than bundling it:
// that module runs its own main() when it is the started script.

import { main as cli } from "./cli.ts";
import { runScan } from "./scan.ts";
import { checksOf } from "./pin.ts";
import { verify } from "./verify.ts";
import { context } from "./wt.ts";

const EXTRA_HELP = `
  wt scan [--home <ws>] [--no-pr] [--json]   write the dashboard scan (<state>/packs/worktree-monitoring/scan.json)
  wt hook-stop                               the Stop hook (reads the hook JSON on stdin); used by the core's hook
  wt hook-verify [--home <ws>] <path>        the hook's verify: quick, if changed, only the approved commands (JSON)
  wt checks [--observe] [--json] [--home <ws>]   each repo's resolved commands and whether they match the approved list; --observe records them for Review`;

/** The hook payload: stdin until it closes, or what arrived within 2 s (as the core hook it replaces). */
function readStdin(ms = 2000): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise<string>((resolve) => {
    let data = "";
    const done = () => resolve(data);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", done);
    process.stdin.on("error", done);
    setTimeout(done, ms).unref();
  }).finally(() => process.stdin.destroy());
}

function option(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export async function main(argv: string[], out = (s: string) => console.log(s), err = (s: string) => console.error(s)): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "scan") {
    try {
      const { file, scan } = runScan({ home: option(rest, "--home"), noPr: rest.includes("--no-pr") });
      if (rest.includes("--json")) out(JSON.stringify(scan));
      else out(scan.error ? `wt scan: ${scan.error}; wrote ${file}` : `wt scan: ${scan.rows.length} worktree${scan.rows.length === 1 ? "" : "s"}; wrote ${file}`);
      if (!rest.includes("--json") && scan.skipped?.length) {
        out(`skipped ${scan.skipped.length}: ${scan.skipped.map(s => `${s.name} (${s.reason})`).join(", ")}`);
      }
      return scan.error ? 1 : 0;
    } catch (e) {
      err(`wt scan: ${(e as Error).message}`);
      return 1;
    }
  }
  if (cmd === "checks") {
    try {
      const c = context({ home: option(rest, "--home") });
      const rows = checksOf(c.home, c.profiles.repos, { observe: rest.includes("--observe") });
      if (rest.includes("--json")) out(JSON.stringify(rows));
      else if (!rows.length) out("wt checks: no profiled repos");
      else for (const r of rows) out(`${r.key}: ${r.state}${r.recorded ? " (recorded for Review)" : ""}; ${r.commands.length} command${r.commands.length === 1 ? "" : "s"}`);
      return 0;
    } catch (e) {
      err(`wt checks: ${(e as Error).message}`);
      return 1;
    }
  }
  if (cmd === "hook-verify") {
    // The Stop hook's own verify. Exit codes follow `wt verify`: 2 for "not a profiled worktree".
    try {
      const target = rest.filter((a, i) => !a.startsWith("--") && rest[i - 1] !== "--home").at(-1);
      const r = verify({ path: target, mode: "quick", ifChanged: true, pinned: true }, { home: option(rest, "--home") });
      const { markdown: _md, ...data } = r;
      out(JSON.stringify(data, null, 2));
      return r.ok ? 0 : 1;
    } catch (e) {
      err(`wt hook-verify: ${(e as Error).message}`);
      return 2;
    }
  }
  if (cmd === "hook-stop") {
    // Fail open: a problem in the hook never blocks the session.
    if (process.env.DODD_VERIFY_ON_STOP === "0") return 0;
    let input: unknown;
    try {
      input = JSON.parse((await readStdin()) || "{}");
    } catch (e) {
      err(`dodd verify-hook: unreadable hook input, allowed (${(e as Error).message})`);
      return 0;
    }
    try {
      const hookUrl = new URL("../src/verify-hook.mjs", import.meta.url).href;
      const hook = (await import(hookUrl)) as { decide: (input: unknown, env: NodeJS.ProcessEnv) => unknown };
      const decision = hook.decide(input, process.env);
      if (decision) process.stdout.write(JSON.stringify(decision));
    } catch (e) {
      err(`dodd verify-hook: ${(e as Error).message}; allowed`);
    }
    return 0;
  }
  const code = await cli(argv, out, err);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") out(EXTRA_HELP);
  return code;
}

process.exitCode = await main(process.argv.slice(2));
