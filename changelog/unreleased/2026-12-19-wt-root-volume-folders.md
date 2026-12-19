---
type: Fixed
summary: "Worktree scans on mounted volumes — Listing and cleanup skip system folders and inaccessible entries while continuing to report readable worktrees."
---

## What changed

Worktrees 0.4.3 reports skipped entries by name and reason, including registered
checkouts that deny access. The supported core range remains unchanged.

## Upgrade steps

- **Verify** Run `dodd wt scan --no-pr` to refresh the Worktrees page and check the skipped count.
