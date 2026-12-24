---
type: Changed
summary: "Cleanup keeps more kinds of unsaved work, and a removal that stopped halfway can be finished — also on ReFS, on a volume mounted as a folder, and with packages installed in the folder."
---

## What changed

- A worktree with commits made after its pull request was merged or closed is kept. Before, the finished pull request alone was enough.
- Ignored files that would be lost keep the worktree and are named. Folders that tools fill again (`node_modules`, `dist`, `.next` and the like) and unchanged files from the profile's `copy` list don't count.
- A stash made on the worktree's branch, and an unfinished rebase, merge, cherry-pick, revert or bisect, keep the worktree.
- A bare repository in an ignored folder keeps the worktree, and so does a repository that appears while cleanup removes the links.
- On Windows a cleanup that was cut off while Git deleted the files can be finished: `wt cleanup` names the half folder and the `--recover` command. It refuses when anything changed since.
- `cleanup --recover` accepts ReFS as well as NTFS, and a volume that is mounted as a folder. On ReFS every file is checked by its 128-bit file ID.
- Hard-linked files (packages from a shared store) and read-only files can be recovered. The other names of a hard-linked file keep their content.
- A worktree that had links, such as a `node_modules` junction, can be recovered. Links are still never followed.
- The limit is 100,000 entries, up from 25,000.

## Upgrade steps

- None. Cleanup may list worktrees that it removed before, with the ignored files it found. Move or delete those files to let it go on.
