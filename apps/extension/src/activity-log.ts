import type { MethodName, RequestMessage } from "@foxleash/protocol";
import {
  ACTIVITY_KEY,
  type ActivityEntry,
  type CallEntry,
  ERROR_CODE,
  entriesOf,
  MAX_ACTIVITY_ENTRIES,
  MAX_ADDRESS_CHARS,
  MAX_TEXT_CHARS,
} from "./activity-rows.ts";
import type { BrowserApi, MessageSender, Timers } from "./browser-api.ts";
import { ToolError } from "./handlers.ts";
import { warn } from "./log.ts";
import { parseKey } from "./page-input.ts";
import { capText, ownField } from "./page-messages.ts";
import { clean, NAME_FROM_CONTENT_ROLES } from "./page-tree.ts";
import type { SessionGroups } from "./session-groups.ts";
import { ACTIVITY_LOG_KEY, activityLogOn, isRecord } from "./settings.ts";
import { siteOf } from "./site.ts";
import type { SiteAccess } from "./site-access.ts";

/** The extension page that lists the log, the only page that may clear it. */
export const ACTIVITY_PAGE = "activity.html";
/** The least time between two writes of the log; changes meanwhile go in one write. */
export const WRITE_DELAY_MS = 250;

/** Internal steps of upload_file, which the upload_file entry covers. */
const SKIPPED: ReadonlySet<MethodName> = new Set<MethodName>(["upload_chunk", "unremoved_files"]);
// The longest role and name act-settle.ts gives an acted element, its `…` included.
const MAX_ROLE_CHARS = 40;
const MAX_NAME_CHARS = 201;
// The typed text's shortest stretch that, found in an element's name, drops the name.
const ECHO_CHARS = 8;

/** The refusals, by error code: a fixed sentence each, never the error's message. */
const REFUSALS: ReadonlyMap<string, string> = new Map([
  ["site_refused", "you did not allow the site"],
  ["sites_refused", "you did not allow the sites"],
  ["recipe_refused", "you did not allow the recipe's sites"],
  ["recipe_prompt_refused", "Foxleash stopped asking in this session"],
  ["site_blocked", "the site is on the blocklist"],
  ["site_not_approved", "the site is not allowed in this session"],
  ["tab_not_in_group", "the tab is not one of the session's tabs"],
  ["session_stopped", "you stopped the session"],
  ["approval_closed", "the question was closed without an answer"],
  ["recipe_prompt_closed", "the question was closed without an answer"],
  ["approval_timeout", "the question was not answered in time"],
  ["close_declined", "you chose to keep the tab open"],
  ["file_refused", "a file from a site the session may not use was stopped"],
  ["redirect_unchecked", "a redirect went to an address Foxleash could not check"],
  ["site_access_withheld", "Firefox withholds Foxleash's access to websites"],
  ["cross_site_navigation", "the act would leave for a site the session may not use"],
  ["protected_get_form", "the form would put a protected field's value in the page's address"],
  ["site_read_only", "you allowed the site for reading only"],
  ["upload_refused", "you did not allow the upload"],
  ["upload_question_closed", "the question was closed without an answer"],
]);

type Describe = (params: Record<string, unknown>, result: unknown) => string;

/** When a call settled, and the log's version then. */
interface Settled {
  time: number;
  version: number;
}

/**
 * What each tool call did, from counts, choices among fixed values and the acted element's role
 * and name only: never typed text, field values, file names, addresses or other page text.
 */
