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
import { fileURLToPath } from 'node:url';
import { pathToFileURL as coreFileURL } from "node:url";

const CORE = process.env.DODD_CORE_ROOT?.trim();
if (!CORE) throw new Error("Set DODD_CORE_ROOT to the installed core checkout.");
const fromCore = file => import(coreFileURL(path.join(CORE, file)).href);
const { lsRemoteHead, recordRemoteHead } = await fromCore("packages/core-lib/src/notices.mjs");
const { isMainModule } = await fromCore("packages/core-lib/src/is-main.mjs");
const { stateDirOf } = await fromCore("ops/scripts/lib/legacy-names.mjs");

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The engine's own profile loader: the job watches the repos every other part of the pack sees.
const { readProfiles, ProfileError, ownerRepo } = await import(coreFileURL(path.join(HERE, '..', '..', '..', '..', 'dist', 'index.mjs')).href);

/**
 * The repos to watch: { name, base, remote, branch, repo } for each profile repo on <remote>/stage.
 * What cannot be read is named and the rest is still watched. `failed` is called when that must fail the run:
 * not in a workspace where nothing uses Worktrees, since the job is on by default.
 */
export function watchedRepos(ws, note = console.log, failed = () => {}) {
  // A missing wtRoot (wtRootErrors) is nothing to this job: it makes no worktree.
  const { repos, errors, warnings, uses, linked } = readProfiles(ws);
  for (const warning of warnings) note(`remote-heads: ${warning}`);
  // A linked content folder in a workspace without Worktrees is not worth a line every 10 minutes.
  if (errors.length && (uses || !linked)) {
    console.error(`remote-heads: ${new ProfileError(errors.join('\n')).message}`);
    if (uses) failed();
  }
  const out = [];
  for (const r of repos) {
    if (r.baseBranch !== 'stage') continue;
    const repo = ownerRepo(r.remote);
    if (!repo) {
      note(`remote-heads: ${r.name}: its remote is not an owner/name; skipped`);
      continue;
    }
    if (out.some((o) => o.repo.toLowerCase() === repo.toLowerCase())) continue;
    out.push({ name: r.name, base: r.base, remote: r.remoteName, branch: r.baseBranch, repo });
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
  // Set, not thrown: the repos that could be read are checked first.
  const repos = watchedRepos(ws, console.log, () => { process.exitCode = 1; });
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
