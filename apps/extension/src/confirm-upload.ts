import type { Port, Timers } from "./browser-api.ts";
import { announce, armButtons, element, fieldsOf, REFOCUS } from "./page-ui.ts";

declare const browser: {
  runtime: { connect(connectInfo: { name: string }): Port };
};

type Answer = "upload" | "no";
type State = "waiting" | "asking" | "answering" | "done" | "ended";
type ShownFile = { name: string; size: string };

const PAGE = "upload question page";
const UNARMED = "The buttons respond a moment after this window is focused.";

// Wrapped: Firefox's setTimeout throws when called on anything but the window.
const timers: Timers<ReturnType<typeof setTimeout>> = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (handle) => clearTimeout(handle),
};

const heading = element("heading", PAGE);
const intro = element("intro", PAGE);
const site = element("site", PAGE);
const tab = element("tab", PAGE);
const files = element("files", PAGE);
const titleNote = element("title-note", PAGE);
const answers = element("answers", PAGE);
const status = element("status", PAGE);
const after = element("after", PAGE);
const buttons = [...answers.querySelectorAll<HTMLButtonElement>("button[data-answer]")];
let state: State = "waiting";
let port: Port | undefined;
const { renderButtons, watch } = armButtons({
  buttons,
  timers,
  asking: () => state === "asking",
  onAnswer,
  onUnarmed: (reason) => announce(status, reason === "refocus" ? REFOCUS : UNARMED),
  rest: () => heading,
});

const id = new URLSearchParams(location.search).get("id");
if (id === null) end();
else connect();

function onAnswer(button: HTMLButtonElement): void {
  const answer = button.dataset.answer;
  if (!isAnswer(answer)) return;
  state = "answering";
  renderButtons();
  send({ type: "answer", answer });
}

function end(): void {
  if (state === "done" || state === "ended") return;
  state = "ended";
  answers.remove();
  status.focus();
  announce(status, "This request has ended.");
}

function connect(): void {
  const opened = browser.runtime.connect({ name: "upload" });
  port = opened;
  opened.onMessage.addListener(receive);
  opened.onDisconnect.addListener(() => end());
  opened.postMessage({ type: "ready" });
}

function send(message: unknown): void {
  try {
    port?.postMessage(message);
  } catch {
    end();
  }
}

function receive(received: unknown): void {
  const message = fieldsOf(received);
  if (message === undefined) return;
  if (message.type === "ask") {
    const shown = filesOf(message.files);
    if (
      state === "waiting" &&
      typeof message.site === "string" &&
      typeof message.tab === "string" &&
      shown !== undefined
    ) {
      ask(message.site, message.tab, shown);
    }
  } else if (message.type === "done") {
    const { answer, late } = message;
    if (isAnswer(answer) && typeof late === "boolean") done(answer, late);
  } else if (message.type === "ended") {
    end();
  }
}

function ask(shownSite: string, title: string, shown: ShownFile[]): void {
  site.textContent = shownSite;
  tab.textContent = title;
  intro.hidden = false;
  titleNote.hidden = false;
  files.replaceChildren(
    ...shown.map(({ name, size }) => {
      const item = document.createElement("li");
      // In a span, so a long name wraps.
      const text = document.createElement("span");
      text.textContent = name;
      item.append(text, `, ${size}`);
      return item;
    }),
  );
  state = "asking";
  renderButtons();
  heading.focus();
  // From now on, so the second before arming counts from when the files can be read.
  watch();
}

function done(answer: Answer, late: boolean): void {
  if (state === "done" || state === "ended") return;
  state = "done";
  answers.remove();
  after.hidden = false;
  status.focus();
  let text: string;
  if (answer === "upload") {
    text = late
      ? "Upload allowed. If the agent does not continue, ask it to try again."
      : "Upload allowed. The agent is continuing.";
  } else {
    text = late ? "Not uploaded." : "Not uploaded. The agent was told.";
  }
  announce(status, text);
}

/** The files with their sizes, or undefined when any entry is not one. */
function filesOf(value: unknown): ShownFile[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const given: unknown[] = value;
  const entries: ShownFile[] = [];
  for (const entry of given) {
    const fields = fieldsOf(entry);
    if (
      fields === undefined ||
      typeof fields.name !== "string" ||
      typeof fields.size !== "string"
    ) {
      return undefined;
    }
    entries.push({ name: fields.name, size: fields.size });
  }
  return entries;
}

function isAnswer(value: unknown): value is Answer {
  return value === "upload" || value === "no";
}
