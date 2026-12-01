import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { BrowserApi, MessageSender } from "./browser-api.ts";
import { createFakeBrowser, FAKE_EXTENSION_ID, type FakeBrowser, flush } from "./fake-browser.ts";
import type { Removal, RemovalListener } from "./file-guard.ts";
import {
  createRemovedFiles,
  KEPT_END_CHARS,
  MAX_NAME_CHARS,
  MAX_REMOVALS,
  REMOVED_PAGE,
  type RemovedRow,
  SELECT_INTERVAL_MS,
} from "./removed-files.ts";
import { MAX_ROWS, rowOf } from "./removed-rows.ts";

const B = "https://b.example";

describe("the notice tab", { timeout: 10000 }, () => {
  it("opens once, selected, at the window's end, for two removals in one turn", async (t) => {
    const { fake, remove, created, notices, pageUrl } = setup(t);
    remove({ id: 1 });
    remove({ id: 2 });
    await settle();
    assert.deepEqual(created, [{ url: pageUrl, active: true, index: Number.MAX_SAFE_INTEGER }]);
    assert.equal(notices().length, 1);
    assert.equal(notices()[0]?.active, true);
    assert.equal(fake.tabUpdates.length, 0);
  });

  it("is reused while it still reports about:blank before its page commits, and not after", async (t) => {
    for (const commit of ["status", "url"] as const) {
      const { fake, remove, created, notices, pageUrl } = setup(t);
      remove({ id: 1 });
      await settle();
      const [notice] = notices();
      assert.ok(notice !== undefined);
      notice.url = "about:blank";
      // No commit yet: a status alone, or "complete" while the tab still shows about:blank.
      fake.emitStatus(notice.id, "loading");
      fake.emitStatus(notice.id, "complete");
      remove({ id: 2 });
      await settle();
      assert.equal(created.length, 1, commit);
      if (commit === "status") {
        notice.url = pageUrl;
        fake.emitStatus(notice.id, "complete");
      } else {
        fake.navigateByUser(notice.id, pageUrl);
      }
      // Another tab's events change nothing.
      fake.openTab({ url: "about:blank" });
      notice.url = "about:blank";
      remove({ id: 3 });
      await settle();
      assert.equal(created.length, 2, commit);
    }
  });

  it("is found among the open tabs when none is held, as after a restart, and reused", async (t) => {
    const fake = createFakeBrowser();
    const open = fake.openTab({ url: fake.browser.runtime.getURL(REMOVED_PAGE) });
    const { remove, created, notices } = setup(t, fake);
    remove({ id: 1 });
    remove({ id: 2 });
    await settle();
    assert.deepEqual(created, []);
    assert.deepEqual(
      notices().map((tab) => tab.id),
      [open.id],
    );
    assert.deepEqual(fake.tabUpdates, [{ tabId: open.id, active: true }]);
    // Its page committed before it was found: on about:blank it is the notice tab no more.
    const found = fake.tabs.get(open.id);
    assert.ok(found !== undefined);
    found.url = "about:blank";
    remove({ id: 3 });
    await settle();
    assert.equal(created.length, 1);
  });

  it("opens again, once, after the user closed it or loaded another page in it", async (t) => {
    for (const how of ["closed", "navigated"] as const) {
      const { fake, remove, created, notices } = setup(t);
      remove({ id: 1 });
      await settle();
      const [notice] = notices();
      assert.ok(notice !== undefined);
      if (how === "closed") fake.removeTab(notice.id);
      else fake.navigateByUser(notice.id, `${B}/page`);
      remove({ id: 2 });
      remove({ id: 3 });
      await settle();
      assert.equal(created.length, 2, how);
      assert.equal(notices().length, 1, how);
    }
  });

  it("is forgotten once it shows another page, also when no new one could be opened", async (t) => {
    const { fake, remove, created, notices } = setup(t);
    remove({ id: 1 });
    await settle();
    const [notice] = notices();
    assert.ok(notice !== undefined);
    // Before its page committed, the user loaded another page in it.
    notice.url = `${B}/page`;
    const create = fake.browser.tabs.create;
    fake.browser.tabs.create = async () => {
      fake.browser.tabs.create = create;
      throw new Error("tabs unavailable");
    };
    remove({ id: 2 });
    await settle();
    // And then a blank page: it is the user's tab now.
    notice.url = "about:blank";
    remove({ id: 3 });
    await settle();
    assert.equal(created.length, 2);
  });

  it("is neither used nor selected while it is in a tab group, held or found; a new one opens", async (t) => {
    for (const how of ["held", "found"] as const) {
      const fake = createFakeBrowser();
      const found =
        how === "found"
          ? fake.openTab({ url: fake.browser.runtime.getURL(REMOVED_PAGE), groupId: 4 })
          : undefined;
      const { remove, created, notices } = setup(t, fake);
      remove({ id: 1 });
      await settle();
      const grouped = found ?? notices()[0];
      assert.ok(grouped !== undefined);
      grouped.groupId = 4;
      remove({ id: 2 });
      await settle();
      // A found tab in a group is not used: the tab opened instead is.
      assert.equal(created.length, how === "found" ? 1 : 2, how);
      assert.equal(
        fake.tabUpdates.some((update) => update.tabId === grouped.id),
        false,
        how,
      );
      assert.equal(fake.tabs.has(grouped.id), true, how);
      assert.equal(notices().filter((tab) => tab.groupId === -1).length, 1, how);
    }
  });

  it("is closed and logged when Firefox puts it in a group, and the next removal opens one", async (t) => {
    const { fake, remove, created, notices, warnings, list } = setup(t);
    const create = fake.browser.tabs.create;
    fake.browser.tabs.create = async (properties) => {
      fake.browser.tabs.create = create;
      const tab = await create(properties);
      const kept = fake.tabs.get(tab.id);
      if (kept !== undefined) kept.groupId = 9;
      return { ...tab, groupId: 9 };
    };
    remove({ id: 1 });
    await settle();
    assert.deepEqual(notices(), []);
    assert.deepEqual(warnings(), [
      { event: "removed_files_failed", error: "Error: removed_page_grouped" },
    ]);
    remove({ id: 2 });
    await settle();
    assert.equal(created.length, 2);
    assert.equal(notices().length, 1);
    assert.deepEqual(
      (await list()).removals.map((row) => row.id),
      [2, 1],
    );
  });

  it("logs a tab that cannot be opened, keeps the row, and opens one at the next removal", async (t) => {
    const { fake, remove, notices, warnings, list } = setup(t);
    const create = fake.browser.tabs.create;
    fake.browser.tabs.create = async () => {
      fake.browser.tabs.create = create;
      throw new Error("tabs unavailable");
    };
    remove({ id: 1 });
    await settle();
    assert.deepEqual(warnings(), [
      { event: "removed_files_failed", error: "Error: tabs unavailable" },
    ]);
    remove({ id: 2 });
    await settle();
    assert.equal(notices().length, 1);
    assert.deepEqual(
      (await list()).removals.map((row) => row.id),
      [2, 1],
    );
  });
});

