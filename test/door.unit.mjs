/**
 * The door (entrypoints/lib/door.ts, 6.3.0) with a fake Chrome: who is asked, how often, and what each answer opens; one window for all
 * questions; what outlives the worker and what goes with it; and that nothing gets to a tab or a site past it (lib/pipe.ts, tools/fetch).
 */
let clock = 1_800_000_000_000;
Date.now = () => clock;
const HOUR = 60 * 60_000;

const area = (map) => ({
  async get(keys) { return structuredClone(Object.fromEntries([keys].flat().map(key => [key, map.get(key)]))); },
  async set(values) { for (const [key, value] of Object.entries(structuredClone(values))) map.set(key, value); },
  async remove(keys) { for (const key of [keys].flat()) map.delete(key); },
});
const local = new Map(), session = new Map(), windows = new Map(), opened = [], removedListeners = [], created = [], commands = [];
let nextWindow = 100, nextTab = 10;
const tabs = new Map();
const on = { addListener() {}, removeListener() {} };
globalThis.chrome = {
  storage: { local: area(local), session: area(session), onChanged: on },
  runtime: { getURL: path => `chrome-extension://self${path}`, getManifest: () => ({ version: "6.3.0" }), sendMessage: async () => undefined, lastError: undefined },
  permissions: { contains: async () => true },
  windows: {
    onRemoved: { addListener: fn => removedListeners.push(fn) },
    async getLastFocused() { return { id: 1, type: "normal", state: "normal", left: 100, top: 50, width: 1200 }; },
    async get(id) { if (!windows.has(id)) throw new Error("No window"); return { id, state: "normal" }; },
    async create(options) { const id = nextWindow++; windows.set(id, options); opened.push(options); return { id, tabs: [] }; },
    async remove(id) { windows.delete(id); for (const fn of removedListeners) fn(id); },
    async update(id, options) { return { ...windows.get(id), ...options }; },
  },
  tabs: {
    onCreated: on, onRemoved: on, onUpdated: on,
    async create(options) { const tab = { id: nextTab++, windowId: 1, index: 0, ...options }; tabs.set(tab.id, tab); created.push(options.url); return tab; },
    async get(id) { if (!tabs.has(id)) throw new Error("No tab"); return tabs.get(id); },
    async query() { return [...tabs.values()]; },
    async remove(ids) { for (const id of [ids].flat()) tabs.delete(id); },
  },
  debugger: {
    onEvent: on, onDetach: on,
    getTargets: callback => callback([]),
    attach: (_target, _version, callback) => callback(),
    detach: (_target, callback) => callback(),
    sendCommand: (_target, method, _params, callback) => { commands.push(method); callback({}); },
  },
};
globalThis.fetch = async url => new Response("page", { status: 200, headers: { "x-url": String(url) } });

