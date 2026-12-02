/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// Source: microsoft/playwright@1af60d94ac714d4007828bafa02b0f1cbd8646b9
//   packages/extension/src/relayConnection.ts (protocol v2: the five forwarded chrome.* commands,
//   the four forwarded events, extension.initialized).
// Modified by DCCB (2026-11-06) — Browser Bridge 1.1.0 pipe:
//   - frames ride Browser Bridge's relay WebSocket as pipe_* messages, one channel per engine;
//   - a channel may attach only to the tabs the AI opened for its work space (lib/target.ts; the
//     original accepts any tabId); the next engine of the work space gets those tabs back instead
//     of a new one (owner 11-06); they close when the AI says it is done, all of them (6.2.0,
//     owner 12-02); a tab one of them opens joins only when the AI's input opened it (target.ts);
//   - attach goes through lib/cdp.ts: focus emulation, the mute guard, Bridge on/off;
//   - Input.* goes through cdp.sendInput (Claude in Chrome's draw-if-held, 5 s acknowledgement:
//     an unacknowledged input is an error, never a silent "done");
//   - Page.captureScreenshot falls back to the first Page.startScreencast frame when the window is
//     minimized or covered (measured on Windows 11 / Chrome 157, research 05-pipe-trial);
//   - a held input draws the tab with one screencast frame, not a screenshot: a covered window
//     leaves Page.captureScreenshot unanswered, so each click cost 3 × 2 s (owner PC 11-07).

import * as cdp from "./cdp";
import { createControlledTab, forgetAiInput, isControlledTab, listAiTabs, listDccbTabs, noteAiInput, normalizeWorkspace, onAdopted, pendingAdoptions, removeAiTabs, setStoppedByPerson, stoppedByPerson } from "./target";
import type { PipeCommand, PipeEvent, PipeResponse } from "../../shared/protocol";

type Send = (frame: PipeResponse | PipeEvent) => void;

interface Channel {
  workspace: string;
  /** Tabs this channel attached to; events of only these tabs are forwarded. */
  attached: Set<number>;
  /** Tabs announced to the engine (the work space's tabs plus tabs it created or that they opened). */
  known: Set<number>;
  /** Tabs where the engine runs its own screencast. */
  screencasts: Set<number>;
}

const channels = new Map<string, Channel>();
let send: Send = () => {};
let onChange: () => void = () => {};
/** Why Chrome refuses AI work right now (not enrolled), or null. */
let refusal: () => string | null = () => null;
/** Tabs whose screenshot fallback is running: their screencast frames are ours, not the engine's. */
const screencastOwners = new Map<number, (data: string, sessionId: number) => void>();

const CAPTURE_WAIT_MS = 1_500;
const SCREENCAST_WAIT_MS = 8_000;
const DRAW_FRAME_WAIT_MS = 2_000;

/** The AI is done: every tab it opened for the work space closes, looked at or not (6.2.0, owner 12-02). */
async function letGo(tabs: chrome.tabs.Tab[]): Promise<number[]> {
  const closing = tabs.flatMap(tab => tab.id === undefined ? [] : [tab.id]);
  if (closing.length) await removeAiTabs(closing).catch(error => console.log("[bb pipe] closing AI tabs failed", String(error)));
  return closing;
}

/** What the engine hears after the person stopped the work space (it may not open or attach again). */
export const PERSON_STOP_MESSAGES = {
  closed: "the person closed the AI's tab. Ask them in chat whether to go on; if they agree, run pc-browser close and start again.",
  cancelled: "the person pressed Cancel on Chrome's debugging bar to stop the AI. Ask them in chat whether to go on; if they agree, run pc-browser close and start again.",
} as const;
async function refuseIfStopped(workspace: string): Promise<void> {
  const stop = await stoppedByPerson(workspace);
  if (stop) throw new Error(PERSON_STOP_MESSAGES[stop]);
}

/** A child tab being adopted when the AI says it is done is waited for this long, so it closes with the rest. */
const ADOPTION_SETTLE_MS = 2_000;
export async function closeWorkspaceTabs(workspaceValue: unknown): Promise<number[]> {
  const workspace = normalizeWorkspace(workspaceValue);
  await Promise.race([Promise.allSettled(pendingAdoptions()), new Promise(resolve => setTimeout(resolve, ADOPTION_SETTLE_MS))]);
  const closed = await letGo(await listDccbTabs(workspace));
  // The AI finished; whatever the person stopped before, the next task may start again.
  await setStoppedByPerson(workspace, null);
  onChange();
  return closed;
}

