// What is at a path. Only "missing" may be read as "nothing there": a file that stands
// where a folder should be, or a path that may not be read, is named.

import fs from "node:fs";
import path from "node:path";

export type PathState = "dir" | "file" | "missing" | "blocked" | "denied";

export function pathState(target: string): PathState {
  // Windows answers "not found" below a file too, so the first thing that is there above decides.
  for (let p = target; ; p = path.dirname(p)) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(p);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === "EACCES" || code === "EPERM") return "denied";
      if (code !== "ENOENT" && code !== "ENOTDIR") return "blocked";
      if (path.dirname(p) === p) return "missing";
      continue;
    }
    if (p === target) return stat.isDirectory() ? "dir" : "file";
    return stat.isDirectory() ? "missing" : "blocked";
  }
}
