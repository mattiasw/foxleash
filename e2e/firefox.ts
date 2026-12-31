import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { connect as connectTcp } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { EXTENSION_ID } from "@foxleash/protocol";
import { asciiLower } from "../apps/server/src/platform.ts";
import { systemToolPath } from "../apps/server/src/run-command.ts";

/**
 * Firefox's own lifetime, enforced by a watchdog inside its process group (LIFETIME_WRAPPER), and
 * on Windows, which has neither `sh` nor process groups, by a timer in node that ends Firefox's
 * process tree. Above the sum of a test file's deadlines (the longest: setup hook 120 s, eight
 * tests at 60 s and one at 90 s, teardown hook 60 s = 750 s), so it never cuts a slow run short.
 * It fires only when the harness could not clean up. The `sh` watchdog also fires when node was
 * killed with SIGKILL and none of its handlers ran; the Windows timer dies with node.
 */
export const FIREFOX_LIFETIME_SECONDS = 900;

/**
 * Starts a watchdog that SIGKILLs the process group whose id is the wrapper's own pid ($$, which
 * a subshell keeps) after $1 seconds, then execs Firefox, which so keeps that pid. The spawn is
 * detached, so that group is Firefox's alone. Named by id rather than `kill 0` on purpose: were
 * the spawn ever not detached, `kill 0` would kill the caller's group (the test runner, the
 * shell); a group id that does not exist is only an ESRCH. The watchdog holds no pipe open, so it
 * cannot keep node waiting, and it stays a member of the group until it fires, so the id cannot
 * be reused under it.
 *
 * Not `timeout -s KILL`: GNU timeout signals the whole group, but uutils coreutils' timeout
 * (0.8.0) sends the KILL to the command only, which was measured leaving a grandchild running.
 */
const LIFETIME_WRAPPER =
  'lifetime=$1; shift; (sleep "$lifetime"; kill -s KILL -- "-$$") </dev/null >/dev/null 2>&1 & exec "$@"';

const TAIL_BYTES = 8 * 1024;
// Holds a whole start and extension install with FOXLEASH_E2E_FIREFOX_LOGS on.
const FIREFOX_LOGS_TAIL_BYTES = 64 * 1024;
/** How many of the extension's warning lines a failure message shows, the last ones. */
const WARNING_LINES = 100;
/** How much of each of those lines it keeps. */
const WARNING_LINE_CHARACTERS = 2_000;
/** How a line of the extension's `warn()` starts in Firefox's console echo (stdout). */
const WARNING_START = 'console.warn: "{\\"event\\":';
const LISTEN_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 5_000;
// Windows only. With the first wait, two queries of the processes left and one kill that hangs,
// about 42 s: inside the 60 s of a teardown hook.
const SECOND_CLOSE_TIMEOUT_MS = 10_000;
export const REMAINS_QUERY_TIMEOUT_MS = 8_000;
const TASKKILL_TIMEOUT_MS = 10_000;
// PowerShell's first start on a fresh Windows machine can take seconds.
const CIM_TIMEOUT_MS = 30_000;
/** How much of a process's command line the teardown's messages show. */
const COMMAND_LINE_CHARACTERS = 200;
/**
 * How much of a tool's or a query's own message they show. taskkill writes about 90 characters for
 * each process, and the tree's root last.
 */
const NOTE_CHARACTERS = 4_000;
/** How long a page may take to load, or to show what a test waits for. */
export const PAGE_TIMEOUT_MS = 15_000;
/** WebDriver key values for the keys tests press with `keys`. */
export const KEY = {
  tab: "\uE004",
  enter: "\uE007",
  shift: "\uE008",
  alt: "\uE00A",
  f10: "\uE03A",
} as const;
// Below the 60 s per-test timeout, so a helper whose commands stall fails with its own message.
const HELPER_TIMEOUT_MS = 20_000;
// How long discardTab waits for the session store to hold the tab's page, below HELPER_TIMEOUT_MS.
const SESSION_STORE_TIMEOUT_MS = 10_000;
// How long fillCreditCard and previewCreditCard wait for Firefox to identify the card form, below
// HELPER_TIMEOUT_MS.
const IDENTIFY_TIMEOUT_MS = 10_000;
const POLL_MS = 100;
// The WebDriver web element identifier, the key of an element reference.
const ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";
// press and release share one pointer source, so Marionette keeps the button held between them.
const MOUSE = { type: "pointer", id: "mouse", parameters: { pointerType: "mouse" } };
// Firefox stripes the address bar and shows a robot icon on a window WebDriver controls (its
// urlbar.css, :root[remotecontrol]); users never see either.
const HIDE_REMOTE_CONTROL = `:root[remotecontrol] #remote-control-box { visibility: collapse !important; }
:root[remotecontrol] #urlbar > .urlbar-background { background-image: none !important; }
`;

// An empty form action origin matches any form on the origin.
const SAVE_LOGIN = `const [origin, username, password] = arguments;
const login = Cc["@mozilla.org/login-manager/loginInfo;1"].createInstance(Ci.nsILoginInfo);
login.init(origin, "", null, username, password, "", "");
return Services.logins.addLoginAsync(login).then(() => null);`;
const REMOVE_LOGINS = "return Services.logins.removeAllUserFacingLoginsAsync().then(() => null);";
// Firefox's add-on manager logs only to the Browser Console; this gives its logger the stdout
// appender the remote agent's loggers have, once however often it runs.
const DUMP_ADDON_LOG = `const { Log } = ChromeUtils.importESModule("resource://gre/modules/Log.sys.mjs");
const addons = Log.repository.getLogger("addons");
if (!addons.ownAppenders.some((appender) => appender instanceof Log.DumpAppender)) {
  addons.addAppender(new Log.DumpAppender(new Log.BasicFormatter()));
}`;
// Fills or previews a card through the tab's form autofill actor with `method`: autofillFields is
// what a pick from Firefox's card pop-up calls, previewFields what highlighting an entry in it
// calls. A stored card's number is encrypted with the OS key store: none on a machine without a
// keyring, the developer's own one otherwise. The profile has a stored card's fields, the number
// unencrypted.
const AUTOFILL_CREDIT_CARD = `const [url, card, timeoutMs, method] = arguments;
const { setTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
const { CreditCardRecord } = ChromeUtils.importESModule(
  "resource://gre/modules/shared/CreditCardRecord.sys.mjs",
);
const tab = gBrowser.tabs.find((candidate) => candidate.linkedBrowser.currentURI.spec === url);
if (tab === undefined) throw new Error("no tab shows " + url);
const actor = tab.linkedBrowser.browsingContext.currentWindowGlobal.getActor("FormAutofill");
const deadline = Date.now() + timeoutMs;
async function numberField() {
  for (;;) {
    const field = [...actor.sectionsByRootId.values()]
      .flat()
      .flatMap((section) => section.fieldDetails)
      .find((detail) => detail.fieldName === "cc-number");
    if (field !== undefined) return field;
    if (Date.now() >= deadline) throw new Error("Firefox identified no card number field in " + url);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
const profile = {
  "cc-name": card.name,
  "cc-number": card.number,
  "cc-exp-month": card.expiryMonth,
  "cc-exp-year": card.expiryYear,
};
CreditCardRecord.computeFields(profile);
return numberField().then((field) => actor[method](field.elementId, profile)).then(() => null);`;
// The permission a user's pop-up exception for a site stores.
const ALLOW_POPUPS = `const [origin] = arguments;
const principal = Services.scriptSecurityManager.createContentPrincipalFromOrigin(origin);
Services.perms.addFromPrincipal(principal, "popup", Services.perms.ALLOW_ACTION);
return null;`;
const RESET_POPUPS = `const [origin] = arguments;
const principal = Services.scriptSecurityManager.createContentPrincipalFromOrigin(origin);
Services.perms.removeFromPrincipal(principal, "popup");
return null;`;
const BLOCKED_POPUPS = `const [url] = arguments;
const tab = gBrowser.tabs.find((candidate) => candidate.linkedBrowser.currentURI.spec === url);
if (tab === undefined) throw new Error("no tab shows " + url);
return tab.linkedBrowser.popupAndRedirectBlocker.getBlockedPopupCount();`;
// Firefox 153 ESR installs the session store modules under resource:///modules/sessionstore/;
// later versions under moz-src:///browser/components/sessionstore/.
const IMPORT_SESSION_STORE = `function importSessionStore(file) {
  try {
    return ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/" + file);
  } catch (srcError) {
    try {
      return ChromeUtils.importESModule("resource:///modules/sessionstore/" + file);
    } catch (resourceError) {
      throw new Error(srcError.message + "; " + resourceError.message);
    }
  }
}
`;
// Unloads the tab showing a URL, in any window, as Firefox does to save memory, after flushing its
// session store (which saves the form data) until the store holds that page as the tab's current
// entry. After a flush and the unload, the store has held an about:blank entry after the page as
// the current one, and selecting the tab then loaded about:blank. Firefox refuses to unload the
// selected tab.
const DISCARD_TAB = `${IMPORT_SESSION_STORE}const [url, timeoutMs] = arguments;
const found = [...Services.wm.getEnumerator("navigator:browser")]
  .flatMap((win) => [...win.gBrowser.tabs].map((tab) => ({ win, tab })))
  .find(({ tab }) => tab.linkedBrowser.currentURI.spec === url);
if (found === undefined) throw new Error("no tab shows " + url);
const { win, tab } = found;
const { TabStateFlusher } = importSessionStore("TabStateFlusher.sys.mjs");
const { SessionStore } = importSessionStore("SessionStore.sys.mjs");
const { setTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
const deadline = Date.now() + timeoutMs;
function stored() {
  const { entries = [], index } = JSON.parse(SessionStore.getTabState(tab));
  return { index, entries: entries.map((entry) => entry.url), current: entries[index - 1]?.url };
}
async function flushed() {
  for (;;) {
    // As the store's own history listener does, so the flush collects the whole history again: a
    // flush alone brings only history changes the store has not collected yet.
    tab.linkedBrowser.frameLoader.requestSHistoryUpdate();
    await TabStateFlusher.flush(tab.linkedBrowser);
    const state = stored();
    if (state.current === url) return;
    if (Date.now() >= deadline) {
      throw new Error("the session store never held " + url + " as the current entry: " +
        JSON.stringify(state));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
return flushed().then(() => {
  if (!win.gBrowser.discardBrowser(tab, true)) throw new Error("Firefox did not unload " + url);
  const state = stored();
  if (state.current !== url) {
    throw new Error("Firefox unloaded " + url + " with the session store at " +
      JSON.stringify(state));
  }
  return null;
});`;
// Collects every loaded tab's whole history into the session store first, in every window (an
// unloaded tab has no frame loader), then finds the tab by its stored history, so a tab showing
// about:blank is found.
const SESSION_HISTORY = `${IMPORT_SESSION_STORE}const [url] = arguments;
const { TabStateFlusher } = importSessionStore("TabStateFlusher.sys.mjs");
const { SessionStore } = importSessionStore("SessionStore.sys.mjs");
const allTabs = [...Services.wm.getEnumerator("navigator:browser")].flatMap((win) => [...win.gBrowser.tabs]);
return Promise.all(
  allTabs
    .filter((tab) => tab.linkedBrowser.frameLoader)
    .map((tab) => {
      tab.linkedBrowser.frameLoader.requestSHistoryUpdate();
      return TabStateFlusher.flush(tab.linkedBrowser);
    }),
).then(() => {
  const held = allTabs
    .map((tab) => JSON.parse(SessionStore.getTabState(tab)))
    .filter(({ entries = [] }) => entries.some((entry) => entry.url === url));
  if (held.length !== 1) throw new Error(held.length + " tabs hold " + url);
  const [{ entries, index }] = held;
  return { index, entries: entries.map((entry) => entry.url) };
});`;
// Collects every loaded tab's whole history and state into the session store, in every window, so
// a quit right after writes them all to the session file. An unloaded tab has no frame loader.
const FLUSH_ALL_TABS = `${IMPORT_SESSION_STORE}const { TabStateFlusher } = importSessionStore("TabStateFlusher.sys.mjs");
const flushes = [];
for (const window of Services.wm.getEnumerator("navigator:browser")) {
  for (const tab of window.gBrowser.tabs) {
    if (!tab.linkedBrowser.frameLoader) continue;
    tab.linkedBrowser.frameLoader.requestSHistoryUpdate();
    flushes.push(TabStateFlusher.flush(tab.linkedBrowser));
  }
}
return Promise.all(flushes).then(() => null);`;
const SAVED_LOGINS = "return Services.logins.getAllLogins().then((logins) => logins.length);";
const EXTENSION_PROCESSES =
  'return ChromeUtils.requestProcInfo().then((info) => info.children.filter((child) => child.type === "extension").map((child) => child.pid));';

