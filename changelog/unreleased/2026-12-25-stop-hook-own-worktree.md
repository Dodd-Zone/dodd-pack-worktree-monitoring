---
type: Fixed
summary: "The Stop hook checks only the worktrees of its own session — a new worktree at the path of a removed one no longer holds up the session that had the old one."
---

## What changed

- A session is held up only by the worktrees it made or works in. Before, a worktree that another session made at the path of a removed one was checked for the first session too.
