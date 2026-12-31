import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { EXTENSION_ID, type TabInfo } from "@foxleash/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readHostFiles, resolveHostFilesDir } from "../apps/server/src/host-files.ts";
import { asciiLower, localAppDataOf, osHomeOf } from "../apps/server/src/platform.ts";
import { readRegistryDefault } from "../apps/server/src/registry.ts";
import { UNTRUSTED_FRAME } from "../apps/server/src/tools.ts";
import { NATIVE_HOST_KEY, windowsHostPaths } from "../apps/server/src/windows-setup.ts";
import { ensureFirefox } from "../bin/install-firefox.ts";
import {
  type BrowsingContext,
  describeOutput,
  type Firefox,
  isRecord,
  killTreeSync,
  type LaunchOptions,
  launchFirefox,
  PAGE_TIMEOUT_MS,
  pollUntil,
  REMAINS_QUERY_TIMEOUT_MS,
  windowsProcesses,
  withDeadline,
} from "./firefox.ts";

export const CHECKOUT = join(import.meta.dirname, "..");
export const EXTENSION_DIST = join(CHECKOUT, "apps", "extension", "dist");
const MAIN = join(CHECKOUT, "apps", "server", "src", "main.ts");
const SETTINGS_PAGE = "options.html";
const WELCOME_PAGE = "welcome.html";
const SETTINGS_TITLE = "Foxleash settings";
const PROMPT_PAGE = "approve.html";
// With the focus and visibility the arming reads, so a prompt that never arms says which one
// is missing.
const ARMED_STATE = `(() => {
  const buttons = document.querySelectorAll("button[data-answer]");
  const unarmed = document.querySelectorAll('button[data-answer][aria-disabled="true"]');
  return buttons.length + " buttons, " + unarmed.length + " unarmed; document.hasFocus() " +
    document.hasFocus() + ", document.visibilityState " + document.visibilityState;
})()`;

const SHOWN = "document.hasFocus() true, document.visibilityState visible";
const VIEWPORT = 'window.innerWidth + "x" + window.innerHeight';

// The longest socket path the host can make must fit in sun_path: 108 bytes on Linux and 104 on
// macOS, each with its NUL.
const MAX_SOCKET_PATH_BYTES = process.platform === "darwin" ? 103 : 107;
/** The name each test file's temp root starts with. */
export const TEMP_ROOT_PREFIX = "fh-e2e-";
const LONGEST_SOCKET_TAIL = join(`${TEMP_ROOT_PREFIX}XXXXXX`, "run", "foxleash", "2147483647.sock");
// ps reads one process; a few seconds is ample.
const PS_TIMEOUT_MS = 5_000;
/**
 * The test's LOCALAPPDATA on Windows, under the temp root: setup then installs and Firefox starts
 * the host through a path with `&`, `^`, a space and a letter outside ASCII.
 */
const WINDOWS_LOCAL_APP_DATA = "R&D^é x";
const SOCKET_NAME = /^[1-9][0-9]*\.sock$/;
const TAIL_BYTES = 8 * 1024;
const POLL_MS = 100;
const READY_POLL_MS = 250;
const HOST_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 30_000;
// How long one attempt at the reloaded settings page may take: short enough that a stuck one is
// tried again within PAGE_TIMEOUT_MS.
const RELOAD_ATTEMPT_MS = 4_000;
// Above the extension's 30 s load wait and below the 60 s per-test timeout, so a call that hangs
// fails here, with the diagnostics, rather than as a bare test timeout.
const CALL_TIMEOUT_MS = 45_000;
// Windows keeps an ended process's files locked for a moment.
const REMOVE_RETRIES =
  process.platform === "win32" ? { maxRetries: 10, retryDelay: 200 } : { maxRetries: 3 };

export interface ToolResult {
  isError: boolean;
  /** The first text item. */
  text: string;
  /** Every text item, in order. */
  texts: string[];
  /** Every image item, in order. */
  images: { data: string; mimeType: string }[];
}

export interface Session {
  client: Client;
  stderr(): string;
  close(): Promise<void>;
}

type StartOptions = Pick<
  LaunchOptions,
  "holdBeforeUnloadPrompts" | "restoreSession" | "withholdSiteAccess" | "headless"
> & {
  /** Leaves open the welcome page the extension opens when it is installed. */
  keepWelcome?: boolean;
};

/** A Firefox started with the extension installed, and the id Firefox gave the extension. */
interface Launched {
  firefox: Firefox;
  id: string;
}

/** A Firefox start that failed while Firefox launched or installed the extension. */
interface StartFailure {
  /** What startFirefox throws when it does not start again: the same error as without a retry. */
  error: unknown;
  /** The undecorated error underneath, without any Firefox output: the cause of a combined error. */
  cause: unknown;
  /** The first line of its message: `Firefox did not start: ...` or `installing ... failed: ...`. */
  summary: string;
  /** The rest of that message without the harness's diagnostics: for a failed launch, its output. */
  output: string;
  /** The Firefox whose install failed, which is ended before a second start. */
  firefox: Firefox | undefined;
}

type Started = Launched | { failure: StartFailure };

