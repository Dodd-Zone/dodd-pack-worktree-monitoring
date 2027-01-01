#!/usr/bin/env node
// Build and test entry for the pack. Each action needs a compatible Dodd core
// checkout with its dependencies installed: --core <path>, or DODD_CORE_ROOT.
//
//   node scripts/build.mjs typecheck   tsc over src/, core types through `paths`
//   node scripts/build.mjs selftest    build, then every pack self-test, core reached at runtime
//                                      (--part 1/2: every second one, --part 2/2: the others)
//   node scripts/build.mjs build       esbuild: dist/wt.mjs (the `wt` command), dist/index.mjs
//                                      (the engine API, for the jobs), dist/provider.cjs (the
//                                      dashboard provider) and dist/windows/ (the removal helper)
//
// Core is never bundled. src/core.ts loads it at run time from DODD_CORE_ROOT
// (see the comment there); for typecheck, @dodd/core-lib and @dodd/tasks map to
// the core's sources and declaration files. Each ESM bundle starts with
// src/core-tsx.mjs, which registers the core's tsx before the engine loads core
// modules. The provider loads no core module.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const { values, positionals: [action] } = parseArgs({ options: { core: { type: "string" }, part: { type: "string", default: "1/1" } }, allowPositionals: true });
const coreArg = values.core ?? process.env.DODD_CORE_ROOT?.trim();
if (!coreArg) throw new Error("Pass --core <path to a compatible Dodd core checkout with dependencies installed>, or set DODD_CORE_ROOT.");
const core = path.resolve(coreArg);
const env = { ...process.env, DODD_CORE_ROOT: core };

// The pack's self-tests, the longest first: they run side by side, so a long one must not start last.
const SELFTESTS = [
  ["tsx", "src/cleanup.selftest.ts"],
  ["tsx", "src/land.selftest.ts"],
  ["tsx", "src/gaps.selftest.ts"],
  ["tsx", "src/keep.selftest.ts"],
  ["tsx", "src/residual.selftest.ts", "3"],
  ["tsx", "src/residual.selftest.ts", "2"],
  ["tsx", "src/mask.selftest.ts"],
  ["tsx", "src/worktrees.selftest.ts"],
  ["tsx", "scripts/mcp-mutations.selftest.mjs"],
  ["tsx", "src/selftest.ts"],
  ["tsx", "src/linked-paths.selftest.ts"],
  ["tsx", "src/links.selftest.ts"],
  ["tsx", "src/residual.selftest.ts", "1"],
  ["tsx", "src/verify.selftest.ts"],
  ["tsx", "src/verify-hook.selftest.mjs"],
  ["tsx", "src/review.selftest.ts"],
  ["tsx", "scripts/mcp-tools.selftest.mjs"],
  ["tsx", "src/gh-account.selftest.ts"],
  ["node", "scripts/command.selftest.mjs"],
  ["node", "modules/worktrees/remote-heads.selftest.mjs"],
  ["node", "modules/worktrees/selftest.mjs"],
  ["tsx", "src/pin.selftest.ts"],
  ["tsx", "src/task-keys.selftest.ts"],
  ["tsx", "src/first-scan.selftest.ts"],
  ["tsx", "src/options.selftest.ts"],
  ["tsx", "scripts/job-config.selftest.mjs"],
  ["node", "scripts/contract.selftest.mjs"],
  ["node", "scripts/program-path.selftest.mjs"],
];

