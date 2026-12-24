// `wt cleanup` and links inside a worktree: every symlink or junction, ignored or
// untracked, is removed as a link, and what it points to survives. Git for Windows
// follows an ignored junction when it removes a worktree and deletes the target's
// contents; the engine must not let it. All fixtures live in a temp folder created here.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { stringify } from "yaml";
import { findLinks, isLink, removeLinks } from "./links.ts";
import { cleanup, create } from "./wt.ts";

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-links-")));
let count = 0;
const test = (name: string, run: () => void) => {
  run();
  count++;
  process.stdout.write(`ok ${count}: ${name}\n`);
};
const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_TERMINAL_PROMPT: "0", DODD_WT_GH: "off",
};
delete env.DODD_GH_ACCOUNTS;
delete env.GH_TOKEN;
delete env.JARVIS_HOME;
function sh(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
}
/** A directory junction on Windows, a directory symlink elsewhere. Never follows or removes the target. */
const link = (target: string, at: string) => {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, "junction");
};
/** A junction whose target is a \\?\Volume{GUID}\ path: lstat shows a plain folder, readdir a link. Windows only; null elsewhere. */
function volumeJunction(target: string, at: string): boolean {
  if (process.platform !== "win32") return false;
  const drive = path.parse(target).root.slice(0, 1);
  const id = spawnSync("powershell.exe", ["-NoProfile", "-Command", `(Get-Volume -DriveLetter ${drive}).UniqueId`], { encoding: "utf8", windowsHide: true }).stdout.trim();
  if (!/^\\\\\?\\Volume\{[0-9a-f-]+\}\\$/i.test(id)) return false;
  fs.mkdirSync(path.dirname(at), { recursive: true });
  return spawnSync("cmd.exe", ["/c", "mklink", "/J", at, id + target.slice(3)], { encoding: "utf8", windowsHide: true }).status === 0;
}
/** A throw-away git repo (findLinks asks Git which symlinks are committed). */
const repoDir = (dir: string) => { fs.mkdirSync(dir, { recursive: true }); sh(dir, ["init", "-q", "-b", "main"]); return dir; };
const body = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);

