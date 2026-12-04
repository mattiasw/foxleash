import type { BrowserApi, Port, Timers } from "./browser-api.ts";
import { announce, armButtons, element, fieldsOf, REFOCUS } from "./page-ui.ts";
import { watchWebsiteAccess } from "./website-access.ts";

declare const browser: {
  runtime: { connect(connectInfo: { name: string }): Port };
  permissions: Pick<BrowserApi["permissions"], "contains" | "request" | "onAdded" | "onRemoved">;
};

type Answer = "allow" | "no";
type SiteState = "allowed" | "read_only" | "blocked" | "refused" | "askable";
type State = "waiting" | "asking" | "answering" | "done" | "ended";
/**
 * A site as the page lists it; `also` is the https site allowing it also allows, `upgrade`
 * marks a site allowed for reading only that the page asks to allow acting on, and `ticked` an
 * asked site whose Read only box the agent asked to start ticked.
 */
type ShownSite = { site: string; state: SiteState; also?: string; upgrade?: true; ticked?: true };

const PAGE = "run page";
const REQUEST_INTRO =
  "The agent asks to use these sites for its task. Only the addresses come from the agent.";
const REQUEST_HINTED_INTRO =
  "The agent asks to use these sites for its task. Only the addresses, and which Read only boxes start ticked, come from the agent.";
const UNARMED = "The buttons respond a moment after this window is focused.";
const WORDS: Record<SiteState, string> = {
  askable: "will be allowed for this session",
  allowed: "already allowed",
  read_only: "already allowed for reading only",
  blocked: "blocked by your blocklist, stays blocked",
  refused: "refused earlier in this session, stays refused",
};
const UPGRADE_WORDS =
  "allowed for reading only; allowing lets the agent click, type, fill in forms and upload files there";

// Wrapped: Firefox's setTimeout throws when called on anything but the window.
const timers: Timers<ReturnType<typeof setTimeout>> = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (handle) => clearTimeout(handle),
};

