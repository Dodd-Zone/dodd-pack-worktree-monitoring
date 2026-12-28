// Configured paths and arguments that go through a link (a symbolic link, a junction on Windows) mean the folder behind
// it: the clone, the worktree root, a protected checkout and the path of a command. Everything lives in a temp folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { approveChecks } from "./approve.testkit.ts";
import { loadProfiles, withoutLinks } from "./profiles.ts";
import { candidates } from "./verify-hook.ts";
import { verify } from "./verify.ts";
import { cleanup, create, land, list, status } from "./wt.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-paths-")));
const home = path.join(tmp, "ws");
const remote = path.join(tmp, "remote.git");
const env: NodeJS.ProcessEnv = {
  ...process.env, DODD_HOME: home, DODD_WT_GH: "off", GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmp, "empty.gitconfig"),
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
for (const k of ["DODD_GH_ACCOUNTS", "GH_TOKEN", "JARVIS_HOME", "CLAUDE_CODE_SESSION_ID"]) delete env[k];
const opts = { env };
let count = 0;
const failed: string[] = [];
const test = (name: string, run: () => void) => {
  try {
    run();
    process.stdout.write(`ok ${++count}: ${name}\n`);
  } catch (error) {
    failed.push(name);
    process.stdout.write(`NOT OK: ${name}\n   ${String((error as Error).message).split("\n").slice(0, 6).join("\n   ")}\n`);
  }
};
const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const link = (target: string, at: string) => { fs.symlinkSync(target, at, "junction"); return at; };
const configure = (base: string, wtRoot: string, repo: object = {}) => {
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot, cleanupMinAgeDays: 0 }));
  put(path.join(home, "profiles", "AA.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app", verify: { quick: ["git --version"] }, ...repo }] }));
};
const base = path.join(tmp, "real", "app");
const root = path.join(tmp, "real", "wt");

