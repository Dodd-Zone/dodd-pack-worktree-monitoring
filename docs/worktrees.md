# Worktrees (`dodd wt`)

`dodd wt` creates, lists, checks, lands and cleans up git worktrees of the repos
you work on, from per-project profiles in the workspace. The pack also serves
five MCP tools, runs three jobs and shows every worktree on the dashboard.

```
dodd wt <command> ... [--home <workspace>]
```

The workspace is `--home`, else `DODD_HOME`. `dodd wt help` lists the commands.

## Set up

1. Install the pack and add its modules to the workspace ([README](../README.md#install)).
2. Write the [profiles](#profiles), then run `dodd wt profiles`.
3. To let agents use the [MCP tools](#mcp-tools), grant them.

Keep the workspace itself out of worktrees: session logs and tasks written in a
worktree of the workspace are not the ones the dashboard reads. Code changes go
in worktrees of the target repo, made by `wt create`. Cleanup removes no other
worktree.

## Profiles

For a version 1 [project manifest](https://github.com/Dodd-Zone/dodd/blob/main/docs/project-context.md#portable-manifest-and-machine-registry),
opt a repository into Worktrees with `repos[].packs.worktrees` (an empty
mapping uses defaults). Put portable verification, setup, branch and landing
settings there. The matching private `.dodd/machine.yaml` repository entry
supplies `base`, optional `ghUser` and `packs.worktrees` overrides such as
protected checkout paths. Private `packs.worktrees` at the root of the machine
registry can supply `wtRoot` and the other shared defaults. The defaults file
below is used when that section is absent.

A repository without a local base binding is skipped with a warning. Duplicate
profiles for a project, or one clone assigned to two profiles when either is a
manifest, are errors. For a manifest repository, `wt create` checks the clone's
configured GitHub remote, any linked task's project (by key, name or former
alias) and that no other project's directory or clone overlaps the clone.
`wt land` checks the fetch and push destinations, and reports the GitHub CLI
account (used for pull request and API calls) and repository before network
writes. Use a remote URL that identifies GitHub directly or resolves to one
through Git configuration. Git push uses Git's own credentials, which are not
the CLI account. For HTTPS with the GitHub CLI credential helper, land reports
that helper's account and stops when it is not the repository's `ghUser`. For
any other helper, or SSH, it says the push identity is not verified.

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
```

A `project.yaml` names its project key in the `project` field, and the key must
be listed in `content/tasks/settings.yaml` when that file lists projects.
`profiles/<PROJECT-KEY>.yaml` files and `profiles/_defaults.yaml` are read too.
Do not configure the same project in both places. Repo names must be unique
across all files. The loader checks every file and reports every problem at
once, with the file and field.

`_defaults.yaml`:

```yaml
wtRoot: C:/Users/<you>/Projects/.wt   # required, absolute: worktrees go to <wtRoot>/<repo>/<slug>
branchPrefix: { feature: feat/, fix: fix/ }   # default
baseRef: origin/main                 # default for repos that do not set one
prAssignee: "@me"                    # default "@me"; gh pr create --assignee
cleanupMinAgeDays: 3                 # default 3; cleanup keeps a younger worktree
```

`<slug>/project.yaml`:

```yaml
project: APP
repos:
  - name: my-app                     # required; the folder name under wtRoot
    base: C:/Users/<you>/Projects/my-app   # required, absolute: the clone worktrees come from
    remote: my-org/my-app            # required; owner/name or a GitHub URL
    protected:                       # default []; absolute paths nobody edits
      - C:/Users/<you>/Projects/my-app-prod
    branchPrefix: { feature: feat/, fix: fix/ }   # default: the shared one
    baseRef: origin/main             # default: the shared one; the remote is the part before "/"
    copy:                            # default []; gitignored files to copy in
      - { from: .env, to: .env }     # from: relative to base, or absolute; to: relative
    setup: link-node-modules         # default none; or any shell command
    verify:
      quick: [ "npx tsc --noEmit", "npm run lint" ]   # default []
      full:  [ "npm test" ]                           # default []
      deep:  [ "npx vitest run --sequence.seed={seed}" ]   # default []
      generated: [ "release/**" ]    # default []; see "Deep verify"
      seed: env                      # default env: export DODD_TEST_SEED; or off
    flaky:
      quarantine:                    # default []
        - { test: src/x.test.ts, reason: "ISSUE-1234 race in the fixture", until: 2027-03-01, by: maintainer }
    review:                          # default []; see "Review tiers"
      high-risk: [ ".github/**", "migrations/**" ]
      run-app: [ "web/**" ]
    landing: pr                      # default pr; ff-main or none: wt land refuses
    ghUser: my-login                 # optional: gh calls for this repo use this account
    prAssignee: my-login             # optional: overrides the shared prAssignee
    worktrees: true                  # default true; false: wt create refuses
    protectedBranches: [ main ]      # default []: read by the core's git guard, not by wt
```

- **`copy`**: a missing source is skipped with a warning, and so is a folder: list
  its files. A target that is not gitignored is refused, so a copied credential
  cannot be committed. A target that already exists is left alone.
- **`setup`**: `link-node-modules` links `<worktree>/node_modules` to the base's
  (a junction on Windows, a directory symlink elsewhere). The repo must
  gitignore `node_modules`. A folder-only pattern (`node_modules/`) does not
  match a symlink, so `wt create` then adds `/node_modules` to the repo's
  `.git/info/exclude`, and removes the link if git would still track it. The
  modules are shared with the base, so a pnpm monorepo needs an install command
  instead. Any other value is a command run in the new worktree.
- **Commands** (`setup`, `verify`) run through the platform shell, `cmd.exe` on
  Windows (write `%VAR%`) and `/bin/sh` elsewhere, in the worktree.
- **`ghUser`**: gh runs with that account's token, over any `GH_TOKEN` and
  `DODD_GH_ACCOUNTS`. The token is never printed or written. When gh has no such
  account signed in, commands that need gh stop and say how to fix it; there is
  no fallback. `wt list --no-pr` still works.
- **Links**: `wtRoot`, `base`, `protected` and the path given to a command may go
  through a symbolic link or a junction; they mean the folder behind it, and the
  output shows that folder. A checkout is protected when any name of its folder
  matches one in `protected`: as written, behind a link, or behind a `subst`
  letter. Cleanup removes a worktree only when all its names say that `dodd wt`
  made it below `wtRoot`; else it stays and is listed with the reason. A
  `protected` path on a server that is off makes every listing slow.
- Unknown keys are rejected.

`wt profiles` changes nothing. It checks the schema, that each base is a git
repo, that its remote matches `remote`, that `baseRef` resolves locally (no
fetch), and reports whether copy sources and `node_modules` are there.

## Commands

| Command | Does |
|---|---|
| `wt profiles [--json]` | Validates the profiles. Exit 1 if a repo has a problem. |
| `wt create <repo> <slug> [--task <key or T-NNNN>] [--fix] [--from <ref>] [--no-fetch]` | Fetches, then makes `<wtRoot>/<repo>/<slug>` on a new branch `<prefix><slug>` from `baseRef` (or `--from`), records it, copies and sets up, and prints how to [add the folder](#add-the-folder-to-the-session). `--fix` takes the fix prefix. A failed fetch is a warning. An existing folder or branch is refused. |
| `wt list [--all] [--no-pr] [--json]` | Worktrees under `wtRoot`, and folders there that git does not know. `--all` adds other worktrees and the base clones. Each row: branch, uncommitted and unpushed counts, upstream, merged, PR state, task, session, age. |
| `wt status <path> [--json]` | One worktree: the list row, ahead and behind `baseRef`, the quick verify commands and the landing mode. |
| `wt verify [--quick \| --full \| --deep] [--approved] [--if-changed] [--seed N] [--json] [path]` | See [Verify](#verify). `--approved` runs the [approved](#pinned-checks) commands, as `wt land` asks for. |
| `wt review-tier [--harness <name>] [--json] [path]` | See [Review tiers](#review-tiers). |
| `wt land <path> [--title <t>] [--body-file <f>] [--draft] [--run-missing] [--json]` | See [Landing](#landing). |
| `wt cleanup [--dry-run \| --yes] [--all] [--min-age <days>] [--json]` | See [Cleanup policy](#cleanup-policy). A dry run unless `--yes`. |
| `wt cleanup --recover <absolute-path> [--dry-run \| --yes] [--json]` | See [Recover a Windows residual](#recover-a-windows-residual). |
| `wt scan [--no-pr] [--json]` | Writes the dashboard's scan file, as the `worktree-scan` job does. |
| `wt checks [--observe] [--json]` | Each repo's check commands and whether they are [approved](#pinned-checks). |
| `wt hook-stop`, `wt hook-verify <path>` | What the [Stop hook](#verify-on-stop) runs. |

`create`, `land` and `cleanup` stop at an option they don't have, a value for an
option that takes none (`--yes=false`) and a value too many, before anything
happens. `--help` and `-h` only show the help, wherever they stand.

`create` and `land` also set the worktree and branch on the calling session's
presence record, when it has one.

Under `wtRoot`, the folders `System Volume Information`, `$RECYCLE.BIN` and
`_devdrive-check` are skipped. A folder that may not be read is skipped and
named. When `wtRoot` itself cannot be listed, a scan keeps the earlier rows and
records the error.

## Landing

`wt land <path>` works on a repo with `landing: pr`, in a worktree made by
`wt create`. It refuses any other worktree ([how it tells](#cleanup-policy)), a base or
protected checkout, a detached HEAD and uncommitted changes, and the base, the
default and the protected branches. It also stops when the repo's check commands
are [not approved](#pinned-checks); a repo without any has nothing to approve. Then it:

1. fetches, and rebases onto `baseRef` when that has moved (a conflict aborts
   the rebase and lists the files);
2. runs the approved `verify.quick` and stops on the first failure;
3. checks the evidence the [review tier](#review-tiers) needs;
4. pushes with `-u --force-with-lease`, over exactly the commit it checked;
5. opens a PR into the base branch, assigned to `prAssignee`, with the review
   tier and verify output in the body. An open PR is reused.

Nothing is pushed when a step before the push fails. A PR opened or updated is
recorded, adds to the session's `landed[]` and writes a `session.landed`
activity line. The body is kept in `.dodd/wt/pr-bodies/`.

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

A session that starts elsewhere does not see the worktree's instructions.
`wt create` ends with how to add the folder, and `wt create --json` and
`wt_create` return the same as `addFolder: { path, desktop, cli, codex, note }`.
The user approves the folder in the harness.

| Harness | How |
|---|---|
| Claude desktop | "+" > "Add folder", or the session's directory-request tool with the path |
| Claude CLI | `/add-dir <path>`, or `claude --add-dir <path>` (pipe the prompt on stdin: `--add-dir` takes several values) |
| Codex | `codex --add-dir <path>` only makes it writable; for the repo's `AGENTS.md` start a session in it with `codex -C <path>` |

From an added folder Claude Code loads its skills. Its `CLAUDE.md` loads only
with `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`, its `AGENTS.md` never
does, and its hooks, settings and path-scoped rules do not apply. So read the
repo's instructions and run its checks yourself.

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
commands it runs (setup, verify, git and gh), the evidence files, the `--json` and MCP results that
quote them, and the title and body of the PR `wt land` opens, your `--body-file` text included.

Not recognized: a password that stands alone, with no URL and no known shape, and one with a raw
`<`, `>`, `"`, backtick or space in a URL that is not in single quotes. A command line written in a
profile is shown as written outside the PR body: keep such values in the environment.

## Verify

`wt verify` runs the profile's commands in the worktree (default: the current
directory). `--quick`, the default, runs `verify.quick`; `--full` adds
`verify.full`. A failing command stops the run, and the rest are listed as not
run. Each command's exit code, time and last 40 lines of output go into an
evidence block, which is printed and written to
`<workspace>/.dodd/verify/<repo>/<branch-slug>.md`, with a `.json` beside it
that also holds a fingerprint of the worktree. Exit 0 when everything passed,
1 when a command or the test-gaming check failed, 2 for a usage or profile
error.

`--if-changed` runs nothing when the worktree has no changes against `baseRef`,
or when its fingerprint (HEAD, status, the diff, untracked files) matches the
last verify at the same level or higher.

**The test-gaming check** is part of every verify. It diffs the worktree,
uncommitted and untracked files included, against the merge base with `baseRef`
(local refs, no fetch) and fails on:

- a deleted test file (a rename is fine);
- an added skip or focus marker in a test file: `.skip(`, `.only(`, `xit(`,
  `xdescribe(`, `xtest(`, `fdescribe(`, `@Ignore`, `[Ignore]`,
  `[Fact(Skip = ...)]`, `pytest.mark.skip`;
- fewer assertion lines (`expect(`, `assert...`) in test files than before.

Test files are matched by path: a `test/`, `tests/`, `__tests__/`, `spec/`,
`e2e/` or `cypress/` folder, `*.test.*`, `*.spec.*`, `*.cy.*`, `*.e2e.*`,
`selftest.*`, `test_*.py`, `*_test.py|go`, `*Test(s).java|kt|cs` and `*IT.*` of
those three (`src/verify.ts`). When a finding is intended, a line
`verify-allow: <reason>` in the latest commit message of the branch lets it
through; the findings and the reason stay in the evidence.

## Deep verify

`wt verify --deep` runs quick, full, then `verify.deep`, meant for slow or
randomized checks. The levels are ordered `quick < full < deep`: evidence at
one level counts for the lower ones, not for the higher ones.

**Seed.** Every run picks a random 32-bit seed (`--seed N` replays one),
exports it as `DODD_TEST_SEED` (unless `verify.seed: off`), expands `{seed}` in
commands and writes it into the evidence.

**Placeholders** in any verify command:

| Placeholder | Expands to |
|---|---|
| `{seed}` | the run's seed |
| `{changed}` | the existing files that differ from the merge base (committed, uncommitted, untracked), minus `verify.generated`, each quoted as one argument |
| `{changed:<glob>}` | the same, filtered by a glob (`{changed:src/**/*.ts}`, or for more than one ending `{changed:src/**/*.{ts,tsx}}`) |

On Linux and macOS each name comes quoted, so a line with quotes of its own around `{changed}`, also around a longer
text such as `bash -c "eslint {changed}"`, is refused before anything runs, whatever its level. A command that needs
quotes of its own gets the names behind them, as `"$@"`; the `sh` fills the place of the script's own name:

```sh
bash -c 'eslint "$@"' sh {changed}
```

Braces in a glob can't stand inside each other.

A command whose placeholder expands to nothing is skipped and the evidence says
so. On Windows a command over 8000 characters after expansion fails; narrow the
glob.

**`verify.generated`** lists generated paths. Test-gaming findings under them
are reported as information and do not fail verify, their assertions are
counted apart, `{changed}` leaves them out, and a test file deleted under them
is not a T4 reason by itself.

**`flaky.quarantine`** entries need `test`, `reason`, `until` (`YYYY-MM-DD`)
and `by`. They are **listed only**: the evidence shows each as active or
expired, and the tests still run and fail as usual.

Profiles live in the workspace, so no review of a repo's diff shows a change to
`generated` or `quarantine`. Check those edits yourself.

**Evidence `wt land` requires**, after its own `verify.quick`, always from the approved commands:

| Tier | Evidence required before the push |
|---|---|
| T0, T1, T2 | land's own quick run |
| T3 | a passing `verify --full` |
| T4 | a passing `verify --deep`. A repo whose approved list has no `verify.deep`, or only ones that were skipped, can't land a T4 change |

The evidence must be for the rebased worktree exactly (same fingerprint).
Otherwise `land` stops before pushing and names the command, or with
`--run-missing` runs that verify itself. So rebase, verify, then land. Every
`fix/` branch is T3, so it needs full evidence. When the tier cannot be
computed, nothing is pushed.

## Review tiers

`wt review-tier` picks one tier for a worktree's change (committed, uncommitted
and untracked files, against the merge base with `baseRef`) and prints the
reasons. The rules are tried from the top of this table; the first that matches
sets the tier, and the others are reported as "also matched".

| Tier | When | What it needs |
|---|---|---|
| T4 human review | a `review.high-risk` glob; a built-in risky path (CI config such as `.github/workflows/`, `migrations/`, `auth`/`oauth`/`sso`/`saml`/`jwt`/`login`/`credentials`/`secrets` in a path, `.env*` except examples, production config); a deleted test file | a person |
| T0 none | docs or content only (`*.md`, `*.mdx`, `*.txt`, `*.rst`, `*.adoc`, `docs/`, `content/`) | verify only |
| T3 run it | a `review.run-app` glob; a bug fix (a fix-prefix branch, or a `fix:` commit) | start the app or the repro and attach the proof |
| T2 cross-model | more than 300 changed lines; authored by Codex (the worktree record, `--harness codex`, or a `Co-Authored-By: ... Codex` trailer) | a review by another model |
| T0 none | fewer than 20 changed lines | verify only |
| T1 agent review | anything else | `/code-review` in a fresh context |

`wt land` writes the tier and its reasons into the PR body. A **T4** PR is
opened as a draft, and one question for you is raised per PR. When `land` runs
again on an open T4 PR that was marked ready, it turns it back into a draft, and
says so if it cannot.

## Verify on Stop

The core's `dodd` plugin Stop hook calls `wt hook-stop` (`src/verify-hook.ts`)
at the end of a turn:

1. It finds the workspace and `wtRoot`. Without them, or without a candidate
   worktree, it exits without running anything.
2. Candidates: the session's directory when it is inside
   `<wtRoot>/<repo>/<slug>`, and every worktree recorded for this session.
3. Each gets `verify --quick --if-changed`, with the approved commands only.
4. On a failure it blocks the stop with the command, its exit code, its last 15
   lines (or the test-gaming findings) and the evidence path.

It blocks at most twice in a row per session, then only warns. A wt error or a
timeout never blocks the stop. Keep `verify.quick` fast and true for work in
progress.

| Variable | Effect |
|---|---|
| `DODD_VERIFY_ON_STOP=0` | Turns the hook off. |
| `DODD_VERIFY_TIMEOUT_S` | Seconds one worktree's verify may take (default 480). |

### Pinned checks

The hook starts commands on its own, and `wt land` decides what may go up, so both run only the list **you approved**
on the dashboard's Review page (`/review/activation`). The list of a repo is
`setup`, `verify.quick`, `verify.full` and `verify.deep`.

| State | What runs | What it says |
|---|---|---|
| `match` | the approved list, which is the working one | nothing |
| `differs` | the **approved** list; the edit waits in Review | that the commands differ |
| `new`, `paused`, `damaged`, `invalid` | nothing. The hook allows the stop; `wt land` stops before it changes anything | a line naming `/review/activation` |

`wt checks --observe` (which the `worktree-scan` job runs) records the commands
so Review can show them; `wt land` does it for its repo when the list is new or changed. It approves nothing. `wt verify` runs the working
profile and records in the evidence whether it matched; with `--approved` it runs
the approved list, and exits 1 without one. `wt land` counts only evidence from
approved commands.
The pin covers the command line, not what the program it runs does.

## Cleanup policy

A worktree is removed only when **all** of these hold:

- it is under `wtRoot` (`--all` also looks outside it, and lifts no other rule);
- it was made by `wt create`, and is not a base clone or a `protected` path;
- it is clean, and everything in it can be read;
- it has no unpushed commits (every commit is on some remote ref);
- its branch is merged into `baseRef`, or its PR is closed, or merged **into the
  base branch**, and the PR holds HEAD. A commit made after the merge keeps it,
  and so does a PR merged into another branch of a stack;
- it is at least `cleanupMinAgeDays` old (`--min-age` overrides);
- it is not locked (`git worktree lock`);
- Git's answers are about this folder: its `.git` file and `core.worktree` point
  where they should, and the folder is not a link;
- no submodule, and no other worktree or repository is inside it, ignored
  folders included;
- it holds no **ignored files** that would be lost. Folders that tools fill again
  (`node_modules`, `dist`, `build`, `target`, `.venv` and the like), files such
  as `*.tsbuildinfo`, and an unchanged copy from the `copy` list do not count.
  Except for `node_modules` and `__pycache__`, a folder counts only when the
  ignore rule names it. In such a folder a `.env*`, a key file, a `.md`, a PDF
  or an office document still counts, unless it is a copy of a tracked file or of
  a `copy` source, or a test tool wrote it (`.pytest_cache/README.md`, Playwright's
  reports). Nobody looks into `node_modules`, `__pycache__` and virtual
  environments. Pictures and data go with their folder: the dry run lists each
  folder with its number of files and the newest one. When a build writes such
  documents itself, delete its folder before the cleanup;
- no stash was made on its branch;
- every commit in its own log is on a branch or a tag, or in its branch's log,
  which outlives it when it is the last to know one (step 4 below);
- no rebase, merge, cherry-pick, revert or bisect is unfinished;
- no live session works in it, by the core's presence records, and the command
  itself doesn't run in it. A session that waits for your answer counts,
  too, until two hours after its last sign of life. One that works from another
  folder (`git -C`) counts for two hours after it pushed or landed the worktree,
  except in a cleanup it starts itself. Other programs, such as a dev server,
  are not seen: stop them first;
- no file is marked `skip-worktree` or `assume-unchanged`;
- on Windows, no folder has two names that differ only in case.

Everything else is listed under **Needs attention** with the reason. The dry run
asks the same questions as the real run. For a worktree whose folder is gone, use
`git worktree repair <new path>` after a move and `git worktree prune` after a
deletion.

`wt create` records each worktree in `.dodd/worktrees.jsonl` and writes a marker
file, `dodd-wt`, into the worktree's Git folder. A worktree made by
`git worktree add` or another program, moved with `git worktree move`, or made by
hand where a recorded one was, is never removed; nor is any when the records
cannot be read. Remove those yourself with
`git worktree remove <path>`. Git deletes ignored files such as `.env` without
asking, and on Windows it empties the folder a link points to. So look for both
first, and take out a link with `cmd /c rmdir "<path>\node_modules"`, which
leaves the folder behind it alone.

Removal never uses `--force`. For each worktree:

1. A ledger line with the command that brings the head back is appended to
   `.dodd/wt-ledger.jsonl` and printed.
2. Git and the folder are asked again; if something changed, it is kept. Every
   link, such as `node_modules`, is removed **as a link**, never followed.
3. `git worktree remove` runs (with long paths on Windows). When files stay
   behind, the output names them and the next command.
4. The local branch is deleted with `git branch -d` when its commits are in
   `baseRef`, or directly when the PR was merged into the base branch with
   exactly the branch's tip (a squash merge). Otherwise it stays and is named.
   It also stays, with its log, when that log is the last to know a commit that
   was taken off it (`git reset`, `git branch -f`). The dry run names the
   commits. What an amend or a rebase replaced does not count, nor work that a
   later commit of the branch has again. Work that a commit added and the next
   one took back does count. Git itself forgets such a commit after
   30 days: give it a branch to keep it.
   The base, the default and the protected branches always stay, and the remote
   branch is never touched.

The command exits 1 when a removal did not complete.

### Recover a Windows residual

```text
dodd wt cleanup --recover <absolute-path>          # shows what would go
dodd wt cleanup --recover <absolute-path> --yes
```

Use it when Git dropped a worktree but left files, or a cleanup was cut off.
Cleanup names the command. It deletes only what cleanup saved a file list for,
and refuses when:

- the path is not under `wtRoot`, goes through a link (give the real path), or
  touches a base or protected checkout;
- anything is new or changed since that list, or is a link;
- the repository or profile is not the one cleanup worked in;
- Git still registers it, unless the removal was cut off and the worktree is
  unchanged (not locked, same commit, nothing staged or unfinished);
- a live session or the current process is in the folder;
- it is not on a local NTFS or ReFS volume, a file is open, rights are missing,
  or the folder has more than 100,000 entries or 64 levels.

The delete goes through Windows PowerShell and `dist/windows/`, which holds each
file open and checks its identity before it deletes it. It also runs where
Windows forbids script files, unless a group policy does. An interrupted run can
leave a partial tree; run it again. The branch stays.

## MCP tools

The pack serves five tools (`tools/*.json`). Each works only while the owner has
granted it and the pack's `task.get` grant, whose projects limit every call: a
path, repo or task outside them is refused before git runs.
How to grant them: [Tools from installed packs](https://github.com/Dodd-Zone/dodd/blob/main/docs/tasks-and-mcp.md#tools-from-installed-packs).

| Tool | Arguments | What it does |
|---|---|---|
| `wt_list` | `all`, `repo`, `no_pr` | Worktrees with counts, PR state, verify evidence, cleanup answer, task and session. |
| `wt_status` | `path` | One worktree in detail, as `wt status`. |
| `wt_attention` | `no_pr`, `only_needing` | The [attention report](#attention-report). |
| `wt_create` | `repo`, `slug`, `task`, `fix`, `from`, `session_id`, `harness` (`claude`, `codex`, `antigravity`) | As `wt create`. It records the task but does **not** change the task file: the result's `task_fields` are for `task_update`. |
| `wt_cleanup` | `confirm`, `confirm_token`, `min_age_days` | A dry run that returns a `confirm_token`. `confirm: true` is refused without the token of a dry run that showed exactly what would be removed. There is no `all`, and `min_age_days` can only raise the profile's floor. |

No tool lands: run `wt land` in a terminal.

## Attention report

`wt_attention` lists every worktree of the granted projects, those with reasons
first. The reasons:

- uncommitted or unpushed work;
- pushed, not merged, and no PR;
- merged: ready for cleanup;
- an open T4 PR without an approving review, when `wt land` has no open question
  for it;
- proof stale on an open PR (the worktree changed since its verify);
- missing on disk.

The last three also appear in the dashboard's brief, from the scan file, and are
dropped when the scan is more than a day old.

A row's task is the one in its creation record, else a task whose `worktree` is
this path, or whose `branch` (and `repo`, if set) matches. `task` is its id and
`task_key` its key, if it has one. Its session state is
"stopped", "last seen" or "unknown", from presence, never "running".

`wt cleanup` keeps a worktree with an open PR, and adds `, stale Nd` to the
reason after 7 days with no activity on the PR.

## Jobs

| Job | When | Default | Does |
|---|---|---|---|
| `worktree-scan` | every 30 minutes | on | Writes the scan that the dashboard reads, and records the check commands for Review. Removes nothing. |
| `remote-heads` | every 10 minutes | on | Posts a `stage.moved` notice when a watched repo's `stage` moves. |
| `worktree-health` | Monday 09:30, Asia/Yerevan | **off** | The weekly report below. |

Switch them in System > Jobs.

### Before the first scan has ended

The Worktrees page never shows an empty list that only means "not looked yet":

- **No scan yet:** the worktrees that `wt create` recorded and that are still
  there, with the age of the record. The rest is not known.
- **The first scan runs:** every worktree, listed before the scan asks for pull
  requests and compares proof. The page says that it is still looking.
- **A later scan runs:** the rows of the last one, with its age.

A scan counts as running while its process does, for an hour at most. The page
doesn't reload itself: reload it to see what a scan found.

### Weekly health report

The job runs `wt cleanup --all --dry-run --json` and writes
`content/ops-runs/worktree-health/YYYY-MM/YYYY-MM-DD-worktree-health.md`:

- counts in the frontmatter `metrics`;
- **Removable**: each worktree cleanup would remove, with its undo command;
- **Needs attention**: each kept worktree that needs a person, once, under its
  most serious reason;
- **Information only**: an open PR active in the last 7 days, locked, not made
  by `wt create`, or too young;
- the command that removes the removable ones, to run by hand.

It never removes anything. When `wt` fails, it writes a short report with the
error and the run fails. By hand:
`DODD_CORE_ROOT=<core> DODD_WORKSPACE_ROOT=<workspace> node <pack>/modules/worktrees/jobs/worktree-health/report.mjs [--out <file>]`.

## Facts for a project's page

The dashboard provider puts `worktree` on each row of its source: `repo`,
`project`, `branch`, `path`, `changed` (uncommitted files), `unpushed`, `merged`
(nothing is left to land), `removable` (cleanup would remove it), `missing` (the
folder is not there), `task` (its id), `session` (the one that made it) and `changedAt`
(always null). `worktreeFacts.unread` says what could not be read, without
paths. A core that does not know these fields ignores them.

## State files

| Path (in the workspace) | What |
|---|---|
| `.dodd/worktrees.jsonl` | One line per `create`, `land` and removal; the latest line for a path wins. |
| `.dodd/wt-ledger.jsonl` | One line per cleanup removal, written before it. |
| `.dodd/wt/residual/` | File lists for `cleanup --recover` (Windows). |
| `.dodd/wt/pr-bodies/` | PR bodies written by `wt land`. |
| `.dodd/packs/worktree-monitoring/scan.json` | The latest scan. |
| `.dodd/packs/worktree-monitoring/looking.json` | While a scan runs: when it began, its process number and, before the first scan, the worktrees it has listed. |
| `.dodd/cache/remote-heads.json`, `.dodd/notices/` | What `remote-heads` last saw, and its notices. |
| `.dodd/verify/<repo>/<branch-slug>.md`, `.json` | The latest verify evidence of a branch. |
| `.dodd/verify/sessions/<session>.json` | The Stop hook's block counter. |

## Environment

| Variable | Effect |
|---|---|
| `DODD_HOME` | The workspace, unless `--home`. |
| `DODD_CORE_ROOT` | The core checkout; `dodd wt`, the hook and the jobs set it. |
| `DODD_GH_ACCOUNTS` | Routes `gh` per repo owner ([core configuration](https://github.com/Dodd-Zone/dodd/blob/main/docs/configuration.md)). A profile's `ghUser` wins. |
| `DODD_WT_GH` | `off` or `0` disables gh: PR state is unknown and `land` stops after the push. A `.mjs` path runs that script instead of gh (tests). |
| `DODD_WT_HARNESS` | The harness recorded when no session id is found (default `manual`). |
| `DODD_VERIFY_ON_STOP`, `DODD_VERIFY_TIMEOUT_S` | See [Verify on Stop](#verify-on-stop). |

The MCP tools get a minimal environment plus `DODD_WT_GH` and
`DODD_GH_ACCOUNTS`.
