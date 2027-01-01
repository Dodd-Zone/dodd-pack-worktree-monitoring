# Changelog

Worktrees pack (`Dodd-Zone/dodd-pack-worktree-monitoring`). Each release has its details and upgrade steps in `changelog/<version>.md`.

## Unreleased

## 0.6.0 (2027-01-04)

- **Changed:** Worktrees show a task by its key, such as ATLAS-12, and the page lists what it knows before the first scan has ended.
- **Changed:** Support Dodd 0.67.x — host.core is >=0.60.0 <0.68.0. The minimum core version is unchanged.
- **Changed:** On Linux and macOS a `verify` line with its own quotes around `{changed}` is refused, because the file names come quoted already.
- **Fixed:** The README and the guide say where the pack is listed and how to grant the MCP tools, as it is since Dodd 0.66.
- **Security:** `dodd wt land` runs only the check commands you approved, always wants deep evidence for the highest review tier, and leaves worktrees alone that Dodd didn't create.
- **Security:** Cleanup keeps documents in build folders, commits that were taken off a branch, and worktrees a session works in; on Windows Git and gh start only from PATH.

### Upgrade notes

See `changelog/0.6.0.md` for the steps (Before, Automatic, After, Optional, Verify).

## 0.5.0 (2026-12-25)

- **Added:** The dashboard provider gives each worktree's facts, so a core can show a project's worktrees.
- **Changed:** Cleanup keeps more kinds of unsaved work, and a removal that stopped halfway can be finished — also on ReFS, on a volume mounted as a folder, and with packages installed in the folder.
- **Fixed:** Cleanup removes only what it should, and all of it — `dodd wt cleanup` keeps worktrees that are locked in Git or that Dodd did not make, and removes folders with very long file names completely instead of leaving half behind.
- **Fixed:** Cleanup keeps what it cannot judge, and a wrong option stops the command — `dodd wt cleanup` keeps worktrees with files whose names Git cannot show and commits only their own log knows, and `create`, `land` and `cleanup` refuse options they do not have.
- **Fixed:** The Worktrees guide is shorter and says what the tools do today.
- **Fixed:** Landing never loses work — `dodd wt land` stops, with nothing changed or pushed, before it would drop someone else's commit, a change made in a merge or a local ignored file. It also refuses the base branch, the default branch and the protected ones.
- **Fixed:** Paths through a symbolic link or a junction work — `dodd wt` recognizes a clone, a worktree root and a protected checkout that a profile names through a link, and a protected one is protected.
- **Fixed:** The stage watcher now watches repositories set up in a version 1 project.yaml, and reports profile files it cannot read.
- **Fixed:** The Stop hook checks only the worktrees of its own session — a new worktree at the path of a removed one no longer holds up the session that had the old one.
- **Fixed:** Five small repairs for worktrees — a file saved while `dodd wt cleanup` runs keeps the worktree with its links, the undo command works with a space in the path, a missing folder names `git worktree repair` first, a folder in `copy` no longer stops `dodd wt create`, and `dodd wt land` says when it puts a commit back.

### Upgrade notes

See `changelog/0.5.0.md` for the steps (Before, Automatic, After, Optional, Verify).

## 0.4.7 (2026-12-24)

- **Changed:** Support Dodd 0.66.x — host.core is >=0.60.0 <0.67.0. The minimum core version is unchanged.
- **Changed:** The README shows its pictures in dark only, like the app.
- **Changed:** Texts no longer name the Today and Needs you pages, so they are true before and after Dodd renames them.

### Upgrade notes

None.

## 0.4.6 (2026-12-22)

- **Changed:** Support Dodd 0.65.x — host.core is >=0.60.0 <0.66.0. The minimum core version is unchanged.
- **Changed:** The README has a new banner with the green and platinum logo, and a version of it for phones.

### Upgrade notes

None.

## 0.4.5 (2026-12-22)

- **Security:** Sign-in details stay out of worktree output — `dodd wt` masks the user info of remote URLs and known token shapes in what it prints, saves as evidence, returns over MCP and puts into a PR body, and prints the add-folder commands with each path quoted as one argument.
- **Security:** Keys in worktree output are masked whole in more cases — `dodd wt` masks a named key as one value, and a shortened private key up to where it was cut, in the same places. The limits in `docs/worktrees.md` still apply.
- **Security:** A manual CI run tests only a released core: core-ref must be a vX.Y.Z tag.
- **Security:** Pin CI actions to reviewed commits so moving a version tag cannot change what runs.

### Upgrade notes

None.

## 0.4.4 (2026-12-19)

- **Changed:** Support Dodd 0.64.x — host.core is >=0.60.0 <0.65.0. The minimum core version is unchanged.

### Upgrade notes

None.

## 0.4.3 (2026-12-19)

- **Fixed:** Worktree scans on mounted volumes: listing and cleanup skip system folders such as `System Volume Information` and inaccessible entries, and keep reporting readable worktrees. Skipped entries are reported by name and reason, including registered checkouts that deny access. The supported core range is unchanged.

