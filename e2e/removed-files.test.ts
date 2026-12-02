import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DIAGNOSTIC_READ_MS, downloadsSince } from "./downloads.ts";
import { describeOutput, type Firefox, isRecord, PAGE_TIMEOUT_MS, pollUntil } from "./firefox.ts";
import { type FixtureServer, startFixtureServer } from "./fixture-server.ts";
import {
  createHarness,
  EXTENSION_DIST,
  type Harness,
  messageOf,
  parseResult,
  type Session,
  tabOf,
  tabsOf,
} from "./harness.ts";

/** The e2e script's --test-timeout: a failure message is complete before it. */
const TEST_TIMEOUT_MS = 60_000;

/** The name the other site's page gives the file it builds. */
const BUILT_NAME = "built-page";
/** An add-on that makes Firefox open new tabs next to the selected one. */
const NEW_TAB_POSITION_EXTENSION = fileURLToPath(
  new URL("./new-tab-position-extension", import.meta.url),
);
/** How long after Foxleash selected the notice tab it selects it again at the earliest. */
const SELECT_INTERVAL_MS = 60_000;

/** A tab as the extension's own pages read it. */
interface ExtensionTab {
  id: number;
  windowId: number;
  index: number;
  active: boolean;
  groupId: number;
  url: string;
}

