---
type: Added
summary: "The dashboard provider gives each worktree's facts, so a core can show a project's worktrees."
---

## What changed
Each row of the Worktrees source carries `worktree` (repo, project, branch, path, uncommitted, unpushed,
merged, removable, missing, task, session), and the source says in `worktreeFacts` what it could not read:
a damaged or closed scan file is told apart from "no scan yet". The rest of the answer is
unchanged. Core 0.66 shows the facts on a project's page. Cores 0.60 to 0.65 ignore both fields.

A worktree is called removable only when `wt cleanup` would take it: the scan now takes the same look into
the folder (ignored files, a stash, another repository inside). A merged pull request that does not hold the
last commit no longer counts as merged. A folder that lost its `.git` file is no longer called missing. A repository whose clone is not where the profile says,
a worktree folder or record file that can't be read, and a profiles folder that may not be read are named
instead of being left out.
