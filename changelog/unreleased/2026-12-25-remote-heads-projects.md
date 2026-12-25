---
type: Fixed
summary: "The stage watcher now watches repositories set up in a version 1 project.yaml, and reports profile files it cannot read."
---

## What changed

`remote-heads` loads profiles the way `dodd wt` does. Before, it skipped version 1 project manifests and unreadable
files without a word. A repository without a local clone binding is now named in the job's output. A file that cannot
be read is named with the reason and the other repositories are still watched.

## Upgrade steps

- Before: run `dodd wt profiles`. The job now fails on a file it reports as invalid. A missing `wtRoot` does not fail
  the job.
