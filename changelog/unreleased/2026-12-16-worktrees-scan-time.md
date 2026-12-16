---
type: Fixed
summary: "The Worktrees page shows when it last scanned as a relative time plus a formatted local time, not a raw UTC instant."
---

## What changed

- **Footer:** "Scanned 3 min ago (2026-12-15T23:31:53.967Z)" is now "Scanned 3 min ago (16 Dec 2026, 03:31)". The time uses the dashboard's date format, in the zone of the machine that runs the dashboard, which is the workspace's zone.
- **Inspector:** the note under each worktree's details ("From the scan of ...") uses the same format.
