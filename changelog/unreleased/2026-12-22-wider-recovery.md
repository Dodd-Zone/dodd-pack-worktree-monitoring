---
type: Changed
summary: "Cleanup keeps more kinds of unsaved work, and a removal that stopped halfway can be finished — also on ReFS, on a volume mounted as a folder, and with packages installed in the folder."
---

## What changed

- A worktree with commits made after its pull request was merged or closed is kept. Before, the finished pull request alone was enough.
- Ignored files that would be lost keep the worktree and are named. Folders that tools fill again (`node_modules`, `dist`, `.next` and the like) and unchanged files from the profile's `copy` list don't count.
- An everyday folder name (`out`, `build`, `dist`) counts as one that tools fill only when the ignore rule names that folder: `private/out/plan.md` keeps the worktree. The dry run lists the ignored folders that would go.
- After a pull request that was closed without a merge, the local branch stays and is named. A branch is no longer deleted because an outdated copy of the remote branch still holds its commits. After a squash merge it goes when GitHub says that the pull request was merged with exactly its last commit, and cleanup names the command that brings it back.
- What can't be read keeps the whole worktree: a folder without the rights, or a stash. So does a worktree whose Git answers are about another folder or repository, one whose folder is itself a link, and one with a commit that only its own log knows.
- Another worktree inside keeps the outer one also when its `.git` file is gone.
- `wt create` marks each worktree in its own Git folder. One made by hand later at the same path is never taken for it.
- `cleanup --json` and the MCP tool name what they had to skip.
- A merged pull request counts only when it was merged into the base branch. After a merge into another branch, as in a stack, the worktree and its branch stay until the commits are in the base branch.
- A stash made on the worktree's branch, and an unfinished rebase, merge, cherry-pick, revert or bisect, keep the worktree.
- A bare repository in an ignored folder keeps the worktree, and so does a repository that appears while cleanup removes the links.
- On Windows a cleanup that was cut off while Git deleted the files can be finished: `wt cleanup` names the half folder and the `--recover` command. It refuses when anything changed since.
- `cleanup --recover` accepts ReFS as well as NTFS, and a volume that is mounted as a folder. On ReFS every file is checked by its 128-bit file ID.
- Hard-linked files (packages from a shared store) and read-only files and folders can be recovered. The other names of a hard-linked file keep their content.
- A worktree that had links, such as a `node_modules` junction, can be recovered. Links are still never followed.
- The limit is 100,000 entries, up from 25,000.
- `--recover` says in plain words which folder it would delete, how many files are left, that the branch stays, and why it refuses. The command that cleanup names no longer has `--yes` in it.

## Upgrade steps

- **After:** Cleanup may list worktrees that it removed before, with the ignored files it found. Move or delete those files to let it go on.
