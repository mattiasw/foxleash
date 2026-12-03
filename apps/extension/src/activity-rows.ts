import { METHOD_NAMES, type MethodName } from "@foxleash/protocol";
import type { BrowserApi, Timers } from "./browser-api.ts";
import { warn } from "./log.ts";
import { isRecord, ownField } from "./page-messages.ts";
import { ANNOUNCE_INTERVAL_MS } from "./removed-rows.ts";
import { siteOf } from "./site.ts";
import type { SiteAnswer } from "./site-access.ts";

/** The `storage.session` key that holds the activity log, oldest entry first. */
export const ACTIVITY_KEY = "activity";
/** The most entries the log keeps; the oldest go first. */
export const MAX_ACTIVITY_ENTRIES = 2000;
/** The longest address an entry keeps, before the `…` that marks a cut one. */
export const MAX_ADDRESS_CHARS = 500;
/** The shape of an error code an entry keeps. */
export const ERROR_CODE = /^[a-z][a-z_]{0,63}$/;
/** The longest description or refusal reason an entry keeps, its `…` included. */
export const MAX_TEXT_CHARS = 500;

const SESSION_FILTER = /^[1-9]\d{0,5}$/;
const OUTCOMES: readonly unknown[] = ["done", "refused", "error"] satisfies CallOutcome[];
const EVENTS: readonly unknown[] = ["start", "end", "stop"] satisfies SessionEvent[];
const ANSWERS: readonly unknown[] = ["once", "always", "no", "closed"] satisfies SiteAnswer[];
const TOOLS: readonly unknown[] = METHOD_NAMES;

export type CallOutcome = "done" | "refused" | "error";
export type SessionEvent = "start" | "end" | "stop";

/** One tool call. Never a parameter's text, a page's text or a session id. */
export interface CallEntry {
  /** When the call settled, in ms since the epoch. */
  time: number;
  /** The session's number, as the settings page shows it. */
  session: number;
  kind: "call";
  tool: MethodName;
  tab?: number;
  /** The tab's address reduced to its origin and path, only for a tab of the session's group. */
  address?: string;
  outcome: CallOutcome;
  code?: string;
  /** Why it was refused, in a fixed sentence. */
  reason?: string;
  description: string;
}

export interface EventEntry {
  time: number;
  session: number;
  kind: SessionEvent;
}

export interface AnswerEntry {
  time: number;
  session: number;
  kind: "answer";
  site: string;
  answer: SiteAnswer;
}

export type ActivityEntry = CallEntry | EventEntry | AnswerEntry;

/** One row of the Activity page. */
export interface ActivityRow {
  /** Stays the same while the entry is listed, so the page keeps its row. */
  key: string;
  time: number;
  text: string;
}

export interface ActivityWatchDeps<Handle> {
  browser: { storage: Pick<BrowserApi["storage"], "session" | "onChanged"> };
  timers: Timers<Handle>;
  /** The session number the page shows, or undefined for every session. */
  filter: number | undefined;
  /** Shows the rows, newest first; `shown` are their entries, oldest first. */
  render: (rows: readonly ActivityRow[], shown: readonly ActivityEntry[]) => void;
  /** Says a sentence through the page's live region. */
  announce: (text: string) => void;
}

/**
 * Reads the log at load and again at each change of it. A change that arrives before the first
 * read settles wins over that read. Rows added after the first render are announced, at most once
 * every ANNOUNCE_INTERVAL_MS, those added meanwhile together.
 */
export function watchActivity<Handle>({
  browser,
  timers,
  filter,
  render,
  announce,
}: ActivityWatchDeps<Handle>): void {
  let changed = false;
  let listed = false;
  let keys = new Set<string>();
  let waiting = 0;
  let announceTimer: Handle | undefined;

  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "session" || !Object.hasOwn(changes, ACTIVITY_KEY)) return;
    changed = true;
    show(changes[ACTIVITY_KEY]?.newValue);
  });
  browser.storage.session.get(ACTIVITY_KEY).then(
    (items) => {
      if (!changed) show(items[ACTIVITY_KEY]);
    },
    (error: unknown) => {
      warn({ event: "activity_read_failed", error: String(error) });
      if (!changed) show(undefined);
    },
  );

  function show(value: unknown): void {
    const shown = shownEntries(entriesOf(value), filter);
    const rows = rowsOf(shown);
    render(rows, shown);
    const added = rows.filter((row) => !keys.has(row.key)).length;
    keys = new Set(rows.map((row) => row.key));
    // The rows of the first render are listed, not announced.
    if (listed) announceAdded(added);
    listed = true;
  }

  function announceAdded(added: number): void {
    waiting += added;
    if (announceTimer === undefined) announceWaiting();
  }

  function announceWaiting(): void {
    announceTimer = undefined;
    if (waiting === 0) return;
    announce(announcementOf(waiting));
    waiting = 0;
    announceTimer = timers.setTimeout(announceWaiting, ANNOUNCE_INTERVAL_MS);
  }
}

/**
 * The well-formed entries of a stored log, each built anew from its own fields, at most the
 * newest MAX_ACTIVITY_ENTRIES. A malformed entry is dropped alone.
 */
export function entriesOf(value: unknown): ActivityEntry[] {
  if (!Array.isArray(value)) return [];
  // Array.from turns holes into undefined, which entryOf drops.
  return Array.from<unknown>(value)
    .map(entryOf)
    .filter((entry): entry is ActivityEntry => entry !== undefined)
    .slice(-MAX_ACTIVITY_ENTRIES);
}

