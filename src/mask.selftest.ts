// Tests for what `dodd wt` prints, saves, returns and posts: masked values (mask.ts), owner/name of a
// remote, and the quoted add-folder commands. The last part runs the commands on a throwaway
// workspace with local bare remotes and a fake gh. Every token here is made up and joined from parts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { addFolderHint } from "./add-folder.ts";
import { main } from "./cli.ts";
import { ghTokenFor, tail } from "./exec.ts";
import { MASK, maskText, safeRemote } from "./mask.ts";
import { ownerRepo } from "./profiles.ts";
import { verify } from "./verify.ts";

let count = 0;
const test = async (name: string, run: () => void | Promise<void>) => {
  await run();
  process.stdout.write(`ok ${++count}: ${name}\n`);
};

const PASS = ["fixture", "pass", "0000"].join("-");
const CLASSIC = ["gh", "p_", "A1".repeat(18)].join("");
const FINE = ["github", "_pat_", "B2".repeat(11), "_", "c3".repeat(29), "d"].join("");
const APP = ["gh", "s_", "1234567", "_", ["ey", "J", "a".repeat(30), ".", "b".repeat(40), ".", "c-_".repeat(20)].join("")].join("");
const SHORT_APP = ["gh", "s_", "42", "_", "aaaa.bbbb.cccc"].join("");
const JWT = ["ey", "J", "h".repeat(20), ".", "p".repeat(20), ".", "s".repeat(20)].join("");
const OTHERS = [
  ["gl", "pat-", "x9".repeat(10)], ["xo", "xb-", "1".repeat(12), "-", "z".repeat(12)], ["AI", "za", "k".repeat(35)],
  ["np", "m_", "n7".repeat(18)], ["AK", "IA", "Q2".repeat(8)], ["sk", "-ant-", "q".repeat(30)], ["sk", "_live_", "w".repeat(24)],
  ["123456789", ":A", "A", "t".repeat(33)], ["-----BEGIN ", "PRIVATE KEY-----\n", "MIIE".repeat(8), "\n-----END ", "PRIVATE KEY-----"],
].map((parts) => parts.join(""));
const TOKENS = [CLASSIC, FINE, APP, SHORT_APP, JWT, ...OTHERS];
const SHA = "0123456789abcdef0123456789abcdef01234567";

await test("the user info of a URL is masked and the rest of the URL stays", () => {
  for (const [userInfo, rest] of [
    [`user:${PASS}`, "example.com/team/app.git"], [CLASSIC, "github.com/owner/app"], [PASS, "example.com:8443/app"], [`x-access-token:${APP}`, "github.com/owner/app.git"],
    [`user:a/${PASS}`, "example.com/app"], [`user:a#${PASS}`, "example.com/app"], [`user:a?${PASS}`, "example.com/app"], [`user:a@${PASS}`, "example.com/app"],
    [`me@example.com:${PASS}`, "example.com/app"], [`me@example.com:a/${PASS}`, "example.com/app"], [`git:${PASS}`, "example.com/app"], [`user:${PASS}`, "[::1]:3000/app"],
  ]) {
    assert.equal(maskText(`fatal: unable to access 'https://${userInfo}@${rest}/': failed`), `fatal: unable to access 'https://${MASK}@${rest}/': failed`);
    assert.equal(safeRemote(`https://${userInfo}@${rest}`), `https://${MASK}@${rest}`);
  }
  assert.equal(maskText(`could not read Password for 'https://${PASS}@example.com': disabled`), `could not read Password for 'https://${MASK}@example.com': disabled`);
  assert.equal(maskText(`{"a":"https:\\/\\/u:${PASS}@example.com\\/app","b":1}`), `{"a":"https:\\/\\/${MASK}@example.com\\/app","b":1}`);
  assert.equal(safeRemote(`user:${PASS} x@example.com/team/app`), `${MASK}@example.com/team/app`);
});

