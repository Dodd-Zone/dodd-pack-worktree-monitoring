// Tests for what `dodd wt` prints, saves, returns and posts: masked values (mask.ts), owner/name of a
// remote, and the quoted add-folder commands. The last part runs the commands on a throwaway
// workspace with local bare remotes and a fake gh. Every token here is made up and joined from parts.
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { addFolderHint } from "./add-folder.ts";
import { approveChecks } from "./approve.testkit.ts";
import { main } from "./cli.ts";
import { ghTokenFor, tail } from "./exec.ts";
import { DOTTED, MASK, maskText, NAMED_SHAPES, safeRemote, SHAPES } from "./mask.ts";
import { loadProfiles, ownerRepo } from "./profiles.ts";
import { classify } from "./review.ts";
import { verify } from "./verify.ts";
import { cleanup } from "./wt.ts";

let count = 0;
const test = async (name: string, run: () => void | Promise<void>) => {
  await run();
  process.stdout.write(`ok ${++count}: ${name}\n`);
};

const AT = "@";
const PASS = ["fixture", "pass", "0000"].join("-");
const CLASSIC = ["gh", "p_", "A1".repeat(18)].join("");
const FINE = ["github", "_pat_", "B2".repeat(11), "_", "c3".repeat(29), "d"].join("");
const APP = ["gh", "s_", "1234567", "_", ["ey", "J", "a".repeat(30), ".", "b".repeat(40), ".", "c-_".repeat(20)].join("")].join("");
const SHORT_APP = ["gh", "s_", "42", "_", "aaaa.bbbb.cccc"].join("");
const JWT = ["ey", "J", "h".repeat(20), ".", "p".repeat(20), ".", "s".repeat(20)].join("");
const OTHERS = [
  ["gl", "pat-", "x9".repeat(10)], ["gl", "pat-", "kR7vQ2-x".repeat(4), ".01.", "0a1b2c3d4"], ["xo", "xb-", "1".repeat(12), "-", "z".repeat(12)], ["xo", "xr-", "yZ3".repeat(8)],
  ["AI", "za", "k".repeat(35)], ["np", "m_", "n7".repeat(18)], ["AK", "IA", "Q2".repeat(8)], ["sk", "-", "d4".repeat(24)], ["sk", "-ant-", "api03-", "qR-7_".repeat(19)],
  ["sk", "-proj-", "Tu5".repeat(20)], ["sk", "-or-", "v1-", "0f".repeat(32)], ["sk", "_live_", "w".repeat(24)], ["rk", "_test_", "W8".repeat(12)], ["wh", "sec_", "e6".repeat(16)],
  ["123456789", ":A", "A", "t".repeat(33)], ["-----BEGIN ", "PRIVATE KEY-----\n", "MIIE".repeat(8), "\n-----END ", "PRIVATE KEY-----"],
].map((parts) => parts.join(""));
const TOKENS = [CLASSIC, FINE, APP, SHORT_APP, JWT, ...OTHERS];
/** What stands around a token: every token is tested in every one of these places. */
const PLACES: Array<[string, string]> = [
  ["", ""], ["token=", " next"], ["(", ")."], ['{"t":"', '"}'], ["TOKEN_", "\nnext"], ["\u001b[32m", "\u001b[0m"], ["\u001b[1;38:5:9m", " log"], ["\u001b[K", ""],
  ["\\u001b[32m", "\\u001b[0m"], ["a\\n", "\\n"], ["a\\r", "\\r"], ["a\\t", "\\t"], ["a\\u0026", "\\u0026"], ["a\\x3d", " "], ["t%3D", "%26"],
];
const SHA = "0123456789abcdef0123456789abcdef01234567";

await test("the user info of a URL is masked and the rest of the URL stays", () => {
  for (const [userInfo, rest] of [
    [`user:${PASS}`, "example.com/team/app.git"], [CLASSIC, "github.com/owner/app"], [PASS, "example.com:8443/app"], [`x-access-token:${APP}`, "github.com/owner/app.git"],
    [`user:a/${PASS}`, "example.com/app"], [`user:a#${PASS}`, "example.com/app"], [`user:a?${PASS}`, "example.com/app"], [`user:a@${PASS}`, "example.com/app"],
    ["user:12/34", "example.com/app"], ["user:12#34", "example.com:8443/app"], [`user:a',b${PASS}`, "example.com/app"], [`me@example.com:${PASS}`, "example.com/app"], [`me@example.com:a/${PASS}`, "example.com/app"], [`git:${PASS}`, "example.com/app"], [`user:${PASS}`, "[::1]:3000/app"],
  ]) {
    assert.equal(maskText(`fatal: unable to access 'https://${userInfo}@${rest}/': failed`), `fatal: unable to access 'https://${MASK}@${rest}/': failed`);
    assert.equal(safeRemote(`https://${userInfo}@${rest}`), `https://${MASK}@${rest}`);
  }
  assert.equal(maskText(`could not read Password for 'https://${PASS}@example.com': disabled`), `could not read Password for 'https://${MASK}@example.com': disabled`);
  assert.equal(maskText(`{"a":"https:\\/\\/u:${PASS}@example.com\\/app","b":1}`), `{"a":"https:\\/\\/${MASK}@example.com\\/app","b":1}`);
  assert.equal(maskText(`"https:\\\\\\/\\\\\\/u:${PASS}@example.com\\\\\\/app"`), `"https:\\\\\\/\\\\\\/${MASK}@example.com\\\\\\/app"`);
  assert.equal(maskText(`?next=https%3A%2F%2Fme%40mail%3A${PASS}%40example.com%2Fapp`), `?next=https%3A%2F%2F${MASK}%40example.com%2Fapp`);
  assert.equal(safeRemote(`user:${PASS} x@example.com/team/app`), `${MASK}@example.com/team/app`);
  // Git quotes the URL it could not use, so the user info may hold any character.
  for (const raw of [" ", "<", ">", '"', "`"]) assert.equal(maskText(`fatal: unable to access 'https://u:a${raw}${PASS}@example.com/app/': failed`), `fatal: unable to access 'https://${MASK}@example.com/app/': failed`);
});

