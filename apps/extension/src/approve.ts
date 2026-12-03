import { siteQuestionTitle } from "@foxleash/protocol";
import type { BrowserApi, Port, Timers } from "./browser-api.ts";
import { announce, armButtons, element, fieldsOf, REFOCUS } from "./page-ui.ts";
import { watchWebsiteAccess } from "./website-access.ts";

declare const browser: {
  runtime: { connect(connectInfo: { name: string }): Port };
  permissions: Pick<BrowserApi["permissions"], "contains" | "request" | "onAdded" | "onRemoved">;
};

type Answer = "once" | "always" | "no";
type State = "waiting" | "prompt" | "saving" | "done" | "ended";

const MAX_URL_LENGTH = 500;
const UNARMED = "The buttons respond a moment after this window is focused.";

// Wrapped: Firefox's setTimeout throws when called on anything but the window.
const timers: Timers<ReturnType<typeof setTimeout>> = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (handle) => clearTimeout(handle),
};

const PAGE = "prompt page";
const heading = element("heading", PAGE);
const target = element("target", PAGE);
const also = element("also", PAGE);
const credentials = element("credentials", PAGE);
const answers = element("answers", PAGE);
const status = element("status", PAGE);
const after = element("after", PAGE);
const back = element("back", PAGE);
const close = element("close", PAGE);
const websiteAccess = element("website-access", PAGE);
const websiteAccessGive = element("website-access-give", PAGE);
const websiteAccessStatus = element("website-access-status", PAGE);
const buttons = [...answers.querySelectorAll<HTMLButtonElement>("button[data-answer]")];
const readOnlyFound = element("read-only", PAGE);
if (!(readOnlyFound instanceof HTMLInputElement)) {
  throw new Error(`The ${PAGE}'s #read-only is not an input.`);
}
const readOnlyBox: HTMLInputElement = readOnlyFound;
const readOnlyFoundLabel = readOnlyBox.closest("label");
if (readOnlyFoundLabel === null) throw new Error(`The ${PAGE}'s #read-only has no label.`);
const readOnlyLabel: HTMLLabelElement = readOnlyFoundLabel;
let state: State = "waiting";
let port: Port | undefined;
// True while Firefox's prompt for the access is open: keys meant for it must not answer.
let accessRequested = false;
const { renderButtons, watch, rearm } = armButtons({
  buttons,
  timers,
  asking: () => state === "prompt" && !accessRequested,
  onAnswer,
  onUnarmed: (reason) => announce(status, reason === "refocus" ? REFOCUS : UNARMED),
  rest: () => heading,
});
watchWebsiteAccess({
  elements: {
    warning: websiteAccess,
    button: websiteAccessGive,
    steps: element("website-access-steps", PAGE),
  },
  browser,
  announce: (text) => announce(websiteAccessStatus, text),
  // The warning sits above the answers: whatever it changes moves them (ADR 0057).
  beforeChange: (hiding) => {
    rearm();
    if (hiding && websiteAccess.contains(document.activeElement)) websiteAccessStatus.focus();
  },
  onRequest: (pending) => {
    accessRequested = pending;
    // A Tab path built while the prompt was open must not carry over.
    rearm();
    renderButtons();
  },
});

// The box changes what the buttons grant: a click aimed before the change must not answer.
readOnlyBox.addEventListener("change", rearm);
back.addEventListener("click", () => history.back());

const id = new URLSearchParams(location.search).get("id");
if (id === null) end();
else connect(id);

function onAnswer(button: HTMLButtonElement): void {
  const answer = button.dataset.answer;
  if (!isAnswer(answer)) return;
  const readOnly = readOnlyBox.checked;
  state = "saving";
  readOnlyBox.disabled = true;
  renderButtons();
  announce(status, "Saving");
  try {
    port?.postMessage({ type: "answer", answer, readOnly });
  } catch {
    end();
  }
}

function connect(promptId: string): void {
  const opened = browser.runtime.connect({ name: "approve" });
  port = opened;
  opened.onMessage.addListener(receive);
  opened.onDisconnect.addListener(() => end());
  opened.postMessage({ type: "ready", id: promptId });
}

