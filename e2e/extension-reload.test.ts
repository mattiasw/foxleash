import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setTimeout as sleep, setImmediate as turn } from "node:timers/promises";
import { type BrowsingContext, pollUntil } from "./firefox.ts";
import { openReloadedPage, type PageOpener } from "./harness.ts";

const SETTINGS_URL = "moz-extension://4e1d/options.html";
const TITLE = "Reloaded settings";
const PAGE = { url: SETTINGS_URL, title: TITLE };
const OTHER_SITE = "https://other.example/";
/** The tabs the test itself has open, one of them on the URL a new tab starts at. */
const OWN_TABS: readonly BrowsingContext[] = [
  { context: "own-blank", url: "about:blank" },
  { context: "own-site", url: "https://own.example/" },
];
// The fakes answer without a timer, so only an answer that never comes meets the short limit.
const LIMITS = { budgetMs: 2_000, attemptMs: 40 };
const WHAT = "the reloaded add-on to serve its settings page";

describe("openReloadedPage", () => {
  test("gives up a tab that never opens, and leaves the other tabs alone", async () => {
    const browser = fakeBrowser([
      () => {
        browser.add("about:blank");
        browser.add(OTHER_SITE);
        return never();
      },
      opensPage,
    ]);
    const shown = await openReloadedPage(browser.firefox, PAGE, LIMITS);
    browser.assertRetriedWith([OTHER_SITE]);
    browser.assertOpen([OTHER_SITE], shown);
  });

  test("closes a tab that opens only after its attempt was given up", async () => {
    const late = Promise.withResolvers<string>();
    const browser = fakeBrowser([() => late.promise, opensPage]);
    const shown = await openReloadedPage(browser.firefox, PAGE, LIMITS);
    const context = browser.add(SETTINGS_URL);
    late.resolve(context);
    await pollUntil(
      async () => (browser.isOpen(context) ? undefined : true),
      1_000,
      "the late tab to close",
    );
    browser.assertOpen([], shown);
  });

  test("gives up a page whose title is never read", async () => {
    const browser = fakeBrowser([opensUnreadablePage, opensPage]);
    const shown = await openReloadedPage(browser.firefox, PAGE, LIMITS);
    browser.assertRetriedWith([]);
    browser.assertOpen([], shown);
  });

  test("closes a page with another title and tries again", async () => {
    const browser = fakeBrowser([opensOldPage, opensPage]);
    const shown = await openReloadedPage(browser.firefox, PAGE, LIMITS);
    browser.assertRetriedWith([]);
    browser.assertOpen([], shown);
  });

  test("goes on when closing the stuck tab is never answered", async () => {
    const browser = fakeBrowser([opensUnreadablePage, opensPage], {
      closeContextIfOpen(context) {
        browser.close(context);
        return never();
      },
    });
    const shown = await openReloadedPage(browser.firefox, PAGE, LIMITS);
    browser.assertRetriedWith([]);
    browser.assertOpen([], shown);
  });

  test("goes on when the tab list is never answered", async () => {
    const browser = fakeBrowser([opensUnreadablePage, opensPage], {
      contexts: () => never(),
    });
    const shown = await openReloadedPage(browser.firefox, PAGE, LIMITS);
    browser.assertRetriedWith([]);
    browser.assertOpen([], shown);
  });

  test("goes on when the first read of the tab list fails", async () => {
    let reads = 0;
    const browser = fakeBrowser([opensUnreadablePage, opensPage], {
      async contexts() {
        reads += 1;
        if (reads === 1) throw new Error("no tab list");
        return browser.list();
      },
    });
    const shown = await openReloadedPage(browser.firefox, PAGE, LIMITS);
    browser.assertRetriedWith([]);
    browser.assertOpen([], shown);
  });

  test("says what the tab showed when every load sticks", async () => {
    const stuck = "about:neterror?stuck";
    const browser = fakeBrowser([
      async (_browser, timeoutMs) => {
        const context = browser.add(stuck);
        await sleep(timeoutMs);
        browser.close(context);
        browser.add(OTHER_SITE);
        const text = `timed out after ${timeoutMs} ms waiting for ${SETTINGS_URL} to load`;
        throw new Error(`${text}: ${text}`);
      },
    ]);
    const started = Date.now();
    const message = await failureOf(browser.firefox, { budgetMs: 500, attemptMs: 40 });
    assert.ok(Date.now() - started < 5_000, "the failure came long after the budget");
    assert.ok(message.startsWith(`timed out after 500 ms waiting for ${WHAT}: `), message);
    assert.match(message, /; the new tabs show \[.*"about:neterror\?stuck".*\]$/);
  });

  test("keeps the last finished attempt's record when the budget cuts a later one", async () => {
    const browser = fakeBrowser([opensOldPage, () => never()]);
    assert.equal(
      await failureOf(browser.firefox, { budgetMs: 200, attemptMs: 400 }),
      `timed out after 200 ms waiting for ${WHAT}: the page is titled "Old settings"; ` +
        `the new tabs show ["${SETTINGS_URL}"]`,
    );
  });

  test("leaves no rejection unhandled when a given-up tab fails late", async () => {
    const late = Promise.withResolvers<string>();
    const browser = fakeBrowser([() => late.promise, opensPage]);
    const shown = await openReloadedPage(browser.firefox, PAGE, LIMITS);
    late.reject(new Error("no answer"));
    await turn();
    await turn();
    browser.assertOpen([], shown);
  });

  test("leaves no rejection unhandled when closing a late tab fails", async () => {
    const late = Promise.withResolvers<string>();
    const browser = fakeBrowser([() => late.promise, opensPage], {
      async closeContextIfOpen(context) {
        browser.close(context);
        throw new Error("the close failed");
      },
    });
    const shown = await openReloadedPage(browser.firefox, PAGE, LIMITS);
    late.resolve(browser.add(SETTINGS_URL));
    await turn();
    await turn();
    browser.assertOpen([], shown);
  });

  test("closes a given-up attempt's tab that appears during a later attempt", async () => {
    const browser = fakeBrowser([
      () => never(),
      () => {
        browser.add("about:blank");
        return opensPage(browser);
      },
    ]);
    const shown = await openReloadedPage(browser.firefox, PAGE, LIMITS);
    browser.assertOpen([], shown);
  });
});

