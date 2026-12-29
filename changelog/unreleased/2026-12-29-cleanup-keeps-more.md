---
type: Fixed
summary: "Cleanup keeps commits that were taken off a branch."
---

## What changed

- **Commits taken off a branch** with `git reset` or `git branch -f` stay. When only the branch's log still knows them, cleanup removes the worktree and keeps the branch with that log. The dry run names the commits. A branch after an amend, a rebase or a squash goes as before.