const heading = element("heading", PAGE);
const recipe = element("recipe", PAGE);
const sites = element("sites", PAGE);
const answers = element("answers", PAGE);
const status = element("status", PAGE);
const after = element("after", PAGE);
const websiteAccess = element("website-access", PAGE);
const websiteAccessGive = element("website-access-give", PAGE);
const websiteAccessStatus = element("website-access-status", PAGE);
const buttons = [...answers.querySelectorAll<HTMLButtonElement>("button[data-answer]")];
/** Each asked site's Read only box. */
const boxes: { site: string; box: HTMLInputElement }[] = [];
let state: State = "waiting";
let port: Port | undefined;
// True while Firefox's prompt for the access is open: keys meant for it must not answer.
let accessRequested = false;
const { renderButtons, watch, rearm } = armButtons({
  buttons,
  timers,
  asking: () => state === "asking" && !accessRequested,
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

const id = new URLSearchParams(location.search).get("id");
if (id === null) end();
else connect();

function onAnswer(button: HTMLButtonElement): void {
  const answer = button.dataset.answer;
  if (!isAnswer(answer)) return;
  const message =
    answer === "allow"
      ? {
          type: "answer",
          answer,
          readOnly: boxes.filter(({ box }) => box.checked).map(({ site }) => site),
        }
      : { type: "answer", answer };
  state = "answering";
  disableBoxes();
  renderButtons();
  send(message);
}

function disableBoxes(): void {
  for (const { box } of boxes) box.disabled = true;
}

function end(): void {
  if (state === "done" || state === "ended") return;
  state = "ended";
  disableBoxes();
  answers.remove();
  status.focus();
  announce(status, "This request has ended.");
}

function connect(): void {
  const opened = browser.runtime.connect({ name: "recipe" });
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
  if (message.type === "run") {
    const { name, description } = message;
    const shown = sitesOf(message.sites, false);
    if (
      state === "waiting" &&
      typeof name === "string" &&
      typeof description === "string" &&
      shown !== undefined
    ) {
      ask(`Recipe ${name}: ${description}`, shown);
    }
  } else if (message.type === "sites") {
    const shown = sitesOf(message.sites, true);
    if (state === "waiting" && shown !== undefined) {
      ask(
        shown.some(({ ticked }) => ticked === true) ? REQUEST_HINTED_INTRO : REQUEST_INTRO,
        shown,
      );
    }
  } else if (message.type === "done") {
    const { answer, late } = message;
    if ((isAnswer(answer) || answer === "kept") && typeof late === "boolean") done(answer, late);
  } else if (message.type === "ended") {
    end();
  }
}

function ask(intro: string, shown: ShownSite[]): void {
  recipe.textContent = intro;
  sites.replaceChildren(
    ...shown.map(({ site, state: siteState, also, upgrade, ticked }) => {
      const item = document.createElement("li");
      // In a span, so a long host wraps.
      const text = document.createElement("span");
      if (upgrade === true) text.textContent = `${site}: ${UPGRADE_WORDS}`;
      else {
        text.textContent =
          siteState === "askable" && also !== undefined
            ? `${site}: ${WORDS[siteState]}. Allowing it also allows ${also}, the secure version of the same site, with the same Read only choice.`
            : `${site}: ${WORDS[siteState]}`;
      }
      item.append(text);
      // On an upgrade row a ticked box keeps the site read only.
      if (siteState === "askable" || upgrade === true) {
        item.append(readOnlyBox(site, ticked === true));
      }
      return item;
    }),
  );
  state = "asking";
  renderButtons();
  heading.focus();
  // From now on, so the second before arming counts from when the sites can be read.
  watch();
}

/** An asked site's Read only box, in its label, recorded with its site. */
function readOnlyBox(site: string, ticked: boolean): HTMLLabelElement {
  const label = document.createElement("label");
  label.className = "check";
  const box = document.createElement("input");
  box.type = "checkbox";
  // Before layout and before the buttons arm; set by script, it fires no change.
  box.checked = ticked;
  box.setAttribute("aria-label", `Read only: ${site}`);
  box.setAttribute("aria-describedby", "read-only-hint");
  // The box changes what Allow grants: a click aimed before the change must not answer.
  box.addEventListener("change", rearm);
  label.append(box, " Read only");
  boxes.push({ site, box });
  return label;
}

function done(answer: Answer | "kept", late: boolean): void {
  if (state === "done" || state === "ended") return;
  state = "done";
  answers.remove();
  after.hidden = false;
  status.focus();
  let text: string;
  if (answer === "allow") {
    text = late
      ? "Allowed for this session. Ask the agent to try again."
      : "Allowed for this session. The agent is continuing.";
  } else if (answer === "kept") {
    text = late ? "Kept read only." : "Kept read only. The agent was told.";
  } else {
    text = late ? "Not allowed." : "Not allowed. The agent was told.";
  }
  announce(status, text);
}

/**
 * The sites with their states, or undefined when any entry is not one; `tickable` when an asked
 * site's box may start ticked, which only a request's page allows.
 */
function sitesOf(value: unknown, tickable: boolean): ShownSite[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const given: unknown[] = value;
  const entries: ShownSite[] = [];
  for (const entry of given) {
    const fields = fieldsOf(entry);
    if (fields === undefined || typeof fields.site !== "string" || !isSiteState(fields.state)) {
      return undefined;
    }
    const { site, state: siteState, also, upgrade, ticked } = fields;
    if (also !== undefined && typeof also !== "string") return undefined;
    if (upgrade !== undefined && (upgrade !== true || siteState !== "read_only")) return undefined;
    if (ticked !== undefined && (ticked !== true || siteState !== "askable" || !tickable)) {
      return undefined;
    }
    entries.push({
      site,
      state: siteState,
      ...(also === undefined ? {} : { also }),
      ...(upgrade === undefined ? {} : { upgrade }),
      ...(ticked === undefined ? {} : { ticked }),
    });
  }
  return entries;
}

function isAnswer(value: unknown): value is Answer {
  return value === "allow" || value === "no";
}

function isSiteState(value: unknown): value is SiteState {
  return (
    value === "allowed" ||
    value === "read_only" ||
    value === "blocked" ||
    value === "refused" ||
    value === "askable"
  );
}
