<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img src="docs/assets/banner-light.svg" width="100%" alt="Dōdd Worktrees pack: dodd wt, and a register of every worktree with its PR, proof and cleanup state. Install with dodd packs install worktree-monitoring.">
</picture>

<p>
  <a href="https://github.com/Dodd-Zone/dodd"><b>Dōdd core</b></a> ·
  <a href="#install"><b>Install</b></a> ·
  <a href="docs/worktrees.md"><b>Docs</b></a> ·
  <a href="https://github.com/Dodd-Zone/dodd-pack-worktree-monitoring/tags"><b>Releases</b></a> ·
  <a href="CHANGELOG.md"><b>Changelog</b></a> ·
  <a href="https://dodd.zone"><b>Website</b></a>
</p>

<a href="https://github.com/Dodd-Zone/dodd-pack-worktree-monitoring/actions/workflows/ci.yml"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/Dodd-Zone/dodd-pack-worktree-monitoring/ci.yml?branch=main&style=flat-square&label=ci"></a>
<a href="https://github.com/Dodd-Zone/dodd-pack-worktree-monitoring/tags"><img alt="Latest release tag" src="https://img.shields.io/github/v/tag/Dodd-Zone/dodd-pack-worktree-monitoring?sort=semver&style=flat-square&label=release"></a>
<a href="dodd.pack.yaml"><img alt="Supports Dōdd core 0.60 and 0.61" src="https://img.shields.io/badge/core-%3E%3D0.60%20%3C0.62-5f6b69?style=flat-square"></a><!-- core range = host.core in dodd.pack.yaml: update this badge with the range -->
<a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/github/license/Dodd-Zone/dodd-pack-worktree-monitoring?style=flat-square"></a>

<br><br>

<img src="docs/assets/screens/worktrees.jpg" width="100%" alt="The Worktrees register with sample data: five managed worktrees grouped by repository, each with its branch, linked task, state words such as Uncommitted, Proof stale, Verified full and Verify failed, and its pull request state.">

<sub>System › Packs › Worktrees, with sample data.</sub>

</div>

