// On Windows the pack starts Git and gh from PATH, never a program of that name in the current folder or in the
// worktree, and a `setup` line may still name a script in the worktree. The programs here are harmless copies of
// Windows' own. Everything lives in a temp folder made here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
if (process.platform !== "win32") {
  console.log("ok: only Windows looks for programs in the current folder");
  process.exit(0);
}

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-path-")));
try {
  const system = path.join(process.env.SystemRoot, "System32");
  const here = path.join(tmp, "worktree");
  const bin = path.join(tmp, "bin");
  const home = path.join(tmp, "ws");
  const base = path.join(tmp, "app");
  for (const dir of [here, bin, base, path.join(home, "profiles")]) fs.mkdirSync(dir, { recursive: true });
  // `here` is the current folder. gh in `bin` stands for the installed one, so nothing here goes to the network.
  for (const name of ["git.exe", "gh.exe"]) fs.copyFileSync(path.join(system, "hostname.exe"), path.join(here, name));
  fs.copyFileSync(path.join(system, "where.exe"), path.join(bin, "gh.exe"));
  fs.writeFileSync(path.join(here, "build.cmd"), "@echo built\r\n");

  const env = { ...process.env, DODD_HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmp, "empty.gitconfig") };
  // A session of an agent often has the setting already: then this would prove nothing.
  for (const name of Object.keys(env)) if (/^(NoDefaultCurrentDirectoryInExePath|DODD_WT_GH|DODD_GH_ACCOUNTS|GH_TOKEN|JARVIS_HOME)$/i.test(name)) delete env[name];
  const pathName = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  env[pathName] = `${bin};${env[pathName]}`;
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "");
  const node = (args, more = {}) => {
    const r = spawnSync(process.execPath, args, { cwd: here, env: { ...env, ...more }, encoding: "utf8", windowsHide: true });
    assert.ifError(r.error);
    return r;
  };

  const plain = path.join(tmp, "plain.mjs");
  fs.writeFileSync(plain, `import { spawnSync } from "node:child_process"; process.stdout.write(spawnSync("git", ["--version"], { encoding: "utf8" }).stdout);`);
  assert.doesNotMatch(node([plain]).stdout, /git version/, "without the pack's setting the copy in the current folder runs");
  console.log("ok 1: a plain Node.js program in that folder starts the copy, so the next checks mean something");

  const asked = path.join(tmp, "asked.mjs");
  fs.writeFileSync(asked, `import ${JSON.stringify(pathToFileURL(path.join(root, "src", "core-tsx.mjs")).href)};
const { gh, git, runShell } = await import(${JSON.stringify(pathToFileURL(path.join(root, "src", "exec.ts")).href)});
const here = process.cwd();
console.log(JSON.stringify({ git: git(here, ["--version"]).stdout, gh: gh(["/?"], process.env, here), setup: runShell("build.cmd", here), given: runShell("build.cmd", here, { ...process.env }) }));`);
  const got = (more) => { const r = node([asked], more); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const installed = spawnSync(path.join(bin, "gh.exe"), ["/?"], { encoding: "utf8", windowsHide: true });
  const copy = spawnSync(path.join(here, "gh.exe"), ["/?"], { encoding: "utf8", windowsHide: true });
  assert.notDeepEqual([installed.status, installed.stdout, installed.stderr], [copy.status, copy.stdout, copy.stderr], "the two can be told apart");
  const r = got();
  assert.match(r.git, /^git version/);
  assert.deepEqual([r.gh.code, r.gh.stdout, r.gh.stderr], [installed.status, installed.stdout, installed.stderr]);
  console.log("ok 2: Git and gh are the installed ones, also with the worktree as the current folder");

  for (const run of [r.setup, r.given]) assert.deepEqual([run.code, run.stdout.trim()], [0, "built"], run.stderr);
  // What a pack command starts is itself a pack command at times (the Stop hook): it must know whose setting it is.
  assert.equal(got({ NoDefaultCurrentDirectoryInExePath: "dodd-wt" }).setup.stdout.trim(), "built");
  assert.notEqual(got({ NoDefaultCurrentDirectoryInExePath: "1" }).setup.code, 0, "the user's own setting stays");
  console.log("ok 3: a setup line still finds a script in the worktree; the user's own setting is left as it is");

  const git = (...args) => { const done = spawnSync("git", ["-C", base, ...args], { cwd: tmp, env, encoding: "utf8", windowsHide: true }); assert.equal(done.status, 0, done.stderr); };
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
  git("remote", "add", "origin", "https://github.com/owner/app.git");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  fs.writeFileSync(path.join(home, "profiles", "_defaults.yaml"), `wtRoot: ${JSON.stringify(path.join(tmp, "wt"))}\n`);
  fs.writeFileSync(path.join(home, "profiles", "AA.yaml"), `repos: [{ name: app, base: ${JSON.stringify(base)}, remote: owner/app }]\n`);
  for (const cli of ["bin/wt.mjs", "dist/wt.mjs"]) {
    const done = node([path.join(root, cli), "profiles", "--json"]);
    assert.equal(done.status, 0, `${cli}: ${done.stdout}${done.stderr}`);
    assert.deepEqual(JSON.parse(done.stdout).repos.map((x) => x.problems), [[]], cli);
  }
  console.log("ok 4: the command works in that folder, from source and as the bundle");
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${e.message})`); // never in place of what failed above
  }
}
