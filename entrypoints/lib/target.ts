/**
 * DCCB Browser Bridge — the AI's tabs (6.2.0).
 *
 * The AI works in tabs it opened itself (background tabs at the end of a normal window, grouped only
 * when the HOME opts in) and in the pages those tabs open. Which tab belongs to which work space is
 * kept for this browser session; the engine is offered only those tabs. When the AI says it is done
 * (`close`), they all close.
 */
import { connectionKey, snapshot } from "./v8-auth";

export const LAST_WORKSPACE_KEY = "v8LastWorkspace";
const DEFAULT_WORKSPACE = "default";
const currentTargets = new Map<string, number | null>();
let lastWorkspace = DEFAULT_WORKSPACE;
let aiTabGroupingEnabled = false;

/** Set by the HOME relay; missing settings keep 6.0.0's ungrouped behavior. */
export function setAiTabGroupingEnabled(enabled: boolean): void {
  aiTabGroupingEnabled = enabled;
}

export function normalizeWorkspace(value?: unknown): string {
  if (value === undefined) return DEFAULT_WORKSPACE;
  if (typeof value === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(value)) return value;
  throw new Error("workspace는 1~40자 [A-Za-z0-9_-]");
}

/** Tab → work space, for this browser session (tab ids do not outlive it). */
const OWNERS_KEY = "v8TabWorkspaces";
let owners: Record<string, string> | null = null;
let ownerQueue: Promise<void> = Promise.resolve();
async function loadOwners(): Promise<Record<string, string>> {
  owners ??= ((await chrome.storage.session.get(OWNERS_KEY))[OWNERS_KEY] as Record<string, string> | undefined) ?? {};
  return owners;
}
function setOwner(tabId: number, workspace: string | null): Promise<void> {
  const task = ownerQueue.then(async () => {
    const current = await loadOwners();
    if (workspace === null) delete current[tabId];
    else current[tabId] = workspace;
    await chrome.storage.session.set({ [OWNERS_KEY]: current });
  });
  ownerQueue = task.catch(() => {});
  return task;
}
/** The work space a tab was opened for, or null for the person's own tabs. */
export async function ownerOf(tabId: number): Promise<string | null> {
  return (await loadOwners())[tabId] ?? null;
}

/** Close AI tabs on the AI's behalf (the engine's tab close, `close`). */
export async function removeAiTabs(tabIds: number[]): Promise<void> {
  await chrome.tabs.remove(tabIds);
}
/** 6.0.0-6.1.0 kept the AI tabs the person had looked at, and work spaces the person stopped, under these keys; 6.2.0 keeps neither. */
const RETIRED_SESSION_KEYS = ["v8SeenAiTabs", "v8PersonStoppedWorkspaces"];
/** A closed AI tab leaves its work space. */
export function installTabWatch(): void {
  void Promise.resolve().then(() => chrome.storage.session.remove(RETIRED_SESSION_KEYS)).catch(() => undefined);
  chrome.tabs.onRemoved.addListener(tabId => void ownerOf(tabId).then(workspace => { if (workspace !== null) return setOwner(tabId, null); }));
}

/** Every open tab the AI opened, with its work space. */
export async function listAiTabs(): Promise<{ tab: chrome.tabs.Tab; workspace: string }[]> {
  const current = await loadOwners();
  const tabs = await chrome.tabs.query({});
  return tabs.flatMap(tab => tab.id !== undefined && current[tab.id] ? [{ tab, workspace: current[tab.id] }] : []);
}

/** The work space's tabs. */
export async function listDccbTabs(workspace?: unknown): Promise<chrome.tabs.Tab[]> {
  const workspaceName = normalizeWorkspace(workspace);
  return (await listAiTabs()).filter(entry => entry.workspace === workspaceName).map(entry => entry.tab);
}

/** Is `tabId` one the AI opened for this work space? */
export async function isControlledTab(tabId: number, workspace?: unknown): Promise<boolean> {
  return await ownerOf(tabId) === normalizeWorkspace(workspace)
    && Boolean(await chrome.tabs.get(tabId).catch(() => undefined));
}

/**
 * Open a background tab for the work space: next to its other tabs if it has any, else at the end
 * of the last focused normal window. One queue, so two engines never race for a window.
 */
let creationQueue: Promise<unknown> = Promise.resolve();
/**
 * Switching Browser Bridge off retires every tab operation that started before it: `stopAiWork` bumps
 * the generation and marks AI work stopped (until `resumeAiWork`). A tab whose creation or adoption
 * finishes under a retired generation, or while stopped, is closed instead of kept, however late it
 * completes (a slow Chrome can finish after the shutdown's sweeps).
 */
