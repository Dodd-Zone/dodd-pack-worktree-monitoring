---
type: Added
summary: "The dashboard provider gives each worktree's facts, so a core can show a project's worktrees."
---

## What changed
Each row of the Worktrees source carries `worktree` (repo, project, branch, path, uncommitted, unpushed,
merged, removable, missing, task, session), and the source says in `worktreeFacts` what it could not read:
a damaged or closed scan file is told apart from "no scan yet". The register, Today rows and task chips are
unchanged. A core without the project route ignores both fields.

Fixed with it: a worktree with commits made after its pull request was merged or closed no longer counts
as merged or removable, so `wt cleanup` keeps it. A repository whose clone is not where the profile says,
a worktree folder or record file that can't be read, and a profiles folder that may not be read are named
instead of being left out.