await test("every token shape is masked in every place", () => {
  for (const shape of [DOTTED, ...SHAPES, ...NAMED_SHAPES]) assert(TOKENS.some((token) => token.match(shape)?.[0] === token), `no token in the table for ${shape}`);
  for (const token of TOKENS)
    for (const [before, after] of PLACES) assert.equal(maskText(before + token + after), before + MASK + after, JSON.stringify([before, token.slice(0, 7), after]));
  const basic = Buffer.from(`x-access-token:${PASS}`).toString("base64");
  for (const [before, after] of [["AUTHORIZATION: basic ", ""], ['{"Authorization":"Bearer ', '"}'], ["authorization: [ 'Bearer ", "' ]"], ["  authorization: [\n    'Bearer ", "'\n  ]"]])
    assert.equal(maskText(before + basic + after), before + MASK + after);
  const once = maskText(`https://${CLASSIC}@github.com/o/r ${FINE}`);
  assert.equal(maskText(once), once);
});

await test("a key of a named shape is masked whole, whatever it holds", () => {
  const starts = [["github", "_pat_"], ["gl", "pat-"], ["xo", "xb-"], ["sk", "-ant-"], ["sk", "-proj-"]].map((parts) => parts.join(""));
  const whole = (shape: RegExp, key: string) => key.match(shape)?.[0] === key;
  for (const named of NAMED_SHAPES) {
    const held = new Set<RegExp | undefined>();
    for (const start of starts) for (const inner of TOKENS) for (const before of ["", "kR7_", "kR7_vQ2_".repeat(6)]) for (const after of ["", "_x9", "_x9Lm4".repeat(8)]) {
      const key = start + before + inner + after;
      if (!whole(named, key)) continue; // too short, or with a character such a key cannot have
      held.add(SHAPES.find((shape) => whole(shape, inner)));
      for (const [left, right] of PLACES) assert.equal(maskText(left + key + right), left + MASK + right, JSON.stringify([start, before, inner.slice(0, 7), after]));
    }
    // With another key right after it, longer than what fits: neither keeps a part.
    for (const key of starts.map((start) => start + "kR7_vQ2_".repeat(6)).filter((k) => whole(named, k)))
      for (const next of TOKENS) if ([DOTTED, ...SHAPES].some((shape) => whole(shape, next))) assert.equal(maskText(`a ${key}${next} b`), `a ${MASK} b`);
    assert(held.size > 6, `only ${held.size} shapes fit into ${named}`);
  }
});

await test("a sign-in header is masked whole before, around and after every shape", () => {
  const words = ["gl", "pat-", "rotation-helper-"].join("");
  const value = "abcd1234efgh567x";
  for (const key of [...TOKENS.slice(0, -1), ...TOKENS.slice(0, -1).map((token) => words + token), `${words}${CLASSIC}-tail`]) {
    const seen = JSON.stringify(key.slice(0, 30));
    for (const label of ["Authorization: Bearer ", '{"authorization":"Basic ', "authorization: [ 'Bearer "]) {
      for (const [before, after] of [["", ""], ["abcd", ""], [value, ""], ["", "/abcd"], ["abcd/", "/abcd"]]) assert.equal(maskText(`${label}${before}${key}${after}" next`), `${label}${MASK}" next`, seen);
      for (const between of [" ", "\n", "-", "_", ""]) {
        const text = maskText(`${key}${between}${label}${value}" next`);
        assert(!text.includes(value) && text.endsWith(`${label.slice(label.search(/basic|bearer/i))}${MASK}" next`), `${seen}: ${text}`);
      }
    }
  }
});