await test("known token shapes are masked wherever they stand", () => {
  for (const token of TOKENS) {
    for (const [before, after] of [["", ""], ["token=", " next"], ["(", ")."], ['{"t":"', '"}'], ["TOKEN_", "\nnext"]])
      assert.equal(maskText(before + token + after), before + MASK + after, before + token.slice(0, 6));
  }
  // Right after a letter: a color code or an escaped line break.
  for (const token of [CLASSIC, FINE, APP]) assert.equal(maskText(`\u001b[32m${token} log\\n${token}`), `\u001b[32m${MASK} log\\n${MASK}`);
  const basic = Buffer.from(`x-access-token:${PASS}`).toString("base64");
  assert.equal(maskText(`AUTHORIZATION: basic ${basic}`), `AUTHORIZATION: basic ${MASK}`);
  const once = maskText(`https://${CLASSIC}@github.com/o/r ${FINE}`);
  assert.equal(maskText(once), once);
});

await test("ordinary output stays as it is", () => {
  for (const line of [
    "Author: Some One <someone@example.com>", `HEAD is now at ${SHA} Fix the list`, `1734840000:${SHA}`, `sha512-${"Zm9v".repeat(20)}==`,
    "C:\\work\\app\\src\\index.ts:12:5 - error TS2322", "/srv/app/node_modules/.pnpm/@scope+pkg@1.2.3/node_modules/@scope/pkg/index.js",
    "Tests: 12 passed, 12 total", "ok 3: ghs_token_is_masked_in_the_output_of_a_command", "PASS src/highs_2026_daily_values.test.ts", "pk_test_constraints passed",
    " * [new branch] feat/task-admin-page-redesign-of-the-list -> origin/feat/x", `task-${SHA}`, "Basic usage works", "authorization: token validation passed",
    "http://localhost:5173/@fs/srv/app/index.ts", "http://[::1]:3000/@vite/client", "https://unpkg.com/@scope/pkg@1.2.3/index.js", "https://example.com/a?mail=someone@example.com",
    "git@github.com:owner/app.git", "ssh://git@github.com/owner/app.git", "git+ssh://git@github.com/owner/app.git#v1", "https://github.com/owner/app/pull/12", "npm i @scope/pkg@^1.0.0",
  ]) assert.equal(maskText(line), line);
  for (const remote of ["owner/name", "git@github.com:owner/name", "git@github.com:owner/name.git", "ssh://git@github.com/owner/name", "https://github.com/owner/name", "/srv/git/name"]) assert.equal(safeRemote(remote), remote);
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
    [`https://user:${PASS}@github.com/owner/app.git`, "owner/app"], [`https://${CLASSIC}@github.com/owner/app`, "owner/app"],
    ["https://gitlab.com/team/app", null], ["https://github.com/owner", null], ["owner", null], ["", null],
    [`https://me@example.com:${PASS}@example.com/app`, null], [`https://github.com:${PASS}@example.com/app`, null],
    [`https://github.com/owner/${"a".repeat(2048)}`, null],
  ];
  for (const [remote, want] of forms) assert.equal(ownerRepo(remote), want, `form ${forms.findIndex(([r]) => r === remote)}`);
});

/** How much longer `run` takes for 8 times the text: about 8 when the cost is linear, 64 when it is quadratic. */
function growth(run: (text: string) => unknown, make: (length: number) => string): number {
  const time = (text: string, calls: number) => {
    const from = performance.now();
    for (let i = 0; i < calls; i++) run(text);
    return (performance.now() - from) / calls;
  };
  const [small, large] = [make(2000), make(16_000)];
  let [perSmall, perLarge] = [Infinity, Infinity];
  for (let round = 0, from = performance.now(); round < 9 && performance.now() - from < 1000; round++) {
    perSmall = Math.min(perSmall, time(small, 40));
    perLarge = Math.min(perLarge, time(large, 5));
  }
  return perLarge / perSmall;
}

await test("the cost grows with the length of the text, not faster", () => {
  const units = ["github.com:", "://", "://a:b", "://a:b/", "a@", "://[", ":1", "eyJ", "-eyJ", "eyJa.", "ghs_1_", "ghs_1", "sk-ant-", "xoxb-", "123456789:A", "-----BEGIN" + " PRIVATE KEY-----", "authorization: ", " ", "\\", "a"];
  for (const unit of units) {
    const make = (length: number) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
    const ratio = growth(tail, (length) => `x${make(length)}x`);
    assert(ratio < 22, `${JSON.stringify(unit)}: ratio ${ratio.toFixed(1)}`);
  }
});

