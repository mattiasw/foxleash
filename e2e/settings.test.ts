import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { type Firefox, PAGE_TIMEOUT_MS, pollUntil } from "./firefox.ts";
import { type FixtureServer, startFixtureServer, TITLES } from "./fixture-server.ts";
import {
  createHarness,
  EXTENSION_DIST,
  type Harness,
  type Session,
  tabOf,
  tabsOf,
  titledTab,
} from "./harness.ts";

// Seeded besides the first fixture server's site, which sorts before them (http: before https:);
// SITE_A read-only.
const SITE_A = "https://a.example";
const SITE_B = "https://b.example";

// What the settings page shows: its sites, each row's text, whether the list and the empty state
// are visible, the live region's text, and the site of the focused button, or "heading".
const PAGE_STATE = `JSON.stringify({
  sites: [...document.querySelectorAll("#sites button")].map((button) => button.dataset.site),
  texts: [...document.querySelectorAll("#sites > li > span")].map((span) => span.textContent),
  list: !document.getElementById("sites").hidden,
  empty: !document.getElementById("sites-empty").hidden,
  status: document.getElementById("status").textContent,
  focus:
    document.activeElement === document.getElementById("sites-heading")
      ? "heading"
      : (document.activeElement?.dataset?.site ?? null),
})`;

// The text of each session answer row the settings page lists.
const ANSWER_ROWS = `JSON.stringify(
  [...document.querySelectorAll("#answers li span")].map((span) => span.textContent)
)`;

interface PageState {
  sites: string[];
  texts: string[];
  list: boolean;
  empty: boolean;
  status: string;
  focus: string | null;
}

