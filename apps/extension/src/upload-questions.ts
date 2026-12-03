import { JOIN_WAIT_MS, UPLOAD_PAGE_TITLE } from "@foxleash/protocol";
import type { BrowserApi, Port, RuntimePort, Tab, Timers } from "./browser-api.ts";
import { refuseIfEnded, ToolError } from "./handlers.ts";
import type { QuestionNotices } from "./question-notices.ts";
import { cleaned } from "./removed-files.ts";
import type { SessionGroups } from "./session-groups.ts";
import {
  APPROVAL_WAIT_MS,
  approvalPending,
  FRONT_CHECK_MS,
  type FrontCheck,
  fieldsOf,
  portShowsPage,
  post,
  promptPlace,
  type SiteAccess,
  sessionStopped,
} from "./site-access.ts";

/** The extension page where only the user's click lets an upload_file call hand its files over. */
export const CONFIRM_UPLOAD_PAGE = "confirm-upload.html";

const PORT_NAME = "upload";
const JOIN_WAIT = `${JOIN_WAIT_MS / 60_000} minutes`;
const ASK_AGAIN = `Write the user one line saying where the question is and to answer it there. Then, in the same turn, call upload_file again with the same arguments: that call waits up to ${JOIN_WAIT} for the answer. Do not end your turn to wait for the user.`;
const NO_TITLE = "(no title)";

/** An upload_file call as the question compares it: its upload id, tab, element and files. */
export interface UploadCall {
  upload: string;
  tabId: number;
  ref: string;
  files: readonly { name: string; type: string; size: number }[];
}

/** What Upload gives the waiting call: the bytes to hand and the site the question named. */
export interface UploadAnswer {
  bytes: Uint8Array;
  site: string;
}

export interface UploadQuestionsDeps<Handle> {
  browser: Pick<BrowserApi, "runtime" | "tabs" | "windows">;
  groups: Pick<
    SessionGroups,
    "createTab" | "ensureGroup" | "closeTab" | "showPromptWindow" | "windowInFront" | "isOwnWindow"
  >;
  access: Pick<SiteAccess, "openPrompt" | "stopped" | "generation">;
  timers: Timers<Handle>;
  /** Desktop notifications for questions whose window stayed behind other windows. */
  notices?: Pick<QuestionNotices, "show" | "clear">;
  /**
   * The session's open recipe page, which no upload question opens beside; `question` says what
   * it asks and `place` where it is, as `promptPlace` says it.
   */
  otherPrompt?: (session: string) => { tabId: number; question: string; place: string } | undefined;
}

export interface UploadQuestions {
  /**
   * Joins the session's open question, or takes its kept answer, when `call` matches it: the same
   * tab, element and files, and either bytes equal to the question's or, with no bytes, the upload
   * id it holds. Undefined when there is none, or a kept answer did not match, which is then
   * dropped. Throws `approval_pending` when an open question does not match. Synchronous up to
   * the promise.
   */
  join(
    session: string,
    call: UploadCall,
    bytes: Uint8Array | undefined,
  ): Promise<UploadAnswer> | undefined;
  /**
   * Asks the user in a new tab of the session's group whether to hand `bytes` to the page on
   * `site` in the call's tab, or joins a question opened meanwhile. Resolves only on the user's
   * click on Upload.
   */
  ask(
    session: string,
    generation: number,
    call: UploadCall,
    site: string,
    bytes: Uint8Array,
  ): Promise<UploadAnswer>;
  /** The session's open question, what it asks, and where it is, as `promptPlace` says it. */
  openPrompt(session: string): { tabId: number; question: string; place: string } | undefined;
  /** Whether a question of any session is open. */
  anyPageOpen(): boolean;
  /** Whether a tab showing `url` may close with a session's group: a page no open question shows. */
  isBlankPage(url: string): boolean;
  /** Ends the session's open question unanswered and drops its bytes and any kept answer. */
  endSession(session: string): void;
}

