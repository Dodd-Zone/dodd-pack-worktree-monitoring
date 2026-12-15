#!/usr/bin/env node
// Exercise the installed pack job against a local Git remote and a temporary workspace.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const core = process.env.DODD_CORE_ROOT;
if (!core) throw new Error("Set DODD_CORE_ROOT to a core checkout.");
const { readHeads, readNotices } = await import(pathToFileURL(path.join(core, "packages/core-lib/src/notices.mjs")).href);
const job = fileURLToPath(new URL("./jobs/remote-heads/watch.mjs", import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "remote-heads-test-"));
const env = { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.com", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim();
try {
  const bare = path.join(tmp, "origin.git");
  git(tmp, "init", "-q", "--bare", "-b", "stage", bare);
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "stage");
  git(repo, "remote", "add", "origin", bare);
  const commit = (name) => {
    fs.writeFileSync(path.join(repo, name), name);
    git(repo, "add", name);
    git(repo, "commit", "-q", "-m", name);
    git(repo, "push", "-q", "origin", "HEAD:stage");
    return git(repo, "rev-parse", "HEAD");
  };
  const first = commit("one");
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(path.join(ws, "content"), { recursive: true });
  fs.mkdirSync(path.join(ws, "profiles"));
  fs.writeFileSync(path.join(ws, "profiles", "P.yaml"), `repos:\n  - name: x\n    base: ${JSON.stringify(repo)}\n    remote: o/x\n    baseRef: origin/stage\n  - name: y\n    base: ${JSON.stringify(repo)}\n    remote: o/y\n`);
  const run = () => {
    const result = spawnSync(process.execPath, [job], { encoding: "utf8", env: { ...env, DODD_HOME: ws, DODD_WORKSPACE_ROOT: ws, DODD_CORE_ROOT: core }, timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1\/1 repo\(s\) checked/);
  };
  const state = path.join(ws, ".dodd");
  run();
  assert.equal(readHeads(state).heads["o/x#stage"].sha, first);
  assert.equal(readNotices(state).length, 0);
  const second = commit("two");
  run();
  let moved = readNotices(state).filter(n => n.kind === "stage.moved");
  assert.equal(moved.length, 1);
  assert.equal(moved[0].data.to, second);
  assert.equal(moved[0].by, "job:remote-heads");
  run();
  moved = readNotices(state).filter(n => n.kind === "stage.moved");
  assert.equal(moved.length, 1);
  console.log("remote-heads: first observation, movement and deduplication passed");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