describe("selecting the notice tab", { timeout: 10000 }, () => {
  it("opens it unselected while a site prompt or a recipe page is open, and selects it once none is", async (t) => {
    for (const question of ["asking", "recipePage"] as const) {
      const { fake, state, remove, created, notices } = setup(t);
      state[question] = true;
      remove({ id: 1 });
      await settle();
      assert.deepEqual(
        created.map((properties) => properties.active),
        [false],
        question,
      );
      state[question] = false;
      remove({ id: 2 });
      await settle();
      assert.deepEqual(fake.tabUpdates, [{ tabId: notices()[0]?.id, active: true }], question);
    }
  });

  it("selects an open, unselected notice tab only while no question is open and once SELECT_INTERVAL_MS passed", async (t) => {
    const { fake, state, remove, notices } = setup(t);
    state.now = 1000;
    remove({ id: 1 });
    await settle();
    const [notice] = notices();
    assert.ok(notice !== undefined);
    const own = fake.openTab({ active: true });
    state.now = 1000 + SELECT_INTERVAL_MS - 1;
    remove({ id: 2 });
    await settle();
    assert.deepEqual(fake.tabUpdates, []);
    state.now = 1000 + SELECT_INTERVAL_MS;
    state.asking = true;
    remove({ id: 3 });
    await settle();
    assert.deepEqual(fake.tabUpdates, []);
    state.asking = false;
    remove({ id: 4 });
    await settle();
    assert.deepEqual(fake.tabUpdates, [{ tabId: notice.id, active: true }]);
    assert.equal(fake.tabs.get(own.id)?.active, false);
    // That select counts too.
    fake.openTab({ active: true });
    state.now += SELECT_INTERVAL_MS - 1;
    remove({ id: 5 });
    await settle();
    assert.equal(fake.tabUpdates.length, 1);
    state.now += 1;
    remove({ id: 6 });
    await settle();
    assert.equal(fake.tabUpdates.length, 2);
    // Already selected: nothing to do.
    state.now += SELECT_INTERVAL_MS;
    remove({ id: 7 });
    await settle();
    assert.equal(fake.tabUpdates.length, 2);
  });

  it("logs a select of the open notice tab that fails, and keeps the row", async (t) => {
    const { fake, state, remove, warnings, list } = setup(t);
    state.asking = true;
    remove({ id: 1 });
    await settle();
    state.asking = false;
    fake.browser.tabs.update = async () => {
      throw new Error("tab gone");
    };
    remove({ id: 2 });
    await settle();
    assert.deepEqual(warnings(), [{ event: "removed_files_failed", error: "Error: tab gone" }]);
    assert.deepEqual(
      (await list()).removals.map((row) => row.id),
      [2, 1],
    );
  });

  it("opens a new notice tab unselected when one was selected in the last SELECT_INTERVAL_MS", async (t) => {
    for (const [after, active] of [
      [SELECT_INTERVAL_MS - 1, false],
      [SELECT_INTERVAL_MS, true],
    ] as const) {
      const { fake, state, remove, created, notices } = setup(t);
      remove({ id: 1 });
      await settle();
      const [notice] = notices();
      assert.ok(notice !== undefined);
      fake.removeTab(notice.id);
      state.now = after;
      remove({ id: 2 });
      await settle();
      assert.deepEqual(
        created.map((properties) => properties.active),
        [true, active],
        String(after),
      );
    }
  });

  it("counts only the times Foxleash selected it", async (t) => {
    const { fake, state, remove, notices } = setup(t);
    state.asking = true;
    remove({ id: 1 });
    await settle();
    const [notice] = notices();
    assert.ok(notice !== undefined);
    state.asking = false;
    state.now = 1;
    remove({ id: 2 });
    await settle();
    assert.deepEqual(fake.tabUpdates, [{ tabId: notice.id, active: true }]);
  });
});

