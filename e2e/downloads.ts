import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Firefox, isRecord } from "./firefox.ts";
import { messageOf } from "./harness.ts";

/** How long a failure message waits for each read of what Firefox shows or lists. */
export const DIAGNOSTIC_READ_MS = 5_000;
/** How many downloads a description lists at most, latest first. */
const LISTED_MAX = 20;
/** How much of a download's address a description shows: a data: address can be megabytes. */
const URL_MAX = 200;
/** How much of a malformed answer an error quotes. */
const QUOTED_MAX = 300;

/** A download as Firefox lists it, with what is at its path on disk now. */
export interface ListedDownload {
  id: number;
  url: string;
  state: string;
  /** Firefox's error, such as USER_CANCELED; "" when none. */
  error: string;
  /** When Firefox started the download, as an ISO string. */
  startTime: string;
  /** Firefox's own `exists`, which can stay true after the file was removed. */
  exists: boolean | undefined;
  bytesReceived: number;
  totalBytes: number;
  /** The file's absolute path. */
  filename: string;
  /**
   * Whether this is the newest download with `filename`: Firefox names a new download's file
   * against the files present, so only the newest can have written the file there now.
   */
  latest: boolean;
  /** The size of the file at `filename` now, for the latest download there; else undefined. */
  size: number | undefined;
  /** Why the file at `filename` could not be read, when it could not. */
  diskError: string | undefined;
  /**
   * On Windows, what the Zone.Identifier stream of the file at `filename` holds, for the latest
   * download there with a file on disk; else undefined.
   */
  zone: string | undefined;
}

/**
 * The downloads Firefox started since `since`, read with `browser.downloads.search` in the
 * extension page `context`, or in an options page opened for the read and closed after it; those
 * `keep` selects (all by default) are described, latest first, at most LISTED_MAX. Answers within
 * `ms` and never throws: a read that fails says so in the text.
 */
export async function downloadsSince(
  firefox: Firefox,
  since: number,
  {
    context,
    keep = () => true,
    ms = DIAGNOSTIC_READ_MS,
  }: { context?: string; keep?: (download: ListedDownload) => boolean; ms?: number } = {},
): Promise<string> {
  const timer = new AbortController();
  try {
    const iso = new Date(since).toISOString();
    const downloads = await Promise.race([
      readIn(firefox, context, iso),
      sleep(ms, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`no answer within ${ms} ms`);
      }),
    ]);
    if (downloads.length === 0) return `no download since ${iso}`;
    const kept = downloads.filter((download) => keep(download));
    const total = `${downloads.length} ${downloads.length === 1 ? "download" : "downloads"} since ${iso}`;
    if (kept.length === 0) return `${total}; none listed`;
    const which =
      kept.length > LISTED_MAX ? `the latest ${LISTED_MAX} of ${kept.length}` : `${kept.length}`;
    const items = kept.slice(0, LISTED_MAX).map(describeDownload);
    return `${total}; ${which} listed, latest first: ${items.join("; ")}`;
  } catch (error: unknown) {
    return `downloads not listed: ${messageOf(error)}`;
  } finally {
    timer.abort();
  }
}

/** Reads the downloads in `context`, or in an options page opened for the read and closed after. */
async function readIn(
  firefox: Firefox,
  context: string | undefined,
  iso: string,
): Promise<ListedDownload[]> {
  if (context !== undefined) return readDownloads(firefox, context, iso);
  const page = await firefox.openContext(firefox.extensionUrl("options.html"));
  try {
    return await readDownloads(firefox, page, iso);
  } finally {
    await firefox.closeContext(page).catch(() => undefined);
  }
}

