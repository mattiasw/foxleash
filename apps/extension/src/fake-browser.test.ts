import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Permissions } from "./browser-api.ts";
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
