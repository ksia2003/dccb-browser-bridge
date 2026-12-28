/**
 * The door (6.3.0, owner 12-28): whether an AI may use this Chrome. The person chooses in the popup between everything allowed
 * (`open`, the default), asked first (`ask`) and off (the switch, v8-auth.ts). It is kept and decided here only: the server can ask to
 * come in, never change the answer.
 *
 * In `ask`, a channel of the server comes in with the tool `enter`, before its work. Unless it is allowed, one small window asks the
 * person: allowed until an hour passes without use or Chrome closes, allowed for good, or refused this once (closing the window is a
 * no as well). Every pipe and every fetch then asks `refusalFor` its work space, so nothing that skipped `enter` gets through.
 */
import { normalizeWorkspace } from "./target";

export type DoorMode = "open" | "ask";
export type DoorAnswer = "once" | "always" | "no";
/** A channel of the server. `id` is empty for work outside any channel (a script the server runs by itself). */
export interface Channel { id: string; name: string }
export interface Question extends Channel { site: string | null; workspaces: string[]; /** Nobody waited for it at the last look (`tidyQuestions`). */ alone?: boolean }
export interface DoorView { mode: DoorMode; always: Channel[]; questions: Question[] }

/** What the person set, kept for good. */
const KEPT_KEY = "v8BrowserBridgeDoor";
/** What holds until Chrome closes (storage.session): it outlives the worker, not the browser. */
const NOW_KEY = "v8BrowserBridgeDoorNow";
/** How long a channel that was let in stays in without using this Chrome. */
export const ALLOWED_IDLE_MS = 60 * 60_000;
/** A use is written down at most this often: the worker's memory has the exact time. */
const SAVE_USE_MS = 60_000;
/** A no given while the relay was gone is kept this long for the command that comes back to ask again. */
const REFUSED_KEPT_MS = 60_000;
const NAME_CHARS = 100;

let kept: { mode: DoorMode; always: Channel[] } = { mode: "open", always: [] };
let now: { used: Record<string, number>; rooms: Record<string, Channel>; questions: Question[]; window: number | null; refused?: { id: string; at: number } } = { used: {}, rooms: {}, questions: [], window: null };
/** The `enter` requests that wait for an answer, by request id. */
const waiting = new Map<string, { channel: string; answer: (entered: boolean) => void }>();
let changed: () => void = () => {};
let savedUse = 0;

let loading: Promise<void> | null = null;
function load(): Promise<void> {
  return loading ??= Promise.all([chrome.storage.local.get([KEPT_KEY]), chrome.storage.session.get([NOW_KEY])]).then(([local, session]) => {
    kept = { ...kept, ...(local[KEPT_KEY] as typeof kept | undefined) };
    now = { ...now, ...(session[NOW_KEY] as typeof now | undefined) };
  });
}
const keep = () => chrome.storage.local.set({ [KEPT_KEY]: kept });
const saveNow = () => { savedUse = Date.now(); return chrome.storage.session.set({ [NOW_KEY]: now }); };

/** `onChange` runs when the choice, the list or the questions change (badge, popup, the relay's `asks`). */
export function installDoor(onChange: () => void): void {
  changed = onChange;
  chrome.windows.onRemoved.addListener(id => void load().then(async () => {
    if (id !== now.window) return;
    now.window = null;
    const asked = now.questions[0];
    if (asked) await answerDoor(asked.id, "no"); else await saveNow();
  }));
}

/** Whether the person is asked first, for a new connection to say so at once (only after `doorView` has read it). */
export const asksFirst = (): boolean => kept.mode === "ask";

export async function doorView(): Promise<DoorView> {
  await load();
  return { mode: kept.mode, always: kept.always, questions: now.questions };
}

/** Whether the channel is in: allowed for good, or let in and seen within the hour. */
const isIn = (id: string) => kept.always.some(one => one.id === id) || Date.now() - (now.used[id] ?? -Infinity) < ALLOWED_IDLE_MS;

/** Why the work space may not be used now, or null. A use keeps its channel in. */
export async function refusalFor(workspace: unknown): Promise<string | null> {
  await load();
  if (kept.mode === "open") return null;
  const channel = now.rooms[normalizeWorkspace(workspace)];
  if (!channel || !isIn(channel.id)) return "this Chrome asks the person before an AI uses it; pc-browser and bb-fetch ask";
  now.used[channel.id] = Date.now();
  if (Date.now() - savedUse >= SAVE_USE_MS) await saveNow();
  return null;
}

function siteOf(url: unknown): string | null {
  try { return new URL(String(url)).host || null; } catch { return null; }
}

/** The tool `enter`: resolves once the channel is in or the person said no; until then it waits. */
export async function enter(args: Record<string, unknown>, request: string): Promise<{ entered: boolean }> {
  await load();
  if (kept.mode === "open") return { entered: true };
  const workspace = normalizeWorkspace(args.workspace);
  const channel: Channel = { id: typeof args.channel === "string" ? args.channel.slice(0, NAME_CHARS) : "", name: typeof args.name === "string" ? args.name.slice(0, NAME_CHARS) : "" };
  if (isIn(channel.id)) {
    now.rooms[workspace] = channel;
    now.used[channel.id] = Date.now();
    const known = kept.always.find(one => one.id === channel.id);
    if (known && channel.name && known.name !== channel.name) { known.name = channel.name; await keep(); }   // the channel was renamed
    await saveNow();
    return { entered: true };
  }
  const refused = now.refused?.id === channel.id && Date.now() - now.refused.at < REFUSED_KEPT_MS;
  if (now.refused?.id === channel.id) delete now.refused;
  if (refused) { await saveNow(); return { entered: false }; }
  const entered = new Promise<boolean>(answer => waiting.set(request, { channel: channel.id, answer }));
  const open = now.questions.find(one => one.id === channel.id);
  if (!open) now.questions.push({ ...channel, site: siteOf(args.url), workspaces: [workspace] });
  else {
    open.alone = false;
    if (!open.workspaces.includes(workspace)) open.workspaces.push(workspace);
  }
  await saveNow();
  changed();
  // Without its window the question still waits under the extension's icon.
  await showQuestion().catch(error => console.log("[bb door] the question's window did not open:", String(error)));
  return { entered: await entered };
}

