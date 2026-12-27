---
type: Fixed
summary: "The README and the guide match Dodd 0.66 — where the register is, and how to grant the MCP tools."
---

## What changed

- Install: `dodd packs install <id> --yes` adds the pack to `moduleRoots` itself since Dodd 0.66.1.
- The pack is listed under System › Versions and updates; "Packs" and "Dōdd status" are gone from the menu.
- The parts about the MCP tools link to the commands that grant them.
- The README says what is tested: Windows, and Linux in CI. WSL and macOS are not.