await test("private key blocks are masked to their end, and the output after them stays", () => {
  const [begin, end] = [(kind: string) => ["-----BEGIN ", kind, "-----"].join(""), (kind: string) => ["-----END ", kind, "-----"].join("")];
  const lines = ["MIIEfa+e".repeat(8), "9/fakeKey".repeat(7) + "0", "QmFzZTY0ZmFrZQ=="];
  const pem = ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,00FF00FF00FF00FF", "", ...lines];
  const blocks: Array<[string, string[]]> = [
    ["PRIVATE KEY", lines], ["RSA PRIVATE KEY", pem], ["OPENSSH PRIVATE KEY", lines], ["PGP PRIVATE KEY BLOCK", ["Version: Fake 1", "Comment: made up", "", ...lines, "=aB3d"]],
  ];
  const rest = ["", "Build finished in 3s", "Tests: 12 passed", `HEAD is now at ${SHA} Fix`, "done"];
  const stamp = (i: number) => `2026-12-22T01:02:${String(i).padStart(2, "0")}.${"5".repeat(1 + (i % 3))}Z `;
  for (const [kind, body] of blocks) {
    // No prefix, a service name, a quote mark, a time, and the line numbers of `cat -n` and `grep -n -A`.
    for (const prefix of [() => "", () => "app-1  | ", () => "> ", stamp, (i: number) => `${String(i + 7).padStart(6)}\t`, (i: number) => (i === 1 ? "a.pem:1:" : `a.pem-${i}-`)]) {
      // Without an END line the headers and the base64 lines go, and what follows them stays.
      for (const key of [[...body, end(kind)], body]) {
        const block = (all: string[], from: number) => all.map((line, i) => prefix(from + i) + line).join("\n");
        assert.equal(maskText(block(["start", begin(kind), ...key, ...rest], 0)), `${block(["start", MASK], 0)}\n${block(rest, 2 + key.length)}`, kind);
      }
    }
    for (const newline of ["\\n", "\\r\\n", "\\\\n"]) {
      assert.equal(maskText(`{"key":"${[begin(kind), ...body, end(kind)].join(newline)}${newline}","b":1}`), `{"key":"${MASK}${newline}","b":1}`);
      assert.equal(maskText(`{"key":"${[begin(kind), ...body].join(newline)}","b":1}`), `{"key":"${MASK}","b":1}`);
    }
  }
  assert.equal(maskText(`${begin("PRIVATE KEY")} ${lines.join(" ")} exit 1`), `${MASK} exit 1`);
  assert.equal(maskText(`a ${begin("PRIVATE KEY")}\n${lines[0]}\nnext\n${begin("PRIVATE KEY")}\n${lines[0]}\n${end("PRIVATE KEY")} z`), `a ${MASK}\nnext\n${MASK} z`);
  assert.equal(maskText(`grep: ${begin("PRIVATE KEY")}\n${SHA} refs/heads/main\ndist/index.mjs`), `grep: ${MASK}\n${SHA} refs/heads/main\ndist/index.mjs`);
});

await test("a private key with no END line is masked up to the dots or the bracket after it", () => {
  const begin = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
  const [long, short] = ["MIIEfa+e".repeat(8), "9fakeKey7Q"];
  for (const after of ["...", "…", "..", ")", "]", "}", ">", ")]}", "</key>", " |", "|", ".", "... (12 more lines)", "...[cut]", "[...]", ") failed", "] exit 1", "}, next", ") {"])
    for (const key of [[long], [short], [long, long], [long, short]])
      for (const newline of ["\n", "", " ", "\\n", "\n> "]) {
        const block = begin + newline + key.join(newline) + after;
        for (const next of ["", "\nBuild finished in 3s", "\n}\n"]) assert.equal(maskText(`a (${block}${next}`), `a (${MASK}${after}${next}`, JSON.stringify([key.length, newline, after]));
      }
  assert.equal(maskText(`${begin}\n${long}...${short}\ndone`), `${MASK}\ndone`);
  for (const line of ["[WebServer] listening", "[WebServer]", "(FooBar) ok", "\u001b[32m[WebServer]\u001b[0m up", "<FooBar>", "done...", "... 3 more", "Node.js 24", "FooBar.test.ts passed", "src/app/FooBar2.test.tsx:12:5", "at run (src/app/FooBar2.ts:1:2)", "main...origin/main", "} catch (e) {", ") failed", `(${SHA})`, "FooBar() called", "}, refreshMs);", "GitHub](#releases) page"])
    assert.equal(maskText(`${begin}\n${long}\n${line}`), `${MASK}\n${line}`);
});

