---
type: Fixed
summary: "Cleanup removes only what it should, and all of it — `dodd wt cleanup` keeps worktrees that are locked in Git or that Dodd did not make, and removes folders with very long file names completely instead of leaving half behind."
---

## What changed

- A worktree locked with `git worktree lock` is kept, with Git's lock reason. Git is asked again right before each removal, and nothing in the folder is touched before that.
- A worktree without a creation record from `dodd wt create` for its repository and path is listed and never removed, also with `--all`. When the records cannot be read, nothing is removed.
- `dodd wt create` writes that record before the setup command, so a setup that is cut off no longer leaves a worktree without one.
- On Windows, paths over 260 characters are removed too. Uncommitted files with such a path now count as uncommitted; Git left them out before.
- New files count as uncommitted also when your Git settings hide untracked files (`status.showUntrackedFiles=no`).
- A worktree that holds another worktree or repository is kept, also when that one is in an ignored folder. Git would have deleted it too, even a locked one.
- A file marked `skip-worktree` or `assume-unchanged` keeps its worktree, because Git does not show changes in it.
- When files stay behind, one line says what stayed and gives the next command.
- The dry run no longer lists a worktree with a submodule, which Git refuses to remove.
- The Worktrees page shows a worktree that Dodd did not make as External, and the weekly report lists locked and external worktrees under "Information only".

## Upgrade steps

- **Optional:** Worktrees you or an agent made with `git worktree add` are no longer cleaned up. Remove them with `git worktree remove <path>`, but on Windows take out folder links first (`cmd /c rmdir "<path>\node_modules"`), because Git empties the folder behind the link. Git also deletes ignored files such as `.env` without asking. Use `dodd wt create` for new ones.
