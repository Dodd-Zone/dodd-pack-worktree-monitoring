# Worktrees (`dodd wt`)

`dodd wt` creates, lists, lands and cleans up git worktrees of the repos you
work on, from per-project profiles in the workspace. Claude Code, Codex and
the dashboard call the same code (`services/wt`, package `@dodd/wt`); the Dodd
MCP server exposes it as `wt_list`, `wt_status`, `wt_attention`, `wt_create` and
`wt_cleanup` (see "MCP tools" below). Landing stays a CLI step.

```
node <core>/ops/scripts/wt.mjs <command> ...      # or: node <core>/services/wt/bin/wt.mjs
```

It needs the workspace: `DODD_HOME` (set user-wide on an install), or `--home <workspace>`.

## Two kinds of checkout

- **The workspace is the one shared-state checkout.** Sessions start there and
  write tasks, activity, session logs and mission content there. It is never
  worked on in a worktree: leave the desktop app's per-session Worktree toggle
  **off** for sessions started in the workspace. A worktree of the workspace
  strands session logs and content in a copy the dashboard does not read.
- **Code changes happen in worktrees of the target repo**, made by `wt create`,
  never by hand, and never in a base or protected checkout.
- **Dodd's own repos follow the same rule.** The dev clones are the bases and
  stay clean on `main`; each change gets a `wt` worktree on `feat/` or `fix/`.
  The core's worktrees branch from `origin/stage` (its profile's `baseRef`), and
  `wt land` opens their PRs into `stage`; `main` takes only release merges
  ([shipping.md](shipping.md), "Releasing").
  The prod checkouts the dashboard runs from are `protected` and take only
  releases ([shipping.md](shipping.md)).

## Profiles

For a version 1 [project manifest](project-context.md#portable-manifest-and-machine-registry),
opt a repository into Worktrees with `repos[].packs.worktrees` (an empty
mapping uses defaults). Put portable verification, setup, branch and landing
settings there. The matching private `.dodd/machine.yaml` repository entry
supplies `base`, optional `ghUser` and `packs.worktrees` overrides such as
protected checkout paths. Worktrees validates these settings when loading
the profile. Private `packs.worktrees` at the root of the machine registry
can supply `wtRoot` and the other Worktrees defaults. The legacy defaults
file still works when that section is absent.

A repository without a local base binding is skipped with a diagnostic.
Worktrees refuses duplicate profiles for a project or a clone assigned to
multiple profiles when any of them is canonical. Before creating a canonical
worktree, it checks the clone's configured GitHub remote, any linked task's
project (by key, name or former alias) and that no other project's registered
directory or clone overlaps the clone. Before landing it checks the fetch and
push destinations and reports the GitHub CLI account (used for pull request and
API calls) and repository before network writes. Use a remote URL that
identifies GitHub directly or resolves to one through Git configuration.
Git push continues to use Git's configured credentials, which are not the CLI
account. For HTTPS with the GitHub CLI credential helper the report names that
helper's active account, and the land stops when it is not the repository's
`ghUser`. For any other helper or SSH it says the push identity is not verified.
The Stop hook, the git guard and the MCP Worktrees tools find canonical
repositories through the private machine registry as well as legacy profiles.

The `remote-heads` job (every 10 minutes) reads the same profiles and watches
each repository whose `baseRef` is `<remote>/stage`. It names a repository that
has no local clone binding. A file that cannot be read or is invalid is named
with the reason, the other repositories are still watched, and the run fails.
With invalid defaults only repositories with their own `baseRef` can be on
`stage`. The job does not need `wtRoot`. In a workspace where nothing uses
Worktrees (no defaults, profile or project that opts in) a broken project file
is named and the run succeeds.

The following legacy profile layout remains readable.

Repository configuration belongs to each project. Shared worktree defaults
live in the projects directory:

```
<workspace>/content/projects/_defaults.yaml      shared values
<workspace>/content/projects/<slug>/project.yaml one per project, listing its repos
<workspace>/content/projects/<slug>/README.md    project information
```

A `project.yaml` names its project key in the `project` field, and the key
must be listed in `content/tasks/settings.yaml` when that file lists projects.
Existing `profiles/<PROJECT-KEY>.yaml` files and `profiles/_defaults.yaml`
remain readable. Do not configure the same project in both locations.
Repo names must be unique across all files. The loader
checks every file and reports every problem at once, with the file and field.

`_defaults.yaml`:

```yaml
wtRoot: C:/Users/<you>/Projects/.wt   # required, absolute: worktrees go to <wtRoot>/<repo>/<slug>
branchPrefix: { feature: feat/, fix: fix/ }   # default
baseRef: origin/main                 # default for repos that do not set one
prAssignee: "@me"                    # gh pr create --assignee; default "@me"; a repo may override it
cleanupMinAgeDays: 3                 # cleanup never removes a younger worktree; default 3
```

`<slug>/project.yaml`:

```yaml
project: APP
repos:
  - name: my-app                     # unique; the folder name under wtRoot
    base: C:/Users/<you>/Projects/my-app        # absolute: the base clone worktrees come from
    remote: my-org/my-app            # owner/name or a GitHub URL; used for gh --repo
    protected:                       # absolute paths nobody edits (e.g. a prod checkout)
      - C:/Users/<you>/Projects/my-app-prod
    branchPrefix: { feature: feat/, fix: fix/ }   # optional; else the defaults
    baseRef: origin/main             # optional; the remote name is the part before "/"; worktrees branch from it, `wt land` opens the PR into its branch (dodd-core: origin/stage)
    copy:                            # gitignored files to copy in; contents never printed
      - { from: .env, to: .env }                  # from: relative to base ...
      - { from: C:/Users/<you>/secrets/.env.tc, to: .env.tc }   # ... or absolute
    setup: link-node-modules         # | none (default) | any shell command
    verify:
      quick: [ "npx tsc --noEmit", "npm run lint" ]
      full:  [ "npm test" ]
      deep:  [ "npx vitest run --sequence.shuffle --sequence.seed={seed}" ]   # optional: only --deep and T4 land ("Deep verify")
      generated: [ "release/**" ]    # optional: generated paths the gaming check, {changed} and T4 test-deletion ignore
      seed: env                      # env (default): export DODD_TEST_SEED | off
    flaky:                           # optional ("Deep verify")
      quarantine:
        - { test: src/x.test.ts, reason: "ISSUE-1234 race in the fixture", until: 2026-12-01, by: maintainer }
    review:                          # inputs for review routing ("Review tiers")
      high-risk: [ ".github/**", "migrations/**" ]
      run-app: [ "web/**" ]
    landing: pr                      # pr (default) | ff-main | none
    ghUser: my-personal-login        # optional: every gh call wt makes for this repo runs as this gh account
    prAssignee: my-personal-login    # optional: overrides the defaults' prAssignee for this repo
    worktrees: true                  # false: worked on in place (the workspace)
    protectedBranches: [ main ]      # optional: the git guard denies any `git push` that updates these branches of `remote` (main of Dodd-Zone/dodd is built in)
```

Notes:

- **`copy`**: a missing source is skipped with a warning, and so is a folder: list its files. A target that is not
  gitignored in the repo is refused, so a credential copy can never be committed.
  A target that already exists (a tracked file) is left alone.
- **`setup`**: `link-node-modules` makes `<worktree>/node_modules` a link to the
  base's `node_modules` (an NTFS junction on Windows, which needs no admin
  rights; a directory symlink elsewhere). The repo must gitignore `node_modules`,
  or setup is skipped. A folder-only pattern (`node_modules/`) matches a junction
  but not a symlink, which git sees as a file; when the link still shows as
  untracked, `wt create` adds `/node_modules` to the repo's local
  `.git/info/exclude` (never committed, shared by its worktrees) and says so, and
  if git would still track it the link is removed again. It is fast but shared: a dependency
  change needs an install in the base. It suits a single-package repo; a pnpm
  monorepo needs an install command instead. Any other value is a command run in
  the new worktree.
