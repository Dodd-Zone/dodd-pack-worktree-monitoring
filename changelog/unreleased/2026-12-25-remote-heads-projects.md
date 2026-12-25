---
type: Fixed
summary: "The stage watcher now watches repositories set up in a version 1 project.yaml, and reports profile files it cannot read."
---

## What changed

`remote-heads` loads profiles the way `dodd wt` does. Before, it skipped version 1 project manifests and unreadable
files without a word. A repository without a local clone binding is now named in the job's output.

## Upgrade steps

- Before: run `dodd wt profiles`. The job now fails, with the loader's message, on a profile it reports as invalid,
  including a missing `wtRoot`.
