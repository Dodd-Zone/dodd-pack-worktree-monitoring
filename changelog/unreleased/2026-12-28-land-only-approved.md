---
type: Security
summary: "`dodd wt land` runs only the check commands you approved, always wants deep evidence for the highest review tier, and leaves worktrees alone that Dodd didn't create."
---

## What changed

- **Approved checks only.** Until now `wt land` ran the commands of the working profile and only noted a difference. Now it runs the approved list, as the Stop hook does. A changed list waits on Review and the approved one runs. Without an approved list it stops before it changes anything. Evidence counts only when it comes from approved commands: `dodd wt verify --full --approved`.
- **T4 always needs `verify --deep`.** Without a `verify.deep` the full checks used to be enough. A deep command that was skipped, because no changed file matched its `{changed}`, doesn't count.
- **A worktree that `dodd wt create` didn't make** is no longer rebased and pushed.
- When the review tier can't be worked out, nothing is pushed. Until now the quick checks were enough.
- **What is pushed is what was checked.** A commit made, or an approval taken away, while the checks run stops the landing. Evidence of a `wt verify` during which a commit was made doesn't count.
- **From a folder inside the worktree** `wt land` runs the checks at its top, and stops before the rebase would overwrite an ignored local file, as it does from the top.
- `wt land` puts a new or changed check list on the Review page at once, so nobody waits for the scan job.

## Upgrade steps

- **After:** approve the check commands of each repository you land from, on the dashboard's Review page (`/review/activation`), if you haven't yet. A repository without check commands needs nothing.
- **After:** if you land changes of tier T4 (CI, login, migrations, your `high-risk` paths, a deleted test), add `verify.deep` to the repository's profile, at least one command without `{changed}`, and approve the list again.