let passed = 0, failed = 0;
function check(name, value, detail = "") {
  if (value) { passed++; console.log(`  PASS  ${name}`); } else { failed++; console.log(`  FAIL  ${name}${detail === "" ? "" : ` — ${JSON.stringify(detail)}`}`); }
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
/** A worker of the extension: another copy of the module, with nothing in memory, over the same storage. */
let copies = 0;
const worker = async () => { const door = await import(`../entrypoints/lib/door.ts?worker=${++copies}`); door.installDoor(() => {}); return door; };

const A = { channel: "111", name: "#장보기", workspace: "default", url: "https://www.coupang.com/cart" }, B = { channel: "222", name: "#주식", workspace: "stock", url: "https://finance.naver.com/" };
let requests = 0;
/** `enter`, and what it has answered so far. */
function come(door, who) {
  const request = `r${++requests}`, asked = { request, entered: undefined };
  asked.done = door.enter(who, request).then(answer => { asked.entered = answer.entered; });
  return asked;
}

let door = await worker();

// Everything allowed, as before 6.3.0.
let asked = come(door, A);
await settle();
check("everything allowed is the default: no question, and work goes through", asked.entered === true && opened.length === 0 && await door.refusalFor("default") === null);

// Asked first.
await door.setDoorMode("ask");
check("asked first: a work space nobody came into is refused", /asks the person/.test(await door.refusalFor("default")));
asked = come(door, A);
await settle();
let view = await door.doorView();
check("the first use asks in one small window, with the channel and the site", asked.entered === undefined && opened.length === 1 && opened[0].type === "popup" && /ask\.html$/.test(opened[0].url)
  && view.questions.length === 1 && view.questions[0].name === "#장보기" && view.questions[0].site === "www.coupang.com", view);
check("nothing goes through while it is asked", await door.refusalFor("default") !== null);
const again = come(door, A);
await settle();
check("the same channel asking again joins the question", opened.length === 1 && (await door.doorView()).questions.length === 1);
await door.answerDoor("111", "once");
await settle();
check("`허락` lets every waiting command of the channel in, and the window closes", asked.entered === true && again.entered === true && windows.size === 0 && await door.refusalFor("default") === null);

clock += 50 * 60_000; await door.refusalFor("default");
clock += 50 * 60_000;
asked = come(door, { ...A, url: "https://another.example/" }); await settle();
check("used within the hour, it is not asked again, whatever the site", asked.entered === true && opened.length === 1);
clock += HOUR + 1;
asked = come(door, A); await settle();
check("an hour without use: asked again", asked.entered === undefined && opened.length === 2);

// Two channels at once: one window, one after the other.
const other = come(door, B); await settle();
check("a second channel waits in the same window", windows.size === 1 && (await door.doorView()).questions.map(one => one.id).join() === "111,222");
await door.answerDoor("111", "no"); await settle();
check("`거절` refuses that channel only; the window goes on to the next", asked.entered === false && other.entered === undefined && windows.size === 1 && await door.refusalFor("default") !== null);
await door.answerDoor("222", "always"); await settle();
check("`계속 허락` lets it in and keeps it on the list", other.entered === true && windows.size === 0 && (await door.doorView()).always.map(one => one.name).join() === "#주식");

// Closing the window is a no.
asked = come(door, A); await settle();
await chrome.windows.remove([...windows.keys()][0]); await settle();
check("closing the window is a no", asked.entered === false && (await door.doorView()).questions.length === 0);

// The command was stopped.
asked = come(door, A); await settle();
await door.leaveDoor(asked.request); await settle();
check("a stopped command takes its question away and holds nothing up", asked.entered === false && windows.size === 0 && (await door.doorView()).questions.length === 0);

// A new worker, Chrome still open: who was let in stays in; the question outlives the worker.
asked = come(door, A); await settle(); await door.answerDoor("111", "once"); await settle();
door = await worker();
asked = come(door, A); await settle();
check("a worker that was stopped forgets nobody who was let in", asked.entered === true);
clock += HOUR + 1;
come(door, A); await settle();
const windowsBefore = opened.length;
door = await worker();
asked = come(door, A); await settle();
check("after a restart the command comes back to the same window", opened.length === windowsBefore && windows.size === 1 && asked.entered === undefined);
door.forgetWaiting();
await door.tidyQuestions(); await settle();
check("the relay gone a moment: the question waits for its command, which is no longer in the way", windows.size === 1 && asked.entered === false);
await door.tidyQuestions(); await settle();
check("its command did not come back: no window stays that leads nowhere", windows.size === 0 && (await door.doorView()).questions.length === 0);
asked = come(door, A); await settle(); door.forgetWaiting(); await door.tidyQuestions(); const back = come(door, A); await settle(); await door.tidyQuestions(); await door.tidyQuestions(); await settle();
check("one whose command came back stays", windows.size === 1);
await door.answerDoor("111", "once"); await settle();
check("and its answer reaches the command", back.entered === true);

clock += HOUR + 1;
asked = come(door, A); await settle(); door.forgetWaiting(); await door.answerDoor("111", "no"); await settle();
const returned = come(door, A), later = opened.length; await settle();
check("a no given while the relay was gone is what the returning command hears", returned.entered === false && opened.length === later);
asked = come(door, A); await settle();
check("the next one is asked as usual", asked.entered === undefined && opened.length === later + 1);
await door.answerDoor("111", "no"); await settle();

// Chrome closed and started again: only the list is left. A night's schedule in it is not asked.
session.clear(); windows.clear();
door = await worker();
const night = come(door, B), day = come(door, A); await settle();
check("Chrome started again: a channel of the list comes in unasked, any other is asked", night.entered === true && day.entered === undefined && (await door.doorView()).questions.map(one => one.id).join() === "111");
await door.closeDoor(); await settle();
check("switched off: the question goes", windows.size === 0);
await door.forgetChannel("222");
const removed = come(door, B); await settle();
check("`빼기`: asked again, also while it was in", removed.entered === undefined && await door.refusalFor("stock") !== null);
await door.setDoorMode("open"); await settle();
check("back to everything allowed: the open question is a yes", removed.entered === true && windows.size === 0 && await door.refusalFor("anything") === null);
await door.setDoorMode("ask");
come(door, B); await settle(); await door.answerDoor("222", "always"); await door.closeDoor(true); await settle();
check("the connection wiped: its channels go, the choice stays", (await door.doorView()).always.length === 0 && (await door.doorView()).mode === "ask" && await door.refusalFor("stock") !== null);
const outside = come(door, { workspace: "default" }); await settle();
check("work outside any channel is asked too", outside.entered === undefined && (await door.doorView()).questions[0].id === "");
await door.answerDoor("", "no");

// The gate itself: pipes and fetch, with the module the extension uses.
const { installPipe, openPipe, handlePipeCommand } = await import("../entrypoints/lib/pipe.ts");
const { dispatch } = await import("../entrypoints/lib/registry.ts");
await import("../entrypoints/lib/tools/index.ts");
const gate = await import("../entrypoints/lib/door.ts");
gate.installDoor(() => {});
const frames = [];
installPipe(frame => frames.push(frame), () => {}, () => null);
await (await import("../entrypoints/lib/cdp.ts")).setExecutionEnabled(true);
created.length = 0;
await openPipe("c1", "default");
check("a pipe that skipped the question opens no tab", created.length === 0 && frames.at(-1).method === "extension.error" && /asks the person/.test(frames.at(-1).params[0]), frames.at(-1));
let fetched = await dispatch({ id: "f1", type: "tool_request", tool: "fetch", args: { url: "https://example.com/" } });
check("nor does a fetch leave", /asks the person/.test(fetched.error ?? ""), fetched);
const waits = dispatch({ id: "e1", type: "tool_request", tool: "enter", args: A }); await settle();
await gate.answerDoor("111", "once");
check("the tool `enter` answers with the person's word", (await waits).result.entered === true);
await openPipe("c1", "default");
fetched = await dispatch({ id: "f2", type: "tool_request", tool: "fetch", args: { url: "https://example.com/" } });
check("let in, both go through", created.length === 1 && frames.at(-1).method === "extension.initialized" && fetched.result?.status === 200, { created, last: frames.at(-1) });
const command = async (method, ...params) => { await handlePipeCommand({ type: "pipe_command", channel: "c1", id: ++requests, method, params }); return frames.at(-1); };
const tab = [...tabs.keys()].at(-1);
await command("chrome.debugger.attach", { tabId: tab });
for (const url of ["chrome-extension://self/popup.html", " Chrome-Extension://self/ask.html", "chrome://extensions"]) {
  const made = await command("chrome.tabs.create", { url }), gone = await command("chrome.debugger.sendCommand", { tabId: tab }, "Page.navigate", { url });
  check(`an AI tab cannot open ${url.trim()}`, /own pages/.test(made.error ?? "") && /own pages/.test(gone.error ?? ""), { made, gone });
}
tabs.get(tab).url = "chrome-extension://self/popup.html";
check("nor be driven where it is one", /own pages/.test((await command("chrome.debugger.attach", { tabId: tab })).error ?? ""));
tabs.get(tab).url = "https://example.com/";
check("an ordinary page opens", (await command("chrome.debugger.sendCommand", { tabId: tab }, "Page.navigate", { url: "https://example.com/" })).error === undefined);
await gate.setDoorMode("open"); await gate.setDoorMode("ask");
check("the choice changed while an AI works: its next command is refused until it asked", /asks the person/.test((await command("chrome.debugger.sendCommand", { tabId: tab }, "Runtime.evaluate", {})).error ?? ""));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
