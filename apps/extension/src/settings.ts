import type { BrowserApi } from "./browser-api.ts";
import { DEFAULT_BLOCKLIST } from "./default-blocklist.ts";
import { warn } from "./log.ts";
import { normalizeDomain, siteOf } from "./site.ts";

/** A site allowed always is stored as `site:<site>` holding `{ grantedAt }`, one key per site. */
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

const BLOCKLIST_KEY = "blocklist";
const SESSION_WINDOW_KEY = "sessionWindow";

export type SettingsBrowser = Pick<BrowserApi, "storage">;

export interface Settings {
  /** The sites allowed always, sorted. */
  sites: string[];
  /** The user's blocklist, normalized; undefined when none is stored or it is malformed. */
  blocklist: string[] | undefined;
  /** Whether each agent session opens in its own window; false unless `true` is stored. */
  sessionWindow: boolean;
  /** Whether Foxleash keeps the activity log; true unless `false` is stored. */
  activityLog: boolean;
}

/**
 * Reads the site grants, the blocklist and the session window and activity log settings,
 * ignoring recipes, and ignoring (and warning about) every other key and every malformed one.
 */
export async function readSettings(browser: SettingsBrowser): Promise<Settings> {
  const items = await browser.storage.local.get(null);
  const sites: string[] = [];
  let blocklist: string[] | undefined;
  let sessionWindow = false;
  let activityLog = true;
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
    if (
      key.startsWith(RECIPE_KEY_PREFIX) ||
      key === TAG_MARK_KEY ||
      key === SESSION_GROUPS_KEY ||
      key === TEMPORARY_WARNING_KEY
    ) {
      continue;
    }
    const site = grantedSite(key, items[key]);
    if (site === undefined) warn({ event: "ignored_setting", key });
    else sites.push(site);
  }
  return { sites: sites.sort(), blocklist, sessionWindow, activityLog };
}

/** The activity log setting's stored value read: only `false` is off; any other value warns. */
export function activityLogOn(value: unknown): boolean {
  if (value === false) return false;
  if (value !== undefined) warn({ event: "ignored_setting", key: ACTIVITY_LOG_KEY });
  return true;
}

/** The user's blocklist when one is stored, else the built-in one. */
export function effectiveBlocklist(settings: Settings): readonly string[] {
  return settings.blocklist ?? DEFAULT_BLOCKLIST;
}

/** Stores the sites in one write, so either every key is stored or none is. */
export function grantSite(browser: SettingsBrowser, ...sites: string[]): Promise<void> {
  const grantedAt = new Date().toISOString();
  return browser.storage.local.set(
    Object.fromEntries(sites.map((site) => [SITE_KEY_PREFIX + site, { grantedAt }])),
  );
}

export function revokeSite(browser: SettingsBrowser, site: string): Promise<void> {
  return browser.storage.local.remove(SITE_KEY_PREFIX + site);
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

function grantedSite(key: string, value: unknown): string | undefined {
  if (!key.startsWith(SITE_KEY_PREFIX)) return undefined;
  const site = key.slice(SITE_KEY_PREFIX.length);
  if (siteOf(site) !== site) return undefined;
  if (!isRecord(value) || !Object.hasOwn(value, "grantedAt")) return undefined;
  return typeof value.grantedAt === "string" ? site : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