function entryOf(value: unknown): ActivityEntry | undefined {
  if (!isRecord(value)) return undefined;
  const time = ownField(value, "time");
  const session = ownField(value, "session");
  const kind = ownField(value, "kind");
  if (
    typeof time !== "number" ||
    // NaN, an infinity, or a time a Date cannot hold.
    Number.isNaN(new Date(time).getTime()) ||
    !isCount(session) ||
    session === 0
  ) {
    return undefined;
  }
  if (kind === "call") return callOf(value, time, session);
  if (kind === "answer") {
    const site = ownField(value, "site");
    const answer = ownField(value, "answer");
    if (typeof site !== "string" || siteOf(site) !== site || !isAnswer(answer)) return undefined;
    return { time, session, kind, site, answer };
  }
  return isEvent(kind) ? { time, session, kind } : undefined;
}

function callOf(
  value: Record<string, unknown>,
  time: number,
  session: number,
): CallEntry | undefined {
  const tool = ownField(value, "tool");
  const tab = ownField(value, "tab");
  const address = ownField(value, "address");
  const outcome = ownField(value, "outcome");
  const code = ownField(value, "code");
  const reason = ownField(value, "reason");
  const description = ownField(value, "description");
  if (
    !isTool(tool) ||
    (tab !== undefined && !isCount(tab)) ||
    (address !== undefined && !isText(address, MAX_ADDRESS_CHARS + 1)) ||
    !isOutcome(outcome) ||
    (code !== undefined && (typeof code !== "string" || !ERROR_CODE.test(code))) ||
    (reason !== undefined && !isText(reason, MAX_TEXT_CHARS)) ||
    !isText(description, MAX_TEXT_CHARS)
  ) {
    return undefined;
  }
  return {
    time,
    session,
    kind: "call",
    tool,
    ...(tab === undefined ? {} : { tab }),
    ...(address === undefined ? {} : { address }),
    outcome,
    ...(code === undefined ? {} : { code }),
    ...(reason === undefined ? {} : { reason }),
    description,
  };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}

function isTool(value: unknown): value is MethodName {
  return TOOLS.includes(value);
}

function isOutcome(value: unknown): value is CallOutcome {
  return OUTCOMES.includes(value);
}

function isEvent(value: unknown): value is SessionEvent {
  return EVENTS.includes(value);
}

function isAnswer(value: unknown): value is SiteAnswer {
  return ANSWERS.includes(value);
}

/** The session number in the page's query, `?session=N`, or undefined to show every session. */
export function sessionFilter(search: string): number | undefined {
  const value = new URLSearchParams(search).get("session");
  return value !== null && SESSION_FILTER.test(value) ? Number(value) : undefined;
}

/**
 * The entries the page shows: all of them, or with a filter that number's from its newest start
 * on, since numbers start again at 1 when the background restarts.
 */
export function shownEntries(
  entries: readonly ActivityEntry[],
  filter: number | undefined,
): ActivityEntry[] {
  if (filter === undefined) return [...entries];
  const start = entries.findLastIndex(
    (entry) => entry.session === filter && entry.kind === "start",
  );
  return entries.slice(Math.max(start, 0)).filter((entry) => entry.session === filter);
}

/** The rows of the entries, newest first. */
export function rowsOf(entries: readonly ActivityEntry[]): ActivityRow[] {
  const seen = new Map<string, number>();
  const rows = entries.map((entry) => {
    const json = JSON.stringify(entry);
    // Counted from the oldest, so a row keeps its key when newer entries arrive.
    const index = seen.get(json) ?? 0;
    seen.set(json, index + 1);
    return { key: `${index}/${json}`, time: entry.time, text: rowText(entry) };
  });
  return rows.reverse();
}

/** The entry in one sentence. */
export function rowText(entry: ActivityEntry): string {
  const { session } = entry;
  switch (entry.kind) {
    case "start":
      return `Session ${session} started`;
    case "end":
      return `Session ${session} ended`;
    case "stop":
      return `You stopped session ${session}`;
    case "answer":
      return answerText(entry);
    case "call":
      return callText(entry);
  }
}

function answerText({ session, site, answer }: AnswerEntry): string {
  switch (answer) {
    case "once":
      return `You allowed ${site} for session ${session}`;
    case "always":
      return `You allowed ${site} always (session ${session})`;
    case "no":
      return `You refused ${site} for session ${session}`;
    case "closed":
      return `You closed the question about ${site} without an answer (session ${session})`;
  }
}

function callText(entry: CallEntry): string {
  const where = [
    entry.tool,
    entry.address === undefined ? "" : ` on ${entry.address}`,
    entry.tab === undefined ? "" : `, tab ${entry.tab}`,
  ].join("");
  return `Session ${entry.session}: ${where}: ${outcomeText(entry)}, ${entry.description}`;
}

function outcomeText({ outcome, code, reason }: CallEntry): string {
  if (outcome === "done") return "done";
  if (outcome === "refused") return `refused (${reason ?? code ?? "no reason given"})`;
  return code === undefined ? "error" : `error ${code}`;
}

/** The shown entries as the file Save as JSON writes, oldest first. */
export function jsonText(entries: readonly ActivityEntry[]): string {
  return `${JSON.stringify(entries, null, 2)}\n`;
}

/** One announcement for the rows added since the last one. */
export function announcementOf(added: number): string {
  return added === 1 ? "1 new entry" : `${added} new entries`;
}
