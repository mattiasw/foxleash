import type { BrowserApi } from "./browser-api.ts";
import { DEFAULT_BLOCKLIST } from "./default-blocklist.ts";
import { warn } from "./log.ts";
import { normalizeDomain, siteOf } from "./site.ts";

/**
 * A site allowed always is stored as `site:<site>` holding `{ grantedAt }`, or
 * `{ grantedAt, readOnly: true }` when allowed for reading only, one key per site.
 */
export const SITE_KEY_PREFIX = "site:";

/** A recipe is stored as `recipe:<name>`; recipes.ts reads and writes them. */
export const RECIPE_KEY_PREFIX = "recipe:";

/**
 * The highest document tag number page-scripts.ts has reserved, so tags never repeat across
 * restarts; not a setting.
 */
export const TAG_MARK_KEY = "tagMark";

/** The agent tab groups session-groups.ts remembers across restarts; not a setting. */
export const SESSION_GROUPS_KEY = "sessionGroups";

/** Set once the release build, loaded as a temporary add-on, opened its welcome page; not a setting. */
export const TEMPORARY_WARNING_KEY = "temporaryWarning";

/** The activity log setting: only off is stored, as `false`. */
export const ACTIVITY_LOG_KEY = "activityLog";

/** The question before each upload: only on is stored, as `true`. */
export const CONFIRM_UPLOADS_KEY = "confirmUploads";

const BLOCKLIST_KEY = "blocklist";
const SESSION_WINDOW_KEY = "sessionWindow";

export type SettingsBrowser = Pick<BrowserApi, "storage">;

export interface Settings {
  /** The sites allowed always, sorted. */
  sites: string[];
  /** The sites of `sites` allowed always for reading only, sorted. */
  readOnlySites: string[];
  /** The user's blocklist, normalized; undefined when none is stored or it is malformed. */
  blocklist: string[] | undefined;
  /** Whether each agent session opens in its own window; false unless `true` is stored. */
  sessionWindow: boolean;
  /** Whether Foxleash keeps the activity log; true unless `false` is stored. */
  activityLog: boolean;
  /** Whether each upload waits for the user's answer in Firefox; false unless `true` is stored. */
  confirmUploads: boolean;
}

/**
 * Reads the site grants, the blocklist and the session window, activity log and upload question
 * settings, ignoring recipes, and ignoring (and warning about) every other key and every
 * malformed one.
 */
export async function readSettings(browser: SettingsBrowser): Promise<Settings> {
  const items = await browser.storage.local.get(null);
  const sites: string[] = [];
  const readOnlySites: string[] = [];
  let blocklist: string[] | undefined;
  let sessionWindow = false;
  let activityLog = true;
  let confirmUploads = false;
  for (const key of Object.keys(items)) {
    if (key === BLOCKLIST_KEY) {
      blocklist = storedBlocklist(items[key]);
      continue;
    }
    if (key === SESSION_WINDOW_KEY) {
      sessionWindow = items[key] === true;
      if (!sessionWindow) warn({ event: "ignored_setting", key });
      continue;
    }
    if (key === ACTIVITY_LOG_KEY) {
      activityLog = activityLogOn(items[key]);
      continue;
    }
    if (key === CONFIRM_UPLOADS_KEY) {
      confirmUploads = confirmUploadsOn(items[key]);
      continue;
    }
    if (
      key.startsWith(RECIPE_KEY_PREFIX) ||
      key === TAG_MARK_KEY ||
      key === SESSION_GROUPS_KEY ||
      key === TEMPORARY_WARNING_KEY
    ) {
      continue;
    }
    const grant = grantedSite(key, items[key]);
    if (grant === undefined) {
      warn({ event: "ignored_setting", key });
      continue;
    }
    sites.push(grant.site);
    if (grant.readOnly) readOnlySites.push(grant.site);
  }
  return {
    sites: sites.sort(),
    readOnlySites: readOnlySites.sort(),
    blocklist,
    sessionWindow,
    activityLog,
    confirmUploads,
  };
}

/** The activity log setting's stored value read: only `false` is off; any other value warns. */
export function activityLogOn(value: unknown): boolean {
  if (value === false) return false;
  if (value !== undefined) warn({ event: "ignored_setting", key: ACTIVITY_LOG_KEY });
  return true;
}

/** Reads only the upload question setting; rejects when the settings cannot be read. */
export async function readConfirmUploads(browser: SettingsBrowser): Promise<boolean> {
  const items = await browser.storage.local.get(CONFIRM_UPLOADS_KEY);
  return confirmUploadsOn(items[CONFIRM_UPLOADS_KEY]);
}

/** The upload question setting's stored value read: only `true` is on; any other value warns. */
export function confirmUploadsOn(value: unknown): boolean {
  if (value === true) return true;
  if (value !== undefined) warn({ event: "ignored_setting", key: CONFIRM_UPLOADS_KEY });
  return false;
}

/** The user's blocklist when one is stored, else the built-in one. */
export function effectiveBlocklist(settings: Settings): readonly string[] {
  return settings.blocklist ?? DEFAULT_BLOCKLIST;
}

/** Stores the sites in one write, so either every key is stored or none is. */
export function grantSite(browser: SettingsBrowser, ...sites: string[]): Promise<void> {
  return grantSites(
    browser,
    sites.map((site) => ({ site, readOnly: false })),
  );
}

