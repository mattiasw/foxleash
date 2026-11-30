import type { BrowserApi, InstalledDetails } from "./browser-api.ts";
import { warn } from "./log.ts";
import { TEMPORARY_WARNING_KEY } from "./settings.ts";
import { runsAsTemporaryRelease } from "./temporary-release.ts";

/** The page that opens once, when Firefox installs the add-on. */
export const WELCOME_PAGE = "welcome.html";

/**
 * Opens the welcome page when Firefox installs the add-on, temporary installs included, and once
 * per temporary load of the release build however Firefox reports the load. Call it at load:
 * Firefox starts an event page for `onInstalled` only when it listens then.
 */
export function watchInstall({
  browser,
}: {
  browser: Pick<BrowserApi, "runtime" | "tabs" | "management" | "storage">;
}): void {
  let opened = false;
  browser.runtime.onInstalled.addListener(installed);
  // A temporary reload fires "update" and an older build over the installed add-on fires no
  // onInstalled at all, so each load checks, and a stored flag keeps reloads from opening a page.
  warnTemporaryLoad().catch((error: unknown) =>
    warn({ event: "temporary_warning_flag_failed", error: String(error) }),
  );

  function installed(details: InstalledDetails): void {
    if (details.reason === "install") openWelcome();
  }

  function openWelcome(): void {
    if (opened) return;
    opened = true;
    browser.tabs
      .create({ url: browser.runtime.getURL(WELCOME_PAGE), active: true })
      .catch((error: unknown) => warn({ event: "open_welcome_failed", error: String(error) }));
  }

  async function warnTemporaryLoad(): Promise<void> {
    const temporary = await runsAsTemporaryRelease(browser);
    const items = await browser.storage.local.get(null);
    const warned = Object.hasOwn(items, TEMPORARY_WARNING_KEY);
    if (!temporary) {
      // After a quit the installed add-on keeps the storage the copy wrote the flag into.
      if (warned) await browser.storage.local.remove(TEMPORARY_WARNING_KEY);
      return;
    }
    if (warned) return;
    openWelcome();
    await browser.storage.local.set({ [TEMPORARY_WARNING_KEY]: true });
  }
}