try {
  const home = path.join(tmp, "ws");
  const wtRoot = path.join(tmp, "wt");
  const remote = path.join(tmp, "remote.git");
  const seed = path.join(tmp, "seed");
  const base = path.join(tmp, "app");
  env.DODD_HOME = home;
  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }], defaultProject: "AA" }));
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot, cleanupMinAgeDays: 0 }));
  put(path.join(home, "profiles", "AA.yaml"), stringify({ repos: [{ name: "app", base, remote: "owner/app", setup: "none" }] }));
  spawnSync("git", ["init", "--bare", "-b", "main", remote], { env, windowsHide: true });
  fs.mkdirSync(seed);
  sh(seed, ["init", "-b", "main"]);
  // Patterns without a trailing slash, so a link is ignored on every platform.
  put(path.join(seed, ".gitignore"), "cache\nnode_modules\nbuild\nlate-cache\nvol-link\n");
  put(path.join(seed, "README.md"), "app\n");
  // A symlink the repo commits (mode 120000), written straight into the index so it exists on every host.
  // Not on Windows: with core.symlinks=true (the CI runner) it would be a real committed symlink there, which cleanup refuses by design.
  sh(seed, ["add", "-A"]);
  if (process.platform !== "win32") {
    const blob = spawnSync("git", ["-C", seed, "hash-object", "-w", "--stdin"], { env, input: "README.md", encoding: "utf8", windowsHide: true }).stdout.trim();
    sh(seed, ["update-index", "--add", "--cacheinfo", `120000,${blob},tracked-link`]);
  }
  sh(seed, ["commit", "-m", "init"]);
  sh(seed, ["remote", "add", "origin", remote]);
  sh(seed, ["push", "-u", "origin", "main"]);
  spawnSync("git", ["clone", remote, base], { env, windowsHide: true });
  const opts = { env };
  const arg = { minAgeDays: 0, noPr: true };

  // What the links point at: outside every worktree, with a file that must survive.
  const precious = path.join(tmp, "precious");
  put(path.join(precious, "keep.txt"), "do not delete\n");
  put(path.join(precious, "deep", "nested.txt"), "nested\n");
  const other = path.join(tmp, "other");
  put(other + path.sep + "also.txt", "also keep\n");
  const survives = (...also: string[]) => {
    assert.equal(body(path.join(precious, "keep.txt")), "do not delete\n", "the link's target file survives");
    assert.equal(body(path.join(precious, "deep", "nested.txt")), "nested\n", "the target's subfolders survive");
    assert.equal(body(path.join(other, "also.txt")), "also keep\n", "a second target survives");
    for (const f of also) assert(fs.existsSync(f), `${f} survives`);
  };

  test("findLinks sees ignored and nested links, never follows them, and skips real folders", () => {
    const probe = repoDir(path.join(tmp, "probe"));
    put(path.join(probe, "real", "file.txt"), "x\n");
    link(precious, path.join(probe, "cache"));
    link(other, path.join(probe, "real", "deeper", "tools"));
    const found = findLinks(probe, { env });
    assert.equal(found.error, undefined);
    assert.deepEqual(found.links, ["cache", "real/deeper/tools"]);
    assert.deepEqual(found.opaque, []);
    // A link is never descended into: nothing from the target shows up.
    assert(!found.links.some((l) => l.includes("keep.txt") || l.includes("also.txt")));
    assert.equal(isLink(path.join(probe, "cache")), true);
    assert.equal(isLink(path.join(probe, "real")), false);
    assert.throws(() => isLink(path.join(probe, "missing")), { code: "ENOENT" }, "a failed look is an error, not \"no link\"");
  });

  test("removeLinks removes every link as a link and rescans: nothing is left, the targets survive", () => {
    const probe = repoDir(path.join(tmp, "probe2"));
    put(path.join(probe, "a", "x.txt"), "x\n");
    link(precious, path.join(probe, "cache"));
    link(other, path.join(probe, "a", "tools"));
    const done = removeLinks(probe, { env });
    assert.equal(done.ok, true, done.problems.join("; "));
    assert.deepEqual(done.removed, ["a/tools", "cache"]);
    assert.equal(findLinks(probe, { env }).links.length, 0);
    assert.equal(body(path.join(probe, "a", "x.txt")), "x\n");
    survives();
  });

  test("a link swapped for a real folder after the scan is never removed", () => {
    const probe = repoDir(path.join(tmp, "probe3"));
    link(precious, path.join(probe, "cache"));
    const real = fs.unlinkSync;
    // The first unlink finds a real folder with data where the link was (a race); unlink must refuse it.
    (fs as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = ((file: fs.PathLike) => {
      real(file);
      put(path.join(String(file), "mine.txt"), "mine\n");
      return real(file);
    }) as typeof fs.unlinkSync;
    let done;
    try {
      done = removeLinks(probe, { env });
    } finally {
      (fs as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = real;
    }
    assert.equal(done.ok, false);
    assert.equal(body(path.join(probe, "cache", "mine.txt")), "mine\n", "a real folder with content is not removed");
    survives();
  });

  test("a committed symlink is left to Git (non-Windows) or refused (Windows)", () => {
    const probe = repoDir(path.join(tmp, "probe4"));
    put(path.join(probe, "README.md"), "app\n");
    sh(probe, ["add", "-A"]);
    const b = spawnSync("git", ["-C", probe, "hash-object", "-w", "--stdin"], { env, input: "README.md", encoding: "utf8", windowsHide: true }).stdout.trim();
    sh(probe, ["update-index", "--add", "--cacheinfo", `120000,${b},committed-link`]);
    sh(probe, ["commit", "-q", "-m", "committed symlink"]);
    if (process.platform !== "win32") {
      sh(probe, ["checkout-index", "-f", "committed-link"]);
      assert(isLink(path.join(probe, "committed-link")));
    } else {
      // Windows without core.symlinks checks it out as a text file; a junction stands in so the platform branch can be checked.
      link(other, path.join(probe, "committed-link"));
    }
    link(precious, path.join(probe, "cache"));
    const win = findLinks(probe, { env, platform: "win32" });
    assert.match(win.error ?? "", /committed symlink on Windows \(committed-link\)/);
    if (process.platform !== "win32") {
      const found = findLinks(probe, { env });
      assert.deepEqual(found.links, ["cache"], "the committed symlink is not a candidate");
      assert.equal(removeLinks(probe, { env }).ok, true);
      assert(isLink(path.join(probe, "committed-link")), "the committed symlink is still there");
      assert.equal(sh(probe, ["status", "--porcelain", "--", "committed-link"]), "", "so the worktree stays clean");
    }
    survives();
  });

  const volume = path.join(tmp, "volume-target");
  put(path.join(volume, "keep.txt"), "volume target\n");
  put(path.join(volume, "inner", "more.txt"), "inner\n");
  link(precious, path.join(volume, "inner-link")); // a link inside the target: it must be left alone too
  test("a junction to a \\\\?\\Volume{GUID}\\ path is a link: found, never walked into, removed with rmdir (Windows)", () => {
    const probe = repoDir(path.join(tmp, "probe5"));
    if (!volumeJunction(volume, path.join(probe, "vol-link"))) {
      process.stdout.write("   (skipped: needs Windows and a volume path)\n");
      return;
    }
    assert.equal(isLink(path.join(probe, "vol-link")), false, "lstat shows a plain folder: the case the first version missed");
    const found = findLinks(probe, { env });
    assert.deepEqual(found.links, ["vol-link"]);
    assert.deepEqual(found.opaque, ["vol-link"]);
    const done = removeLinks(probe, { env });
    assert.equal(done.ok, true, done.problems.join("; "));
    assert(!fs.existsSync(path.join(probe, "vol-link")), "the junction is gone");
    assert.equal(body(path.join(volume, "keep.txt")), "volume target\n", "its target survives");
    assert.equal(body(path.join(volume, "inner", "more.txt")), "inner\n");
    assert(isLink(path.join(volume, "inner-link")), "a link inside the target was not touched");
    survives();
  });

  // ---- the data-loss case, through the real cleanup
  const wtPath = create({ repo: "app", slug: "linked" }, opts).path;
  link(precious, path.join(wtPath, "cache"));
  link(other, path.join(wtPath, "build", "inner", "shared"));
  put(path.join(wtPath, "build", "real.txt"), "ignored real file\n");
  const volWt = create({ repo: "app", slug: "volumed" }, opts).path;
  const hasVolume = volumeJunction(volume, path.join(volWt, "vol-link"));
  const lone = create({ repo: "app", slug: "plain" }, opts).path;

  test("cleanup dry run lists the link-bearing worktree as removable, names its links, and touches nothing", () => {
    assert.equal(sh(wtPath, ["status", "--porcelain"]), "", "the links are ignored, so the worktree is clean");
    const r = cleanup(arg, opts);
    assert.equal(r.dryRun, true);
    const row = r.removable.find((x) => path.resolve(x.entry.path) === path.resolve(wtPath));
    assert(row, JSON.stringify(r.attention.map((a) => [a.entry.path, a.reasons])));
    assert(row.notes.some((n) => /will remove 2 links as links, never following them: build\/inner\/shared, cache/.test(n)), row.notes.join("; "));
    assert(fs.existsSync(wtPath));
    assert(isLink(path.join(wtPath, "cache")));
    survives();
  });

  test("cleanup --yes removes the worktrees and every link as a link: the targets survive, also behind a volume junction", () => {
    const late = (line: string) => {
      // A link appears between the scan and the removal, in a worktree whose first scan found no link.
      if (line.startsWith("ledger:") && line.includes(path.basename(lone))) link(precious, path.join(lone, "late-cache"));
    };
    const r = cleanup({ ...arg, yes: true }, { env, log: late });
    const row = r.removable.find((x) => path.resolve(x.entry.path) === path.resolve(wtPath))!;
    assert.equal(row.removed, true, row.notes.join("; "));
    assert(row.notes.some((n) => /removes 2 links as links/.test(n)));
    assert(!fs.existsSync(wtPath), "the worktree is gone");
    const plain = r.removable.find((x) => path.resolve(x.entry.path) === path.resolve(lone))!;
    assert.equal(plain.removed, true, plain.notes.join("; "));
    assert(plain.notes.some((n) => /removed 1 link that appeared after the scan: late-cache/.test(n)), `the link made after the scan was removed as a link: ${plain.notes.join("; ")}`);
    assert(!fs.existsSync(lone), "the plain worktree is removed too");
    if (hasVolume) {
      const v = r.removable.find((x) => path.resolve(x.entry.path) === path.resolve(volWt))!;
      assert.equal(v.removed, true, v.notes.join("; "));
      assert.equal(body(path.join(volume, "keep.txt")), "volume target\n", "the volume junction's target survives");
      assert(isLink(path.join(volume, "inner-link")), "and the link inside it");
    }
    survives();
    assert(!sh(base, ["worktree", "list"]).includes("linked"));
  });

  test("a worktree with a committed symlink is removed cleanly (the symlink is Git's)", () => {
    const tracked = create({ repo: "app", slug: "tracked" }, opts).path;
    link(precious, path.join(tracked, "cache"));
    const r = cleanup({ ...arg, yes: true }, opts);
    const row = r.removable.find((x) => path.resolve(x.entry.path) === path.resolve(tracked))!;
    assert.equal(row.removed, true, row.notes.join("; "));
    assert(!fs.existsSync(tracked));
    survives();
  });

  test("a link that cannot be removed keeps the worktree, with the reason", () => {
    const stuck = create({ repo: "app", slug: "stuck" }, opts).path;
    link(precious, path.join(stuck, "cache"));
    // Every unlink fails (simulated), as it would on a locked or protected link.
    const original = fs.unlinkSync;
    let calls = 0;
    (fs as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = ((file: fs.PathLike) => {
      calls++;
      throw Object.assign(new Error("EPERM: operation not permitted (simulated)"), { code: "EPERM", path: String(file) });
    }) as typeof fs.unlinkSync;
    let r;
    try {
      r = cleanup({ ...arg, yes: true }, opts);
    } finally {
      (fs as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = original;
    }
    const row = r.removable.find((x) => path.resolve(x.entry.path) === path.resolve(stuck))!;
    assert(calls > 0);
    assert.equal(row.removed, false);
    assert(row.notes.some((n) => /^kept: could not remove every link without following it \(cache: EPERM/.test(n)), row.notes.join("; "));
    assert(fs.existsSync(stuck), "the worktree is kept");
    assert(isLink(path.join(stuck, "cache")), "the link is still there");
    assert(sh(base, ["worktree", "list"]).includes("stuck"), "still registered");
    survives();
    // And once links can be removed again, the next run cleans it.
    const again = cleanup({ ...arg, yes: true }, opts);
    assert.equal(again.removable.find((x) => path.resolve(x.entry.path) === path.resolve(stuck))!.removed, true);
    survives();
  });

  process.stdout.write(`\n${count} links checks passed\n`);
} finally {
  // The fixture folder holds links into folders inside it only; remove each link first, then the tree.
  // A volume junction is no link to lstat, so readdir's view decides.
  const drop = (dir: string) => {
    for (const ent of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      const file = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        try { fs.unlinkSync(file); } catch { try { fs.rmdirSync(file); } catch { /* left for the OS temp cleaner */ } }
      } else if (ent.isDirectory()) drop(file);
    }
  };
  try {
    drop(tmp);
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    // best effort
  }
}
