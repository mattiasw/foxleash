import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { createFakeBrowser, flush } from "./fake-browser.ts";
import {
  createQuestionNotices,
  NOTICE_MESSAGE,
  NOTICE_TITLE,
  type Question,
} from "./question-notices.ts";

const OPTIONS = { type: "basic", title: NOTICE_TITLE, message: NOTICE_MESSAGE };

describe("createQuestionNotices", { timeout: 10000 }, () => {
  it("shows one notification with the fixed text, naming nothing of the question", async (t) => {
    const { fake, notices, question, id } = setup(t);
    notices.show(question);
    await flush();
    assert.deepEqual(fake.notificationsCreated, [{ id, options: OPTIONS }]);
    assert.deepEqual(fake.apiPermissionCalls, [
      { method: "contains", permissions: ["notifications"] },
    ]);
    assert.deepEqual(fake.notificationsCleared, []);
  });

  it("shows nothing without the permission, and forgets the question", async (t) => {
    const { fake, notices, question, tab } = setup(t, { granted: false });
    notices.show(question);
    await flush();
    assert.deepEqual(fake.notificationsCreated, []);
    notices.clear(tab.id);
    await flush();
    assert.deepEqual(fake.notificationsCleared, []);
  });

  it("shows nothing while Firefox gives no notifications namespace, and reads it at each use", async (t) => {
    const { fake, notices, question, tab, id } = setup(t);
    const namespace = fake.browser.notifications;
    fake.browser.notifications = undefined;
    notices.show(question);
    await flush();
    notices.clear(tab.id);
    await flush();
    fake.browser.notifications = namespace;
    assert.deepEqual(fake.notificationsCreated, []);
    assert.deepEqual(fake.notificationsCleared, []);
    notices.show(question);
    await flush();
    assert.deepEqual(fake.notificationsCreated, [{ id, options: OPTIONS }]);
    fake.clickNotification(id);
    await flush();
    assert.deepEqual(fake.tabUpdates, [{ tabId: tab.id, active: true }]);
  });

  it("shows nothing for a question that ended before the permission was read", async (t) => {
    const { fake, notices, question, state } = setup(t);
    notices.show(question);
    state.open = false;
    await flush();
    assert.deepEqual(fake.notificationsCreated, []);
  });

  it("clears a notification made after its question ended", async (t) => {
    const { fake, notices, question, tab, id } = setup(t);
    const release = holdCreates(fake);
    notices.show(question);
    await flush();
    notices.clear(tab.id);
    await flush();
    assert.deepEqual(fake.notificationsCleared, [id]);
    release();
    await flush();
    assert.deepEqual(fake.notificationsCreated, [{ id, options: OPTIONS }]);
    assert.deepEqual(fake.notificationsCleared, [id, id]);
  });

  it("logs a failure to clear a notification made after its question ended", async (t) => {
    const { fake, notices, question, tab, warnings } = setup(t);
    const release = holdCreates(fake);
    const namespace = fake.browser.notifications;
    assert.ok(namespace !== undefined);
    namespace.clear = async () => {
      throw new Error("clear failed");
    };
    notices.show(question);
    await flush();
    notices.clear(tab.id);
    await flush();
    assert.equal(warnings().length, 1);
    release();
    await flush();
    assert.deepEqual(warnings(), [
      { event: "question_notice_failed", error: "Error: clear failed" },
      { event: "question_notice_failed", error: "Error: clear failed" },
    ]);
  });

  it("keeps the notification of a newer question shown in the same tab meanwhile", async (t) => {
    const { fake, notices, question, tab, id } = setup(t);
    const release = holdCreates(fake);
    notices.show(question);
    await flush();
    notices.clear(tab.id);
    const newer: Question = { tabId: tab.id, open: () => true };
    notices.show(newer);
    release();
    await flush();
    assert.deepEqual(fake.notificationsCleared, [id]);
    fake.clickNotification(id);
    await flush();
    assert.deepEqual(fake.tabUpdates, [{ tabId: tab.id, active: true }]);
  });

  it("shows nothing for a question another question in the same tab replaced", async (t) => {
    const { fake, notices, question, tab, id } = setup(t);
    notices.show(question);
    const newer: Question = { tabId: tab.id, open: () => true };
    notices.show(newer);
    await flush();
    assert.deepEqual(fake.notificationsCreated, [{ id, options: OPTIONS }]);
  });

  it("clears a shown notification once, and nothing for a tab without one", async (t) => {
    const { fake, notices, question, tab, id } = setup(t);
    notices.show(question);
    await flush();
    notices.clear(tab.id);
    notices.clear(tab.id);
    notices.clear(tab.id + 1);
    await flush();
    assert.deepEqual(fake.notificationsCleared, [id]);
  });

  it("on a click, clears it, selects the question's tab and focuses its window", async (t) => {
    const { fake, notices, question, tab, id } = setup(t, { windowId: 2 });
    notices.show(question);
    await flush();
    fake.clickNotification(id);
    await flush();
    assert.deepEqual(fake.notificationsCleared, [id]);
    assert.deepEqual(fake.tabUpdates, [{ tabId: tab.id, active: true }]);
    assert.deepEqual(fake.windowUpdates, [{ windowId: 2, focused: true }]);
    assert.equal(fake.currentWindowId, 2);
  });

  it("restores a minimized window on a click, and focuses one it cannot read", async (t) => {
    for (const read of ["minimized", "failed"] as const) {
      const { fake, notices, question, id } = setup(t, { windowId: 2 });
      fake.browser.windows.get = async (windowId) => {
        if (read === "failed") throw new Error("Invalid window ID");
        return { id: windowId, focused: false, state: "minimized" };
      };
      notices.show(question);
      await flush();
      fake.clickNotification(id);
      await flush();
      assert.deepEqual(
        fake.windowUpdates,
        [
          read === "minimized"
            ? { windowId: 2, focused: true, state: "normal" }
            : { windowId: 2, focused: true },
        ],
        read,
      );
    }
  });

  it("focuses the window the tab is in when clicked, not the one it was in when shown", async (t) => {
    const { fake, notices, question, tab, id } = setup(t, { windowId: 2 });
    notices.show(question);
    await flush();
    const moved = fake.tabs.get(tab.id);
    assert.ok(moved !== undefined);
    moved.windowId = 3;
    fake.clickNotification(id);
    await flush();
    assert.deepEqual(fake.windowUpdates, [{ windowId: 3, focused: true }]);
  });

  it("only clears on a click after the question ended", async (t) => {
    const { fake, notices, question, state, id } = setup(t);
    notices.show(question);
    await flush();
    state.open = false;
    fake.clickNotification(id);
    await flush();
    assert.deepEqual(fake.notificationsCleared, [id]);
    assert.deepEqual(fake.tabUpdates, []);
    assert.deepEqual(fake.windowUpdates, []);
  });

  it("does not focus when the question ends while its tab is selected", async (t) => {
    const { fake, notices, question, state, tab, id } = setup(t, { windowId: 2 });
    const update = fake.browser.tabs.update;
    fake.browser.tabs.update = (tabId, properties) => {
      state.open = false;
      return update(tabId, properties);
    };
    notices.show(question);
    await flush();
    fake.clickNotification(id);
    await flush();
    assert.deepEqual(fake.tabUpdates, [{ tabId: tab.id, active: true }]);
    assert.deepEqual(fake.windowUpdates, []);
  });

  it("only clears on a second click", async (t) => {
    const { fake, notices, question, id } = setup(t);
    notices.show(question);
    await flush();
    fake.clickNotification(id);
    await flush();
    fake.clickNotification(id);
    await flush();
    assert.deepEqual(fake.notificationsCleared, [id, id]);
    assert.equal(fake.tabUpdates.length, 1);
  });

  it("ignores a click on a notification it did not make", async (t) => {
    const { fake, notices, question, tab } = setup(t);
    notices.show(question);
    await flush();
    for (const id of [
      "other-1",
      "question-x",
      "question-",
      `question-0${tab.id}`,
      `question-${tab.id}x`,
      `Question-${tab.id}`,
      "question-99999999999999999999",
    ]) {
      fake.clickNotification(id);
    }
    await flush();
    assert.deepEqual(fake.notificationsCleared, []);
    assert.deepEqual(fake.tabUpdates, []);
  });

  it("handles clicks for a later question after an earlier one was clicked or cleared", async (t) => {
    const { fake, notices, question, tab, id } = setup(t);
    notices.show(question);
    await flush();
    fake.clickNotification(id);
    await flush();
    const second = fake.openTab();
    notices.show({ tabId: second.id, open: () => true });
    await flush();
    notices.clear(second.id);
    const third = fake.openTab();
    notices.show({ tabId: third.id, open: () => true });
    await flush();
    fake.clickNotification(`question-${third.id}`);
    await flush();
    assert.deepEqual(fake.tabUpdates, [
      { tabId: tab.id, active: true },
      { tabId: third.id, active: true },
    ]);
  });

  it("logs and swallows each failing call, rejected or thrown", async (t) => {
    const failures = [
      ["contains", "rejects"],
      ["contains", "throws"],
      ["create", "rejects"],
      ["create", "throws"],
      ["clear", "rejects"],
      ["clear", "throws"],
      ["tabs.update", "rejects"],
      ["tabs.update", "throws"],
      ["windows.update", "rejects"],
      ["windows.update", "throws"],
    ] as const;
    for (const [method, how] of failures) {
      const { fake, notices, question, tab, id, warnings } = setup(t);
      const fail = (): never => {
        throw new Error(`${method} failed`);
      };
      const failing = how === "throws" ? fail : async () => fail();
      const namespace = fake.browser.notifications;
      assert.ok(namespace !== undefined);
      if (method === "contains") fake.browser.permissions.contains = failing;
      if (method === "create") namespace.create = failing;
      if (method === "clear") namespace.clear = failing;
      if (method === "tabs.update") fake.browser.tabs.update = failing;
      if (method === "windows.update") fake.browser.windows.update = failing;
      assert.doesNotThrow(() => notices.show(question), method);
      await flush();
      assert.doesNotThrow(() => fake.clickNotification(id), method);
      notices.show(question);
      await flush();
      assert.doesNotThrow(() => notices.clear(tab.id), method);
      await flush();
      assert.ok(warnings().length > 0, `${method} ${how}`);
      for (const warning of warnings()) {
        assert.deepEqual(warning, {
          event: "question_notice_failed",
          error: `Error: ${method} failed`,
        });
      }
    }
  });
});

function setup(t: TestContext, options: { granted?: boolean; windowId?: number } = {}) {
  const warn = t.mock.method(console, "warn", () => {});
  const fake = createFakeBrowser();
  if (options.granted ?? true) fake.grantedPermissions.add("notifications");
  const notices = createQuestionNotices({ browser: fake.browser });
  const tab = fake.openTab({ windowId: options.windowId ?? 1 });
  const state = { open: true };
  const question: Question = { tabId: tab.id, open: () => state.open };

  function warnings(): unknown[] {
    return warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0])));
  }

  return { fake, notices, question, state, tab, id: `question-${tab.id}`, warnings };
}

/** Leaves `notifications.create` calls pending until `release` runs. */
function holdCreates(fake: ReturnType<typeof createFakeBrowser>): () => void {
  const namespace = fake.browser.notifications;
  assert.ok(namespace !== undefined);
  const create = namespace.create;
  const held = Promise.withResolvers<void>();
  namespace.create = async (id, options) => {
    await held.promise;
    return create(id, options);
  };
  return () => held.resolve();
}
