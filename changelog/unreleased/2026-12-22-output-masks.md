---
type: Security
summary: "Sign-in details stay out of worktree output — `dodd wt` masks the user info of remote URLs and known token shapes in what it prints, saves as evidence, returns over MCP and puts into a PR body, and prints the add-folder commands with each path quoted as one argument."
---

## What changed

- `https://***@host/owner/name` stands for a remote URL with user info; `owner/name` and `git@github.com:owner/name` print as before.
- Command output is masked before it is cut to its last lines, whole private key blocks included. Paths, commit ids, repository and branch names, emails and test summaries stay as they are.
- A profile error that quotes the file is masked too.
- Reading `owner/name` from a remote takes the same small amount of work for any input; a remote over 2048 characters is not read. The stage watcher (`remote-heads`) uses the same rule.
- Add-folder commands follow the Windows argument rule on Windows and use single quotes elsewhere. A path that needs no quotes prints as before.

## Upgrade steps

None.
