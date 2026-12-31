---
type: Changed
summary: "Worktrees show a task by its key, such as ATLAS-12, and the page lists what it knows before the first scan has ended."
---

## What changed

- **A task by its key.** `dodd wt create --task ATLAS-12` finds the task as Dodd does, in small letters too. `T-0001` works as before. A key that no task has makes no worktree.
- `dodd wt list`, `dodd wt status`, the Worktrees page and the weekly health report show the key, and the id where a task has none. On the page the id is in the detail of the row. `--json` has `taskKey` beside `task`, and the MCP tools have `task_key`.
- The records keep the id, because the key changes when a task moves to another project. Worktrees made before stay as they are.
- **Before the first scan** the page lists the worktrees that `dodd wt` recorded and that are still there, with the age of each record. Until now it showed only an error.
- **While a scan runs** the page says so. During the first one every worktree is there after a moment, and what is not read yet is named: pull requests and proof. The page doesn't reload itself when the scan ends.
- A scan that was cut off, and a scan file that can't be read, are named.

## Upgrade steps

- **After:** restart the dashboard, as after each update of a pack.