An optional pack for [Dōdd](https://github.com/Dodd-Zone/dodd): pack id `worktree-monitoring`,
module `worktrees`. It provides `dodd wt`, the worktree tool, and shows every worktree on the
dashboard with its branch, linked task, pull request, verify evidence and cleanup answer.

**Contents:** [What you get](#what-you-get) · [Install](#install) · [How it plugs in](#how-it-plugs-in) ·
[Upgrading](#upgrading) · [Reference](#reference) · [Development](#development) · [Contributing](#contributing-and-security)

## What you get

<table>
<tr>
<td width="33%" valign="top">
<img src="docs/assets/icons/terminal.svg" width="40" alt=""><br>
<b><code>dodd wt</code></b><br>
<sub>create, list, status, verify, land, cleanup and review-tier (<a href="docs/worktrees.md">docs/worktrees.md</a>).</sub>
</td>
<td width="33%" valign="top">
<img src="docs/assets/icons/grid.svg" width="40" alt=""><br>
<b>A Worktrees register</b><br>
<sub>Every worktree with its state words and PR; an inspector with the whole path, session, age and the commands to copy.</sub>
</td>
<td width="33%" valign="top">
<img src="docs/assets/icons/pulse.svg" width="40" alt=""><br>
<b>Today rows and task chips</b><br>
<sub>A T4 PR waiting for review, stale proof on an open PR, or a missing worktree; the branch and PR state on tasks.</sub>
</td>
</tr>
<tr>
<td width="33%" valign="top">
<img src="docs/assets/icons/checklist.svg" width="40" alt=""><br>
<b>Verify on Stop</b><br>
<sub>The core's Stop hook runs <code>verify --quick</code> on the session's changed worktrees.</sub>
</td>
<td width="33%" valign="top">
<img src="docs/assets/icons/shield.svg" width="40" alt=""><br>
<b>Read-only dashboard</b><br>
<sub>It never lands, removes or runs anything: landing and cleanup stay in the terminal.</sub>
</td>
<td width="33%" valign="top">
<img src="docs/assets/icons/key.svg" width="40" alt=""><br>
<b>Granted MCP tools</b><br>
<sub><code>wt_list</code>, <code>wt_status</code>, <code>wt_attention</code>, <code>wt_create</code> and <code>wt_cleanup</code>, only while you grant them.</sub>
</td>
</tr>
</table>

## Install

> [!IMPORTANT]
> Worktrees 0.4.1 declares `host.core: ">=0.60.0 <0.62.0"`. It is tested on core 0.60.0 and on a 0.61
> build before the 0.61.0 release, and released core 0.61.0 activates it and serves its page. It needs Node.js 24 or newer, and profiles or project files that name the
> repos (see [docs/worktrees.md](docs/worktrees.md)). Verified on Windows; Linux and WSL covered by
> CI; macOS unverified.

Pick it when `setup` offers the catalog packs (`--packs worktree-monitoring`), or add it later.
With the dashboard stopped:

```bash
dodd packs install worktree-monitoring         # shows what it would install; changes nothing
dodd packs install worktree-monitoring --yes   # installs its newest release that fits the core
```

Add the line it prints to `moduleRoots` in the workspace's `dodd.config.yaml`
(`- ../packages/dodd-pack-worktree-monitoring/modules`) and run `dodd start`. The register appears
under System › Packs, and `dodd wt help` lists the command. Then grant the MCP tools you want
([MCP tools](#mcp-tools)).

<details>
<summary><b>Install from a clone</b></summary>

<br>

1. Clone this repository beside the workspace (for example `../packages/dodd-pack-worktree-monitoring`:
   `git clone https://github.com/Dodd-Zone/dodd-pack-worktree-monitoring.git`) and check out a release
   tag, which carries the built `dist/`: `git switch --detach v0.4.1`.
2. Add its `modules` folder to `moduleRoots` in the workspace's `dodd.config.yaml`
   (`../packages/dodd-pack-worktree-monitoring/modules`).
3. Restart the dashboard. The Register page appears under the pack, and `dodd wt help` lists the command.
4. Grant the MCP tools you want (see [MCP tools](#mcp-tools)).

The core must be in the supported range; the pack has no dependencies of its own to install.

</details>

## How it plugs in

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/pack-dark.png">
  <img src="docs/assets/pack-light.png" width="100%" alt="Worktrees pack: dodd packs install worktree-monitoring --yes, the core's gate, then each contribution and where it shows: worktrees (page and provider) → the Worktrees register, Today rows and task chips; wt (command) → dodd wt; worktree-scan (job every 30 minutes) → scan.json; remote-heads (job every 10 minutes) → stage.moved notices; worktree-health (weekly job, off by default) → a cleanup dry-run report; wt_* MCP tools (granted) → agent sessions.">
</picture>

`dodd.pack.yaml` declares every part the host runs:

| Part | Contribution | What it does |
| --- | --- | --- |
| `dodd wt` | `command` `wt`, `dist/wt.mjs` | create, list, status, verify, land, cleanup and review-tier ([docs/worktrees.md](docs/worktrees.md)); plus `wt scan` and `wt hook-stop` |
| Stop hook | through `wt hook-stop` | `verify --quick` on the session's changed worktrees when it stops; the core's Stop hook calls it |
| Register page | `page` `worktrees` (source "Worktree scan") and `provider` | a register of every worktree: the branch with the end of its path and its linked task, the state words and the PR; an inspector with the whole path, session, age, the latest verify evidence, the cleanup answer and the commands to copy |
| Today rows | the provider's `attention` | only a T4 PR waiting for review (when `wt land` has not already asked), proof stale on an open PR, or a worktree missing on disk |
| Task chips | the provider's `taskChips` | the branch, PR state and most pressing state word of a task's worktree, on task detail and Work rows |
| `worktree-scan` | `job`, every 30 minutes | writes `.dodd/packs/worktree-monitoring/scan.json`, which the page, Today and the chips read |
| `worktree-health` | `job`, weekly, off by default | a cleanup dry-run report |
| `remote-heads` | `job`, every 10 minutes | a `stage.moved` notice when a profiled repo's stage head moves |

> [!NOTE]
> The dashboard never lands, removes or runs anything. It shows `dodd wt land` to copy into a
> terminal (not for a merged branch) and `dodd wt cleanup --yes` in its own group, "Removes every
> allowed worktree", with no copy button. Open PR counts only confirmed PRs: while PR state is
> unchecked the filter reads "PR unknown". Sessions are shown as "stopped", "last seen" or
> "unknown", never as running.

<details>
<summary><b>The register's columns</b></summary>

<br>

The register has one Branch and path column, so the branch keeps its room beside the inspector; the
whole path, session and age are in the inspector (the linked task is a chip beside the branch).
Session and Age return as columns once the core hides secondary columns beside the inspector on pack
pages.

</details>

## Upgrading

Update the core first, then the pack: a pack outside `host.core` is held (`core-out-of-range`).
`dodd update` moves a pack installed with `dodd packs install` to its newest release that fits.

<details>
<summary><b>Upgrade or roll back a clone by hand</b></summary>

<br>

1. Stop the dashboard. In the pack checkout run `git fetch --tags origin` and
   `git switch --detach <new tag>`, or let the updater move the pack. If the workspace has a
   `dodd.packs.lock.json`, first back it up and refresh the Worktrees pin to the new version and
   installed artifact identity. Keep the other pins and their enable settings.
2. Confirm the pack is active on Dōdd status, `dodd wt help` lists `wt scan`, and the Register page
   loads. Then grant the MCP tools you want (below).
3. To roll back, stop the dashboard and move the pack back to the previous tag, restoring the lock
   you backed up before restarting.

</details>

## Reference

### MCP tools

On core 0.51 and newer the pack serves `wt_list`, `wt_status`, `wt_attention`, `wt_create` and
`wt_cleanup` as MCP tools (`tool` contributions with `dodd.tool/1` descriptors in `tools/`). The
core's dispatcher runs `dist/mcp.mjs` once per call, and only while the owner has granted that tool
and the pack's `task.get` grant.

<details>
<summary><b>Scope, confirmation and the environment</b></summary>

<br>

The `task.get` grant's projects scope the call: `src/scope.ts` limits the profiles before git or gh
runs, only those projects' tasks can be linked, and a path, repo or task outside them is refused
before git runs. The first three are read-only. `wt_create` works like `wt create`: it records the
task in the worktree record but, like the CLI, never writes the task file; the result names the
fields for the core's `task_update`. `wt_cleanup` is a dry run unless `confirm` is true, and the
description tells the agent to get the user's yes first. The dry run returns a `confirm_token`;
`confirm: true` is refused unless it carries the token of a dry run that showed exactly what would
be removed now. Only a granted repo's worktrees under the worktree root are candidates (there is no
`all`), and `min_age_days` can only raise the profile's age floor. A removal writes its undo line to
the ledger before anything is removed, removes every link in the worktree (`node_modules` or any
other) as a link without following it, and is never forced. `wt land` stays a CLI step and is never
a tool.

The handler gets a minimal environment from core 0.51, plus the names the manifest declares in
`requires.secrets`: `DODD_WT_GH` and `DODD_GH_ACCOUNTS`. gh reads its tokens from its own sign-in,
so PR state works without passing tokens through. `scripts/mcp-tools.selftest.mjs` and
`scripts/mcp-mutations.selftest.mjs` prove the scope with a git trace and, on a core that serves
pack tools, round-trip the tools through the core's MCP server with real grants.

</details>

<details>
<summary><b>Core internals and how it runs</b></summary>

<br>

The engine reads and writes core state (tasks, decisions, presence, activity) through the core's
own modules, loaded from `DODD_CORE_ROOT` by `src/core.ts`, with the same local trust as an
installed job. Core 0.51 grants cover only the MCP tools' `task.get`, not these imports. The
manifest lists those modules under `x-core-internals`, and `host.core` bounds the core versions this
adapter supports. The grant-backed adapter is a separate change. The dashboard provider reads only
this pack's scan file.

- The core runs `dist/wt.mjs` with `DODD_CORE_ROOT` set. The bundle first registers the core's tsx
  (`src/core-tsx.mjs`), so the installed pack needs no `node_modules` of its own.
- `hook-stop` loads `src/verify-hook.mjs` as its own file. The manifest lists it, `src/is-main.mjs`
  and `dist/windows/` under `files:`, so a lock covers them.
- `dist/` is built by `node scripts/build.mjs build` and is tracked: every pull request that changes
  what it bundles commits the rebuild, and CI compares it to a fresh build.

</details>

### Third-party notices

`dist/wt.mjs` and `dist/index.mjs` bundle `yaml` (ISC) and `zod` (MIT); `dist/provider.cjs` bundles
neither. Their license texts are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), which always
travels with the pack. The build also copies it into `dist/`, and the two bundles start with a
comment that points to it. A pull request that changes `src/` or a bundled dependency commits the
rebuilt `dist/` (`git add -f dist`), including that copy; CI fails a pull request whose `dist/`
differs from a fresh build.

## Development

Needs Node 24 or later, pnpm, and a Dōdd core checkout with its dependencies installed.

```sh
pnpm install
export DODD_CORE_ROOT=<core checkout>
node scripts/build.mjs typecheck
node scripts/build.mjs selftest  # builds, then the engine, hook, contract, command, jobs and manifest tests
node bin/wt.mjs help             # the command from source
```

`src/` holds the worktree engine, which started as a copy of the core's `services/wt`; the pack owns
it now. CI runs the same steps against core v0.60.0 on Linux and Windows with Node 24 and 26.

Changes go to the `stage` branch through pull requests. Each PR adds a changelog fragment,
`changelog/unreleased/<YYYY-MM-DD>-<slug>.md` (see `changelog/unreleased/README.md`), and never
edits `CHANGELOG.md`. The images in this README are built from
[docs/assets/src](docs/assets/src/README.md).

## Contributing and security

Contributions are welcome. Read the [contributing guide](https://github.com/Dodd-Zone/.github/blob/main/CONTRIBUTING.md)
first: pull requests go to `stage`, small and with one purpose. Report security problems
privately, as described in the [security policy](https://github.com/Dodd-Zone/.github/blob/main/SECURITY.md),
not in a public issue. Everyone taking part follows the
[code of conduct](https://github.com/Dodd-Zone/.github/blob/main/CODE_OF_CONDUCT.md).
Questions and bugs go to [issues](https://github.com/Dodd-Zone/dodd-pack-worktree-monitoring/issues).

## License

MIT. See [LICENSE](LICENSE). Copyright (c) 2026 Dodd contributors.

<div align="center">
<br>
<sub><a href="https://dodd.zone">dodd.zone</a> · A pack for the <a href="https://github.com/Dodd-Zone/dodd">Dōdd core</a> · MIT licensed</sub>
</div>