// One Firefox for the file: the tests run in order and share the tab the first one opens.
describe("sites allowed always, in real Firefox", () => {
  let harness: Harness;
  let first: FixtureServer;
  let second: FixtureServer;
  let firefox: Firefox;
  let session: Session;
  let tabId = -1;
  let context = "";

  before(
    async () => {
      harness = createHarness();
      harness.install();
      first = await startFixtureServer();
      second = await startFixtureServer();
      firefox = await harness.startFirefox(EXTENSION_DIST);
      const grantedAt = new Date().toISOString();
      await harness.seedSettings({
        [`site:${first.site}`]: { grantedAt },
        [`site:${SITE_A}`]: { grantedAt, readOnly: true },
        [`site:${SITE_B}`]: { grantedAt },
      });
      session = await harness.connect();
      await harness.waitUntilReady(session);
    },
    { timeout: 120_000 },
  );

  after(
    async () => {
      try {
        await harness?.close();
      } finally {
        await Promise.all([first?.close(), second?.close()]);
      }
    },
    { timeout: 60_000 },
  );

  test("a tab the user takes to an unapproved site shows the agent only that site", async () => {
    const opened = tabOf(await harness.ok(session, "tab_open", { url: first.url("/a") }));
    assert.equal(opened.url, first.url("/a"));
    await titledTab(harness, session, opened, TITLES.a);
    tabId = opened.id;
    context = await firefox.waitForContext((tab) => tab.url === first.url("/a"), 10_000);

    await firefox.navigate(context, second.url("/b"));
    const tabs = tabsOf(await harness.ok(session, "tabs_list"));
    assert.deepEqual(
      tabs.map(({ id, url, title }) => ({ id, url, title })),
      [{ id: tabId, url: second.site, title: "" }],
    );
  });

  test("a local file shows the agent only that it is a file", async () => {
    const page = join(harness.root, "page.html");
    writeFileSync(page, "<!doctype html><title>Local notes</title><p>Local notes</p>\n");
    await firefox.navigate(context, pathToFileURL(page).href);
    const tabs = tabsOf(await harness.ok(session, "tabs_list"));
    assert.deepEqual(
      tabs.map(({ id, url, title }) => ({ id, url, title })),
      [{ id: tabId, url: "file:", title: "" }],
    );
  });

  test("revoking sites on the settings page moves focus along the list and redacts their tabs", async () => {
    const shown = tabOf(await harness.ok(session, "navigate", { tabId, url: first.url("/a") }));
    assert.equal(shown.url, first.url("/a"));
    const page = await harness.settingsPage();
    const sites = [first.site, SITE_A, SITE_B];
    await waitForPage(page, {
      sites,
      texts: [first.site, `${SITE_A}: read only`, SITE_B],
      list: true,
      empty: false,
      status: "",
      focus: null,
    });

    // Neither the second click of a double-click nor a held Enter revokes anything; a held Tab
    // still moves on.
    const cancelled = await firefox.evaluate(
      page,
      `(() => {
        const button = document.querySelector(${JSON.stringify(revokeButton(first.site))});
        button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
        const cancels = (init) =>
          !button.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
        return JSON.stringify([
          cancels({ key: "Enter", repeat: true }),
          cancels({ key: "Enter" }),
          cancels({ key: "Tab", repeat: true }),
        ]);
      })()`,
    );
    assert.equal(cancelled, "[true,false,false]");

    await revoke(page, SITE_A, [first.site, SITE_B], SITE_B);
    await revoke(page, SITE_B, [first.site], first.site);
    await revoke(page, first.site, [], "heading");

    const tabs = tabsOf(await harness.ok(session, "tabs_list"));
    assert.deepEqual(
      tabs.map(({ id, url, title }) => ({ id, url, title })),
      [{ id: tabId, url: first.site, title: "" }],
    );
  });

  test("a site allowed for this session with the read-only box ticked is listed as allowed for reading only", async (t) => {
    const asking = await harness.connect();
    t.after(() => asking.close());
    await harness.waitUntilReady(asking);
    const opening = harness.ok(asking, "tab_open", { url: second.url("/a") });
    opening.catch(() => undefined);
    const prompt = await harness.promptContext();
    await firefox.click(prompt, "#read-only");
    assert.equal(
      await firefox.evaluate(prompt, 'document.getElementById("read-only").checked'),
      true,
    );
    await harness.waitForArmed(prompt);
    await firefox.click(prompt, 'button[data-answer="once"]');
    await titledTab(harness, asking, tabOf(await opening), TITLES.a);

    const page = await harness.settingsPage();
    t.after(() => firefox.closeContext(page));
    const row = `${second.site}: allowed for reading only this session (`;
    await pollUntil(
      async () => {
        const rows: unknown = JSON.parse(String(await firefox.evaluate(page, ANSWER_ROWS)));
        assert.ok(Array.isArray(rows));
        if (rows.some((text) => String(text).startsWith(row))) return true;
        throw new Error(`the settings page lists ${JSON.stringify(rows)}`);
      },
      PAGE_TIMEOUT_MS,
      `the settings page to list ${row}`,
    );
  });

  /** Clicks a site's Revoke button with real input and waits for the page to show the result. */
  async function revoke(page: string, site: string, sites: string[], focus: string): Promise<void> {
    const button = revokeButton(site);
    // Focused first, so the focus move is checked whatever a click does to focus.
    await firefox.evaluate(page, `document.querySelector(${JSON.stringify(button)}).focus()`);
    await firefox.click(page, button);
    const listed = sites.length > 0;
    await waitForPage(page, {
      sites,
      texts: sites,
      list: listed,
      empty: !listed,
      status: `Revoked ${site}`,
      focus,
    });
  }

  async function waitForPage(page: string, expected: PageState): Promise<void> {
    const want = JSON.stringify(expected);
    await pollUntil(
      async () => {
        const state = await firefox.evaluate(page, PAGE_STATE);
        if (state === want) return true;
        throw new Error(`the settings page shows ${String(state)}`);
      },
      PAGE_TIMEOUT_MS,
      `the settings page to show ${want}`,
    );
  }
});

function revokeButton(site: string): string {
  return `button[aria-label="Revoke ${site}"]`;
}
