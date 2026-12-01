import type { BrowserApi } from "./browser-api.ts";
import { warn } from "./log.ts";

/** The optional permission a question's desktop notification needs. It is the setting itself. */
export const NOTIFICATIONS_PERMISSION = { permissions: ["notifications"] };

export const NOTIFICATION_SENTENCES = {
  asking: "Firefox is asking you to allow notifications. Answer its prompt to turn this on.",
  on: "Foxleash will show a desktop notification when a question's window stays behind other windows.",
  off: "Foxleash will show no desktop notifications.",
  refused: "Firefox did not give Foxleash permission to show notifications.",
  failed: "Firefox could not ask you for the permission to show notifications.",
  removeFailed: "Could not turn off the desktop notifications.",
} as const;

export interface NotificationSettingDeps {
  elements: {
    checkbox: Pick<HTMLInputElement, "checked"> & {
      addEventListener(type: "click", listener: (event: { preventDefault(): void }) => void): void;
    };
  };
  browser: {
    permissions: Pick<
      BrowserApi["permissions"],
      "contains" | "request" | "remove" | "onAdded" | "onRemoved"
    >;
  };
  /** Writes to the setting's live region. */
  announce(text: string): void;
}

/**
 * Keeps the checkbox on the optional `notifications` permission as Firefox has it, also when the
 * user changes it in the add-ons manager, and asks for it or removes it when the user clicks.
 */
export function watchNotificationSetting({
  elements,
  browser,
  announce,
}: NotificationSettingDeps): void {
  const { checkbox } = elements;
  // Reads sent, and the oldest read whose answer may still be applied.
  let sent = 0;
  let applied = 0;
  // The request or removal Firefox has not answered yet.
  let pending: "request" | "remove" | undefined;

  // Also fired for origins, so each event asks again instead of reading the event.
  browser.permissions.onAdded.addListener(check);
  browser.permissions.onRemoved.addListener(check);
  checkbox.addEventListener("click", clicked);
  check();

  function check(): void {
    sent += 1;
    const current = sent;
    browser.permissions.contains(NOTIFICATIONS_PERMISSION).then(
      (granted) => answered(current, granted),
      (error: unknown) =>
        warn({ event: "notification_setting_check_failed", error: String(error) }),
    );
  }

  function answered(current: number, granted: boolean): void {
    // While a request or removal is out, its outcome and the read after it decide.
    if (pending !== undefined || current < applied) return;
    applied = current;
    checkbox.checked = granted;
  }

  /** A checkbox's click comes after it toggled, also for Space. */
  function clicked(event: { preventDefault(): void }): void {
    if (pending !== undefined) {
      // Undone, so a key meant for Firefox's prompt, which may not take focus, changes nothing.
      event.preventDefault();
      if (pending === "request") announce(NOTIFICATION_SENTENCES.asking);
      return;
    }
    if (checkbox.checked) turnOn();
    else turnOff();
  }

  function turnOn(): void {
    let request: Promise<boolean>;
    try {
      // Firefox allows this only while it handles the user's input: nothing may be awaited first.
      request = browser.permissions.request(NOTIFICATIONS_PERMISSION);
    } catch (error: unknown) {
      requestFailed(error);
      return;
    }
    pending = "request";
    announce(NOTIFICATION_SENTENCES.asking);
    request.then(
      (granted) =>
        settled(granted, granted ? NOTIFICATION_SENTENCES.on : NOTIFICATION_SENTENCES.refused),
      requestFailed,
    );
  }

  function requestFailed(error: unknown): void {
    warn({ event: "notification_request_failed", error: String(error) });
    settled(false, NOTIFICATION_SENTENCES.failed);
  }

  function turnOff(): void {
    let removal: Promise<boolean>;
    try {
      removal = browser.permissions.remove(NOTIFICATIONS_PERMISSION);
    } catch (error: unknown) {
      removeFailed(error);
      return;
    }
    pending = "remove";
    removal.then(() => settled(false, NOTIFICATION_SENTENCES.off), removeFailed);
  }

  function removeFailed(error: unknown): void {
    warn({ event: "notification_remove_failed", error: String(error) });
    settled(true, NOTIFICATION_SENTENCES.removeFailed);
  }

  /** Shows the outcome at once; a fresh read, the only one applied from here on, confirms it. */
  function settled(checked: boolean, text: string): void {
    pending = undefined;
    checkbox.checked = checked;
    announce(text);
    applied = sent + 1;
    check();
  }
}