/** The command that waited was stopped: with nobody left to let in, its question goes. */
export async function leaveDoor(request: string): Promise<void> {
  const one = waiting.get(request);
  if (!one) return;
  waiting.delete(request);
  one.answer(false);   // nobody reads it: the request is over for the worker as well
  if ([...waiting.values()].some(other => other.channel === one.channel)) return;
  await close(question => question.id === one.channel, false);
}

/** The relay is gone (a release restarts it), and with it every request that waited: their answers reach nobody. The commands come back and ask again. */
export function forgetWaiting(): void {
  for (const one of waiting.values()) one.answer(false);
  waiting.clear();
}

/** Every minute while the relay is connected: a question whose command did not come back goes, so that no window stays that leads nowhere. */
export async function tidyQuestions(): Promise<void> {
  await load();
  const waited = new Set([...waiting.values()].map(one => one.channel));
  const over = now.questions.filter(one => one.alone && !waited.has(one.id));
  for (const one of now.questions) one.alone = !waited.has(one.id);
  if (over.length) await close(one => over.includes(one), false);
}

/** The person's answer to the question of `id`. */
export async function answerDoor(id: string, how: DoorAnswer): Promise<void> {
  await load();
  const asked = now.questions.find(one => one.id === id);
  if (!asked) return;
  if (how !== "no") {
    now.used[id] = Date.now();
    for (const workspace of asked.workspaces) now.rooms[workspace] = { id, name: asked.name };
  } else if (![...waiting.values()].some(one => one.channel === id)) now.refused = { id, at: Date.now() };
  if (how === "always" && !kept.always.some(one => one.id === id)) { kept.always.push({ id, name: asked.name }); await keep(); }
  await close(question => question === asked, how !== "no");
}

/** The questions `which` picks are over: whoever waits on them is told, and the window goes on to the next or closes. */
async function close(which: (question: Question) => boolean, entered: boolean): Promise<void> {
  const over = now.questions.filter(which).map(one => one.id);
  now.questions = now.questions.filter(one => !which(one));
  await saveNow();
  for (const [request, one] of waiting) if (over.includes(one.channel)) { waiting.delete(request); one.answer(entered); }
  await showQuestion().catch(error => console.log("[bb door] the question's window did not open:", String(error)));
  changed();
}

/** Everything allowed, or asked first. Asked first starts with nobody in but the channels allowed for good. */
export async function setDoorMode(mode: DoorMode): Promise<void> {
  await load();
  if (mode === kept.mode) return;
  kept.mode = mode;
  await keep();
  if (mode === "ask") { now.used = {}; now.rooms = {}; }
  await close(() => true, true);
}

/** The person takes a channel off the list; it asks again, also when it is at work now. */
export async function forgetChannel(id: string): Promise<void> {
  await load();
  kept.always = kept.always.filter(one => one.id !== id);
  delete now.used[id];
  await Promise.all([keep(), saveNow()]);
  changed();
}

/** Browser Bridge was switched off: nothing is asked any more. `forget`: the connection was wiped, and with it the server's channels. */
export async function closeDoor(forget = false): Promise<void> {
  await load();
  if (forget) { kept.always = []; now.used = {}; now.rooms = {}; await keep(); }
  await close(() => true, false);
}

const WIDTH = 380, HEIGHT = 432;
let showing: Promise<unknown> = Promise.resolve();
/** One window for all questions, one after another: opened with the first, closed after the last. */
function showQuestion(): Promise<void> {
  const task = showing.then(async () => {
    const id = now.window;
    if (!now.questions.length) {
      now.window = null;
      await saveNow();
      if (id !== null) await chrome.windows.remove(id).catch(() => undefined);
      return;
    }
    if (id !== null && await chrome.windows.get(id).then(() => true, () => false)) return;
    const under = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined);
    const window = { url: chrome.runtime.getURL("/ask.html"), type: "popup" as const, focused: true, width: WIDTH, height: HEIGHT };
    const place = under?.state !== "minimized" && under?.left !== undefined && under.width !== undefined ? { left: Math.max(0, under.left + under.width - WIDTH - 24), top: Math.max(0, (under.top ?? 0) + 88) } : {};
    // Chrome refuses a place that is off the screen.
    const opened = await chrome.windows.create({ ...window, ...place }).catch(() => chrome.windows.create(window));
    now.window = opened?.id ?? null;
    await saveNow();
  });
  showing = task.catch(() => undefined);
  return task;
}

/** The person pressed the extension's icon while a question waits: its window comes forward. */
export async function focusQuestion(): Promise<void> {
  await load();
  await showQuestion();
  if (now.window !== null) await chrome.windows.update(now.window, { focused: true, drawAttention: true });
}
