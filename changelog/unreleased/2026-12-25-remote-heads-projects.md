---
type: Fixed
summary: "The stage watcher now watches repositories set up in a version 1 project.yaml, and reports profile files it cannot read."
---

## What changed

`remote-heads` loads profiles the way `dodd wt` does. Before, it skipped version 1 project manifests and unreadable
files without a word. A repository without a local clone binding is now named in the job's output. A file that cannot
be read is named with the reason and the other repositories are still watched.

- When two project files use the same key, the first one keeps it, the second is named, and the job fails. The other projects are still watched.
- When the projects cannot be read at all, for example because `content` is a symbolic link, a workspace set up for Worktrees in `.dodd/machine.yaml` gets a failed run with the reason.
- Broken profiles are reported without their text.
- Something other than a regular file in place of a `project.yaml` is named and does not hold the job.

## Upgrade steps

- **Before:** Run `dodd wt profiles`. The job now fails on a file it reports as invalid. A missing `wtRoot` does not fail
  the job.