/**
 * `pc-browser close --all`: close the AI tabs of every work space no engine is using now. A work space
 * an engine is attached to is another task's (or this one's, still open): it is left and named.
 */
export async function closeIdleWorkspaces(): Promise<{ closed: number[]; busy: string[] }> {
  const busy = new Set([...channels.values()].map(entry => entry.workspace));
  const idle = new Set<string>();
  for (const { workspace } of await listAiTabs()) if (!busy.has(workspace)) idle.add(workspace);
  const closed: number[] = [];
  for (const workspace of idle) {
    // An engine may have opened the work space while earlier ones were closing: it is in use now.
    if ([...channels.values()].some(entry => entry.workspace === workspace)) { busy.add(workspace); continue; }
    closed.push(...await closeWorkspaceTabs(workspace));
  }
  return { closed, busy: [...busy].sort() };
}


export function pipeChannelCount(): number {
  return channels.size;
}

function tabForWire(tab: chrome.tabs.Tab) {
  return { id: tab.id, index: tab.index, windowId: tab.windowId, openerTabId: tab.openerTabId, url: tab.url, title: tab.title, active: tab.active, pinned: tab.pinned };
}

function debuggable(tab: chrome.tabs.Tab): boolean {
  const url = tab.url ?? tab.pendingUrl ?? "";
  return tab.id !== undefined && !/^(chrome|chrome-extension|devtools|edge):/i.test(url);
}

function event(channel: string, method: string, params: unknown[]): void {
  send({ type: "pipe_event", channel, method, params });
}

/** Install the chrome.* listeners once; `sendFrame` writes to the relay socket. */
export function installPipe(sendFrame: Send, changed: () => void, refuse: () => string | null): void {
  send = sendFrame;
  onChange = changed;
  refusal = refuse;
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (source.tabId === undefined) return;
    if (method === "Page.screencastFrame" && !(source as { sessionId?: string }).sessionId) {
      const owner = screencastOwners.get(source.tabId);
      if (owner) {
        const frame = params as { data: string; sessionId: number };
        owner(frame.data, frame.sessionId);
        return;
      }
    }
    for (const [id, channel] of channels) {
      if (channel.attached.has(source.tabId)) event(id, "chrome.debugger.onEvent", [source, method, params]);
    }
  });
  chrome.debugger.onDetach.addListener((source, reason) => {
    if (source.tabId === undefined) return;
    for (const [id, channel] of channels) {
      if (!channel.attached.delete(source.tabId)) continue;
      event(id, "chrome.debugger.onDetach", [source, reason]);
      // Cancel on the debugging bar is the person saying stop: no quiet re-attach (owner 11-08).
      if (reason === "canceled_by_user") void setStoppedByPerson(channel.workspace, "cancelled");
    }
  });
  // A tab an AI tab opened (window.open, target=_blank) joins its work space only once target.ts has
  // made it the AI's (the AI's input opened it); the opener alone is not enough, a person may have
  // opened it from the AI's page.
  onAdopted((tab, workspace) => {
    if (tab.id === undefined) return;
    for (const [id, channel] of channels) {
      if (channel.workspace !== workspace || channel.known.has(tab.id)) continue;
      channel.known.add(tab.id);
      event(id, "chrome.tabs.onCreated", [tabForWire(tab)]);
    }
  });
  chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
    for (const [id, channel] of channels) {
      if (!channel.known.delete(tabId)) continue;
      channel.attached.delete(tabId);
      event(id, "chrome.tabs.onRemoved", [tabId, removeInfo]);
    }
  });
}

/** Open a channel: announce the work space's tabs, opening one background tab only when it has none. */
export async function openPipe(channel: string, workspaceValue: string): Promise<void> {
  try {
    const refused = refusal();
    if (refused) throw new Error(refused);
    const workspace = normalizeWorkspace(workspaceValue);
    const entry: Channel = { workspace, attached: new Set(), known: new Set(), screencasts: new Set() };
    channels.set(channel, entry);
    let tabs = (await listDccbTabs(workspace)).filter(debuggable);
    // No tab to give back: open one, unless the person closed the last one (the engine then hears
    // why when it tries to open a page).
    if (tabs.length === 0 && !(await stoppedByPerson(workspace))) tabs = [await createControlledTab("about:blank", workspace)];
    if (channels.get(channel) !== entry) return; // closed while tabs were being listed or opened: retired
    for (const tab of tabs) {
      entry.known.add(tab.id!);
      event(channel, "chrome.tabs.onCreated", [tabForWire(tab)]);
    }
    event(channel, "extension.initialized", []);
    onChange();
  } catch (error) {
    channels.delete(channel);
    const message = error instanceof Error ? error.message : String(error);
    event(channel, "extension.error", [message]);
  }
}