/** The extension's internal UUID, pinned in user.js, so its pages have known URLs. */
export const EXTENSION_UUID = "6c1f9a52-3d8e-4b7a-9f20-5e4d1c3b2a10";

/**
 * A host name the test profile resolves to this computer (network.dns.localDomains). Firefox
 * does not count it as a loopback address, so it treats it like a server on the network.
 */
export const LAN_HOST = "lan.test";

export interface FirefoxOutput {
  stdout: string;
  stderr: string;
  /** How much of each stream the tails keep. */
  tailBytes: number;
  /** The extension's warning lines, the last WARNING_LINES. */
  warnings: string[];
}

/** A browsing context, a tab or a frame, and the URL of its document. */
export interface BrowsingContext {
  context: string;
  url: string;
}

/** A credit card, as Firefox's form autofill stores one. */
export interface CreditCard {
  name: string;
  number: string;
  expiryMonth: number;
  expiryYear: number;
}

export interface Firefox {
  /** Firefox's process id, which is also the id of its process group. */
  readonly pid: number;
  /** Installs the unpacked extension in `path` as a temporary add-on and returns its id. */
  installExtension(path: string): Promise<string>;
  /** The URL of a file in the installed extension, such as its settings page. */
  extensionUrl(path: string): string;
  contexts(): Promise<BrowsingContext[]>;
  /** The browsing contexts of a tab's frames, the direct children of its document. */
  frames(context: string): Promise<BrowsingContext[]>;
  /**
   * Opens `url` in a new tab, as a user would, and returns the tab's context once it loaded. The
   * page gets `timeoutMs` to finish loading, PAGE_TIMEOUT_MS unless given, within the helper's own
   * limit.
   */
  openContext(url: string, timeoutMs?: number): Promise<string>;
  /** Opens a window in the background, without loading a page, and returns its tab's context. */
  openWindow(): Promise<string>;
  /** Loads `url` in a tab, as a user would, and returns once it has loaded. */
  navigate(context: string, url: string): Promise<void>;
  /** Evaluates `expression` in the tab's page, awaiting a promise, and returns a primitive. */
  evaluate(context: string, expression: string): Promise<unknown>;
  /** The tab's viewport as Firefox draws it, a base64 PNG, taken without Foxleash. */
  captureViewport(context: string): Promise<string>;
  /** Clicks the first element matching `cssSelector` with real (trusted) input. */
  click(context: string, cssSelector: string): Promise<void>;
  /** Presses the mouse button on the first element matching `cssSelector` until release. */
  press(context: string, cssSelector: string): Promise<void>;
  /** Releases the mouse button that `press` holds down. */
  release(context: string): Promise<void>;
  /**
   * Presses each key, or each chord of keys held together, with real (trusted) input in the tab,
   * after the switch `click` sends. A key is a character or a `KEY` value.
   */
  keys(context: string, keys: readonly (string | readonly string[])[]): Promise<void>;
  /**
   * Shows and focuses the tab with the Marionette switch that `click` sends before it clicks.
   * BiDi's `browsingContext.activate` refuses extension pages.
   */
  activate(context: string): Promise<void>;
  closeContext(context: string): Promise<void>;
  /** Closes the tab, unless it is gone already, as a session's end closes its own pages. */
  closeContextIfOpen(context: string): Promise<void>;
  /**
   * Watches the tab for a user prompt. A page's beforeunload prompt stays open for the watch to
   * answer only in a Firefox launched with `holdBeforeUnloadPrompts`.
   */
  watchPrompt(context: string): Promise<PromptWatch>;
  /** Saves a login for `origin` that Firefox fills into any form on it. */
  saveLogin(origin: string, username: string, password: string): Promise<void>;
  /** Removes every saved login. */
  removeLogins(): Promise<void>;
  /** How many logins Firefox has saved. */
  savedLogins(): Promise<number>;
  /** The id of Firefox's extension process, which runs every add-on's background page. */
  extensionProcessId(): Promise<number>;
  /**
   * Fills `card` into the card form of the tab's page as Firefox's form autofill does when the
   * user picks a saved card from the card number field's pop-up. It first focuses that field,
   * `numberSelector`, with a trusted click, which makes Firefox identify the form's fields.
   * Firefox stores no card.
   */
  fillCreditCard(context: string, numberSelector: string, card: CreditCard): Promise<void>;
  /**
   * Previews `card` in the card form of the tab's page as Firefox does while the user highlights
   * a saved card in the card number field's pop-up: nothing is filled in. It first focuses that
   * field, `numberSelector`, as fillCreditCard does. Firefox stores no card.
   */
  previewCreditCard(context: string, numberSelector: string, card: CreditCard): Promise<void>;
  /** Allows pop-ups for `origin`, as a user's pop-up exception for a site does. */
  allowPopups(origin: string): Promise<void>;
  /** Removes the pop-up exception for `origin`, so Firefox's pop-up blocker applies again. */
  resetPopups(origin: string): Promise<void>;
  /** How many pop-ups Firefox has blocked in the tab showing `url`. Throws when no tab shows it. */
  blockedPopups(url: string): Promise<number>;
  /**
   * Unloads the tab showing `url`, as Firefox does to save memory; selecting it loads it again.
   * Firefox does not unload the selected tab. Throws, with what Firefox's session store held,
   * when the store does not hold `url` as the tab's current entry.
   */
  discardTab(url: string): Promise<void>;
  /**
   * The session history Firefox's session store holds for the one tab whose history includes
   * `url`: its entries' URLs and the 1-based index of the current one.
   */
  sessionHistory(url: string): Promise<{ index: number; entries: string[] }>;
  /** Resolves with the first tab that matches, polling until `timeoutMs`. */
  waitForContext(
    predicate: (context: BrowsingContext) => boolean,
    timeoutMs: number,
  ): Promise<string>;
  output(): FirefoxOutput;
  /**
   * Flushes every loaded tab's state into the session store, quits Firefox as File > Quit does,
   * and resolves once Firefox has exited with code 0, so the session store has written its file.
   * Firefox's process group is killed afterwards either way (the lifetime watchdog is still in
   * it). Rejects when Firefox refuses to quit, does not exit within the deadline, or exits with
   * another code or a signal, and at once when Firefox was already quit or closed.
   */
  quit(): Promise<void>;
  /**
   * Kills Firefox's process group. After `quit()`, only waits for the quit's teardown, without
   * its error and without signalling the group again.
   */
  close(): Promise<void>;
}

