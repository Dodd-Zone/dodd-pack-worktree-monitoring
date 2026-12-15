---
type: Fixed
summary: "The Worktrees page keeps branch names visible beside the inspector, no longer reports unchecked pull requests as zero, and puts the destructive cleanup command in its own group."
---

## What changed

- **Branch and path:** the register has one Branch and path column (the branch, then the end of the path and the linked task as chips). The Session and Age columns are gone from the register until the core hides columns beside the inspector on pack pages; the inspector still shows them with the whole path. With Details open at 1280, 1440 and 1920 the branch names stay readable.
- **Open PR:** while any PR state is unchecked the "Open PR" filter no longer reads 0. A "PR unknown" filter lists the unchecked worktrees (all of them when gh could not be read), and "Open PR" appears only when at least one PR is confirmed (beside "PR unknown" when the state is mixed).
- **Details:** `dodd wt cleanup --yes` is in its own group, "Removes every allowed worktree", with no copy button, and "Land it" is not offered for a merged branch with nothing new on it (merged PR or merged into the base, no uncommitted or unpushed work); an open PR, new work or an unknown count keeps it. Status and the dry run are always listed.
- **Page names:** the page is "Register" and its source "Worktree scan", so "Worktrees" is not repeated; the description is one short line.
