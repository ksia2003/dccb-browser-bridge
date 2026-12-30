/**
 * Close live check (6.2.0): a real relay, a real Chromium with the built extension enrolled through
 * its popup, and agent-browser driving it over /cdp, as pc-browser does. It counts Chrome's tabs at
 * every step: the AI works in its tabs, a link it clicks opens one more, and `close` (agent-browser
 * close + the extension's close tool, as `pc-browser close`) leaves none of them; ten tasks in a row
 * leave nothing behind; two work spaces closing in turn each close only their own; a tab the person
 * closes stops nothing; a tab nothing was opened in goes when the engine leaves; a new version from the
 * store goes in when the AI has nothing open; files of this server arrive whole in a page's file fields. Pages come from a local server, so no network is needed.
 *
 *   npx wxt build && xvfb-run -a -s "-screen 0 1280x800x24" node test/close.live.mjs [screenshot folder]
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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

const temp = mkdtempSync(join(tmpdir(), "bb-close-live-"));
const extensionDir = join(temp, "extension");   // a copy: step 9 puts a newer version there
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
const shot = name => { if (shots) execFileSync("import", ["-window", "root", join(shots, `${name}.png`)]); };

// The pages the AI works on (a link that opens a new tab), from a process of their own: agent-browser
// is called synchronously here, which would stop a server in this process from answering.
const sitePort = await free();
const site = spawn(process.execPath, ["-e", `require("node:http").createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(req.url.startsWith("/child") ? "<title>child</title><h1>child</h1>" : '<title>work</title><a id=pop href="/child" target=_blank>open</a>'); }).listen(${sitePort}, "127.0.0.1")`], { stdio: "ignore" });
children.push(site);
await sleep(300);
const page = path => `http://127.0.0.1:${sitePort}${path}`;

const rows = [];
try {
  const [wsPort, httpPort, chromePort] = [await free(), await free(), await free()];
  const relay = spawn(process.execPath, [join(root, "node_modules/tsx/dist/cli.mjs"), "server/index.ts"], {
    cwd: root, stdio: "ignore",
    env: { ...process.env, BB_V6_TOKENS_FILE: join(temp, "relay/tokens.json"), BRIDGE_BIND_HOST: "127.0.0.2", BRIDGE_CONTROL_HTTP_HOST: "127.0.0.1", BRIDGE_WS_PORT: String(wsPort), BRIDGE_HTTP_PORT: String(httpPort), BRIDGE_TRUST_LOCAL: "0",
      BB_V8_PERSON: "live", BB_V8_BOX_ID: "live-box", BB_V8_ACCESS_PATH: "tailnet-direct", BB_V8_RELAY_BINDING: "live-binding",
      BB_V8_ENROLL_ADDRESS: `http://127.0.0.2:${httpPort}`, BB_V8_WS_ENDPOINT: `ws://127.0.0.2:${wsPort}/ws` },
  });
  children.push(relay);
  const secretPath = join(temp, "relay/http-control.secret");
  for (let i = 0; i < 600 && !existsSync(secretPath); i++) await sleep(100);
  const secret = readFileSync(secretPath, "utf8").trim();
  const control = (path, body) => fetch(`http://127.0.0.1:${httpPort}${path}`, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", "x-dccb-relay-secret": secret }, body: body && JSON.stringify(body) }).then(response => response.json());
  const { setup_code: code } = await control("/api/enroll/issue", { person: "live", box_id: "live-box", access_path: "tailnet-direct" });

  // Without developer mode Chromium does not start an unpacked extension again after its restart (one from the store it does).
  mkdirSync(join(temp, "profile/Default"), { recursive: true });
  writeFileSync(join(temp, "profile/Default/Preferences"), JSON.stringify({ extensions: { ui: { developer_mode: true } } }));
  const chrome = spawn(chromium, [`--user-data-dir=${join(temp, "profile")}`, "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--window-size=1280,800", `--load-extension=${extensionDir}`, `--remote-debugging-port=${chromePort}`, page("/person")], { stdio: "ignore" });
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
  // The person's tabs: their page and the extension's setup pages. Every count below is on top of them.
  const person = (await tabs()).all;
  const count = async (step, expectAi) => {
    const expectAll = person + expectAi;
    await sleep(700);
    const now = await tabs();
    rows.push(`${step.padEnd(52)} Chrome tabs ${String(now.all).padStart(2)}   AI tabs ${String(now.ai.length).padStart(2)}  ${now.ai.join(" ")}`);
    assert.equal(now.all, expectAll, `${step}: Chrome tabs ${JSON.stringify(now)}`);
    assert.equal(now.ai.length, expectAi, `${step}: AI tabs ${JSON.stringify(now)}`);
  };
  const cdp = workspace => `ws://127.0.0.1:${httpPort}/cdp/${workspace}`;
  // pc-browser close: agent-browser close (it only disconnects from a Chrome it did not launch) + the extension's close tool.
  const pcClose = async (session, workspace) => {
    must(session, "close");
    const answer = await control("/send", { tool: "close", args: { workspace } });
    assert.ok(answer.result, JSON.stringify(answer));
  };

  await count("start: the person's own page only", 0);

  // 1-3. The AI works, a link it clicks opens a tab, close leaves none.
  must("task", "--cdp", cdp("default"), "open", page("/work?1"));
  await count("1. the AI opens a page", 1);
  must("task", "click", "#pop");
  await count("2. the AI clicks a link that opens a new tab", 2);
  shot("1-working");
  await pcClose("task", "default");
  await count("3. close", 0);
  shot("2-closed");

  // 3b. Files of this server into file fields: a hidden one, one in a frame, two of one name, and a large one, all read back in the page.
  must("files", "--cdp", cdp("default"), "open", page("/work?files"));
  must("files", "eval", `document.body.innerHTML='<input type=file id=one style=display:none><input type=file id=many multiple><iframe id=inner srcdoc="<input type=file id=framed>"></iframe>';window.heard=[];addEventListener('input',e=>heard.push('input '+e.target.id));addEventListener('change',e=>heard.push('change '+e.target.id));1`);
  const put = (folder, name, bytes) => { mkdirSync(join(temp, folder), { recursive: true }); writeFileSync(join(temp, folder, name), bytes); return join(temp, folder, name); };
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const large = randomBytes(60 * 1024 * 1024 + 7);
  const [first, second, film] = [put("a", "신청서.pdf", "%PDF first"), put("b", "신청서.pdf", "%PDF the second"), put("a", "film.mp4", large)];
  const has = field => { const said = ab("files", "eval", `(async () => JSON.stringify(await Promise.all([...${field}.files].map(async f => [f.name, f.type, f.size, [...new Uint8Array(await crypto.subtle.digest('SHA-256', await f.arrayBuffer()))].map(b => b.toString(16).padStart(2, '0')).join('')]))))()`); return JSON.parse(JSON.parse(said.out)); };
  const upload = (...args) => { const said = ab("files", "upload", ...args); assert.ok(said.ok, said.out); };
  upload("#one", first);
  assert.deepEqual(await has("one"), [["신청서.pdf", "application/pdf", 10, hash("%PDF first")]]);
  upload("#many", first, second);
  assert.deepEqual((await has("many")).map(file => file[3]), [hash("%PDF first"), hash("%PDF the second")]);
  const uploadStart = Date.now();
  upload("#one", film);
  const uploadMs = Date.now() - uploadStart;
  assert.deepEqual(await has("one"), [["film.mp4", "video/mp4", large.length, hash(large)]]);
  assert.deepEqual(JSON.parse(JSON.parse(ab("files", "eval", "JSON.stringify(heard)").out)), ["input one", "change one", "input many", "change many", "input one", "change one"]);
  const framed = /ref=(e\d+)/.exec(ab("files", "snapshot", "-i").out.split("\n").filter(line => /ref=/.test(line)).at(-1))[1];
  upload(`@${framed}`, second);
  assert.equal((await has("inner.contentDocument.querySelector('input')"))[0]?.[3], hash("%PDF the second"));
  assert.match(ab("files", "upload", "#one", first, second).out, /one file at a time/);
  assert.match(ab("files", "upload", "body", first).out, /takes no files/);
  assert.equal((await has("one"))[0][0], "film.mp4", "a refused upload leaves the field as it was");
  await pcClose("files", "default");
  await count("3b. files uploaded, closed", 0);
  rows.push(`3b. upload: hidden field, frame, two of one name, 60 MB in ${uploadMs} ms`);

  // 4. Ten tasks in a row leave nothing behind.
  for (let n = 1; n <= 10; n++) {
    must(`task${n}`, "--cdp", cdp("default"), "open", page(`/work?r${n}`));
    must(`task${n}`, "click", "#pop");
    await count(`4. task ${n}: working`, 2);
    await pcClose(`task${n}`, "default");
    await count(`4. task ${n}: closed`, 0);
  }

  // 5. Two conversations in their own work spaces, closing in turn.
  must("first", "--cdp", cdp("first"), "open", page("/work?a"));
  must("first", "click", "#pop");
  must("second", "--cdp", cdp("second"), "open", page("/work?b"));
  must("second", "click", "#pop");
  await count("5. two conversations working", 4);
  shot("3-two-working");
  await pcClose("first", "first");
  await count("5. the first closes: only its tabs go", 2);
  await pcClose("second", "second");
  await count("5. the second closes", 0);

  // 6. The person closes the AI's tab mid-task: the AI goes on.
  must("task6", "--cdp", cdp("default"), "open", page("/work?6"));
  await count("6. the AI opens a page", 1);
  await inWorker("chrome.storage.session.get('v8TabWorkspaces').then(s => chrome.tabs.query({}).then(all => chrome.tabs.remove(all.filter(t => s.v8TabWorkspaces?.[t.id]).map(t => t.id))))");
  await count("6. the person closes the AI's tab", 0);
  // agent-browser opens a page of its own when its page closes; the AI goes on there.
  must("task6", "open", page("/work?6b"));
  await count("6. the AI goes on (in the tab agent-browser reopened)", 1);
  await pcClose("task6", "default");
  await count("6. close", 0);

  // 7. Two conversations that both name no work space: pc-browser gives both the same engine session
  // (dccb-pc-default) on the same work space. What does the second one's page do to the first one's?
  must("dccb-pc-default", "--cdp", cdp("default"), "open", page("/work?A"));
  const before = await tabs();
  must("dccb-pc-default", "--cdp", cdp("default"), "open", page("/work?B"));
  const after = await tabs();
  const urls = await inWorker("chrome.storage.session.get('v8TabWorkspaces').then(s => chrome.tabs.query({}).then(all => all.filter(t => s.v8TabWorkspaces?.[t.id]).map(t => t.url)))");
  rows.push(`7. same name, two conversations: AI tabs ${before.ai.length} -> ${after.ai.length}; their pages: ${urls.join(" ")}`);
  await pcClose("dccb-pc-default", "default");
  await count("7. close", 0);

  // 8. An AI that only looks when nothing is open gets a blank tab; it goes with the engine, a page stays for the next one.
  must("look", "--cdp", cdp("default"), "tab", "list");
  await count("8. the AI looks with nothing open: a blank tab", 1);
  must("look", "close");   // the engine leaves, as after its 3 idle minutes; nobody asks for the tabs to close
  await count("8. the engine leaves: no blank tab", 0);
  must("wrote", "--cdp", cdp("default"), "eval", "document.body.textContent = 'a page of the AI'");
  must("wrote", "close");
  await count("8. the engine leaves a blank tab it wrote into: it stays", 1);
  must("page", "--cdp", cdp("default"), "open", page("/work?8"));
  must("page", "close");
  await count("8. the engine leaves a page: it stays", 1);

  // 9. The store has a new version: it waits for the AI's tab, then the extension starts again with it and is back by itself.
  const browser = async () => (await control("/browsers")).browsers?.[0];
  const manifest = join(extensionDir, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: "99.0.0" }));
  await inWorker(`chrome.runtime.onUpdateAvailable.dispatch({ version: "99.0.0" })`);
  await sleep(1500);
  assert.notEqual((await browser())?.version, "99.0.0", "a new version waits for the AI's tab");
  // Our setup page is open since the start: it is the other thing a restart would close.
  const targets = await fetch(`http://127.0.0.1:${chromePort}/json/list`).then(r => r.json());
  for (const page of targets.filter(t => t.type === "page" && t.url.includes("popup.html"))) await fetch(`http://127.0.0.1:${chromePort}/json/close/${page.id}`);
  assert.ok((await control("/send", { tool: "close", args: { workspace: "default" } })).result);
  const closedAt = Date.now();
  for (let i = 0; i < 300 && (await browser())?.version !== "99.0.0"; i++) await sleep(250);
  assert.equal((await browser())?.version, "99.0.0", "with nothing open the new version is in within its minute, and connected");
  rows.push(`9. a new version is in and connected ${((Date.now() - closedAt) / 1000).toFixed(0)} s after the AI's last tab closed`);

  console.log(rows.join("\n"));
  console.log("ALL CLOSE LIVE CHECKS PASSED");
} catch (error) {
  console.log(rows.join("\n"));
  throw error;
} finally {
  for (const session of sessions) { try { execFileSync(agentBrowser, ["--session", session, "close"], { stdio: "ignore", timeout: 20_000 }); } catch { /* already gone */ } }
  for (const child of children) child.kill("SIGTERM");
  await sleep(500);
  rmSync(temp, { recursive: true, force: true });
}