/** What one call of `openContext` does. */
type Opening = (browser: FakeBrowser, timeoutMs: number) => Promise<string>;

function opensPage(browser: FakeBrowser): Promise<string> {
  return Promise.resolve(browser.add(SETTINGS_URL, TITLE));
}

function opensOldPage(browser: FakeBrowser): Promise<string> {
  return Promise.resolve(browser.add(SETTINGS_URL, "Old settings"));
}

/** Opens the page, but the read of its title is never answered. */
function opensUnreadablePage(browser: FakeBrowser): Promise<string> {
  return Promise.resolve(browser.add(SETTINGS_URL, never()));
}

function never<T>(): Promise<T> {
  return new Promise(() => {});
}

interface FakeBrowser {
  firefox: PageOpener;
  /** Opens a tab whose title read gives `title`, a promise for one that comes late or never. */
  add(url: string, title?: unknown): string;
  close(context: string): void;
  isOpen(context: string): boolean;
  list(): BrowsingContext[];
  /** Asserts that the second attempt was the last, and found the test's tabs and `others` open. */
  assertRetriedWith(others: readonly string[]): void;
  /** Asserts that the tabs open now are the test's own, `others` and the settings page `shown`. */
  assertOpen(others: readonly string[], shown: string): void;
}

/** A browser with OWN_TABS open. Attempt n does `openings[n]`, and those after the last repeat it. */
function fakeBrowser(
  openings: readonly Opening[],
  overrides: Partial<PageOpener> = {},
): FakeBrowser {
  let tabs: BrowsingContext[] = [...OWN_TABS];
  const titles = new Map<string, unknown>();
  /** The tabs open at the start of each attempt. */
  const atOpening: BrowsingContext[][] = [];
  let added = 0;
  const browser: FakeBrowser = {
    firefox: {
      async openContext(url, timeoutMs) {
        assert.equal(url, SETTINGS_URL);
        assert.ok(timeoutMs !== undefined, "the load has no limit of its own");
        const opening = openings[Math.min(atOpening.length, openings.length - 1)];
        assert.ok(opening !== undefined);
        atOpening.push(browser.list());
        return opening(browser, timeoutMs);
      },
      async evaluate(context, expression) {
        assert.equal(expression, "document.title");
        return titles.get(context);
      },
      contexts: async () => browser.list(),
      closeContextIfOpen: async (context) => browser.close(context),
      ...overrides,
    },
    add(url, title) {
      added += 1;
      const context = `new-${added}`;
      tabs.push({ context, url });
      titles.set(context, title);
      return context;
    },
    close(context) {
      tabs = tabs.filter((tab) => tab.context !== context);
    },
    isOpen: (context) => tabs.some((tab) => tab.context === context),
    list: () => [...tabs],
    assertRetriedWith(others) {
      assert.equal(atOpening.length, 2, "the number of attempts");
      assertTabs(atOpening[1] ?? [], others);
    },
    assertOpen(others, shown) {
      const page = tabs.find((tab) => tab.context === shown);
      assert.equal(page?.url, SETTINGS_URL, "the returned tab is not open on the settings page");
      assert.equal(titles.get(shown), TITLE);
      assertTabs(
        tabs.filter((tab) => tab !== page),
        others,
      );
    },
  };
  return browser;
}

function assertTabs(tabs: readonly BrowsingContext[], others: readonly string[]): void {
  assert.deepEqual(tabs.slice(0, OWN_TABS.length), OWN_TABS);
  assert.deepEqual(
    tabs.slice(OWN_TABS.length).map(({ url }) => url),
    others,
  );
}

async function failureOf(
  firefox: PageOpener,
  limits: { budgetMs: number; attemptMs: number },
): Promise<string> {
  try {
    await openReloadedPage(firefox, PAGE, limits);
  } catch (error: unknown) {
    assert.ok(error instanceof Error);
    return error.message;
  }
  assert.fail("the page was opened");
}
