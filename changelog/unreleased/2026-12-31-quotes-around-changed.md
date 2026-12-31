---
type: Changed
summary: "On Linux and macOS a `verify` line with its own quotes around `{changed}` is refused, because the file names come quoted already."
---

## What changed

- `dodd wt verify`, `dodd wt land` and the check at the end of a session stop before the first command when any `verify` line of the repository has `{changed}` or `{changed:<glob>}` inside quotes, also in a longer text such as `bash -c "eslint {changed}"`. The message names the line and, where that is simple, shows it without the quotes.
- The same goes for the placeholder in backquotes, in a comment, inside `${ }`, right after a backslash or a `$`, and where it can't be told whether it is inside quotes. Other quotes in a line are fine as long as it stays clear where the placeholder stands.
- On Windows nothing changes.

## Upgrade steps

- **After:** on Linux and macOS, take your own quotes around `{changed}` away in the `verify` lines of your profiles: `eslint "{changed}"` becomes `eslint {changed}`, the names come quoted. Then approve the changed list on the dashboard's Review page (`/review/activation`); until then the approved list with the old line stays in use and is refused.