const DESCRIPTIONS: Record<MethodName, Describe> = {
  tabs_list: () => "listed the tabs",
  tab_open: () => "opened a tab",
  navigate: (params) => {
    const action = ownField(params, "action");
    if (action === "back") return "went back";
    if (action === "forward") return "went forward";
    if (action === "reload") return "reloaded the page";
    return "opened an address";
  },
  tab_close: () => "closed a tab",
  tab_select: () => "selected a tab",
  wait_for: (params) => {
    if (ownField(params, "text") !== undefined) return "waited for text";
    if (ownField(params, "selector") !== undefined) return "waited for an element";
    if (ownField(params, "navigation") !== undefined) return "waited for a navigation";
    return "waited";
  },
  resize_window: () => "resized the window",
  read_page: (params) =>
    ["find", "role", "finds"].some((key) => ownField(params, key) !== undefined)
      ? "searched the page"
      : "read the page",
  get_page_text: () => "read the page's text",
  screenshot: () => "took a screenshot",
  unremoved_files: () => "checked for downloads Foxleash could not remove",
  upload_chunk: () => "sent part of a file",
  // Never the element: a drop zone can name the files dropped on it.
  upload_file: (params) => {
    const files = lengthOf(ownField(params, "files"));
    return files === undefined ? "uploaded files" : `uploaded ${counted(files, "file", "files")}`;
  },
  click: (params, result) => {
    const verb =
      ownField(params, "doubleClick") === true
        ? "double-clicked"
        : ownField(params, "button") === "right"
          ? "right-clicked"
          : "clicked";
    return withElement(verb, actedElement(result));
  },
  hover: (_params, result) => {
    const element = actedElement(result);
    return element === undefined ? "hovered" : `hovered over ${elementText(element)}`;
  },
  scroll: (params, result) => {
    const direction = ownField(params, "direction");
    if (
      direction === "up" ||
      direction === "down" ||
      direction === "left" ||
      direction === "right"
    ) {
      return `scrolled ${direction}`;
    }
    const element = actedElement(result);
    return element === undefined ? "scrolled" : `scrolled ${elementText(element)} into view`;
  },
  drag: (_params, result) => withElement("dragged", actedElement(result)),
  type: (params, result) => {
    const text = ownField(params, "text");
    if (typeof text !== "string") return "typed text";
    const typed = `typed ${counted([...text].length, "character", "characters")}`;
    const element = actedElement(result);
    if (element === undefined) return typed;
    const named =
      NAME_FROM_CONTENT_ROLES.has(element.role) || echoes(element.name, text)
        ? { role: element.role, name: "" }
        : element;
    return `${typed} into ${elementText(named)}`;
  },
  press_key: (params) => pressedKey(ownField(params, "key")),
  fill_form: (params) => {
    const fields = lengthOf(ownField(params, "fields"));
    return fields === undefined ? "filled a form" : `filled ${counted(fields, "field", "fields")}`;
  },
  read_console: () => "read the console",
  read_network: () => "read the network requests",
  download: () => "downloaded a file",
  recipe_propose: () => "proposed a recipe",
  recipe_list: () => "listed the recipes",
  recipe_get: () => "read a recipe",
  recipe_run: (_params, result) => `ran a recipe${answeredSites(result)}`,
  sites_request: (params, result) => {
    const sites = lengthOf(ownField(params, "sites"));
    const asked =
      sites === undefined ? "asked for sites" : `asked for ${counted(sites, "site", "sites")}`;
    return `${asked}${answeredSites(result)}`;
  },
  probe_input: () => "probed how the page takes input",
};

export interface ActivityLogDeps<Handle> {
  browser: Pick<BrowserApi, "storage" | "runtime" | "tabs">;
  access: Pick<SiteAccess, "number" | "running" | "onRunningChange" | "onStop" | "onAnswer">;
  groups: Pick<SessionGroups, "groupOf">;
  timers: Timers<Handle>;
  now: () => number;
}

export interface ActivityLog {
  /**
   * The handler, recording each call once it settled. It returns the handler's own promise, so
   * the caller gets the same result or error at the same time; recording never changes either.
   */
  wrap(
    handle: (request: RequestMessage) => Promise<unknown>,
  ): (request: RequestMessage) => Promise<unknown>;
  /** The entries kept, oldest first. */
  entries(): ActivityEntry[];
}

/**
 * The activity log: the entries live in memory, newest last, and are written to
 * `storage.session` at most every WRITE_DELAY_MS, one write at a time, never to `storage.local`.
 */
