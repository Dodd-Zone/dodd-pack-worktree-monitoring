---
type: Fixed
summary: "Landing never loses work — `dodd wt land` stops, with nothing changed or pushed, before it would drop someone else's commit, a change made in a merge or a local ignored file. It also refuses the base branch, the default branch and the protected ones."
---

## What changed

- `wt land` refuses the base branch, the default branch and the protected ones.
- Commits on the remote branch that your branch never had, from someone else or another machine, are no longer replaced. The message names them and the command that takes them in. Landing again after your own amend, squash or rebase works as before.
- A change made inside a merge commit is kept. When the base branch has not moved, the branch is pushed as it is. When it has, and a merge commit holds a change of its own, `wt land` asks you to merge the base instead.
- An ignored file that the rebase would overwrite or delete stops the landing, and the message names it.
- After a landing that was cut off, `wt land` stops at the unfinished rebase and names the command that keeps the branch as it is now.
