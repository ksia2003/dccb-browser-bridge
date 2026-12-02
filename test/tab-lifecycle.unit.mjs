/**
 * lib/pipe.ts + lib/target.ts: nothing disappears on a timer (6.0.0, owner 11-08). An engine that
 * leaves keeps its tabs (and lets go of the debugger, so Chrome's debugging bar goes away); `close`
 * closes every tab the AI opened for the work space, looked at or not (6.2.0, owner 12-02); `close
 * --all` closes the work spaces no engine is using. AI tabs are muted until the person looks at them.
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

await pipe.openPipe("c1", "default");
const [first] = await target.listDccbTabs("default");
assert.ok(first && tabs.get(first.id).muted === true, "a new AI tab opens muted");
await pipe.handlePipeCommand({ type: "pipe_command", channel: "c1", id: 1, method: "chrome.debugger.attach", params: [{ tabId: first.id }] });
pipe.closePipe("c1");
await tick(10);
assert.ok(tabs.has(first.id), "an engine that leaves keeps its tab");
assert.ok(detached.includes(first.id), "and lets go of the debugger, so Chrome's debugging bar goes away");
console.log("  PASS  an engine that leaves keeps its muted tab and detaches the debugger");

await pipe.openPipe("c2", "default");
assert.deepEqual((await target.listDccbTabs("default")).map(tab => tab.id), [first.id], "the next engine gets the same tab back");
const second = await target.createControlledTab("https://result.test/", "default");
// The person looks at the second tab (it stays in front for a moment): its sound comes on.
tabs.get(second.id).active = true;
await onActivated.emit({ tabId: second.id, windowId: 1 });
await tick(1700);
assert.equal(tabs.get(second.id).muted, false, "looking at an AI tab turns its sound on");
assert.equal(await target.ownerOf(second.id), "default", "looking does not take the tab from the AI");
assert.deepEqual((await pipe.closeWorkspaceTabs("default")).sort(), [first.id, second.id].sort(), "close closes every AI tab of the work space");
assert.ok(!tabs.has(first.id) && !tabs.has(second.id), "the one the person looked at closes too");
assert.equal(await target.closedByPerson("default"), false, "the AI closing its tabs is not the person stopping it");
console.log("  PASS  close closes every AI tab of the work space, looked at or not");

// A moment in front that Chrome takes back at once (a page an AI tab opened) does not turn the sound on.
const blink = await target.createControlledTab("https://popup.test/", "other");
tabs.get(blink.id).active = true;
await onActivated.emit({ tabId: blink.id, windowId: 1 });
tabs.get(blink.id).active = false;
await tick(1700);
assert.equal(tabs.get(blink.id).muted, true);
console.log("  PASS  a tab Chrome shows for an instant stays muted");

// The person closes the work space's last AI tab: no new one opens until the AI finishes with close.
await pipe.openPipe("c3", "mine");
const [mine] = await target.listDccbTabs("mine");
await chrome.tabs.remove(mine.id);
await tick(10);
assert.equal(await target.closedByPerson("mine"), true);
const refused = [];
await pipe.handlePipeCommand({ type: "pipe_command", channel: "c3", id: 9, method: "chrome.tabs.create", params: [{ url: "https://again.test/" }] });
pipe.installPipe(frame => refused.push(frame), () => {}, () => null);
await pipe.handlePipeCommand({ type: "pipe_command", channel: "c3", id: 10, method: "chrome.tabs.create", params: [{ url: "https://again.test/" }] });
assert.match(refused.at(-1)?.error ?? "", /the person closed the AI's tab/);
await pipe.closeWorkspaceTabs("mine");
assert.equal(await target.closedByPerson("mine"), false, "close (the AI finishing) lifts it");
// Tabs the bridge closes on the AI's behalf do not count as the person closing them.
await pipe.openPipe("c4", "theirs");
const [theirs] = await target.listDccbTabs("theirs");
await pipe.handlePipeCommand({ type: "pipe_command", channel: "c4", id: 11, method: "chrome.tabs.remove", params: [theirs.id] });
await tick(10);
assert.equal(await target.closedByPerson("theirs"), false);
console.log("  PASS  the person closing the AI's last tab stops new tabs until the AI finishes; the AI's own closes do not");

// Cancel on Chrome's debugging bar: the work space stops; the engine cannot quietly re-attach.
const frames = [];
pipe.installPipe(frame => frames.push(frame), () => {}, () => null);
await pipe.openPipe("c5", "cancel");
const [cancelTab] = await target.listDccbTabs("cancel");
await pipe.handlePipeCommand({ type: "pipe_command", channel: "c5", id: 20, method: "chrome.debugger.attach", params: [{ tabId: cancelTab.id }] });
await debuggerDetach.emit({ tabId: cancelTab.id }, "canceled_by_user");
await tick(10);
assert.equal(await target.stoppedByPerson("cancel"), "cancelled");
await pipe.handlePipeCommand({ type: "pipe_command", channel: "c5", id: 21, method: "chrome.debugger.attach", params: [{ tabId: cancelTab.id }] });
assert.match(frames.at(-1)?.error ?? "", /pressed Cancel on Chrome's debugging bar/);
await pipe.closeWorkspaceTabs("cancel");
assert.equal(await target.stoppedByPerson("cancel"), null, "close lifts it");
console.log("  PASS  Cancel on the debugging bar stops the work space until the AI finishes with close");

// Two work spaces stopped at once (Cancel detaches every engine together): both stay stopped.
await Promise.all([target.setStoppedByPerson("a1", "cancelled"), target.setStoppedByPerson("a2", "cancelled")]);
assert.equal(await target.stoppedByPerson("a1"), "cancelled");
assert.equal(await target.stoppedByPerson("a2"), "cancelled", "neither stop is lost");
await Promise.all([target.setStoppedByPerson("a1", null), target.setStoppedByPerson("a2", null)]);
console.log("  PASS  stops recorded at the same moment are all kept");

// close --all: every work space no engine is using closes; one an engine is attached to is left and named.
pipe.installPipe(() => {}, () => {}, () => null);
await pipe.openPipe("busy", "working");
const [working] = await target.listDccbTabs("working");
const idleOne = await target.createControlledTab("https://left.test/", "idle1");
const idleTwo = await target.createControlledTab("https://left.test/", "idle2");
const all = await pipe.closeIdleWorkspaces();
assert.ok(all.closed.includes(idleOne.id) && all.closed.includes(idleTwo.id), JSON.stringify(all));
assert.ok(!all.closed.includes(working.id) && tabs.has(working.id), "the work space an engine is using stays");
assert.ok(all.busy.includes("working"));
assert.equal(tabs.has(idleOne.id) || tabs.has(idleTwo.id), false);
console.log("  PASS  close --all closes idle work spaces and leaves the ones in use");

// A new login (another HOME): the old AI tabs' records and stop records go.
await target.setStoppedByPerson("old", "closed");
await target.forgetOldConnection();
assert.equal(await target.stoppedByPerson("old"), null);
assert.equal(await target.ownerOf(working.id), null, "no AI tab of the old connection is offered to the new one");
console.log("  PASS  a new login forgets the old connection's AI tabs and stops");

// A tab whose opener is an AI tab is not the engine's until target.ts adopts it (the AI's input opened it).
const seenFrames = [];
pipe.installPipe(frame => seenFrames.push(frame), () => {}, () => null);
await pipe.openPipe("c9", "opener");
const [openerTab] = await target.listDccbTabs("opener");
const childId = Math.max(...tabs.keys()) + 1;
tabs.set(childId, { id: childId, windowId: 1, active: true, openerTabId: openerTab.id, url: "https://person.test/watch" });
await chrome.tabs.onCreated.emit({ ...tabs.get(childId) });
await pipe.handlePipeCommand({ type: "pipe_command", channel: "c9", id: 30, method: "chrome.debugger.attach", params: [{ tabId: childId }] });
assert.match(seenFrames.at(-1)?.error ?? "", /not in this AI work space/, "an opener alone does not let the engine attach");
console.log("  PASS  a child tab is not the engine's on its opener alone");

// The tabs tool lists a work space's AI tabs and opens none (pc-browser tab list asks it first).
await import("../entrypoints/lib/tools/tabs.ts");
const { dispatch } = await import("../entrypoints/lib/registry.ts");
const before = tabs.size;
const empty = await dispatch({ type: "tool_request", id: "t1", tool: "tabs", args: { workspace: "nothing-here" } });
assert.deepEqual(empty.result, { tabs: [] }, JSON.stringify(empty));
assert.equal(tabs.size, before, "listing opened no tab");
const listed = await dispatch({ type: "tool_request", id: "t2", tool: "tabs", args: { workspace: "opener" } });
assert.deepEqual(listed.result.tabs.map(tab => tab.id), [openerTab.id]);
console.log("  PASS  the tabs tool lists a work space's AI tabs without opening one");
