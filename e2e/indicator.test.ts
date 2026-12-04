import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { type Firefox, isRecord, pollUntil } from "./firefox.ts";
import { type FixtureServer, startFixtureServer, TITLES } from "./fixture-server.ts";
import {
  createHarness,
  EXTENSION_DIST,
  type Harness,
  type Session,
  tabOf,
  titledTab,
} from "./harness.ts";

const TITLE_ON = "Foxleash: an agent session can use this tab";
const TITLE_READ = "Foxleash: an agent session can read this tab, but not act in it";
const TITLE_OFF = "Foxleash";
const WAIT_MS = 10_000;

interface TabState {
  id: number;
  url: string;
  groupId: number;
}

// One Firefox for the file: the tests run in order and build on each other's tabs.
describe("toolbar badge in real Firefox", () => {
  let harness: Harness;
  let fixtures: FixtureServer;
  let firefox: Firefox;
  let session: Session;
  let settings: string;
  let agentTabId = -1;
  let userTabId = -1;
  // Another site: the fixture server binds 127.0.0.1.
  let other = "";
  let readTabId = -1;

  before(
    async () => {
      harness = createHarness();
      harness.install();
      fixtures = await startFixtureServer();
      other = `http://localhost:${fixtures.port}`;
      firefox = await harness.startFirefox(EXTENSION_DIST);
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

  test("a tab the agent opens shows ON", async () => {
    const tab = tabOf(await harness.ok(session, "tab_open", { url: fixtures.url("/a") }));
    agentTabId = tab.id;
    await expectIndicator(agentTabId, "ON", TITLE_ON);
  });

  test("Firefox's startup tab shows no badge", async () => {
    const startup = (await queryTabs()).find(
      (tab) => !tab.url.startsWith("moz-extension:") && !tab.url.startsWith(fixtures.site),
    );
    assert.ok(startup !== undefined, "no startup tab");
    await expectIndicator(startup.id, "", TITLE_OFF);
  });

  test("the agent's tab still shows ON after the agent navigates it", async () => {
    await harness.ok(session, "navigate", { tabId: agentTabId, url: fixtures.url("/b") });
    await expectIndicator(agentTabId, "ON", TITLE_ON);
  });

  test("the agent's tab still shows ON after the user navigates it", async () => {
    const context = await firefox.waitForContext((tab) => tab.url === fixtures.url("/b"), WAIT_MS);
    await firefox.navigate(context, fixtures.url("/a"));
    await expectIndicator(agentTabId, "ON", TITLE_ON);
  });

  test("a tab the user opens outside the group shows no badge", async () => {
    await firefox.openContext(fixtures.url("/b"));
    const user = (await queryTabs()).find(
      (tab) => tab.url === fixtures.url("/b") && tab.groupId === -1,
    );
    assert.ok(user !== undefined, "no user tab at /b outside a group");
    userTabId = user.id;
    await expectIndicator(userTabId, "", TITLE_OFF);
  });

  test("a tab the user moves into the session's group shows ON", async () => {
    const agent = (await queryTabs()).find((tab) => tab.id === agentTabId);
    assert.ok(agent !== undefined && agent.groupId !== -1, "the agent's tab is in no group");
    await firefox.evaluate(
      settings,
      `browser.tabs.group({ groupId: ${agent.groupId}, tabIds: [${userTabId}] }).then(() => true)`,
    );
    await expectIndicator(userTabId, "ON", TITLE_ON);
  });

  test("a tab taken out of the session's group loses the badge", async () => {
    await firefox.evaluate(settings, `browser.tabs.ungroup(${agentTabId}).then(() => true)`);
    await expectIndicator(agentTabId, "", TITLE_OFF);
  });

  test("the tabs of a session that ended show no badge, also after the user navigates one", async () => {
    const ending = await harness.connect();
    const tab = tabOf(await harness.ok(ending, "tab_open", { url: fixtures.url("/text-main") }));
    await expectIndicator(tab.id, "ON", TITLE_ON);
    await ending.close();
    await expectIndicator(tab.id, "", TITLE_OFF);

    const context = await firefox.waitForContext(
      (other) => other.url === fixtures.url("/text-main"),
      WAIT_MS,
    );
    await firefox.navigate(context, fixtures.url("/a"));
    // Firefox clears a tab's badge itself when it navigates, so a wrong ON would come later: once a
    // tab of the running session shows ON after its own navigation, this tab's update was handled.
    const running = await firefox.waitForContext(
      (other) => other.url === fixtures.url("/b"),
      WAIT_MS,
    );
    await firefox.navigate(running, fixtures.url("/text-main"));
    await expectIndicator(userTabId, "ON", TITLE_ON);
    await expectIndicator(tab.id, "", TITLE_OFF);
  });

  test("a tab the agent opens on a site it may only read shows READ", async () => {
    await harness.seedSettings({
      [`site:${other}`]: { grantedAt: new Date().toISOString(), readOnly: true },
    });
    const read = tabOf(await harness.ok(session, "tab_open", { url: `${other}/a` }));
    const full = tabOf(await harness.ok(session, "tab_open", { url: fixtures.url("/a") }));
    // Loaded, so no late update of either tab shows it again in a later test.
    await titledTab(harness, session, read, TITLES.a);
    await titledTab(harness, session, full, TITLES.a);
    readTabId = read.id;
    const tabs = await queryTabs();
    const readGroup = tabs.find((tab) => tab.id === read.id)?.groupId;
    assert.ok(readGroup !== undefined && readGroup !== -1, "the read tab is in no group");
    assert.equal(tabs.find((tab) => tab.id === full.id)?.groupId, readGroup);
    await expectIndicator(readTabId, "READ", TITLE_READ);
    await expectIndicator(full.id, "ON", TITLE_ON);
  });

  test("the tab shows ON once its site is allowed in full, without navigating", async () => {
    await harness.seedSettings({ [`site:${other}`]: { grantedAt: new Date().toISOString() } });
    await expectIndicator(readTabId, "ON", TITLE_ON);
  });

  test("a tab on a site shows READ once the session is allowed to only read it", async () => {
    const removed = await firefox.evaluate(
      settings,
      `browser.storage.local.remove(${JSON.stringify(`site:${other}`)}).then(() => true)`,
    );
    assert.equal(removed, true);
    // A site not approved shows ON.
    await expectIndicator(readTabId, "ON", TITLE_ON);
    const opening = harness.ok(session, "tab_open", { url: `${other}/b` });
    opening.catch(() => undefined);
    const prompt = await harness.promptContext();
    await firefox.click(prompt, "#read-only");
    await harness.waitForArmed(prompt);
    await firefox.click(prompt, 'button[data-answer="once"]');
    await titledTab(harness, session, tabOf(await opening), TITLES.b);
    // An answer once writes no setting: only the grant can show the earlier tab again.
    await expectIndicator(readTabId, "READ", TITLE_READ);
  });

  test("a tab shows ON once the session's site is switched to acting on the settings page, without navigating", async () => {
    const tab = tabOf(await harness.ok(session, "tab_open", { url: `${other}/a?switched` }));
    await titledTab(harness, session, tab, TITLES.a);
    await expectIndicator(tab.id, "READ", TITLE_READ);
    assert.equal(await sendForSession({ type: "mode", readOnly: false }), true);
    await expectIndicator(tab.id, "ON", TITLE_ON);
  });

  test("a tab shows ON once the session's read-only site is forgotten, without navigating", async () => {
    assert.equal(await sendForSession({ type: "mode", readOnly: true }), true);
    const tab = tabOf(await harness.ok(session, "tab_open", { url: `${other}/a?forgotten` }));
    await titledTab(harness, session, tab, TITLES.a);
    await expectIndicator(tab.id, "READ", TITLE_READ);
    assert.equal(await sendForSession({ type: "forget" }), true);
    await expectIndicator(tab.id, "ON", TITLE_ON);
  });

  /**
   * Sends `fields` from the settings page as it does, for the session that holds the other site
   * and that site; false when no session holds it.
   */
  async function sendForSession(fields: Record<string, unknown>): Promise<unknown> {
    const site = JSON.stringify(other);
    return firefox.evaluate(
      settings,
      `browser.runtime.sendMessage({ type: "session_answers" }).then((answers) => {
        const held = answers.find((entry) => entry.allowed.includes(${site}));
        return held === undefined
          ? false
          : browser.runtime.sendMessage({ ...${JSON.stringify(fields)}, session: held.session, site: ${site} });
      })`,
    );
  }

  async function queryTabs(): Promise<TabState[]> {
    const json = await firefox.evaluate(
      settings,
      "browser.tabs.query({}).then((tabs) => JSON.stringify(tabs.map(({ id, url, groupId }) => ({ id, url, groupId }))))",
    );
    assert.equal(typeof json, "string", `tabs.query returned ${String(json)}`);
    const tabs: unknown = JSON.parse(String(json));
    assert.ok(Array.isArray(tabs), `tabs.query returned ${String(json)}`);
    return tabs.map((tab: unknown) => {
      assert.ok(
        isRecord(tab) &&
          typeof tab.id === "number" &&
          typeof tab.url === "string" &&
          typeof tab.groupId === "number",
        `unexpected tab ${JSON.stringify(tab)}`,
      );
      return { id: tab.id, url: tab.url, groupId: tab.groupId };
    });
  }

  async function expectIndicator(tabId: number, text: string, title: string): Promise<void> {
    const expected = JSON.stringify([text, title]);
    await pollUntil(
      async () => {
        const seen = await firefox.evaluate(
          settings,
          `Promise.all([browser.action.getBadgeText({ tabId: ${tabId} }), browser.action.getTitle({ tabId: ${tabId} })]).then((values) => JSON.stringify(values))`,
        );
        if (seen === expected) return true;
        throw new Error(`badge and title are ${String(seen)}`);
      },
      WAIT_MS,
      `tab ${tabId} to show ${expected}`,
    );
  }
});
