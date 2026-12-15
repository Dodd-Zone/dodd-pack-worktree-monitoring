---
type: Fixed
summary: "The Worktrees page keeps branch names visible beside the inspector, no longer reports unchecked pull requests as zero, and puts the destructive cleanup command in its own group."
---

## What changed

- **Branch and path:** the register has one Branch and path column (the branch, then the end of the path as a chip). The Task, Session and Age columns are gone from the register; the inspector still shows them with the whole path. With Details open at 1280, 1440 and 1920 the branch names stay readable.
- **Open PR:** while any PR state is unchecked the "Open PR" filter no longer reads 0. A "PR unknown" filter lists the unchecked worktrees (all of them when gh could not be read), and "Open PR" appears only with a confirmed count.
- **Details:** `dodd wt cleanup --yes` is in its own group, "Removes every allowed worktree", with no copy button, and "Land it" is not offered for a merged branch (merged PR, or merged into the base with no uncommitted changes). Status and the dry run are always listed.
- **Page names:** the page is "Register" and its source "Worktree scan", so "Worktrees" is not repeated; the description is one short line.