let switchGeneration = 0;
let aiWorkStopped = false;
export function stopAiWork(): void { switchGeneration++; aiWorkStopped = true; }
export function resumeAiWork(): void { aiWorkStopped = false; }
function retired(generation: number): boolean { return aiWorkStopped || generation !== switchGeneration; }
export function createControlledTab(url?: string, workspace?: unknown): Promise<chrome.tabs.Tab> {
  const workspaceName = normalizeWorkspace(workspace);
  const generation = switchGeneration;
  const task = creationQueue.then(async () => {
    if (retired(generation)) throw new Error("Browser Bridge was switched off");
    const tab = await createClientTab(url, workspaceName);
    if (retired(generation)) {
      await removeAiTabs([tab.id!]).catch(() => undefined);
      throw new Error("Browser Bridge was switched off");
    }
    return tab;
  });
  creationQueue = task.catch(() => {});
  return task;
}
async function createClientTab(url: string | undefined, workspace: string): Promise<chrome.tabs.Tab> {
  const sibling = (await listDccbTabs(workspace))[0];
  const window = sibling ? undefined : await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined);
  const windowId = sibling?.windowId ?? (window?.type === "normal" ? window.id : undefined);
  let tab: chrome.tabs.Tab;
  if (windowId !== undefined) {
    tab = await chrome.tabs.create({ active: false, windowId, ...(url ? { url } : {}) });
  } else {
    // No browser window is open (Chrome running in the background): open one without taking focus.
    const created = await chrome.windows.create({ focused: false, ...(url ? { url } : {}) });
    tab = created.tabs![0];
  }
  await setOwner(tab.id!, workspace);
  if (aiTabGroupingEnabled) await addToAiTabGroup(tab.id!);
  setTargetTab(tab.id!, workspace);
  return tab;
}

let groupingQueue: Promise<void> = Promise.resolve();
function addToAiTabGroup(tabId: number): Promise<void> {
  const task = groupingQueue.then(() => addTabToAiGroup(tabId));
  groupingQueue = task.catch(() => {});
  return task;
}

async function addTabToAiGroup(tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId);
  if (tab.windowId === undefined) return;
  const title = `AI · ${snapshot().deviceName}`;
  const [existing] = (await chrome.tabGroups.query({ windowId: tab.windowId }))
    .filter(group => group.title === title);
  try {
    if (existing) {
      await chrome.tabs.group({ tabIds: tabId, groupId: existing.id });
    } else {
      const groupId = await chrome.tabs.group({ tabIds: tabId });
      const colors = ["blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"] as const;
      const colorIndex = Array.from(connectionKey()).reduce((sum, character) => sum + character.charCodeAt(0), 0) % colors.length;
      await chrome.tabGroups.update(groupId, { title, color: colors[colorIndex]!, collapsed: false });
    }
  } catch (error) {
    log("group add failed:", error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/** The AI tab the popup shows: the last work space's working tab, else any AI tab. */
export async function popupTarget(): Promise<chrome.tabs.Tab | null> {
  const workspace = getLastWorkspace();
  const tabs = await listDccbTabs(workspace);
  const working = getTargetTab(workspace);
  return tabs.find(tab => tab.id === working) ?? tabs[0] ?? (await listAiTabs())[0]?.tab ?? null;
}

/** The popup's card: bring that AI tab forward (the person asked). */
export async function focusPopupTarget(): Promise<boolean> {
  const tab = await popupTarget();
  if (tab?.id === undefined) return false;
  const window = await chrome.windows.get(tab.windowId);
  await chrome.windows.update(tab.windowId, { focused: true, ...(window.state === "minimized" ? { state: "normal" as const } : {}) });
  await chrome.tabs.update(tab.id, { active: true });
  return true;
}

/**
 * Before 6.0.0 the AI's tabs sat in an "AI · <device>" tab group kept alive by an idle tab. On every
 * start, close such idle tabs and ungroup what is left of those groups, so nothing new reaches
 * Chrome's saved-groups bar. Only 1.2.x leaves either behind, so this finds nothing afterwards, and
 * it also covers going back to 1.2.x and up again. Labels Chrome already saved there stay (no API
 * removes them).
 */
const RETIRED_KEYS = ["v8ClientGroups", "v8ClientWindows", "v8DedicatedWindow", "v8BrowserBridgeHandoff", "v8BrowserBridgeHandoffMessage", "v8BrowserBridgeActivity"];
export async function migrateFromTabGroups(): Promise<void> {
  const stored = await chrome.storage.local.get(["v8ClientGroups"]);
  const idlePage = chrome.runtime.getURL("/idle.html");
  const tabs = await chrome.tabs.query({});
  const groups = new Set<number>(Object.values((stored.v8ClientGroups ?? {}) as Record<string, unknown>).filter((id): id is number => typeof id === "number"));
  for (const tab of tabs) if (tab.url === idlePage && tab.groupId !== undefined && tab.groupId >= 0) groups.add(tab.groupId);
  const idle = tabs.filter(tab => tab.url === idlePage).map(tab => tab.id!).filter(id => id !== undefined);
  const grouped = tabs.filter(tab => tab.id !== undefined && tab.groupId !== undefined && groups.has(tab.groupId) && !idle.includes(tab.id)).map(tab => tab.id!);
  if (grouped.length) await chrome.tabs.ungroup(grouped).catch(error => log("ungroup failed", String(error)));
  if (idle.length) await chrome.tabs.remove(idle).catch(error => log("idle tab close failed", String(error)));
  await chrome.storage.local.remove([...RETIRED_KEYS, "v8Migrated600"]);
  if (grouped.length || idle.length) log("left the tab group behind", { ungrouped: grouped.length, idleClosed: idle.length });
}

function log(...args: unknown[]): void {
  console.log("[bb target]", ...args);
}

/** Set the work space's working tab. */
export function setTargetTab(tabId: number, workspace?: unknown): void {
  const workspaceName = normalizeWorkspace(workspace);
  currentTargets.set(workspaceName, tabId);
  setLastWorkspace(workspaceName);
}

/** The work space's working tab id, or null if none is set yet. */
export function getTargetTab(workspace?: unknown): number | null {
  return currentTargets.get(normalizeWorkspace(workspace)) ?? null;
}

export function setLastWorkspace(workspace: unknown): void {
  const next = normalizeWorkspace(workspace);
  if (lastWorkspace === next) return;
  lastWorkspace = next;
  void chrome.storage.local.set({ [LAST_WORKSPACE_KEY]: lastWorkspace });
}

export function getLastWorkspace(): string {
  return lastWorkspace;
}

/** Clear the working tab if `tabId` matches it (called on tab-removed/detach). */
export function clearTargetTabIfMatches(tabId: number, workspace?: unknown): void {
  for (const [key, currentTargetTabId] of currentTargets) {
    if (currentTargetTabId === tabId && (workspace === undefined || key === normalizeWorkspace(workspace))) currentTargets.set(key, null);
  }
}

/** The tab in front of each window, and the one that was there before it. */
const fronts = new Map<number, { now: number; before?: number }>();
/** Tabs an AI tab's page has just opened, with the tab that opened them, until Chrome has put them in front once. */
const justOpened = new Map<number, number>();
/** Chrome puts a new tab in front within milliseconds of making it; later, it is the person who does. */
const JUST_OPENED_MS = 500;

/**
 * A page an AI tab opened was put in front of what the person was reading: their tab comes back to the front. Chrome says that the
 * tab was opened and that it is in front in either order, so both call this. A person who was on the AI's own page stays with it.
 */
function keepBehind(tabId: number): void {
  const source = justOpened.get(tabId);
  const front = [...fronts.values()].find(one => one.now === tabId);
  if (source === undefined || front?.before === undefined) return;
  justOpened.delete(tabId);
  if (front.before === source) return;
  front.now = front.before;   // at once: a second tab opened before Chrome says so goes behind the same one
  void chrome.tabs.update(front.now, { active: true }).catch(error => log("the tab in front could not be put back:", String(error)));
}

function watchFronts(): void {
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    fronts.set(windowId, { now: tabId, before: fronts.get(windowId)?.now });
    keepBehind(tabId);
  });
  chrome.windows.onRemoved.addListener(windowId => { fronts.delete(windowId); });
  void chrome.tabs.query({ active: true }).then(tabs => {
    for (const tab of tabs) if (tab.id !== undefined && !fronts.has(tab.windowId)) fronts.set(tab.windowId, { now: tab.id });
  }).catch(() => undefined);
}

