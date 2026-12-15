#!/usr/bin/env node
// Development launcher for the pack's `wt` command, run from source:
//   DODD_CORE_ROOT=<core> node bin/wt.mjs <command> ...
// The installed command is the bundle, dist/wt.mjs (scripts/build.mjs).
import "../src/core-tsx.mjs";

await import("../src/entry.ts");
