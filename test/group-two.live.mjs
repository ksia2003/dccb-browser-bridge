/**
 * Tab grouping and two Chromes, live: a real relay with `browserBridge: {tabGroup: true}`, two real Chromiums with the built extension,
 * each with a profile of its own as on two PCs, and agent-browser over /cdp as pc-browser uses it.
 * Grouping: every AI tab of a window is in one `AI · <device>` group, the person's tabs and their own group are left as they were, their
 * tab stays in front whatever the AI clicks, and `close` takes the group away. Two Chromes: a command that names none is refused and opens nothing in
 * either; one that names a Chrome works only there; a Chrome that has gone is refused, not replaced by the other.
 *
 *   npx wxt build && xvfb-run -a -s "-screen 0 1280x800x24" node test/group-two.live.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const root = fileURLToPath(new URL("..", import.meta.url));
const agentBrowser = process.env.AGENT_BROWSER ?? join(process.env.HOME, ".local/share/dccb/agent-browser/0.41.2/agent-browser");
const chromium = process.env.CHROMIUM ?? "chromium";
const extensionDir = join(root, ".output/chrome-mv3");
if (!existsSync(join(extensionDir, "manifest.json"))) throw new Error("build the extension first: npx wxt build");
if (!process.env.DISPLAY) throw new Error("run under an X server (xvfb-run)");

const temp = mkdtempSync(join(tmpdir(), "bb-group-two-"));
const free = () => new Promise(resolve => { const server = createServer(); server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const children = [];
const sessions = new Set();

function extensionId() {
  const key = JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8")).key;
  const source = key ? Buffer.from(key, "base64") : Buffer.from(realpathSync(extensionDir));
  return [...createHash("sha256").update(source).digest("hex").slice(0, 32)].map(c => String.fromCharCode(97 + parseInt(c, 16))).join("");
}
function evaluate(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.once("error", reject);
    ws.once("open", () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } })));
    ws.on("message", data => { const message = JSON.parse(data); if (message.id === 1) { ws.close(); resolve(message.result?.result?.value); } });
  });
}
const ab = (session, ...args) => {
  sessions.add(session);
  try { return { ok: true, out: execFileSync(agentBrowser, ["--session", session, ...args], { encoding: "utf8", timeout: 40_000, stdio: ["ignore", "pipe", "pipe"] }).trim() }; }
  catch (error) { return { ok: false, out: `${error.stdout ?? ""}${error.stderr ?? ""}`.trim() }; }
};
const must = (session, ...args) => { const result = ab(session, ...args); assert.ok(result.ok, `agent-browser ${args.join(" ")}: ${result.out.slice(0, 400)}`); return result; };

// The pages the AI works on (a link that opens a new tab), from a process of their own: agent-browser
// is called synchronously here, which would stop a server in this process from answering.
const sitePort = await free();
const site = spawn(process.execPath, ["-e", `require("node:http").createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(req.url.startsWith("/child") ? "<title>child</title><h1>child</h1>" : '<title>work</title><a id=pop href="/child" target=_blank>open</a> <button id=open onclick=window.open("/child")>window</button>'); }).listen(${sitePort}, "127.0.0.1")`], { stdio: "ignore" });
children.push(site);
await sleep(300);
const page = path => `http://127.0.0.1:${sitePort}${path}`;

const rows = [];
const passed = said => rows.push(`  PASS  ${said}`);
try {
  const [wsPort, httpPort] = [await free(), await free()];
  const settings = join(temp, "settings.yaml");
  writeFileSync(settings, "browserBridge:\n  tabGroup: true\n");
  children.push(spawn(process.execPath, [join(root, "node_modules/tsx/dist/cli.mjs"), "server/index.ts"], {
    cwd: root, stdio: "ignore",
    env: { ...process.env, DCCB_SETTINGS_PATH: settings, BB_V6_TOKENS_FILE: join(temp, "relay/tokens.json"), BRIDGE_BIND_HOST: "127.0.0.2", BRIDGE_CONTROL_HTTP_HOST: "127.0.0.1", BRIDGE_WS_PORT: String(wsPort), BRIDGE_HTTP_PORT: String(httpPort), BRIDGE_TRUST_LOCAL: "0",
      BB_V8_PERSON: "live", BB_V8_BOX_ID: "live-box", BB_V8_ACCESS_PATH: "tailnet-direct", BB_V8_RELAY_BINDING: "live-binding",
      BB_V8_ENROLL_ADDRESS: `http://127.0.0.2:${httpPort}`, BB_V8_WS_ENDPOINT: `ws://127.0.0.2:${wsPort}/ws` },
  }));
  const secretPath = join(temp, "relay/http-control.secret");
  for (let i = 0; i < 600 && !existsSync(secretPath); i++) await sleep(100);
  const secret = readFileSync(secretPath, "utf8").trim();
  const control = (path, body) => fetch(`http://127.0.0.1:${httpPort}${path}`, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", "x-dccb-relay-secret": secret }, body: body && JSON.stringify(body) }).then(response => response.json());
  const listed = async () => (await control("/browsers")).browsers ?? [];

  /** A Chromium of a PC of its own: started, enrolled through its popup, and seen by the relay. */
  async function pc(name) {
    const port = await free(), id = extensionId(), known = (await listed()).map(one => one.id);
    const chrome = spawn(chromium, [`--user-data-dir=${join(temp, name)}`, "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--window-size=1280,800", `--load-extension=${extensionDir}`, `--remote-debugging-port=${port}`, page("/person")], { stdio: "ignore" });
    children.push(chrome);
    const targets = () => fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json()).catch(() => []);
    let worker;
    for (let i = 0; i < 150 && !worker; i++) { await sleep(200); worker = (await targets()).find(t => t.url === `chrome-extension://${id}/background.js`); }
    assert.ok(worker, `${name}: the extension's service worker started`);
    const popup = await fetch(`http://127.0.0.1:${port}/json/new?chrome-extension://${id}/popup.html`, { method: "PUT" }).then(r => r.json());
    await sleep(800);
    const { setup_code: code } = await control("/api/enroll/issue", { person: "live", box_id: "live-box", access_path: "tailnet-direct" });
    await evaluate(popup.webSocketDebuggerUrl, `chrome.runtime.sendMessage({ type: "setup", address: "http://127.0.0.2:${httpPort}", code: "${code}" })`);
    let browser;
    for (let i = 0; i < 75 && !browser?.version; i++) { await sleep(200); browser = (await listed()).find(one => !known.includes(one.id)); }
    assert.ok(browser?.version, `${name}: enrolled`);
    const inWorker = expression => evaluate(worker.webSocketDebuggerUrl, expression);
    const look = () => inWorker(`(async () => { const s = (await chrome.storage.session.get('v8TabWorkspaces')).v8TabWorkspaces ?? {}, groups = await chrome.tabGroups.query({}), all = await chrome.tabs.query({});
      return { front: all.filter(t => t.active).map(t => t.id + (s[t.id] ? ' AI ' : ' ') + new URL(t.url || t.pendingUrl || 'about:blank').pathname), groups: groups.map(g => ({ id: g.id, title: g.title })), ai: all.filter(t => s[t.id]).map(t => t.groupId), person: all.filter(t => !s[t.id]).map(t => [t.id, t.groupId]) }; })()`);
    return { id: browser.id, name: browser.name, chrome, inWorker, look };
  }
  const cdp = (workspace, target) => `ws://127.0.0.1:${httpPort}/cdp/${workspace}${target ? `?target=${target}` : ""}`;
  const pcClose = async (session, workspace, target) => {
    must(session, "close");
    const answer = await control("/send", { tool: "close", args: { workspace }, ...(target ? { target } : {}) });
    assert.ok(answer.result, JSON.stringify(answer));
    await sleep(700);
  };

  const home = await pc("home");
  // The person has a group of their own.
  await home.inWorker(`chrome.tabs.query({}).then(all => chrome.tabs.group({ tabIds: all.find(t => t.url.endsWith('/person')).id })).then(id => chrome.tabGroups.update(id, { title: '읽을 것' }))`);
  const before = await home.look();
  const same = (now, step) => { assert.deepEqual(now.person, before.person, `${step}: the person's tabs and their groups`); assert.deepEqual(now.front, before.front, `${step}: the tab in front`); };

  must("one", "--cdp", cdp("one"), "open", page("/work?1"));
  await sleep(700);
  same(await home.look(), "the AI opened a page");
  must("one", "click", "#pop");
  await sleep(700);
  same(await home.look(), "the AI clicked a link that opens a tab");
  must("two", "--cdp", cdp("two"), "open", page("/work?2"));
  await sleep(1000);
  const working = await home.look(), group = working.groups.find(one => one.title === `AI · ${home.name}`);
  assert.ok(group, `a group named after the device: ${JSON.stringify(working)}`);
  assert.deepEqual(working.ai, [group.id, group.id, group.id], "both work spaces' tabs and the one a link opened are in it");
  assert.equal(working.groups.length, 2, "one AI group beside the person's own");
  same(working, "working");
  passed("grouping: three AI tabs of two work spaces in one group; the person's tabs, their group and their front tab as before");
  await pcClose("one", "one");
  const half = await home.look();
  assert.deepEqual(half.ai, [group.id], "the other work space's tab stays, in the group");
  must("two", "click", "#open");
  await sleep(700);
  const button = await home.look();
  assert.equal(button.ai.length, 2, "what a button's window.open opens is an AI tab too");
  same(button, "the AI clicked a button that opens a tab");
  passed("a link's and a button's new tab open behind the person's tab");
  // The person looks at the AI's own page: what it opens comes to the front there.
  await home.inWorker(`chrome.storage.session.get('v8TabWorkspaces').then(s => chrome.tabs.query({}).then(all => chrome.tabs.update(all.find(t => s.v8TabWorkspaces?.[t.id] && t.url.includes('/work')).id, { active: true })))`);
  await sleep(300);
  must("two", "tab", "t1");
  must("two", "click", "#pop");
  await sleep(700);
  assert.match((await home.look()).front.join(), / AI \/child$/, "with the AI's page in front, the page it opens is shown");
  passed("a person who is on the AI's page sees what it opens");
  await pcClose("two", "two");
  const closed = await home.look();
  assert.deepEqual([closed.ai.length, closed.groups.map(one => one.title)], [0, ["읽을 것"]], "close takes the AI group away and leaves the person's");
  assert.deepEqual(closed.person, before.person, "closed: the person's tabs and their groups");
  passed("grouping: after close no AI tab and no AI group; the person's group is there");

  const work = await pc("work");
  rows.push(`        the relay lists: ${(await listed()).map(one => `${one.name} (${one.id.slice(0, 8)})`).join(", ")}`);
  const aiTabs = async () => [(await home.look()).ai.length, (await work.look()).ai.length];
  const nameless = ab("none", "--cdp", cdp("default"), "open", page("/work?n"));
  await sleep(1000);
  assert.equal(nameless.ok, false, `a command that names no Chrome is refused: ${nameless.out}`);
  assert.deepEqual(await aiTabs(), [0, 0], "and opens nothing in either");
  const asked = await control("/send", { tool: "extension", args: {} });
  assert.match(JSON.stringify(asked), /multiple browsers connected/, JSON.stringify(asked));
  passed("two Chromes: a command that names none is refused and opens nothing in either");
  must("at-work", "--cdp", cdp("default", work.id), "open", page("/work?w"));
  await sleep(700);
  assert.deepEqual(await aiTabs(), [0, 1], "a command for the second works only there");
  must("at-home", "--cdp", cdp("default", home.id), "open", page("/work?h"));
  await sleep(700);
  assert.deepEqual(await aiTabs(), [1, 1], "and the first is used under the same work space name at the same time");
  await pcClose("at-home", "default", home.id);
  assert.deepEqual(await aiTabs(), [0, 1], "closing at the first leaves the second's tab");
  await pcClose("at-work", "default", work.id);
  assert.deepEqual(await aiTabs(), [0, 0]);
  passed("two Chromes: each works alone when named, and closing one leaves the other's tab");

  home.chrome.kill("SIGTERM");
  for (let i = 0; i < 150 && (await listed()).length > 1; i++) await sleep(200);
  const gone = ab("gone", "--cdp", cdp("default", home.id), "open", page("/work?g"));
  await sleep(1000);
  assert.equal(gone.ok, false, `a Chrome that has gone is refused: ${gone.out}`);
  assert.equal((await work.look()).ai.length, 0, "and the other Chrome is not used in its place");
  passed("two Chromes: when the named one is off, the other is not used in its place");
  console.log(rows.join("\n"));
  console.log("ALL GROUP AND TWO-CHROME LIVE CHECKS PASSED");
} catch (error) {
  console.log(rows.join("\n"));
  throw error;
} finally {
  for (const session of sessions) { try { execFileSync(agentBrowser, ["--session", session, "close"], { stdio: "ignore", timeout: 20_000 }); } catch { /* already gone */ } }
  for (const child of children) child.kill("SIGTERM");
  await sleep(500);
  rmSync(temp, { recursive: true, force: true });
}