function receive(received: unknown): void {
  const fields = fieldsOf(received);
  if (fields === undefined) return;
  if (fields.type === "prompt" && typeof fields.site === "string") {
    if (state === "waiting" && typeof fields.url === "string") {
      ask(fields.site, fields.url, typeof fields.also === "string" ? fields.also : undefined);
    }
  } else if (fields.type === "error") {
    if (state !== "saving") return;
    state = "prompt";
    readOnlyBox.disabled = false;
    renderButtons();
    // Asking again: the second before arming counts from now.
    rearm();
    announce(status, "Firefox could not save the answer. Try again.");
  } else if (fields.type === "done") {
    const { answer, readOnly, loadsHere, late } = fields;
    if (
      isAnswer(answer) &&
      typeof readOnly === "boolean" &&
      typeof loadsHere === "boolean" &&
      typeof late === "boolean"
    ) {
      done(answer, readOnly, loadsHere, late);
    }
  } else if (fields.type === "ended") {
    end();
  }
}

function ask(site: string, url: string, alsoSite: string | undefined): void {
  const question = siteQuestionTitle(site);
  document.title = question;
  heading.textContent = question;
  const shown = displayedUrl(url);
  target.textContent = shown.text;
  credentials.hidden = !shown.credentials;
  // Laid out before the buttons arm: nothing may move them afterwards (ADR 0057).
  if (alsoSite !== undefined) {
    also.textContent = `Allowing ${site} also allows ${alsoSite}, the secure version of the same site, for reading only too if you tick the box below. If ${alsoSite} is already allowed, it keeps its setting, and if that is for this agent session only, Always allow also allows it always, for reading only if you tick the box or the session may only read it.`;
    also.hidden = false;
    for (const button of buttons) {
      const allows = button.dataset.answer === "once" || button.dataset.answer === "always";
      if (allows) button.setAttribute("aria-describedby", "also");
    }
  }
  state = "prompt";
  renderButtons();
  heading.focus();
  // From now on, so the second before arming counts from when the question can be read.
  watch();
}

/** The URL without a user name or password, which could make another site look like the one asked for. */
function displayedUrl(url: string): { text: string; credentials: boolean } {
  const parsed = URL.parse(url);
  let text = url;
  let hasCredentials = false;
  if (parsed !== null) {
    hasCredentials = parsed.username !== "" || parsed.password !== "";
    parsed.username = "";
    parsed.password = "";
    text = parsed.href;
  }
  if (text.length > MAX_URL_LENGTH) text = `${text.slice(0, MAX_URL_LENGTH)}…`;
  return { text, credentials: hasCredentials };
}

function done(answer: Answer, readOnly: boolean, loadsHere: boolean, late: boolean): void {
  if (state === "done" || state === "ended") return;
  state = "done";
  readOnlyLabel.remove();
  answers.remove();
  const loading = answer !== "no" && loadsHere;
  let text: string;
  if (answer === "no") {
    text = late ? "Not allowed." : "Not allowed. The agent was told.";
  } else if (loading) {
    text = readOnly
      ? "Allowed for reading only. The agent is loading the page."
      : "Allowed. The agent is loading the page.";
  } else {
    text = answer === "once" ? "Allowed for this session" : "Allowed always";
    text += readOnly ? ", for reading only." : ".";
    if (late) text += " Ask the agent to try again.";
  }
  if (!loading) showAfter();
  status.focus();
  announce(status, text);
}

function showAfter(): void {
  after.hidden = false;
  if (history.length > 1) back.hidden = false;
  else close.hidden = false;
}

function end(): void {
  if (state === "done" || state === "ended") return;
  state = "ended";
  readOnlyLabel.remove();
  answers.remove();
  status.focus();
  announce(status, "This request has ended. Ask the agent to try again.");
}

function isAnswer(value: unknown): value is Answer {
  return value === "once" || value === "always" || value === "no";
}