- **Commands** (`setup`, `verify`) run through the platform shell: `cmd.exe` on
  Windows (write `%VAR%`), `/bin/sh` elsewhere, with the worktree as the working
  directory.
- `review` feeds review routing: `high-risk` globs make a change T4, `run-app` globs T3 (see "Review tiers").
- **`ghUser`** (a GitHub login): every gh call wt makes for this repo (`pr list`
  for PR state in `list`, `status` and `cleanup`; `pr create` and `pr ready` in
  `land`) runs with `GH_TOKEN` set to `gh auth token --user <ghUser>`, over any
  `GH_TOKEN` in the environment and over `DODD_GH_ACCOUNTS`. The token is looked
  up once per run and never printed or written. When gh has no such account
  signed in, the command stops with `<repo>: gh has no token for account
  "<ghUser>"` and how to fix it: there is no fallback to the default account.
  `land` checks it before it rebases or pushes; `list --no-pr` still works.
  Use it for a repo the machine's default gh account must not touch.
- **`prAssignee`** on a repo overrides the defaults' `prAssignee` for its PRs
  (and the reviewer `land` names for a T4 PR).
- Unknown keys are rejected (every schema is strict), so a profile can use a key
  only once the installed core knows it.

`wt profiles` checks the profiles without changing anything: the schema, that
each base exists and is a git repo, that its remote matches `remote`, that
`baseRef` resolves locally (no fetch), and whether copy sources and the base's
`node_modules` are there.

## Commands

When looking for unregistered worktrees, list, scan and cleanup skip
`System Volume Information`, `$RECYCLE.BIN` and `_devdrive-check` directly under
`wtRoot` (any casing). A permission denial on a child skips that entry.
This also applies to Git-listed checkouts. `wt scan` reports skipped names, reasons
and a count, available as `skipped` and `skippedCount` with `--json`.
If listing the root fails, the scan keeps the previous rows and reports the error.

| Command | Does |
|---|---|
| `wt profiles [--json]` | Validate the profiles (read-only). Exit 1 if a repo has a problem. |
| `wt create <repo> <slug> [--task T-NNNN] [--fix] [--from <ref>] [--no-fetch]` | `git fetch --prune`, then `git worktree add --no-track -b <prefix><slug> <wtRoot>/<repo>/<slug> <baseRef or --from>`; copy, setup; append a record; print the absolute path, the `git -C` form and how to add the folder to the session ("Add the folder to the session"). `--fix` uses the fix prefix. A failed fetch is a warning (the last fetched ref is used). When the calling session has a presence record, its `worktree` and `branch` are set ([tasks-and-mcp.md](tasks-and-mcp.md), "Who is working now"). |
| `wt list [--all] [--no-pr] [--json]` | Worktrees under `wtRoot` of every profiled repo, plus folders under `wtRoot` git does not know. `--all` adds every other worktree of the profiled repos and their base clones. Each row: branch, dirty count, unpushed count (commits on no remote ref), upstream (or gone), merged into `baseRef`, PR state (`gh pr list --head`, skipped when gh is missing or with `--no-pr`), task, recorded session, age. |
| `wt status <path> [--json]` | One worktree: the list row plus ahead/behind `baseRef`, the verify commands and the landing mode. |
| `wt land <path> [--title <t>] [--body-file <f>] [--draft] [--run-missing] [--json]` | For `landing: pr` only. Refuses uncommitted changes, and the base branch, the default branch and the protected ones. Fetches and rebases onto `baseRef` when that has moved (a conflict aborts the rebase, leaves the branch as it was and lists the files; "What `wt land` never loses"), then runs `verify.quick` in the worktree (stops on the first failure; nothing is pushed), requires the evidence level of the review tier (T3 full, T4 full or deep: "Deep verify"; `--run-missing` runs it, else it stops before pushing), pushes with `-u --force-with-lease` over exactly the commit it checked, and opens a PR (`gh pr create --assignee <prAssignee>`) whose body holds the verify evidence: each command, its exit code and its output tail. The body also holds the review tier; a T4 change is always opened as a draft and raises a question for you ("Review tiers"). An already open PR is reused (a T4 one is turned back into a draft if it was marked ready). The record gets the PR URL. The body is kept in `.dodd/wt/pr-bodies/`. Once a PR is opened or updated, the calling session's presence record (if it has one) gets `worktree`, `branch` and the PR in `landed[]` (newest first, at most 5, one per PR URL), and one `session.landed` activity line is written; a refused or failed land writes neither. |
| `wt verify [--quick \| --full \| --deep] [--if-changed] [--seed N] [--json] [path]` | Run the profile's verify commands in the worktree plus the test-gaming check; write the evidence block to `.dodd/verify/`. See "Verify" and "Deep verify". |
| `wt review-tier [--harness <name>] [--json] [path]` | The review tier T0-T4 of the change and the reasons. See "Review tiers". |
| `wt cleanup [--dry-run \| --yes] [--all] [--min-age <days>] [--json]` | A dry run unless `--yes`. See below. |
| `wt cleanup --recover <absolute-path> [--dry-run \| --yes] [--json]` | Preview or remove one eligible Windows residual directory. |

`wt create`, `wt land` and `wt cleanup` stop at an option they don't have, a value for an option that
takes none (`--yes=false`) and a value too many, before anything happens. `--help` and `-h` only show
the help, wherever they stand.

Rebase comes before verify so the evidence is for the commits that get pushed.

### What `wt land` never loses

`wt land` rebases and pushes with force. Before that it looks for work this would cost, and stops
with nothing changed or pushed. The message names the command that goes on from there.

| It stops when | What to do |
|---|---|
| the branch on the remote has commits this branch never had, someone else's or from another machine | take them in with the command it names; or use another branch name |
| a rebase begun earlier is not finished, as after a `wt land` that was killed | the message names `git rebase --quit`, `--continue` or `--abort` |
| the base has moved and a merge commit of the branch holds a change of its own, such as a solved conflict | `git merge <baseRef>` instead of the rebase |
| the base has moved and the rebase would write over an ignored local file, or delete it | move the file out of the worktree |

