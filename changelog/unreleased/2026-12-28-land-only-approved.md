---
type: Security
summary: "`dodd wt land` runs only the check commands you approved, always wants deep evidence for the highest review tier, and leaves worktrees alone that Dodd didn't create."
---

## What changed

- **Approved checks only.** Until now `wt land` ran the commands of the working profile and only noted a difference. Now it runs the approved list, as the Stop hook does. A changed list waits on Review and the approved one runs. Without an approved list it stops before it changes anything. Evidence counts only when it comes from approved commands: `dodd wt verify --full --approved`.
- **T4 always needs `verify --deep`.** Without a `verify.deep` the full checks used to be enough.
- **A worktree that `dodd wt create` didn't make** is no longer rebased and pushed.
- When the review tier can't be worked out, nothing is pushed. Until now the quick checks were enough.

## Upgrade steps

**After:**
- Approve the check commands of each repository you land from, on the dashboard's Review page (`/review/activation`), if you haven't yet. A repository without check commands needs nothing.
- If you land changes of tier T4 (CI, login, migrations, your `high-risk` paths, a deleted test), add `verify.deep` to the repository's profile and approve the list again.
