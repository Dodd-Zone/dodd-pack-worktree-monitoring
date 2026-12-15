// Profile globs (`**`, `*`, `?`) over repo-relative forward-slash paths. Used by
// review tiers (`review.high-risk`, `review.run-app`) and by verify
// (`verify.generated`, the `{changed:<glob>}` placeholder).

/** A profile glob as a regex over repo-relative forward-slash paths. A trailing `/` means everything under it. */
export function globToRegExp(glob: string): RegExp {
  let g = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  if (g.endsWith("/")) g += "**";
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*" && g[i + 1] === "*") {
      if (g[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** The first glob `file` matches, or null. */
export function matchesAny(file: string, globs: string[]): string | null {
  const p = file.replace(/\\/g, "/");
  for (const g of globs) if (globToRegExp(g).test(p)) return g;
  return null;
}
