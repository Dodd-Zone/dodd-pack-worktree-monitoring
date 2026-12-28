// A wrong option or a value too many stops `wt create`, `wt land` and `wt cleanup` before anything happens, and --help
// only ever shows the help. Everything lives in a temp folder made here, with a local bare repository as the remote.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { main } from "./cli.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-options-")));
const home = path.join(tmp, "ws");
const wtRoot = path.join(tmp, "wt");
const remote = path.join(tmp, "remote.git");
const base = path.join(tmp, "app");
for (const k of ["DODD_GH_ACCOUNTS", "GH_TOKEN", "JARVIS_HOME", "CLAUDE_CODE_SESSION_ID"]) delete process.env[k];
Object.assign(process.env, {
  DODD_HOME: home, DODD_WT_GH: "off", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmp, "empty.gitconfig"),
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
});
const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const wt = async (...args: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, (s) => out.push(s), (s) => err.push(s));
  return { code, out: out.join("\n"), err: err.join("\n") };
};
const failed: string[] = [];
const refused = async (args: string[], why: string) => {
  const r = await wt(...args);
  if (r.code !== 2 || !r.err.includes(why) || !r.err.includes("Nothing was done.")) failed.push(`${args.join(" ")}: exit ${r.code}, ${r.err || r.out}`);
};

try {
  put(process.env.GIT_CONFIG_GLOBAL!, "");
  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }] }));
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot, cleanupMinAgeDays: 0 }));
  put(path.join(home, "profiles", "AA.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app" }] }));
  spawnSync("git", ["init", "--bare", "-b", "main", remote], { windowsHide: true });
  sh(tmp, "clone", remote, base);
  sh(base, "checkout", "-b", "main");
  put(path.join(base, "README.md"), "one\n");
  sh(base, "add", "-A");
  sh(base, "commit", "-m", "init");
  sh(base, "push", "-u", "origin", "main");
  const made = async (slug: string) => { const r = await wt("create", "app", slug, "--no-fetch"); assert.equal(r.code, 0, r.err); return path.join(wtRoot, "app", slug); };
  const one = await made("one");
  const two = await made("two");
  put(path.join(two, "work.txt"), "work\n");
  sh(two, "add", "-A");
  sh(two, "commit", "-m", "work");

  await refused(["cleanup", one, "--yes"], "wt cleanup takes no path: it looks at every worktree. To see which ones would go: dodd wt cleanup --dry-run");
  // Git for Windows follows a node_modules link and empties the main checkout's folder, and it deletes a .env without a word.
  const advice = (await wt("cleanup", one, "--yes")).err;
  if (/git worktree remove/.test(advice)) failed.push(`cleanup <path> names a removal that skips cleanup's checks: ${advice}`);
  await refused(["cleanup", "--yes=false"], "wt cleanup --yes takes no value");
  await refused(["cleanup", "--yes", "--repo", "other"], "wt cleanup has no option --repo");
  await refused(["cleanup", "--yes", "--dryrun"], "wt cleanup has no option --dryrun");
  await refused(["cleanup", "--yes", "-n"], "wt cleanup does not know what to do with -n");
  await refused(["land", two, "--dry-run"], "wt land has no option --dry-run");
  await refused(["land", two, "--draft=no"], "wt land --draft takes no value");
  await refused(["land", two, one], "wt land does not know what to do with ");
  await refused(["create", "app", "three", "--dry-run"], "wt create has no option --dry-run");
  await refused(["create", "app", "three", "four"], "wt create does not know what to do with four");
  for (const args of [["land", two, "--help"], ["land", two, "-h"], ["cleanup", "--yes", "--help"], ["create", "app", "three", "--help"], ["--help"], ["help"]]) {
    const r = await wt(...args);
    if (r.code !== 0 || !r.out.startsWith("dodd wt: worktrees of profiled repos")) failed.push(`${args.join(" ")}: exit ${r.code}, ${r.err || r.out}`);
  }
  const left = fs.readdirSync(path.join(wtRoot, "app")).sort().join(" ");
  if (left !== "one two") failed.push(`worktrees after the refusals: ${left}`);
  const pushed = sh(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads");
  if (pushed !== "main") failed.push(`pushed: ${pushed}`);
  assert.deepEqual(failed, []);

  // The options the commands do have still work together.
  const dry = await wt("cleanup", "--all", "--dry-run", "--json", "--min-age", "0", "--home", home);
  assert.equal(dry.code, 0, dry.err);
  assert.equal(JSON.parse(dry.out).removable.length, 1);
  const landed = await wt("land", two, "--title", "Work", "--draft", "--run-missing", "--json", "--home", home);
  assert.match(JSON.parse(landed.out).message, /^Pushed, but gh is unavailable/);
  const done = await wt("cleanup", "--yes", "--all", "--min-age=0");
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(fs.readdirSync(path.join(wtRoot, "app")), ["two"]);
  process.stdout.write("wt options self-test passed\n");
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${(e as Error).message})`); // never in place of what failed above
  }
}
