---
type: Fixed
summary: "Paths through a symbolic link or a junction work — `dodd wt` recognizes a clone, a worktree root and a protected checkout that a profile names through a link, and a protected one is protected."
---

## What changed

- `base`, `wtRoot` and `protected` of a profile, and the path given to `wt status` and `wt land`, may go through a link.
- The output names the folder behind the link, as Git does.
- A checkout is protected when any name of its folder is in `protected`, also one behind a drive letter made with `subst`. It counts for every profile that names the same clone. Cleanup removes a worktree only when all its names agree that `dodd wt` made it, and keeps a folder that Git lists more than once.
- Verify on Stop finds a session's worktrees below a `wtRoot` that goes through a link.

## Upgrade steps

- **Optional:** Worktrees made before this change below a `wtRoot` that goes through a link stay, with "can't tell whether dodd wt made it" as the reason, when they have no marker (made with 0.4.7 or older). The page "Worktrees" (docs/worktrees.md, "Cleanup policy") says how to remove such a worktree by hand.
