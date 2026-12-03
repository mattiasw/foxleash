import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Permissions, StorageChange } from "./browser-api.ts";
import { createFakeBrowser, type FakeBrowser } from "./fake-browser.ts";

describe("the fake's API permissions", () => {
  it("grants a requested permission once, firing onAdded only when it was not granted", async () => {
    const { fake, events } = setup();
    assert.equal(await fake.browser.permissions.request({ permissions: ["notifications"] }), true);
    assert.equal(await fake.browser.permissions.request({ permissions: ["notifications"] }), true);
    assert.deepEqual(events, [["added", { permissions: ["notifications"], origins: [] }]]);
    assert.equal(await fake.browser.permissions.contains({ permissions: ["notifications"] }), true);
  });

  it("removes a granted permission, firing onRemoved, and reports a removal of none", async () => {
    const { fake, events } = setup();
    fake.grantedPermissions.add("notifications");
    assert.equal(await fake.browser.permissions.remove({ permissions: ["notifications"] }), true);
    assert.equal(await fake.browser.permissions.remove({ permissions: ["notifications"] }), false);
    assert.deepEqual(events, [["removed", { permissions: ["notifications"], origins: [] }]]);
    assert.equal(
      await fake.browser.permissions.contains({ permissions: ["notifications"] }),
      false,
    );
  });

  it("refuses to remove origins, which it does not model", async () => {
    const { fake } = setup();
    await assert.rejects(fake.browser.permissions.remove({ origins: ["<all_urls>"] }));
  });

  it("fires an event when the user changes a permission, and none when it stays", () => {
    const { fake, events } = setup();
    fake.setPermission("notifications", false);
    fake.setPermission("notifications", true);
    fake.setPermission("notifications", true);
    fake.setPermission("notifications", false);
    assert.deepEqual(events, [
      ["added", { permissions: ["notifications"], origins: [] }],
      ["removed", { permissions: ["notifications"], origins: [] }],
    ]);
  });
});

describe("the fake's notifications", () => {
  it("clears a shown notification once, and reports clearing one it does not show", async () => {
    const { fake } = setup();
    const notifications = fake.browser.notifications;
    assert.ok(notifications !== undefined);
    const options = { type: "basic", title: "Title", message: "Message" } as const;
    assert.equal(await notifications.create("a", options), "a");
    assert.equal(await notifications.clear("a"), true);
    assert.equal(await notifications.clear("a"), false);
    assert.equal(await notifications.clear("b"), false);
    assert.deepEqual(fake.notificationsCreated, [{ id: "a", options }]);
    assert.deepEqual(fake.notificationsCleared, ["a", "a", "b"]);
  });
});

describe("the fake's storage", () => {
  it("keeps session storage apart from local storage, firing onChanged with its area", async () => {
    const { fake } = setup();
    const { local, session } = fake.browser.storage;
    const changes: [string, Record<string, StorageChange>][] = [];
    fake.browser.storage.onChanged.addListener((changed, areaName) =>
      changes.push([areaName, changed]),
    );
    await session.set({ a: [1], b: "x" });
    await local.set({ a: "local" });
    assert.deepEqual(await session.get(null), { a: [1], b: "x" });
    assert.deepEqual(await session.get("a"), { a: [1] });
    assert.deepEqual(await session.get("c"), {});
    assert.deepEqual(await local.get(null), { a: "local" });
    assert.deepEqual(await local.get("a"), { a: "local" });
    assert.deepEqual(await local.get("b"), {});

    const read = await session.get("a");
    const value = read.a;
    assert.ok(Array.isArray(value));
    value.push(2);
    assert.deepEqual(await session.get("a"), { a: [1] });

    await session.set({ a: [3] });
    await session.remove("b");
    await session.remove("b");
    assert.deepEqual(await session.get(null), { a: [3] });
    assert.deepEqual(changes, [
      ["session", { a: { newValue: [1] }, b: { newValue: "x" } }],
      ["local", { a: { newValue: "local" } }],
      ["session", { a: { oldValue: [1], newValue: [3] } }],
      ["session", { b: { oldValue: "x" } }],
    ]);
  });

  it("fails the next local read and write once", async () => {
    const { fake } = setup();
    fake.failNextGet();
    await assert.rejects(fake.browser.storage.local.get(null), /cannot be read/);
    assert.deepEqual(await fake.browser.storage.local.get(null), {});
    fake.failNextSet();
    await assert.rejects(fake.browser.storage.local.set({ a: 1 }), /full/);
    await fake.browser.storage.local.set({ a: 1 });
    assert.deepEqual(await fake.browser.storage.local.get(null), { a: 1 });
  });
});

function setup(): { fake: FakeBrowser; events: [string, Permissions][] } {
  const fake = createFakeBrowser();
  const events: [string, Permissions][] = [];
  fake.browser.permissions.onAdded.addListener((permissions) =>
    events.push(["added", permissions]),
  );
  fake.browser.permissions.onRemoved.addListener((permissions) =>
    events.push(["removed", permissions]),
  );
  return { fake, events };
}