/** A watch on one tab for a user prompt, such as a page's beforeunload prompt. */
export interface PromptWatch {
  /**
   * Resolves with the prompt's type, such as "beforeunload", once one opened in the tab after
   * the watch began.
   */
  opened(): Promise<string>;
  /**
   * Answers the open prompt with BiDi's browsingContext.handleUserPrompt; for a beforeunload
   * prompt, true leaves the page.
   */
  answer(accept: boolean): Promise<void>;
}

export interface LaunchOptions {
  binary: string;
  profileDir: string;
  env: Record<string, string>;
  /** Where Firefox saves downloads. */
  downloadDir: string;
  lifetimeSeconds?: number;
  /**
   * Leaves a page's beforeunload prompt open for the test to answer, instead of WebDriver
   * accepting it at once, and shows it without a click on the page first.
   */
  holdBeforeUnloadPrompts?: boolean;
  /**
   * Starts with the windows and tabs of the last session, as Firefox's "Open previous windows
   * and tabs" setting does.
   */
  restoreSession?: boolean;
  /**
   * Installs the extension without its optional access to websites, as when the user turned off
   * "Access your data for all websites" in about:addons. Firefox then grants
   * `permissions.request` without its prompt, which WebDriver cannot answer.
   */
  withholdSiteAccess?: boolean;
  /**
   * Firefox runs headless unless this is false. False draws its window on the X display named by
   * `DISPLAY` and hides the marks Firefox puts on a window WebDriver controls, for screenshots of
   * the whole window.
   */
  headless?: boolean;
}

/**
 * Starts Firefox, headless unless `headless` is false, in its own process group under a hard
 * lifetime, opens the WebDriver session over Marionette as soon as it listens, so this run holds
 * Firefox's single session from the start, and connects BiDi to that session. BiDi does
 * everything it can; Marionette only sends input (clicks, mouse presses, keys) and brings a tab to
 * the front, because BiDi has no input in extension pages and does not activate them (ADR 0008).
 * Any failure kills the group before it rejects.
 */
