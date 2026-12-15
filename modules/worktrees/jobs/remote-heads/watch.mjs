#!/usr/bin/env node
// remote-heads: the stage watcher (design 2026-11-08-agent-coordination,
// section 5, decision C-N2 a). For every profiled repo whose baseRef is
// <remote>/stage, one `git ls-remote <remote> refs/heads/stage` in its base clone
// (no fetch), compared with the last head in <workspace>/.dodd/cache/remote-heads.json.
// A new head appends one stage.moved notice (racing watchers announce a move once:
// notices/seen/<repo>-stage-<sha>); the dodd plugin hooks show it to the sessions
// on that repo at their next prompt. The first run only records. Free, no model.
//
//   node watch.mjs            (the scheduler sets DODD_WORKSPACE_ROOT; DODD_HOME works by hand)
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { pathToFileURL as coreFileURL } from "node:url";

const CORE = process.env.DODD_CORE_ROOT?.trim();
if (!CORE) throw new Error("Set DODD_CORE_ROOT to the installed core checkout.");
const fromCore = file => import(coreFileURL(path.join(CORE, file)).href);
const { lsRemoteHead, recordRemoteHead } = await fromCore("packages/core-lib/src/notices.mjs");
const { isMainModule } = await fromCore("packages/core-lib/src/is-main.mjs");
const { stateDirOf } = await fromCore("ops/scripts/lib/legacy-names.mjs");

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** owner/name from a profile's remote (owner/name, https or ssh URL), or null. Same rule as @dodd/wt ownerRepo. */
export function ownerRepo(remote) {
  const s = String(remote ?? '').trim().replace(/\.git$/, '');
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return s;
  const m = /github\.com[/:]([^/]+)\/([^/]+)$/.exec(s) ?? /^[^@]+@[^:]+:([^/]+)\/([^/]+)$/.exec(s);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The repos to watch: { name, base, remote, branch, repo } for each profile repo on <remote>/stage. */
export function watchedRepos(ws) {
  const yaml = createRequire(path.join(CORE, 'packages', 'lessons', 'package.json'))('yaml');
  const dir = path.join(ws, 'profiles');
  const projectsDir = path.join(ws, 'content', 'projects');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f) && f !== '_defaults.yaml').map((f) => path.join(dir, f));
  } catch {
    // A workspace using the project layout has no legacy profile directory.
  }
  try {
    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
      const file = path.join(projectsDir, entry.name, 'project.yaml');
      if (fs.existsSync(file)) files.push(file);
    }
  } catch {
    // A legacy workspace may not have a projects directory yet.
  }
  const read = (f) => {
    try {
      return yaml.parse(fs.readFileSync(f, 'utf8')) ?? {};
    } catch {
      return {};
    }
  };
  const newDefaults = path.join(projectsDir, '_defaults.yaml');
  const defaults = read(fs.existsSync(newDefaults) ? newDefaults : path.join(dir, '_defaults.yaml'));
  const out = [];
  for (const f of files) {
    const profile = read(f);
    for (const r of Array.isArray(profile.repos) ? profile.repos : []) {
      const baseRef = String(r?.baseRef ?? defaults.baseRef ?? 'origin/main');
      const slash = baseRef.indexOf('/');
      const remote = slash > 0 ? baseRef.slice(0, slash) : 'origin';
      const branch = slash > 0 ? baseRef.slice(slash + 1) : baseRef;
      const repo = ownerRepo(r?.remote);
      if (branch !== 'stage' || !repo || !r?.base) continue;
      if (out.some((o) => o.repo.toLowerCase() === repo.toLowerCase())) continue;
      out.push({ name: String(r.name ?? repo), base: String(r.base), remote, branch, repo });
    }
  }
  return out;
}

async function main() {
  const root = (process.env.DODD_WORKSPACE_ROOT || process.env.DODD_HOME || '').trim();
  if (!root || !fs.existsSync(path.join(root, 'content'))) {
    console.error('remote-heads: no workspace (DODD_WORKSPACE_ROOT or DODD_HOME)');
    process.exit(2);
  }
  const ws = path.resolve(root);
  const stateDir = stateDirOf(ws);
  const repos = watchedRepos(ws);
  if (!repos.length) {
    console.log('remote-heads: no profiled repo has baseRef <remote>/stage; nothing to watch');
    return;
  }
  let reached = 0;
  for (const r of repos) {
    if (!fs.existsSync(r.base)) {
      console.log(`${r.repo}: base clone ${r.base} is missing; skipped`);
      continue;
    }
    const sha = lsRemoteHead(r.base, r.branch, { remote: r.remote, timeoutMs: 30_000 });
    if (!sha) {
      console.log(`${r.repo}: ${r.remote}/${r.branch} did not answer (ls-remote failed)`);
      continue;
    }
    reached++;
    const n = recordRemoteHead(stateDir, { repo: r.repo, branch: r.branch, sha, by: 'job:remote-heads' });
    console.log(`${r.repo}: ${r.branch} at ${sha.slice(0, 7)}${n ? `, moved (notice ${n.id})` : ''}`);
  }
  // Unreachable remotes are reported, not failed: the next run tries again.
  console.log(`remote-heads: ${reached}/${repos.length} repo(s) checked`);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`remote-heads: ${e?.stack ?? e}`);
    process.exit(1);
  });
}
