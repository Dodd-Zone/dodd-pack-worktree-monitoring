---
type: Fixed
summary: "A check line with braces in its pattern, such as `{changed:src/**/*.{ts,tsx}}`, finds its files instead of being skipped."
---

## What changed

- `{a,b}` in the pattern of `{changed:<glob>}` stands for each of its parts. Until now such a line found no file and was skipped.
- When a line is refused because `{changed}` stands inside quotes, the message shows the line without them. Where the command needs quotes of its own, the message and the guide show how to write it: `bash -c 'eslint "$@"' sh {changed}`.
- The check at the end of a session names every refused line with its level, not only the first.