export async function launchFirefox({
  binary,
  profileDir,
  env,
  downloadDir,
  lifetimeSeconds = FIREFOX_LIFETIME_SECONDS,
  holdBeforeUnloadPrompts = false,
  restoreSession = false,
  withholdSiteAccess = false,
  headless = true,
}: LaunchOptions): Promise<Firefox> {
  const firefoxLogs = env.FOXLEASH_E2E_FIREFOX_LOGS === "1";
  writeFileSync(
    join(profileDir, "user.js"),
    buildUserJs(
      downloadDir,
      holdBeforeUnloadPrompts,
      restoreSession,
      withholdSiteAccess,
      headless,
      firefoxLogs,
    ),
  );
  if (!headless) {
    mkdirSync(join(profileDir, "chrome"), { recursive: true });
    writeFileSync(join(profileDir, "chrome", "userChrome.css"), HIDE_REMOTE_CONTROL);
  }
  const firefoxArgs = [
    ...(headless ? ["--headless"] : []),
    "--no-remote",
    "--profile",
    profileDir,
    "--remote-debugging-port=0",
    "--marionette",
    // WebDriver may open and script extension pages only with system access. Firefox 159 and
    // later also need MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1 in their environment (set below).
    "--remote-allow-system-access",
  ];
  // No crash reporter: its helper process puts itself in a session and process group of its own,
  // out of reach of the group kill and the watchdog, and a crash would write a minidump outside
  // the throwaway profile and try to upload it.
  const firefoxEnv = {
    ...env,
    MOZ_CRASHREPORTER_DISABLE: "1",
    MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1",
    // Firefox then draws on the X display in DISPLAY, also when started from a Wayland session.
    ...(headless ? {} : { MOZ_ENABLE_WAYLAND: "0" }),
  };
  const child =
    process.platform === "win32"
      ? spawnWindowsFirefox(binary, firefoxArgs, firefoxEnv, lifetimeSeconds)
      : spawn(
          "sh",
          ["-c", LIFETIME_WRAPPER, "foxleash-e2e", String(lifetimeSeconds), binary, ...firefoxArgs],
          { detached: true, stdio: ["ignore", "pipe", "pipe"], env: firefoxEnv },
        );
  track(child);

  const tailBytes = firefoxLogs ? FIREFOX_LOGS_TAIL_BYTES : TAIL_BYTES;
  const stdoutTail = tailBuffer(tailBytes);
  const stderrTail = tailBuffer(tailBytes);
  const warnings: string[] = [];
  const stdoutLines = lineSplitter((line) => collectWarning(warnings, line));
  const stderrLines = lineSplitter((line) => collectWarning(warnings, line));
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdoutTail.push(chunk);
    stdoutLines.push(chunk);
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrTail.push(chunk);
    stderrLines.push(chunk);
  });
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
  });
  // 'exit', not 'close', for the exit status: 'close' waits until every process holding Firefox's
  // output pipes has exited, and its content processes inherit them.
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  function output(): FirefoxOutput {
    return {
      stdout: stdoutTail.read(),
      stderr: stderrTail.read(),
      tailBytes,
      warnings: [...warnings],
    };
  }

  let marionette: Marionette | undefined;
  let bidi: Bidi | undefined;
  let browserPid: number | undefined;
  try {
    // Each line can be on either stream; a tail can roll past one line before the other comes.
    const streams = [stdoutTail.read, stderrTail.read];
    const [, port] = await Promise.all([
      waitForLine(child, streams, parseListeningLine, "the BiDi listening line"),
      waitForLine(child, streams, parseMarionettePort, "the Marionette listening line"),
    ]);
    marionette = await connectMarionette(port);
    const created = await marionette.send("WebDriver:NewSession", {
      webSocketUrl: true,
      ...(holdBeforeUnloadPrompts ? { unhandledPromptBehavior: { beforeUnload: "ignore" } } : {}),
    });
    browserPid = browserPidOf(created);
    bidi = await connectBidi(webSocketUrlOf(created));
  } catch (error: unknown) {
    killGroupSync(child);
    untrack(child);
    bidi?.close();
    marionette?.close();
    throw new Error(`Firefox did not start: ${messageOf(error)}${describeOutput(output())}`, {
      cause: error,
    });
  }
  const session = bidi;
  const input = marionette;

  async function evaluate(context: string, expression: string): Promise<unknown> {
    const result = await session.send("script.evaluate", {
      expression,
      target: { context },
      awaitPromise: true,
      resultOwnership: "none",
    });
    return primitiveOf(result, expression);
  }

  // Never `wait: "complete"`: Firefox sends no navigation events for extension pages. Right after
  // `wait: "none"` the old document can still answer, so the URL must match too.
  async function load(context: string, url: string, timeoutMs = PAGE_TIMEOUT_MS): Promise<void> {
    await session.send("browsingContext.navigate", { context, url, wait: "none" });
    const expected = `complete ${new URL(url).href}`;
    await pollUntil(
      async () => {
        const state = await evaluate(context, 'document.readyState + " " + location.href');
        if (state === expected) return true;
        throw new Error(`the tab is at ${JSON.stringify(state)}`);
      },
      timeoutMs,
      `${url} to load`,
    );
  }

  async function contexts(): Promise<BrowsingContext[]> {
    const result = await session.send("browsingContext.getTree", { maxDepth: 0 });
    const tree: unknown = isRecord(result) ? result.contexts : undefined;
    if (!Array.isArray(tree)) {
      throw new Error(`browsingContext.getTree returned ${JSON.stringify(result)}`);
    }
    return tree.map(browsingContextOf);
  }

  /**
   * Firefox's create also waits until the tab selected before reports itself hidden, and fails
   * with "no such frame" when that tab closes meanwhile, as a session's end closes its tabs a
   * moment after the session closed. The new tab is open and selected by then, so it is taken
   * from the tree.
   */
  async function createSelectedTab(): Promise<string> {
    const before = new Set((await contexts()).map(({ context }) => context));
    try {
      const created = await session.send("browsingContext.create", { type: "tab" });
      const context = isRecord(created) ? created.context : undefined;
      if (typeof context !== "string") {
        throw new Error(`browsingContext.create returned ${JSON.stringify(created)}`);
      }
      return context;
    } catch (error: unknown) {
      if (!isNoSuchFrame(error)) throw error;
      const after = await contexts().catch(() => undefined);
      const added = after?.filter(({ context }) => !before.has(context));
      if (added?.length !== 1 || added[0]?.url !== "about:blank") throw error;
      return added[0].context;
    }
  }

  async function frames(context: string): Promise<BrowsingContext[]> {
    const result = await session.send("browsingContext.getTree", { root: context });
    const tree: unknown = isRecord(result) ? result.contexts : undefined;
    const top: unknown = Array.isArray(tree) ? tree[0] : undefined;
    const children: unknown = isRecord(top) ? top.children : undefined;
    if (!Array.isArray(children)) {
      throw new Error(`browsingContext.getTree returned ${JSON.stringify(result)}`);
    }
    return children.map(browsingContextOf);
  }

  async function switchTo(context: string): Promise<void> {
    await input.send("WebDriver:SwitchToWindow", { handle: context });
  }

  async function clickElement(context: string, cssSelector: string): Promise<void> {
    const element = await findElement(context, cssSelector);
    await input.send("WebDriver:ElementClick", { id: element });
  }

  async function findElement(context: string, cssSelector: string): Promise<string> {
    await switchTo(context);
    let found: unknown;
    try {
      found = await input.send("WebDriver:FindElement", {
        using: "css selector",
        value: cssSelector,
      });
    } catch (error: unknown) {
      throw new Error(`cannot find ${cssSelector}: ${messageOf(error)}`, { cause: error });
    }
    const element = isRecord(found) && isRecord(found.value) ? found.value[ELEMENT_KEY] : "";
    if (typeof element !== "string" || element === "") {
      throw new Error(`WebDriver:FindElement returned ${JSON.stringify(found)}`);
    }
    return element;
  }

  async function pressElement(context: string, cssSelector: string): Promise<void> {
    const element = await findElement(context, cssSelector);
    await input.send("WebDriver:PerformActions", {
      actions: [
        {
          ...MOUSE,
          actions: [
            { type: "pointerMove", origin: { [ELEMENT_KEY]: element }, x: 0, y: 0 },
            { type: "pointerDown", button: 0 },
          ],
        },
      ],
    });
  }

  async function releasePointer(context: string): Promise<void> {
    await switchTo(context);
    await input.send("WebDriver:PerformActions", {
      actions: [{ ...MOUSE, actions: [{ type: "pointerUp", button: 0 }] }],
    });
  }

  // A chord's keys go down in order and come up in reverse, so every key ends released.
  async function pressKeys(
    context: string,
    keys: readonly (string | readonly string[])[],
  ): Promise<void> {
    await switchTo(context);
    const actions = keys.flatMap((entry) => {
      const chord = typeof entry === "string" ? [entry] : entry;
      return [
        ...chord.map((value) => ({ type: "keyDown", value })),
        ...chord.toReversed().map((value) => ({ type: "keyUp", value })),
      ];
    });
    await input.send("WebDriver:PerformActions", {
      actions: [{ type: "key", id: "keyboard", actions }],
    });
  }

  // Runs `script` with Firefox's privileges, awaiting a promise it returns.
  async function chrome(script: string, args: unknown[]): Promise<void> {
    await chromeResponse(script, args);
  }

  // As chrome, resolving with Marionette's response, `{ value }`. Back to content after, which
  // click's commands need.
  async function chromeResponse(script: string, args: unknown[]): Promise<unknown> {
    await input.send("Marionette:SetContext", { value: "chrome" });
    try {
      return await input.send("WebDriver:ExecuteScript", { script, args });
    } finally {
      await input.send("Marionette:SetContext", { value: "content" });
    }
  }

  async function autofillCard(
    context: string,
    numberSelector: string,
    card: CreditCard,
    method: "autofillFields" | "previewFields",
  ): Promise<void> {
    const url = (await contexts()).find((candidate) => candidate.context === context)?.url;
    if (url === undefined) throw new Error(`no tab ${context}`);
    await clickElement(context, numberSelector);
    await chrome(AUTOFILL_CREDIT_CARD, [url, card, IDENTIFY_TIMEOUT_MS, method]);
  }

  async function quitAndTearDown(): Promise<void> {
    const failures: unknown[] = [];
    try {
      await withDeadline(quitGracefully(), HELPER_TIMEOUT_MS, "Firefox to quit");
    } catch (error: unknown) {
      failures.push(error);
    }
    try {
      await tearDown();
    } catch (error: unknown) {
      failures.push(error);
    }
    if (failures.length > 0) {
      throw new Error(
        `Firefox did not quit cleanly: ${failures.map(messageOf).join("; then ")}${describeOutput(output())}`,
        { cause: failures[0] },
      );
    }
  }

  // Not ExecuteScript with Services.startup.quit: the script's reply races the shutdown.
  // Marionette answers Quit once the quit-application topic fires, and turns a quit that something
  // cancelled into a forced one, which it reports.
  async function quitGracefully(): Promise<void> {
    await chrome(FLUSH_ALL_TABS, []);
    const reply = await input.send("Marionette:Quit", { flags: ["eAttemptQuit"] });
    if (!isRecord(reply) || reply.cause !== "shutdown" || reply.forced !== false) {
      throw new Error(`Marionette:Quit returned ${JSON.stringify(reply)}`);
    }
    const { code, signal } = await exited;
    if (code !== 0 || signal !== null) {
      throw new Error(`Firefox exited with code ${code}, signal ${signal}`);
    }
  }

  // Also after a quit: Firefox's content processes can outlive it, and the watchdog would.
  async function tearDown(): Promise<void> {
    try {
      await endFirefox({
        kill: () => killGroupSync(child),
        closed,
        hasExited: () => hasExited(child),
        childPid: child.pid,
        browserPid,
        binary,
      });
    } finally {
      untrack(child);
      session.close();
      input.close();
    }
  }

  let closing: Promise<void> | undefined;
  // Set by quit(). Once the group is gone its id can lead another group, so close() must not
  // signal it again.
  let quitting: Promise<void> | undefined;
  const { pid } = child;
  // Firefox answered above, so its spawn did not fail.
  if (pid === undefined) throw new Error("Firefox has no process id");
  return {
    pid,
    async installExtension(path) {
      if (firefoxLogs) await chrome(DUMP_ADDON_LOG, []);
      const result = await session.send("webExtension.install", {
        extensionData: { type: "path", path },
      });
      const extension = isRecord(result) ? result.extension : undefined;
      if (typeof extension !== "string") {
        throw new Error(`webExtension.install returned ${JSON.stringify(result)}`);
      }
      return extension;
    },
    extensionUrl: (path) => `moz-extension://${EXTENSION_UUID}/${path}`,
    contexts,
    frames,
    openContext(url, timeoutMs = PAGE_TIMEOUT_MS) {
      return withDeadline(
        (async () => {
          const context = await createSelectedTab();
          try {
            await load(context, url, timeoutMs);
          } catch (error: unknown) {
            await session.send("browsingContext.close", { context }).catch(() => {});
            throw error;
          }
          return context;
        })(),
        HELPER_TIMEOUT_MS,
        `openContext ${url}`,
      );
    },
    openWindow() {
      return withDeadline(
        (async () => {
          const created = await session.send("browsingContext.create", {
            type: "window",
            background: true,
          });
          const context = isRecord(created) ? created.context : undefined;
          if (typeof context !== "string") {
            throw new Error(`browsingContext.create returned ${JSON.stringify(created)}`);
          }
          return context;
        })(),
        HELPER_TIMEOUT_MS,
        "openWindow",
      );
    },
    navigate(context, url) {
      return withDeadline(load(context, url), HELPER_TIMEOUT_MS, `navigate ${context} ${url}`);
    },
    evaluate,
    captureViewport(context) {
      return withDeadline(
        (async () => {
          const result = await session.send("browsingContext.captureScreenshot", { context });
          const data = isRecord(result) ? result.data : undefined;
          if (typeof data !== "string") {
            throw new Error(`browsingContext.captureScreenshot returned ${JSON.stringify(result)}`);
          }
          return data;
        })(),
        HELPER_TIMEOUT_MS,
        `captureViewport ${context}`,
      );
    },
    click(context, cssSelector) {
      return withDeadline(
        clickElement(context, cssSelector),
        HELPER_TIMEOUT_MS,
        `click ${context} ${cssSelector}`,
      );
    },
    press(context, cssSelector) {
      return withDeadline(
        pressElement(context, cssSelector),
        HELPER_TIMEOUT_MS,
        `press ${context} ${cssSelector}`,
      );
    },
    release(context) {
      return withDeadline(releasePointer(context), HELPER_TIMEOUT_MS, `release ${context}`);
    },
    keys(context, keys) {
      return withDeadline(pressKeys(context, keys), HELPER_TIMEOUT_MS, `keys ${context}`);
    },
    activate(context) {
      // The same switch as click's, so a click right after this changes neither focus nor
      // visibility.
      return withDeadline(switchTo(context), HELPER_TIMEOUT_MS, `activate ${context}`);
    },
    async closeContext(context) {
      await session.send("browsingContext.close", { context });
    },
    async closeContextIfOpen(context) {
      try {
        await session.send("browsingContext.close", { context });
      } catch (error: unknown) {
        if (!isNoSuchFrame(error)) throw error;
      }
    },
    async watchPrompt(context) {
      const { promise, resolve } = Promise.withResolvers<string>();
      const stop = session.onEvent((method, params) => {
        if (method !== "browsingContext.userPromptOpened") return;
        if (!isRecord(params) || params.context !== context) return;
        stop();
        resolve(String(params.type));
      });
      try {
        await session.send("session.subscribe", { events: ["browsingContext.userPromptOpened"] });
      } catch (error: unknown) {
        stop();
        throw error;
      }
      return {
        opened: () => withDeadline(promise, PAGE_TIMEOUT_MS, `a user prompt in ${context}`),
        answer: (accept) =>
          withDeadline(
            session
              .send("browsingContext.handleUserPrompt", { context, accept })
              .then(() => undefined),
            HELPER_TIMEOUT_MS,
            `answering the user prompt in ${context}`,
          ),
      };
    },
    saveLogin(origin, username, password) {
      return withDeadline(
        chrome(SAVE_LOGIN, [origin, username, password]),
        HELPER_TIMEOUT_MS,
        `saveLogin ${origin}`,
      );
    },
    removeLogins() {
      return withDeadline(chrome(REMOVE_LOGINS, []), HELPER_TIMEOUT_MS, "removeLogins");
    },
    extensionProcessId() {
      return withDeadline(
        chromeResponse(EXTENSION_PROCESSES, []).then((response) => {
          const pids: unknown = isRecord(response) ? response.value : undefined;
          const pid: unknown = Array.isArray(pids) && pids.length === 1 ? pids[0] : undefined;
          if (typeof pid !== "number") {
            throw new Error(`extensionProcessId returned ${JSON.stringify(response)}`);
          }
          return pid;
        }),
        HELPER_TIMEOUT_MS,
        "extensionProcessId",
      );
    },
    savedLogins() {
      return withDeadline(
        chromeResponse(SAVED_LOGINS, []).then((response) => {
          const count = isRecord(response) ? response.value : undefined;
          if (typeof count !== "number") {
            throw new Error(`savedLogins returned ${JSON.stringify(response)}`);
          }
          return count;
        }),
        HELPER_TIMEOUT_MS,
        "savedLogins",
      );
    },
    fillCreditCard(context, numberSelector, card) {
      return withDeadline(
        autofillCard(context, numberSelector, card, "autofillFields"),
        HELPER_TIMEOUT_MS,
        `fillCreditCard ${context} ${numberSelector}`,
      );
    },
    previewCreditCard(context, numberSelector, card) {
      return withDeadline(
        autofillCard(context, numberSelector, card, "previewFields"),
        HELPER_TIMEOUT_MS,
        `previewCreditCard ${context} ${numberSelector}`,
      );
    },
    allowPopups(origin) {
      return withDeadline(
        chrome(ALLOW_POPUPS, [origin]),
        HELPER_TIMEOUT_MS,
        `allowPopups ${origin}`,
      );
    },
    resetPopups(origin) {
      return withDeadline(
        chrome(RESET_POPUPS, [origin]),
        HELPER_TIMEOUT_MS,
        `resetPopups ${origin}`,
      );
    },
    blockedPopups(url) {
      return withDeadline(
        chromeResponse(BLOCKED_POPUPS, [url]).then((response) => {
          const count = isRecord(response) ? response.value : undefined;
          if (typeof count !== "number") {
            throw new Error(`blockedPopups ${url} returned ${JSON.stringify(response)}`);
          }
          return count;
        }),
        HELPER_TIMEOUT_MS,
        `blockedPopups ${url}`,
      );
    },
    discardTab(url) {
      return withDeadline(
        chrome(DISCARD_TAB, [url, SESSION_STORE_TIMEOUT_MS]),
        HELPER_TIMEOUT_MS,
        `discardTab ${url}`,
      );
    },
    sessionHistory(url) {
      return withDeadline(
        chromeResponse(SESSION_HISTORY, [url]).then((response) => {
          const value = isRecord(response) ? response.value : undefined;
          const index = isRecord(value) ? value.index : undefined;
          const entries = isRecord(value) ? value.entries : undefined;
          if (
            typeof index !== "number" ||
            !Array.isArray(entries) ||
            !entries.every((entry) => typeof entry === "string")
          ) {
            throw new Error(`sessionHistory ${url} returned ${JSON.stringify(response)}`);
          }
          return { index, entries };
        }),
        HELPER_TIMEOUT_MS,
        `sessionHistory ${url}`,
      );
    },
    waitForContext(predicate, timeoutMs) {
      return pollUntil(
        async () => {
          const all = await contexts();
          const match = all.find(predicate);
          if (match !== undefined) return match.context;
          throw new Error(`the tabs show ${JSON.stringify(all.map(({ url }) => url))}`);
        },
        timeoutMs,
        "a matching tab",
      );
    },
    output,
    quit() {
      if (closing !== undefined) return Promise.reject(new Error("Firefox is already closed"));
      closing = quitAndTearDown();
      quitting = closing.catch(() => {});
      return closing;
    },
    close() {
      if (quitting !== undefined) return quitting;
      closing ??= tearDown();
      return closing;
    },
  };
}