if (action === "typecheck") {
  const paths = {};
  for (const name of ["core-lib", "tasks"]) {
    const dir = path.join(core, "packages", name);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    for (const [subpath, entry] of Object.entries(manifest.exports)) {
      const source = path.join(dir, entry);
      const declaration = source.replace(/\.mjs$/, ".d.mts");
      paths[manifest.name + subpath.slice(1)] = [source !== declaration && fs.existsSync(declaration) ? declaration : source];
    }
  }
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "wt-pack-typecheck-"));
  try {
    const config = path.join(temporary, "tsconfig.json");
    fs.writeFileSync(config, JSON.stringify({
      extends: path.join(root, "tsconfig.json"),
      compilerOptions: { paths, typeRoots: [path.join(root, "node_modules", "@types")] },
    }));
    execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", config], { stdio: "inherit", cwd: root });
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
} else if (action === "selftest") {
  // The hook, the jobs and the command test run the bundles.
  const built = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "build"], { cwd: root, env, stdio: "inherit" });
  if (built.status !== 0) process.exit(1);
  const [, part, parts] = (/^([12])\/([12])$/.exec(values.part) ?? []).map(Number);
  if (!(part <= parts)) throw new Error(`--part must be 1/2 or 2/2, not ${values.part}`);
  const failed = [];
  const mine = SELFTESTS.filter((_, i) => i % parts === part - 1);
  const queue = [...mine];
  // Each file prints when it ends, so the output of two never mixes.
  const run = ([runner, file, ...args]) => new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [...(runner === "tsx" ? ["--import", "tsx"] : []), file, ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    const output = [];
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => output.push(chunk));
    child.on("close", (code, signal) => {
      process.stdout.write(`\n== ${[file, ...args].join(" ")} (${((Date.now() - started) / 1000).toFixed(1)} s)\n${Buffer.concat(output)}`);
      if (code !== 0) failed.push(`${[file, ...args].join(" ")} (exit ${code ?? signal})`);
      resolve();
    });
  });
  await Promise.all(Array.from({ length: Math.min(4, os.availableParallelism()) }, async () => {
    while (queue.length) await run(queue.shift());
  }));
  if (failed.length) {
    console.error(`\nFailed: ${failed.join(", ")}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::error title=Self-tests::Failed: ${failed.join(", ")}`); // on the run's first page
    process.exit(1);
  }
  console.log(`\n${mine.length} of ${SELFTESTS.length} self-tests ran, all passed.`);
} else if (action === "build") {
  const { build } = await import("esbuild");
  const common = {
    absWorkingDir: root,
    bundle: true,
    platform: "node",
    target: "node24",
    // Core stays outside the bundles: src/core.ts only names its types and loads
    // it from DODD_CORE_ROOT at run time.
    external: ["@dodd/*"],
    // Keep any license comment a bundled dependency carries (yaml and zod carry none today).
    legalComments: "eof",
  };
  // wt.mjs and index.mjs include yaml (ISC) and zod (MIT), whose licenses require their notices
  // to travel with copies: a pointer in each file, and the texts in dist/THIRD_PARTY_NOTICES.md.
  // provider.cjs bundles neither, so it gets no pointer.
  const notice = "/*! Bundles yaml (ISC) and zod (MIT). Notices: THIRD_PARTY_NOTICES.md */\n";
  const coreTsx = fs.readFileSync(path.join(root, "src", "core-tsx.mjs"), "utf8");
  await build({
    ...common,
    entryPoints: { wt: "src/entry.ts", index: "src/index.ts", mcp: "src/mcp.ts" },
    outdir: "dist",
    outExtension: { ".js": ".mjs" },
    format: "esm",
    banner: { js: `${notice}import { createRequire as createBundleRequire } from "node:module"; const require = createBundleRequire(import.meta.url);
${coreTsx}` },
  });
  await build({ ...common, entryPoints: ["src/provider.ts"], outfile: "dist/provider.cjs", format: "cjs" });
  // residual.ts finds its Windows helper next to its own file.
  fs.cpSync(path.join(root, "src", "windows"), path.join(root, "dist", "windows"), { recursive: true });
  fs.copyFileSync(path.join(root, "THIRD_PARTY_NOTICES.md"), path.join(root, "dist", "THIRD_PARTY_NOTICES.md"));
  console.log("Built dist/wt.mjs, dist/index.mjs, dist/mcp.mjs, dist/provider.cjs, dist/windows/ and dist/THIRD_PARTY_NOTICES.md.");
} else {
  throw new Error(`Unknown action '${action ?? ""}'. Use typecheck, selftest or build.`);
}
