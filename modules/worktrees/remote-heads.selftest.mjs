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
  fs.writeFileSync(path.join(ws, "profiles", "_defaults.yaml"), `wtRoot: ${JSON.stringify(path.join(tmp, "wt"))}\n`);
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

  // The current layout: a version 1 project.yaml, its clone and the defaults in .dodd/machine.yaml.
  const workspace = (name, files) => {
    const root = path.join(tmp, name);
    fs.mkdirSync(path.join(root, "content"), { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    return root;
  };
  const exec = (root) => spawnSync(process.execPath, [job], { encoding: "utf8", env: { ...env, DODD_HOME: root, DODD_WORKSPACE_ROOT: root, DODD_CORE_ROOT: core }, timeout: 60000 });
  const manifest = "version: 1\nkey: APP\nname: Sample\nrepos:\n  - id: app\n    remote: example/app\n";
  const optedIn = `${manifest}    packs:\n      worktrees:\n        baseRef: origin/stage\n  - id: unbound\n    remote: example/unbound\n    packs:\n      worktrees: {}\n`;
  const current = workspace("current", {
    "content/projects/sample/project.yaml": optedIn,
    ".dodd/machine.yaml": `version: 1\nprojects:\n  APP:\n    repos:\n      app:\n        base: ${JSON.stringify(repo)}\npacks:\n  worktrees:\n    wtRoot: ${JSON.stringify(path.join(tmp, "wt"))}\n`,
  });
  let result = exec(current);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1\/1 repo\(s\) checked/);
  assert.match(result.stdout, /APP\/unbound has no local clone binding/);
  assert.equal(readHeads(path.join(current, ".dodd")).heads["example/app#stage"].sha, second);

  // One bad file is named with its reason, the other repos are still watched, and the run fails.
  const good = `project: APP\nrepos:\n  - name: x\n    base: ${JSON.stringify(repo)}\n    remote: o/x\n    baseRef: origin/stage\n`;
  const wtRoot = `wtRoot: ${JSON.stringify(path.join(tmp, "wt"))}\n`;
  const file = "content/projects/sample/project.yaml";
  const noStack = (text) => assert.doesNotMatch(text, /\n\s+at /);
  const broken = [
    ["bad-yaml", file, "project: APP\nrepos: [\n", /project\.yaml: not valid YAML \(.*line \d/],
    ["bad-field", file, "version: 1\nkey: APP\n", /project\.yaml:\n\s+name: /],
    ["bad-folder", "content/projects/Sample/project.yaml", manifest, /the folder name "Sample" must be lower-case/],
    ["too-large", file, `# ${"a".repeat(300_000)}\n`, /project\.yaml: too large/],
    ["bad-profile", "profiles/BAD.yaml", "repos: [\n", /BAD\.yaml: not valid YAML/],
  ];
  const good2 = (name, extra) => workspace(name, { "content/projects/good/project.yaml": good, "content/projects/_defaults.yaml": wtRoot, ...extra });
  let before = second;
  for (const [name, at, text, message] of broken) {
    const root = good2(name, { [at]: text });
    result = exec(root);
    assert.equal(result.status, 1, `${name}: ${result.stdout}`);
    assert.match(result.stderr, message);
    noStack(result.stderr);
    assert.match(result.stdout, /1\/1 repo\(s\) checked/, name);
  }
  // The notice is written although the run fails.
  const partly = good2("partly", { [file]: "repos: [\n" });
  assert.equal(exec(partly).status, 1);
  const third = commit("three");
  assert.equal(exec(partly).status, 1);
  assert.equal(readNotices(path.join(partly, ".dodd")).filter((n) => n.kind === "stage.moved" && n.data.to === third && n.data.from === before).length, 1);

  // Two project files with one key: the core refuses all projects, the job names the second file and watches the others.
  const machineFile = fs.readFileSync(path.join(current, ".dodd/machine.yaml"), "utf8");
  const goodToo = good.replace("APP", "GOOD").replace("o/x", "o/good");
  const twice = {
    "content/projects/sample/project.yaml": optedIn,
    "content/projects/sample-copy/project.yaml": optedIn,
    "content/projects/good/project.yaml": goodToo,
    ".dodd/machine.yaml": machineFile,
  };
  const other = optedIn.replace("key: APP", "key: OTHER");
  // [name, more files, what is said about them]. What the core accepts or refuses in one file stays so here.
  for (const [name, extra, message] of [
    ["same-key", {}, /sample-copy\/project\.yaml: project key APP is also used in content\/projects\/sample\/project\.yaml/],
    ["same-key-field", { "content/projects/zz/project.yaml": "version: 1\nkey: OTHER\n" }, /zz\/project\.yaml:\n\s+name: /],
    ["same-key-size", { "content/projects/zz/project.yaml": `${other}# ${"a".repeat(256 * 1024)}\n` }, /zz\/project\.yaml: too large/],
    ["same-key-alias", { "content/projects/zz/project.yaml": `${other}custom:\n  a: &a one\n  b: *a\n` }, /zz\/project\.yaml: not valid YAML \(aliases/],
    ["same-key-bytes", { "content/projects/zz/project.yaml": Buffer.concat([Buffer.from(`${other}# `), Buffer.from([0xff, 0x0a])]) }, /zz\/project\.yaml: cannot be read \(not UTF-8\)/],
    ["same-key-folder", { "content/projects/Zz/project.yaml": other }, /the folder name "Zz" must be lower-case/],
    ["same-key-no-file", { "content/projects/zz/project.yaml/inside": "" }, /zz\/project\.yaml: cannot be read \(not a regular file\)/],
    ["same-key-skipped", { "content/projects/_zz/project.yaml": "broken: [", "content/projects/empty/README.md": "" }, /sample-copy/],
  ]) {
    result = exec(workspace(name, { ...twice, ...extra }));
    assert.equal(result.status, 1, `${name}: ${result.stdout}`);
    assert.match(result.stderr, message, name);
    assert.equal(/zz\/project/i.test(result.stderr), !["same-key", "same-key-skipped"].includes(name), name);
    assert.match(result.stdout, /2\/2 repo\(s\) checked/, name);
    noStack(result.stderr);
  }

  // Worktrees set up in the machine registry, and the projects refused because of a link: said, not silent.
  const linkedCurrent = workspace("linked-current", { "content/projects/sample/project.yaml": optedIn, ".dodd/machine.yaml": machineFile });
  fs.renameSync(path.join(linkedCurrent, "content"), path.join(tmp, "linked-current-content"));
  fs.symlinkSync(path.join(tmp, "linked-current-content"), path.join(linkedCurrent, "content"), process.platform === "win32" ? "junction" : "dir");
  result = exec(linkedCurrent);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /content\/projects: cannot be read \(a symbolic link in the path\)/);

  // Problems in a profile are reported without the text of the file.
  result = exec(good2("quiet", {
    "profiles/BAD.yaml": "repos:\n  - name: !made-up private-value\n    ? [private-value]\n    : 1\n",
    "content/tasks/settings.yaml": "projects:\n  - key: APP\n    note: !made-up private-value\n",
  }));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /BAD\.yaml/);
  assert.doesNotMatch(result.stdout + result.stderr, /private-value/);

  // A named pipe in place of a project file does not hold the job.
  if (process.platform !== "win32") {
    const root = good2("pipe", { "content/projects/sample/README.md": "" });
    execFileSync("mkfifo", [path.join(root, file)]);
    result = exec(root);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /project\.yaml: cannot be read \(not a regular file\)/);
    assert.match(result.stdout, /1\/1 repo\(s\) checked/);
  }

  // The private machine registry: its path and field names, never a value.
  for (const [name, text, message] of [
    ["machine-field", "version: 1\nprojects:\n  APP:\n    repos:\n      app:\n        base: private-value\n        extraField: private-value\n", /\.dodd\/machine\.yaml: not a valid machine registry; check .*projects\.APP\.repos\.app\.base.*extraField/],
    ["machine-yaml", "version: 1\nprivate-value: [\n", /\.dodd\/machine\.yaml: not valid YAML \(line \d+\)/],
  ]) {
    result = exec(workspace(name, { "content/projects/sample/project.yaml": optedIn, ".dodd/machine.yaml": text }));
    assert.equal(result.status, 1, `${name}: ${result.stdout}`);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stdout + result.stderr, /private-value/);
  }

  // A missing wtRoot does not stop the job; invalid defaults leave the repos with their own baseRef.
  const ownAndInherited = `${good}  - name: y\n    base: ${JSON.stringify(repo)}\n    remote: o/y\n`;
  result = exec(workspace("no-wtroot", { "content/projects/good/project.yaml": ownAndInherited, "content/projects/_defaults.yaml": "baseRef: origin/stage\n" }));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /2\/2 repo\(s\) checked/);
  result = exec(workspace("bad-defaults", { "content/projects/good/project.yaml": ownAndInherited, "content/projects/_defaults.yaml": "wtRoot: relative\nbaseRef: origin/stage\n" }));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /wtRoot must be an absolute path/);
  assert.match(result.stdout, /1\/1 repo\(s\) checked/);

  // Opted in, but no machine file yet: the hint, not a failure.
  result = exec(workspace("unbound", { [file]: optedIn }));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /APP\/app has no local clone binding/);

  // Where nothing uses Worktrees, a broken project file is named and the run succeeds.
  result = exec(workspace("unused-broken", { [file]: "version: 1\nkey: APP\n" }));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /project\.yaml:\n\s+name: /);
  assert.match(result.stdout, /nothing to watch/);

  // A workspace that never set up Worktrees stays quiet, also with a linked content folder.
  const linked = workspace("linked", {});
  fs.renameSync(path.join(linked, "content"), path.join(tmp, "linked-content"));
  fs.symlinkSync(path.join(tmp, "linked-content"), path.join(linked, "content"), process.platform === "win32" ? "junction" : "dir");
  fs.mkdirSync(path.join(linked, "content", "projects"));
  for (const root of [linked, workspace("fresh", {}), workspace("not-opted-in", { [file]: manifest })]) {
    result = exec(root);
    assert.equal(result.status, 0, `${root}: ${result.stderr}`);
    assert.equal(result.stderr, "", root);
    assert.match(result.stdout, /nothing to watch/);
  }

  // A profiles folder that cannot be listed (POSIX, not as root).
  if (process.platform !== "win32" && process.getuid() !== 0) {
    const root = good2("unlistable", { "profiles/APP.yaml": "repos: []\n" });
    fs.chmodSync(path.join(root, "profiles"), 0o100);
    try {
      result = exec(root);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /profiles: cannot be listed \(EACCES\)/);
      noStack(result.stderr);
      assert.match(result.stdout, /1\/1 repo\(s\) checked/);
    } finally {
      fs.chmodSync(path.join(root, "profiles"), 0o700);
    }
  }
  console.log("remote-heads: project manifests, unreadable files and unconfigured workspaces passed");
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${e.message})`); // never in place of what failed above
  }
}
