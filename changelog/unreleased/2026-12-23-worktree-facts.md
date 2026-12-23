---
type: Added
summary: "The dashboard provider gives each worktree's facts, so a core can show a project's worktrees."
---

## What changed
Each row of the Worktrees source carries `worktree` (repo, project, branch, path, uncommitted, unpushed,
merged, removable, missing, task, session), and the source says in `worktreeFacts` what it could not read:
a damaged or closed scan file is told apart from "no scan yet". The register, Today rows and task chips are
unchanged. A core without the project route ignores both fields.
