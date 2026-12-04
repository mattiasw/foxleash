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
  untrustedContent,
  withoutAfter,
} from "./harness.ts";

// Seeded besides the first fixture server's site, which sorts before them (http: before https:);
// SITE_A read-only.
const SITE_A = "https://a.example";
const SITE_B = "https://b.example";

const REF = "([a-z]{1,7}[1-9][0-9]*)";

// What the settings page shows: its sites, each row's text, whether the list and the empty state
// are visible, the live region's text, and the accessible name of the focused element, or
// "heading".
const PAGE_STATE = `JSON.stringify({
  sites: [...document.querySelectorAll('#sites button[data-action="revoke"]')].map(
    (button) => button.dataset.site,
  ),
  texts: [...document.querySelectorAll("#sites > li > span")].map((span) => span.textContent),
  list: !document.getElementById("sites").hidden,
  empty: !document.getElementById("sites-empty").hidden,
  status: document.getElementById("status").textContent,
  focus:
    document.activeElement === document.getElementById("sites-heading")
      ? "heading"
      : (document.activeElement?.getAttribute("aria-label") ?? null),
})`;

// The text of each session answer row the settings page lists.
const ANSWER_ROWS = `JSON.stringify(
  [...document.querySelectorAll("#answers li span")].map((span) => span.textContent)
)`;

// The sessions section: its rows, the live region's text and the accessible name of the focused
// element, or "heading".
const ANSWERS_STATE = `JSON.stringify({
  rows: [...document.querySelectorAll("#answers li span")].map((span) => span.textContent),
  status: document.getElementById("answers-status").textContent,
  focus:
    document.activeElement === document.getElementById("answers-heading")
      ? "heading"
      : (document.activeElement?.getAttribute("aria-label") ?? null),
})`;