/** Stores the grants in one write; a full grant is stored without a `readOnly` field. */
export function grantSites(
  browser: SettingsBrowser,
  grants: readonly { site: string; readOnly: boolean }[],
): Promise<void> {
  const grantedAt = new Date().toISOString();
  return browser.storage.local.set(
    Object.fromEntries(
      grants.map(({ site, readOnly }) => [
        SITE_KEY_PREFIX + site,
        readOnly ? { grantedAt, readOnly: true } : { grantedAt },
      ]),
    ),
  );
}

export function revokeSite(browser: SettingsBrowser, site: string): Promise<void> {
  return browser.storage.local.remove(SITE_KEY_PREFIX + site);
}

/**
 * Rewrites a stored grant in the mode given, keeping its `grantedAt`; returns whether it wrote.
 * Never creates a grant: without a valid one stored for `site` it writes nothing.
 */
export async function setSiteMode(
  browser: SettingsBrowser,
  site: string,
  readOnly: boolean,
): Promise<boolean> {
  const key = SITE_KEY_PREFIX + site;
  const items = await browser.storage.local.get(key);
  const grant = grantedSite(key, items[key]);
  if (grant === undefined) return false;
  const { grantedAt } = grant;
  await browser.storage.local.set({
    [key]: readOnly ? { grantedAt, readOnly: true } : { grantedAt },
  });
  return true;
}

/**
 * Stores the blocklist, `patterns` as `parseBlocklist` returns them. The built-in set is stored
 * as no key, so later built-in additions apply.
 */
export function saveBlocklist(
  browser: SettingsBrowser,
  patterns: readonly string[],
): Promise<void> {
  const saved = new Set(patterns);
  const builtIn = new Set(DEFAULT_BLOCKLIST);
  if (saved.size === builtIn.size && [...saved].every((pattern) => builtIn.has(pattern))) {
    return browser.storage.local.remove(BLOCKLIST_KEY);
  }
  return browser.storage.local.set({ [BLOCKLIST_KEY]: [...patterns] });
}

/** Stores the session window setting; off is stored as no key. */
export function saveSessionWindow(browser: SettingsBrowser, on: boolean): Promise<void> {
  if (!on) return browser.storage.local.remove(SESSION_WINDOW_KEY);
  return browser.storage.local.set({ [SESSION_WINDOW_KEY]: true });
}

/** Stores the activity log setting; on is stored as no key. */
export function saveActivityLog(browser: SettingsBrowser, on: boolean): Promise<void> {
  if (on) return browser.storage.local.remove(ACTIVITY_LOG_KEY);
  return browser.storage.local.set({ [ACTIVITY_LOG_KEY]: false });
}

/** Stores the upload question setting; off is stored as no key. */
export function saveConfirmUploads(browser: SettingsBrowser, on: boolean): Promise<void> {
  if (!on) return browser.storage.local.remove(CONFIRM_UPLOADS_KEY);
  return browser.storage.local.set({ [CONFIRM_UPLOADS_KEY]: true });
}

/**
 * Calls `listener` whenever the stored settings change, except for a change of only the tag
 * mark, the remembered groups or the activity log setting, none of which narrows access.
 */
export function onSettingsChanged(browser: SettingsBrowser, listener: () => void): void {
  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    const keys = Object.keys(changes);
    if (
      keys.length > 0 &&
      keys.every(
        (key) => key === TAG_MARK_KEY || key === SESSION_GROUPS_KEY || key === ACTIVITY_LOG_KEY,
      )
    ) {
      return;
    }
    listener();
  });
}

/** A non-empty list that kept no valid entry is ignored too, so the built-in list applies. */
function storedBlocklist(value: unknown): string[] | undefined {
  // Array.from turns holes into undefined, which every() would skip.
  const entries = Array.isArray(value) ? Array.from(value) : undefined;
  if (
    entries === undefined ||
    !entries.every((entry: unknown): entry is string => typeof entry === "string")
  ) {
    warn({ event: "ignored_setting", key: BLOCKLIST_KEY });
    return undefined;
  }
  const patterns = new Set<string>();
  entries.forEach((entry, index) => {
    const result = normalizeDomain(entry);
    if ("error" in result) warn({ event: "ignored_blocklist_entry", index, reason: result.error });
    else patterns.add(result.host);
  });
  if (entries.length > 0 && patterns.size === 0) {
    warn({ event: "ignored_setting", key: BLOCKLIST_KEY });
    return undefined;
  }
  return [...patterns];
}

/** A `readOnly` field other than `true` makes the grant malformed, so the site is not allowed. */
function grantedSite(
  key: string,
  value: unknown,
): { site: string; readOnly: boolean; grantedAt: string } | undefined {
  if (!key.startsWith(SITE_KEY_PREFIX)) return undefined;
  const site = key.slice(SITE_KEY_PREFIX.length);
  if (siteOf(site) !== site) return undefined;
  if (!isRecord(value) || !Object.hasOwn(value, "grantedAt")) return undefined;
  const { grantedAt } = value;
  if (typeof grantedAt !== "string") return undefined;
  const readOnly = Object.hasOwn(value, "readOnly");
  if (readOnly && value.readOnly !== true) return undefined;
  return { site, readOnly, grantedAt };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