function browsingContextOf(entry: unknown): BrowsingContext {
  if (!isRecord(entry) || typeof entry.context !== "string" || typeof entry.url !== "string") {
    throw new Error(`browsingContext.getTree returned the context ${JSON.stringify(entry)}`);
  }
  return { context: entry.context, url: entry.url };
}

/** The throwaway profile's user.js. Every pref carries its reason. */
function buildUserJs(
  downloadDir: string,
  holdBeforeUnloadPrompts: boolean,
  restoreSession: boolean,
  withholdSiteAccess: boolean,
  headless: boolean,
  firefoxLogs: boolean,
): string {
  const prefs: Array<[string, string | number | boolean, string]> = [
    restoreSession
      ? [
          "browser.startup.page",
          3,
          "Open the last session's windows and tabs at startup, as the 'Open previous windows and tabs' setting does, for a test that restarts Firefox.",
        ]
      : [
          "browser.startup.page",
          0,
          "Start blank: the default about:home is a privileged page that fetches remote content.",
        ],
    [
      "browser.startup.homepage",
      "about:blank",
      "A blank home page, which a start with no session to restore opens: the default about:home is a privileged page that fetches remote content.",
    ],
    [
      "dom.disable_open_during_load",
      true,
      "Keep Firefox's pop-up blocker on, as it is for users: Firefox's remote agent turns it off unless the profile sets it.",
    ],
    [
      "extensions.webextensions.uuids",
      JSON.stringify({ [EXTENSION_ID]: EXTENSION_UUID }),
      "Pin the extension's internal UUID (Firefox's UUIDMap reads this pref), so its settings page has a known moz-extension: URL.",
    ],
    [
      "dom.confirm_repost.testing.always_accept",
      true,
      "Reloading a page a form sent with POST sends the form again without asking, so a test sees such a reload as a request to the server.",
    ],
    [
      "marionette.port",
      0,
      "Marionette listens on a free port and prints it, so runs never collide on 2828.",
    ],
    [
      "devtools.console.stdout.content",
      true,
      "Echo console output, the extension's warnings included, to stdout, whose tail a failing test shows.",
    ],
    [
      "browser.download.folderList",
      2,
      "Save downloads in the folder browser.download.dir names, not the default one.",
    ],
    [
      "browser.download.dir",
      downloadDir,
      "Downloads go into the test's temp home, never the developer's folder.",
    ],
    [
      "network.dns.localDomains",
      LAN_HOST,
      `Resolve ${LAN_HOST} to this computer, so a test reaches the fixture server under a site that is not a loopback address, as a server on the network is not.`,
    ],
    [
      "signon.autofillForms",
      true,
      "Fill saved logins into login forms on load; Firefox's remote agent sets its recommended false unless the profile sets it.",
    ],
    [
      "signon.rememberSignons",
      true,
      "Login autofill does nothing unless saving logins is on; the remote agent's recommended value is false.",
    ],
    [
      "signon.autofillForms.http",
      true,
      "The fixture server is plain http on 127.0.0.1, and Firefox fills saved logins into http pages only with this; its default is false.",
    ],
    [
      "extensions.formautofill.creditCards.enabled",
      true,
      "Fill credit cards into card forms, as Firefox does for users; Firefox's remote agent sets its recommended false unless the profile sets it.",
    ],
  ];
  if (holdBeforeUnloadPrompts) {
    prefs.push([
      "dom.require_user_interaction_for_beforeunload",
      false,
      "Show a page's beforeunload prompt without a click on the page first, so a test can make one appear.",
    ]);
  }
  if (withholdSiteAccess) {
    prefs.push([
      "extensions.originControls.grantByDefault",
      false,
      "Install the add-on without its optional access to websites, as when the user turned off 'Access your data for all websites'.",
    ]);
    prefs.push([
      "extensions.webextOptionalPermissionPrompts",
      false,
      "Grant permissions.request without Firefox's prompt, which WebDriver cannot answer.",
    ]);
  }
  if (!headless) {
    prefs.push([
      "toolkit.legacyUserProfileCustomizations.stylesheets",
      true,
      "Load the profile's chrome/userChrome.css, which hides the striped address bar and robot icon Firefox shows while WebDriver controls it, so a screenshot shows Firefox as users see it.",
    ]);
  }
  if (firefoxLogs) {
    prefs.push([
      "remote.log.level",
      "Trace",
      "Log each WebDriver command Firefox receives and each answer it sends, so a start that gets no answer shows the last command Firefox took.",
    ]);
    prefs.push([
      "extensions.logging.enabled",
      true,
      "Log the add-on manager's steps at Debug level, so an extension install that gets no answer shows how far it got.",
    ]);
  }
  return prefs
    .map(
      ([name, value, reason]) =>
        `// ${reason}\nuser_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});\n`,
    )
    .join("");
}