await test("ordinary output stays as it is", () => {
  for (const line of [
    "Author: Some One <someone@example.com>", `HEAD is now at ${SHA} Fix the list`, `1734840000:${SHA}`, `sha512-${"Zm9v".repeat(20)}==`,
    "C:\\work\\app\\src\\index.ts:12:5 - error TS2322", "/srv/app/node_modules/.pnpm/@scope+pkg@1.2.3/node_modules/@scope/pkg/index.js",
    "Tests: 12 passed, 12 total", "ok 3: ghs_token_is_masked_in_the_output_of_a_command", "PASS src/highs_2026_daily_values.test.ts", "pk_test_constraints passed",
    " * [new branch] feat/task-admin-page-redesign-of-the-list -> origin/feat/x", `task-${SHA}`, "Basic usage works", "authorization: token validation passed",
    "http://localhost:5173/@fs/srv/app/index.ts", "http://[::1]:3000/@vite/client", "https://unpkg.com/@scope/pkg@1.2.3/index.js", "https://example.com/a?mail=someone@example.com",
    "Switched to branch 'feat/sk-admin-dashboard-frontend-v2'", " * feat/sk-proj-settings-page-for-the-new-billing-team-2026 -> origin", "task-or-subtask-list-in-the-sidebar-of-the-dashboard", "acme/glpat-rotation-helper-scripts-v2", "acme/glpat-ghs_1_rotation-helper-scripts",
    "github_pat_rotation_helper_tool_v2", ["acme/xo", "xb-token-rotation-tool"].join(""), "src/ghs_1_token.test.ts", "docker://node:26@sha256:" + "0a".repeat(32), "http://localhost:${PORT}/@vite/client",
    "['http://localhost:3000','a@example.com']", '{"url":"http:\\/\\/localhost:5173\\/@fs\\/app"}', "https://localhost:8443/@scope/pkg@1.2.3/index.js", "?next=ssh%3A%2F%2Fgit%40github.com%2Fowner%2Fapp",
    "git@github.com:owner/app.git", "ssh://git@github.com/owner/app.git", "git+ssh://git@github.com/owner/app.git#v1", "https://github.com/owner/app/pull/12", "npm i @scope/pkg@^1.0.0",
  ]) assert.equal(maskText(line), line);
  for (const remote of ["acme/sk-admin-dashboard-frontend-v2", "https://github.com/acme/sk-admin-dashboard-frontend-v2", "owner/name", "git@github.com:owner/name", "git@github.com:owner/name.git", "ssh://git@github.com/owner/name", "https://github.com/owner/name", "/srv/git/name"]) assert.equal(safeRemote(remote), remote);
});

await test("command output is masked before it is cut", () => {
  const long = `${CLASSIC}\r\nhttps://u:${PASS}@example.com/a b\n${OTHERS.at(-1)}\nlast \n\n`;
  assert.equal(tail(long), `${MASK}\nhttps://${MASK}@example.com/a b\n${MASK}\nlast`);
  // Two lines from the end is inside the key block of the raw text.
  assert.equal(tail(long, 2), `${MASK}\nlast`);
});

await test("owner/name of a remote: normal forms, no user info, bounded length", () => {
  const forms: Array<[string, string | null]> = [
    ["owner/app", "owner/app"], [" owner/app.git ", "owner/app"], ["https://github.com/owner/app", "owner/app"], ["https://github.com/owner/app.git", "owner/app"],
    ["ssh://git@github.com/owner/app.git", "owner/app"], ["git@github.com:owner/app.git", "owner/app"], ["git@github.com:owner/app", "owner/app"], ["git@gitlab.com:team/app.git", "team/app"],
    ["git://github.com/owner/app.git", "owner/app"], ["https://www.github.com/owner/app", "owner/app"], ["github.com/owner/app", "owner/app"], ["me@example.com:team/app", "team/app"],
    ...["sk-admin-dashboard-frontend-v2", "glpat-rotation-helper-scripts", "github_pat_rotation_helper_tool", ".github", "a.b_c-d", CLASSIC].flatMap((name): Array<[string, string]> =>
      ["", "https://github.com/", "git@github.com:", "ssh://git@github.com/"].flatMap((start) => [[`${start}acme/${name}`, `acme/${name}`], [`${start}acme/${name}.git`, `acme/${name}`]])),
    ["https://github.com/owner/app/", null], ["https://GitHub.com/owner/app", null], [`ssh://git${AT}ssh.github.com:443/owner/app.git`, null], ["github:owner/app", null],
    [`https://user:${PASS}@github.com/owner/app.git`, "owner/app"], [`https://user:12/34${AT}github.com/owner/app`, "owner/app"], [`https://${CLASSIC}@github.com/owner/app`, "owner/app"],
    ["https://gitlab.com/team/app", null], ["https://github.com/owner", null], ["owner", null], ["", null],
    [`https://me@example.com:${PASS}@example.com/app`, null], [`https://github.com:${PASS}@example.com/app`, null],
    [`https://github.com/owner/${"a".repeat(2048)}`, null],
  ];
  for (const [remote, want] of forms) assert.equal(ownerRepo(remote), want, `form ${forms.findIndex(([r]) => r === remote)}`);
});

/** Less than this for 8 times the text: the cost is linear (about 8) and not quadratic (64). */
const LINEAR = 22;

