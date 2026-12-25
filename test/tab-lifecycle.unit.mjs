/**
 * lib/pipe.ts + lib/target.ts (6.2.0): an engine that leaves keeps its pages (and lets go of the
 * debugger, so Chrome's debugging bar goes away) and leaves no blank tab; the next engine gets them back; `close` closes every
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
    sendCommand(target, method, _params, callback) { if (method === "Runtime.evaluate" && tabs.get(target.tabId)?.moving) { chrome.runtime.lastError = { message: "Inspected target navigated or closed" }; callback(); chrome.runtime.lastError = undefined; return; } callback(method === "Runtime.evaluate" ? { result: { value: tabs.get(target.tabId)?.written ? 1 : 0 } } : {}); },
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
tabs.get(first.id).url = "https://page.test/";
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

// A tab the AI never used is blank: it goes with the engine, unless another engine has the work space by then.
const blankOf = async workspace => (await target.listDccbTabs(workspace)).map(tab => tab.id);
await pipe.openPipe("b1", "blank");
const page = await target.createControlledTab("https://kept.test/", "blank");
assert.equal((await blankOf("blank")).length, 2);
pipe.closePipe("b1");
await pipe.openPipe("b2", "blank");
await tick(10);
assert.equal((await blankOf("blank")).length, 2, "the next engine came at once: nothing is taken from under it");
const loading = await target.createControlledTab("about:blank", "blank");
tabs.get(loading.id).pendingUrl = "https://slow.test/";
const written = await target.createControlledTab("about:blank", "blank");
tabs.get(written.id).written = true;
detached.length = 0;
pipe.closeAllPipes();
await tick(10);
assert.deepEqual(await blankOf("blank"), [page.id, loading.id, written.id], "the blank tab went; a page, one on its way, and one the AI wrote itself stay");
assert.ok(detached.includes(written.id), "and the debugger is off the one that was looked into");
assert.ok(tabs.has(3), "the person's own tab stays");
await pipe.closeWorkspaceTabs("blank");
console.log("  PASS  an engine that leaves takes its blank tabs along");

// One tab that cannot be looked into does not keep the others open, nor the debugging bar.
const [moving] = [await target.createControlledTab("about:blank", "two"), await target.createControlledTab("about:blank", "two")];
tabs.get(moving.id).moving = true;
await pipe.openPipe("t1", "two");
detached.length = 0;
pipe.closePipe("t1");
await tick(10);
assert.deepEqual(await blankOf("two"), [moving.id]);
assert.ok(detached.includes(moving.id));
await pipe.closeWorkspaceTabs("two");
console.log("  PASS  a blank tab that cannot be looked into stays alone, without the debugger");

// The engine is gone before Chrome has made its tab: that one goes too.
const createNow = chrome.tabs.create;
for (const asked of [false, true]) {
  if (asked) { await pipe.openPipe("cut", "cut"); await target.createControlledTab("https://kept.test/", "cut"); }
  let made;
  chrome.tabs.create = async props => { await new Promise(resolve => { made = resolve; }); return createNow(props); };
  const work = asked ? pipe.handlePipeCommand({ type: "pipe_command", channel: "cut", id: 9, method: "chrome.tabs.create", params: [{}] }) : pipe.openPipe("cut", "cut");
  await tick(10);
  pipe.closePipe("cut");
  await tick(10);
  made();
  await work;
  await tick(10);
  chrome.tabs.create = createNow;
  assert.deepEqual((await target.listDccbTabs("cut")).filter(tab => tab.url === "about:blank"), [], asked ? "a tab the engine asked for" : "the first tab");
  await pipe.closeWorkspaceTabs("cut");
}
console.log("  PASS  a tab that Chrome made after its engine had gone does not stay");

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

// Chrome refuses one tab and another is gone already: the rest close, and the close says it failed only for a tab that stayed.
const removeNow = chrome.tabs.remove;
const [gone, stuck, last] = [await target.createControlledTab("https://a.test/", "refuse"), await target.createControlledTab("https://b.test/", "refuse"), await target.createControlledTab("https://c.test/", "refuse")];
chrome.tabs.remove = async ids => {
  for (const id of [ids].flat()) {
    if (id === gone.id) { tabs.delete(id); throw new Error(`No tab with id: ${id}.`); }
    if (id === stuck.id) throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
    await removeNow(id);
  }
};
await assert.rejects(pipe.closeWorkspaceTabs("refuse"), /Tabs cannot be edited right now/, "a tab Chrome refused to close is reported");
assert.ok(tabs.has(stuck.id) && !tabs.has(last.id), "the tabs Chrome did let go are closed");
chrome.tabs.remove = removeNow;
assert.deepEqual(await pipe.closeWorkspaceTabs("refuse"), [stuck.id], "the next close takes the one that stayed");
const vanished = await target.createControlledTab("https://d.test/", "refuse");
chrome.tabs.remove = async id => { tabs.delete([id].flat()[0]); throw new Error("No tab with id"); };
assert.deepEqual(await pipe.closeWorkspaceTabs("refuse"), [vanished.id], "a tab that is gone anyway is no failure");
chrome.tabs.remove = removeNow;
console.log("  PASS  close reports a tab Chrome refused to close and still closes the others");