let newTabAdopterInstalled = false;

/**
 * A page an AI tab opens (target=_blank, window.open) is an AI tab of the same work space, confirmed
 * by webNavigation's sourceTabId, closes with the others, and stays behind the person's tab (`keepBehind`).
 */
export function installNewTabAdopter(): void {
  if (newTabAdopterInstalled) return;
  newTabAdopterInstalled = true;
  watchFronts();
  chrome.tabs.onReplaced.addListener((added, removed) => {
    for (const front of fronts.values()) {
      if (front.now === removed) front.now = added;
      if (front.before === removed) front.before = added;
    }
    for (const [workspace, currentTargetTabId] of currentTargets) {
      if (currentTargetTabId === removed) setTargetTab(added, workspace);
    }
  });
  chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
    const work = adopt(details.tabId, details.sourceTabId).catch((error) => {
      log("adopting a page an AI tab opened failed:", error instanceof Error ? error.message : String(error));
    });
    adoptions.add(work);
    void work.finally(() => adoptions.delete(work));
  });
}

/** Child tabs being adopted right now; switching off waits for them (and closes them, see `stopAiWork`). */
const adoptions = new Set<Promise<unknown>>();
export function pendingAdoptions(): Promise<unknown>[] { return [...adoptions]; }

async function adopt(tabId: number, sourceTabId: number): Promise<void> {
  const generation = switchGeneration;
  const workspace = await ownerOf(sourceTabId);
  if (workspace === null) return;   // a page of the person's own tab opened it
  if (retired(generation)) { await removeAiTabs([tabId]).catch(() => undefined); return; }
  justOpened.set(tabId, sourceTabId);
  setTimeout(() => justOpened.delete(tabId), JUST_OPENED_MS);
  keepBehind(tabId);
  await setOwner(tabId, workspace);
  if (retired(generation)) { await removeAiTabs([tabId]).catch(() => undefined); return; }
  if (aiTabGroupingEnabled) await addToAiTabGroup(tabId);
  log("adopted a page an AI tab opened", { tabId, sourceTabId, workspace });
}
