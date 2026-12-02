/**
 * lib/pipe.ts + lib/target.ts (6.2.0): an engine that leaves keeps its tabs (and lets go of the
 * debugger, so Chrome's debugging bar goes away); the next engine gets them back; `close` closes every
 * tab the AI opened for the work space. Nothing about the person: closing an AI tab or pressing Cancel
 * on the debugging bar stops nothing beyond that tab or that attachment.
 */
import assert from "node:assert/strict";

const listeners = () => { const items = []; return { addListener(fn) { items.push(fn); }, removeListener() {}, emit: (...args) => Promise.all(items.map(fn => fn(...args))) }; };
const tabs = new Map([[3, { id: 3, windowId: 1, active: true, url: "https://person.test/" }]]);
const session = {};
const detached = [];
const onActivated = listeners();
const onRemoved = listeners();
const debuggerDetach = listeners();
globalThis.chrome = {
  runtime: { getURL: path => `chrome-extension://test${path}`, lastError: undefined },
  tabs: {
    onRemoved, onCreated: listeners(), onActivated,
    async query() { return [...tabs.values()].map(tab => ({ ...tab })); },
    async get(id) { if (!tabs.has(id)) throw new Error("no tab"); return { ...tabs.get(id), mutedInfo: { muted: Boolean(tabs.get(id).muted) } }; },
    async remove(ids) { for (const id of [ids].flat()) { tabs.delete(id); await onRemoved.emit(id); } },
    async update(id, changes) { Object.assign(tabs.get(id), changes); return { ...tabs.get(id) }; },
    async create(props) { const id = Math.max(...tabs.keys()) + 1; tabs.set(id, { id, windowId: props.windowId ?? 1, active: false, url: props.url }); return { ...tabs.get(id) }; },
  },
  windows: { async getLastFocused() { return { id: 1, type: "normal" }; } },
  debugger: {
    onEvent: listeners(), onDetach: debuggerDetach,
    attach(_target, _version, callback) { callback(); },
    detach(target, callback) { detached.push(target.tabId); callback(); },
    sendCommand(_target, _method, _params, callback) { callback({}); },
    getTargets(callback) { callback([]); },
  },
  storage: {
    session: { async get(key) { return key in session ? { [key]: structuredClone(session[key]) } : {}; }, async set(values) { Object.assign(session, structuredClone(values)); } },
    local: { async get() { return {}; }, async set() {} },
  },
};

const pipe = await import("../entrypoints/lib/pipe.ts");
const target = await import("../entrypoints/lib/target.ts");
pipe.installPipe(() => {}, () => {}, () => null);
target.installTabWatch();
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const frames = [];
pipe.installPipe(frame => frames.push(frame), () => {}, () => null);

await pipe.openPipe("c1", "default");
const [first] = await target.listDccbTabs("default");
assert.ok(first && tabs.get(first.id).active === false, "the engine gets a background AI tab");
await pipe.handlePipeCommand({ type: "pipe_command", channel: "c1", id: 1, method: "chrome.debugger.attach", params: [{ tabId: first.id }] });
pipe.closePipe("c1");
await tick(10);
assert.ok(tabs.has(first.id), "an engine that leaves keeps its tab");
assert.ok(detached.includes(first.id), "and lets go of the debugger, so Chrome's debugging bar goes away");
console.log("  PASS  an engine that leaves keeps its tab and detaches the debugger");

await pipe.openPipe("c2", "default");
assert.deepEqual((await target.listDccbTabs("default")).map(tab => tab.id), [first.id], "the next engine gets the same tab back");
const second = await target.createControlledTab("https://result.test/", "default");
tabs.get(second.id).active = true;   // the person looks at it: it is still the AI's
assert.deepEqual((await pipe.closeWorkspaceTabs("default")).sort(), [first.id, second.id].sort(), "close closes every AI tab of the work space");
assert.ok(!tabs.has(first.id) && !tabs.has(second.id) && tabs.has(3), "the person's own tab stays");
assert.deepEqual(await target.listDccbTabs("default"), []);
console.log("  PASS  close closes every AI tab of the work space, the one in front too");

// A page the AI tab opens (its opener is a tab the engine knows) is offered to the engine.
await pipe.openPipe("c3", "child");
const [parent] = await target.listDccbTabs("child");
const childId = Math.max(...tabs.keys()) + 1;
tabs.set(childId, { id: childId, windowId: 1, active: true, openerTabId: parent.id, url: "https://popup.test/" });
await chrome.tabs.onCreated.emit({ ...tabs.get(childId) });
await pipe.handlePipeCommand({ type: "pipe_command", channel: "c3", id: 2, method: "chrome.debugger.attach", params: [{ tabId: childId }] });
assert.equal(frames.at(-1)?.error, undefined, JSON.stringify(frames.at(-1)));
console.log("  PASS  a page an AI tab opens is the engine's");

// The person closes the AI's tab, or presses Cancel on the debugging bar: the AI goes on.
await pipe.openPipe("c4", "mine");
const [mine] = await target.listDccbTabs("mine");
await chrome.tabs.remove(mine.id);
await tick(10);
await pipe.handlePipeCommand({ type: "pipe_command", channel: "c4", id: 3, method: "chrome.tabs.create", params: [{ url: "https://again.test/" }] });
assert.equal(frames.at(-1)?.error, undefined, "a new tab opens after the person closed the last one");
const [again] = await target.listDccbTabs("mine");
await pipe.handlePipeCommand({ type: "pipe_command", channel: "c4", id: 4, method: "chrome.debugger.attach", params: [{ tabId: again.id }] });
await debuggerDetach.emit({ tabId: again.id }, "canceled_by_user");
await pipe.handlePipeCommand({ type: "pipe_command", channel: "c4", id: 5, method: "chrome.debugger.attach", params: [{ tabId: again.id }] });
assert.equal(frames.at(-1)?.error, undefined, "attaching again after Cancel works");
console.log("  PASS  the person closing an AI tab or pressing Cancel stops nothing beyond it");