/** A tab an engine is driving right now: the old Bridge tools leave its events to the engine. */
export function pipeDrives(tabId: number): boolean {
  return [...channels.values()].some(entry => entry.attached.has(tabId));
}

export function closePipe(channel: string): void {
  const entry = channels.get(channel);
  if (!entry) return;
  channels.delete(channel);
  // The engine left (pc-browser's 3 idle minutes, a crash, or before `close`). Its tabs stay for the
  // next engine of this work space; nothing closes on a timer (owner 11-08). The debugger lets go so
  // Chrome's "started debugging" bar goes away; the next engine attaches again.
  releaseDebugger(entry);
  onChange();}

/** The relay socket closed (relay restart, network, service worker): the same as every engine leaving. */
export function closeAllPipes(): void {
  const entries = [...channels.values()];
  channels.clear();
  for (const entry of entries) releaseDebugger(entry);
  onChange();
}

/** Detach from the tabs a gone engine was attached to, unless another engine still uses them. */
function releaseDebugger(entry: Channel): void {
  const inUse = new Set([...channels.values()].flatMap(other => [...other.attached]));
  for (const tabId of entry.attached) if (!inUse.has(tabId)) void cdp.detach(tabId).catch(() => undefined);
  entry.attached.clear();
}

async function owned(entry: Channel, tabId: unknown): Promise<number> {
  if (typeof tabId !== "number") throw new Error("tabId (number) is required");
  if (entry.known.has(tabId) || await isControlledTab(tabId, entry.workspace)) {
    entry.known.add(tabId);
    return tabId;
  }
  throw new Error(`tab ${tabId} is not in this AI work space; only tabs the AI opened for "${entry.workspace}" can be driven`);
}

/**
 * Draw one frame for an input Chromium is holding. Like cdp.drawTab, but with a screencast frame:
 * a covered window does not answer Page.captureScreenshot and a screencast frame still comes.
 */
async function drawFrame(tabId: number): Promise<void> {
  // The engine's own screencast (agent-browser record/stream) already makes frames; never stop it.
  if (screencastOwners.has(tabId) || [...channels.values()].some(entry => entry.screencasts.has(tabId))) return;
  const tab = await chrome.tabs.get(tabId);
  if ((await chrome.windows.get(tab.windowId)).state === "minimized") return;
  const frame = new Promise<void>(resolve => {
    const timer = setTimeout(() => { screencastOwners.delete(tabId); resolve(); }, DRAW_FRAME_WAIT_MS);
    screencastOwners.set(tabId, (_data, sessionId) => {
      clearTimeout(timer);
      screencastOwners.delete(tabId);
      void cdp.send(tabId, "Page.screencastFrameAck", { sessionId }).catch(() => undefined);
      resolve();
    });
  });
  try {
    await cdp.send(tabId, "Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 64, maxHeight: 64, everyNthFrame: 1 });
    await frame;
  } catch {
    // No frame: the input still waits for its acknowledgement and fails honestly after 5 s.
    screencastOwners.delete(tabId);
  } finally {
    void cdp.send(tabId, "Page.stopScreencast").catch(() => undefined);
  }
}

/** Viewport screenshot that still works when the window is minimized or covered. */
async function captureScreenshot(tabId: number, params: Record<string, unknown>): Promise<unknown> {
  // A minimized window answers capture late or never (PC 11-06: time-outs and 3 s); go straight to the screencast.
  const minimized = (await chrome.windows.get((await chrome.tabs.get(tabId)).windowId)).state === "minimized";
  if (!minimized || params.clip || params.captureBeyondViewport) {
    const capture = cdp.send(tabId, "Page.captureScreenshot", params);
    const quick = await Promise.race([
      capture.then(result => ({ result }), (error: unknown) => ({ error })),
      new Promise<null>(resolve => setTimeout(() => resolve(null), CAPTURE_WAIT_MS)),
    ]);
    if (quick && "result" in quick) return quick.result;
    if (quick && "error" in quick) throw quick.error;
    void capture.catch(() => undefined);
  }
  if (params.clip || params.captureBeyondViewport) {
    throw new Error("Chrome 창이 최소화되었거나 가려져 있어 부분·전체 페이지 스크린샷을 찍지 못했습니다. 화면에 보이는 영역 스크린샷은 됩니다.");
  }
  const format = params.format === "jpeg" || params.format === "webp" ? "jpeg" : "png";
  const frame = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      screencastOwners.delete(tabId);
      reject(new Error("Chrome 창이 최소화되었거나 가려져 있어 8초 안에 화면을 받지 못했습니다. Chrome 창을 화면에 띄워 달라고 요청하세요."));
    }, SCREENCAST_WAIT_MS);
    screencastOwners.set(tabId, (data, sessionId) => {
      clearTimeout(timer);
      screencastOwners.delete(tabId);
      void cdp.send(tabId, "Page.screencastFrameAck", { sessionId }).catch(() => undefined);
      resolve(data);
    });
  });
  await cdp.send(tabId, "Page.startScreencast", { format, ...(format === "jpeg" ? { quality: Number(params.quality ?? 80) } : {}), everyNthFrame: 1 });
  try {
    const data = await frame;
    return { data };
  } catch (error) {
    // The AI gets this error and retries; nothing for the person to do.
    console.log("[bb-v6 pipe] screenshot frame failed", tabId, error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    void cdp.send(tabId, "Page.stopScreencast").catch(() => undefined);
  }
}