What you replaced yourself, with an amend, a squash or a rebase, does not stop it. Neither does a merge
exactly as Git makes it, or your own commits moved onto the base, such as by "Update branch" on GitHub.
To tell a merge like that, Git 2.35 or newer is needed; with an older one, a branch with a merge commit
stops when the base has moved. To tell moved commits, Git 2.40 or newer is needed; an older one stops.

When someone took one of your commits off the branch on the remote, landing puts it back, because your
branch still has it. A `note:` line in the output names it.

## Add the folder to the session

A session that starts in the workspace and works in a worktree of another repo
does not see that repo's skills or instructions. `wt create` therefore ends
with how to add the worktree folder to the session working on it, and
`wt_create` (and `wt create --json`) returns the same as `addFolder: { path,
desktop, cli, codex, note }` so an agent can ask the user or call its
directory-request tool. An agent never adds a folder by itself: the user
approves it in the harness (the desktop app may grant a folder inside a trusted
workspace in bypass or auto mode). The `dodd:add-folder` skill walks it.

| Harness | How |
|---|---|
| Claude desktop | "+" > "Add folder", or the session's directory-request tool with the path |
| Claude CLI | `/add-dir <path>` mid-session, or `claude --add-dir <path>` (pipe the prompt on stdin: `--add-dir` takes several values and swallows a trailing prompt) |
| Codex | `codex --add-dir <path>` only makes it writable; for the repo's AGENTS.md start a Codex session in it, `codex -C <path>` |

What loads from an added folder (Claude Code CLI trial 2026-11-06; in the
desktop app only skills were checked):

| From the added folder | Loads? |
|---|---|
| `.claude/skills/` | Yes (CLI and desktop) |
| `CLAUDE.md` | Only with `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` in the environment (CLI; desktop untested) |
| `AGENTS.md` | No, even with the variable (Claude Code docs) |
| `.claude/settings.json` hooks | No |
| Other settings, path-scoped `.claude/rules/` | Did not load in the trial |

So an agent reads the repo's `CLAUDE.md` and `AGENTS.md` itself after adding
the folder, and runs the repo's checks itself, since its hooks do not run. The
text lives in `services/wt/src/add-folder.ts`.

A path that needs quotes is printed as one argument: by the Windows argument rule
on Windows (double quotes), in single quotes elsewhere. Other paths are printed as they are.

## What is masked

`***` replaces two kinds of values (`src/mask.ts`):

- the user info of a URL: `https://***@host/owner/name`. The rest of the URL stays, and so
  does the login `git` (`git@github.com:owner/name`, `ssh://git@host/...`);
- known token shapes: GitHub (classic, fine-grained and app tokens), GitLab, Slack, AWS, Google,
  npm, Stripe, Telegram and model provider keys, JSON web tokens, the value of a Basic or Bearer
  `Authorization` header, and private key blocks (PGP ones too) up to their END line. A block with
  no END line is masked up to the last line that looks like part of the key.

A repository or branch name that only starts like a token (`sk-admin-dashboard-frontend`) stays,
because its parts are words.

This covers the profile remotes wt prints, profile errors that quote the file, the output of the
commands it runs (setup, verify, git and gh), the evidence files, the `--json` and MCP results that quote them, and the title and
body of the PR `wt land` opens, your `--body-file` text included. Output is masked before it is
cut to its last lines.

Not recognized: a password that stands alone, with no URL and no known shape, and one with a raw
`<`, `>`, `"`, backtick or space in a URL that is not in single quotes (Git's own messages quote it).
A command line written in a profile is shown as written outside the PR body: keep such values in
the environment.

## Verify

```
wt verify [--quick | --full] [--if-changed] [--json] [path]     # path: default the current directory
```

Runs the profile's commands in the worktree (the working directory is the
worktree root): `--quick` (the default) runs `verify.quick`, `--full` runs
`verify.quick` then `verify.full`. A failing command stops the run; the rest are
listed as not run. Each command's exit code, time and last 40 lines of output go
into an **evidence block**, which is printed and written to
`<workspace>/.dodd/verify/<repo>/<branch-slug>.md` (with a `.json` beside it:
the same data plus a fingerprint of the worktree after the run). Exit 0 when
everything passed, 1 when a command or the test-gaming check failed, 2 for a
usage or profile error (including a path that is no worktree of a profiled repo).

`--if-changed` runs nothing when the worktree has no changes against its
`baseRef` merge base, or when its fingerprint (HEAD, `git status`, the diff
against HEAD, untracked file contents) equals the one saved by the last verify
(a quick run does not count for `--full`). The Stop hook uses it.

**`verify.full` equal to CI, for the core.** `node ops/scripts/ci-local.mjs` runs,
in the checkout, exactly the commands CI runs: every single-line `- run:` step of
`.github/workflows/ci.yml` except `pnpm install` (the list `release.mjs --prepare`
replays, from `ops/scripts/lib/ci-commands.mjs`), then the leak scan with
`--require-denylist`. `--list` prints the commands; `--skip <text>` (repeatable)
leaves out what `verify.quick` already ran; `--no-leak-scan` drops the scan;
`--from <n>` resumes at command n; `--keep-going` reports every failure instead
of stopping at the first. The changelog job is a PR-only check and stays a
separate command. A profile for dodd-core therefore uses:

```yaml
verify:
  quick:
    - node "%APPDATA%\npm\node_modules\pnpm\bin\pnpm.mjs" -r typecheck
    - node ops/scripts/leak-scan.mjs
  full:
    - node ops/scripts/changelog-check.mjs --base origin/stage
    - node ops/scripts/ci-local.mjs --skip typecheck --no-leak-scan
```

A worktree branched before `ci-local.mjs` reached `stage` does not have the
script, so its `--full` fails until it is rebased onto `origin/stage`.

**The test-gaming check** is part of every verify. It diffs the worktree,
uncommitted and untracked files included, against the merge base with `baseRef`
(local refs, no fetch) and fails on:

- a deleted test file (a rename is fine);
- an added skip or focus marker in a test file: `.skip(`, `.only(`, `xit(`,
  `xdescribe(`, `xtest(`, `fdescribe(`, `@Ignore`, `[Ignore]`,
  `[Fact(Skip = ...)]`, `pytest.mark.skip`;
- fewer assertion lines (`expect(`, `assert...`) in test files than before, summed
  over the diff.

Test files are matched by path: a `test/`, `tests/`, `__tests__/`, `spec/`,
`e2e/` or `cypress/` folder, `*.test.*`, `*.spec.*`, `*.cy.*`, `selftest.*`,
`test_*.py`, `*_test.py|go`, `*Test(s).java|kt|cs`. The constants are
`TEST_FILE_PATTERNS`, `SKIP_MARKERS` and `ASSERTION_RE` in
`services/wt/src/verify.ts`. When a finding is intended (a test removed with
its feature), a line `verify-allow: <reason>` in the latest commit message of
the branch lets it through; the findings and the reason stay in the evidence for
the reviewer. Write fixtures that need a marker by concatenation (`"x" + "it("`)
so the core's own tests do not trip the check.