interface Question<Handle> {
  kind: "open";
  session: string;
  call: UploadCall;
  /** The upload id of the newest call that joined with bytes; a call without bytes needs it. */
  upload: string;
  /** The bytes the question opened with, which the user is asked about. */
  bytes: Uint8Array;
  site: string;
  /** The agent's tab title as the page shows it. */
  title: string;
  /** The question's own tab. */
  tabId: number;
  /** The window Firefox last reported the tab in; undefined once it left it. */
  windowId: number | undefined;
  pageUrl: string;
  /** The tab has shown the page, so leaving it closes the question. */
  committed: boolean;
  /** The connected page; messages count only from this port. */
  port: Port | undefined;
  /** The port the question was posted to; only its answer counts. */
  shownTo: Port | undefined;
  /** A page ever connected, so the user could have seen the question. */
  seen: boolean;
  /** The one call waiting for the answer. */
  waiter: Waiter<Handle> | undefined;
}

interface Waiter<Handle> {
  resolve(answer: UploadAnswer): void;
  reject(error: ToolError): void;
  timer: Handle;
  front: FrontCheck<Handle> | undefined;
  /** Whether the call joined a question another call opened. */
  join: boolean;
}

/** An answer the user gave while no call waited, for the next call that matches. */
interface Kept<Handle> {
  kind: "kept";
  call: UploadCall;
  upload: string;
  site: string;
  /** The question's bytes for Upload; none for Don't upload, whose bytes were dropped. */
  bytes: Uint8Array | undefined;
  timer: Handle;
}

type Entry<Handle> = Question<Handle> | Kept<Handle>;