// One Firefox for the file's first part: its tests run in order and share the notice tab.
describe("the page that names the downloads Foxleash removed, in real Firefox", () => {
  let harness: Harness;
  let fixtures: FixtureServer;
  let firefox: Firefox;
  let session: Session;
  let settings = "";
  /** Every tool result's text, which must never hold a removed file's name. */
  const results: string[] = [];
  /** When Foxleash first selected the notice tab. */
  let firstSelect = 0;
  /** When the setup began: a failure message lists the downloads since. */
  let began = 0;
  /** When the running test began, so that a failure message is complete before its timeout. */
  let testStarted = 0;

  before(
    async () => {
      began = Date.now();
      harness = createHarness();
      harness.install();
      fixtures = await startFixtureServer();
      firefox = await harness.startFirefox(EXTENSION_DIST);
      await harness.seedSettings({
        [`site:${fixtures.site}`]: { grantedAt: new Date().toISOString() },
      });
      session = await harness.connect();
      await harness.waitUntilReady(session);
      // Kept open: reading the tabs from it selects none.
      settings = await harness.settingsPage();
    },
    { timeout: 120_000 },
  );

  after(
    async () => {
      try {
        await harness?.close();
      } finally {
        await fixtures?.close();
      }
    },
    { timeout: 60_000 },
  );

  beforeEach(() => {
    testStarted = Date.now();
  });

  test("a file a page builds on a site the session may not act on opens the page, in no group, last in its window", async () => {
    const tab = await removeBuiltFile();
    firstSelect = Date.now();
    const notice = await noticePage();
    const text = await waitForRows(notice, 1);
    assert.match(text, new RegExp(BUILT_NAME));
    assert.match(text, new RegExp(`localhost:${fixtures.port}`));
    const tabs = await extensionTabs();
    const [shown] = noticeTabs(tabs);
    assert.ok(shown !== undefined, JSON.stringify(tabs));
    assert.equal(shown.groupId, -1);
    assert.equal(shown.index, lastIndexIn(tabs, shown.windowId));
    await assertNotListed(shown.id);
    await ok("tab_close", { tabId: tab.id });
  });

  test("a second removal adds a row to the open page and opens no second tab", async () => {
    const tab = await removeBuiltFile();
    const notice = await noticePage();
    await waitForRows(notice, 2);
    assert.equal(noticeTabs(await extensionTabs()).length, 1);
    await assertNotListed();
    await ok("tab_close", { tabId: tab.id });
  });

  test("after the user closed the page, a removal within a minute of the last select opens one tab, unselected", async (t) => {
    await firefox.closeContext(await noticePage());
    await pollUntil(
      async () => (noticeTabs(await extensionTabs()).length === 0 ? true : undefined),
      PAGE_TIMEOUT_MS,
      "the notice tab to close",
    );
    const tab = await removeBuiltFile();
    const notice = await noticePage();
    const text = await waitForRows(notice, 3);
    assert.equal(text.split(BUILT_NAME).length - 1 >= 3, true, text);
    const tabs = await extensionTabs();
    const shown = noticeTabs(tabs);
    assert.equal(shown.length, 1);
    assert.equal(shown[0]?.groupId, -1);
    const elapsed = Date.now() - firstSelect;
    if (elapsed < SELECT_INTERVAL_MS - 5_000) {
      assert.equal(shown[0]?.active, false);
      // The session's tab stays the selected one.
      assert.equal(tabs.find((each) => each.id === tab.id)?.active, true);
    } else {
      t.diagnostic(`not checked unselected: ${elapsed} ms since the first select`);
    }
    await assertNotListed(shown[0]?.id);
    await ok("tab_close", { tabId: tab.id });
  });

  test("no tool result holds a removed file's name", () => {
    assert.ok(results.length > 0);
    for (const text of results) assert.equal(text.includes(BUILT_NAME), false, text);
  });

  /** Opens a session tab whose frame, of the other site, builds a file; returns once it did. */
  async function removeBuiltFile(): Promise<{ id: number }> {
    const url = fixtures.url("/foreign/built-frame");
    const tab = tabOf(await ok("tab_open", { url }));
    await waitForSaved(firefox, url);
    return tab;
  }

  async function ok(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const result = await harness.call(session, name, args);
    results.push(result.text);
    assert.equal(result.isError, false, `${name} failed:\n${result.text}`);
    return parseResult(result.text);
  }

  /** tabs_list lists no notice tab, nor the one given. */
  async function assertNotListed(id?: number): Promise<void> {
    const listed = tabsOf(await ok("tabs_list"));
    assert.equal(
      listed.some((each) => each.id === id || /removed\.html/.test(each.url)),
      false,
      JSON.stringify(listed),
    );
  }

  function noticePage(): Promise<string> {
    return harness.pageContext("removed.html");
  }

  /**
   * Waits until the page lists `count` removals, and returns its text. When it does not, or when it
   * lists a download Foxleash could not remove, the error says what the page lists, what Firefox
   * downloaded since the setup began, and Firefox's output, where the extension's warnings are.
   */
  async function waitForRows(context: string, count: number): Promise<string> {
    try {
      const { text, removals } = await pollUntil(
        async () => {
          const rows = await firefox.evaluate(
            context,
            'document.querySelectorAll("#removals > li").length',
          );
          if (rows !== count) return undefined;
          // The request the page polls its rows with.
          const removals = String(
            await firefox.evaluate(
              context,
              'browser.runtime.sendMessage({ type: "removed_files" }).then((reply) => JSON.stringify(reply.removals ?? null))',
            ),
          );
          const text = String(await firefox.evaluate(context, "document.body.innerText"));
          return { text, removals };
        },
        PAGE_TIMEOUT_MS,
        `the notice page to list ${count} removals`,
      );
      const kept = keptFiles(removals, count);
      if (kept.length > 0) {
        throw new Error(
          `the notice page lists ${kept.length} ${kept.length === 1 ? "download" : "downloads"} Foxleash could not remove: ${JSON.stringify(kept)}`,
        );
      }
      return text;
    } catch (error: unknown) {
      const ms = Math.max(
        0,
        Math.min(DIAGNOSTIC_READ_MS, testStarted + TEST_TIMEOUT_MS - 2_000 - Date.now()),
      );
      // The settings page reads the downloads, so that no tab is opened or selected.
      const [page, downloads] = await Promise.all([
        rowsOf(context, ms),
        downloadsSince(firefox, began, { context: settings, ms }),
      ]);
      throw new Error(
        `${messageOf(error)}; ${page}; ${downloads}${describeOutput(firefox.output())}`,
        { cause: error },
      );
    }
  }

  /** How many removals the notice page lists and its text, read within `ms`; never throws. */
  async function rowsOf(context: string, ms: number): Promise<string> {
    try {
      const json = await pollUntil(
        async () => {
          const state = await firefox.evaluate(
            context,
            'JSON.stringify({ rows: document.querySelectorAll("#removals > li").length, text: document.body.innerText.slice(0, 2000) })',
          );
          return typeof state === "string" ? state : undefined;
        },
        ms,
        "the notice page's rows",
      );
      return `the notice page: ${json}`;
    } catch (error: unknown) {
      return `the notice page not read: ${messageOf(error)}`;
    }
  }

  function extensionTabs(): Promise<ExtensionTab[]> {
    return tabsFrom(firefox, settings);
  }

  function noticeTabs(tabs: ExtensionTab[]): ExtensionTab[] {
    return tabs.filter((each) => each.url === firefox.extensionUrl("removed.html"));
  }
});