try {
  put(env.GIT_CONFIG_GLOBAL!, "");
  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }] }));
  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env, windowsHide: true });
  fs.mkdirSync(root, { recursive: true });
  sh(tmp, "clone", remote, base);
  sh(base, "checkout", "-b", "main");
  put(path.join(base, "README.md"), "one\n");
  sh(base, "add", "-A");
  sh(base, "commit", "-m", "init");
  sh(base, "push", "-u", "origin", "main");
  const linked = link(path.join(tmp, "real"), path.join(tmp, "linked"));

  test("a path through a link is the folder behind it, also below what exists; any other path stays as written", () => {
    assert.equal(withoutLinks(path.join(linked, "wt", "not", "there")), path.join(root, "not", "there"));
    assert.equal(withoutLinks(path.join(tmp, "not", "there")), path.join(tmp, "not", "there"));
    const nowhere = path.join(tmp, "gone");
    fs.mkdirSync(nowhere);
    const dead = link(nowhere, path.join(tmp, "dead"));
    fs.rmdirSync(nowhere);
    assert.equal(withoutLinks(path.join(dead, "x")), path.join(dead, "x"));
    configure(base, root);
    assert.equal(loadProfiles(home).repos[0]!.base, base);
  });

  test("the clone and the worktree root through a link: create, list, status, verify, land and cleanup work", () => {
    configure(path.join(linked, "app"), path.join(linked, "wt"));
    const made = create({ repo: "app", slug: "one", noFetch: true }, opts).path;
    assert.equal(made, path.join(root, "app", "one"));
    assert.deepEqual(list({ noPr: true }, opts).map((e) => [e.kind, e.notMadeHere]), [["wt", null]]);
    const given = path.join(linked, "wt", "app", "one");
    assert.equal(status(given, opts).kind, "wt");
    assert.equal(verify({ path: given, mode: "quick" }, opts).ok, true);
    assert.equal(cleanup({ yes: true }, opts).removable[0]?.removed, true);
    assert(!fs.existsSync(made));
    const two = create({ repo: "app", slug: "two", noFetch: true }, opts).path;
    put(path.join(two, "two.txt"), "2\n");
    sh(two, "add", "-A");
    sh(two, "commit", "-m", "two");
    approveChecks(home, env);
    assert.match(land({ path: path.join(linked, "wt", "app", "two") }, opts).message, /^Pushed, but gh is unavailable/);
  });

  test("a checkout protected through a link is never removed and never landed", () => {
    configure(base, root, { protected: [path.join(linked, "wt", "app", "kept")] });
    const kept = create({ repo: "app", slug: "kept", noFetch: true }, opts).path;
    const r = cleanup({ yes: true }, opts);
    assert(!r.removable.some((x) => x.entry.path === kept));
    assert.deepEqual(r.attention.find((x) => x.entry.path === kept)?.reasons, ["protected checkout"]);
    assert(fs.existsSync(path.join(kept, "README.md")));
    // Also when the configured path is the real one and the command gets the link.
    configure(base, root, { protected: [kept] });
    assert.throws(() => land({ path: path.join(linked, "wt", "app", "kept") }, opts), /is a base or protected checkout/);
  });

  test("a worktree root moved to another place, with a link left at the old one: same worktrees, still protected", () => {
    const old = path.join(tmp, "old");
    const moved = path.join(tmp, "moved");
    configure(base, old);
    const before = ["stays", "goes"].map((slug) => create({ repo: "app", slug, noFetch: true }, opts).path);
    fs.renameSync(old, moved);
    link(moved, old);
    configure(base, old, { protected: [before[0]!] });
    const rows = list({ all: true, noPr: true }, opts).filter((e) => e.path.startsWith(moved));
    assert.deepEqual(rows.map((e) => [path.basename(e.path), e.kind, e.isProtected, e.notMadeHere]).sort(), [["goes", "wt", false, null], ["stays", "wt", true, null]]);
    assert.equal(status(before[1]!, opts).kind, "wt");
    const r = cleanup({ yes: true, all: true }, opts);
    assert(fs.existsSync(path.join(moved, "app", "stays", "README.md")));
    assert.equal(r.removable.find((x) => x.entry.path === path.join(moved, "app", "goes"))?.removed, true);
  });

  test("a creation record that names a worktree by another path counts only with the marker", () => {
    configure(base, root);
    const [marked, plain] = ["marked", "plain"].map((slug) => create({ repo: "app", slug, noFetch: true }, opts).path) as [string, string];
    const records = path.join(home, ".dodd", "worktrees.jsonl");
    // Both records as they were written through the link, and one from before the marker.
    fs.writeFileSync(records, fs.readFileSync(records, "utf8").trim().split("\n").map((line) => {
      const rec = JSON.parse(line) as { path: string; marker?: string };
      if (rec.path === plain) delete rec.marker;
      if (rec.path === plain || rec.path === marked) rec.path = path.join(linked, path.relative(path.join(tmp, "real"), rec.path));
      return `${JSON.stringify(rec)}\n`;
    }).join(""));
    fs.rmSync(path.join(sh(plain, "rev-parse", "--absolute-git-dir"), "dodd-wt"));
    const r = cleanup({ yes: true, all: true }, opts);
    assert.equal(r.removable.find((x) => x.entry.path === marked)?.removed, true);
    assert.match(r.attention.find((x) => x.entry.path === plain)?.reasons[0] ?? "", /^can't tell whether dodd wt made it: it has no marker, and its creation record has another path/);
    assert(fs.existsSync(path.join(plain, "README.md")));
  });

  test("a worktree that only one of its two paths places below the worktree root stays", () => {
    const [under, away] = [path.join(tmp, "under"), path.join(tmp, "away")];
    configure(base, under);
    const made = create({ repo: "app", slug: "half", noFetch: true }, opts).path;
    fs.mkdirSync(away);
    fs.renameSync(path.dirname(made), path.join(away, "app"));
    link(path.join(away, "app"), path.dirname(made));
    for (const all of [false, true]) {
      const r = cleanup({ yes: true, all }, opts);
      assert.match(r.attention.find((x) => x.entry.path === path.join(away, "app", "half"))?.reasons[0] ?? "", /^can't tell whether dodd wt made it: Git keeps it as /);
      assert(fs.existsSync(path.join(away, "app", "half", "README.md")));
    }
  });

  if (process.platform === "win32") test("a checkout protected by another name of its folder, without a link, is protected (Windows)", () => {
    // As behind a `subst` letter: only the system knows that it is the same folder.
    const kept = path.join(root, "app", "named");
    configure(base, root, { protected: [`\\\\?\\${kept}`] });
    create({ repo: "app", slug: "named", noFetch: true }, opts);
    assert.deepEqual(cleanup({ yes: true, all: true }, opts).attention.find((x) => x.entry.path === kept)?.reasons, ["protected checkout"]);
    assert(fs.existsSync(path.join(kept, "README.md")));
    assert.throws(() => land({ path: kept }, opts), /is a base or protected checkout/);
  });

  test("an old entry of Git that leads to the folder of a newer worktree through a link removes nothing", () => {
    const [old, now] = [path.join(tmp, "a-first"), path.join(tmp, "b-second")];
    configure(base, old);
    const first = create({ repo: "app", slug: "again", noFetch: true }, opts).path;
    fs.rmSync(old, { recursive: true });
    sh(base, "branch", "-m", "feat/again", "feat/first");
    configure(base, now);
    const second = create({ repo: "app", slug: "again", noFetch: true }, opts).path;
    sh(base, "worktree", "lock", second);
    link(now, old);
    configure(base, old);
    const r = cleanup({ yes: true, all: true }, opts);
    assert.deepEqual(r.removable.filter((x) => x.entry.path === second), []);
    assert(r.attention.some((x) => x.reasons[0] === `Git lists this folder more than once: ${first}, ${second}`));
    assert(fs.existsSync(path.join(second, "README.md")));
  });

  test("a checkout that another profile of the same clone protects is protected", () => {
    configure(base, root);
    const kept = create({ repo: "app", slug: "shared", noFetch: true }, opts).path;
    put(path.join(home, "profiles", "AA.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app" }, { name: "same", base, remote: "owner/app", protected: [kept] }] }));
    assert(!cleanup({ yes: true }, opts).removable.some((x) => x.entry.path === kept));
    assert(fs.existsSync(path.join(kept, "README.md")));
    assert.throws(() => land({ path: kept }, opts), /is a base or protected checkout/);
  });

  test("Verify on Stop finds a session's worktree below a root that goes through a link, once", () => {
    const root = path.join(linked, "wt");
    configure(path.join(linked, "app"), root);
    const made = create({ repo: "app", slug: "hook", noFetch: true }, { env: { ...env, CLAUDE_CODE_SESSION_ID: "s1" } }).path;
    assert.equal(candidates(home, root, home, "s1").length, 1);
    assert.equal(candidates(home, root, path.join(root, "app", "hook"), "s1").length, 1);
    assert.equal(candidates(home, path.dirname(path.dirname(made)), home, "s1").length, 1);
  });

  process.stdout.write(`linked paths: ${count} checks passed\n`);
  assert.deepEqual(failed, []);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${(e as Error).message})`); // never in place of what failed above
  }
}