### Upgrade notes

See [changelog/0.4.3.md](changelog/0.4.3.md) for the upgrade steps.

## 0.4.2 (2026-12-18)

- **Changed:** Worktrees supports Dodd core 0.62.x and 0.63.x and keeps support for 0.60.x and 0.61.x.
- **Changed:** The README shows the Worktrees register, installation steps and a diagram of how the pack connects to Dodd.
- **Security:** Updated Zod to 4.6.6 and esbuild to 0.28.1. CI tests core 0.60.0 and 0.61.0 and checks every pull request for missing, changed or obsolete bundles.

### Upgrade notes

See [changelog/0.4.2.md](changelog/0.4.2.md) for profile validation changes and upgrade steps.

## 0.4.1 (2026-12-16)

- **Changed:** Supports core 0.61: `host.core` is now `>=0.60.0 <0.62.0` (was `>=0.60.0 <0.61.0`), so Worktrees stays active on core 0.60.x and 0.61.x.
- **Fixed:** The Worktrees page keeps branch names visible beside the inspector, no longer reports unchecked pull requests as zero, and puts the destructive cleanup command in its own group; `dist/provider.cjs` is rebuilt so the fixes ship.
- **Fixed:** The Worktrees page shows when it last scanned as a relative time plus a formatted local time, not a raw UTC instant.

### Upgrade notes

See `changelog/0.4.1.md` for the steps (Before, After, Verify).

## 0.4.0 (2026-12-15)

- **Changed:** First public release, from the Dodd-Zone organization: `host.core` is now `>=0.60.0 <0.61.0` (was `>=0.51.0 <0.54.0`), tested on core v0.60.0. CI uses hosted runners and an anonymous core checkout; the repository starts from one snapshot commit. No command, page, tool or job changed.
- **Removed:** `scripts/check-moves.mjs`, its self-test and `scripts/moves.json`: they compared `src/` with the core's old history, which the public repository does not carry.

### Upgrade notes

See `changelog/0.4.0.md` for the steps (Before, After, Optional, Verify).

## 0.3.1 (2026-12-15)

- **Changed:** Supports core 0.53: `host.core` is now `>=0.51.0 <0.54.0` (was `>=0.51.0 <0.53.0`), tested on core 0.51.0 and core 0.53.0. No code change.

### Upgrade notes

See `changelog/0.3.1.md` for the steps (Before, After, Optional, Verify).

## 0.3.0 (2026-12-14)

- **Added:** MCP read tools: `wt_list`, `wt_status` and `wt_attention` are pack tools on core 0.51, limited to the projects the owner grants.
- **Added:** MCP create and cleanup: `wt_create` and `wt_cleanup` return as granted pack tools; cleanup previews unless confirmed.
- **Changed:** On Dodd 0.52 the Stop hook runs only the check commands you approved on the Review page; an unapproved list runs nothing. On core 0.51 nothing changes.
- **Changed:** `host.core` is now `>=0.51.0 <0.53.0` (was `>=0.50.0 <0.52.0`): tested on core 0.51.0 and core stage; core 0.50.x holds this release.

### Upgrade notes

See `changelog/0.3.0.md` for the steps (Before, After, Optional, Verify).

## 0.2.2 (2026-12-14)

- **Added:** License the pack under MIT (LICENSE file and license field).
- **Changed:** The built bundles carry the license notices for the bundled yaml (ISC) and zod (MIT), and the docs no longer cite private pull request numbers.
- **Fixed:** wt cleanup no longer deletes through links: every symlink or junction in a worktree is removed as a link before Git removes the worktree, so what it points to survives.

### Upgrade notes

See `changelog/0.2.2.md` for the steps (Before, Automatic, After, Optional, Verify).

## 0.2.1 (2026-12-13)

- **Fixed:** Keep Worktrees available across the Dodd 0.51 upgrade — the Worktrees 0.2.1 pack supports core 0.50.x and 0.51.x.

### Upgrade notes

See `changelog/0.2.1.md` for the steps (Before, Automatic, After, Optional, Verify).

## 0.2.0 (2026-12-10)

- **Added:** The `dodd wt` engine, its CLI, the Stop-hook verify logic, their self-tests and `docs/worktrees.md` are now in the pack, copied unchanged from the core, with a `dodd.pack/1` manifest, a build and CI.
- **Added:** The pack now provides `dodd wt`, the Stop-hook verify, a Worktrees page with an inspector, Today rows and task chips, fed by a new `worktree-scan` job; `worktree-health` runs the pack's own engine.
- **Fixed:** Before the first scan, the Worktrees page now says how to fill it at once (Run now on worktree-scan in System, Jobs, or `dodd wt scan`) instead of only "No worktree scan yet".
- **Fixed:** The `worktree-scan` job now declares where it writes, so the core accepts it and the scheduler runs it; a pack self-test loads every job config with the core's own job-config loader.

### Upgrade notes

See `changelog/0.2.0.md` for the steps (Before, Automatic, After, Optional, Verify).