## Deep verify

```
wt verify --deep [--seed N] [--if-changed] [--json] [path]
```

**Levels.** Verify levels are ordered `quick < full < deep`: `--full` runs
`verify.quick` then `verify.full`, `--deep` runs quick, full, then `verify.deep`
(meant for slow or randomized checks: shuffled test order, mutation testing on
the changed files). Each command in the evidence is tagged with its level and a
status, `pass`, `fail` or `skipped`. The sidecar records the level (and still
writes `mode`, equal to it, for older readers; a sidecar without `level` is read
as its `mode`). `--if-changed` skips only when the fingerprint matches **and**
the saved level is at least the one asked for: quick evidence does not count for
`--full` or `--deep`, full does not count for `--deep`, deep counts for all three.
The Stop hook runs quick only and never runs full or deep (its selftest checks it).

**Seed.** Every run picks a random 32-bit seed (`--seed N` replays one), exports
it as `DODD_TEST_SEED` to every command (unless the profile sets `verify.seed:
off`), expands `{seed}` in commands, and writes it into the evidence with the
replay command (`wt verify --deep --seed N`). A test stack reads it where it
randomizes: fast-check `fc.configureGlobal({ seed: Number(process.env.DODD_TEST_SEED) })`,
vitest `--sequence.seed={seed}`.

**Placeholders**, expanded in any verify command before it runs:

| Placeholder | Expands to |
|---|---|
| `{seed}` | the run's seed |
| `{changed}` | the files that exist and differ from the merge base with `baseRef` (committed, uncommitted, untracked), minus `verify.generated`, each double-quoted |
| `{changed:<glob>}` | the same, filtered by a profile glob (`{changed:src/**/*.ts}`) |

A command whose changed-file placeholder expands to nothing is **skipped** (a
`skipped` line in the evidence, "no changed files match <glob>"), never run with
an empty argument. On Windows a command longer than 8000 characters after
expansion fails with a message instead of hitting cmd.exe's limit; narrow the glob.

**`verify.generated`** lists generated paths (for example a repo's `release/**` mirrors of its plugin sources).
Under them, test-gaming findings are reported as information and do not fail
verify (a deleted mirror is a rebuild, not gaming); assertion counts of
generated test files are summed apart from the real ones; `{changed}` leaves
them out; and a test file deleted under them is not a T4 reason (the other T4
rules still apply there). Deleting the source test still fires. Because
`generated: ["src/**"]` would hide everything, the key is as sensitive as
quarantine (below).

**`flaky.quarantine`** lists test files whose failure is reported but should not
fail verify. Every entry needs `test`, `reason`, `until` (a real date,
`YYYY-MM-DD`) and `by`; an entry without them is a profile error. Quarantine is
data, never a `.skip` in a test file (that is exactly what the gaming check
fails on). In this release the entries are **listed only**: the evidence shows
each one as active or as expired (an expired entry is ignored), and the tests
still run and fail as usual. Running quarantined tests apart and reporting
their results (vitest and `node --test` adapters), reruns and the `flaky`
status come later.

**Who may edit `generated` and `quarantine` (decision V-N1).** Profiles live in
the workspace, outside any repo diff, so a review tier cannot see an edit to
them. A guard lesson (`profile-quarantine-guard` in the workspace's
`content/vault/lessons/`) asks for confirmation before a Bash or PowerShell
write to `profiles/<KEY>.yaml`. The lessons hook's PreToolUse matcher leaves
out `Edit`, `Write` and `MultiEdit` on purpose (a node start on every file edit),
so edits made with those tools are not gated by it; the lesson's prompt
keywords and the coordinator's review of workspace commits cover them.

**Evidence `wt land` requires (decision V-N2).** `land` still runs `verify.quick`
after the rebase. Then, from the review tier:

| Tier | Evidence required before the push |
|---|---|
| T0, T1, T2 | land's own quick run |
| T3 | a passing `verify --full` |
| T4 | a passing `verify --full`, or `verify --deep` when the profile defines `verify.deep` |

The evidence must be for the rebased worktree exactly (same fingerprint),
at that level or higher, and passing. Otherwise `land` stops before pushing
and names the command (`dodd wt verify --full <path>`), or with `--run-missing`
runs that verify itself and stops if it fails. Evidence from before the rebase
counts only when the rebase changed nothing, so the usual order is to rebase
(or land once), verify, then land. Every `fix/` branch is T3, so routine fixes
now need full evidence too. The PR body says which level was required and how
it was met (saved evidence or `--run-missing`, the time and the seed). A failure
to compute the tier never blocks landing and then asks for quick only.

## Review tiers

```
wt review-tier [--harness <name>] [--json] [path]     # path: default the current directory
```

Picks one review tier for a worktree's change (committed, uncommitted and
untracked files, against the merge base with `baseRef`) and prints it with the
reasons. `wt land` computes it after the rebase and verify, writes a
"Review tier" section into the PR body, and enforces T4.