await test("reading owner/name of a remote does bounded work", () => {
  const ratio = growth(ownerRepo, (length) => "github.com:".repeat(length / 11));
  assert(ratio < 22, `ratio ${ratio.toFixed(1)}`);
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
  const output = [`clone https://fixture:${PASS}@example.com/team/app.git`, ...TOKENS, `t <someone@example.com> ${SHA} feat/one`, "12 passed, 0 failed"].join("\n");
  for (const k of ["DODD_GH_ACCOUNTS", "GH_TOKEN", "JARVIS_HOME"]) delete process.env[k];
  Object.assign(process.env, {
    DODD_HOME: home, DODD_WT_GH: path.join(tmp, "gh.mjs"), FIXTURE_STATE: ghState, FIXTURE_OUTPUT: output, GIT_TERMINAL_PROMPT: "0",
    // No machine or user Git settings, so no credential helper is ever asked.
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmp, "empty.gitconfig"), GCM_INTERACTIVE: "never",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  });
  put(process.env.DODD_WT_GH!, `import fs from "node:fs";
const a = process.argv.slice(2), val = (n) => a[a.indexOf(n) + 1];
if (a[0] === "pr" && a[1] === "list") console.log("[]");
else if (a[0] === "pr" && a[1] === "create") {
  fs.writeFileSync(process.env.FIXTURE_STATE, JSON.stringify({ title: val("--title"), body: fs.readFileSync(val("--body-file"), "utf8") }));
  console.log("https://github.com/owner/app/pull/1");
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
  for (const name of ["plain", "offline", "moved"]) sh(tmp, "clone", remote, base(name));
  // Git prints this URL as it is when it cannot use it; nothing is contacted.
  sh(base("offline"), "remote", "set-url", "origin", `https://fixture:a/${PASS}@example.com/team/app.git`);
  sh(base("moved"), "remote", "set-url", "origin", `https://${CLASSIC}@github.com/owner/moved.git`); // only read, never fetched
  const print = 'node -e "console.log(process.env.FIXTURE_OUTPUT)"';
  put(path.join(home, "content", "tasks", "settings.yaml"), stringify({ projects: [{ key: "AA", name: "A" }] }));
  put(path.join(home, "profiles", "_defaults.yaml"), stringify({ wtRoot: path.join(tmp, "wt") }));
  put(path.join(home, "profiles", "AA.yaml"), stringify({ repos: [
    { name: "app", base: base("app"), remote: "owner/app", verify: { quick: [print] } },
    { name: "plain", base: base("plain"), remote: `https://${CLASSIC}@example.com/team/plain.git` },
    { name: "offline", base: base("offline"), remote: `https://fixture:${PASS}@github.com/owner/other.git`, setup: print },
    { name: "moved", base: base("moved"), remote: `https://fixture:${PASS}@github.com/owner/app.git` },
  ] }));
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
    assert(made.warnings[0].includes(warning) && made.setup.detail.endsWith("12 passed, 0 failed"), JSON.stringify(made.setup));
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
    assert.throws(() => ghTokenFor("someone"), (e: Error) => Boolean(clean(e.message)) && e.message.includes(`https://${MASK}@example.com/team/app.git`));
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
    const pr = JSON.parse(clean(fs.readFileSync(ghState, "utf8")));
    assert.equal(pr.title, `Add work ${MASK}`);
    assert.equal(fs.readFileSync(landed.bodyFile, "utf8"), pr.body);
    assert(pr.body.startsWith(`See https://${MASK}@github.com/owner/app and ${MASK}.`), pr.body);
    for (const kept of [`clone https://${MASK}@example.com/team/app.git`, `t <someone@example.com> ${SHA} feat/one`, "12 passed, 0 failed"]) assert(pr.body.includes(kept), kept);

    // A test-gaming finding quotes the first 120 characters of a line: this one ends inside the token.
    put(path.join(dir, "a.test.js"), `it.${"on"}ly("${"x".repeat(80)}", "${CLASSIC}");\n`);
    const r = verify({ path: dir });
    clean(JSON.stringify(r));
    assert(r.gaming.findings[0].detail.endsWith(`"${MASK}");`), r.gaming.findings[0].detail);
    for (const file of [r.evidenceFile, r.evidenceFile.replace(/\.md$/, ".json")]) assert(clean(fs.readFileSync(file, "utf8")).includes("12 passed, 0 failed"));
  });
  process.stdout.write(`mask: ${count} checks passed\n`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
}
