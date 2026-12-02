import type { BrowserApi, Timers } from "./browser-api.ts";
import type { RemovalCause } from "./file-guard.ts";
import { warn } from "./log.ts";
import type { RemovedRow } from "./removed-files.ts";

/** The page's `document`, as far as the polling reads it. */
export interface RemovedPage {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface RemovedDeps<Handle> {
  browser: { runtime: Pick<BrowserApi["runtime"], "sendMessage"> };
  page: RemovedPage;
  timers: Timers<Handle>;
  /** Shows the rows, newest first, and how many removals the background counted. */
  render: (rows: readonly RemovedRow[], total: number) => void;
  /** Says a sentence through the page's live region. */
  announce: (text: string) => void;
}

/** A piece of a sentence: text, untrusted text to isolate, or a time to show as one. */
export type Part = string | { isolate: string } | { time: number };

export const POLL_MS = 2000;
/** The most rows the page lists; the background keeps as many. */
export const MAX_ROWS = 50;
/** The least time between two announcements; rows added meanwhile are announced together. */
export const ANNOUNCE_INTERVAL_MS = 10_000;

const CAUSES: ReadonlySet<string> = new Set<RemovalCause>([
  "kept_load",
  "load_flood",
  "built_file",
  "document_flood",
]);

/** Each cause's reason; one in ACTED ends with what Foxleash did to the file, added to it. */
const WHY: Record<RemovalCause, string> = {
  kept_load:
    "A page in the agent's tab named below started loading this address, on a site the agent may not use. Foxleash cannot tell that load apart from your own download, so it",
  load_flood:
    "A page in the agent's tab named below kept more than 200 loads waiting. While that lasts, Foxleash removes every download, from any tab, of a site the agent may not use.",
  built_file:
    "A page of this site, shown in the agent's tab named below now or in the last minute, built this file itself, and the agent may not use this site. Foxleash cannot tell which tab built it, so it",
  document_flood:
    "A page in the agent's tab named below showed pages of more than 200 sites within a minute. While that lasts, Foxleash removes every file that a page of a site the agent may not use builds itself, unless a tab of your own shows that site.",
};
const ACTED: ReadonlySet<RemovalCause> = new Set<RemovalCause>(["kept_load", "built_file"]);

/**
 * Asks the background for the removals at load, every POLL_MS also while the page is hidden,
 * since the list lives only in the background's memory, and at once when the page is shown.
 * Rows stay once listed, so a background that lost its list takes none away.
 */
export function watchRemoved<Handle>({
  browser,
  page,
  timers,
  render,
  announce,
}: RemovedDeps<Handle>): void {
  let timer: Handle | undefined;
  // Requests sent, and the latest one whose reply was applied.
  let sent = 0;
  let applied = 0;
  let listed = false;
  let shown: RemovedRow[] = [];
  let announceTimer: Handle | undefined;
  let waiting: RemovedRow[] = [];

  page.addEventListener("visibilitychange", () => {
    if (page.visibilityState === "visible") ask();
  });
  ask();

  function ask(): void {
    if (timer !== undefined) timers.clearTimeout(timer);
    // Scheduled before the reply, so a request that never settles does not stop the polling.
    timer = timers.setTimeout(ask, POLL_MS);
    sent += 1;
    const current = sent;
    browser.runtime.sendMessage({ type: "removed_files" }).then(
      (reply) => replied(current, reply),
      (error: unknown) => warn({ event: "removed_files_failed", error: String(error) }),
    );
  }

  function replied(current: number, reply: unknown): void {
    if (current < applied) return;
    applied = current;
    // Not page-ui.ts's fieldsOf: this module stays free of DOM code, so its tests load none.
    const removals =
      typeof reply === "object" && reply !== null && "removals" in reply
        ? reply.removals
        : undefined;
    const total =
      typeof reply === "object" && reply !== null && "total" in reply ? reply.total : undefined;
    if (!Array.isArray(removals) || typeof total !== "number") {
      warn({ event: "removed_files_unreadable" });
      return;
    }
    const answer = removals.map(rowOf).filter((row): row is RemovedRow => row !== undefined);
    const { rows, added } = mergeRows(shown, answer);
    shown = rows;
    render(rows, total);
    // The rows of the first reply read are listed, not announced.
    if (listed) announceAdded(added);
    listed = true;
  }

  function announceAdded(added: RemovedRow[]): void {
    waiting.push(...added);
    if (announceTimer === undefined) announceWaiting();
  }

  function announceWaiting(): void {
    announceTimer = undefined;
    if (waiting.length === 0) return;
    announce(announcementOf(waiting));
    waiting = [];
    announceTimer = timers.setTimeout(announceWaiting, ANNOUNCE_INTERVAL_MS);
  }
}

/** A row as the background sent it, or undefined when any field is not what it must be. */
export function rowOf(value: unknown): RemovedRow | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const fields: Record<string, unknown> = { ...value };
  const { id, at, file, site, cause, tied, blocked, kept } = fields;
  const tab = tabOf(fields.tab);
  if (
    typeof id !== "number" ||
    !Number.isFinite(id) ||
    typeof at !== "number" ||
    // NaN, an infinity, or a time a Date cannot hold.
    Number.isNaN(new Date(at).getTime()) ||
    typeof file !== "string" ||
    typeof site !== "string" ||
    !isCause(cause) ||
    typeof tied !== "boolean" ||
    typeof blocked !== "boolean" ||
    typeof kept !== "boolean" ||
    tab === undefined
  ) {
    return undefined;
  }
  return { id, at, file, site, cause, tied, blocked, kept, tab };
}