/**
 * Starts Firefox on Windows, which has neither `sh` nor process groups: the binary itself, with a
 * timer for its lifetime. Unlike the `sh` watchdog the timer dies with node; Firefox runs each
 * native host in a job object that ends with Firefox, so no host outlives it.
 */
function spawnWindowsFirefox(
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
  lifetimeSeconds: number,
): ChildProcess {
  // Without it firefox.exe may hand over to the browser process and exit at once.
  const child = spawn(binary, [...args, "--wait-for-browser"], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  const watchdog = setTimeout(() => {
    try {
      killGroupSync(child);
    } catch (error: unknown) {
      process.stderr.write(`Could not end Firefox after its lifetime: ${messageOf(error)}\n`);
    }
  }, lifetimeSeconds * 1000);
  watchdog.unref();
  child.once("exit", () => clearTimeout(watchdog));
  return child;
}

// Every launched group, killed by the exit and signal handlers below while it is running.
const running = new Set<ChildProcess>();

function track(child: ChildProcess): void {
  running.add(child);
  if (running.size === 1) {
    process.on("exit", killAllSync);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }
}

function untrack(child: ChildProcess): void {
  running.delete(child);
  if (running.size === 0) removeHandlers();
}

function killAllSync(): void {
  for (const child of running) killGroupSync(child);
}

// Ctrl-C would otherwise end node without its exit handlers and leave Firefox to the watchdog.
function onSignal(signal: NodeJS.Signals): void {
  killAllSync();
  running.clear();
  removeHandlers();
  process.kill(process.pid, signal);
}

function removeHandlers(): void {
  process.off("exit", killAllSync);
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
}

export interface EndFirefoxOptions {
  /**
   * Ends the process group, or on Windows the child's process tree while the child runs. Returns
   * what the tool it used said, if it used one.
   */
  kill: () => string | undefined;
  /** Resolves once Firefox and every process holding its output have gone. */
  closed: Promise<void>;
  /** Whether the child's exit event has fired. */
  hasExited: () => boolean;
  childPid: number | undefined;
  /** The browser process's own pid, when Firefox told it. */
  browserPid: number | undefined;
  binary: string;
  platform?: string;
  list?: () => Promise<WindowsProcess[]>;
  /** Whether the kill was accepted: false for ESRCH. */
  killProcess?: (pid: number) => boolean;
  warn?: (line: string) => void;
  firstWaitMs?: number;
  secondWaitMs?: number;
}

/**
 * Kills Firefox and waits until it has gone. On Windows, what is left of it after the first wait
 * is ended process by process and gets a second wait; what was found goes to `warn`, or into the
 * error when Firefox still has not gone.
 */
export async function endFirefox({
  kill,
  closed,
  hasExited,
  childPid,
  browserPid,
  binary,
  platform = process.platform,
  list = () => windowsProcesses(undefined, REMAINS_QUERY_TIMEOUT_MS),
  killProcess = killProcessSync,
  warn = (line) => {
    process.stderr.write(line);
  },
  firstWaitMs = CLOSE_TIMEOUT_MS,
  secondWaitMs = SECOND_CLOSE_TIMEOUT_MS,
}: EndFirefoxOptions): Promise<void> {
  const firstWait = "Firefox to exit after the group kill";
  if (platform !== "win32") {
    kill();
    await withDeadline(closed, firstWaitMs, firstWait);
    return;
  }

  const notes: string[] = [];
  /**
   * Whether `end` ran. What it returns or throws becomes a note; a failure does not stop the
   * teardown, since the next step may still end Firefox.
   */
  function attempt(what: string, end: () => string | undefined): boolean {
    let outcome: string | undefined;
    let ran = true;
    try {
      outcome = end();
    } catch (error: unknown) {
      outcome = messageOf(error);
      ran = false;
    }
    if (outcome !== undefined) notes.push(`${what}: ${oneLine(outcome, NOTE_CHARACTERS)}`);
    return ran;
  }

  async function look(): Promise<Finding> {
    // Read before the query, which takes seconds.
    const exited = hasExited();
    const roots = [childPid, browserPid].filter((pid) => pid !== undefined);
    try {
      return { exited, remains: firefoxRemains(await list(), roots, binary) };
    } catch (error: unknown) {
      return { exited, queryFailure: messageOf(error) };
    }
  }

  let hasClosed = false;
  const gone = closed.then(() => {
    hasClosed = true;
  });
  const killRan = attempt("the first kill", kill);
  let timeout: unknown;
  try {
    await withDeadline(gone, firstWaitMs, firstWait);
    return;
  } catch (error: unknown) {
    timeout = error;
  }

  const first = await look();
  // Once everything has gone, its pids can name other processes.
  if (!hasClosed) {
    const left = "remains" in first ? first.remains.left.map(({ pid }) => pid) : [];
    // Neither tool could run. Until the child has exited, its pid can name no other process.
    if ("queryFailure" in first && !killRan && childPid !== undefined && !hasExited()) {
      left.push(childPid);
      notes.push("without a process list, only the child was ended, by its pid");
    }
    // One by one and the browser process first, so that it cannot start another child meanwhile:
    // taskkill /T ends the children before their parent.
    let childEnded = false;
    for (const pid of left) {
      const ended = attempt(`ending pid ${pid}`, () => (killProcess(pid) ? "accepted" : "ESRCH"));
      if (ended && pid === childPid) childEnded = true;
    }
    if (killRan && !childEnded) attempt("the second kill", kill);
  }
  const pids = `child pid ${childPid ?? "not known"}, browser pid ${browserPid ?? "not known"}`;
  const afterFirstKill = `after the first kill: ${describeFinding(first)}`;
  const allNotes = () => (notes.length === 0 ? "" : `; notes: ${notes.join("; ")}`);
  try {
    await withDeadline(gone, secondWaitMs, firstWait);
  } catch {
    const now = await look();
    throw new Error(
      `${messageOf(timeout)}; nor had it gone ${secondWaitMs} ms after ending what was found left of it; ` +
        `${pids}; ${afterFirstKill}; now: ${describeFinding(now)}${allNotes()}`,
      { cause: timeout },
    );
  }
  warn(
    `Firefox had not gone ${firstWaitMs} ms after its kill and closed later; ` +
      `${pids}; ${afterFirstKill}${allNotes()}\n`,
  );
}

/** What the teardown saw of a Firefox that had not gone in time. */
type Finding = { exited: boolean } & ({ remains: FirefoxRemains } | { queryFailure: string });

/** What a process list shows of a Firefox after its kill. */
export interface FirefoxRemains {
  /** Its processes, parents before children. */
  left: WindowsProcess[];
  /** Processes its ids lead to whose command line does not show they are its own: only reported. */
  unverified: WindowsProcess[];
}

/**
 * Follows the parent links down from `roots`, also from a root that has gone: Windows keeps the
 * parent pid of a process whose parent is gone, and may give that pid to another process.
 */
export function firefoxRemains(
  listed: readonly WindowsProcess[],
  roots: readonly number[],
  binary: string,
): FirefoxRemains {
  const processes = new Map(listed.map((found) => [found.pid, found]));
  const children = new Map<number, number[]>();
  for (const { pid, parent } of listed) {
    children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  const remains: FirefoxRemains = { left: [], unverified: [] };
  const seen = new Set<number>();
  const reached = [...roots];
  // Breadth-first: the loop also visits what it appends.
  for (const pid of reached) {
    // A reused pid could close a circle.
    if (seen.has(pid)) continue;
    seen.add(pid);
    const found = processes.get(pid);
    if (found !== undefined) {
      const { commandLine } = found;
      if (commandLine !== undefined && asciiLower(commandLine).includes(asciiLower(binary))) {
        remains.left.push(found);
      } else {
        remains.unverified.push(found);
        // A foreign process: the Firefox of another run could be below it. An exiting process can
        // have an unreadable command line, so one of those does not end the walk.
        if (commandLine !== undefined) continue;
      }
    }
    reached.push(...(children.get(pid) ?? []));
  }
  return remains;
}

function describeFinding(finding: Finding): string {
  const exit = `the child's exit event had ${finding.exited ? "" : "not "}fired`;
  if ("queryFailure" in finding) {
    return `${exit}, processes left not known: ${oneLine(finding.queryFailure, NOTE_CHARACTERS)}`;
  }
  const { left, unverified } = finding.remains;
  const reported =
    unverified.length === 0
      ? ""
      : `, not ended by pid since their command line does not name the binary: ${describeProcesses(unverified)}`;
  return `${exit}, processes left: ${left.length === 0 ? "none" : describeProcesses(left)}${reported}`;
}

function describeProcesses(processes: readonly WindowsProcess[]): string {
  return processes
    .map(({ pid, parent, created, threads, commandLine }) => {
      const shown =
        commandLine === undefined
          ? "a command line it cannot read"
          : oneLine(commandLine, COMMAND_LINE_CHARACTERS);
      const facts =
        `parent ${parent}, creation time ${created ?? "not known"}, ` +
        `thread count ${threads ?? "not known"}`;
      return `pid ${pid} (${facts}): ${shown}`;
    })
    .join(", ");
}

/** Ends exactly that one process, not its children. Returns false for ESRCH. */
function killProcessSync(pid: number): boolean {
  try {
    process.kill(pid, "SIGKILL");
    return true;
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
    return false;
  }
}

/**
 * Kills Firefox's whole process group: Firefox, its content processes and the watchdog. On
 * Windows it ends Firefox's process tree instead, while Firefox still runs, and returns what
 * taskkill said.
 */
export function killGroupSync(child: ChildProcess): string | undefined {
  // No pid: the spawn itself failed, so there is no group to kill.
  if (child.pid === undefined) return undefined;
  if (process.platform === "win32") {
    // An exited process's pid may already name another process, and taskkill /T finds the
    // children only through a live parent.
    if (hasExited(child)) return undefined;
    return killTreeSync(child.pid);
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
  return undefined;
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Ends a Windows process and its descendants with taskkill. Returns taskkill's exit status and what
 * it printed, also for a status other than 0: taskkill /T also fails when a child exits while the
 * tree is being ended, so whether the process ended is the caller's to check. Throws only when
 * taskkill cannot be run or times out.
 */
export function killTreeSync(pid: number): string {
  const taskkill = systemToolPath(process.env, "taskkill.exe");
  if (taskkill === undefined) {
    throw new Error(
      `Cannot end process ${pid}: SystemRoot names no Windows folder for taskkill.exe`,
    );
  }
  const result = spawnSync(taskkill, ["/pid", String(pid), "/T", "/F"], {
    encoding: "utf8",
    timeout: TASKKILL_TIMEOUT_MS,
    windowsHide: true,
  });
  const printed = `stderr: ${result.stderr || "(empty)"}, stdout: ${result.stdout || "(empty)"}`;
  if (result.error !== undefined) {
    throw new Error(`${taskkill} /pid ${pid} /T /F failed: ${result.error.message}, ${printed}`, {
      cause: result.error,
    });
  }
  return `taskkill ended with status ${result.status}, ${printed}`;
}

export interface WindowsProcess {
  pid: number;
  parent: number;
  workingSetBytes: number;
  commandLine: string | undefined;
  /** ISO 8601, as the query wrote it; undefined when not known. */
  created: string | undefined;
  /** Undefined when not known. */
  threads: number | undefined;
}

/**
 * Every process on Windows, or only `pid`, from one CIM Win32_Process query through
 * powershell.exe. A query that fails, times out or prints anything but the JSON throws.
 */
export async function windowsProcesses(
  pid?: number,
  timeoutMs = CIM_TIMEOUT_MS,
): Promise<WindowsProcess[]> {
  if (pid !== undefined && !(Number.isSafeInteger(pid) && pid > 0)) {
    throw new Error(`not a process id: ${pid}`);
  }
  const query = `the CIM query for ${pid === undefined ? "every process" : `process ${pid}`}`;
  const powershell = systemToolPath(process.env, "WindowsPowerShell\\v1.0\\powershell.exe");
  if (powershell === undefined) {
    throw new Error(`${query} cannot run: SystemRoot names no Windows folder for powershell.exe`);
  }
  // No double quote: Node quotes the argument with them. The query formats the date, since Windows
  // PowerShell's ConvertTo-Json writes one as "/Date(ms)/" or as an object.
  const script =
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " +
    `Get-CimInstance Win32_Process${pid === undefined ? "" : ` -Filter 'ProcessId=${pid}'`}` +
    " | Select-Object ProcessId,ParentProcessId,WorkingSetSize,CommandLine,ThreadCount," +
    "@{Name='CreationDate';Expression={'{0:o}' -f $_.CreationDate}}" +
    " | ConvertTo-Json -Compress";
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      powershell,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, out, stderr) => {
        if (error === null) {
          resolve(out);
          return;
        }
        // Node's own message does not say that its timeout ended the command.
        const how = error.killed === true ? `timed out after ${timeoutMs} ms` : "failed";
        reject(new Error(`${query} ${how}: ${error.message} ${stderr.trim()}`, { cause: error }));
      },
    );
  });
  return parseWindowsProcesses(stdout, query);
}

