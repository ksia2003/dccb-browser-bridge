/**
 * Ask live check (6.3.0): a real relay and a real Chromium whose person chose to be asked (lib/door.ts). An AI that did not ask gets no tab;
 * `enter` brings up the window, and pressing it lets the work go on; an AI that was let in cannot open the extension's own pages and answer
 * for the person; the question outlives a restart of the relay in the same window; a stopped command takes it away.
 *
 *   npx wxt build && xvfb-run -a -s "-screen 0 1280x800x24" node test/ask.live.mjs [screenshot folder]
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const root = fileURLToPath(new URL("..", import.meta.url));
const agentBrowser = process.env.AGENT_BROWSER ?? join(process.env.HOME, ".local/share/dccb/agent-browser/0.41.2/agent-browser");
const chromium = process.env.CHROMIUM ?? "chromium";
const built = join(root, ".output/chrome-mv3");
const shots = process.argv[2];
if (!existsSync(join(built, "manifest.json"))) throw new Error("build the extension first: npx wxt build");
if (!process.env.DISPLAY) throw new Error("run under an X server (xvfb-run)");

const temp = mkdtempSync(join(tmpdir(), "bb-ask-live-"));
const extensionDir = join(temp, "extension");
cpSync(built, extensionDir, { recursive: true });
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
const site = spawn(process.execPath, ["-e", `require("node:http").createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(req.url.startsWith("/child") ? "<title>child</title><h1>child</h1>" : '<title>work</title><a id=pop href="/child" target=_blank>open</a>'); }).listen(${sitePort}, "127.0.0.1")`], { stdio: "ignore" });
children.push(site);
await sleep(300);
const page = path => `http://127.0.0.1:${sitePort}${path}`;

const passed = what => console.log(`  PASS  ${what}`);
const until = async (what, seen, tries = 100) => { for (let i = 0; i < tries; i++) { const value = await seen(); if (value) return value; await sleep(150); } assert.fail(what); };

try {
  const [wsPort, httpPort, chromePort] = [await free(), await free(), await free()];
  const startRelay = () => {
    const relay = spawn(process.execPath, [join(root, "node_modules/tsx/dist/cli.mjs"), "server/index.ts"], {
    cwd: root, stdio: "ignore",
    env: { ...process.env, BB_V6_TOKENS_FILE: join(temp, "relay/tokens.json"), BRIDGE_BIND_HOST: "127.0.0.2", BRIDGE_CONTROL_HTTP_HOST: "127.0.0.1", BRIDGE_WS_PORT: String(wsPort), BRIDGE_HTTP_PORT: String(httpPort), BRIDGE_TRUST_LOCAL: "0",
      BB_V8_PERSON: "live", BB_V8_BOX_ID: "live-box", BB_V8_ACCESS_PATH: "tailnet-direct", BB_V8_RELAY_BINDING: "live-binding",
      BB_V8_ENROLL_ADDRESS: `http://127.0.0.2:${httpPort}`, BB_V8_WS_ENDPOINT: `ws://127.0.0.2:${wsPort}/ws` },
  });
  children.push(relay);
    return relay;
  };
  let relay = startRelay();
  const secretPath = join(temp, "relay/http-control.secret");
  for (let i = 0; i < 600 && !existsSync(secretPath); i++) await sleep(100);
  const secret = readFileSync(secretPath, "utf8").trim();
  const control = (path, body) => fetch(`http://127.0.0.1:${httpPort}${path}`, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", "x-dccb-relay-secret": secret }, body: body && JSON.stringify(body) }).then(response => response.json());
  const { setup_code: code } = await control("/api/enroll/issue", { person: "live", box_id: "live-box", access_path: "tailnet-direct" });

  // Without developer mode Chromium does not start an unpacked extension again after its restart (one from the store it does).
  mkdirSync(join(temp, "profile/Default"), { recursive: true });
  writeFileSync(join(temp, "profile/Default/Preferences"), JSON.stringify({ extensions: { ui: { developer_mode: true } } }));
  const chrome = spawn(chromium, [`--user-data-dir=${join(temp, "profile")}`, "--no-first-run", "--no-default-browser-check", "--password-store=basic", `--load-extension=${extensionDir}`, `--remote-debugging-port=${chromePort}`, page("/person")], { stdio: "ignore" });
  children.push(chrome);
  const id = extensionId();
  let worker;
  for (let i = 0; i < 100 && !worker; i++) {
    await sleep(200);
    worker = await fetch(`http://127.0.0.1:${chromePort}/json/list`).then(r => r.json()).then(list => list.find(t => t.url === `chrome-extension://${id}/background.js`)).catch(() => undefined);
  }
  assert.ok(worker, "the extension's service worker started");
  const popup = await fetch(`http://127.0.0.1:${chromePort}/json/new?chrome-extension://${id}/popup.html`, { method: "PUT" }).then(r => r.json());
  await sleep(800);
  await evaluate(popup.webSocketDebuggerUrl, `chrome.runtime.sendMessage({ type: "setup", address: "http://127.0.0.2:${httpPort}", code: "${code}" })`);
  let browsers = [];
  for (let i = 0; i < 50 && !browsers[0]?.version; i++) { await sleep(200); browsers = (await control("/browsers")).browsers ?? []; }
  assert.equal(browsers[0]?.version, JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version, "the enrolled extension reports its version");
  const sw = (await fetch(`http://127.0.0.1:${chromePort}/json/list`).then(r => r.json())).find(t => t.url === `chrome-extension://${id}/background.js`);
  const inWorker = expression => evaluate(sw.webSocketDebuggerUrl, expression);
  const tabs = () => inWorker("chrome.storage.session.get('v8TabWorkspaces').then(s => chrome.tabs.query({}).then(all => ({ all: all.length, ai: all.filter(t => s.v8TabWorkspaces?.[t.id]).map(t => `${s.v8TabWorkspaces[t.id]}:${new URL(t.url || t.pendingUrl || 'about:blank').pathname}`) })))");
  const cdp = workspace => `ws://127.0.0.1:${httpPort}/cdp/${workspace}`;
  const aiTabs = async () => (await tabs()).ai.length;
  const inPopup = expression => evaluate(popup.webSocketDebuggerUrl, expression);
  const asks = async () => (await control("/browsers").catch(() => ({}))).browsers?.[0]?.asks === true;   // no answer while the relay starts
  const questions = async () => (await fetch(`http://127.0.0.1:${chromePort}/json/list`).then(r => r.json())).filter(target => target.url === `chrome-extension://${id}/ask.html`);
  const enter = (channel, name, signal) => fetch(`http://127.0.0.1:${httpPort}/send`, { method: "POST", signal, headers: { "content-type": "application/json", "x-dccb-relay-secret": secret },
    body: JSON.stringify({ tool: "enter", args: { workspace: "default", channel, name, url: page("/work") } }) }).then(r => r.json()).then(answer => answer.result?.entered ?? answer.error, error => error.name);
  const press = async (which, button) => { await until("the button can be pressed", () => evaluate(which.webSocketDebuggerUrl, `!document.getElementById("${button}").disabled`)); await evaluate(which.webSocketDebuggerUrl, `document.getElementById("${button}").click()`); };
  /** A picture of the window itself, for whoever looks at it. */
  const seen = (which, name) => !shots ? undefined : new Promise((resolve, reject) => {
    const ws = new WebSocket(which.webSocketDebuggerUrl);
    ws.once("error", reject);
    ws.once("open", () => ws.send(JSON.stringify({ id: 1, method: "Page.captureScreenshot", params: { format: "png" } })));
    ws.on("message", data => { const message = JSON.parse(data); if (message.id === 1) { ws.close(); writeFileSync(join(shots, `${name}.png`), Buffer.from(message.result.data, "base64")); resolve(); } });
  });

  await inPopup(`document.querySelector('[data-door="ask"]').click()`);
  await until("the relay knows that this Chrome asks first", asks);
  assert.equal(await inPopup(`document.querySelector('#door [aria-checked="true"]').textContent`), "허락");

  const uninvited = ab("uninvited", "--cdp", cdp("default"), "open", page("/work"));
  assert.equal(uninvited.ok, false, "an AI that did not ask is refused");
  assert.equal(await aiTabs(), 0);
  passed("an AI that did not ask gets no tab");

  let asked = enter("111", "#장보기");
  let window = (await until("the question's window came up", async () => { const found = await questions(); return found.length && found; }))[0];
  await sleep(500);
  assert.equal(await evaluate(window.webSocketDebuggerUrl, `document.getElementById("channel").textContent`), "#장보기");
  assert.equal(await evaluate(window.webSocketDebuggerUrl, `document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth`), true, "all of the question is in the window");
  assert.ok(await evaluate(window.webSocketDebuggerUrl, "outerWidth") <= 420, "the window is small");
  await seen(window, "ask");
  await press(window, "once");
  assert.equal(await asked, true);
  await until("the window closed", async () => !(await questions()).length);
  must("task", "--cdp", cdp("default"), "open", page("/work"));
  assert.equal(await aiTabs(), 1);
  assert.equal(await enter("111", "#장보기"), true);
  passed("pressed `허락`: the work goes on, and the channel is not asked again");

  for (const own of ["popup.html", "ask.html"]) ab("task", "open", `chrome-extension://${id}/${own}`);
  const open = (await tabs()).ai.join(" ");
  assert.ok(!/popup|ask/.test(open), `an AI tab is at the extension's own page: ${open}`);
  assert.equal(await asks(), true);
  must("task", "open", page("/work"));
  must("task", "close");
  await control("/send", { tool: "close", args: { workspace: "default" } });
  passed("an AI that was let in cannot open the extension's own pages");

  asked = enter("222", "#주식");
  window = (await until("the second channel is asked", async () => { const found = await questions(); return found.length && found; }))[0];
  relay.kill("SIGTERM");   // tsx hands it on to the relay itself
  assert.notEqual(await asked, true);
  relay = startRelay();
  await until("Chrome is back at the relay", asks, 300);
  asked = enter("222", "#주식");
  await sleep(1000);
  assert.deepEqual((await questions()).map(target => target.id), [window.id], "the same window, and only one");
  await press(window, "always");
  assert.equal(await asked, true);
  await until("the channel is on the list in the popup", () => inPopup(`document.getElementById("always-list").textContent.includes("#주식")`));
  // The tallest it gets: an AI at work, and more channels on the list than it shows at once. Chrome shows 600px of a popup.
  for (const [channel, name] of [["444", "#메일-정리"], ["555", "#뉴스"]]) {
    const more = enter(channel, name);
    await press((await until("one more is asked", async () => { const found = await questions(); return found.length && found; }))[0], "always");
    assert.equal(await more, true);
    await until("the window closed", async () => !(await questions()).length);
  }
  must("tall", "--cdp", cdp("default"), "open", page("/work"));
  await until("the popup shows the AI at work", () => inPopup(`document.getElementById("title").textContent === "AI가 작업 중" && !document.getElementById("card").hidden`));
  const tall = await inPopup("Math.ceil(document.body.getBoundingClientRect().height)");
  assert.ok(tall <= 600, `the popup is ${tall}px high`);
  await seen(popup, "popup");
  must("tall", "close");
  await control("/send", { tool: "close", args: { workspace: "default" } });
  passed("the relay started again: the command comes back to the same window; `계속 허락` puts the channel on the list");

  const stopped = new AbortController();
  asked = enter("333", "#메일", stopped.signal);
  await until("the third channel is asked", async () => (await questions()).length);
  stopped.abort();
  await until("a stopped command takes its question away", async () => !(await questions()).length);
  await inPopup(`document.querySelector('[data-door="open"]').click()`);
  await until("everything allowed again", async () => !(await asks()));
  must("free", "--cdp", cdp("default"), "open", page("/work"));
  passed("a stopped command takes its question away, and `전부 허용` asks nobody");
} finally {
  for (const session of sessions) { try { execFileSync(agentBrowser, ["--session", session, "close"], { stdio: "ignore", timeout: 20_000 }); } catch { /* already gone */ } }
  for (const child of children) child.kill("SIGTERM");
  await sleep(500);
  rmSync(temp, { recursive: true, force: true });
}
