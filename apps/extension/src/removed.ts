import type { BrowserApi, Timers } from "./browser-api.ts";
import { announce, element } from "./page-ui.ts";
import type { RemovedRow } from "./removed-files.ts";
import {
  fromParts,
  keyOf,
  moreText,
  nameParts,
  type Part,
  stepsOf,
  tabParts,
  watchRemoved,
  whyText,
} from "./removed-rows.ts";

declare const browser: { runtime: Pick<BrowserApi["runtime"], "sendMessage"> };

// Wrapped: Firefox's setTimeout throws when called on anything but the window.
const timers: Timers<ReturnType<typeof setTimeout>> = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (handle) => clearTimeout(handle),
};

const PAGE = "removed files page";
const heading = element("heading", PAGE);
const status = element("status", PAGE);
const more = element("more", PAGE);
const empty = element("empty", PAGE);
const list = element("removals", PAGE);
// By row key, the element listed for it.
const items = new Map<string, HTMLLIElement>();

// Keys typed as the tab was selected then reach nothing that acts.
heading.focus();
watchRemoved({
  browser,
  page: document,
  timers,
  render,
  announce: (text) => announce(status, text),
});

/** Adds and removes only the rows that changed, so a screen reader keeps its place. */
function render(rows: readonly RemovedRow[], total: number): void {
  const keys = new Set(rows.map(keyOf));
  for (const [key, item] of items) {
    if (keys.has(key)) continue;
    item.remove();
    items.delete(key);
  }
  let previous: HTMLLIElement | undefined;
  for (const row of rows) {
    const key = keyOf(row);
    let item = items.get(key);
    if (item === undefined) {
      item = itemOf(row);
      items.set(key, item);
    }
    if (previous === undefined) {
      if (list.firstElementChild !== item) list.prepend(item);
    } else if (previous.nextElementSibling !== item) {
      previous.after(item);
    }
    previous = item;
  }
  const note = moreText(total, rows.length);
  more.textContent = note ?? "";
  more.hidden = note === undefined;
  empty.hidden = rows.length > 0;
}

function itemOf(row: RemovedRow): HTMLLIElement {
  const item = document.createElement("li");
  const name = document.createElement("h2");
  name.append(...nodesOf(nameParts(row)));
  const from = document.createElement("p");
  from.append(...nodesOf(fromParts(row)));
  const why = document.createElement("p");
  why.textContent = whyText(row);
  const tab = document.createElement("p");
  tab.append(...nodesOf(tabParts(row)));
  const steps = document.createElement("ul");
  for (const step of stepsOf(row)) {
    const each = document.createElement("li");
    each.textContent = step;
    steps.append(each);
  }
  item.append(name, from, why, tab, steps);
  return item;
}

/** Text nodes and elements only: untrusted text is never parsed as markup. */
function nodesOf(parts: readonly Part[]): Node[] {
  return parts.map((part) => {
    if (typeof part === "string") return document.createTextNode(part);
    if ("isolate" in part) {
      const isolated = document.createElement("bdi");
      isolated.textContent = part.isolate;
      return isolated;
    }
    const time = document.createElement("time");
    const at = new Date(part.time);
    time.dateTime = at.toISOString();
    time.textContent = at.toLocaleTimeString();
    return time;
  });
}
