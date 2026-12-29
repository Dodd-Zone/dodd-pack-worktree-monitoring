---
type: Security
summary: "Cleanup keeps documents in build folders, commits that were taken off a branch, and worktrees a session works in; on Windows Git and gh start only from PATH."
---

## What changed

- **Documents in folders that tools fill**, such as `out/`, `build/` and `dist/`: a `.env*`, a key file, a `.md`, a PDF or an office document there keeps the worktree and is named. A copy of a tracked file doesn't, nor do packages. Pictures and data still go with their folder; the dry run now gives the number of files and the newest one.
- **Commits taken off a branch** with `git reset` or `git branch -f` stay. When only the branch's log still knows them, cleanup removes the worktree and keeps the branch with that log. The dry run names the commits. A branch after an amend, a rebase or a squash goes as before.
- **A worktree that a live session works in** stays, and so does the one the command is started in. A session that waits for your answer counts, too, until two hours after its last sign of life. One that works from another folder keeps the worktree it pushed or landed in the last two hours. The page and the MCP tools no longer call such a worktree removable.
- `{changed}` in a `verify` line hands every file name to `sh` exactly as it is. On Windows nothing changes.
- **On Windows** the pack starts Git and the GitHub CLI from `PATH`. Your `setup` and `verify` lines find scripts in the worktree as before, such as `build.cmd`.
- **`dodd wt cleanup --recover`** works on a PC where Windows forbids script files, as it does by default. A company's group policy still wins.