| Tier | When | What it needs |
|---|---|---|
| T4 human review | a profile `review.high-risk` glob; a built-in risky path (`.github/workflows/`, other CI config, `migrations/`, `auth`/`oauth`/`sso`/`saml`/`jwt`/`login`/`credentials`/`secrets` path segments, `.env*` but not `.env.example`, production config); a deleted test file | a person; the PR is a draft and nothing merges without them |
| T0 none | docs or content only (`*.md`, `*.txt`, `*.rst`, `docs/`, `content/`) | verify only |
| T3 run it | a profile `review.run-app` glob; a bug fix (a branch on the profile's fix prefix, or a `fix:` / `fix(scope):` commit) | start the app or the failing repro and attach the proof |
| T2 cross-model | more than `LARGE_CHANGE_LINES` (300) changed lines; authored by Codex (the worktree record's harness, `--harness codex`, or a `Co-Authored-By: ... Codex` trailer) | another model reviews: Claude reviews Codex output, Codex reviews Claude only as a second opinion |
| T0 none | fewer than `SMALL_CHANGE_LINES` (20) changed lines | verify only |
| T1 agent review | anything else | `/code-review` in a fresh context |

**Order.** plan.md's table lists T0 first with "first match wins", but T1
("ordinary code change") matches everything, so a literal reading could never
reach T2 to T4, and a 5-line change that deletes a test would be T0. The rules
are therefore tried from the highest risk down, in the order of the table above
(`REVIEW_ORDER` in `services/wt/src/review.ts`); the first group that matches
sets the tier. Docs-only sits just below T4, so a large docs change stays T0
unless it touches a high-risk path. Every rule that matched is reported ("also
matched"), so a reviewer sees the size of a T3 change too. Thresholds and
patterns are exported constants, starting values to tune from real PRs.

**What `wt land` does with it:**

- The PR body gets `## Review tier: <tier> (<name>)`, what it needs, the reasons
  and the other matches, above the verify evidence.
- **T4:** the PR is always opened with `--draft`, the body and the printed
  message say that the `prAssignee` (or "a person", when it is `@me`) must
  review it before it is marked ready or merged, and one question for you is
  raised (`asked_by` the worktree's task, else its session, else `wt-land`;
  once per PR URL). When `land` runs again on an open T4 PR that someone marked
  ready, it turns it back into a draft (`gh pr ready --undo`); if that fails,
  `land` reports failure and says to convert it by hand.
- A failure to compute the tier never blocks landing; the PR is then opened
  without the section.

## Verify on Stop

The `dodd` plugin's Stop hook (`plugins/dodd/hooks/verify-hook.mjs`) runs at the
end of every turn:

1. It finds the workspace (`DODD_HOME`, else the folder above the session's cwd
   with `dodd.config.yaml`) and reads `wtRoot` from `profiles/_defaults.yaml`.
   No workspace, no profiles, or no candidate worktree: it exits at once
   without starting `wt` (a few milliseconds).
2. Candidates: the session's cwd when it is inside `<wtRoot>/<repo>/<slug>`, and
   every worktree `.dodd/worktrees.jsonl` records for this session id (not
   removed). A folder under `wtRoot` that is no worktree of a profiled repo is
   ignored.
3. For each, `wt verify --quick --if-changed` (`wt hook-verify`: only the approved commands, see "Pinned checks"): a worktree untouched since its
   last verify, or with no changes against its base, is skipped.
4. On a failure it blocks the stop (`{"decision": "block", "reason": ...}`) with
   the failing command, its exit code, its last 15 lines (or the test-gaming
   findings) and the evidence path, so the agent fixes it before it hands back.

Loop guards: at most **2** blocks in a row per session. The counter
(`.dodd/verify/sessions/<session>.json`) starts again on a Stop whose
`stop_hook_active` is false. After two blocks it only shows a system message.
A continued stop with nothing changed reruns nothing and does not block, so an
agent that cannot fix the failure is never trapped. (Claude Code also caps
consecutive Stop continuations at 8, `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`.)

Cost: the hook runs the profile's whole `verify.quick` once per change, so keep
`verify.quick` to what is fast and always true for work in progress; a check
that only passes at landing time (a changelog line, say) blocks every turn
until it holds and belongs in `verify.full`. The hook entry's timeout is 600 s;
the hook's own deadline per worktree is `DODD_VERIFY_TIMEOUT_S` (default 480),
after which it gives up and allows the stop with a system message.

### Pinned checks (Dodd 0.52 and later)

The Stop hook starts commands on its own, so on a core with protected activation it runs only
the command list **you approved** on the dashboard's Review page (`/review/activation`), not
whatever the working profile says now. The hook calls `wt hook-verify`, which reads the repo's
group `check:<PROJECT>/<repo>` (every list the pack may run, as `{ label, command }`: `setup`,
`verify.quick`, `verify.full`, `verify.deep`, in that order) and asks the core:

| State | What runs | The hook prints |
|---|---|---|
| `match` | the approved list, which is the working one | nothing |
| `differs` | the **approved** list; the edit waits in Review | one line: the commands differ, the change waits on Review |
| `new` (never approved), `paused` (no usable approval state), `damaged` | nothing; the stop is allowed | one line naming `/review/activation` |

The hook stays fail-open for the session and fail-closed for the unapproved command.
`wt checks [--observe] [--json]` lists every profiled repo's resolved commands and whether they
match; `--observe` records them so the Review page can show them (the `worktree-scan` job does it
every run). Recording gives no authority: the hook compares the commands it resolved itself with the
approved list. What `wt verify` and `wt land` run is **not** pinned: they are your own shell, and
they only record in the evidence (`checkPin: { state, digest }`, and a "check pin" line) whether the
commands were the approved ones. The pin covers the command line, not the program it runs: `pnpm test`
is pinned, what `pnpm test` runs is the repository's own code. On a core without protected
activation (core 0.51) the working profile runs as before (0.3.0) and the evidence says `unavailable`. A core that has the package but cannot use it, or refuses the repo's key (a repo name over 160 characters, say), is `invalid`, never `unavailable`: the hook runs nothing, prints one line and allows the stop, and the evidence records why.

| Variable | Effect |
|---|---|
| `DODD_VERIFY_ON_STOP=0` | Turn the Stop hook off. |
| `DODD_VERIFY_TIMEOUT_S` | Seconds one worktree's verify may take in the hook (default 480). |

## Cleanup policy

A worktree is removed only when **all** of these hold:

- it is clean (`git status --porcelain` empty), and everything in it can be read. A folder without the rights to
  list it or to look into it keeps the whole worktree (`can't be read: ...`);
- Git's answers are about this folder: a worktree whose Git setting (`core.worktree`) points to another folder, whose
  `.git` file belongs to another repository, or whose folder is itself a link is kept;
- it has no unpushed commits (every commit is on some remote ref);
- its branch is merged into `baseRef`, or its PR is merged **into the base branch** or closed (squash merges count
  through the PR; a PR of a stack that was merged into another branch keeps the worktree and its branch, until Git finds the
  commits in `baseRef`, and so does one where GitHub does not say which branch got it)
  **and holds HEAD**: HEAD is the PR's last commit or came before it. Work committed after the merge, pushed
  or not, keeps the worktree (`new commits after PR #n was merged`). When the PR's last commit is not in the
  clone, `gh pr view` is asked for the PR's commits; when that can't be told either, the worktree is kept
  (`can't tell whether PR #n holds the last commit`);
- it is at least `cleanupMinAgeDays` old (default 3; `--min-age` overrides), so a fresh, empty worktree is never swept away;
- it is not a base clone or a `protected` path;
- it is not locked (`git worktree lock`);
- Dodd made it: its path has a creation record from `wt create` for this repository;
- it has no submodule, because Git does not remove such a worktree;
- no other worktree or repository lies inside it, also not in an ignored folder, and no bare repository: Git would delete that one too, locked or not. A worktree that Git lists there counts also when its `.git` file is gone;
- it holds no **ignored files** that would be lost, because Git deletes them without asking. Three kinds don't count: whole folders that tools fill again (`node_modules`, `dist`, `build`, `out`, `target`, `coverage`, `.cache`, `.next`, `.turbo`, `.venv`, `__pycache__` and the like), files such as `*.tsbuildinfo`, and a file from the profile's `copy` list that still equals its original. Move or delete the named files, then run cleanup again.
  A folder counts as one that tools fill only when the ignore rule names it: `out/` does, but with `private` ignored
  `private/out` is kept like any other work, and with `mine/*` ignored so is `mine/out`. Only `node_modules` and `__pycache__` count at any depth. The dry run
  lists every ignored folder that would go;
- no **stash** was made on its branch. Git keeps a stash when the worktree goes, but it says that work is not done. Stashes that can't be read keep it too;
- every commit in the worktree's own log is known elsewhere too. A commit made without a branch, before going back to
  the branch, is only in that log, and Git deletes the log with the worktree. Amended and rebased commits don't count, and neither do
  commits taken back with `git reset --hard`: they are in the log of the branch, and go with that log when the
  branch is deleted;
- on Windows, no folder in it has two names that differ only in upper and lower case, because Git sees one of them only;
- no rebase, merge, cherry-pick, revert or bisect in it is unfinished;
- no file in it is marked `skip-worktree` or `assume-unchanged`, because Git does not show changes in such a file.

`--all` also looks outside `wtRoot`, but it lifts none of these rules.

Everything else is listed under **Needs attention** with the reason:
locked in Git (with Git's lock reason), not made by dodd wt, uncommitted, unpushed, pushed but not merged (PR open; `, stale Nd` after 7
days with no activity on the PR), not merged with no PR, a merged or closed PR
that does not hold HEAD (or may not),
PR state unknown (gh unavailable), younger than the minimum age, registered but
missing on disk (`git worktree repair <new path>` after a move, `git worktree prune` after a deletion), or a folder under `wtRoot` that is not a
registered worktree. A folder that an earlier removal left half deleted also shows the command that finishes it
(Windows, see below). The dry run asks the same questions as the real run, so both list the same worktrees.

**Who made a worktree.** `wt create` writes the creation record as soon as Git has made the worktree,
before the setup command. It also writes a marker, a file named `dodd-wt`, into the worktree's own Git folder, and
the record repeats its text. Git deletes that folder with the worktree, so a later one at the same path has no such
marker. A worktree from before the marker counts when its folder is not newer than the record; on a disk that keeps
no creation times that can't be told, and it is kept. A worktree made with `git worktree add` or by another program has no record:
cleanup lists it and never removes it. The same goes for a record of another repository or path (a
worktree moved with `git worktree move`), for a worktree made by hand where a recorded one used to be,
and for every worktree when `.dodd/worktrees.jsonl` cannot be read. Remove those yourself: `git worktree remove <path>`. Git deletes
ignored files such as `.env` without asking, and on Windows it empties the folder a link points to. So look for both
first, and take out a link with `cmd /c rmdir "<path>\node_modules"`, which leaves the folder behind it alone.

Removal never uses `--force`. For each worktree, in order:

1. A **ledger line** is appended to `<workspace>/.dodd/wt-ledger.jsonl` and
   printed: `{time, repo, path, branch, head, remoteBranchExists, pr, reason, undo}`.
   `undo` is the `git worktree add` command that brings the head back.
2. Git and the folder are asked again. If the worktree is locked by now, its branch or commit changed, or another
   repository, worktree or unsaved work has appeared inside it, it is kept and
   nothing in it is touched. The same is asked once more after the last link is gone; then the note names the
   links that are already removed. Every link in it, such as `node_modules`, is removed **as a link**, never
   followed: what a link points to is never touched, the link itself goes with the worktree (KI-031, Windows
   junctions). Ignored files are looked for once more right before Git starts. One saved in the moment after that
   would be deleted with the folder.
3. `git worktree remove <path>`, on Windows with `core.longpaths` on for this one command, so paths over
   260 characters are removed too. For eligible Windows paths, cleanup saves file identities
   and repository ownership before step 2 and records confirmed Git deregistration even if Git exited with an
   error. When files stay behind (a program has one open, or you have no rights to it), the worktree's last
   line says how many, names the first one and gives the next command: the recovery below, or a command to
   delete the folder by hand where the recovery cannot work. The run goes on with the next worktree.
4. `git branch -d <branch>` (the safe delete: it refuses a branch git does not
   see as merged, and says so). This runs only after complete regular removal, and only when the branch's commits are
   in `baseRef`, or GitHub says that its PR was merged into the base branch and the PR's last commit is exactly the tip of the local branch. The base branch, the default branch and the protected ones always stay.
   That covers a squash merge: the branch is then deleted without `git branch -d`, only while it still has that tip,
   and its commit and the command that brings it back are named. Otherwise the local branch **stays** and is named: after
   a PR that was closed without a merge, with another last commit, or when GitHub gives no answer. Delete it yourself
   with `git branch -D <branch>` when you don't need it.

Two cleanups at once: the second one leaves a worktree alone while the first works on it (Windows), and never deletes
the file list the first one saved. A clone, a folder or records that could not be looked at are named: `skipped ...`
in the text, `skipped` with `--json` and in the MCP answer.

### Recover a Windows residual

```text
node <core>/ops/scripts/wt.mjs cleanup --home <workspace> --recover <absolute-path> --dry-run
node <core>/ops/scripts/wt.mjs cleanup --home <workspace> --recover <absolute-path> --yes
```

Use this when Git deregistered a worktree but left files behind, or when a cleanup was cut off (a closed
terminal, a crash, Git stopped on its own, the time limit of an MCP call) while Git deleted the files. The command that cleanup names has no
`--yes`: it says which folder would be deleted, how many files are left in it, and that the branch stays. Read that,
then run it again with `--yes`. This CLI mode checks one path under the
canonical configured `wtRoot`, verifies that the owning Git repository still
matches the saved identity and that Git no longer registers the checkout,
and checks recorded session presence and the current working directory.
Recovery requires the pre-removal inventory and either a recorded deregistration
outcome or the mark that cleanup sets right before Git starts. Git deletes its own entry last, so after a cut-off
run it can still list the worktree. Then recovery also requires that some of the inventory is gone, that the
worktree is not locked, that its commit is still the same, and that nothing is staged or unfinished. It removes
the folder and lets Git end its entry. An older undo ledger line or a worktree creation record alone cannot
authorize recovery.

Every remaining entry must match its saved filesystem identity. A replaced
directory, new or changed entry, link, or unsupported filesystem
identity makes recovery refuse. The links cleanup saw before Git's removal are not
in the inventory, because cleanup removes them itself; one that is there during recovery
makes it refuse. The inventory is capped at 100,000 entries and
64 levels, and records metadata without reading file contents.

A file with several names (a package store hard links its files into `node_modules`), a
read-only file and a read-only folder can be recovered. Only the name in the worktree goes: the other names keep
the content. For files with several names and read-only files the change time and the number of names are not compared,
because deleting another name changes both. File ID, creation time, size and write time are.

Apply requires a local fixed NTFS or ReFS volume, which can be mounted as a folder, a
canonical path that starts with a drive letter, and
Windows PowerShell with permission to load the bundled C# source. ReFS promises only its
128-bit file ID to be unique, so there cleanup saves that ID of every entry before Git's
removal, and recovery reads it again through the handle that deletes the entry. The helper
walks from the volume GUID root, opening each ancestor with read sharing only.
It requests exclusive handles to the residual directory and every surviving
entry. Through those handles it checks the normalized path, attributes, link
count for files with one name, volume serial, file ID and recorded timestamps and sizes.
A file with several names inside the worktree can have one exclusive handle only: it is held
under its last name, then opened and checked again for each earlier one.
It enumerates the pinned directories to verify their contents. With the handles
held, the CLI rechecks Git deregistration, session presence and the persisted
evidence before it authorizes removal.
Unsupported filesystems, conflicting opens and unavailable
native calls cause refusal. A successful preview does not acquire these handles.

Removal works from children to parents. Each disposition uses the handle that
identified the object. Windows requires each directory to be empty. A late
arrival survives, and an interruption or refusal during removal can leave a
partially removed tree. Run the preview again to inspect it. Once the directory
is gone, its saved file list is deleted, and repeating recovery reports it absent. `wt create` deletes an old list for
its path too. The branch remains available.
See Microsoft's [CreateFileW sharing rules](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew),
[handle identity fields](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/ns-fileapi-by_handle_file_information)
and [handle disposition](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_disposition_info).

## Weekly health report

The `worktree-health` job (module `worktrees`, node, free, **off by default**;
Monday 09:30) runs `wt cleanup --all --dry-run --json --home <workspace>` and
writes `content/ops-runs/worktree-health/YYYY-MM/YYYY-MM-DD-worktree-health.md`:

- counts in the frontmatter `metrics` (`attention` counts only what needs a
  person; `kept` is every worktree cleanup keeps, `info` the information-only
  ones, `pr_stale` and `pr_active` the open PRs);
- **Removable**: each worktree cleanup would remove, with its reason and the
  `undo` command from its would-be ledger line;
- **Needs attention**: every kept worktree that needs a person, listed once
  under its most serious reason (uncommitted, unpushed, an open PR with no
  activity for `STALE_PR_DAYS` (7) days, not merged with no PR, a merged or
  closed PR that may not hold the last commit, PR state unknown, missing on
  disk, not registered, other), with all its reasons on the line;
- **Information only**: the kept worktrees with nothing to do yet: an open PR
  with activity in the last 7 days (or no `updatedAt`), and the ones that are
  only locked in Git, not made by dodd wt, or younger than the minimum age. This is the attention report's open-PR
  rule: `wt cleanup` marks a stale PR with `, stale Nd` through `prStaleDays()`,
  and the report groups by that mark. A worktree with an active PR and a more
  serious reason (uncommitted, unpushed) stays under that reason;
- the command that removes the removable ones, to run by hand:
  `node <core>/ops/scripts/wt.mjs cleanup --all --yes --home <workspace>`. It
  checks every worktree again, so it removes only what is still removable.

The job never removes anything: it never passes `--yes`, and it refuses a result
that is not a dry run. When `wt` fails (no `profiles/`, a profile error) it writes
a short report with the error and the run fails. A run takes about a minute with
about 40 worktrees (mostly one `gh pr list` per worktree).
Switch it on in System > Jobs. By hand:
`DODD_CORE_ROOT=<core> DODD_WORKSPACE_ROOT=<workspace> node <worktree-pack>/modules/worktrees/jobs/worktree-health/report.mjs [--out <file>]`.
The worktree monitoring pack supplies the report and its self-test.

## MCP tools

The Dodd MCP server (`services/mcp`, [tasks-and-mcp.md](tasks-and-mcp.md))
calls the `@dodd/wt` functions in-process, with the workspace passed
explicitly:

| Tool | CLI equivalent | Notes |
|---|---|---|
| `wt_list` | `wt list` | `all`, `repo` (filter), `no_pr`. Rows carry the attention reasons. |
| `wt_status` | `wt status <path>` | |
| `wt_attention` | (none) | The attention report below, in full. |
| `wt_create` | `wt create` | `session_id` and `harness` (`claude`, `codex`) set the recorded session, since the MCP server's own environment may not have the caller's `CLAUDE_CODE_SESSION_ID`. With `task`, the task's `branch`, `worktree` and (if empty) `repo` are set. |
| `wt_cleanup` | `wt cleanup` | A dry run unless `confirm: true` (the CLI's `--yes`); `all`, `min_age_days`. Same rules and ledger lines. |

There is **no `wt_land`**: it rebases, pushes with `--force-with-lease` and
opens a PR, which stays a deliberate CLI step (`wt land <path>`).

`wt_list` and `wt_attention` run git (and gh, unless `no_pr`) for every
worktree, about a second each on Windows; they write the result to
`.dodd/cache/wt-scan.json` (not with `all`).

## Attention report

Decision D6: for every worktree, what still needs a person. `wt_attention`
returns it in full; `dodd_brief` shows one line of counts. Each row has flags; a flag is
an **action** (something to do) or information:

| Flag | When | Action |
|---|---|---|
| uncommitted (n) | `git status --porcelain` not empty | yes |
| unpushed (n) | commits on no remote ref | yes |
| folder missing / not a registered worktree | prunable entry, or a folder under `wtRoot` git does not know | yes |
| not pushed / pushed, no PR | commits ahead of `baseRef`, not merged, `gh` finds no PR | yes |
| merged: cleanup can remove it | PR merged or closed and holding HEAD, or merged into `baseRef` with the branch on the remote | yes, when clean and pushed |
| no commits yet | HEAD has nothing beyond `baseRef`, no remote branch, no PR | only when older than `cleanupMinAgeDays` |
| PR open, stale Nd | an open PR with no activity for `STALE_PR_DAYS` (7) days or more: gh's `updatedAt` (commits, comments, reviews, edits) | yes |
| pushed, PR open, not merged | an open PR with activity in the last 7 days, or no `updatedAt` (an older scan) | no |
| PR state unknown | gh missing, off, or `no_pr` | no |
| no task tracks it | no task matches (below) | no |
| live session | see below | no |

"Pushed" means `refs/remotes/<remote>/<branch>` exists; an upstream alone is
not enough (a worktree made with `git worktree add -b x origin/main` tracks
`origin/main`).

A row **needs attention** when it has an action flag and no live session (a
worktree someone is working in is that session's business). Rows needing
attention sort first, by severity (uncommitted, unpushed, missing, no PR,
stale PR, merged, empty), then oldest first.

An open PR is someone's work in review, so it is information until it goes
quiet: `STALE_PR_DAYS` and `prStaleDays()` live in `services/wt` and the MCP
attention report uses them. `wt cleanup` keeps a worktree with an open PR either
way; its reason reads `pushed, PR open (#n)`, with `, stale Nd` added once the PR
is stale (the worktree-health report groups by that prefix: a stale PR under
"Needs attention", an active one under "Information only").

**Task tracking**, first match wins: the task id in the worktree's
`.dodd/worktrees.jsonl` record, then a task whose `worktree` field is this path,
then a task whose `branch` field is this branch (and whose `repo`, when set,
names this repo or path).

**Live session** (a heuristic): the session is the record's `session`, else the
matched task's `worker.session`. It counts as live when a Claude Code
transcript `<projects>/<any project folder>/<session>.jsonl` was modified in
the last 2 hours, where `<projects>` is `$CLAUDE_CONFIG_DIR/projects` or
`~/.claude/projects`. Codex sessions are not detected, and a worktree made by
hand (no record) with no task `worker` never shows as live.

**In the brief**: `dodd_brief` never scans. It reads `.dodd/cache/wt-scan.json`
and derives tasks and liveness at read time (both cheap, so always current).
When the cache is missing or older than 10 minutes it starts a refresh in a
child process (`services/mcp/bin/wt-refresh.mjs <workspace>`; one at a time
across sessions, through `.dodd/locks/wt-refresh.lock`, which goes stale after
3 minutes) and shows what it has. It adds **one line** at the end of the brief,
just before the footer, and never the list (that is `wt_attention`):

```
Worktrees: 5 need attention (2 with no task), 1 working now; wt_attention for the list
```

"refreshing" (a cache older than 10 minutes) and "no PR state" go in
parentheses before the semicolon; with no cache the line is "Worktrees: not
scanned yet, a scan started; wt_attention lists them now". When nothing needs
attention and no one is working, the line is left out. The line is at most 160
characters and counts in the brief's 3000-character limit: the dashboard leaves
room for it, and the brief files-only build budgets it with its other optional
lines, so no section is cut for it. A workspace
without `profiles/` gets no worktree line.

Scans run git with `GIT_OPTIONAL_LOCKS=0`, so `git status` never takes
`index.lock` and a scan cannot make another session's commit in the same
worktree fail.

## Facts for a project's page

Besides its table, the dashboard provider puts `worktree` on each row of its source:
`repo`, `project`, `branch`, `path`, `changed` (uncommitted files), `unpushed`, `merged`
(nothing is left to land: a merged PR that holds HEAD, or HEAD already in the base, with
nothing uncommitted or unpushed, also a new worktree without a commit), `removable` (the
cleanup policy would remove it, a look into the folder included, and `changed` and `unpushed` are 0), `missing` (only when
the folder is not there), `task`, `session` (the one that made it) and `changedAt` (null: the
scan does not record the last commit). `worktreeFacts.unread` on the result says what could
not be read, without paths: a damaged, too large or not allowed scan file, or a file where its
folder should be; rows left out; an unreadable time of the scan; a failed scan; repositories
and worktree folders that were not found or could not be read; worktree records that could not
be read; and how many worktrees have a pull request that isn't known (`gh` failing or not
installed, or a scan made before the pack recorded which commit a PR holds). A core that does
not know these fields ignores them. Nothing else in the answer changes.

## State files

| Path (in the workspace) | What |
|---|---|
| `.dodd/worktrees.jsonl` | One line per `create`, `land` and `remove`: `{event, at, repo, path, branch, task, session, harness, created, pr, marker}`. Append-only; the latest line for a path wins. `session` is `CLAUDE_CODE_SESSION_ID` (harness `claude`), else a Codex thread id (harness `codex`), else empty (harness from `DODD_WT_HARNESS`, default `manual`). |
| `.dodd/wt-ledger.jsonl` | One line per cleanup removal, written before it. |
| `.dodd/wt/residual/` | Per-path Windows pre-removal metadata inventory and Git deregistration outcome used by `cleanup --recover`. |
| `.dodd/wt/pr-bodies/` | PR bodies written by `wt land`. |
| `.dodd/cache/wt-scan.json` | The last worktree scan (`wt_list`, `wt_attention`, the brief's background refresh), read by `dodd_brief`. Safe to delete. |
| `.dodd/verify/<repo>/<branch-slug>.md`, `.json` | The latest `wt verify` evidence for a branch, and its fingerprint. |
| `.dodd/verify/sessions/<session>.json` | The Stop hook's block counter for a session. |

## Environment

| Variable | Effect |
|---|---|
| `DODD_HOME` | The workspace (required unless `--home`). |
| `DODD_GH_ACCOUNTS` | Routes `gh` per repo owner, as everywhere in Dodd ([configuration.md](configuration.md)). A profile's `ghUser` wins over it for that repo. |
| `DODD_WT_GH` | `off` disables gh (PR state shows as unknown, `land` stops after the push). A path to a `.mjs` file runs that script with node instead of gh (the self-test's fake). |
| `DODD_WT_HARNESS` | Harness name recorded when no session id is found. |

## Tests

`src/cleanup.selftest.ts` covers what cleanup keeps (a lock, also one set after the check; no creation
record of its own; unreadable records; a submodule; another worktree or repository inside; new or changed files that Git was told not to show), that the dry run and the real run list the same, paths
far over 260 characters, and a removal that a file in use stops: it runs the command the message gives.

`src/residual.selftest.ts` drives the CLI against a real Git worktree with
Windows file sharing locks. It checks deregistration with files left behind,
refusal while locked, recovery after unlock, repeat invocations, and refusal
for missing evidence, new files, links, registration and live presence. A
second fixture coordinates a writer with the native helper before acquisition
and after all handles are pinned. It checks replacement and ancestor renames,
a late arrival and hard links.

`pnpm --filter @dodd/wt selftest` builds a throwaway workspace, bare remote and
base clone in the OS temp folder, with a fake gh, and covers: profile loading
and errors, create (copy, missing and refused copies, junction setup, record),
list and status, the add-folder block `wt create` prints and its `--json` field, land (verify failure, success with PR evidence, rebase
conflict), cleanup dry run and real removal of merged clean worktrees, refusal
of dirty and unpushed ones, the minimum age, the ledger, that the junction
target survives, and the presence writes (create sets `worktree`/`branch`, land
fills `landed[]` capped and deduped with one `session.landed` line, nothing
without a session id or record). `src/review.selftest.ts` covers every tier, the boundary cases, `reviewTier` on a worktree, and `land` with T1 and T4 (draft, question for you, back to draft). `src/verify.selftest.ts` (run by the same command) covers verify: the evidence and its 40-line tails, `--if-changed`, a failing command, each test-gaming finding (tracked and untracked files) and `verify-allow`. `node plugins/dodd/hooks/verify-hook.selftest.mjs` drives the Stop hook with fake payloads against real `wt` worktrees: the no-op paths, block, the retry cap and its reset, the gaming block, and the hook process itself. Deep verify: `verify.selftest.ts` covers the strict schema for the new keys, `--deep` order and level tags, `{seed}` / `{changed:<glob>}` and the skip on an empty expansion, `verify.seed: off`, level-aware `--if-changed` (an old sidecar too), `generated` findings as information, quarantine listing and the CLI flags; `review.selftest.ts` covers `land` refusing T3/T4 without fresh evidence, `--run-missing`, stale evidence after a commit, `requiredLevel` and `generated` in `classify`; the verify-hook selftest checks the hook never runs full or deep.

`pnpm --filter @dodd/mcp selftest` drives the `wt_*` tools and the brief's
worktree sections through the MCP client against a throwaway workspace, bare
remote and base clone (gh off, a fake transcript folder): create with a task and
a session, the attention flags and order, task matching, liveness, the top-five
cap and the 3000-character limit, the background refresh, and cleanup's dry run
and confirmed removal with ledger lines.