/**
 * Throws on anything but processes. Only the creation time and the thread count may be missing or
 * unreadable: they are there for messages alone.
 */
export function parseWindowsProcesses(stdout: string, query: string): WindowsProcess[] {
  // trim() also drops the byte order mark PowerShell's UTF-8 output can start with.
  const text = stdout.trim();
  if (text === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(`${query} printed no JSON: ${text.slice(0, 500)}`, { cause: error });
  }
  // Windows PowerShell does not wrap a single result in an array.
  const items: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  return items.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.ProcessId !== "number" ||
      typeof item.ParentProcessId !== "number" ||
      typeof item.WorkingSetSize !== "number" ||
      !(item.CommandLine === null || typeof item.CommandLine === "string")
    ) {
      throw new Error(`${query} printed an unexpected process: ${JSON.stringify(item)}`);
    }
    const { CreationDate: created, ThreadCount: threads } = item;
    return {
      pid: item.ProcessId,
      parent: item.ParentProcessId,
      workingSetBytes: item.WorkingSetSize,
      commandLine: item.CommandLine ?? undefined,
      created:
        typeof created === "string" && !Number.isNaN(Date.parse(created)) ? created : undefined,
      threads: typeof threads === "number" ? threads : undefined,
    };
  });
}

interface Tail {
  push(chunk: string): void;
  read(): string;
}

function tailBuffer(size: number): Tail {
  let text = "";
  return {
    push(chunk) {
      text = (text + chunk).slice(-size);
    },
    read: () => text,
  };
}

/**
 * Calls `onLine` with each whole line of the chunks pushed, without its line break. The unfinished
 * last line is carried to the next chunk, only its first WARNING_LINE_CHARACTERS characters: a
 * stream that writes no line break cannot grow it without bound.
 */
function lineSplitter(onLine: (line: string) => void): { push(chunk: string): void } {
  let carried = "";
  return {
    push(chunk) {
      const lines = (carried + chunk).split("\n");
      carried = (lines.pop() ?? "").slice(0, WARNING_LINE_CHARACTERS);
      for (const line of lines) onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    },
  };
}

/** Keeps `line` in `warnings` when it is the extension's, and only the last WARNING_LINES. */
function collectWarning(warnings: string[], line: string): void {
  if (!line.startsWith(WARNING_START)) return;
  warnings.push(line.slice(0, WARNING_LINE_CHARACTERS));
  if (warnings.length > WARNING_LINES) warnings.shift();
}

/**
 * Resolves with the first match of `parse` in any of the output `streams`, checked whenever
 * Firefox writes to stdout or stderr.
 */
function waitForLine<T>(
  child: ChildProcess,
  streams: Array<() => string>,
  parse: (text: string) => T | null,
  what: string,
): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const timer = setTimeout(() => {
    finish();
    reject(new Error(`timed out after ${LISTEN_TIMEOUT_MS} ms waiting for ${what}`));
  }, LISTEN_TIMEOUT_MS);

  function onData(): void {
    for (const stream of streams) {
      const found = parse(stream());
      if (found === null) continue;
      finish();
      resolve(found);
      return;
    }
  }

  // 'close', not 'exit': 'exit' can arrive before the last of the output is read, and the
  // failure would then quote an empty tail.
  function onClose(code: number | null, signal: NodeJS.Signals | null): void {
    finish();
    reject(new Error(`Firefox exited (code ${code}, signal ${signal}) before ${what}`));
  }

  function onError(error: Error): void {
    finish();
    reject(new Error(`could not start Firefox: ${error.message}`));
  }

  function finish(): void {
    clearTimeout(timer);
    child.stdout?.off("data", onData);
    child.stderr?.off("data", onData);
    child.off("close", onClose);
    child.off("error", onError);
  }

  // Added after launchFirefox's own listeners, so the tails already hold the chunk.
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  child.once("close", onClose);
  child.once("error", onError);
  return promise;
}

/**
 * The BiDi WebSocket URL from Firefox's stderr, or null. Pass the whole accumulated text: the
 * line can arrive split across chunks, so it counts only once its line end is in (a URL cut
 * inside the port names another port).
 */
export function parseListeningLine(text: string): string | null {
  const match = /WebDriver BiDi listening on (ws:\/\/\S+)\r?\n/.exec(text);
  return match?.[1] ?? null;
}

/** Marionette's port from Firefox's output, or null; like `parseListeningLine`, whole lines only. */
export function parseMarionettePort(text: string): number | null {
  const match = /Marionette\s+INFO\s+Listening on port ([0-9]+)\r?\n/.exec(text);
  return match?.[1] === undefined ? null : Number(match[1]);
}

/** The BiDi WebSocket URL of the session `WebDriver:NewSession` opened. */
function webSocketUrlOf(created: unknown): string {
  const capabilities = isRecord(created) ? created.capabilities : undefined;
  const url = isRecord(capabilities) ? capabilities.webSocketUrl : undefined;
  if (typeof url !== "string" || !url.startsWith("ws://")) {
    throw new Error(`WebDriver:NewSession returned no webSocketUrl: ${JSON.stringify(created)}`);
  }
  return url;
}