async function run(channelId: string, entry: Channel, method: string, params: unknown[]): Promise<unknown> {
  switch (method) {
    case "chrome.debugger.attach": {
      await refuseIfStopped(entry.workspace);
      const tabId = await owned(entry, (params[0] as { tabId?: unknown })?.tabId);
      await cdp.ensureAttached(tabId);
      entry.attached.add(tabId);
      return {};
    }
    case "chrome.debugger.detach": {
      const tabId = await owned(entry, (params[0] as { tabId?: unknown })?.tabId);
      entry.attached.delete(tabId);
      return {};
    }
    case "chrome.debugger.sendCommand": {
      const target = params[0] as { tabId?: unknown; sessionId?: string };
      const tabId = await owned(entry, target?.tabId);
      if (!entry.attached.has(tabId)) throw new Error(`tab ${tabId} is not attached`);
      const cdpMethod = String(params[1]);
      const cdpParams = (params[2] ?? {}) as Record<string, unknown>;
      if (cdpMethod.startsWith("Input.")) {
        // Marked before it is sent: a page opens the new tab while Chrome is still answering the input.
        const mark = noteAiInput(tabId);
        try { return await cdp.sendInput(tabId, cdpMethod, cdpParams, { sessionId: target.sessionId, draw: drawFrame }) ?? {}; }
        catch (error) { forgetAiInput(tabId, mark); throw error; }   // Chrome refused it: it reached no page
      }
      if (cdpMethod === "Page.startScreencast" && !target.sessionId) entry.screencasts.add(tabId);
      if (cdpMethod === "Page.stopScreencast" && !target.sessionId) entry.screencasts.delete(tabId);
      if (cdpMethod === "Page.captureScreenshot" && !target.sessionId) return await captureScreenshot(tabId, cdpParams);
      return await cdp.send(tabId, cdpMethod, cdpParams, target.sessionId) ?? {};
    }
    case "chrome.tabs.create": {
      await refuseIfStopped(entry.workspace);
      const url = (params[0] as { url?: string } | undefined)?.url;
      const tab = await createControlledTab(url || "about:blank", entry.workspace);
      entry.known.add(tab.id!);
      return tabForWire(tab);
    }
    case "chrome.tabs.remove": {
      const ids = [params[0]].flat();
      for (const id of ids) await owned(entry, id);
      await removeAiTabs(ids as number[]);
      return {};
    }
  }
  throw new Error(`Unknown method: ${method}`);
}

export async function handlePipeCommand(frame: PipeCommand): Promise<void> {
  const entry = channels.get(frame.channel);
  const response: PipeResponse = { type: "pipe_response", channel: frame.channel, id: frame.id };
  try {
    if (!entry) throw new Error("this Chrome work space was closed; reconnect");
    const refused = refusal();
    if (refused) throw new Error(refused);
    response.result = await run(frame.channel, entry, frame.method, Array.isArray(frame.params) ? frame.params : []);
  } catch (error) {
    response.error = error instanceof Error ? error.message : String(error);
  }
  // A channel belongs to the socket it was opened on. If it was closed meanwhile (socket gone, engine
  // left) this answer is retired work: it must not be written to whatever socket exists now.
  if (channels.get(frame.channel) !== entry) return;
  send(response);
}