// Firefox's setting "open new tabs next to the current one" puts a tab created without an index
// into the selected tab's group.
describe("the notice tab while Firefox opens new tabs next to the current one, in real Firefox", () => {
  let harness: Harness;
  let fixtures: FixtureServer;
  let firefox: Firefox;
  let session: Session;
  let settings = "";

  before(
    async () => {
      harness = createHarness();
      harness.install();
      fixtures = await startFixtureServer();
      firefox = await harness.startFirefox(EXTENSION_DIST);
      await firefox.installExtension(NEW_TAB_POSITION_EXTENSION);
      await harness.seedSettings({
        [`site:${fixtures.site}`]: { grantedAt: new Date().toISOString() },
      });
      session = await harness.connect();
      await harness.waitUntilReady(session);
      settings = await harness.settingsPage();
    },
    { timeout: 120_000 },
  );

  after(
    async () => {
      try {
        await harness?.close();
      } finally {
        await fixtures?.close();
      }
    },
    { timeout: 60_000 },
  );

  test("opens in no group, last in its window, while a tab of the session's group is selected", async () => {
    const url = fixtures.url("/foreign/built-frame?inert=1");
    const agent = tabOf(await harness.ok(session, "tab_open", { url }));
    const group = (await tabsFrom(firefox, settings)).find((each) => each.id === agent.id);
    assert.ok(group !== undefined && group.groupId !== -1 && group.active);
    // The setting took: a tab created without an index joins the selected tab's group.
    await pollUntil(
      async () => {
        const probe = await firefox.evaluate(
          settings,
          'browser.tabs.create({ url: "about:blank", active: false }).then(async (tab) => { await browser.tabs.remove(tab.id); return tab.groupId; })',
        );
        return probe === group.groupId ? true : undefined;
      },
      PAGE_TIMEOUT_MS,
      "a probe tab to join the session's group",
    );
    await harness.ok(session, "tab_close", { tabId: agent.id });

    const built = fixtures.url("/foreign/built-frame");
    const tab = tabOf(await harness.ok(session, "tab_open", { url: built }));
    await waitForSaved(firefox, built);
    await harness.pageContext("removed.html");
    const listedAtOnce = tabsOf(await harness.ok(session, "tabs_list"));
    const tabs = await tabsFrom(firefox, settings);
    const notice = tabs.find((each) => each.url === firefox.extensionUrl("removed.html"));
    assert.ok(notice !== undefined, JSON.stringify(tabs));
    assert.equal(notice.groupId, -1);
    assert.equal(notice.index, lastIndexIn(tabs, notice.windowId));
    for (const listed of [listedAtOnce, tabsOf(await harness.ok(session, "tabs_list"))]) {
      assert.equal(
        listed.some((each) => each.id === notice.id),
        false,
        JSON.stringify(listed),
      );
    }
    await harness.ok(session, "tab_close", { tabId: tab.id });
  });
});

/** Waits until the page at `url` says its frame saved the file it built. */
async function waitForSaved(firefox: Firefox, url: string): Promise<void> {
  const found = await pollUntil(
    async () => (await firefox.contexts()).find((context) => context.url === url),
    PAGE_TIMEOUT_MS,
    `a tab showing ${url}`,
  );
  await pollUntil(
    async () =>
      (await firefox.evaluate(found.context, "window.saved === true")) === true ? true : undefined,
    PAGE_TIMEOUT_MS,
    `the page at ${url} to save its file`,
  );
}

/** Every tab, as the extension's page `context` reads it. */
async function tabsFrom(firefox: Firefox, context: string): Promise<ExtensionTab[]> {
  const json = await firefox.evaluate(
    context,
    "browser.tabs.query({}).then((tabs) => JSON.stringify(tabs.map(({ id, windowId, index, active, groupId, url }) => ({ id, windowId, index, active, groupId, url }))))",
  );
  const tabs: unknown = JSON.parse(String(json));
  assert.ok(Array.isArray(tabs), `tabs.query returned ${String(json)}`);
  return tabs.map((tab: unknown) => {
    assert.ok(
      isRecord(tab) &&
        typeof tab.id === "number" &&
        typeof tab.windowId === "number" &&
        typeof tab.index === "number" &&
        typeof tab.active === "boolean" &&
        typeof tab.groupId === "number" &&
        typeof tab.url === "string",
      JSON.stringify(tab),
    );
    return {
      id: tab.id,
      windowId: tab.windowId,
      index: tab.index,
      active: tab.active,
      groupId: tab.groupId,
      url: tab.url,
    };
  });
}

function lastIndexIn(tabs: ExtensionTab[], windowId: number): number {
  return Math.max(...tabs.filter((each) => each.windowId === windowId).map((each) => each.index));
}

/**
 * The names of the removals in the background's reply to the notice page that Foxleash could not
 * remove. Throws when the reply is not that shape or lists fewer than `count` removals.
 */
function keptFiles(json: string, count: number): string[] {
  const removals: unknown = JSON.parse(json);
  assert.ok(
    Array.isArray(removals) && removals.length >= count,
    `the background's removals: ${json}`,
  );
  return removals.flatMap((row: unknown) => {
    assert.ok(
      isRecord(row) && typeof row.kept === "boolean" && typeof row.file === "string",
      JSON.stringify(row),
    );
    return row.kept ? [row.file] : [];
  });
}
