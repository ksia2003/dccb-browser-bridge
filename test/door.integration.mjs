/**
 * 6.3.0: the relay and a Chrome that asks first. `/browsers` says so (`asks`) while it does; the tool `enter` waits for the person past
 * the relay's time limit; a caller that goes away is told to the extension (`tool_cancel`). Runs against an isolated relay.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const root = fileURLToPath(new URL("..", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "bb-door-"));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const free = () => new Promise(resolve => { const server = createServer(); server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const until = async (what, seen) => { for (let i = 0; i < 100; i++) { const value = await seen(); if (value) return value; await sleep(50); } assert.fail(what); };

const [wsPort, httpPort] = [await free(), await free()];
const relay = spawn(process.execPath, [join(root, "node_modules/tsx/dist/cli.mjs"), "server/index.ts"], {
  cwd: root,
  env: { ...process.env, BB_V6_TOKENS_FILE: join(temp, "state/tokens.json"), BRIDGE_BIND_HOST: "127.0.0.1",
    BRIDGE_WS_PORT: String(wsPort), BRIDGE_HTTP_PORT: String(httpPort), BRIDGE_TRUST_LOCAL: "1" },
  stdio: "ignore",
});
try {
  const secretPath = join(temp, "state/http-control.secret");
  await until("the relay started", () => existsSync(secretPath));
  const secret = readFileSync(secretPath, "utf8").trim();
  const call = (path, body, signal) => fetch(`http://127.0.0.1:${httpPort}${path}`, { method: body ? "POST" : "GET", signal, headers: { "content-type": "application/json", "x-dccb-relay-secret": secret }, ...(body ? { body: JSON.stringify(body) } : {}) }).then(response => response.json());
  const socket = await until("the relay took the Chrome", () => new Promise(resolve => {
    const one = new WebSocket(`ws://127.0.0.1:${wsPort}/ws?id=laptop&name=Laptop`, { headers: { Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" } });
    one.once("open", () => resolve(one)); one.once("error", () => resolve(undefined));
  }));
  const got = [];
  socket.on("message", data => got.push(JSON.parse(String(data))));
  const tell = message => socket.send(JSON.stringify(message));
  tell({ type: "extension_hello", version: "6.3.0" });
  const listed = async () => (await call("/browsers")).browsers?.find(browser => browser.id === "laptop");
  assert.equal("asks" in await until("listed", listed), false);
  tell({ type: "extension_door", asks: true });
  await until("a Chrome that asks first says so in /browsers", async () => (await listed()).asks === true);

  const asked = call("/send", { tool: "enter", args: { workspace: "default", channel: "1", name: "#a" } });
  const request = await until("the question reached the Chrome", () => got.find(message => message.tool === "enter"));
  // The relay's limit for other tools is 10 seconds.
  assert.equal(await Promise.race([asked.then(() => "ended"), sleep(11_500).then(() => "waits")]), "waits");
  tell({ type: "tool_response", id: request.id, result: { entered: true } });
  assert.deepEqual((await asked).result, { entered: true });
  console.log("  PASS  `enter` waits for the person past the relay's time limit");

  const stopped = new AbortController(), gone = call("/send", { tool: "enter", args: { channel: "2" } }, stopped.signal).catch(() => "gone");
  const second = await until("the second question", () => got.find(message => message.tool === "enter" && message.args.channel === "2"));
  stopped.abort();
  assert.equal(await gone, "gone");
  await until("the Chrome is told that nobody waits", () => got.some(message => message.type === "tool_cancel" && message.id === second.id));
  console.log("  PASS  a caller that goes away takes its question with it");

  // A Chrome that connects says it with the connection: a command that waited for it goes out as soon as it is listed.
  const early = new WebSocket(`ws://127.0.0.1:${wsPort}/ws?id=desk&name=Desk&asks=1`, { headers: { Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" } });
  await new Promise(resolve => early.once("open", resolve));
  assert.equal((await until("listed", async () => (await call("/browsers")).browsers?.find(browser => browser.id === "desk"))).asks, true);
  early.close();
  console.log("  PASS  a Chrome that asks is listed so from its first moment");

  tell({ type: "extension_door", asks: false });
  await until("everything allowed again", async () => !("asks" in await listed()));
  console.log("  PASS  `asks` follows the person's choice");
} finally {
  relay.kill();
  rmSync(temp, { recursive: true, force: true });
}
process.exit(0);