/**
 * How much longer `run` takes for 8 times the text. The best of several rounds: a busy machine only makes one slower.
 * It takes more of them while the result is over the limit, however long they take, because a quadratic cost stays over it.
 */
function growth(run: (text: string) => unknown, make: (length: number) => string): number {
  const time = (text: string, calls: number) => {
    const from = performance.now();
    for (let i = 0; i < calls; i++) run(text);
    return (performance.now() - from) / calls;
  };
  const [small, large] = [make(2000), make(16_000)];
  let [perSmall, perLarge] = [Infinity, Infinity];
  for (let round = 0; round < 5 || (round < 40 && perLarge / perSmall >= LINEAR); round++) {
    perSmall = Math.min(perSmall, time(small, 40));
    perLarge = Math.min(perLarge, time(large, 5));
  }
  return perLarge / perSmall;
}

await test("the cost grows with the length of the text, not faster", () => {
  const units = ["github.com:", "://", "://a:b", "://a:b/", "a@", "://[", ":1", "eyJ", "-eyJ", "eyJa.", "ghs_1_", "ghs_1", "sk-ant-", "xoxb-", "123456789:A", "-----BEGIN" + " PRIVATE KEY-----", "-----BEGIN" + " PRIVATE KEY-----\nMIIEfa+e\n", "authorization: ", " ", "\\", "a", "-", "'http://", "%3A%2F%2F", "%3A%2F%2Fa%40", "\u001b[32m", "[1", "glpat-a-", "sk-ant-a_", "MIIEfa+e", "1\n", "\\n", "MIIEfa+e)", "MIIEfa+e...", "9a/Bc...", "[9a/Bc]", "(", "glpat-eyJ", "sk-ant-npm_", "github_pat_AIza"];
  for (const unit of units) {
    const make = (length: number) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
    // Also as the text after a BEGIN line with no END line, and in a quoted URL.
    for (const before of ["x", "x -----BEGIN" + " PRIVATE KEY-----", "x 'https://a:"]) {
      const ratio = growth(tail, (length) => `${before}${make(length)}x`);
      assert(ratio < LINEAR, `${JSON.stringify([before, unit])}: ratio ${ratio.toFixed(1)}`);
    }
  }
});

await test("a commit subject quoted as a review reason is masked", () => {
  const { matched } = classify({ files: [{ path: "src/a.ts", status: "M", added: 1, deleted: 0 }], highRisk: [], runApp: [], fixPrefix: "fix/", branch: null, harness: null, messages: [`fix: rotate ${CLASSIC}\n\nbody`] });
  assert(matched.some((m) => m.reason === `bug fix (commit "fix: rotate ${MASK}")`), JSON.stringify(matched));
});

await test("reading owner/name of a remote does bounded work", () => {
  const ratio = growth(ownerRepo, (length) => "github.com:".repeat(length / 11));
  assert(ratio < LINEAR, `ratio ${ratio.toFixed(1)}`);
});

await test("add-folder commands: one argument per path, unquoted paths unchanged", () => {
  const quoted = (folder: string, platform: NodeJS.Platform) => {
    const hint = addFolderHint(folder, platform);
    const arg = hint.codex.slice("codex --add-dir ".length, hint.codex.indexOf(" only makes the folder writable"));
    assert(hint.codex.endsWith(`codex -C ${arg}.`) && hint.cli.startsWith(`/add-dir ${arg} in a running session`) && hint.cli.includes(`claude --add-dir ${arg} (pipe`), hint.cli);
    assert(hint.path === folder && hint.desktop.includes(`pick ${folder}, or`));
    return arg;
  };
  for (const plain of ["C:\\work\\.wt\\app\\one", "C:\\work\\", "C:/work/app-1_2.x", "D:\\a~1\\b+c@d=e#f"]) assert.equal(quoted(plain, "win32"), plain);
  for (const plain of ["/srv/.wt/app/one", "/srv/a~1/b+c@d=e#f,g:h%", "/srv/größe"]) assert.equal(quoted(plain, "linux"), plain);
  const windows: Array<[string, string]> = [
    ["C:\\some dir\\app", '"C:\\some dir\\app"'], ["C:\\some dir\\", '"C:\\some dir\\\\"'], ["C:\\some dir\\\\", '"C:\\some dir\\\\\\\\"'],
    ['a "b" c', '"a \\"b\\" c"'], ['a\\"b', '"a\\\\\\"b"'], ["C:\\it's", '"C:\\it\'s"'], ["C:\\a&b", '"C:\\a&b"'],
  ];
  const posix: Array<[string, string]> = [
    ["/srv/some dir/app", "'/srv/some dir/app'"], ["/srv/it's", "'/srv/it'\\''s'"], ["/srv/$(id)/`id`", "'/srv/$(id)/`id`'"], ['/srv/a"b\\', "'/srv/a\"b\\'"], ["/srv/a;b*", "'/srv/a;b*'"],
  ];
  for (const [folder, want] of windows) assert.equal(quoted(folder, "win32"), want);
  for (const [folder, want] of posix) assert.equal(quoted(folder, "linux"), want);
  // And as this system reads the command line back.
  const script = "JSON.stringify(process.argv.slice(1))";
  for (const [folder] of process.platform === "win32" ? windows : posix) {
    const arg = quoted(folder, process.platform);
    const r = process.platform === "win32"
      ? spawnSync(process.execPath, ["-p", script, "--", arg, "next"], { argv0: "node", windowsVerbatimArguments: true, windowsHide: true, encoding: "utf8" })
      : spawnSync("/bin/sh", ["-c", `"$NODE" -p '${script}' -- ${arg} next`], { env: { ...process.env, NODE: process.execPath }, encoding: "utf8" });
    assert.deepEqual(JSON.parse(r.stdout), [folder, "next"], r.stderr);
  }
});

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dodd-wt-mask-")));
const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `git ${args[0]}: ${r.stderr}`);
  return r.stdout.trim();
};
/** Nothing of the made-up values is in `text`, not even a cut one. */
const clean = (text: string) => {
  for (const value of [PASS, ...TOKENS]) assert(!text.includes(value) && !text.includes(value.slice(0, 12)), `unmasked value in: ${maskText(text).slice(0, 2000)}`);
  return text;
};
const cli = async (...argv: string[]) => {
  const [lines, out]: string[][] = [[], []];
  const code = await main(argv, (s) => { lines.push(s); out.push(s); }, (s) => lines.push(s));
  return { code, text: lines.join("\n"), out: out.join("\n") };
};