export interface Harness {
  root: string;
  run: string;
  /** The folder Firefox saves downloads in. */
  downloads: string;
  env: Record<string, string>;
  /** Installs the native host into the temp home only (`install --no-claude --no-extension`). */
  install(): void;
  /**
   * Starts Firefox and installs the extension. The install opens the extension's welcome page,
   * which this waits for and closes unless `keepWelcome`.
   */
  startFirefox(extensionDir: string, options?: StartOptions): Promise<Firefox>;
  /**
   * Quits the Firefox started last and starts Firefox again on the same profile, installing the
   * extension again. Connect a new session afterwards: sessions end with the Firefox that quit.
   * The extension's storage.local carries over, though the add-on is installed again. The quit
   * Firefox's output stays in the diagnostics. Firefox removes a temporary add-on when it quits, so
   * the reinstall is an install again: the welcome page opens and is closed as by `startFirefox`.
   */
  restartFirefox(extensionDir: string, options?: StartOptions): Promise<Firefox>;
  /**
   * Reloads the extension as `browser.runtime.reload()` does, from its settings page, and resolves
   * once the reloaded add-on serves its settings page again. Unlike an install, a reload opens no
   * page.
   */
  reloadExtension(): Promise<void>;
  /**
   * Writes `entries` into the extension's storage.local from its settings page, in the Firefox
   * started last. The only way tests write settings: the extension has no test hook.
   */
  seedSettings(entries: Record<string, unknown>): Promise<void>;
  /** Opens the settings page in a new tab, waits for its first render, and returns the tab. */
  settingsPage(): Promise<string>;
  /** Starts `foxleash mcp`, in `options.cwd` when given. */
  connect(overrides?: Record<string, string>, options?: { cwd?: string }): Promise<Session>;
  /** Waits for a tab showing the approval prompt, other than the tabs in `except`. */
  promptContext(except?: readonly string[]): Promise<string>;
  /** Waits for a tab showing the extension's page `page`, other than the tabs in `except`. */
  pageContext(page: string, except?: readonly string[]): Promise<string>;
  /**
   * Shows and focuses the page's tab, then waits until its answer buttons, three unless given,
   * are armed.
   */
  waitForArmed(context: string, buttons?: number): Promise<void>;
  /**
   * Requires the page's answer buttons, three unless given, to be armed in a focused, visible
   * page; shows the tab `elsewhere` and waits until the page reports every button unarmed; then
   * shows the page again and waits until it reports focus and visibility. A switch away and back
   * within milliseconds can go unseen by the page, which then keeps a counted focus.
   */
  showElsewhereAndBack(context: string, elsewhere: string, buttons?: number): Promise<void>;
  /**
   * Requires the page's answer buttons, three unless given, to be armed in a focused, visible
   * page; resizes the window through `session`; waits until the page's viewport has changed and
   * its `resize` event has run; then requires every button to be unarmed with the page still
   * focused and visible.
   */
  resizeUnarms(
    session: Session,
    context: string,
    size: { width: number; height: number },
    buttons?: number,
  ): Promise<void>;
  /**
   * Requires the page's answer buttons, three unless given, to be armed in a focused, visible
   * page; then watches the `hidden` attribute of `selector` in the page, runs `change`, and
   * requires every button to be unarmed, with the page still focused and visible, when the
   * attribute first changes.
   */
  hiddenChangeUnarms(
    context: string,
    selector: string,
    change: () => Promise<unknown>,
    buttons?: number,
  ): Promise<void>;
  waitForHost(): Promise<number>;
  waitUntilReady(session: Session, accept?: (result: ToolResult) => boolean): Promise<ToolResult>;
  /**
   * Calls a tool and returns its result, whether it failed or not. A call waits `timeoutMs` for
   * its result, 45 s unless given.
   */
  call(
    session: Session,
    name: string,
    args?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<ToolResult>;
  /** Calls a tool that must succeed and returns its parsed JSON. */
  ok(
    session: Session,
    name: string,
    args?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown>;
  /** Calls a tool that must fail and returns its text. */
  refused(session: Session, name: string, args?: Record<string, unknown>): Promise<string>;
  /** Runs every teardown step even when one fails, then rethrows the first failure. */
  close(): Promise<void>;
}

/**
 * One temp root per test file: `home/` (HOME), `run/` (XDG_RUNTIME_DIR, mode 0700) and
 * `profile/` (Firefox's). Every child gets the same env, so the install, Firefox, the native host
 * Firefox starts and every `foxleash mcp` meet in this root and never in the developer's own.
 */
export function createHarness(): Harness {
  const root = mkdtempSync(join(tempBase(), TEMP_ROOT_PREFIX));
  const home = join(root, "home");
  const run = join(root, "run");
  const profile = join(root, "profile");
  const downloads = join(home, "Downloads");
  mkdirSync(home);
  mkdirSync(downloads);
  mkdirSync(run, { mode: 0o700 });
  mkdirSync(profile);
  const localAppData =
    process.platform === "win32" ? join(root, WINDOWS_LOCAL_APP_DATA) : undefined;
  if (localAppData !== undefined) mkdirSync(localAppData);
  const env = childEnv(home, run, localAppData);

  // Recorded before their first fallible step, so close() can always reach them.
  const sessions: Session[] = [];
  const firefoxes: Firefox[] = [];
  const hostPids = new Set<number>();
  // Windows: the manifest install() registered, and what is known of the processes behind the
  // account's host files, which never changes for one file (a new host writes a new file).
  let registeredManifest: string | undefined;
  const settledHosts = new Map<string, SettledHost>();
  // A setup hook that times out gets its after() hook at once, while its own awaits run on.
  let closed = false;

  function assertOpen(): void {
    if (closed) throw new Error("the harness is already closed");
  }

  function diagnostics(session?: Session): string {
    const parts: string[] = [];
    if (session !== undefined) {
      parts.push(
        `\n--- foxleash mcp stderr (last ${TAIL_BYTES} bytes) ---\n${session.stderr() || "(empty)"}`,
      );
    }
    for (const firefox of firefoxes) parts.push(describeOutput(firefox.output()));
    return parts.join("");
  }

  async function call(
    session: Session,
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<ToolResult> {
    try {
      return await callTool(session, name, args, timeoutMs);
    } catch (error: unknown) {
      throw new Error(`${name} returned no result: ${messageOf(error)}${diagnostics(session)}`, {
        cause: error,
      });
    }
  }

  async function ok(
    session: Session,
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<unknown> {
    const result = await call(session, name, args, timeoutMs);
    if (result.isError) {
      throw new Error(`${name} failed:\n${result.text}${diagnostics(session)}`);
    }
    return parseResult(result.text);
  }

  async function expectArming(
    firefox: Firefox,
    context: string,
    expected: string,
    when: string,
  ): Promise<void> {
    const state = await firefox.evaluate(context, ARMED_STATE);
    if (state !== expected) {
      throw new Error(`${when}, the page has ${String(state)}, not ${expected}${diagnostics()}`);
    }
  }

  async function waitForArming(
    firefox: Firefox,
    context: string,
    accept: (state: string) => boolean,
    what: string,
  ): Promise<void> {
    try {
      await pollUntil(
        async () => {
          const state = await firefox.evaluate(context, ARMED_STATE);
          if (typeof state === "string" && accept(state)) return true;
          throw new Error(`the page has ${String(state)}`);
        },
        PAGE_TIMEOUT_MS,
        what,
      );
    } catch (error: unknown) {
      throw new Error(`${messageOf(error)}${diagnostics()}`, { cause: error });
    }
  }

  function currentFirefox(): Firefox {
    const firefox = firefoxes.at(-1);
    if (firefox === undefined) throw new Error("start Firefox first");
    return firefox;
  }

  /** Opens the settings page and checks it is ours, so a wrong extension UUID fails here. */
  async function openSettingsPage(firefox: Firefox): Promise<string> {
    const context = await firefox.openContext(firefox.extensionUrl(SETTINGS_PAGE));
    const title = await firefox.evaluate(context, "document.title");
    assert.equal(
      title,
      SETTINGS_TITLE,
      `the settings page is titled ${String(title)}${diagnostics()}`,
    );
    return context;
  }

  async function pageContext(page: string, except: readonly string[] = []): Promise<string> {
    assertOpen();
    const firefox = currentFirefox();
    const prefix = firefox.extensionUrl(page);
    const context = await firefox.waitForContext(
      (tab) => tab.url.startsWith(prefix) && !except.includes(tab.context),
      PAGE_TIMEOUT_MS,
    );
    // The tab shows the page's URL for a moment before its document is the page.
    await pollUntil(
      async () => {
        const state = await firefox.evaluate(context, 'typeof browser + " " + location.href');
        if (typeof state === "string" && state.startsWith(`object ${prefix}`)) return true;
        throw new Error(`the tab's document is at ${JSON.stringify(state)}`);
      },
      PAGE_TIMEOUT_MS,
      `${page} to load`,
    );
    return context;
  }

  async function waitForHost(): Promise<number> {
    const deadline = Date.now() + HOST_TIMEOUT_MS;
    if (process.platform === "win32") {
      for (;;) {
        const lookup = await newestWindowsHost(settledHosts);
        if (lookup.pid !== undefined) {
          hostPids.add(lookup.pid);
          return lookup.pid;
        }
        if (Date.now() > deadline) {
          throw new Error(
            `no foxleash host of ${MAIN} wrote its file in ${lookup.dir} within ${HOST_TIMEOUT_MS} ms; ` +
              `skipped: ${lookup.skipped.join("; ") || "none"}${diagnostics()}`,
          );
        }
        await sleep(POLL_MS);
      }
    }
    const socketDir = join(run, "foxleash");
    for (;;) {
      const pid = newestHost(socketDir);
      if (pid !== undefined) {
        hostPids.add(pid);
        return pid;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `no foxleash host socket appeared in ${socketDir} within ${HOST_TIMEOUT_MS} ms${diagnostics()}`,
        );
      }
      await sleep(POLL_MS);
    }
  }

  async function startFirefox(extensionDir: string, options?: StartOptions): Promise<Firefox> {
    const { keepWelcome = false, ...launch } = options ?? {};
    const firstStart = firefoxes.length === 0;
    assertOpen();
    assert.ok(
      existsSync(join(extensionDir, "manifest.json")),
      `${extensionDir} holds no built extension: run npm run build`,
    );
    const binary = await ensureFirefox();
    if (registeredManifest !== undefined) {
      // Firefox reads the manifest's path from this key, whatever LOCALAPPDATA says.
      const named = await readRegistryDefault(NATIVE_HOST_KEY, { env: process.env });
      assert.equal(
        named,
        registeredManifest,
        `${NATIVE_HOST_KEY} names ${named ?? "no manifest"}, not the one install() registered, so Firefox would start another host`,
      );
    }
    let started = await launchAndInstall(binary, extensionDir, launch);
    // Firefox on the Windows runners sometimes stops answering while it starts or installs the
    // extension, and logs nothing more, so a longer wait does not help. A restart is not started
    // again: its profile carries the session the tests check.
    if ("failure" in started && firstStart && !closed) {
      started = await startAgain(started.failure, binary, extensionDir, launch);
    }
    if ("failure" in started) throw started.failure.error;
    const { firefox, id } = started;
    assert.equal(id, EXTENSION_ID, `Firefox installed the extension as ${id}${diagnostics()}`);
    if (!keepWelcome) {
      let welcome: string;
      try {
        welcome = await pageContext(WELCOME_PAGE);
      } catch (error: unknown) {
        throw new Error(
          `the extension opened no welcome page: ${messageOf(error)}${diagnostics()}`,
          { cause: error },
        );
      }
      await firefox.closeContext(welcome);
    }
    return firefox;
  }

  /**
   * Launches Firefox and installs the extension. A failure of the launch or the install is
   * returned, so that only those two steps can be started again; any other failure throws.
   */
  async function launchAndInstall(
    binary: string,
    extensionDir: string,
    launch: Omit<StartOptions, "keepWelcome">,
  ): Promise<Started> {
    assertOpen();
    let firefox: Firefox;
    try {
      firefox = await launchFirefox({
        binary,
        profileDir: profile,
        env,
        downloadDir: downloads,
        ...launch,
      });
    } catch (error: unknown) {
      // launchFirefox has ended this Firefox, and its error carries the output.
      const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
      return { failure: { error, cause, ...splitFirstLine(messageOf(error)), firefox: undefined } };
    }
    if (closed) {
      // close() ran while Firefox started and could not reach it.
      await firefox.close();
      assertOpen();
    }
    firefoxes.push(firefox);
    try {
      return { firefox, id: await firefox.installExtension(extensionDir) };
    } catch (error: unknown) {
      const { summary, output } = splitFirstLine(
        `installing ${extensionDir} failed: ${messageOf(error)}`,
      );
      const decorated = new Error(`${summary}${output}${diagnostics()}`, { cause: error });
      return { failure: { error: decorated, cause: error, summary, output, firefox } };
    }
  }

  /**
   * Ends the Firefox of a failed first start, empties the profile and starts once more. The ended
   * Firefox stays in `firefoxes`, so the diagnostics keep its output and close() still reaches it.
   */
  async function startAgain(
    first: StartFailure,
    binary: string,
    extensionDir: string,
    launch: Omit<StartOptions, "keepWelcome">,
  ): Promise<Launched> {
    try {
      await first.firefox?.close();
      // No await from this check to the mkdirSync, so close() cannot remove the root in between.
      if (!closed) {
        rmSync(profile, { recursive: true, force: true, ...REMOVE_RETRIES });
        mkdirSync(profile);
      }
    } catch (error: unknown) {
      throw new Error(
        `${first.summary}; ending that start and emptying the profile failed: ${messageOf(error)}${first.output}${diagnostics()}`,
        { cause: error },
      );
    }
    if (closed) throw first.error;
    process.stderr.write(`Starting Firefox once more on a fresh profile after: ${first.summary}\n`);
    const second = await launchAndInstall(binary, extensionDir, launch);
    if (!("failure" in second)) return second;
    const { failure } = second;
    // No Firefox ran before the first start, so these two outputs are all the diagnostics.
    throw new Error(
      `${failure.summary} (a second start, on a fresh profile; the first failed: ${first.summary})` +
        `\n=== the first start ===${startOutput(first)}\n=== the second start ===${startOutput(failure)}`,
      { cause: failure.cause },
    );
  }

  return {
    root,
    run,
    downloads,
    env,

    install() {
      assertOpen();
      if (localAppData !== undefined) {
        const osHome = osHomeOf();
        assert.equal(
          localAppDataOf(env, osHome),
          localAppData,
          `install would ignore the test's LOCALAPPDATA ${localAppData} and write into ` +
            `${localAppDataOf(env, osHome)}: setup takes LOCALAPPDATA only as a normalized long ` +
            `drive path inside the account's profile, ${osHome}, so the test root must lie there`,
        );
      }
      const result = spawnSync(
        process.execPath,
        [MAIN, "install", "--no-claude", "--no-extension"],
        {
          env,
          encoding: "utf8",
          timeout: INSTALL_TIMEOUT_MS,
        },
      );
      assert.equal(
        result.status,
        0,
        `foxleash install --no-claude --no-extension failed (${result.error?.message ?? `status ${result.status}`}):\n${result.stdout}${result.stderr}`,
      );
      if (localAppData !== undefined) {
        registeredManifest = windowsHostPaths(localAppData).manifest;
      }
    },

    startFirefox,

    async restartFirefox(extensionDir, options) {
      assertOpen();
      try {
        await currentFirefox().quit();
      } catch (error: unknown) {
        throw new Error(`quitting Firefox failed: ${messageOf(error)}${diagnostics()}`, {
          cause: error,
        });
      }
      return startFirefox(extensionDir, options);
    },

    async reloadExtension() {
      assertOpen();
      const firefox = currentFirefox();
      const context = await openSettingsPage(firefox);
      // Not awaited: the page goes away with the add-on, and the call may go unanswered with it.
      void firefox.evaluate(context, "browser.runtime.reload(); true").catch(() => undefined);
      // The reload is asynchronous: until Firefox closed the old add-on's pages, a page opened
      // can still be the old add-on's.
      await pollUntil(
        async () =>
          (await firefox.contexts()).some((tab) => tab.context === context) ? undefined : true,
        PAGE_TIMEOUT_MS,
        "the reload to close the settings page",
      );
      const reloaded = await openReloadedPage(firefox, {
        url: firefox.extensionUrl(SETTINGS_PAGE),
        title: SETTINGS_TITLE,
      });
      // An attempt given up earlier can still take this tab for its own and close it.
      await firefox.closeContextIfOpen(reloaded);
    },

    async seedSettings(entries) {
      assertOpen();
      const firefox = currentFirefox();
      const context = await openSettingsPage(firefox);
      try {
        // JSON.parse keeps an own __proto__ key, which an object literal would make a prototype.
        const json = JSON.stringify(JSON.stringify(entries));
        const stored = await firefox.evaluate(
          context,
          `browser.storage.local.set(JSON.parse(${json})).then(() => true)`,
        );
        assert.equal(stored, true, `storage.local.set returned ${String(stored)}`);
      } finally {
        await firefox.closeContext(context);
      }
    },

    async settingsPage() {
      assertOpen();
      const firefox = currentFirefox();
      const context = await openSettingsPage(firefox);
      // Its first storage read can still be pending once the document has loaded.
      await pollUntil(
        async () => {
          const rendered = await firefox.evaluate(
            context,
            '!document.getElementById("sites").hidden || !document.getElementById("sites-empty").hidden',
          );
          return rendered === true ? true : undefined;
        },
        PAGE_TIMEOUT_MS,
        "the settings page to show its sites",
      );
      return context;
    },

    async connect(overrides = {}, options = {}) {
      assertOpen();
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [MAIN, "mcp"],
        env: { ...env, ...overrides },
        stderr: "pipe",
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      });
      let stderr = "";
      transport.stderr?.on("data", (chunk: Buffer | string) => {
        stderr = (stderr + chunk.toString()).slice(-TAIL_BYTES);
      });
      const client = new Client({ name: "foxleash-e2e", version: "0" });
      const session: Session = {
        client,
        stderr: () => stderr,
        async close() {
          try {
            await client.close();
          } finally {
            await transport.close();
          }
        },
      };
      sessions.push(session);
      await client.connect(transport);
      return session;
    },

    promptContext(except = []) {
      return pageContext(PROMPT_PAGE, except);
    },

    pageContext,

    async waitForArmed(context, buttons = 3) {
      assertOpen();
      const firefox = currentFirefox();
      const armed = `${buttons} buttons, 0 unarmed;`;
      await firefox.activate(context);
      await waitForArming(
        firefox,
        context,
        (state) => state.startsWith(armed),
        "the page's answer buttons to arm",
      );
    },

    async showElsewhereAndBack(context, elsewhere, buttons = 3) {
      assertOpen();
      const firefox = currentFirefox();
      // Only an armed, shown page proves by unarming that it saw the switch.
      await expectArming(
        firefox,
        context,
        `${buttons} buttons, 0 unarmed; ${SHOWN}`,
        "before the switch away",
      );
      await firefox.activate(elsewhere);
      const unarmed = `${buttons} buttons, ${buttons} unarmed;`;
      await waitForArming(
        firefox,
        context,
        (state) => state.startsWith(unarmed),
        "the page's answer buttons to unarm while another tab is shown",
      );
      await firefox.activate(context);
      await waitForArming(
        firefox,
        context,
        (state) => state.endsWith(SHOWN),
        "the page to be focused and visible again",
      );
    },

    async resizeUnarms(session, context, size, buttons = 3) {
      assertOpen();
      const firefox = currentFirefox();
      await expectArming(
        firefox,
        context,
        `${buttons} buttons, 0 unarmed; ${SHOWN}`,
        "before the resize",
      );
      const before = await firefox.evaluate(context, VIEWPORT);
      await ok(session, "resize_window", size);
      // The resize event fires in the rendering update before that update's animation frames: one
      // frame after the size is seen to change, it has run.
      await firefox.evaluate(
        context,
        `new Promise((resolve, reject) => {
          const deadline = performance.now() + ${PAGE_TIMEOUT_MS};
          const frame = () => {
            if (${VIEWPORT} !== ${JSON.stringify(before)}) requestAnimationFrame(() => resolve(null));
            else if (performance.now() > deadline) reject(new Error("the viewport stayed " + ${VIEWPORT}));
            else requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        })`,
      );
      await expectArming(
        firefox,
        context,
        `${buttons} buttons, ${buttons} unarmed; ${SHOWN}`,
        "right after the resize",
      );
    },

    async hiddenChangeUnarms(context, selector, change, buttons = 3) {
      assertOpen();
      const firefox = currentFirefox();
      await expectArming(
        firefox,
        context,
        `${buttons} buttons, 0 unarmed; ${SHOWN}`,
        "before the change",
      );
      const target = JSON.stringify(selector);
      // The observer runs as a microtask after the page sets the attribute, so it reads the state
      // everything before it in the same task left.
      await firefox.evaluate(
        context,
        `(() => {
          const watched = document.querySelector(${target});
          if (watched === null) throw new Error("no element matches " + ${target});
          delete document.documentElement.dataset.armingAtHiddenChange;
          new MutationObserver((records, observer) => {
            observer.disconnect();
            document.documentElement.dataset.armingAtHiddenChange = ${ARMED_STATE};
          }).observe(watched, { attributes: true, attributeFilter: ["hidden"] });
        })()`,
      );
      await change();
      let state: string;
      try {
        state = await pollUntil(
          async () => {
            const recorded = await firefox.evaluate(
              context,
              "document.documentElement.dataset.armingAtHiddenChange ?? null",
            );
            return typeof recorded === "string" ? recorded : undefined;
          },
          PAGE_TIMEOUT_MS,
          `the hidden attribute of ${selector} to change`,
        );
      } catch (error: unknown) {
        throw new Error(`${messageOf(error)}${diagnostics()}`, { cause: error });
      }
      const expected = `${buttons} buttons, ${buttons} unarmed; ${SHOWN}`;
      if (state !== expected) {
        throw new Error(
          `when the hidden attribute of ${selector} changed, the page had ${state}, not ${expected}${diagnostics()}`,
        );
      }
    },

    waitForHost,

    async waitUntilReady(session, accept = (result) => !result.isError) {
      await waitForHost();
      // The extension connects to the host asynchronously, so the first calls can find no host
      // or a host whose extension has not said hello yet.
      const deadline = Date.now() + READY_TIMEOUT_MS;
      for (;;) {
        const result = await call(session, "tabs_list", {});
        if (accept(result)) return result;
        if (Date.now() > deadline) {
          throw new Error(
            `tabs_list was not ready within ${READY_TIMEOUT_MS} ms; last result (isError ${result.isError}):\n${result.text}${diagnostics(session)}`,
          );
        }
        await sleep(READY_POLL_MS);
      }
    },

    call(session, name, args = {}, timeoutMs) {
      return call(session, name, args, timeoutMs);
    },

    ok,

    async refused(session, name, args = {}) {
      const result = await call(session, name, args);
      if (!result.isError) {
        throw new Error(
          `${name} succeeded but should have failed:\n${result.text}${diagnostics(session)}`,
        );
      }
      return result.text;
    },

    async close() {
      closed = true;
      const errors: unknown[] = [];
      async function step(action: () => unknown): Promise<void> {
        try {
          await action();
        } catch (error: unknown) {
          errors.push(error);
        }
      }
      for (const session of sessions) await step(() => session.close());
      for (const firefox of firefoxes) await step(() => firefox.close());
      // Normally gone already, with Firefox's group or when its stdin ended.
      for (const pid of hostPids) {
        // After a failure the default limit could outlast the hook, whose timeout would then be
        // reported instead of the failure.
        const queryTimeoutMs = errors.length === 0 ? undefined : REMAINS_QUERY_TIMEOUT_MS;
        await step(() =>
          process.platform === "win32"
            ? killWindowsHostIfOurs(pid, queryTimeoutMs)
            : killHostIfOurs(pid, run),
        );
      }
      await step(() => rmSync(root, { recursive: true, force: true, ...REMOVE_RETRIES }));
      if (errors.length > 0) throw errors[0];
    },
  };
}

export type PageOpener = Pick<
  Firefox,
  "openContext" | "evaluate" | "contexts" | "closeContextIfOpen"
>;

/**
 * Opens `url` until its page has the title `title`, and returns that tab's context. An attempt that
 * has not shown it within `attemptMs`, three quarters of that for the load, is given up, whatever
 * step it stuck in, its tab closed, and tried again until `budgetMs` have passed.
 */
export async function openReloadedPage(
  firefox: PageOpener,
  { url, title }: { url: string; title: string },
  {
    budgetMs = PAGE_TIMEOUT_MS,
    attemptMs = RELOAD_ATTEMPT_MS,
  }: { budgetMs?: number; attemptMs?: number } = {},
): Promise<string> {
  const what = "the reloaded add-on to serve its settings page";
  const stepMs = attemptMs / 4;
  const newTabs = newTabsLister(firefox, stepMs);
  // Kept outside the poll, which knows only its own timeout when it cuts an attempt short.
  let failure: string | undefined;
  let shown: string;
  try {
    shown = await pollUntil(attempt, budgetMs, what);
  } catch (error: unknown) {
    if (failure === undefined) throw error;
    throw new Error(`timed out after ${budgetMs} ms waiting for ${what}: ${failure}`, {
      cause: error,
    });
  }
  // A given-up attempt's tab can appear, or outlive its close, after that attempt's last look.
  if (failure !== undefined) {
    const leftovers = attemptTabs((await newTabs.list()) ?? []);
    await closeAll(leftovers.filter((context) => context !== shown));
  }
  return shown;

  async function attempt(): Promise<string | undefined> {
    await newTabs.start();
    let givenUp = false;
    let opened: string | undefined;
    let seen: BrowsingContext[] | undefined;
    const deadline = Date.now() + attemptMs;
    const opening = firefox.openContext(url, 3 * stepMs).then((context) => {
      opened = context;
      if (givenUp) void closeAll([context]);
      return context;
    });
    // openContext closes its tab when the load fails, so a look after the failure is too late.
    const earlyLook = setTimeout(async () => {
      seen = await newTabs.list();
    }, 2 * stepMs);
    try {
      const context = await withDeadline(opening, attemptMs, `${url} to open`);
      const pageTitle = await withDeadline(
        firefox.evaluate(context, "document.title"),
        Math.max(deadline - Date.now(), 0),
        `the title of ${url}`,
      );
      if (pageTitle === title) return context;
      throw new Error(`the page is titled ${JSON.stringify(pageTitle)}`);
    } catch (error: unknown) {
      givenUp = true;
      const listed = await newTabs.list();
      const tabs = mergeTabs(seen, listed);
      failure = `${messageOf(error)}; ${describeNewTabs(tabs)}`;
      const own = opened === undefined ? [] : [opened];
      await closeAll([...new Set([...own, ...attemptTabs(tabs ?? [])])]);
      return undefined;
    } finally {
      clearTimeout(earlyLook);
    }
  }

  /** The tabs an attempt can have opened; one on any other page is not theirs. */
  function attemptTabs(tabs: readonly BrowsingContext[]): string[] {
    return tabs
      .filter((tab) => tab.url === "about:blank" || tab.url === url)
      .map(({ context }) => context);
  }

  /** Never rejects, and gives up on a close that is not answered. */
  async function closeAll(tabs: readonly string[]): Promise<void> {
    await Promise.all(
      tabs.map((context) =>
        withDeadline(firefox.closeContextIfOpen(context), stepMs, `${context} to close`).catch(
          () => undefined,
        ),
      ),
    );
  }
}

interface NewTabsLister {
  /** Notes the tabs open now, unless an earlier call did. */
  start(): Promise<void>;
  /** The tabs that were not open at `start`, or undefined when that is not known. */
  list(): Promise<BrowsingContext[] | undefined>;
}

/** Reads of the tab list that never reject and take at most `limitMs` each. */
function newTabsLister(firefox: PageOpener, limitMs: number): NewTabsLister {
  let before: Set<string> | undefined;
  return {
    async start() {
      if (before !== undefined) return;
      const tabs = await listTabs();
      if (tabs !== undefined) before = new Set(tabs.map(({ context }) => context));
    },
    async list() {
      const known = before;
      if (known === undefined) return undefined;
      return (await listTabs())?.filter(({ context }) => !known.has(context));
    },
  };

  function listTabs(): Promise<BrowsingContext[] | undefined> {
    return withDeadline(firefox.contexts(), limitMs, "the tab list").catch(() => undefined);
  }
}

/** The tabs of both looks, each with the URL of the later one that has it. */
function mergeTabs(
  earlier: BrowsingContext[] | undefined,
  later: BrowsingContext[] | undefined,
): BrowsingContext[] | undefined {
  if (earlier === undefined || later === undefined) return later ?? earlier;
  return [...new Map([...earlier, ...later].map((tab) => [tab.context, tab])).values()];
}

function describeNewTabs(tabs: readonly BrowsingContext[] | undefined): string {
  if (tabs === undefined) return "the tab list gave no answer";
  if (tabs.length === 0) return "no new tab was listed";
  return `the new tabs show ${JSON.stringify(tabs.map(({ url }) => url))}`;
}

/**
 * Asserts that a tool call has not settled after `ms`. Its handlers are attached here, so a later
 * `await` of the same promise still sees the outcome and nothing goes unhandled meanwhile.
 */
export async function stillPending(promise: Promise<unknown>, ms: number): Promise<void> {
  const started = Date.now();
  // Formatted only after the wait: a handler that throws would leave the call looking pending.
  let settled: { after: number; how: () => string } | undefined;
  promise.then(
    (value: unknown) => {
      settled = {
        after: Date.now() - started,
        how: () => `resolved with ${JSON.stringify(value)}`,
      };
    },
    (reason: unknown) => {
      settled = { after: Date.now() - started, how: () => `rejected: ${messageOf(reason)}` };
    },
  );
  await sleep(ms);
  if (settled !== undefined) {
    assert.fail(`the call settled ${settled.after} ms into the ${ms} ms wait: ${settled.how()}`);
  }
}

/**
 * `os.tmpdir()`, or /tmp when the host's longest socket path would not fit under it, as a real
 * path, so the paths the host and Firefox report (`/private/...` on macOS) equal the ones tests
 * build.
 */
function tempBase(): string {
  // Windows has no socket path to fit. Its temp folder can be an 8.3 path (C:\Users\RUNNER~1\...),
  // which setup does not take as LOCALAPPDATA; only the native realpath expands it.
  if (process.platform === "win32") return realpathSync.native(tmpdir());
  const base = realpathSync(tmpdir());
  const longest = join(base, LONGEST_SOCKET_TAIL);
  return Buffer.byteLength(longest) <= MAX_SOCKET_PATH_BYTES ? base : realpathSync("/tmp");
}

function childEnv(
  home: string,
  run: string,
  localAppData: string | undefined,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    // Windows names variables in any case, so the child must get one LOCALAPPDATA only.
    if (localAppData !== undefined && name.toUpperCase() === "LOCALAPPDATA") continue;
    env[name] = value;
  }
  return {
    ...env,
    HOME: home,
    XDG_RUNTIME_DIR: run,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    ...(localAppData === undefined ? {} : { LOCALAPPDATA: localAppData }),
  };
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Splits a message at its first newline: `summary + output` is the message. */
function splitFirstLine(message: string): { summary: string; output: string } {
  const end = message.indexOf("\n");
  if (end === -1) return { summary: message, output: "" };
  return { summary: message.slice(0, end), output: message.slice(end) };
}

/** A failed start's output: the rest of its message, then its Firefox's output if one launched. */
function startOutput(failure: StartFailure): string {
  const firefox = failure.firefox === undefined ? "" : describeOutput(failure.firefox.output());
  return `${failure.output}${firefox}`;
}

/**
 * The pid of the newest live host socket in `socketDir`, after checking that it runs this
 * checkout's `main.ts host`; undefined while there is none.
 */
function newestHost(socketDir: string): number | undefined {
  let names: string[];
  try {
    names = readdirSync(socketDir);
  } catch {
    return undefined;
  }
  const sockets = names
    .filter((name) => SOCKET_NAME.test(name))
    .map((name) => ({ pid: Number.parseInt(name, 10), mtimeMs: mtimeOf(join(socketDir, name)) }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { pid } of sockets) {
    const argv = readCmdline(pid);
    // A socket whose process is gone is a leftover; the host removes its own on a clean exit.
    if (argv === undefined) continue;
    assert.ok(
      isOurHost(argv),
      `the socket of pid ${pid} in ${socketDir} belongs to ${JSON.stringify(argv)}, not ${MAIN} host`,
    );
    return pid;
  }
  return undefined;
}

function mtimeOf(path: string): number {
  try {
    return lstatSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * The process's argv; on macOS, which has no /proc, ps's single line instead, since ps joins argv
 * with spaces and splitting it again is not safe. Undefined when the process is gone.
 */
function readCmdline(pid: number): string[] | undefined {
  if (process.platform === "darwin") {
    const result = spawnSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: PS_TIMEOUT_MS,
    });
    const line = result.stdout?.trimEnd() ?? "";
    if (result.error !== undefined || result.status !== 0 || line === "") return undefined;
    return [line];
  }
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .split("\0")
      .filter((part) => part !== "");
  } catch {
    return undefined;
  }
}

function isOurHost(argv: string[]): boolean {
  if (process.platform === "darwin") {
    const [line = ""] = argv;
    try {
      return line.endsWith(` ${MAIN} host`) || line.endsWith(` ${realpathSync(MAIN)} host`);
    } catch {
      return false;
    }
  }
  const [, script, command] = argv;
  if (script === undefined || command !== "host") return false;
  try {
    return realpathSync(script) === realpathSync(MAIN);
  } catch {
    return false;
  }
}

/** SIGKILLs `pid` only while it is still this checkout's host and runs in this run's root. */
function killHostIfOurs(pid: number, run: string): void {
  const argv = readCmdline(pid);
  if (argv === undefined || !isOurHost(argv)) return;
  // macOS has no /proc to read the environment from. The command-line check is enough there: the
  // pid came from this run's own socket folder, and test files run one at a time.
  if (process.platform !== "darwin") {
    let environ: string[];
    try {
      environ = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    } catch {
      return;
    }
    if (!environ.includes(`XDG_RUNTIME_DIR=${run}`)) return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}

/** What a host file's process turned out to be, once that can no longer change. */
type SettledHost = { kind: "gone" } | { kind: "foreign"; commandLine: string | undefined };

interface WindowsHostLookup {
  /** The newest host file's pid whose process runs this checkout's host. */
  pid: number | undefined;
  dir: string;
  /** The newer files passed over, with why. */
  skipped: string[];
}

/**
 * The account's own host folder on Windows, which every test file of a run shares, so killed
 * hosts leave files behind and their pids get reused: a file whose process is gone or runs
 * anything but this checkout's host is skipped. `settled` keeps those verdicts across lookups; a
 * host that is ours is checked again each time, since it can end with its Firefox.
 */
async function newestWindowsHost(settled: Map<string, SettledHost>): Promise<WindowsHostLookup> {
  const { dir, parent } = resolveHostFilesDir(osHomeOf());
  const { entries } = readHostFiles({ dir, parent });
  const ours = new Set<string>();
  const unsettled = entries.filter((entry) => !settled.has(hostKey(entry)));
  if (unsettled.length > 0) {
    // One query for every file, not one per pid: a powershell start takes about a second.
    const processes = new Map((await windowsProcesses()).map((found) => [found.pid, found]));
    for (const entry of unsettled) {
      const found = processes.get(entry.pid);
      if (found === undefined) settled.set(hostKey(entry), { kind: "gone" });
      else if (isOurWindowsHost(found.commandLine)) ours.add(hostKey(entry));
      else settled.set(hostKey(entry), { kind: "foreign", commandLine: found.commandLine });
    }
  }
  const skipped: string[] = [];
  for (const entry of entries) {
    if (ours.has(hostKey(entry))) return { pid: entry.pid, dir, skipped };
    const verdict = settled.get(hostKey(entry));
    skipped.push(
      verdict?.kind === "foreign"
        ? `pid ${entry.pid} runs ${verdict.commandLine ?? "a command line it cannot read"}`
        : `pid ${entry.pid} is gone`,
    );
  }
  return { pid: undefined, dir, skipped };
}

function hostKey(entry: { pid: number; mtimeMs: number }): string {
  return `${entry.pid}:${entry.mtimeMs}`;
}

/**
 * From source the launcher names this checkout's main.ts literally
 * (`"<node>" "<main>" host`). NTFS folds the case of ASCII letters only.
 */
function isOurWindowsHost(commandLine: string | undefined): boolean {
  if (commandLine === undefined) return false;
  const line = asciiLower(commandLine.trimEnd());
  const mains = [MAIN];
  try {
    mains.push(realpathSync.native(MAIN));
  } catch {
    // MAIN as written is still checked.
  }
  return mains.some((main) => line.endsWith(asciiLower(`"${main}" host`)));
}

/** Ends `pid`'s tree only while it still runs this checkout's host. */
async function killWindowsHostIfOurs(
  pid: number,
  queryTimeoutMs: number | undefined,
): Promise<void> {
  // The host's job object ends with Firefox, so this is normally a no-op after the Firefox kill.
  const [found] = await windowsProcesses(pid, queryTimeoutMs);
  if (found !== undefined && isOurWindowsHost(found.commandLine)) killTreeSync(pid);
}

/**
 * The items of a result's view of the page: those after its first framed item, which is the
 * result's own JSON (upload_file's after). Each framed item is given as the text inside its frame.
 */
export function viewItemsOf(result: ToolResult): { own: string[]; framed: string[] } {
  const first = result.texts.findIndex((text) => untrustedContent(text) !== undefined);
  assert.ok(first !== -1, `the result has no framed part:\n${result.texts.join("\n")}`);
  const items = result.texts.slice(first + 1);
  return {
    own: items.filter((text) => untrustedContent(text) === undefined),
    framed: items.flatMap((text) => {
      const inner = untrustedContent(text);
      return inner === undefined ? [] : [inner];
    }),
  };
}

/** Calls a tool and returns whether it failed and its text content. */
async function callTool(
  session: Session,
  name: string,
  args: Record<string, unknown>,
  timeoutMs = CALL_TIMEOUT_MS,
): Promise<ToolResult> {
  const result: unknown = await session.client.callTool({ name, arguments: args }, undefined, {
    timeout: timeoutMs,
  });
  assert.ok(isRecord(result), `${name} returned ${JSON.stringify(result)}`);
  const content: unknown[] = Array.isArray(result.content) ? result.content : [];
  const texts = content.flatMap((item: unknown) =>
    isRecord(item) && item.type === "text" && typeof item.text === "string" ? [item.text] : [],
  );
  const images = content.flatMap((item: unknown) =>
    isRecord(item) &&
    item.type === "image" &&
    typeof item.data === "string" &&
    typeof item.mimeType === "string"
      ? [{ data: item.data, mimeType: item.mimeType }]
      : [],
  );
  const first = texts[0];
  assert.ok(first !== undefined, `${name} returned no text: ${JSON.stringify(result)}`);
  return { isError: result.isError === true, text: first, texts, images };
}

/** A success result's JSON, from inside its untrusted frame. */
export function parseResult(text: string): unknown {
  const content = untrustedContent(text);
  assert.ok(content !== undefined, `the result is not one untrusted frame:\n${text}`);
  return JSON.parse(content);
}

/** The values an act's after.page can have. */
const ACT_PAGES: readonly unknown[] = [
  "loaded",
  "loading",
  "changed",
  "unchanged",
  "unsettled",
  "closed",
  "unknown",
];

/**
 * An act's result without its after, once after is checked to be a record with a page it can
 * have: for tests about what the act did rather than what followed it.
 */
export function withoutAfter(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value), `expected an act's result, got ${JSON.stringify(value)}`);
  const { after, ...rest } = value;
  assert.ok(
    isRecord(after) && ACT_PAGES.includes(after.page),
    `expected an act's after, got ${JSON.stringify(after)}`,
  );
  return rest;
}

