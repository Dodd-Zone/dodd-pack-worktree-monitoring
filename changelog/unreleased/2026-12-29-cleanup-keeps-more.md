---
type: Fixed
summary: "Cleanup keeps documents in build folders and commits that were taken off a branch."
---

## What changed

- **Documents in folders that tools fill**, such as `out/`, `build/` and `dist/`: a `.env*`, a key file, a `.md`, a PDF or an office document there keeps the worktree and is named. A copy of a tracked file doesn't, nor do packages. Pictures and data still go with their folder; the dry run now gives the number of files and the newest one.
- **Commits taken off a branch** with `git reset` or `git branch -f` stay. When only the branch's log still knows them, cleanup removes the worktree and keeps the branch with that log. The dry run names the commits. A branch after an amend, a rebase or a squash goes as before.