interface Act {
  tabId: number;
  ref: string;
}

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

    await revoke(page, SITE_A, [first.site, SITE_B], `Revoke ${SITE_B}`);
    await revoke(page, SITE_B, [first.site], `Revoke ${first.site}`);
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

  test("a site allowed always switches between read only and acting, only on a real click", async (t) => {
    const grantedAt = new Date().toISOString();
    const key = `site:${first.site}`;
    await harness.seedSettings({ [key]: { grantedAt } });
    const act = await openAct(session, first);
    const page = await harness.settingsPage();
    t.after(() => firefox.closeContext(page));
    const readOnly: PageState = {
      sites: [first.site],
      texts: [`${first.site}: read only`],
      list: true,
      empty: false,
      status: `${first.site} is now read only`,
      focus: `Allow acting ${first.site}`,
    };

    await clickFocused(page, `Make read only ${first.site}`);
    await waitForPage(page, readOnly);
    assert.equal(await storedValue(page, key), JSON.stringify({ grantedAt, readOnly: true }));
    await assertClickRefused(session, act, first.site);

    // A click made by a script does not widen.
    await firefox.evaluate(
      page,
      `document.querySelector(${JSON.stringify(labelled(`Allow acting ${first.site}`))}).click(); true`,
    );
    await settle(page);
    assert.equal(await storedValue(page, key), JSON.stringify({ grantedAt, readOnly: true }));
    assert.equal(await firefox.evaluate(page, PAGE_STATE), JSON.stringify(readOnly));
    await assertClickRefused(session, act, first.site);

    await firefox.click(page, labelled(`Allow acting ${first.site}`));
    const full: PageState = {
      ...readOnly,
      texts: [first.site],
      status: `The agent may now act on ${first.site}`,
      focus: `Make read only ${first.site}`,
    };
    await waitForPage(page, full);
    assert.equal(await storedValue(page, key), JSON.stringify({ grantedAt }));
    await assertClickWorks(session, act);

    // The second click of a double-click switches nothing.
    await firefox.evaluate(
      page,
      `document.querySelector(${JSON.stringify(labelled(`Make read only ${first.site}`))}).dispatchEvent(
        new MouseEvent("click", { bubbles: true, detail: 2 }),
      )`,
    );
    await settle(page);
    assert.equal(await storedValue(page, key), JSON.stringify({ grantedAt }));
    assert.equal(await firefox.evaluate(page, PAGE_STATE), JSON.stringify(full));
    await assertClickWorks(session, act);
  });

  test("a session's site switches between read only and acting whatever the stored grant says", async (t) => {
    const asking = await harness.connect();
    t.after(() => asking.close());
    await harness.waitUntilReady(asking);
    const opening = harness.ok(asking, "tab_open", { url: second.url("/act") });
    opening.catch(() => undefined);
    const prompt = await harness.promptContext();
    await harness.waitForArmed(prompt);
    await firefox.click(prompt, 'button[data-answer="once"]');
    const opened = await titledTab(harness, asking, tabOf(await opening), TITLES.act);
    const asked = await actIn(asking, opened.id);
    await harness.seedSettings({
      [`site:${second.site}`]: { grantedAt: new Date().toISOString() },
    });

    const page = await harness.settingsPage();
    t.after(() => firefox.closeContext(page));
    const prefix = `${second.site}: allowed this session (`;
    const full = await pollUntil(
      async () => {
        const rows: unknown = JSON.parse(String(await firefox.evaluate(page, ANSWER_ROWS)));
        assert.ok(Array.isArray(rows));
        const found = rows.find((text) => String(text).startsWith(prefix));
        if (found !== undefined) return String(found);
        throw new Error(`the settings page lists ${JSON.stringify(rows)}`);
      },
      PAGE_TIMEOUT_MS,
      `the settings page to list ${prefix}`,
    );
    const label = full.slice(prefix.length - 1);
    const readOnly = `${second.site}: allowed for reading only this session ${label}`;

    await clickFocused(page, `Make read only ${full}`);
    await waitForAnswerRow(page, readOnly, {
      status: `${second.site} is now read only for this session`,
      focus: `Allow acting ${readOnly}`,
    });
    await assertClickRefused(asking, asked, second.site);
    // Without an answer of its own, a session follows the stored grant.
    const own = await openAct(session, second);
    await assertClickWorks(session, own);

    await firefox.click(page, labelled(`Allow acting ${readOnly}`));
    await waitForAnswerRow(page, full, {
      status: `The agent may now act on ${second.site} for this session`,
      focus: `Make read only ${full}`,
    });
    await assertClickWorks(asking, asked);

    await clickFocused(page, `Make read only ${second.site}`);
    await pollUntil(
      async () => {
        const status = await firefox.evaluate(
          page,
          'document.getElementById("status").textContent',
        );
        const want = `${second.site} is now read only. A running session keeps its own answer for it, listed under Running agent sessions.`;
        if (status === want) return true;
        throw new Error(`the status reads ${String(status)}`);
      },
      PAGE_TIMEOUT_MS,
      "the always switch's status",
    );
    await assertClickWorks(asking, asked);
    await assertClickRefused(session, own, second.site);
  });

  test("after a switch focus never lands on another row's mode button", async (t) => {
    const grantedAt = new Date().toISOString();
    const http = "http://a.example";
    await harness.seedSettings({
      [`site:${http}`]: { grantedAt },
      [`site:${SITE_A}`]: { grantedAt },
      [`site:${SITE_B}`]: { grantedAt },
    });
    const page = await harness.settingsPage();
    t.after(() => firefox.closeContext(page));
    const removed = await firefox.evaluate(
      page,
      `browser.storage.local.remove(${JSON.stringify([`site:${first.site}`, `site:${second.site}`])}).then(() => true)`,
    );
    assert.equal(removed, true);
    await waitForPage(page, {
      sites: [http, SITE_A, SITE_B],
      texts: [http, SITE_A, SITE_B],
      list: true,
      empty: false,
      status: "",
      focus: null,
    });

    // An http site's https site has its own row, which the switch leaves alone.
    await clickFocused(page, `Make read only ${http}`);
    const switched = `${http} is now read only. ${SITE_A} has its own row and was not changed.`;
    await waitForPage(page, {
      sites: [http, SITE_A, SITE_B],
      texts: [`${http}: read only`, SITE_A, SITE_B],
      list: true,
      empty: false,
      status: switched,
      focus: `Allow acting ${http}`,
    });
    assert.equal(await storedValue(page, `site:${SITE_A}`), JSON.stringify({ grantedAt }));

    // The focused row removed elsewhere: Enter on the next row's mode button would switch it.
    const gone = await firefox.evaluate(
      page,
      `browser.storage.local.remove(${JSON.stringify(`site:${http}`)}).then(() => true)`,
    );
    assert.equal(gone, true);
    await waitForPage(page, {
      sites: [SITE_A, SITE_B],
      texts: [SITE_A, SITE_B],
      list: true,
      empty: false,
      status: switched,
      focus: "heading",
    });

    // A grant removed while its button is pressed is not created again.
    const button = labelled(`Make read only ${SITE_A}`);
    await firefox.evaluate(
      page,
      `document.querySelector(${JSON.stringify(button)}).scrollIntoView({ block: "center" });
      document.getElementById("sites-heading").focus({ preventScroll: true })`,
    );
    await firefox.press(page, button);
    try {
      await removeDuringPress(page, `site:${SITE_A}`);
    } finally {
      await firefox.release(page);
    }
    await waitForPage(page, {
      sites: [SITE_B],
      texts: [SITE_B],
      list: true,
      empty: false,
      status: `Could not change ${SITE_A}.`,
      focus: "heading",
    });
    assert.equal(await storedValue(page, `site:${SITE_A}`), "null");
  });

  test("a session's site forgotten elsewhere moves focus from its mode button to the heading", async (t) => {
    const asking = await harness.connect();
    t.after(() => asking.close());
    await harness.waitUntilReady(asking);
    const answered: string[] = [];
    for (const server of [first, second]) {
      const opening = harness.ok(asking, "tab_open", { url: server.url("/a") });
      opening.catch(() => undefined);
      const prompt = await harness.promptContext(answered);
      answered.push(prompt);
      await harness.waitForArmed(prompt);
      await firefox.click(prompt, 'button[data-answer="once"]');
      await titledTab(harness, asking, tabOf(await opening), TITLES.a);
    }

    const page = await harness.settingsPage();
    t.after(() => firefox.closeContext(page));
    // The session's rows list its sites in this order, one after the other.
    const [upper = "", lower = ""] = [first.site, second.site].sort();
    const prefix = `${upper}: allowed this session `;
    // Sessions closed by earlier tests can still be listed: the label is the one both rows carry.
    const label = await pollUntil(
      async () => {
        const rows: unknown = JSON.parse(String(await firefox.evaluate(page, ANSWER_ROWS)));
        assert.ok(Array.isArray(rows));
        const texts = rows.map(String);
        const found = texts
          .filter((text) => text.startsWith(prefix))
          .map((text) => text.slice(prefix.length))
          .find((held) => texts.includes(`${lower}: allowed this session ${held}`));
        if (found !== undefined) return found;
        throw new Error(`the settings page lists ${JSON.stringify(rows)}`);
      },
      PAGE_TIMEOUT_MS,
      "the settings page to list both sites for one session",
    );
    const button = labelled(`Make read only ${upper}: allowed this session ${label}`);
    const kept = `${lower}: allowed this session ${label}`;

    // As another settings tab would, then as coming back to this page does.
    const forgot = await firefox.evaluate(
      page,
      `(() => {
        const button = document.querySelector(${JSON.stringify(button)});
        button.focus();
        const [session] = JSON.parse(button.dataset.key);
        return browser.runtime
          .sendMessage({ type: "forget", session, site: ${JSON.stringify(upper)} })
          .then((reply) => {
            window.dispatchEvent(new Event("focus"));
            return reply;
          });
      })()`,
    );
    assert.equal(forgot, true);
    await pollUntil(
      async () => {
        const json = String(await firefox.evaluate(page, ANSWERS_STATE));
        const state: { rows: unknown; focus: unknown } = JSON.parse(json);
        if (
          Array.isArray(state.rows) &&
          state.rows.includes(kept) &&
          !state.rows.includes(`${upper}: allowed this session ${label}`) &&
          state.focus === "heading"
        ) {
          return true;
        }
        throw new Error(`the sessions section shows ${json}`);
      },
      PAGE_TIMEOUT_MS,
      `the sessions section to drop ${upper} with focus on its heading`,
    );
  });

  /** Opens the fixture's act page in a new tab of `agent` and reads its Toggle button's ref. */
  async function openAct(agent: Session, server: FixtureServer): Promise<Act> {
    const tab = tabOf(await harness.ok(agent, "tab_open", { url: server.url("/act") }));
    await titledTab(harness, agent, tab, TITLES.act);
    return actIn(agent, tab.id);
  }

  /** The Toggle button's ref in `agent`'s tab showing the act page. */
  async function actIn(agent: Session, tabId: number): Promise<Act> {
    const read = await harness.call(agent, "read_page", { tabId });
    assert.equal(read.isError, false, read.text);
    return { tabId, ref: refOf(untrustedContent(read.text) ?? "", 'button "Toggle"') };
  }

  async function assertClickRefused(agent: Session, act: Act, site: string): Promise<void> {
    const text = await harness.refused(agent, "click", { tabId: act.tabId, ref: act.ref });
    assert.equal(
      untrustedContent(text),
      `The user allowed Foxleash on ${site} for reading only, so click was refused and nothing was done in the page. To act there, call request_sites with this site: it asks the user to allow acting on it.`,
      text,
    );
  }

  async function assertClickWorks(agent: Session, act: Act): Promise<void> {
    const clicked = await harness.ok(agent, "click", { tabId: act.tabId, ref: act.ref });
    assert.equal(withoutAfter(clicked).ref, act.ref);
  }

  /** Focuses the button named `name`, so the focus move is checked, then clicks it for real. */
  async function clickFocused(page: string, name: string): Promise<void> {
    const button = labelled(name);
    await firefox.evaluate(page, `document.querySelector(${JSON.stringify(button)}).focus()`);
    await firefox.click(page, button);
  }

  /** The stored value of `key`, as JSON, "null" when none is stored. */
  async function storedValue(page: string, key: string): Promise<unknown> {
    const json = JSON.stringify(key);
    return firefox.evaluate(
      page,
      `browser.storage.local.get(${json}).then((items) => JSON.stringify(items[${json}] ?? null))`,
    );
  }

  /**
   * Returns once the page has handled what a click before it started: its storage reads finish
   * in the order they started.
   */
  async function settle(page: string): Promise<void> {
    const settled = await firefox.evaluate(
      page,
      "browser.storage.local.get(null).then(() => browser.storage.local.get(null)).then(() => true)",
    );
    assert.equal(settled, true);
  }

  /**
   * Removes `key` and returns once the page has handled the reads the change started: its own
   * storage listener runs first, and reads finish in the order they started.
   */
  async function removeDuringPress(page: string, key: string): Promise<void> {
    const removed = await firefox.evaluate(
      page,
      `new Promise((resolve, reject) => {
        const seen = (changes, area) => {
          if (area !== "local") return;
          browser.storage.onChanged.removeListener(seen);
          browser.storage.local.get(null).then(() => resolve(true), reject);
        };
        browser.storage.onChanged.addListener(seen);
        browser.storage.local.remove(${JSON.stringify(key)}).catch((error) => {
          browser.storage.onChanged.removeListener(seen);
          reject(error);
        });
      })`,
    );
    assert.equal(removed, true);
  }

  /** Waits until the sessions section lists `row`, with the status and focus given. */
  async function waitForAnswerRow(
    page: string,
    row: string,
    expected: { status: string; focus: string },
  ): Promise<void> {
    await pollUntil(
      async () => {
        const json = String(await firefox.evaluate(page, ANSWERS_STATE));
        const state: { rows: unknown; status: unknown; focus: unknown } = JSON.parse(json);
        if (
          Array.isArray(state.rows) &&
          state.rows.includes(row) &&
          state.status === expected.status &&
          state.focus === expected.focus
        ) {
          return true;
        }
        throw new Error(`the sessions section shows ${json}`);
      },
      PAGE_TIMEOUT_MS,
      `the sessions section to list ${row} with ${JSON.stringify(expected)}`,
    );
  }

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
  return labelled(`Revoke ${site}`);
}

function labelled(name: string): string {
  return `button[aria-label="${name}"]`;
}

function refOf(tree: string, line: string): string {
  const ref = new RegExp(`${line} \\[${REF}\\]`).exec(tree)?.[1];
  assert.ok(ref !== undefined, `no ref for ${line} in:\n${tree}`);
  return ref;
}