describe("the removals the page lists", { timeout: 10000 }, () => {
  it("holds the newest MAX_REMOVALS, newest first, and counts every one", async (t) => {
    const { remove, list } = setup(t);
    for (let id = 1; id <= MAX_REMOVALS + 1; id += 1) remove({ id, at: id });
    await settle();
    const { removals, total } = await list();
    assert.equal(removals.length, MAX_REMOVALS);
    assert.equal(removals[0]?.id, MAX_REMOVALS + 1);
    assert.equal(removals.at(-1)?.id, 2);
    assert.equal(total, MAX_REMOVALS + 1);
    assert.equal(MAX_ROWS, MAX_REMOVALS);
  });

  it("drops the oldest removed file first, and one Foxleash could not remove only when no other is left", async (t) => {
    for (const keptIds of [[1], [1, 2]]) {
      const { remove, list } = setup(t);
      for (let id = 1; id <= MAX_REMOVALS + 2; id += 1) {
        remove({ id, at: id, kept: keptIds.includes(id) });
      }
      await settle();
      const { removals, total } = await list();
      assert.equal(removals.length, MAX_REMOVALS);
      assert.deepEqual(
        removals.filter(({ kept }) => kept).map(({ id }) => id),
        keptIds.toReversed(),
      );
      assert.equal(removals[0]?.id, MAX_REMOVALS + 2);
      assert.equal(removals.at(-keptIds.length - 1)?.id, 3 + keptIds.length);
      assert.equal(total, MAX_REMOVALS + 2);
    }
    // Every one kept: the oldest goes.
    const { remove, list } = setup(t);
    for (let id = 1; id <= MAX_REMOVALS + 1; id += 1) remove({ id, at: id, kept: true });
    await settle();
    const { removals } = await list();
    assert.equal(removals.length, MAX_REMOVALS);
    assert.equal(removals.at(-1)?.id, 2);
  });

  it("holds each removal's file name, site, cause, time, tie and matched tab", async (t) => {
    const { fake, remove, list } = setup(t);
    const tab = fake.openTab({ url: `${B}:8443/a?b=c`, title: "Reports" });
    remove({ id: 7, file: "/home/user/Downloads/report.csv", tabId: tab.id, tied: true, at: 5 });
    await settle();
    const expected: RemovedRow = {
      id: 7,
      at: 5,
      file: "report.csv",
      site: B,
      cause: "built_file",
      tied: true,
      blocked: false,
      kept: false,
      tab: { title: "Reports", site: `${B}:8443` },
    };
    assert.deepEqual((await list()).removals, [expected]);
  });

  it("marks a file Foxleash could not remove as kept, and counts it", async (t) => {
    const { remove, list } = setup(t);
    remove({ id: 1, at: 1 });
    remove({ id: 2, at: 2, kept: true });
    await settle();
    const { removals, total } = await list();
    assert.deepEqual(
      removals.map(({ id, kept }) => [id, kept]),
      [
        [2, true],
        [1, false],
      ],
    );
    assert.equal(total, 2);
  });

  it("names a matched tab that is gone as closed", async (t) => {
    const { remove, list } = setup(t);
    remove({ id: 1, tabId: 999 });
    await settle();
    assert.deepEqual((await list()).removals[0]?.tab, { gone: true });
  });

  it("marks a site on the blocklist, or when the blocklist cannot be read, as blocked", async (t) => {
    const { fake, state, remove, list } = setup(t);
    const tab = fake.openTab({ url: `${B}/page` });
    state.blocklisted = async (url) => url === "https://c.example";
    remove({ id: 1, tabId: tab.id, site: "https://c.example" });
    remove({ id: 2, tabId: tab.id, site: B });
    await settle();
    state.blocklisted = async () => {
      throw new Error("settings unreadable");
    };
    remove({ id: 3, tabId: tab.id, site: B });
    await settle();
    assert.deepEqual(
      (await list()).removals.map((row) => [row.id, row.blocked]),
      [
        [3, true],
        [2, false],
        [1, true],
      ],
    );
    assert.deepEqual(state.asked, ["https://c.example", B, B]);
  });

  it("takes the name after the last slash or backslash", async (t) => {
    const { remove, list } = setup(t);
    for (const [id, file] of [
      [1, "C:\\Users\\a\\Downloads\\data.csv"],
      [2, "/home/a/odd\\name.txt"],
      [3, "plain.txt"],
      [4, ""],
      [5, "/home/a/Downloads/"],
    ] as const) {
      remove({ id, at: id, file });
    }
    await settle();
    assert.deepEqual(
      (await list()).removals.map((row) => row.file),
      ["", "", "plain.txt", "name.txt", "data.csv"],
    );
  });

  it("replaces characters that hide or reorder text in a name and a title, and keeps joined emoji", async (t) => {
    const { fake, remove, list } = setup(t);
    const tab = fake.openTab({ url: `${B}/page`, title: "\u2067Bank\u2069 statement\u200b" });
    for (const [id, file] of [
      [1, "/d/\u202Eexe.\u202Dtxt"],
      [2, "/d/a\u{e0100}\u{e0101}b"],
      [3, "/d/a\u200d.txt"],
      [4, "/d/\u{1f469}\u200d\u{1f4bb}.png"],
    ] as const) {
      remove({ id, at: id, file, tabId: tab.id });
    }
    await settle();
    const { removals } = await list();
    assert.deepEqual(
      removals.map((row) => row.file),
      ["\u{1f469}\u200d\u{1f4bb}.png", "a\ufffd.txt", "a\ufffd\ufffdb", "\ufffdexe.\ufffdtxt"],
    );
    assert.deepEqual(removals[0]?.tab, {
      title: "\ufffdBank\ufffd statement\ufffd",
      site: B,
    });
  });

  it("cuts a name and a title past MAX_NAME_CHARS code points in the middle, keeping the end", async (t) => {
    const { fake, remove, list } = setup(t);
    const head = MAX_NAME_CHARS - KEPT_END_CHARS;
    const long = "\u{1f600}".repeat(MAX_NAME_CHARS + 1);
    const tab = fake.openTab({ url: `${B}/page`, title: "t".repeat(MAX_NAME_CHARS + 1) });
    const typed = `Invoice ${"net 30 days, ".repeat(20)}.pdf.exe`;
    // Read only at its ends; the joiner ending the start and the one starting the end each join
    // the emoji beside them.
    const joined = `${"\u{1f469}".repeat(head - 1)}‍\u{1f4bb}${"x".repeat(300)}\u{1f469}‍${"\u{1f4bb}".repeat(KEPT_END_CHARS - 1)}`;
    remove({ id: 1, at: 1, file: `/d/${"x".repeat(MAX_NAME_CHARS)}` });
    remove({ id: 2, at: 2, file: `/d/${long}`, tabId: tab.id });
    remove({ id: 3, at: 3, file: `/d/${typed}` });
    remove({ id: 4, at: 4, file: `/d/${joined}` });
    await settle();
    const { removals } = await list();
    assert.deepEqual(
      removals.map((row) => row.file),
      [
        `${"\u{1f469}".repeat(head - 1)}‍…‍${"\u{1f4bb}".repeat(KEPT_END_CHARS - 1)}`,
        `${typed.slice(0, head)}…${typed.slice(-KEPT_END_CHARS)}`,
        `${"\u{1f600}".repeat(head)}…${"\u{1f600}".repeat(KEPT_END_CHARS)}`,
        "x".repeat(MAX_NAME_CHARS),
      ],
    );
    assert.ok(removals[1]?.file.endsWith(".pdf.exe"));
    assert.deepEqual(removals[2]?.tab, {
      title: `${"t".repeat(head)}…${"t".repeat(KEPT_END_CHARS)}`,
      site: B,
    });
  });
});

