// `{changed}` and `{changed:<glob>}` in a verify command. The file names that take their place come quoted, so a
// command that puts quotes of its own around the placeholder is refused (docs/worktrees.md, "Deep verify").

/**
 * The placeholder for changed files, with its glob. A glob may hold `{a,b}`; behind its first "}" nothing may follow
 * that means something to a shell, so that the longer match never takes in a quote, a comment or another command.
 */
export const CHANGED = /\{changed(?::([^{}]*\{[^{}]*\}(?:[^{}"'`\\$#;&|<>\n]|\{[^{}"'`\\$#;&|<>\n]*\})*|[^}]+))?\}/g;

const at = (command: string, i: number): string | null => {
  const m = new RegExp(CHANGED.source, "y");
  m.lastIndex = i;
  return m.exec(command)?.[0] ?? null;
};

type Where = "quotes" | "backquotes" | "comment" | "beside" | "expression" | "unclear";

/**
 * Where the first placeholder stands that can't take quoted names, read as `sh` reads the line; null when each one
 * stands in plain text. What dash and bash read differently, or what is not followed here, is "unclear" from there on.
 */
function misplaced(command: string): { where: Where; name: string } | null {
  // What the reader is in, the innermost last; empty: plain text, also in an unquoted `$( )`, which is read like it.
  const inside: ("double" | "brace" | { parens: number })[] = [];
  const has = (kind: "double") => inside.includes(kind);
  /** The first placeholder from `from` up to `to`, as a finding. */
  const find = (from: number, to: number, where: Where) => {
    for (let i = from; i < to; i++) {
      const name = at(command, i);
      if (name) return { where, name };
    }
    return null;
  };
  const rest = (i: number) => find(i, command.length, "unclear");
  let wordStart = true;
  let hereDoc = false;
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    const top = inside.at(-1);
    const next = command[i + 1];
    const name = at(command, i);
    if (name) {
      if (inside.length) return { where: has("double") ? "quotes" : "expression", name };
      i += name.length;
      wordStart = false;
      continue;
    }
    // Before a placeholder both change what its first quote means.
    if ((ch === "\\" || ch === "$") && at(command, i + 1)) return { where: has("double") ? "quotes" : "beside", name: at(command, i + 1)! };
    if (ch === "\\") {
      i += 2;
      if (next !== "\n") wordStart = false;
      continue;
    }
    if (ch === "`") {
      // Read raw up to the next backquote without a backslash, whatever stands between.
      let end = i + 1;
      while (end < command.length && command[end] !== "`") end += command[end] === "\\" ? 2 : 1;
      const found = find(i + 1, end, has("double") ? "quotes" : "backquotes");
      if (found) return found;
      i = end + 1;
      wordStart = false;
      continue;
    }
    // `$$` is one parameter, so the `(` or `{` behind it opens nothing: what follows is not read on.
    if (ch === "$" && next === "$" && /[({]/.test(command[i + 2] ?? "")) return rest(i);
    if (ch === "$" && next === "(") {
      if (command[i + 2] === "(") {
        const end = /^\$\(\(([^()'"\\`$]|\$(?=\w)|\((?:[^()'"\\`$]|\$(?=\w))*\))*\)\)/.exec(command.slice(i))?.[0].length;
        if (!end) return rest(i); // it may also be a `$( (…) )`
        const found = find(i, i + end, has("double") ? "quotes" : "expression");
        if (found) return found;
        i += end;
        wordStart = false;
        continue;
      }
      if (inside.length) inside.push({ parens: 0 });
      i += 2;
      wordStart = true;
      continue;
    }
    if (ch === "$" && next === "{") {
      if (top === "double") {
        const end = /^\$\{(?:[^'"\\`${}]|\$(?=\w))*\}/.exec(command.slice(i))?.[0].length;
        if (!end) return rest(i); // quotes in there mean something else in each shell
        i += end;
      } else {
        inside.push("brace");
        i += 2;
      }
      wordStart = false;
      continue;
    }
    if (top === "double") {
      if (ch === '"') inside.pop();
      i++;
      wordStart = false;
      continue;
    }
    if (ch === '"') {
      inside.push("double");
      i++;
      continue;
    }
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      const found = find(i + 1, end < 0 ? command.length : end, "quotes");
      if (found) return found;
      // bash reads `$'it\'s'` as one text, dash ends it at the second quote.
      if (end < 0 || (command[i - 1] === "$" && command[end - 1] === "\\")) return rest(i);
      i = end + 1;
      wordStart = false;
      continue;
    }
    if (top === "brace") {
      if (ch === "}") inside.pop();
      i++;
      wordStart = false;
      continue;
    }
    if (ch === "#" && wordStart) {
      if (command[i - 1] === ")") return rest(i); // after `$(…)` it belongs to the word
      const end = command.indexOf("\n", i);
      const found = find(i, end < 0 ? command.length : end, has("double") ? "quotes" : "comment");
      if (found) return found;
      i = end < 0 ? command.length : end;
      continue;
    }
    if (ch === "<" && next === "<") {
      if (command[i + 2] === "<") i++;
      else hereDoc = true;
      i += 2;
      wordStart = true;
      continue;
    }
    if (ch === "\n" && hereDoc) return rest(i); // the text of a here-document
    if (typeof top === "object") {
      // `case x in a)` closes a parenthesis that nothing opened.
      if (wordStart && /^case\s/.test(command.slice(i))) return rest(i);
      if (ch === "(") top.parens++;
      else if (ch === ")" && top.parens-- === 0) {
        inside.pop();
        i++;
        wordStart = false;
        continue;
      }
    }
    wordStart = /[ \t\n;&|()<>]/.test(ch); // for `sh` no other blank starts a new word
    i++;
  }
  return null;
}

/** The line without the quotes that hold nothing but a placeholder, or null when that doesn't make it a good one. */
function withoutQuotes(command: string): string | null {
  const out = command.replace(new RegExp(`(["'])(${CHANGED.source})\\1`, "g"), "$2");
  return out !== command && !misplaced(out) ? out : null;
}

/** Why a verify command with `{changed}` can't run as it is written, or null. Windows takes every command, as before. */
export function placeholderProblem(command: string, platform: NodeJS.Platform = process.platform): string | null {
  const found = platform === "win32" ? null : misplaced(command);
  if (!found) return null;
  const { where, name } = found;
  const [stands, advice] = {
    quotes: ["inside quotes", `Take it out of the quotes; a command that needs quotes of its own gets the names as "$@": \`bash -c 'eslint "$@"' sh {changed}\``],
    backquotes: ["inside backquotes", "Take it out of them; $( ) without quotes around it works"],
    comment: ["in a comment", "Take it out of the comment"],
    beside: ["right after a backslash or a $", "Take that character away"],
    expression: ["inside ${ } or $(( ))", "Take it out of there"],
    unclear: ["where it can't be told whether it is inside quotes", "Put it before the other quotes, or into a shorter line"],
  }[where] as [string, string];
  const good = where === "quotes" ? withoutQuotes(command) : null;
  return `refused, nothing ran: in the line \`${command}\` ${name} stands ${stands}, and the file names come quoted already. ${good ? `Write it without the quotes: \`${good}\`` : `${advice}.`}`;
}
