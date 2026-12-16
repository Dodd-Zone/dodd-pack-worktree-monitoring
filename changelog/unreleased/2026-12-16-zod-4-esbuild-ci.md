---
type: Security
summary: "Updates zod to 4.6.6 (closes a memory-exhaustion advisory in the validator the profile files go through) and esbuild to 0.28.1; CI also tests against core 0.61.0 and checks that dist/ is fresh on every pull request."
---

## What changed

- **zod 3.25.76 to 4.6.6** (GHSA-mrhx-c7xc-m3w5, high). Zod 3 has no patched release, so this is the major upgrade. The profile schemas keep their rules; the three nested objects that default to `{}` now use `.prefault({})` so their inner defaults still apply. Validation error wording comes from zod 4's own messages, and two issue codes change with it. `cleanupMinAgeDays: .inf` (Infinity) is now rejected, where zod 3 accepted it. Nothing in the pack reads the wording or the codes, and every other accepted input parses to the same value. The rebuilt `dist/` bundles are larger because zod 4 is bigger.
- **esbuild 0.28.0 to 0.28.1** (GHSA-g7r4-m6w7-qqqr, low, development only).
- **CI:** runs against core v0.60.0 and v0.61.0, and fails a pull request whose committed `dist/` differs from a fresh build.