/** The downloads started after `iso`, newest first, with the file at each path on disk now. */
async function readDownloads(
  firefox: Firefox,
  context: string,
  iso: string,
): Promise<ListedDownload[]> {
  // The page cuts each address one character past URL_MAX, so that a long one is not sent whole
  // and still reads as cut.
  const json = await firefox.evaluate(
    context,
    `browser.downloads.search({ startedAfter: ${JSON.stringify(iso)} })` +
      ".then((items) => JSON.stringify(items.map(" +
      "({ id, url, state, error, startTime, exists, bytesReceived, totalBytes, filename }) =>" +
      ` ({ id, url: url.slice(0, ${URL_MAX + 1}), state, error: error ?? "",` +
      " startTime, exists, bytesReceived, totalBytes, filename }))))",
  );
  const items: unknown = JSON.parse(String(json));
  if (!Array.isArray(items)) {
    throw new Error(`downloads.search returned ${String(json).slice(0, QUOTED_MAX)}`);
  }
  const downloads = items.map((item: unknown) => {
    if (
      !isRecord(item) ||
      typeof item.id !== "number" ||
      typeof item.url !== "string" ||
      typeof item.state !== "string" ||
      typeof item.error !== "string" ||
      typeof item.startTime !== "string" ||
      !(typeof item.exists === "boolean" || item.exists === undefined) ||
      typeof item.bytesReceived !== "number" ||
      typeof item.totalBytes !== "number" ||
      typeof item.filename !== "string"
    ) {
      throw new Error(`a download is ${String(JSON.stringify(item)).slice(0, QUOTED_MAX)}`);
    }
    return {
      id: item.id,
      url: item.url,
      state: item.state,
      error: item.error,
      startTime: item.startTime,
      exists: item.exists,
      bytesReceived: item.bytesReceived,
      totalBytes: item.totalBytes,
      filename: item.filename,
    };
  });
  // Firefox's download ids grow with each download, so the highest is the newest.
  downloads.sort((a, b) => b.id - a.id);
  const seen = new Set<string>();
  return downloads.map((download): ListedDownload => {
    const latest = !seen.has(download.filename);
    seen.add(download.filename);
    if (!latest) {
      return { ...download, latest, size: undefined, diskError: undefined, zone: undefined };
    }
    // Checked on disk: Firefox's own `exists` can stay true after the guard removed the file.
    try {
      const size =
        download.filename === ""
          ? undefined
          : statSync(download.filename, { throwIfNoEntry: false })?.size;
      const zone = size === undefined ? undefined : zoneOf(download.filename);
      return { ...download, latest, size, diskError: undefined, zone };
    } catch (error: unknown) {
      return { ...download, latest, size: undefined, diskError: messageOf(error), zone: undefined };
    }
  });
}

/**
 * On Windows, what the Zone.Identifier stream of the file at `path` holds; Node reads an NTFS
 * alternate data stream by that path. Elsewhere undefined, read nothing. Never throws.
 */
function zoneOf(path: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const zone = /^ZoneId=(\d+)\r?$/m.exec(readFileSync(`${path}:Zone.Identifier`, "utf8"));
    return `Zone.Identifier ZoneId=${zone?.[1] ?? "?"}`;
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      return `Zone.Identifier not read: ${messageOf(error)}`;
    }
    try {
      // The file guard removes files up to seconds after a refusal, so the read can lose the race.
      return statSync(path, { throwIfNoEntry: false }) === undefined
        ? "file removed while read"
        : "no Zone.Identifier";
    } catch (statError: unknown) {
      return `Zone.Identifier not read: ${messageOf(statError)}`;
    }
  }
}

function describeDownload(download: ListedDownload): string {
  const url = download.url.length > URL_MAX ? `${download.url.slice(0, URL_MAX)}...` : download.url;
  const error = download.error === "" ? "" : ` (${download.error})`;
  return (
    `#${download.id} ${url} ${download.state}${error}, started ${download.startTime}, ` +
    `Firefox exists ${String(download.exists)}, ` +
    `${download.bytesReceived} of ${download.totalBytes} bytes received, ` +
    `${diskOf(download)} (${basename(download.filename)})`
  );
}

function diskOf(download: ListedDownload): string {
  if (!download.latest) return "a later download has this path";
  if (download.diskError !== undefined) return `disk not read: ${download.diskError}`;
  if (download.size === undefined) return "not on disk";
  const zone = download.zone === undefined ? "" : `, ${download.zone}`;
  return `on disk, ${download.size} bytes${zone}`;
}