function tabOf(value: unknown): RemovedRow["tab"] | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const fields: Record<string, unknown> = { ...value };
  if (fields.gone === true) return { gone: true };
  const { title, site } = fields;
  if (typeof title !== "string" || typeof site !== "string") return undefined;
  return { title, site };
}

function isCause(value: unknown): value is RemovalCause {
  return typeof value === "string" && CAUSES.has(value);
}

/**
 * The rows shown with those of an answer added, newest first, at most MAX_ROWS, dropping the oldest
 * removed ones first; `added` are the answer's rows that were not shown and are listed now.
 */
export function mergeRows(
  shown: readonly RemovedRow[],
  answer: readonly RemovedRow[],
): { rows: RemovedRow[]; added: RemovedRow[] } {
  const byKey = new Map(shown.map((row) => [keyOf(row), row]));
  const added: RemovedRow[] = [];
  for (const row of answer) {
    const key = keyOf(row);
    if (byKey.has(key)) continue;
    byKey.set(key, row);
    added.push(row);
  }
  const all = [...byKey.values()].sort(newestFirst);
  // A file still on disk is the one the user has to act on.
  const kept = all.filter((row) => row.kept).slice(0, MAX_ROWS);
  const removed = all.filter((row) => !row.kept).slice(0, MAX_ROWS - kept.length);
  const rows = [...kept, ...removed].sort(newestFirst);
  const listed = new Set(rows);
  return { rows, added: added.filter((row) => listed.has(row)) };
}

/** A row's key: Firefox can give a download id again after it restarts. */
export function keyOf(row: Pick<RemovedRow, "id" | "at">): string {
  return `${row.id}/${row.at}`;
}

function newestFirst(a: RemovedRow, b: RemovedRow): number {
  return b.at - a.at || b.id - a.id;
}

/** One announcement for the rows added since the last one. */
export function announcementOf(added: readonly RemovedRow[]): string {
  const [only] = added;
  if (added.length === 1 && only !== undefined) {
    const did = only.kept ? "could not remove" : "removed";
    return only.file === ""
      ? `Foxleash ${did} a download with no name.`
      : `Foxleash ${did} ${only.file}.`;
  }
  const kept = added.filter((row) => row.kept).length;
  if (kept === 0) return `Foxleash removed ${added.length} more downloads.`;
  const which = kept === 1 ? "one of them" : `${kept} of them`;
  return `${added.length} more downloads are listed. Foxleash could not remove ${which}.`;
}

/** The note that the page lists only some rows, when the background heard of more. */
export function moreText(total: number, listed: number): string | undefined {
  if (total <= listed) return undefined;
  return `Foxleash removed or tried to remove ${total} downloads since it last started. This page lists ${MAX_ROWS}: those it could not remove, and the newest of the others.`;
}

/** The row's heading: the file's name, after "Not removed: " for a file still on disk. */
export function nameParts(row: RemovedRow): Part[] {
  if (row.kept) {
    return row.file === ""
      ? ["Not removed: a download with no name"]
      : ["Not removed: ", { isolate: row.file }];
  }
  return row.file === "" ? ["A download with no name"] : [{ isolate: row.file }];
}

export function fromParts(row: RemovedRow): Part[] {
  if (row.kept) {
    return [
      "From ",
      row.site,
      ". Foxleash could not remove it (last tried at ",
      { time: row.at },
      ").",
    ];
  }
  return ["From ", row.site, ", removed at ", { time: row.at }, "."];
}

export function whyText(row: RemovedRow): string {
  const why = WHY[row.cause];
  if (!ACTED.has(row.cause)) return why;
  return `${why} ${row.kept ? "tried to remove the file." : "removed the file."}`;
}

export function tabParts(row: RemovedRow): Part[] {
  const { tab } = row;
  if ("gone" in tab) return ["That agent's tab is closed now."];
  if (tab.title === "") return [`The agent's tab, on ${tab.site}.`];
  return ["The agent's tab: ", { isolate: tab.title }, ` (${tab.site}).`];
}

/**
 * What the user can do so the file downloads, only the steps that work for the row; for a file
 * still on disk, what to do with it.
 */
export function stepsOf(row: RemovedRow): string[] {
  if (row.kept) {
    // The download folder is an upload folder by default; the guard holds such a file for the
    // upload check in memory only.
    return [
      "The file is still where Firefox saved it, usually your download folder. If you did not want it, delete it there. While it stays there, Foxleash refuses to upload it until Firefox restarts or Foxleash is updated, but other programs on your computer can open it.",
    ];
  }
  const open = !("gone" in row.tab);
  const steps = [
    open
      ? "Close that tab, wait a few seconds, then download the file again."
      : "Wait a few seconds, then download the file again.",
  ];
  // A tab opened from the agent's tabs stays guarded outside the group.
  if (open && !row.tied) {
    steps.push(
      "Or move that tab out of the agent's tab group, wait a few seconds, then download the file again.",
    );
  }
  // A load refuses its address, and a load flood every download, from any tab.
  if (row.cause === "built_file" || row.cause === "document_flood") {
    steps.push(
      "Or open this site in a tab of your own, outside the agent's tab groups, and download the file there.",
    );
  }
  // Never for a flood: its site is that of any download, and a page can start a flood on purpose.
  if ((row.cause === "kept_load" || row.cause === "built_file") && !row.blocked) {
    steps.push(
      "If you trust this site and want the agent to use it, ask the agent to open it, and allow it when Foxleash asks you.",
    );
  }
  return steps;
}