export function createUploadQuestions<Handle>({
  browser,
  groups,
  access,
  timers,
  notices,
  otherPrompt,
}: UploadQuestionsDeps<Handle>): UploadQuestions {
  // By session, at most one each: session ids may be "__proto__".
  const entries = new Map<string, Entry<Handle>>();

  browser.runtime.onConnect.addListener(connect);
  browser.tabs.onRemoved.addListener((tabId) => {
    for (const question of questions()) {
      if (question.tabId === tabId) close(question, questionClosed(question));
      else if (question.call.tabId === tabId) close(question, agentTabClosed(tabId));
    }
  });
  browser.tabs.onDetached.addListener((tabId) => {
    for (const question of questions()) {
      if (question.tabId === tabId) question.windowId = undefined;
    }
  });
  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    for (const question of questions()) {
      if (question.tabId !== tabId) continue;
      if (changeInfo.url !== undefined && changeInfo.url !== question.pageUrl) {
        // Before the page commits, a URL can be a late event of the page it replaces.
        if (question.committed) close(question, questionClosed(question));
      } else if (
        changeInfo.url === question.pageUrl ||
        (changeInfo.status === "complete" && tab.url === question.pageUrl)
      ) {
        question.committed = true;
      }
    }
  });

  return { join, ask, openPrompt, anyPageOpen, isBlankPage, endSession };

  function join(
    session: string,
    call: UploadCall,
    bytes: Uint8Array | undefined,
  ): Promise<UploadAnswer> | undefined {
    const entry = entries.get(session);
    if (entry === undefined) return undefined;
    if (entry.kind === "kept") return takeKept(session, entry, call, bytes);
    if (!matches(entry, call, bytes)) {
      throw approvalPending(placeOf(entry), questionOf(entry));
    }
    if (bytes !== undefined) entry.upload = call.upload;
    const answer = wait(entry, true);
    void drawAttention(entry);
    return answer;
  }

  async function ask(
    session: string,
    generation: number,
    call: UploadCall,
    site: string,
    bytes: Uint8Array,
  ): Promise<UploadAnswer> {
    if (access.stopped(session)) throw sessionStopped();
    refuseBesideOther(session);
    const early = join(session, call, bytes);
    if (early !== undefined) return early;
    const title = await agentTabTitle(call.tabId);
    refuseIfEnded(access, session, generation);
    const pageUrl = `${browser.runtime.getURL(CONFIRM_UPLOAD_PAGE)}?id=${crypto.randomUUID()}`;
    // Unloaded, the page cannot connect before its question is recorded.
    const tab = await groups.createTab(
      session,
      { url: pageUrl, active: false, discarded: true },
      () => refuseIfEnded(access, session, generation),
    );
    // No await from here until the question is recorded or joined, so parallel calls end with one
    // question.
    let joined: Promise<UploadAnswer> | undefined;
    try {
      refuseIfEnded(access, session, generation);
      if (access.stopped(session)) throw sessionStopped();
      refuseBesideOther(session);
      joined = join(session, call, bytes);
    } catch (error) {
      await closeNewTab(tab.id);
      throw error;
    }
    if (joined !== undefined) {
      await closeNewTab(tab.id);
      return joined;
    }
    const question: Question<Handle> = {
      kind: "open",
      session,
      call,
      upload: call.upload,
      bytes,
      site,
      title,
      tabId: tab.id,
      windowId: tab.windowId,
      pageUrl,
      committed: false,
      port: undefined,
      shownTo: undefined,
      seen: false,
      waiter: undefined,
    };
    entries.set(session, question);
    const answer = wait(question, false);
    const waiter = question.waiter;
    let shown: Tab;
    try {
      await groups.ensureGroup(session, tab);
      // Answered, closed or ended meanwhile: the waiter is settled.
      if (!isLive(question)) return answer;
      shown = await browser.tabs.update(tab.id, { url: pageUrl, active: true, loadReplace: true });
      question.windowId = shown.windowId;
    } catch (error) {
      if (!isLive(question)) return answer;
      close(question, questionClosed(question));
      await closeNewTab(tab.id);
      throw error;
    }
    // Stopped while the page loaded: no window comes to the front for it.
    if (access.stopped(session)) return answer;
    const wanted = () => !access.stopped(session) && access.generation(session) === generation;
    await groups.showPromptWindow(session, shown.windowId, wanted);
    if (wanted() && isLive(question) && waiter !== undefined && question.waiter === waiter) {
      armFront(question, waiter, shown.windowId);
    }
    return answer;
  }

  /** The user is never asked two things at once in one session. */
  function refuseBesideOther(session: string): void {
    const site = access.openPrompt(session);
    if (site !== undefined) throw approvalPending(site.place, `whether to allow ${site.site}`);
    const page = otherPrompt?.(session);
    if (page !== undefined) throw approvalPending(page.place, page.question);
  }

  /** The agent's tab title as the question shows it: page text, with nothing hidden or reordered. */
  async function agentTabTitle(tabId: number): Promise<string> {
    let tab: Tab;
    try {
      tab = await browser.tabs.get(tabId);
    } catch {
      throw new ToolError("tab_not_found", `Tab ${tabId} does not exist.`);
    }
    const title = cleaned(tab.title ?? "");
    return title === "" ? NO_TITLE : title;
  }

  /** Takes a kept answer that matches `call`, or drops one that does not. */
  function takeKept(
    session: string,
    kept: Kept<Handle>,
    call: UploadCall,
    bytes: Uint8Array | undefined,
  ): Promise<UploadAnswer> | undefined {
    entries.delete(session);
    timers.clearTimeout(kept.timer);
    if (!sameCall(kept.call, call)) return undefined;
    if (kept.bytes === undefined) return settled(Promise.reject(uploadRefused()));
    const sameUpload =
      bytes === undefined ? call.upload === kept.upload : sameBytes(bytes, kept.bytes);
    if (!sameUpload) return undefined;
    return Promise.resolve({ bytes: kept.bytes, site: kept.site });
  }

  /** Whether the call may wait on the question; see `join`. */
  function matches(
    question: Question<Handle>,
    call: UploadCall,
    bytes: Uint8Array | undefined,
  ): boolean {
    if (!sameCall(question.call, call)) return false;
    return bytes === undefined ? call.upload === question.upload : sameBytes(bytes, question.bytes);
  }

  /** Waits on the question; a waiter already there gives way and is refused at once. */
  function wait(question: Question<Handle>, join: boolean): Promise<UploadAnswer> {
    const { promise, resolve, reject } = Promise.withResolvers<UploadAnswer>();
    const before = question.waiter;
    if (before !== undefined) {
      stopWaiting(before);
      before.reject(
        new ToolError(
          "approval_pending",
          `Another upload_file call for the same files now waits for the user's answer ${placeOf(question)}; this call uploaded nothing.`,
        ),
      );
    }
    const waiter: Waiter<Handle> = {
      resolve,
      reject,
      timer: timers.setTimeout(() => timeOut(question, waiter), APPROVAL_WAIT_MS),
      front: undefined,
      join,
    };
    question.waiter = waiter;
    return settled(promise);
  }

  /** Draws attention to the question's window; activating its tab would move the buttons. */
  async function drawAttention(question: Question<Handle>): Promise<void> {
    try {
      const tab = await browser.tabs.get(question.tabId);
      if (isLive(question)) await browser.windows.update(tab.windowId, { drawAttention: true });
    } catch {}
  }

  function armFront(question: Question<Handle>, waiter: Waiter<Handle>, windowId: number): void {
    waiter.front = {
      windowId,
      timer: timers.setTimeout(() => frontDue(question, waiter), FRONT_CHECK_MS),
    };
  }

  function frontDue(question: Question<Handle>, waiter: Waiter<Handle>): void {
    if (question.waiter !== waiter || waiter.front === undefined) return;
    waiter.front.timer = undefined;
    // A page that has not connected yet runs the check from `connect`.
    if (question.seen) void checkFront(question, waiter);
  }

  async function checkFront(question: Question<Handle>, waiter: Waiter<Handle>): Promise<void> {
    const front = waiter.front;
    if (front === undefined) return;
    waiter.front = undefined;
    const inFront = await groups.windowInFront(front.windowId);
    if (inFront || !isLive(question) || question.waiter !== waiter) return;
    question.waiter = undefined;
    timers.clearTimeout(waiter.timer);
    waiter.reject(
      new ToolError(
        "approval_timeout",
        `Foxleash is asking the user whether to upload these files to ${question.site} ${placeOf(question)}, but that tab's Firefox window is not in front, so the user may not have seen the question. ${ASK_AGAIN}`,
      ),
    );
    notices?.show({ tabId: question.tabId, open: () => isLive(question) });
  }

  function timeOut(question: Question<Handle>, waiter: Waiter<Handle>): void {
    if (question.waiter !== waiter) return;
    // The page never showed, perhaps because the user left the tab before it loaded.
    if (!question.seen) {
      close(question, questionClosed(question));
      return;
    }
    question.waiter = undefined;
    stopFront(waiter);
    waiter.reject(
      new ToolError(
        "approval_timeout",
        `Foxleash is still asking the user whether to upload these files to ${question.site} ${placeOf(question)}. ${ASK_AGAIN}`,
        // The MCP server repeats a join on a question still open until the user answers.
        waiter.join ? { join: true } : undefined,
      ),
    );
  }

  function stopWaiting(waiter: Waiter<Handle>): void {
    timers.clearTimeout(waiter.timer);
    stopFront(waiter);
  }

  function stopFront(waiter: Waiter<Handle>): void {
    if (waiter.front?.timer !== undefined) timers.clearTimeout(waiter.front.timer);
    waiter.front = undefined;
  }

  /** Never rejects; leaves a window's last tab. */
  async function closeNewTab(tabId: number): Promise<void> {
    const closed = await groups.closeTab(tabId, () => {}).catch(() => undefined);
    if (closed) await closed.removed.catch(() => {});
  }

  /** Ends a live question without an answer: its waiter gets `error`, its bytes are dropped. */
  function close(question: Question<Handle>, error: ToolError): void {
    if (!isLive(question)) return;
    forget(question);
    const waiter = question.waiter;
    question.waiter = undefined;
    if (waiter !== undefined) {
      stopWaiting(waiter);
      waiter.reject(error);
    }
    postTo(question, { type: "ended" });
  }

  function openPrompt(
    session: string,
  ): { tabId: number; question: string; place: string } | undefined {
    const entry = entries.get(session);
    if (entry?.kind !== "open") return undefined;
    return { tabId: entry.tabId, question: questionOf(entry), place: placeOf(entry) };
  }

  function anyPageOpen(): boolean {
    return questions().length > 0;
  }

  function isBlankPage(url: string): boolean {
    return (
      url.startsWith(browser.runtime.getURL(CONFIRM_UPLOAD_PAGE)) &&
      !questions().some((question) => question.pageUrl === url)
    );
  }

  function endSession(session: string): void {
    const entry = entries.get(session);
    if (entry === undefined) return;
    if (entry.kind === "kept") {
      entries.delete(session);
      timers.clearTimeout(entry.timer);
      return;
    }
    close(entry, questionClosed(entry));
  }

  function connect(port: RuntimePort): void {
    if (port.name !== PORT_NAME) return;
    const question = questions().find((candidate) =>
      portShowsPage(port, browser.runtime.id, PORT_NAME, candidate.pageUrl, candidate.tabId),
    );
    if (question === undefined) {
      post(port, { type: "ended" });
      try {
        port.disconnect();
      } catch {}
      return;
    }
    question.port = port;
    question.seen = true;
    question.committed = true;
    const waiter = question.waiter;
    if (waiter?.front !== undefined && waiter.front.timer === undefined) {
      void checkFront(question, waiter);
    }
    port.onMessage.addListener((message) => receive(question, port, message));
    port.onDisconnect.addListener(() => {
      if (question.port === port) question.port = undefined;
    });
  }

  function receive(question: Question<Handle>, port: Port, message: unknown): void {
    if (question.port !== port || !isLive(question)) return;
    const fields = fieldsOf(message);
    if (fields?.type === "ready") {
      question.shownTo = port;
      post(port, {
        type: "ask",
        site: question.site,
        tab: question.title,
        files: question.call.files.map(({ name, size }) => ({
          name: cleaned(name),
          size: sizeText(size),
        })),
      });
    } else if (fields?.type === "answer" && question.shownTo === port) {
      if (fields.answer === "upload" || fields.answer === "no") answer(question, fields.answer);
    }
  }

  /** The user's click: the waiting call gets it, or the session keeps it for the next match. */
  function answer(question: Question<Handle>, given: "upload" | "no"): void {
    forget(question);
    const waiter = question.waiter;
    question.waiter = undefined;
    if (waiter !== undefined) {
      stopWaiting(waiter);
      if (given === "upload") waiter.resolve({ bytes: question.bytes, site: question.site });
      else waiter.reject(uploadRefused());
    } else {
      keep(question, given);
    }
    postTo(question, { type: "done", answer: given, late: waiter === undefined });
  }

  function keep(question: Question<Handle>, given: "upload" | "no"): void {
    const { session } = question;
    const kept: Kept<Handle> = {
      kind: "kept",
      call: question.call,
      upload: question.upload,
      site: question.site,
      bytes: given === "upload" ? question.bytes : undefined,
      timer: timers.setTimeout(() => {
        if (entries.get(session) === kept) entries.delete(session);
      }, JOIN_WAIT_MS),
    };
    entries.set(session, kept);
  }

  function postTo(question: Question<Handle>, message: unknown): void {
    if (question.port !== undefined) post(question.port, message);
  }

  /** Where the question is now, with no await: results are built right before a load. */
  function placeOf(question: Question<Handle>): string {
    return promptPlace(
      question.tabId,
      UPLOAD_PAGE_TITLE,
      question.windowId === undefined
        ? undefined
        : groups.isOwnWindow(question.session, question.windowId),
    );
  }

  function questions(): Question<Handle>[] {
    return [...entries.values()].filter((entry) => entry.kind === "open");
  }

  function isLive(question: Question<Handle>): boolean {
    return entries.get(question.session) === question;
  }

  function forget(question: Question<Handle>): void {
    entries.delete(question.session);
    notices?.clear(question.tabId);
  }
}