export function createActivityLog<Handle>({
  browser,
  access,
  groups,
  timers,
  now,
}: ActivityLogDeps<Handle>): ActivityLog {
  let entries: ActivityEntry[] = [];
  let on = true;
  // Bumped by every clear, a switch off included: a start read that settles after a bump, or a call
  // that settled before it, is older than the log, and is discarded.
  let version = 0;
  let settingChanged = false;
  // Set while a failed read leaves the setting unknown: the log is off, and each call reads again.
  let settingUnknown = false;
  let rereading = false;
  // Nothing is written before both start reads settled, so a partial log never overwrites one.
  let startReads = 2;
  let dirty = false;
  let writing = false;
  let timer: Handle | undefined;
  // Each running session's number, kept after `endSession` forgot it, for the end entry.
  const numbers = new Map<string, number>();

  const startVersion = version;
  browser.storage.session
    .get(ACTIVITY_KEY)
    .then(
      (items) => {
        if (version !== startVersion) return;
        entries = [...entriesOf(items[ACTIVITY_KEY]), ...entries].slice(-MAX_ACTIVITY_ENTRIES);
      },
      (error: unknown) => warn({ event: "activity_read_failed", error: String(error) }),
    )
    .then(startReadSettled);
  readSetting().then(startReadSettled);
  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !Object.hasOwn(changes, ACTIVITY_LOG_KEY)) return;
    settingChanged = true;
    settingUnknown = false;
    switchTo(activityLogOn(changes[ACTIVITY_LOG_KEY]?.newValue));
  });
  access.onRunningChange((session) => {
    if (access.running(session)) {
      const number = access.number(session);
      if (number !== undefined) numbers.set(session, number);
      event(number, "start");
    } else {
      const number = numbers.get(session);
      numbers.delete(session);
      event(number, "end");
    }
  });
  access.onStop((session) => event(numberOf(session), "stop"));
  access.onAnswer((session, site, answer) => {
    const number = numberOf(session);
    if (number !== undefined) push({ time: now(), session: number, kind: "answer", site, answer });
  });
  browser.runtime.onMessage.addListener(receive);

  return { wrap, entries: () => [...entries] };

  function wrap(
    handle: (request: RequestMessage) => Promise<unknown>,
  ): (request: RequestMessage) => Promise<unknown> {
    return (request) => {
      if (settingUnknown) readAgain();
      if (SKIPPED.has(request.method) || !on) return handle(request);
      const { params } = request;
      // Read before the call: the call closes the tab.
      const closing =
        request.method === "tab_close"
          ? addressOf(request.session, tabIdOf(params, undefined))
          : undefined;
      const pending = handle(request);
      // After the call started: the handler admits the session, numbering it, before it awaits.
      const number = access.number(request.session);
      // These run before the caller's own reactions, so they only take the time and defer the rest.
      void pending.then(
        (result: unknown) => later(request, params, number, closing, settledNow(), { result }),
        (error: unknown) => later(request, params, number, closing, settledNow(), { error }),
      );
      return pending;
    };
  }

  function readAgain(): void {
    if (rereading) return;
    rereading = true;
    void readSetting().then(() => {
      rereading = false;
    });
  }

  /** Follows the stored setting, unless a change arrived meanwhile; a failed read is off. */
  function readSetting(): Promise<void> {
    return browser.storage.local.get(ACTIVITY_LOG_KEY).then(
      (items) => {
        // A change that arrived meanwhile is newer than this read.
        if (settingChanged) return;
        settingUnknown = false;
        switchTo(activityLogOn(items[ACTIVITY_LOG_KEY]));
      },
      (error: unknown) => {
        warn({ event: "activity_setting_read_failed", error: String(error) });
        if (settingChanged) return;
        // The user may have turned the log off: nothing is kept until the setting is known.
        settingUnknown = true;
        switchTo(false);
      },
    );
  }

  function settledNow(): Settled {
    return { time: now(), version };
  }

  function later(
    request: RequestMessage,
    params: Record<string, unknown>,
    number: number | undefined,
    closing: Promise<string | undefined> | undefined,
    at: Settled,
    settled: { result: unknown } | { error: unknown },
  ): void {
    timers.setTimeout(() => void record(request, params, number, closing, at, settled), 0);
  }

  async function record(
    request: RequestMessage,
    params: Record<string, unknown>,
    number: number | undefined,
    closing: Promise<string | undefined> | undefined,
    at: Settled,
    settled: { result: unknown } | { error: unknown },
  ): Promise<void> {
    try {
      const session = number ?? numberOf(request.session);
      if (session === undefined) return;
      const result = "result" in settled ? settled.result : undefined;
      const tab = tabIdOf(params, request.method === "tab_open" ? result : undefined);
      const address = await (closing ?? addressOf(request.session, tab));
      // Cleared or switched off since the call settled.
      if (version !== at.version) return;
      push({
        time: at.time,
        session,
        kind: "call",
        tool: request.method,
        ...(tab === undefined ? {} : { tab }),
        ...(address === undefined ? {} : { address }),
        ...outcomeOf(settled),
        description: describe(request.method, params, result),
      });
    } catch (error: unknown) {
      warn({ event: "activity_record_failed", error: String(error) });
    }
  }

  /**
   * The tab's address, only while the tab is in the session's group: a tab the agent was refused
   * gives none. Undefined for a closed tab or a failed read.
   */
  async function addressOf(
    session: string,
    tabId: number | undefined,
  ): Promise<string | undefined> {
    if (tabId === undefined) return undefined;
    try {
      const [tab, group] = await Promise.all([browser.tabs.get(tabId), groups.groupOf(session)]);
      if (group === undefined || tab.groupId !== group.id || tab.url === undefined) {
        return undefined;
      }
      return originAndPath(tab.url);
    } catch {
      return undefined;
    }
  }

  function numberOf(session: string): number | undefined {
    return access.number(session) ?? numbers.get(session);
  }

  function event(number: number | undefined, kind: "start" | "end" | "stop"): void {
    if (number !== undefined) push({ time: now(), session: number, kind });
  }

  /** Adds the entry in time order: a call is recorded after it settled, so later events may be in. */
  function push(entry: ActivityEntry): void {
    if (!on) return;
    entries.splice(entries.findLastIndex((kept) => kept.time <= entry.time) + 1, 0, entry);
    if (entries.length > MAX_ACTIVITY_ENTRIES) entries.shift();
    changed();
  }

  function switchTo(value: boolean): void {
    if (value === on) return;
    on = value;
    if (!on) clear();
  }

  function clear(): void {
    version += 1;
    entries = [];
    changed();
  }

  function startReadSettled(): void {
    startReads -= 1;
    write();
  }

  function changed(): void {
    dirty = true;
    write();
  }

  /** Schedules a write of the log, unless one waits, one is under way, or nothing changed. */
  function write(): void {
    if (startReads > 0 || !dirty || writing || timer !== undefined) return;
    timer = timers.setTimeout(flush, WRITE_DELAY_MS);
  }

  function flush(): void {
    timer = undefined;
    dirty = false;
    writing = true;
    // An empty or switched-off log leaves no key.
    const written =
      on && entries.length > 0
        ? browser.storage.session.set({ [ACTIVITY_KEY]: [...entries] })
        : browser.storage.session.remove(ACTIVITY_KEY);
    void written
      .catch((error: unknown) => warn({ event: "activity_write_failed", error: String(error) }))
      .then(() => {
        writing = false;
        write();
      });
  }

  /** Not async: a listener that returns a promise replies, and only the Activity page gets one. */
  function receive(message: unknown, sender: MessageSender): Promise<unknown> | undefined {
    if (!isRecord(message) || ownField(message, "type") !== "activity_clear") return undefined;
    if (
      sender.id !== browser.runtime.id ||
      sender.url === undefined ||
      pageOf(sender.url) !== browser.runtime.getURL(ACTIVITY_PAGE)
    ) {
      return undefined;
    }
    clear();
    return Promise.resolve(true);
  }
}