describe("the list's message", { timeout: 10000 }, () => {
  it("is answered only to the notice page of this add-on asking for it", async (t) => {
    const { fake, remove, pageUrl } = setup(t);
    // As the connection's listener answers its own pages.
    fake.browser.runtime.onMessage.addListener((_message, sender) =>
      sender.url === fake.browser.runtime.getURL("options.html")
        ? Promise.resolve({ state: "connected" })
        : undefined,
    );
    remove({ id: 1 });
    await settle();
    const own: MessageSender = { id: FAKE_EXTENSION_ID, url: pageUrl };
    for (const [message, sender] of [
      [{ type: "removed_files" }, { id: "other@example.org", url: pageUrl }],
      [{ type: "removed_files" }, { url: pageUrl }],
      [{ type: "removed_files" }, { id: FAKE_EXTENSION_ID, url: `${pageUrl}?x=1` }],
      [{ type: "removed_files" }, { id: FAKE_EXTENSION_ID, url: `${B}/removed.html` }],
      [{ type: "program_state" }, own],
      ["removed_files", own],
      [null, own],
    ] as const) {
      assert.equal(fake.sendMessage(message, sender), undefined, JSON.stringify(sender));
    }
    assert.deepEqual(
      await fake.sendMessage(
        { type: "program_state" },
        { id: FAKE_EXTENSION_ID, url: fake.browser.runtime.getURL("options.html") },
      ),
      { state: "connected" },
    );
    assert.equal(answerOf(await fake.sendMessage({ type: "removed_files" }, own)).total, 1);
  });
});

