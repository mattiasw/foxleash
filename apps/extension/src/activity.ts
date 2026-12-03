import {
  type ActivityEntry,
  type ActivityRow,
  jsonText,
  sessionFilter,
  watchActivity,
} from "./activity-rows.ts";
import type { BrowserApi, Timers } from "./browser-api.ts";
import { announce, element } from "./page-ui.ts";

declare const browser: {
  runtime: Pick<BrowserApi["runtime"], "sendMessage">;
  storage: Pick<BrowserApi["storage"], "session" | "onChanged">;
};

// Wrapped: Firefox's setTimeout throws when called on anything but the window.
const timers: Timers<ReturnType<typeof setTimeout>> = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (handle) => clearTimeout(handle),
};

const PAGE = "activity page";
const heading = element("heading", PAGE);
const status = element("status", PAGE);
const empty = element("empty", PAGE);
const list = element("entries", PAGE);
const save = element("save", PAGE);
const clear = element("clear", PAGE);
const question = element("clear-confirm", PAGE);
const keep = element("clear-no", PAGE);
const filter = sessionFilter(location.search);
// By row key, the element listed for it.
const items = new Map<string, HTMLLIElement>();
// The entries listed, oldest first: what Save as JSON writes.
let listed: readonly ActivityEntry[] = [];

if (filter !== undefined) {
  heading.textContent = `Activity of session ${filter}`;
  document.title = `Foxleash activity of session ${filter}`;
  element("filter-text", PAGE).textContent = `This page shows only session ${filter}.`;
  element("filter", PAGE).hidden = false;
}
// Keys typed as the tab was selected then reach nothing that acts.
heading.focus();
save.addEventListener("click", saveFile);
clear.addEventListener("click", askToClear);
element("clear-yes", PAGE).addEventListener("click", clearLog);
keep.addEventListener("click", closeQuestion);
// Clear moves focus to Keep the log, where a held Enter would go on to act.
keep.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && event.repeat) event.preventDefault();
});
watchActivity({
  browser,
  timers,
  filter,
  render,
  announce: (text) => announce(status, text),
});

/** Adds and removes only the rows that changed, so a screen reader keeps its place. */
function render(rows: readonly ActivityRow[], shown: readonly ActivityEntry[]): void {
  listed = shown;
  const keys = new Set(rows.map((row) => row.key));
  for (const [key, item] of items) {
    if (keys.has(key)) continue;
    item.remove();
    items.delete(key);
  }
  let previous: HTMLLIElement | undefined;
  for (const row of rows) {
    let item = items.get(row.key);
    if (item === undefined) {
      item = itemOf(row);
      items.set(row.key, item);
    }
    if (previous === undefined) {
      if (list.firstElementChild !== item) list.prepend(item);
    } else if (previous.nextElementSibling !== item) {
      previous.after(item);
    }
    previous = item;
  }
  empty.hidden = rows.length > 0;
}

/** Text only: an element's name and an address come from pages, and are never parsed as markup. */
function itemOf(row: ActivityRow): HTMLLIElement {
  const item = document.createElement("li");
  const time = document.createElement("time");
  const at = new Date(row.time);
  time.dateTime = at.toISOString();
  time.textContent = at.toLocaleString();
  const text = document.createElement("span");
  text.textContent = row.text;
  item.append(time, text);
  return item;
}

function saveFile(): void {
  const entries = listed;
  const url = URL.createObjectURL(new Blob([jsonText(entries)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `foxleash-activity-${localDate(new Date())}.json`;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  announce(
    status,
    entries.length === 1
      ? "Saved 1 entry as a file."
      : `Saved ${entries.length} entries as a file.`,
  );
}

/** The date as YYYY-MM-DD, in local time. */
function localDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function askToClear(): void {
  question.hidden = false;
  // The safe choice: a held Enter from Clear keeps the log.
  keep.focus();
}

function closeQuestion(): void {
  question.hidden = true;
  clear.focus();
}

function clearLog(): void {
  closeQuestion();
  browser.runtime.sendMessage({ type: "activity_clear" }).then(
    (reply) =>
      announce(
        status,
        reply === true ? "Cleared the activity log." : "Could not clear the activity log.",
      ),
    () => announce(status, "Could not clear the activity log."),
  );
}
