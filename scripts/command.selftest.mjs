#!/usr/bin/env node
// Self-test for the built `wt` command (dist/wt.mjs) as an installed pack runs it:
// a copy of the files the manifest ships, with no node_modules beside it, so tsx
// must come from the core (review finding: tsx is a dev dependency of the pack).
//   DODD_CORE_ROOT=<core> node scripts/command.selftest.mjs   (after scripts/build.mjs build)

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACK = fileURLToPath(new URL("..", import.meta.url));
const CORE = process.env.DODD_CORE_ROOT?.trim();
if (!CORE) throw new Error("Set DODD_CORE_ROOT to a Dodd core checkout.");
let pass = 0;
let total = 0;
function check(name, cond, detail = "") {
  total++;
  if (cond) pass++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${detail && !cond ? `  (${String(detail).slice(0, 500)})` : ""}`);
}

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wt-command-")));
try {
  // The installed layout: the bundle and the hook files, no node_modules.
  const pack = path.join(tmp, "pack");
  for (const rel of ["dist", "src/verify-hook.mjs", "src/is-main.mjs"]) fs.cpSync(path.join(PACK, rel), path.join(pack, rel), { recursive: true });
  const wt = path.join(pack, "dist", "wt.mjs");
  const base = { ...process.env };
  delete base.DODD_HOME;
  delete base.JARVIS_HOME;
  const run = (args, env, input) => spawnSync(process.execPath, [wt, ...args], { env, input, encoding: "utf8", cwd: tmp, windowsHide: true });

  const help = run(["help"], { ...base, DODD_CORE_ROOT: CORE });
  check("installed bundle runs with the core's tsx (no pack node_modules)", help.status === 0 && /wt scan/.test(help.stdout) && /wt create/.test(help.stdout), `${help.status} ${help.stderr}`);

  const noCore = { ...base };
  delete noCore.DODD_CORE_ROOT;
  const bare = run(["help"], noCore);
  check("without DODD_CORE_ROOT it says so", bare.status !== 0 && /Set DODD_CORE_ROOT/.test(bare.stderr), `${bare.status} ${bare.stderr}`);

  const ws = path.join(tmp, "ws");
  fs.mkdirSync(ws);
  const scan = run(["scan", "--home", ws], { ...base, DODD_CORE_ROOT: CORE });
  const file = path.join(ws, ".dodd", "packs", "worktree-monitoring", "scan.json");
  const written = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  check("scan without profiles records why and exits 1", scan.status === 1 && written?.version === 1 && written.rows.length === 0 && typeof written.error === "string", `${scan.status} ${scan.stderr} ${JSON.stringify(written)}`);

  // A mounted volume has system folders beside real repo folders. Put a child in
  // each so even a readable system folder would produce a spurious unknown row.
  const root = path.join(tmp, "volume");
  fs.mkdirSync(path.join(ws, "profiles"));
  fs.writeFileSync(path.join(ws, "profiles", "_defaults.yaml"), `wtRoot: ${JSON.stringify(root)}\n`);
  for (const name of ["system VOLUME Information", "$Recycle.Bin", "_DevDrive-Check", "app"]) {
    fs.mkdirSync(path.join(root, name, "work"), { recursive: true });
  }
  const scanArgs = ["scan", "--home", ws, "--no-pr", "--json"];
  const onlyApp = (r) => {
    const result = JSON.parse(fs.readFileSync(file, "utf8"));
    return r.status === 0 && !result.error && result.rows.length === 1 && result.rows[0].path === path.join(root, "app", "work");
  };
  const volume = run(scanArgs, base);
  check("scan ignores volume folders case-insensitively", onlyApp(volume), volume.stdout);
  const summary = run(scanArgs.slice(0, -1), base);
  check("scan reports skipped count and names in text", /skipped 3/.test(summary.stdout) && summary.stdout.includes("$Recycle.Bin"), summary.stdout);
  const nested = path.join(root, "app", "_DevDrive-Check");
  fs.mkdirSync(nested);
  const nestedScan = run(scanArgs, base);
  check("reserved names below a repo are ordinary worktrees", JSON.parse(nestedScan.stdout).rows.some(r => r.path === nested));
  fs.rmdirSync(nested);

  // Inject errors in the child only, independent of the runner's ACLs.
  const blocked = path.join(root, "blocked");
  fs.mkdirSync(blocked);
  const preload = path.join(tmp, "deny.cjs");
  fs.writeFileSync(preload, `
    const fs = require("node:fs");
    const method = process.env.DENY_METHOD;
    const read = fs[method];
    fs[method] = (dir, ...args) => {
      if (dir === process.env.DENY_DIR && process.env.DENY_CODE === "ALIASES") {
        return read(dir, ...args).map(d => ["app", "blocked"].includes(d.name) ? d : { name: d.name + ". ", isDirectory: () => true });
      }
      if (dir === process.env.DENY_DIR) throw Object.assign(new Error("scan fault"), { code: process.env.DENY_CODE });
      return read(dir, ...args);
    };
  `);
  const fault = (dir, code, method = "readdirSync") => spawnSync(process.execPath, ["--require", preload, wt, ...scanArgs], {
    env: { ...base, DENY_DIR: dir, DENY_CODE: code, DENY_METHOD: method }, encoding: "utf8", cwd: tmp, windowsHide: true,
  });
  if (process.platform === "win32") {
    const aliases = fault(root, "ALIASES");
    check("Windows trailing dots and spaces cannot bypass the root exclusions", onlyApp(aliases) && JSON.parse(aliases.stdout).skippedCount === 3, aliases.stdout);
  }
  for (const code of ["EPERM", "EACCES"]) {
    const denied = fault(blocked, code);
    check(`scan still writes the readable sibling after ${code}`, onlyApp(denied), denied.stdout);
  }
  const child = path.join(blocked, "private");
  fs.mkdirSync(child);
  const deniedStat = fault(child, "EACCES", "statSync");
  check("a denied stat skips only that unknown worktree", onlyApp(deniedStat), deniedStat.stdout);
  for (const [dir, code] of [[root, "EPERM"], [blocked, "EIO"]]) {
    const failed = fault(dir, code);
    const last = JSON.parse(fs.readFileSync(file, "utf8"));
    check(`scan retains the last good rows on ${code} at ${path.basename(dir)}`, failed.status === 1 && last.error === "scan fault" && last.rows.length === 1, failed.stdout);
  }

  // Git knows this checkout but the pack has no creation record for it.
  const repo = path.join(tmp, "repo");
  const registered = path.join(root, "app", "registered");
  const git = (...args) => {
    const r = spawnSync("git", args, { env: base, cwd: tmp, encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  git("init", "-b", "main", repo);
  git("-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "initial");
  git("-C", repo, "worktree", "add", "-b", "feat/registered", registered);
  fs.writeFileSync(path.join(ws, "profiles", "AA.yaml"), JSON.stringify({ repos: [{ name: "app", base: repo, remote: "owner/app" }] }));
  const normal = run(scanArgs, base);
  check("fixture includes the Git-listed checkout", normal.status === 0 && JSON.parse(normal.stdout).rows.some(r => r.kind === "wt" && r.path === registered), normal.stdout);
  for (const code of ["EPERM", "EACCES", "EIO"]) {
    const result = fault(registered, code, "statSync");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    if (code === "EIO") {
      check("unexpected registered checkout errors fail the scan", result.status === 1 && saved.error === "scan fault", result.stdout);
    } else {
      check(`registered ${code} skips only that row and records its name and reason`,
        result.status === 0 && saved.rows.length === 2 && saved.rows.every(r => r.path !== registered) &&
        saved.skippedCount === 4 && saved.skipped.some(s => s.name === "registered" && s.reason === code), result.stdout);
    }
  }

  const hookInput = JSON.stringify({ session_id: "s", cwd: ws, stop_hook_active: false, hook_event_name: "Stop" });
  const hook = run(["hook-stop"], { ...base, DODD_CORE_ROOT: CORE }, hookInput);
  check("hook-stop with nothing to verify allows the stop silently", hook.status === 0 && hook.stdout === "", `${hook.status} ${hook.stdout} ${hook.stderr}`);
  const junk = run(["hook-stop"], { ...base, DODD_CORE_ROOT: CORE }, "not json");
  check("hook-stop with unreadable input allows the stop", junk.status === 0 && /unreadable hook input, allowed/.test(junk.stderr), `${junk.status} ${junk.stderr}`);
  // A caller that never closes stdin: the hook gives up reading after 2 s, as the core hook it replaces.
  const started = Date.now();
  const open = spawn(process.execPath, [wt, "hook-stop"], { env: { ...base, DODD_CORE_ROOT: CORE }, cwd: tmp, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  open.stdin.write(hookInput.slice(0, 20));
  const openCode = await new Promise((resolve) => {
    const kill = setTimeout(() => { open.kill(); resolve("killed"); }, 15_000);
    open.on("exit", (code) => { clearTimeout(kill); resolve(code); });
  });
  const took = Date.now() - started;
  check("hook-stop with stdin never closed ends on its own within seconds, allowing the stop", openCode === 0 && took < 10_000, `${openCode} after ${took} ms`);
  const hookNoCore = run(["hook-stop"], noCore, hookInput);
  check("hook-stop without DODD_CORE_ROOT never blocks (exit is not 2)", hookNoCore.status !== 2 && /Set DODD_CORE_ROOT/.test(hookNoCore.stderr), `${hookNoCore.status} ${hookNoCore.stderr}`);

  // The hook spawns the bundle for `wt verify`; DODD_CORE_ROOT must reach it (review finding 4).
  const src = fs.readFileSync(path.join(pack, "src", "verify-hook.mjs"), "utf8");
  check("the hook's verify call runs this pack's bundle", /const WT_BIN = path\.resolve\(HERE, "\.\.", "dist", "wt\.mjs"\);/.test(src));
  check("…with the hook's own environment (so DODD_CORE_ROOT passes through)", /\[WT_BIN, "hook-verify"[^\]]*\], \{\s*env: \{ \.\.\.env, DODD_HOME: home \}/.test(src));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