/** The URL cut at its query or fragment: the Activity page carries its filter in the query. */
function pageOf(url: string): string {
  return url.replace(/[?#][\s\S]*$/, "");
}

/** The tab a call acted on: tab_open's new tab from its result, else the `tabId` parameter. */
function tabIdOf(params: Record<string, unknown>, opened: unknown): number | undefined {
  const tab = isRecord(opened) ? ownField(opened, "tab") : undefined;
  const id = isRecord(tab) ? ownField(tab, "id") : ownField(params, "tabId");
  return typeof id === "number" && Number.isSafeInteger(id) && id >= 0 ? id : undefined;
}

/**
 * An address reduced to what an entry keeps: for http(s) its site and path, with no user info,
 * query or fragment; `about:blank` as it is; for any other URL only its scheme.
 */
export function originAndPath(url: string): string | undefined {
  const parsed = URL.parse(url);
  if (parsed === null) return undefined;
  // A scheme has no length limit either.
  const cut = capText(reduced(url, parsed), MAX_ADDRESS_CHARS);
  return cut.truncated ? `${cut.text}…` : cut.text;
}

function reduced(url: string, parsed: URL): string {
  if (url === "about:blank") return url;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return parsed.protocol;
  const site = siteOf(url);
  return site === undefined ? parsed.protocol : `${site}${parsed.pathname}`;
}

function outcomeOf(
  settled: { result: unknown } | { error: unknown },
): Pick<CallEntry, "outcome" | "code" | "reason"> {
  if (!("error" in settled)) return { outcome: "done" };
  const { error } = settled;
  const code =
    error instanceof ToolError && ERROR_CODE.test(error.code) ? error.code : "browser_error";
  const reason = REFUSALS.get(code);
  return reason === undefined ? { outcome: "error", code } : { outcome: "refused", code, reason };
}

/**
 * What the call did, in a short sentence holding no content of the call or the page, at most
 * MAX_TEXT_CHARS long: a name's escaped characters can take six characters each.
 */
export function describe(method: MethodName, params: unknown, result: unknown): string {
  return capped(DESCRIPTIONS[method](isRecord(params) ? params : {}, result), MAX_TEXT_CHARS);
}

/** The text cut to `max` characters, the `…` that marks a cut included. */
function capped(text: string, max: number): string {
  return text.length <= max ? text : `${capText(text, max - 1).text}…`;
}

function lengthOf(value: unknown): number | undefined {
  return Array.isArray(value) ? value.length : undefined;
}

function counted(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The acted element's role and name from the result's `after`, when they have their shape. */
function actedElement(result: unknown): { role: string; name: string } | undefined {
  const after = isRecord(result) ? ownField(result, "after") : undefined;
  const element = isRecord(after) ? ownField(after, "element") : undefined;
  if (!isRecord(element)) return undefined;
  const role = ownField(element, "role");
  const name = ownField(element, "name");
  if (
    typeof role !== "string" ||
    role === "" ||
    role.length > MAX_ROLE_CHARS ||
    typeof name !== "string" ||
    name.length > MAX_NAME_CHARS
  ) {
    return undefined;
  }
  return { role, name };
}

function withElement(verb: string, element: { role: string; name: string } | undefined): string {
  return element === undefined ? verb : `${verb} ${elementText(element)}`;
}

function elementText({ role, name }: { role: string; name: string }): string {
  return name === "" ? role : `${role} ${JSON.stringify(name)}`;
}

/**
 * Whether an element's name can hold what was typed: it holds all of a short text, or any stretch
 * of ECHO_CHARS characters of a longer one, ignoring case. Compared once with spacing collapsed and
 * once on letters and digits alone, so a page that spaces or punctuates the text differently, such
 * as a card number in groups of four, still matches.
 */
function echoes(name: string, text: string): boolean {
  // act-settle.ts cuts a long name and marks the cut with `…`.
  const shown = name.endsWith("…") ? name.slice(0, -1) : name;
  return [spaced, lettersAndDigits].some((form) => holdsStretch(form(shown), form(text)));
}

function holdsStretch(shown: string, typed: string): boolean {
  if (typed === "") return false;
  const stretch = Math.min(ECHO_CHARS, typed.length);
  for (let start = 0; start + stretch <= shown.length; start += 1) {
    if (typed.includes(shown.slice(start, start + stretch))) return true;
  }
  return false;
}

/** Lower case, each run of whitespace one space, as page-tree.ts cleans a name. */
function spaced(text: string): string {
  return clean(text.toLowerCase());
}

/** Lower case, in compatibility form without accents, with only its letters and digits. */
function lettersAndDigits(text: string): string {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** A named key in parseKey's own spelling, with its modifiers; never a character or raw text. */
function pressedKey(key: unknown): string {
  const parsed = typeof key === "string" ? parseKey(key) : undefined;
  if (parsed === undefined || typeof parsed === "string") return "pressed a key";
  if ([...parsed.key].length <= 1) return "pressed a character key";
  const modifiers = [
    parsed.control ? "Control+" : "",
    parsed.alt ? "Alt+" : "",
    parsed.shift ? "Shift+" : "",
    parsed.meta ? "Meta+" : "",
  ].join("");
  return `pressed ${modifiers}${parsed.code}`;
}

/** `: 2 allowed, 1 refused`, and `, 1 blocked` when any was, from a site request's result. */
function answeredSites(result: unknown): string {
  if (!isRecord(result)) return "";
  const allowed = lengthOf(ownField(result, "allowed"));
  const refused = lengthOf(ownField(result, "refused"));
  const blocked = lengthOf(ownField(result, "blocked"));
  if (allowed === undefined || refused === undefined) return "";
  const blockedText = blocked === undefined || blocked === 0 ? "" : `, ${blocked} blocked`;
  return `: ${allowed} allowed, ${refused} refused${blockedText}`;
}
