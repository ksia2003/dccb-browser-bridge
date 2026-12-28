import type { DoorAnswer, DoorView } from "../lib/door";

/** The window came up by itself, maybe under a click or a key meant for something else: its buttons do nothing for this long. */
const SETTLE_MS = 700;

const byId = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const buttons = (["once", "always", "no"] as const).map(how => [how, byId<HTMLButtonElement>(how)] as const);
let asked: string | null = null;

function render(door: DoorView): void {
  const question = door.questions[0];
  if (!question) return;   // the worker closes this window
  byId("channel").textContent = question.name || (question.id ? question.id : "채널 밖에서 도는 일");
  byId("site-row").hidden = !question.site;
  byId("site").textContent = question.site ?? "";
  byId("always-title").textContent = question.id ? "이 채널은 계속 허락" : "계속 허락";
  byId("more").hidden = door.questions.length < 2;
  byId("more").textContent = `기다리는 채널이 ${door.questions.length - 1}개 더 있어요`;
  if (question.id === asked) return;
  asked = question.id;
  for (const [, button] of buttons) button.disabled = true;
  setTimeout(() => { for (const [, button] of buttons) button.disabled = false; }, SETTLE_MS);
}

for (const [how, button] of buttons) button.addEventListener("click", () => {
  if (asked === null) return;
  for (const [, one] of buttons) one.disabled = true;
  void chrome.runtime.sendMessage({ type: "answerDoor", channel: asked, answer: how satisfies DoorAnswer });
});
chrome.runtime.onMessage.addListener((message: { type?: string; snapshot?: { door: DoorView } }) => { if (message.type === "stateUpdate" && message.snapshot) render(message.snapshot.door); });
void chrome.runtime.sendMessage({ type: "getState" }).then((snapshot: { door: DoorView }) => render(snapshot.door));
