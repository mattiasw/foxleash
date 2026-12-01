import type { BrowserApi } from "./browser-api.ts";
import { warn } from "./log.ts";
import { NOTIFICATIONS_PERMISSION } from "./notification-setting.ts";
import { focusWindow } from "./session-groups.ts";

/** Fixed: a notification centre keeps its history outside Firefox, so it names no site. */
export const NOTICE_TITLE = "Foxleash is asking you something";
export const NOTICE_MESSAGE =
  "An agent is waiting for your answer in a Firefox window behind other windows. Click here to show it.";

const ID_PREFIX = "question-";
const ID_PATTERN = /^question-(0|[1-9][0-9]*)$/;

/** An open question, shown in its tab; `open()` is true until it leaves its module's open set. */
export interface Question {
  tabId: number;
  open: () => boolean;
}

export interface QuestionNotices {
  /**
   * Shows one desktop notification for the question while the `notifications` permission is
   * granted. Never throws or rejects; failures are logged.
   */
  show(question: Question): void;
  /** Clears the notification shown for the question in `tabId`, if any. Never throws or rejects. */
  clear(tabId: number): void;
}

export interface QuestionNoticesDeps {
  /** Read at each use: `notifications` may be undefined until the permission is granted. */
  browser: Pick<BrowserApi, "notifications"> & {
    permissions: Pick<BrowserApi["permissions"], "contains">;
    tabs: Pick<BrowserApi["tabs"], "update">;
    windows: Pick<BrowserApi["windows"], "get" | "update">;
  };
}

/**
 * Desktop notifications for questions whose window stayed behind. A click on one, while its
 * question is open, selects the question's tab and focuses the window that holds it; it answers
 * nothing.
 */
export function createQuestionNotices({ browser }: QuestionNoticesDeps): QuestionNotices {
  // By tab: the question a notification was asked for, until it ends or its notification is clicked.
  const shown = new Map<number, Question>();

  return { show, clear };

  function show(question: Question): void {
    shown.set(question.tabId, question);
    logFailure(create(question));
  }

  async function create(question: Question): Promise<void> {
    const { tabId } = question;
    const granted = await browser.permissions.contains(NOTIFICATIONS_PERMISSION);
    const notifications = browser.notifications;
    if (
      !granted ||
      notifications === undefined ||
      shown.get(tabId) !== question ||
      !question.open()
    ) {
      if (shown.get(tabId) === question) shown.delete(tabId);
      return;
    }
    // Adding a listener the event holds does nothing; a namespace given again gets it back.
    notifications.onClicked.addListener(clicked);
    const id = idOf(tabId);
    await notifications.create(id, { type: "basic", title: NOTICE_TITLE, message: NOTICE_MESSAGE });
    // Ended while it was made: no notification of it may stay in the desktop's list.
    if (!shown.has(tabId)) await notifications.clear(id);
  }

  function clear(tabId: number): void {
    if (!shown.delete(tabId)) return;
    logFailure(clearNotification(tabId));
  }

  async function clearNotification(tabId: number): Promise<void> {
    await browser.notifications?.clear(idOf(tabId));
  }

  function clicked(id: string): void {
    const match = ID_PATTERN.exec(id);
    if (match === null) return;
    const tabId = Number(match[1]);
    if (!Number.isSafeInteger(tabId)) return;
    const question = shown.get(tabId);
    shown.delete(tabId);
    logFailure(clearNotification(tabId));
    // Checked in the same turn as the select, and again as the focus.
    if (question === undefined || !question.open()) return;
    logFailure(bringForward(question));
  }

  async function bringForward(question: Question): Promise<void> {
    const tab = await browser.tabs.update(question.tabId, { active: true });
    // The window that holds the tab now, also when the user moved it since the question showed.
    await focusWindow(browser, tab.windowId, question.open);
  }
}

function logFailure(task: Promise<void>): void {
  task.catch((error: unknown) => warn({ event: "question_notice_failed", error: String(error) }));
}

function idOf(tabId: number): string {
  return `${ID_PREFIX}${tabId}`;
}
