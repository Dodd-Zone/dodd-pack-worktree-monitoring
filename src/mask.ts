// Masks for text that `dodd wt` prints, saves as evidence, returns to an agent or puts into a PR
// body. Two kinds of values become MASK: the user info of a URL (`https://user:password@host`, or a
// token alone before the `@`) and known token shapes.
//
// Mask first, cut after: a value that was already cut no longer has its shape.
//
// Every pattern reads its text once: after a prefix of fixed length a match cannot fail, so nothing
// is read again from a later start. A shape that needs more than that is decided in a callback.

export const MASK = "***";

/** `://`, also with the slashes escaped as some JSON writers do; captured, so split() keeps it. */
const SCHEME_END = /(:\\?\/\\?\/)/;

/** The user info at the start of `part`, the text after a `://`. The login `git` names nobody and stays. */
function hideUserInfo(part: string): string {
  const end = part.search(/[/?#]/);
  const authority = end < 0 ? part : part.slice(0, end);
  let at = authority.lastIndexOf("@");
  // Neither `host` nor `host:port` follows: the user info holds a raw "/", "?" or "#" and ends at a later "@".
  const host = authority.slice(at + 1).replace(/^\[[^\]]*\]/, "");
  if (/:(?!\d*$)/.test(host)) at = Math.max(at, part.lastIndexOf("@"));
  return at < 0 || part.slice(0, at) === "git" ? part : MASK + part.slice(at);
}

/** `text`, one remote or one run of characters without spaces, with the user info of every URL in it masked. */
function hideInUrls(text: string): string {
  return text.split(SCHEME_END).map((part, i) => (i > 0 && i % 2 === 0 ? hideUserInfo(part) : part)).join("");
}

const SHAPES: RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{30}[A-Za-z0-9]*/g, // GitHub, classic
  /github_pat_[A-Za-z0-9]{20}\w*/g, // GitHub, fine-grained
  /glpat-[\w-]{16}[\w.-]*/g, // GitLab
  /xox[abeprs]-[\w-]{10}[\w-]*/g, // Slack
  /AIza[\w-]{35}/g, // Google
  /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{30}[A-Za-z0-9]*/g,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g, // AWS
  /(?<![A-Za-z0-9])sk-(?:(?:ant|proj|svcacct|admin|or)-[\w-]{20}|[A-Za-z0-9]{32})[\w-]*/g, // model providers
  /(?<![A-Za-z0-9])(?:[rs]k_(?:live|test)|whsec)_[A-Za-z0-9]{16}[A-Za-z0-9]*/g, // Stripe
  /(?<!\d)\d{8,10}:AA[\w-]{33}[\w-]*/g, // Telegram
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[^-]*-----END [A-Z ]{0,40}PRIVATE KEY-----/g,
];

/** GitHub's current app token (`ghs_<digits>_<three parts>`) and a JSON web token: parts joined by dots. */
const DOTTED = /(?:gh[pousr]_\d+_|eyJ)[\w-]*(?:\.[\w-]+)*/g;

/** A sign-in header's value; the header and its scheme stay. */
const HEADER = /(authorization[\\"']{0,2}\s{0,3}[:=]\s{0,3}[\\"']{0,2}(?:basic|bearer)\s{1,3})[\w.~+/=-]{16}[\w.~+/=-]*/gi;

function maskShapes(text: string): string {
  // A short match right after a letter is the end of a word with a file name behind it, not a token.
  let out = text.replace(DOTTED, (m, at: number, all: string) =>
    m.split(".").length >= 3 && (m.length > 80 || !/[A-Za-z]/.test(all.charAt(at - 1))) ? MASK : m);
  for (const re of SHAPES) out = out.replace(re, MASK);
  return out.replace(HEADER, `$1${MASK}`);
}

/** `text` with the user info of its URLs and every known token shape masked; everything else stays as it is. */
export function maskText(text: string): string {
  return maskShapes(text.replace(/[^\s"<>`]+/g, (run) => (run.includes("@") ? hideInUrls(run) : run)));
}

/** One git remote for printing. `owner/name` and `git@host:owner/name` stay as they are. */
export function safeRemote(remote: string): string {
  return maskShapes(SCHEME_END.test(remote) ? hideInUrls(remote) : hideUserInfo(remote));
}
