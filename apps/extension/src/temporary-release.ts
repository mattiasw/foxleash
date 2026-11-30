import { ALL_WEBSITES_ACCESS_STEPS, EXTENSION_ID } from "@foxleash/protocol";
import type { BrowserApi } from "./browser-api.ts";
import { warn } from "./log.ts";

export interface TemporaryReleaseElements {
  /** The warning; the markup starts hidden. */
  warning: Pick<HTMLElement, "hidden">;
  steps: Pick<HTMLElement, "textContent">;
}

/**
 * Shows the warning when this is the release build loaded as a temporary add-on, which shares the
 * installed add-on's storage and whose removal deletes it.
 */
export async function showTemporaryRelease({
  elements,
  browser,
}: {
  elements: TemporaryReleaseElements;
  browser: { management: Pick<BrowserApi["management"], "getSelf"> };
}): Promise<void> {
  if (!(await runsAsTemporaryRelease(browser))) return;
  elements.steps.textContent = ALL_WEBSITES_ACCESS_STEPS;
  elements.warning.hidden = false;
}

/** Whether this is the build with the release id, loaded as a temporary add-on. Never rejects. */
export async function runsAsTemporaryRelease(
  browser: Pick<BrowserApi, "management">,
): Promise<boolean> {
  try {
    const self = await browser.management.getSelf();
    return self.id === EXTENSION_ID && self.installType === "development";
  } catch (error: unknown) {
    warn({ event: "get_self_failed", error: String(error) });
    return false;
  }
}