try {
  const home = path.join(tmp, "ws");
  const remote = path.join(tmp, "remote.git");
  const ghState = path.join(tmp, "gh.json");
  const output = [`clone https://fixture:${PASS}@example.com/team/app.git`, ...TOKENS, `t <someone@example.com> ${SHA} feat/one`, "12 passed, 0 failed", `from https://fixture:${PASS}@example.com/team/app.git`].join("\n");
  const last = `from https://${MASK}@example.com/team/app.git`;
  for (const k of ["DODD_GH_ACCOUNTS", "GH_TOKEN", "JARVIS_HOME"]) delete process.env[k];
  Object.assign(process.env, {
    DODD_HOME: home, DODD_WT_GH: path.join(tmp, "gh.mjs"), FIXTURE_STATE: ghState, FIXTURE_OUTPUT: output, GIT_TERMINAL_PROMPT: "0",
    // No machine or user Git settings, so no credential helper is ever asked.
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmp, "empty.gitconfig"), GCM_INTERACTIVE: "never",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  });
  put(process.env.DODD_WT_GH!, `import fs from "node:fs";
const a = process.argv.slice(2), val = (n) => a[a.indexOf(n) + 1];
if (a[0] === "pr" && a[1] === "list") console.log(process.env.FIXTURE_PRS ?? "[]");
else if (a[0] === "pr" && a[1] === "create" && val("--title") !== "refuse") {
  fs.writeFileSync(process.env.FIXTURE_STATE, JSON.stringify({ title: val("--title"), body: fs.readFileSync(val("--body-file"), "utf8") }));
  console.log("https://fixture:${PASS}@github.com/owner/app/pull/1");
} else { console.error(process.env.FIXTURE_OUTPUT); process.exit(1); }
`);
  put(process.env.GIT_CONFIG_GLOBAL!, "");
  assert.equal(spawnSync("git", ["init", "--bare", "-b", "main", remote], { windowsHide: true }).status, 0);
  const base = (name: string) => path.join(tmp, name);
  sh(tmp, "clone", remote, base("app"));
  sh(base("app"), "checkout", "-b", "main");
  put(path.join(base("app"), "README.md"), "one\n");
  sh(base("app"), "add", "-A");
  sh(base("app"), "commit", "-m", "init");
  sh(base("app"), "push", "-u", "origin", "main");
  for (const name of ["plain", "offline", "moved", "readonly", "hooked"]) sh(tmp, "clone", remote, base(name));
  // Git prints this URL as it is when it cannot use it; nothing is contacted.
  sh(base("offline"), "remote", "set-url", "origin", `https://fixture:a/${PASS}@example.com/team/app.git`);
  sh(base("moved"), "remote", "set-url", "origin", `https://${CLASSIC}@github.com/owner/moved.git`); // only read, never fetched
  sh(base("readonly"), "remote", "set-url", "--push", "origin", `https://fixture:a/${PASS}@example.com/team/app.git`);
  put(path.join(base("hooked"), ".git", "hooks", "post-checkout"), "#!/bin/sh\nprintf '%s\\n' \"$FIXTURE_OUTPUT\" >&2\nexit 1\n");
  fs.chmodSync(path.join(base("hooked"), ".git", "hooks", "post-checkout"), 0o755);
  const print = 'node -e "console.log(process.env.FIXTURE_OUTPUT)"';
  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }] }));
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot: path.join(tmp, "wt") }));
  put(path.join(home, "profiles", "AA.yaml"), stringify({ repos: [
    { name: "app", base: base("app"), remote: "owner/app", verify: { quick: [print], deep: [print] }, review: { "high-risk": ["infra/**"] } },
    { name: "readonly", base: base("readonly"), remote: "owner/readonly" },
    { name: "hooked", base: base("hooked"), remote: "owner/hooked" },
    { name: "plain", base: base("plain"), remote: `https://${CLASSIC}@example.com/team/plain.git` },
    { name: "offline", base: base("offline"), remote: `https://fixture:${PASS}@github.com/owner/other.git`, setup: print },
    { name: "moved", base: base("moved"), remote: `https://fixture:${PASS}@github.com/owner/app.git` },
  ] }));
  approveChecks(home, process.env);
  const folder = (repo: string, slug: string) => path.join(tmp, "wt", repo, slug);
  const commit = (dir: string, message: string) => { put(path.join(dir, "work.txt"), `${message}\n`); sh(dir, "add", "-A"); sh(dir, "commit", "-m", message); };

  await test("wt profiles prints remotes without their user info", async () => {
    for (const args of [["profiles"], ["profiles", "--json"]]) {
      const text = clean((await cli(...args)).text).replaceAll('\\"', '"');
      assert(text.includes(`remote "https://${MASK}@example.com/team/plain.git" is not owner/name`), text);
      assert(text.includes(`remote https://${MASK}@github.com/owner/app.git does not match the base's origin (owner/moved)`), text);
    }
  });

  await test("wt create masks the fetch warning and the setup output, also as JSON and over MCP", async () => {
    const warning = `https://${MASK}@example.com/team/app.git`;
    assert(clean((await cli("create", "offline", "one")).text).includes(warning));
    const made = JSON.parse(clean((await cli("create", "offline", "two", "--json")).out));
    assert(made.warnings[0].includes(warning) && made.setup.detail.endsWith(`12 passed, 0 failed\n${last}`), JSON.stringify(made.setup));
    const request = JSON.stringify({ protocol: "dodd.tool-call/1", tool: "wt_create", arguments: { repo: "offline", slug: "three" }, grant: { projects: ["AA"] } });
    const mcp = spawnSync(process.execPath, [fileURLToPath(new URL("../dist/mcp.mjs", import.meta.url))], { input: request, encoding: "utf8", windowsHide: true });
    assert(JSON.parse(clean(mcp.stdout)).warnings[0].includes(warning), mcp.stderr);
  });

  await test("wt land masks its messages", async () => {
    const failed = await cli("land", folder("offline", "one"));
    assert(clean(failed.text).includes(`git fetch failed: `) && failed.text.includes(`https://${MASK}@example.com/team/app.git`), failed.text);
    assert.equal((await cli("create", "plain", "one")).code, 0);
    commit(folder("plain", "one"), "Add work");
    for (const args of [["land", folder("plain", "one")], ["land", folder("plain", "one"), "--json"]])
      assert(clean((await cli(...args)).text).replaceAll('\\"', '"').includes(`Pushed, but remote "https://${MASK}@example.com/team/plain.git" is not a GitHub owner/name`));
    // The next clones have a feat/one of their own: wt land would rightly keep this one.
    sh(remote, "update-ref", "-d", "refs/heads/feat/one");
    assert.equal((await cli("create", "readonly", "one")).code, 0);
    commit(folder("readonly", "one"), "Add work");
    const refused = clean((await cli("land", folder("readonly", "one"))).text);
    assert(refused.includes("git push failed: ") && refused.includes(`https://${MASK}@example.com/team/app.git`), refused);
    assert.throws(() => ghTokenFor("someone"), (e: Error) => Boolean(clean(e.message)) && e.message.includes(`https://${MASK}@example.com/team/app.git`));
  });

  await test("a worktree Git cannot add or remove: the reason is masked", async () => {
    const refused = clean((await cli("create", "hooked", "one")).text);
    assert(refused.includes("git worktree add failed:") && refused.includes(last), refused);
    assert.equal((await cli("create", "app", "locked")).code, 0);
    sh(base("app"), "worktree", "lock", "--reason", `used by https://fixture:${PASS}@example.com/job`, folder("app", "locked"));
    // A locked worktree is kept, and its lock reason is masked: as text, as JSON and over MCP.
    const reason = `locked in Git: used by https://${MASK}@example.com/job`;
    const request = JSON.stringify({ protocol: "dodd.tool-call/1", tool: "wt_cleanup", arguments: {}, grant: { projects: ["AA"] } });
    const mcp = spawnSync(process.execPath, [fileURLToPath(new URL("../dist/mcp.mjs", import.meta.url))], { input: request, encoding: "utf8", windowsHide: true });
    for (const shown of [(await cli("cleanup")).text, (await cli("cleanup", "--json")).out, mcp.stdout]) assert(clean(shown).includes(reason), shown);
    // Git refuses a removal that cleanup started: it is locked after the last check, right before Git's own command.
    assert.equal((await cli("create", "app", "late")).code, 0);
    const real = childProcess.spawnSync;
    childProcess.spawnSync = ((cmd: string, args: string[], options: object) => {
      if (args?.includes("remove") && args.includes("worktree")) real("git", ["-C", base("app"), "worktree", "lock", "--reason", `taken by https://fixture:${PASS}@example.com/late`, folder("app", "late")], options);
      return real(cmd, args, options);
    }) as typeof real;
    syncBuiltinESMExports();
    try {
      const { removable } = cleanup({ yes: true, minAgeDays: 0 });
      const notes = clean(removable.find((r) => r.entry.branch === "feat/late")!.notes.join("\n"));
      assert(notes.includes("git worktree remove failed: ") && notes.includes(`taken by https://${MASK}@example.com/late`), notes);
    } finally {
      childProcess.spawnSync = real;
      syncBuiltinESMExports();
    }
  });

  await test("a profile error that quotes the file is masked", () => {
    const bad = path.join(tmp, "bad");
    put(path.join(bad, "profiles", "_defaults.yaml"), stringify({ wtRoot: path.join(tmp, "wt") }));
    put(path.join(bad, "profiles", "AA.yaml"), `repos:\n  - remote: *https://fixture:${PASS}@example.com/team/app\n`);
    put(path.join(bad, "profiles", "BB.yaml"), stringify({ repos: [{ name: "b", base: tmp, remote: "o/b", [`https://fixture:${PASS}@example.com/team/b`]: 1 }] }));
    assert.throws(() => loadProfiles(bad), (e: Error) => ["app", "b"].every((name) => clean(e.message).includes(`https://${MASK}@example.com/team/${name}`)));
  });

  await test("the PR body, its file and the verify evidence are masked; the rest of the output stays", async () => {
    assert.equal((await cli("create", "app", "one")).code, 0);
    const dir = folder("app", "one");
    commit(dir, `Add work ${FINE}`);
    const intro = path.join(tmp, "intro.md");
    put(intro, `See https://${CLASSIC}@github.com/owner/app and ${APP}.`);
    const run = await cli("land", dir, "--body-file", intro, "--json");
    clean(run.text);
    const landed = JSON.parse(run.out);
    assert.equal(landed.ok, true, landed.message);
    assert.equal(landed.pr, `https://${MASK}@github.com/owner/app/pull/1`);
    const pr = JSON.parse(clean(fs.readFileSync(ghState, "utf8")));
    assert.equal(pr.title, `Add work ${MASK}`);
    assert.equal(fs.readFileSync(landed.bodyFile, "utf8"), pr.body);
    assert(pr.body.startsWith(`See https://${MASK}@github.com/owner/app and ${MASK}.`), pr.body);
    for (const kept of [`clone https://${MASK}@example.com/team/app.git`, `t <someone@example.com> ${SHA} feat/one`, "12 passed, 0 failed"]) assert(pr.body.includes(kept), kept);

    const refused = clean((await cli("land", dir, "--title", "refuse")).text);
    assert(refused.includes("gh pr create failed: ") && refused.includes(last), refused);

    // A PR that is open and not a draft, for a change that needs a person: gh cannot turn it back into a draft.
    assert.equal((await cli("create", "app", "risky")).code, 0);
    put(path.join(folder("app", "risky"), "infra", "main.tf"), "x\n");
    commit(folder("app", "risky"), "Change the setup");
    process.env.FIXTURE_PRS = JSON.stringify([{ number: 7, state: "OPEN", url: "https://github.com/owner/app/pull/7", isDraft: false }]);
    const risky = clean((await cli("land", folder("app", "risky"), "--run-missing")).text);
    delete process.env.FIXTURE_PRS;
    assert(risky.includes("could not be turned back into one (") && risky.includes(last), risky);

    // A test-gaming finding quotes the first 120 characters of a line: this one ends inside the token.
    put(path.join(dir, "a.test.js"), `it.${"on"}ly("${"x".repeat(80)}", "${CLASSIC}");\n`);
    sh(dir, "commit", "--allow-empty", "-m", `More work\n\nverify-allow: agreed, see ${CLASSIC}`);
    const r = verify({ path: dir });
    assert.equal(r.gaming.allowed, `agreed, see ${MASK}`);
    clean(JSON.stringify(r));
    assert(r.gaming.findings[0].detail.endsWith(`"${MASK}");`), r.gaming.findings[0].detail);
    for (const file of [r.evidenceFile, r.evidenceFile.replace(/\.md$/, ".json")]) assert(clean(fs.readFileSync(file, "utf8")).includes("12 passed, 0 failed"));
  });
  process.stdout.write(`mask: ${count} checks passed\n`);
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.log(`(temp cleanup left ${tmp}: ${(e as Error).message})`); // never in place of what failed above
  }
}
