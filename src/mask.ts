// Masks for text that `dodd wt` prints, saves as evidence, returns to an agent or puts into a PR
// body. Two kinds of values become MASK: the user info of a URL (`https://user:password@host`, or a
// token alone before the `@`) and known token shapes, private keys included.
//
// Mask first, cut after: a value that was already cut no longer has its shape.
//
// Every pattern reads its text once: after a prefix of fixed length a match cannot fail, so nothing
// is read again from a later start. A shape that needs more than that is decided in a callback.

export const MASK = "***";

/** `://`, also with the slashes escaped once or twice as JSON writers do; captured, so split() keeps it. */
const SCHEME_END = /(:\\{0,4}\/\\{0,4}\/)/;

/** The user info at the start of `part`, the text after a `://`. The login `git` names nobody and stays. */
function hideUserInfo(part: string): string {
  // The authority ends at a path, query or fragment, or where a quoted list goes on.
  const end = part.search(/\\{0,4}[/?#]|'[,\])}]/);
  const authority = end < 0 ? part : part.slice(0, end);
  let at = authority.lastIndexOf("@");
  // Neither `host`, `host:port` nor `host:${PORT}` follows: the user info holds a raw "/", "?" or "#" and ends at a later "@".
  const host = authority.slice(at + 1).replace(/^\[[^\]]*\]/, "");
  if (/:(?!\d*$|\$\{\w+\}$)/.test(host)) at = Math.max(at, part.lastIndexOf("@"));
  // `user:12/34@example.com/app` starts like `host:port/path`; a host name and a path after the last "@" tell them apart.
  else if (at < 0 && /:\d+$/.test(host) && /^@[\w.-]+\.[a-z]{2,}(?::\d+)?\//i.test(part.slice(part.lastIndexOf("@")))) at = part.lastIndexOf("@");
  // An image digest (`node:26@sha256:...`) is no user info.
  if (at < 0 || part.slice(0, at) === "git" || /^@sha\d{3}:[0-9a-f]{32}/.test(part.slice(at, at + 40))) return part;
  return MASK + part.slice(at);
}

/** `text`, one remote or one run of characters without spaces, with the user info of every URL in it masked. */
function hideInUrls(text: string): string {
  return text.split(SCHEME_END).map((part, i) => (i > 0 && i % 2 === 0 ? hideUserInfo(part) : part)).join("");
}

// An escape that ends in a letter or digit: a colour code, a written-out line break or character code, a
// percent-encoded character. A shape that may not start inside a word may start right after one.
const ESCAPE = String.raw`(?<=\[[\d;:]{0,20}[mK]|\\(?:[nrt]|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})|%[0-9A-Fa-f]{2})`;
const START = `(?:(?<![A-Za-z0-9])|${ESCAPE})`;

/** Shapes that no ordinary text has. */
export const SHAPES: RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{30}[A-Za-z0-9]*/g, // GitHub, classic
  /xox[abeprs]-\d[\w-]{9}[\w-]*/g, // Slack
  /AIza[\w-]{35}/g, // Google
  /npm_[A-Za-z0-9]{30}[A-Za-z0-9]*/g,
  /(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g, // AWS
  new RegExp(`${START}sk-[A-Za-z0-9]{32}[\\w-]*`, "g"), // model providers, older keys
  new RegExp(`${START}[rs]k_(?:live|test)_[A-Za-z0-9]{16}[A-Za-z0-9]*`, "g"), // Stripe
  /whsec_[A-Za-z0-9]{16}[A-Za-z0-9]*/g,
  new RegExp(`(?:(?<!\\d)|${ESCAPE})\\d{8,10}:AA[\\w-]{33}[\\w-]*`, "g"), // Telegram
];

/**
 * Stands for every character of a found shape until all shapes were looked for, so that a key which holds
 * another shape still has its own. A noncharacter: no text has it.
 */
const FOUND = "\uFDD0";
const markFound = (match: string) => FOUND.repeat(match.length);

/** Shapes a repository or branch name can have too (`sk-admin-dashboard-frontend`): not masked when the value is words. */
export const NAMED_SHAPES: RegExp[] = [
  /github_pat_([\w\uFDD0]{20}[\w\uFDD0]*)/g, // GitHub, fine-grained
  /glpat-([\w\uFDD0-]{16}[\w\uFDD0-]*(?:\.[\w\uFDD0-]+)*)/g, // GitLab
  /xox[abeprs]-([A-Za-z\uFDD0][\w\uFDD0-]{9}[\w\uFDD0-]*)/g, // Slack, older
  new RegExp(`${START}sk-(?:ant|proj|svcacct|admin|or)-([\\w\uFDD0-]{40}[\\w\uFDD0-]*)`, "g"), // model providers; real keys have 58 and more
];

/** Words with separators between them: no part is as long, or as mixed, as a part of a random value. */
function isWords(value: string): boolean {
  return value.split(/[-_./+]/).every((part) => /^(?!\d{9})(?:[a-z\d]{0,15}|[A-Z][a-z\d]{0,14}|[A-Z]{1,15}\d{0,8})$/.test(part));
}

/** GitHub's current app token (`ghs_<digits>_<three parts>`) and a JSON web token: parts joined by dots. */
export const DOTTED = /(?:gh[pousr]_\d+_|eyJ)[\w-]*(?:\.[\w-]+)*/g;
/** The end of a file name such as `ghs_1_token.test.ts`. */
const FILE_END = /\.(?:[cm]?[jt]sx?|json|ya?ml|md|html|s?css|snap|csv|sql|txt|log|sh|py|go|rs|rb|java)$/;

/** A sign-in header's value; the header and its scheme stay. A found key may stand in the value, or end with the header's name. */
const HEADER = /((?:authorization|\uFDD0)[\\"']{0,4}\s{0,3}[:=]\s{0,3}(?:\[\s{0,12})?[\\"']{0,4}(?:basic|bearer)\s{1,3})[\w\uFDD0.~+/=-]{16}[\w\uFDD0.~+/=-]*/gi;

const BEGIN_KEY = /-{4,5} ?BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)? ?-{4,5}/;
const END_KEY = /-{4,5} ?END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)? ?-{4,5}/;
const KEY_HEADER = /^\s{0,8}(?:Proc-Type|DEK-Info|Version|Comment|Charset|Hash|MessageID|Subject|X-[\w-]{1,40}): /i;
/** Quotes, punctuation, spaces and colour codes around a word. */
const GAP = String.raw`(?:[^A-Za-z0-9/\x1b]|\x1b\[[\d;:]{0,20}[mK])*`;
/** Where a key was cut short or the text around it goes on: dots, a closing bracket or tag, a table line. */
const CUT = String.raw`(?:\.\.|[)\]}>|…]|</|[[(<](?:\.\.|…))`;
const KEY_WORD = new RegExp(String.raw`${GAP}([A-Za-z0-9/][A-Za-z0-9+/]*={0,2})(?=${CUT}|[.!?]?(?:[\s"'\x60,;\\\x1b]|$))`, "y");
const BLANK = new RegExp(`^${GAP}$`);
const IS_CUT = new RegExp(`^${CUT}`);
/** An opening bracket before a word (`[WebServer] started`): the closing one after it says nothing about a key. */
const OPENED = /(?<!\x1b)[[({<]/;
/** A name in code (`}, refreshMs);`) looks like the short end of a key too. */
const CAMEL_CASE = /^(?=.{6})[A-Za-z][a-z]+(?:[A-Z][a-z]+)+$/;
/** What follows the last word of a line or of a quoted text. */
const ALONE = new RegExp(`^(?:${GAP}$|\\\\?["'\x60])`);

/** How much of the start of `line` is base64 of a key: long or padded words, or one shorter word that stands alone or was cut. */
function keyPart(line: string): number {
  let end = 0;
  KEY_WORD.lastIndex = 0;
  for (let m; (m = KEY_WORD.exec(line)); end = KEY_WORD.lastIndex) {
    const [, word] = m;
    const long = (word.length >= 20 && /[\d+/]/.test(word)) || word.endsWith("=");
    const rest = line.slice(KEY_WORD.lastIndex);
    const last = IS_CUT.test(rest) ? !OPENED.test(m[0]) && !CAMEL_CASE.test(word) : ALONE.test(rest);
    if (isWords(word.replace(/=/g, "")) || /^[0-9a-f]{40}$/.test(word) || !(long || last)) break;
  }
  return end;
}

/** What may differ between the prefixes of two lines: a number or time, the width of a gap, and the ":" or "-" of grep. */
const LOOSE = [/\d+/y, /\s+/y, /[:-]/y];

/** How long the start of `line` is that repeats `prefix`: a service name, a time, a line number. */
function samePrefix(line: string, prefix: string): number {
  const after = (re: RegExp, text: string, from: number) => { re.lastIndex = from; return re.test(text) ? re.lastIndex : 0; };
  let [i, j] = [0, 0];
  while (i < line.length && j < prefix.length) {
    const both = LOOSE.map((re) => [after(re, line, i), after(re, prefix, j)]).find(([a, b]) => a && b);
    if (both) [i, j] = both;
    else if (line[i++] !== prefix[j++]) return i - 1;
  }
  return i;
}

/** Where the key ends in `text`, which follows a BEGIN line and has no END line: after its last header or base64 line. */
function keyEnd(text: string, prefix: string): number {
  let [at, end, body] = [0, 0, false];
  for (const [i, line] of text.split(/(\r?\n|\\{1,8}[nr])/).entries()) {
    if (i % 2 === 0) {
      const from = i > 0 ? samePrefix(line, prefix) : 0;
      const rest = line.slice(from);
      const part = keyPart(rest);
      if (part) [end, body] = [at + from + part, true];
      else if (!body && KEY_HEADER.test(rest)) end = at + line.length;
      else if (!BLANK.test(rest)) break;
      if (part && !BLANK.test(rest.slice(part))) break;
    }
    at += line.length;
  }
  return end;
}

/** Private key blocks, PGP ones included, from the BEGIN line to the END line, or to the last line of the key. */
function hideKeys(text: string): string {
  const [before, ...blocks] = text.split(BEGIN_KEY);
  let [out, previous] = [before, before];
  for (const block of blocks) {
    const end = END_KEY.exec(block);
    out += MASK + block.slice(end ? end.index + end[0].length : keyEnd(block, previous.slice(previous.lastIndexOf("\n") + 1)));
    previous = block;
  }
  return out;
}

function maskShapes(text: string): string {
  let out = hideKeys(text).replace(DOTTED, (m) => (m.split(".").length >= 3 && (m.length > 80 || !FILE_END.test(m)) ? markFound(m) : m));
  for (const re of SHAPES) out = out.replace(re, markFound);
  for (const re of NAMED_SHAPES) out = out.replace(re, (m, value: string) => (isWords(value) ? m : markFound(m)));
  return out.replace(HEADER, `$1${MASK}`).replace(/\uFDD0+/g, MASK);
}

/** `text` with the user info of its URLs and every known token shape masked; everything else stays as it is. */
export function maskText(text: string): string {
  return maskShapes(text
    // Git quotes the URL it could not use: up to the closing quote, whatever the user info holds.
    .replace(/'([a-z][a-z+]{1,11}:\/\/[^'\r\n]*)'/gi, (_, url: string) => `'${hideInUrls(url)}'`)
    .replace(/[^\s"<>`]+/g, (run) => (run.includes("@") ? hideInUrls(run) : run))
    // The same, percent-encoded.
    .replace(/(%3A%2F%2F)((?:[^\s%&"'<>]|%(?!2F|3F|23))*)%40/gi, (m, scheme: string, user: string) => (user === "git" ? m : `${scheme}${MASK}%40`)));
}

/** One git remote without its user info. `owner/name` and `git@host:owner/name` stay as they are. */
export function withoutUserInfo(remote: string): string {
  return SCHEME_END.test(remote) ? hideInUrls(remote) : hideUserInfo(remote);
}

/** One git remote for printing. */
export function safeRemote(remote: string): string {
  return maskShapes(withoutUserInfo(remote));
}