/**
 * The browser process's own pid from the same answer, or undefined. On Windows the spawned child
 * can be a launcher, with the browser process as its child.
 */
function browserPidOf(created: unknown): number | undefined {
  const capabilities = isRecord(created) ? created.capabilities : undefined;
  const pid = isRecord(capabilities) ? capabilities["moz:processID"] : undefined;
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

interface Bidi {
  send(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** Calls `listener` with every event; returns the function that removes it. */
  onEvent(listener: (method: string, params: unknown) => void): () => void;
  close(): void;
}

/** A BiDi client over Node's global WebSocket, connected to the session at `url`. */
async function connectBidi(url: string): Promise<Bidi> {
  const socket = new WebSocket(url);
  const pending = pendingCommands("BiDi");
  const listeners = new Set<(method: string, params: unknown) => void>();

  socket.addEventListener("message", (event) => {
    const data: unknown = event.data;
    if (typeof data !== "string") return;
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    if (message.type === "event" && typeof message.method === "string") {
      // A copy: a listener may remove itself.
      for (const listener of [...listeners]) listener(message.method, message.params);
      return;
    }
    // A reply to a command that already timed out finds no waiter.
    if (typeof message.id !== "number") return;
    const waiter = pending.take(message.id);
    if (waiter === undefined) return;
    if (message.type === "success") {
      waiter.resolve(message.result);
    } else if (message.type === "error") {
      waiter.reject(new Error(`BiDi error ${String(message.error)}: ${String(message.message)}`));
    } else {
      waiter.reject(new Error(`BiDi reply of unknown type ${JSON.stringify(message.type)}`));
    }
  });
  socket.addEventListener("close", () => pending.rejectAll("the BiDi connection closed"));

  const opened = new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error(`could not connect to ${url}`)));
  });
  try {
    await withDeadline(opened, CONNECT_TIMEOUT_MS, `the BiDi connection to ${url}`);
  } catch (error: unknown) {
    socket.close();
    throw error;
  }

  return {
    send(method, params) {
      // A closing or closed WebSocket drops what is sent, and the command would then wait out
      // its whole deadline for a reply that cannot come.
      if (socket.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error(`the BiDi connection is closed; cannot send ${method}`));
      }
      const { id, promise } = pending.start(method);
      socket.send(JSON.stringify({ id, method, params }));
      return promise;
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      socket.close();
    },
  };
}

interface Marionette {
  send(name: string, params: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

/**
 * A Marionette client on 127.0.0.1:`port`. Frames are `<byte length>:<JSON>`; the server's first
 * frame is its hello, commands are `[0, id, name, params]` and replies `[1, id, error, result]`.
 */
async function connectMarionette(port: number): Promise<Marionette> {
  const socket = connectTcp({ host: "127.0.0.1", port });
  const pending = pendingCommands("Marionette");
  const hello = Promise.withResolvers<void>();
  let greeted = false;
  let buffered = Buffer.alloc(0);

  socket.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    try {
      for (let frame = nextFrame(); frame !== undefined; frame = nextFrame()) {
        onMessage(frame.message);
      }
    } catch (error: unknown) {
      socket.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });
  socket.on("error", (error) => hello.reject(new Error(`Marionette: ${error.message}`)));
  socket.on("close", () => {
    hello.reject(new Error("the Marionette connection closed before its hello"));
    pending.rejectAll("the Marionette connection closed");
  });

  /** The next whole frame, removed from the buffer, or undefined until one is complete. */
  function nextFrame(): { message: unknown } | undefined {
    const colon = buffered.indexOf(":");
    if (colon < 0) return undefined;
    const prefix = buffered.subarray(0, colon).toString("latin1");
    if (!/^[0-9]+$/.test(prefix)) throw new Error(`Marionette sent a frame of length ${prefix}`);
    const end = colon + 1 + Number(prefix);
    if (buffered.length < end) return undefined;
    const body = buffered.subarray(colon + 1, end).toString("utf8");
    buffered = buffered.subarray(end);
    return { message: JSON.parse(body) };
  }

  function onMessage(message: unknown): void {
    if (!greeted) {
      greeted = true;
      if (isRecord(message) && message.marionetteProtocol === 3) hello.resolve();
      else hello.reject(new Error(`unexpected Marionette hello ${JSON.stringify(message)}`));
      return;
    }
    if (!Array.isArray(message) || message[0] !== 1 || typeof message[1] !== "number") return;
    const [, id, error, result]: unknown[] = message;
    const waiter = pending.take(Number(id));
    if (waiter === undefined) return;
    if (error === null) {
      waiter.resolve(result);
    } else {
      const { error: code, message: text } = isRecord(error) ? error : { error, message: "" };
      waiter.reject(
        new Error(`Marionette ${waiter.command} error ${String(code)}: ${String(text)}`),
      );
    }
  }

  try {
    await withDeadline(hello.promise, CONNECT_TIMEOUT_MS, `Marionette's hello on port ${port}`);
  } catch (error: unknown) {
    socket.destroy();
    throw error;
  }

  return {
    send(name, params) {
      if (socket.destroyed || !socket.writable) {
        return Promise.reject(
          new Error(`the Marionette connection is closed; cannot send ${name}`),
        );
      }
      const { id, promise } = pending.start(name);
      const json = JSON.stringify([0, id, name, params]);
      socket.write(`${Buffer.byteLength(json)}:${json}`);
      return promise;
    },
    close() {
      socket.destroy();
    },
  };
}

interface Waiter {
  command: string;
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface PendingCommands {
  start(command: string): { id: number; promise: Promise<unknown> };
  /** Removes the waiter for a reply, or returns undefined when none waits (it timed out). */
  take(id: number): Waiter | undefined;
  rejectAll(reason: string): void;
}

/** The commands a client sent and still waits on, each failing after COMMAND_TIMEOUT_MS. */
function pendingCommands(protocol: string): PendingCommands {
  const waiters = new Map<number, Waiter>();
  let nextId = 0;
  return {
    start(command) {
      nextId += 1;
      const id = nextId;
      const { promise, resolve, reject } = Promise.withResolvers<unknown>();
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`no answer to ${protocol} ${command} within ${COMMAND_TIMEOUT_MS} ms`));
      }, COMMAND_TIMEOUT_MS);
      waiters.set(id, { command, resolve, reject, timer });
      return { id, promise };
    },
    take(id) {
      const waiter = waiters.get(id);
      if (waiter === undefined) return undefined;
      waiters.delete(id);
      clearTimeout(waiter.timer);
      return waiter;
    },
    rejectAll(reason) {
      for (const waiter of waiters.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(reason));
      }
      waiters.clear();
    },
  };
}

/** The primitive a `script.evaluate` result holds; throws for an exception or any other value. */
function primitiveOf(result: unknown, expression: string): unknown {
  if (isRecord(result) && result.type === "exception") {
    const details = isRecord(result.exceptionDetails) ? result.exceptionDetails.text : undefined;
    throw new Error(`evaluating ${expression} threw ${String(details)}`);
  }
  const value = isRecord(result) && result.type === "success" ? result.result : undefined;
  if (!isRecord(value)) throw new Error(`script.evaluate returned ${JSON.stringify(result)}`);
  switch (value.type) {
    case "undefined":
      return undefined;
    case "null":
      return null;
    case "string":
    case "boolean":
      return value.value;
    case "number":
      // NaN, -0, Infinity and -Infinity come as strings.
      return typeof value.value === "number" ? value.value : Number(value.value);
    default:
      throw new Error(`evaluating ${expression} returned a ${String(value.type)}, not a primitive`);
  }
}

/**
 * Calls `probe` every POLL_MS until it returns a value other than undefined, within `ms` in all.
 * A probe that throws counts as not yet; the timeout quotes the last error.
 */
export async function pollUntil<T>(
  probe: () => Promise<T | undefined>,
  ms: number,
  what: string,
): Promise<T> {
  const deadline = Date.now() + ms;
  let last = "no answer yet";
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`timed out after ${ms} ms waiting for ${what}: ${last}`);
    try {
      const value = await withDeadline(probe(), remaining, what);
      if (value !== undefined) return value;
      last = "the probe returned nothing";
    } catch (error: unknown) {
      last = messageOf(error);
    }
    await sleep(Math.min(POLL_MS, Math.max(deadline - Date.now(), 0)));
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Settles as `promise` does, or rejects after `ms`; the promise itself goes on. */
export async function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether a BiDi command failed because its browsing context is gone. */
function isNoSuchFrame(error: unknown): boolean {
  return messageOf(error).startsWith("BiDi error no such frame:");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `text` without its line breaks, cut to `limit` characters. */
function oneLine(text: string, limit: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit)}...` : line;
}

/** The output tails, for a failure message. */
export function describeOutput({ stdout, stderr, tailBytes, warnings }: FirefoxOutput): string {
  return (
    `\n--- the extension's warnings (last ${WARNING_LINES} lines) ---\n${warnings.join("\n") || "(none)"}` +
    `\n--- Firefox stderr (last ${tailBytes} bytes) ---\n${stderr || "(empty)"}` +
    `\n--- Firefox stdout (last ${tailBytes} bytes) ---\n${stdout || "(empty)"}`
  );
}
