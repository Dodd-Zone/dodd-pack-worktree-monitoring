---
type: Changed
summary: "Leftover folders can be recovered on more volumes — `dodd wt cleanup --recover` works on ReFS and on a volume mounted as a folder, and with packages installed in the folder."
---

## What changed

- `cleanup --recover` accepts ReFS as well as NTFS, and a volume that is mounted as a folder. On ReFS every file is checked by its 128-bit file ID.
- Hard-linked files (packages from a shared store) and read-only files can be recovered. The other names of a hard-linked file keep their content.
- A worktree that had links, such as a `node_modules` junction, can be recovered. Links are still never followed.
- The limit is 100,000 entries, up from 25,000.

## Upgrade steps

- None.