/** The text inside an untrusted frame whose start and end lines carry the same id. */
export function untrustedContent(text: string): string | undefined {
  return UNTRUSTED_FRAME.exec(text)?.[2];
}

export function tabOf(value: unknown): TabInfo {
  assert.ok(isRecord(value), `expected { tab }, got ${JSON.stringify(value)}`);
  return checkTab(value.tab);
}

/**
 * The tab tab_open or navigate with a URL returned, once it shows `title`. Both return at DOM
 * ready, and a tab still loading has an empty title.
 */
export async function titledTab(
  harness: Harness,
  session: Session,
  tab: TabInfo,
  title: string,
): Promise<TabInfo> {
  if (tab.title === title) return tab;
  assert.equal(tab.title, "", `unexpected tab ${JSON.stringify(tab)}`);
  return pollUntil(
    async () => {
      const listed = tabsOf(await harness.ok(session, "tabs_list")).find(
        (each) => each.id === tab.id,
      );
      if (listed?.title === title) return listed;
      throw new Error(`tabs_list shows ${JSON.stringify(listed)}`);
    },
    PAGE_TIMEOUT_MS,
    `tab ${tab.id} to show ${title}`,
  );
}

export function tabsOf(value: unknown): TabInfo[] {
  assert.ok(
    isRecord(value) && Array.isArray(value.tabs),
    `expected { tabs }, got ${JSON.stringify(value)}`,
  );
  const tabs: unknown[] = value.tabs;
  return tabs.map(checkTab);
}

export function checkTab(value: unknown): TabInfo {
  assert.ok(
    isRecord(value) &&
      typeof value.id === "number" &&
      typeof value.url === "string" &&
      typeof value.title === "string" &&
      typeof value.active === "boolean",
    `expected a tab, got ${JSON.stringify(value)}`,
  );
  return { id: value.id, url: value.url, title: value.title, active: value.active };
}
