---
type: Fixed
summary: "Five small repairs for worktrees — a file saved while `dodd wt cleanup` runs keeps the worktree with its links, the undo command works with a space in the path, a missing folder names `git worktree repair` first, a folder in `copy` no longer stops `dodd wt create`, and `dodd wt land` says when it puts a commit back."
---

## What changed

- `wt cleanup` asks Git for new and changed files once more before it removes the first link. Before, such a worktree stayed but could lose its `node_modules` link.
- The undo command, and the one that brings a branch back, quote paths with a space.
- For a worktree whose folder is missing, cleanup names `git worktree repair <new path>` for a folder that was moved, and says what `git worktree prune` lets go of.
- A folder listed under `copy` is skipped with a warning. `wt create` stopped there with an error and left a worktree without its setup.
- `wt land` says so when it puts a commit back that someone took off the branch on the remote.