/**
 * A file size for people, in units of 1024 as the 10 MB upload limit counts: whole bytes below
 * 1024, then KB and MB with one decimal below 10.
 */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  let value = bytes / 1024;
  let unit = "KB";
  if (rounded(value) >= 1024) {
    value /= 1024;
    unit = "MB";
  }
  return `${rounded(value)} ${unit}`;
}

/** One decimal below 10, without a trailing .0; whole numbers from 10 up. */
function rounded(value: number): number {
  return value < 9.95 ? Math.round(value * 10) / 10 : Math.round(value);
}

function questionOf(question: { site: string }): string {
  return `whether to upload files to ${question.site}`;
}

function sameCall(a: UploadCall, b: UploadCall): boolean {
  return (
    a.tabId === b.tabId &&
    a.ref === b.ref &&
    a.files.length === b.files.length &&
    a.files.every((file, index) => {
      const other = b.files[index];
      return (
        other !== undefined &&
        file.name === other.name &&
        file.type === other.type &&
        file.size === other.size
      );
    })
  );
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** The promise, with a handler, so a caller that stopped listening leaves no unhandled rejection. */
function settled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

function uploadRefused(): ToolError {
  return new ToolError(
    "upload_refused",
    "The user did not allow this upload, so no file reached the page. Ask the user before you try to upload these files again.",
  );
}

function questionClosed(question: { tabId: number }): ToolError {
  return new ToolError(
    "upload_question_closed",
    `The question whether to upload these files, in tab ${question.tabId}, closed without an answer, so no file reached the page.`,
  );
}

function agentTabClosed(tabId: number): ToolError {
  return new ToolError(
    "upload_question_closed",
    `Tab ${tabId} closed before the user answered, so no file reached it.`,
  );
}
