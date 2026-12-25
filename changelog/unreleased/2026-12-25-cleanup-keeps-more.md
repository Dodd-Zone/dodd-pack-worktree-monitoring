---
type: Fixed
summary: "Cleanup keeps what it cannot judge, and a wrong option stops the command — `dodd wt cleanup` keeps worktrees with files whose names Git cannot show and commits only their own log knows, and `create`, `land` and `cleanup` refuse options they do not have."
---

## What changed

- `wt create`, `wt land` and `wt cleanup` stop at an unknown option, a value for an option that takes none (`--yes=false`) and a value too many. `--help` and `-h` only show the help, wherever they stand.
- `wt cleanup <path>` is refused: cleanup looks at every worktree. The message names the dry run, which lists what would go.
- The local base branch, default branch and protected ones stay when a worktree on them is removed.
- An ignored or `assume-unchanged` file whose name is not UTF-8 keeps its worktree (Linux).
- In repositories with the `reftable` format, a commit that only the worktree's own log knows keeps the worktree, as in others.

## Upgrade steps

- **Optional:** A script that passes an option these three commands never had now stops with exit code 2. Remove that option.