interface Answer {
  removals: RemovedRow[];
  total: number;
}

function setup(t: TestContext, fake: FakeBrowser = createFakeBrowser()) {
  const warn = t.mock.method(console, "warn", () => {});
  let listener: RemovalListener | undefined;
  const files = {
    onRemoved: (added: RemovalListener) => {
      listener = added;
      return () => {};
    },
  };
  const asked: string[] = [];
  const state = {
    asking: false,
    recipePage: false,
    now: 0,
    blocklisted: async (_url: string): Promise<boolean> => false,
    asked,
  };
  const created: Parameters<BrowserApi["tabs"]["create"]>[0][] = [];
  const create = fake.browser.tabs.create;
  fake.browser.tabs.create = (properties) => {
    created.push(properties);
    return create(properties);
  };
  createRemovedFiles({
    browser: fake.browser,
    files,
    access: {
      anyPromptOpen: () => state.asking,
      blocklisted: (url) => {
        asked.push(url);
        return state.blocklisted(url);
      },
    },
    recipes: { anyPageOpen: () => state.recipePage },
    now: () => state.now,
  });
  const pageUrl = fake.browser.runtime.getURL(REMOVED_PAGE);
  const matched = fake.openTab({ url: `${B}/page`, title: "Agent page" });

  function remove(fields: Partial<Removal> = {}): void {
    assert.ok(listener !== undefined);
    listener({
      id: 1,
      file: "/home/user/Downloads/file",
      site: B,
      cause: "built_file",
      tabId: matched.id,
      tied: false,
      at: 1,
      kept: false,
      ...fields,
    });
  }

  function notices(): ReturnType<FakeBrowser["openTab"]>[] {
    return [...fake.tabs.values()].filter((tab) => tab.url === pageUrl);
  }

  async function list(): Promise<Answer> {
    return answerOf(
      await fake.sendMessage({ type: "removed_files" }, { id: FAKE_EXTENSION_ID, url: pageUrl }),
    );
  }

  function warnings(): unknown[] {
    return warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0])));
  }

  return { fake, state, remove, created, notices, list, warnings, pageUrl };
}

/** The reply as the page reads it; every row must be one the page accepts. */
function answerOf(reply: unknown): Answer {
  assert.ok(typeof reply === "object" && reply !== null && "removals" in reply);
  assert.ok("total" in reply && typeof reply.total === "number");
  const { removals, total } = reply;
  assert.ok(Array.isArray(removals));
  const rows = removals.map((row: unknown) => {
    const read = rowOf(row);
    assert.ok(read !== undefined, JSON.stringify(row));
    return read;
  });
  return { removals: rows, total };
}

/** Lets every step of the chain run. */
async function settle(): Promise<void> {
  for (let round = 0; round < 10; round += 1) await flush();
}
