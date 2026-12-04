import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { createFakeBrowser, type FakeBrowser, flush } from "./fake-browser.ts";
import { createIndicator } from "./indicator.ts";
import { createSessionGroups } from "./session-groups.ts";

const TITLE_ON = "Foxleash: an agent session can use this tab";
const TITLE_READ = "Foxleash: an agent session can read this tab, but not act in it";
const TITLE_STOPPED = "Foxleash: the agent session of this tab was stopped";
const TITLE_TOO_OLD =
  "Foxleash: the program on this computer is too old for this add-on. Open the settings to see what to do.";
const TITLE_ADDON_OLDER =
  "Foxleash: this add-on is older than the program on this computer. Open the settings to see what to do.";

describe("indicator", { timeout: 10000 }, () => {
  it("shows ON on a tab added to a session's group", async () => {
    const { fake, groups } = setup();
    const tab = fake.openTab({ url: "https://example.com/" });
    await groups.ensureGroup("s1", tab);
    await flush();
    assert.equal(fake.badgeText.get(tab.id), "ON");
    assert.equal(fake.badgeTitle.get(tab.id), TITLE_ON);
  });

  it("leaves a tab opened outside any group to the global badge and title", async () => {
    const { fake } = setup();
    const tab = fake.openTab({ url: "https://example.com/" });
    await flush();
    assert.equal(fake.badgeText.has(tab.id), false);
    assert.equal(fake.badgeTitle.has(tab.id), false);
  });

  it("shows ON again after a navigation cleared it", async () => {
    const seen: { text: string | undefined; title: string | undefined }[] = [];
    const { fake, groups } = setup((fake) => {
      fake.browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
        if (changeInfo.status === "loading") {
          seen.push({ text: fake.badgeText.get(tabId), title: fake.badgeTitle.get(tabId) });
        }
      });
    });
    const tab = fake.openTab({ url: "https://example.com/" });
    await groups.ensureGroup("s1", tab);
    await flush();
    await fake.browser.tabs.update(tab.id, { url: "https://example.com/next" });
    await flush();
    assert.deepEqual(seen, [{ text: undefined, title: undefined }]);
    assert.equal(fake.badgeText.get(tab.id), "ON");
    assert.equal(fake.badgeTitle.get(tab.id), TITLE_ON);
  });

  it("removes the badge from a tab the user takes out of the group", async () => {
    const { fake, groups } = setup();
    const tab = fake.openTab({ url: "https://example.com/" });
    const groupId = await groups.ensureGroup("s1", tab);
    await flush();
    fake.ungroup(tab.id);
    await flush();
    assert.equal(fake.badgeText.has(tab.id), false);
    assert.equal(fake.badgeTitle.has(tab.id), false);
    assert.equal(fake.groups.has(groupId), false);
  });

  it("shows no badge on a tab in a group the user made, even one titled Foxleash", async () => {
    const { fake } = setup();
    const tab = fake.openTab({ url: "https://example.com/" });
    const groupId = await fake.browser.tabs.group({ tabIds: [tab.id] });
    await fake.browser.tabGroups.update(groupId, { title: "Foxleash", color: "orange" });
    await flush();
    assert.equal(fake.tabs.get(tab.id)?.groupId, groupId);
    assert.equal(fake.badgeText.has(tab.id), false);
    assert.equal(fake.badgeTitle.has(tab.id), false);
  });

  it("shows ON on a tab created in a session's group", async () => {
    const { fake, groups } = setup();
    const groupId = await groups.ensureGroup("s1", fake.openTab({ url: "https://example.com/" }));
    const tab = fake.openTab({ url: "https://example.com/opened", groupId });
    await flush();
    assert.equal(fake.badgeText.get(tab.id), "ON");
    assert.equal(fake.badgeTitle.get(tab.id), TITLE_ON);
  });

  it("opens the settings on a click and logs a failure to open them", async (t) => {
    const { fake } = setup();
    const warnings = captureWarnings(t);
    const tab = fake.openTab({ url: "https://example.com/", active: true });
    fake.clickAction(tab.id);
    await flush();
    assert.equal(fake.optionsPageOpened, 1);
    assert.deepEqual(warnings(), []);

    fake.browser.runtime.openOptionsPage = async () => {
      throw new Error("no settings");
    };
    fake.clickAction(tab.id);
    await flush();
    assert.deepEqual(warnings(), [{ event: "open_settings_failed", error: "Error: no settings" }]);
  });

  it("logs a refresh of a closed tab instead of rejecting", async (t) => {
    const { fake, indicator } = setup();
    const warnings = captureWarnings(t);
    const tab = fake.openTab({ url: "https://example.com/" });
    fake.tabs.delete(tab.id);
    await indicator.refresh(tab.id);
    assert.deepEqual(warnings(), [
      { event: "indicator_failed", tabId: tab.id, error: `Error: Invalid tab ID: ${tab.id}` },
    ]);
  });

  it("resolves a refresh once the badge and title are written", async () => {
    const { fake, indicator } = setup();
    const tab = fake.openTab({ url: "https://example.com/" });
    let release = () => {};
    const written = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.browser.action.setTitle = () => written;
    let settled = false;
    const refreshing = indicator.refresh(tab.id).then(() => {
      settled = true;
    });
    await flush();
    assert.equal(settled, false);
    release();
    await refreshing;
  });

  it("logs badge writes that fail because the tab closed, once", async (t) => {
    const { fake, groups } = setup((fake) => {
      fake.browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
        if (changeInfo.groupId === -1) fake.tabs.delete(tabId);
      });
    });
    const warnings = captureWarnings(t);
    const tab = fake.openTab({ url: "https://example.com/" });
    await groups.ensureGroup("s1", tab);
    await flush();
    fake.ungroup(tab.id);
    await flush();
    assert.deepEqual(warnings(), [
      { event: "indicator_failed", tabId: tab.id, error: `Error: Invalid tab ID: ${tab.id}` },
    ]);
    assert.equal(fake.badgeText.get(tab.id), "ON");
    assert.equal(fake.badgeTitle.get(tab.id), TITLE_ON);
  });

  it("shows ON on a tab the user moves into a session's group", async () => {
    const { fake, groups } = setup();
    const groupId = await groups.ensureGroup("s1", fake.openTab({ url: "https://example.com/" }));
    const tab = fake.openTab({ url: "https://user.example/" });
    await flush();
    assert.equal(fake.badgeText.has(tab.id), false);
    await fake.browser.tabs.group({ groupId, tabIds: [tab.id] });
    await flush();
    assert.equal(fake.badgeText.get(tab.id), "ON");
    assert.equal(fake.badgeTitle.get(tab.id), TITLE_ON);
  });

  it("turns ON off on every tab of a stopped session, and keeps it on another's", async (t) => {
    const { fake, groups, indicator, stopped } = setup();
    const warnings = captureWarnings(t);
    const first = fake.openTab({ url: "https://example.com/" });
    const groupId = await groups.ensureGroup("s1", first);
    const second = fake.openTab({ url: "https://example.com/second", groupId });
    const other = fake.openTab({ url: "https://example.com/other" });
    await groups.ensureGroup("s2", other);
    await flush();
    stopped.add("s1");
    await indicator.refreshSession("s1");
    for (const tab of [first, second]) {
      assert.equal(fake.badgeText.get(tab.id), "");
      assert.equal(fake.badgeTitle.get(tab.id), TITLE_STOPPED);
    }
    assert.equal(fake.badgeText.get(other.id), "ON");
    assert.equal(fake.badgeTitle.get(other.id), TITLE_ON);

    // A navigation shows the tab again from its group, still stopped.
    await fake.browser.tabs.update(first.id, { url: "https://example.com/next" });
    const opened = fake.openTab({ url: "https://example.com/opened", groupId });
    await flush();
    for (const tab of [first, opened]) {
      assert.equal(fake.badgeText.get(tab.id), "");
      assert.equal(fake.badgeTitle.get(tab.id), TITLE_STOPPED);
    }
    assert.deepEqual(warnings(), []);
  });

  it("turns ON off on every tab of an ended session, and keeps it on another's", async (t) => {
    const { fake, groups, indicator, ended } = setup();
    const warnings = captureWarnings(t);
    const first = fake.openTab({ url: "https://example.com/" });
    const groupId = await groups.ensureGroup("s1", first);
    const second = fake.openTab({ url: "https://example.com/second", groupId });
    const other = fake.openTab({ url: "https://example.com/other" });
    await groups.ensureGroup("s2", other);
    await flush();
    ended.add("s1");
    await indicator.refreshSession("s1");
    for (const tab of [first, second]) {
      assert.equal(fake.badgeText.has(tab.id), false);
      assert.equal(fake.badgeTitle.has(tab.id), false);
    }
    assert.equal(fake.badgeText.get(other.id), "ON");
    assert.equal(fake.badgeTitle.get(other.id), TITLE_ON);

    await fake.browser.tabs.update(first.id, { url: "https://example.com/next" });
    const opened = fake.openTab({ url: "https://example.com/opened", groupId });
    await flush();
    for (const tab of [first, opened]) {
      assert.equal(fake.badgeText.has(tab.id), false);
      assert.equal(fake.badgeTitle.has(tab.id), false);
    }
    assert.deepEqual(warnings(), []);
  });

  it("keeps the stopped display on the tabs of a stopped session that ended", async (t) => {
    const { fake, groups, indicator, stopped, ended } = setup();
    const warnings = captureWarnings(t);
    const first = fake.openTab({ url: "https://example.com/" });
    const groupId = await groups.ensureGroup("s1", first);
    const second = fake.openTab({ url: "https://example.com/second", groupId });
    await flush();
    stopped.add("s1");
    ended.add("s1");
    await indicator.refreshSession("s1");
    await fake.browser.tabs.update(first.id, { url: "https://example.com/next" });
    await flush();
    for (const tab of [first, second]) {
      assert.equal(fake.badgeText.get(tab.id), "");
      assert.equal(fake.badgeTitle.get(tab.id), TITLE_STOPPED);
    }
    assert.deepEqual(warnings(), []);
  });

  it("shows ON again on the tabs of an ended session that runs again", async () => {
    const { fake, groups, indicator, ended } = setup();
    const first = fake.openTab({ url: "https://example.com/" });
    const groupId = await groups.ensureGroup("s1", first);
    const second = fake.openTab({ url: "https://example.com/second", groupId });
    await flush();
    ended.add("s1");
    await indicator.refreshSession("s1");
    assert.equal(fake.badgeText.has(first.id), false);
    ended.delete("s1");
    await indicator.refreshSession("s1");
    for (const tab of [first, second]) {
      assert.equal(fake.badgeText.get(tab.id), "ON");
      assert.equal(fake.badgeTitle.get(tab.id), TITLE_ON);
    }
  });

  it("refreshes nothing for a session whose group is gone, without a warning", async (t) => {
    const { fake, groups, indicator, stopped } = setup();
    const warnings = captureWarnings(t);
    const tab = fake.openTab({ url: "https://example.com/" });
    await groups.ensureGroup("s1", tab);
    await flush();
    fake.ungroup(tab.id);
    await flush();
    stopped.add("s1");
    let queried = false;
    const query = fake.browser.tabs.query;
    fake.browser.tabs.query = (info) => {
      queried = true;
      return query(info);
    };
    await indicator.refreshSession("s1");
    await indicator.refreshSession("never-started");
    assert.equal(queried, false);
    assert.equal(fake.badgeTitle.has(tab.id), false);
    assert.deepEqual(warnings(), []);
  });

  it("resolves a session's refresh once every tab's badge and title are written", async () => {
    const { fake, groups, indicator } = setup();
    await groups.ensureGroup("s1", fake.openTab({ url: "https://example.com/" }));
    await flush();
    const written = Promise.withResolvers<void>();
    fake.browser.action.setTitle = () => written.promise;
    let settled = false;
    const refreshing = indicator.refreshSession("s1").then(() => {
      settled = true;
    });
    await flush();
    assert.equal(settled, false);
    written.resolve();
    await refreshing;
  });

  it("logs a failed refresh of a session's tabs instead of rejecting", async (t) => {
    const { fake, groups, indicator, stopped } = setup();
    const warnings = captureWarnings(t);
    const tab = fake.openTab({ url: "https://example.com/" });
    await groups.ensureGroup("s1", tab);
    await flush();
    stopped.add("s1");
    fake.browser.tabs.query = async () => {
      throw new Error("no tabs");
    };
    await indicator.refreshSession("s1");
    assert.deepEqual(warnings(), [
      { event: "indicator_failed", session: "s1", error: "Error: no tabs" },
    ]);
    assert.equal(fake.badgeText.get(tab.id), "ON");
  });

  it("shows READ on a session's tab whose site it may only read, and ON on its other tabs", async () => {
    const { fake, groups, reads } = setup(undefined, async (_session, url) =>
      url.startsWith("https://read.example/"),
    );
    const read = fake.openTab({ url: "https://read.example/" });
    const groupId = await groups.ensureGroup("s1", read);
    const full = fake.openTab({ url: "https://example.com/", groupId });
    await flush();
    assert.equal(fake.badgeText.get(read.id), "READ");
    assert.equal(fake.badgeTitle.get(read.id), TITLE_READ);
    assert.equal(fake.badgeText.get(full.id), "ON");
    assert.equal(fake.badgeTitle.get(full.id), TITLE_ON);
    assert.deepEqual(
      new Set(reads.map(({ session, url }) => `${session} ${url}`)),
      new Set(["s1 https://read.example/", "s1 https://example.com/"]),
    );
  });

  it("shows ON, and logs nothing, when the read of the site's mode fails", async (t) => {
    const { fake, groups } = setup(undefined, async () => {
      throw new Error("session_stopped");
    });
    const warnings = captureWarnings(t);
    const tab = fake.openTab({ url: "https://read.example/" });
    await groups.ensureGroup("s1", tab);
    await flush();
    assert.equal(fake.badgeText.get(tab.id), "ON");
    assert.equal(fake.badgeTitle.get(tab.id), TITLE_ON);
    assert.deepEqual(warnings(), []);
  });

  it("shows ON on a session's tab with no URL, without reading the mode", async () => {
    const { fake, groups, indicator, reads } = setup(undefined, async () => true);
    const tab = fake.openTab({ url: "https://read.example/" });
    await groups.ensureGroup("s1", tab);
    await flush();
    assert.equal(fake.badgeText.get(tab.id), "READ");
    const get = fake.browser.tabs.get;
    fake.browser.tabs.get = async (tabId) => {
      const { url: _url, ...rest } = await get(tabId);
      return rest;
    };
    reads.length = 0;
    await indicator.refresh(tab.id);
    assert.equal(fake.badgeText.get(tab.id), "ON");
    assert.equal(fake.badgeTitle.get(tab.id), TITLE_ON);
    assert.deepEqual(reads, []);
  });

  it("reads no mode for a tab outside any group, or of a stopped or ended session", async () => {
    const { fake, groups, stopped, ended, reads } = setup(undefined, async () => true);
    const outside = fake.openTab({ url: "https://read.example/" });
    stopped.add("s1");
    const halted = fake.openTab({ url: "https://read.example/stopped" });
    await groups.ensureGroup("s1", halted);
    ended.add("s2");
    const over = fake.openTab({ url: "https://read.example/ended" });
    await groups.ensureGroup("s2", over);
    await flush();
    assert.equal(fake.badgeText.has(outside.id), false);
    assert.equal(fake.badgeTitle.has(outside.id), false);
    assert.equal(fake.badgeText.get(halted.id), "");
    assert.equal(fake.badgeTitle.get(halted.id), TITLE_STOPPED);
    assert.equal(fake.badgeText.has(over.id), false);
    assert.equal(fake.badgeTitle.has(over.id), false);
    assert.deepEqual(reads, []);
  });

  it("keeps a later update's badge when an earlier read of the mode finishes last", async () => {
    let answer: () => Promise<boolean> = async () => false;
    const { fake, groups, indicator } = setup(undefined, () => answer());
    const tab = fake.openTab({ url: "https://read.example/" });
    await groups.ensureGroup("s1", tab);
    await flush();
    const first = Promise.withResolvers<boolean>();
    answer = () => first.promise;
    const earlier = indicator.refresh(tab.id);
    await flush();
    answer = async () => false;
    await indicator.refresh(tab.id);
    assert.equal(fake.badgeText.get(tab.id), "ON");
    first.resolve(true);
    await earlier;
    assert.equal(fake.badgeText.get(tab.id), "ON");
    assert.equal(fake.badgeTitle.get(tab.id), TITLE_ON);
  });

  it("drops an earlier update whose read finishes while a later one's read is pending", async () => {
    let answer: () => Promise<boolean> = async () => false;
    const { fake, groups, indicator } = setup(undefined, () => answer());
    const tab = fake.openTab({ url: "https://read.example/" });
    await groups.ensureGroup("s1", tab);
    await flush();
    const first = Promise.withResolvers<boolean>();
    answer = () => first.promise;
    const earlier = indicator.refresh(tab.id);
    await flush();
    const second = Promise.withResolvers<boolean>();
    answer = () => second.promise;
    const later = indicator.refresh(tab.id);
    await flush();
    first.resolve(true);
    await earlier;
    assert.equal(fake.badgeText.get(tab.id), "ON");
    second.resolve(false);
    await later;
    assert.equal(fake.badgeText.get(tab.id), "ON");
    assert.equal(fake.badgeTitle.get(tab.id), TITLE_ON);
  });

  it("keeps a later update that read nothing when an earlier read finishes last", async () => {
    let answer: () => Promise<boolean> = async () => false;
    const { fake, groups, indicator } = setup(undefined, () => answer());
    const tab = fake.openTab({ url: "https://read.example/" });
    await groups.ensureGroup("s1", tab);
    await flush();
    const first = Promise.withResolvers<boolean>();
    answer = () => first.promise;
    const earlier = indicator.refresh(tab.id);
    await flush();
    fake.ungroup(tab.id);
    await flush();
    assert.equal(fake.badgeText.has(tab.id), false);
    first.resolve(true);
    await earlier;
    assert.equal(fake.badgeText.has(tab.id), false);
    assert.equal(fake.badgeTitle.has(tab.id), false);
  });

  it("shows every tab again from its group and site on refreshAll", async () => {
    let readOnly = (_session: string) => false;
    const { fake, groups, indicator } = setup(undefined, async (session) => readOnly(session));
    const read = fake.openTab({ url: "https://example.com/" });
    await groups.ensureGroup("s1", read);
    const full = fake.openTab({ url: "https://example.com/" });
    await groups.ensureGroup("s2", full);
    const outside = fake.openTab({ url: "https://example.com/" });
    await flush();
    assert.equal(fake.badgeText.get(read.id), "ON");
    readOnly = (session) => session === "s1";
    // Values only refreshAll can overwrite or clear.
    fake.badgeText.set(full.id, "stale");
    fake.badgeText.set(outside.id, "stale");
    fake.badgeTitle.set(outside.id, "stale");
    await indicator.refreshAll();
    assert.equal(fake.badgeText.get(read.id), "READ");
    assert.equal(fake.badgeTitle.get(read.id), TITLE_READ);
    assert.equal(fake.badgeText.get(full.id), "ON");
    assert.equal(fake.badgeTitle.get(full.id), TITLE_ON);
    assert.equal(fake.badgeText.has(outside.id), false);
    assert.equal(fake.badgeTitle.has(outside.id), false);
  });

  it("logs a failed refresh of every tab instead of rejecting", async (t) => {
    const { fake, indicator } = setup();
    const warnings = captureWarnings(t);
    fake.browser.tabs.query = async () => {
      throw new Error("no tabs");
    };
    await indicator.refreshAll();
    assert.deepEqual(warnings(), [{ event: "indicator_failed", error: "Error: no tabs" }]);
  });

  it("logs a failed badge write on a read-only tab once", async (t) => {
    const { fake, groups, indicator } = setup(undefined, async () => true);
    const tab = fake.openTab({ url: "https://read.example/" });
    await groups.ensureGroup("s1", tab);
    await flush();
    const warnings = captureWarnings(t);
    fake.browser.action.setBadgeText = async () => {
      throw new Error("no badge");
    };
    fake.badgeTitle.delete(tab.id);
    await indicator.refresh(tab.id);
    assert.deepEqual(warnings(), [
      { event: "indicator_failed", tabId: tab.id, error: "Error: no badge" },
    ]);
    assert.equal(fake.badgeTitle.get(tab.id), TITLE_READ);
  });

  for (const [state, title] of [
    ["too_old", TITLE_TOO_OLD],
    ["addon_older", TITLE_ADDON_OLDER],
  ] as const) {
    it(`shows ! and names the program's state ${state} on the whole button`, async () => {
      const { fake, groups, indicator } = setup();
      const tab = fake.openTab({ url: "https://example.com/" });
      await groups.ensureGroup("s1", tab);
      await flush();
      await indicator.showProgram(state);
      assert.equal(fake.globalBadgeText, "!");
      assert.equal(fake.globalBadgeTitle, title);
      assert.equal(fake.badgeText.get(tab.id), "ON");
      assert.equal(fake.badgeTitle.get(tab.id), TITLE_ON);
    });
  }

  for (const state of ["connected", "missing", "checking"] as const) {
    it(`clears the button's notice when the program is ${state}`, async () => {
      const { fake, indicator } = setup();
      await indicator.showProgram("too_old");
      await indicator.showProgram(state);
      assert.equal(fake.globalBadgeText, "");
      assert.equal(fake.globalBadgeTitle, null);
    });
  }

  it("logs a failed notice on the button instead of rejecting", async (t) => {
    const { fake, indicator } = setup();
    const warnings = captureWarnings(t);
    fake.browser.action.setBadgeText = async () => {
      throw new Error("no badge");
    };
    await indicator.showProgram("too_old");
    assert.deepEqual(warnings(), [
      { event: "indicator_failed", state: "too_old", error: "Error: no badge" },
    ]);
  });
});

/**
 * Wires the indicator as background.ts does; `before` runs on the fake first, and `readOnly`
 * answers whether the session may only read the URL's site. `reads` records its calls.
 */
function setup(
  before: (fake: FakeBrowser) => void = () => {},
  readOnly: (session: string, url: string) => Promise<boolean> = async () => false,
) {
  const fake = createFakeBrowser();
  before(fake);
  const groups = createSessionGroups(fake.browser, (id) => indicator.refresh(id));
  const stopped = new Set<string>();
  const ended = new Set<string>();
  const reads: { session: string; url: string }[] = [];
  const indicator = createIndicator({
    browser: fake.browser,
    groups,
    stopped: (session) => stopped.has(session),
    running: (session) => !ended.has(session),
    readOnly: (session, url) => {
      reads.push({ session, url });
      return readOnly(session, url);
    },
  });
  return { fake, groups, indicator, stopped, ended, reads };
}

function captureWarnings(t: TestContext): () => unknown[] {
  const warn = t.mock.method(console, "warn", () => {});
  return () => warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0])));
}
