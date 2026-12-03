import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { type Firefox, PAGE_TIMEOUT_MS, pollUntil } from "./firefox.ts";
import { type FixtureServer, startFixtureServer, TITLES } from "./fixture-server.ts";
import {
  createHarness,
  EXTENSION_DIST,
  type Harness,
  type Session,
  tabOf,
  titledTab,
  untrustedContent,
} from "./harness.ts";

const REF = "([a-z]{1,7}[1-9][0-9]*)";
const TYPED = "activity-typed-secret";
const QUERY = "activity-query-secret";
const FRAGMENT = "activity-frag";
const TYPED_ENTRY = `typed ${TYPED.length} characters into textbox "First name"`;
const CLICKED_ENTRY = 'clicked button "Log"';
const LISTED_ENTRY = "tabs_list: done, listed the tabs";
const EMPTY = "No activity is listed.";

// The links of the running sessions' rows on the settings page: accessible name and href.
const SESSION_LINKS = `JSON.stringify(
  [...document.querySelectorAll("#answers li a")].map((link) => [
    link.getAttribute("aria-label"),
    link.getAttribute("href"),
  ]),
)`;

// One Firefox for the file: the tests run in order and share the sessions.
describe("the activity log, in real Firefox", () => {
  let harness: Harness;
  let fixtures: FixtureServer;
  let firefox: Firefox;
  let first: Session;
  let second: Session;
  let activity: string;

  before(
    async () => {
      harness = createHarness();
      harness.install();
      fixtures = await startFixtureServer();
      firefox = await harness.startFirefox(EXTENSION_DIST);
      await harness.seedSettings({
        [`site:${fixtures.site}`]: { grantedAt: new Date().toISOString() },
      });
      // Opened before any session, so the page shows entries as they come.
      activity = await firefox.openContext(firefox.extensionUrl("activity.html"));
      // Its readiness check is its first call, so it is session 1.
      first = await harness.connect();
      await harness.waitUntilReady(first);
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

  test("lists a session's typing and click as they happen, without what was typed or the query", async () => {
    const url = `${fixtures.url("/recording-form")}?token=${QUERY}#${FRAGMENT}`;
    const tab = tabOf(await harness.ok(first, "tab_open", { url }));
    await titledTab(harness, first, tab, TITLES.recordingForm);
    const read = await harness.call(first, "read_page", { tabId: tab.id });
    assert.equal(read.isError, false, read.text);
    const tree = untrustedContent(read.text) ?? "";
    await harness.ok(first, "type", {
      tabId: tab.id,
      ref: refOf(tree, 'textbox "First name"'),
      text: TYPED,
    });
    await harness.ok(first, "click", { tabId: tab.id, ref: refOf(tree, 'button "Log"') });

    const text = await pageText(activity, [TYPED_ENTRY, CLICKED_ENTRY]);
    assert.match(
      text,
      new RegExp(
        `Session 1: type on ${escaped(fixtures.url("/recording-form"))}, tab ${tab.id}: done`,
      ),
    );
    for (const secret of [TYPED, QUERY, FRAGMENT]) {
      assert.equal(text.includes(secret), false, `the page shows ${secret}:\n${text}`);
    }
  });

  test("links each running session to its own activity from the settings page", async () => {
    second = await harness.connect();
    await harness.waitUntilReady(second);
    const settings = await harness.settingsPage();
    const links = await pollUntil(
      async () => {
        const found: unknown = JSON.parse(String(await firefox.evaluate(settings, SESSION_LINKS)));
        return Array.isArray(found) && found.length === 2 ? found : undefined;
      },
      PAGE_TIMEOUT_MS,
      "the settings page to link both sessions",
    );
    const own = links.find(
      (link: unknown) =>
        Array.isArray(link) && String(link[0]).startsWith("Show activity (session 1 "),
    );
    assert.ok(Array.isArray(own), JSON.stringify(links));
    assert.equal(own[1], "activity.html?session=1");

    const filtered = await firefox.openContext(firefox.extensionUrl("activity.html?session=1"));
    const text = await pageText(filtered, [TYPED_ENTRY, CLICKED_ENTRY, "Activity of session 1"]);
    assert.equal(text.includes("Session 2"), false, text);
    const all = await pageText(activity, ["Session 2 started"]);
    assert.ok(all.includes(TYPED_ENTRY), all);
  });

  test("clears the log once the user confirms, and turning the setting off clears it", async () => {
    await firefox.click(activity, "#clear");
    await firefox.click(activity, "#clear-yes");
    const cleared = await pageText(activity, ["Cleared the activity log.", EMPTY]);
    assert.equal(cleared.includes(TYPED_ENTRY), false, cleared);

    await harness.ok(first, "tabs_list", {});
    await pageText(activity, [LISTED_ENTRY]);
    const settings = await harness.settingsPage();
    await firefox.click(settings, "#activity-log");
    await pollUntil(
      async () =>
        String(await firefox.evaluate(settings, "document.body.innerText")).includes(
          "Saved. Foxleash keeps no activity log, and cleared it.",
        )
          ? true
          : undefined,
      PAGE_TIMEOUT_MS,
      "the settings page to say the log is off",
    );
    const off = await pageText(activity, [EMPTY]);
    assert.equal(off.includes(LISTED_ENTRY), false, off);
    assert.equal(
      await firefox.evaluate(
        activity,
        'browser.storage.session.get("activity").then((items) => JSON.stringify(items))',
      ),
      "{}",
    );
  });

  /** The page's text once it holds every one of `wanted`. */
  function pageText(context: string, wanted: readonly string[]): Promise<string> {
    return pollUntil(
      async () => {
        const text = String(await firefox.evaluate(context, "document.body.innerText"));
        return wanted.every((each) => text.includes(each)) ? text : undefined;
      },
      PAGE_TIMEOUT_MS,
      `the activity page to show ${wanted.join(", ")}`,
    );
  }
});

function refOf(tree: string, line: string): string {
  const ref = new RegExp(`${escaped(line)} \\[${REF}\\]`).exec(tree)?.[1];
  assert.ok(ref !== undefined, `no ref for ${line} in:\n${tree}`);
  return ref;
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
