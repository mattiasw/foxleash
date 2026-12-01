import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { createFakeBrowser, type FakeBrowser, flush } from "./fake-browser.ts";
import {
  NOTIFICATION_SENTENCES,
  NOTIFICATIONS_PERMISSION,
  watchNotificationSetting,
} from "./notification-setting.ts";

describe("watchNotificationSetting", { timeout: 10000 }, () => {
  it("checks the box when Firefox gives the permission, without announcing", async (t) => {
    for (const granted of [true, false]) {
      const { checkbox, announced, fake } = setup(t, { granted });
      await flush();
      assert.equal(checkbox.checked, granted);
      assert.deepEqual(announced, []);
      assert.deepEqual(fake.apiPermissionCalls, [
        { method: "contains", permissions: ["notifications"] },
      ]);
    }
  });

  it("follows the permission as the user changes it elsewhere, without announcing", async (t) => {
    const { checkbox, announced, fake } = setup(t);
    await flush();
    fake.setPermission("notifications", true);
    await flush();
    assert.equal(checkbox.checked, true);
    fake.setPermission("notifications", false);
    await flush();
    assert.equal(checkbox.checked, false);
    assert.deepEqual(announced, []);
  });

  it("never lets an older read overwrite a newer one", async (t) => {
    const { checkbox, permissions } = setupManual(t);
    permissions.fire();
    permissions.answerRead(1, true);
    await flush();
    permissions.answerRead(0, false);
    await flush();
    assert.equal(checkbox.checked, true);
  });

  it("logs a failed read and keeps the box as it is", async (t) => {
    const { checkbox, permissions, warnings } = setupManual(t);
    permissions.answerRead(0, true);
    await flush();
    permissions.fire();
    permissions.failRead(1, new Error("No such extension."));
    await flush();
    assert.equal(checkbox.checked, true);
    assert.deepEqual(warnings(), [
      { event: "notification_setting_check_failed", error: "Error: No such extension." },
    ]);
  });

  it("asks Firefox for exactly the permission before the click listener returns", async (t) => {
    const { click, announced, fake } = setup(t);
    await flush();
    fake.apiPermissionCalls.length = 0;
    const { prevented } = click();
    assert.equal(prevented, false);
    // The fake's grant fires onAdded at once, whose read follows.
    assert.deepEqual(fake.apiPermissionCalls[0], {
      method: "request",
      permissions: ["notifications"],
    });
    assert.deepEqual(announced, [NOTIFICATION_SENTENCES.asking]);
  });

  it("stays checked and announces it when Firefox gives the permission", async (t) => {
    const { click, checkbox, announced, fake } = setup(t);
    await flush();
    click();
    await flush();
    assert.equal(checkbox.checked, true);
    assert.deepEqual(announced, [NOTIFICATION_SENTENCES.asking, NOTIFICATION_SENTENCES.on]);
    assert.equal(fake.grantedPermissions.has("notifications"), true);
  });

  it("unchecks the box and announces it when the user refuses", async (t) => {
    const { click, checkbox, announced, fake } = setup(t);
    fake.requestAnswer = false;
    await flush();
    click();
    await flush();
    assert.equal(checkbox.checked, false);
    assert.deepEqual(announced, [NOTIFICATION_SENTENCES.asking, NOTIFICATION_SENTENCES.refused]);
  });

  it("unchecks the box and announces it when Firefox cannot ask", async (t) => {
    for (const how of ["rejects", "throws"] as const) {
      const { click, checkbox, announced, fake, warnings } = setup(t);
      await flush();
      if (how === "rejects") fake.requestAnswer = new Error("Not handling user input.");
      else {
        fake.browser.permissions.request = () => {
          throw new Error("Not handling user input.");
        };
      }
      click();
      await flush();
      assert.equal(checkbox.checked, false, how);
      assert.equal(announced.at(-1), NOTIFICATION_SENTENCES.failed, how);
      assert.deepEqual(
        warnings(),
        [{ event: "notification_request_failed", error: "Error: Not handling user input." }],
        how,
      );
    }
  });

  it("removes the permission when unchecked, and announces it", async (t) => {
    const { click, checkbox, announced, fake } = setup(t, { granted: true });
    await flush();
    assert.equal(checkbox.checked, true);
    fake.apiPermissionCalls.length = 0;
    click();
    assert.deepEqual(fake.apiPermissionCalls[0], {
      method: "remove",
      permissions: ["notifications"],
    });
    await flush();
    assert.equal(checkbox.checked, false);
    assert.deepEqual(announced, [NOTIFICATION_SENTENCES.off]);
    assert.equal(fake.grantedPermissions.has("notifications"), false);
  });

  it("checks the box again and announces it when the removal fails", async (t) => {
    for (const how of ["rejects", "throws"] as const) {
      const { click, checkbox, announced, fake, warnings } = setup(t, { granted: true });
      await flush();
      const fail = (): never => {
        throw new Error("Removal failed.");
      };
      fake.browser.permissions.remove = how === "throws" ? fail : async () => fail();
      click();
      await flush();
      assert.equal(checkbox.checked, true, how);
      assert.deepEqual(announced, [NOTIFICATION_SENTENCES.removeFailed], how);
      assert.deepEqual(
        warnings(),
        [{ event: "notification_remove_failed", error: "Error: Removal failed." }],
        how,
      );
    }
  });

  it("undoes a click while Firefox asks, repeating what it asks, and requests nothing more", async (t) => {
    const { click, checkbox, announced, permissions } = setupManual(t);
    permissions.answerRead(0, false);
    await flush();
    click();
    assert.equal(checkbox.checked, true);
    const { prevented } = click();
    assert.equal(prevented, true);
    assert.equal(checkbox.checked, true);
    assert.equal(permissions.requests(), 1);
    assert.deepEqual(announced, [NOTIFICATION_SENTENCES.asking, NOTIFICATION_SENTENCES.asking]);
  });

  it("lets no read move the box while Firefox asks, and reads again once it answered", async (t) => {
    const { click, checkbox, announced, permissions } = setupManual(t);
    permissions.answerRead(0, false);
    await flush();
    click();
    permissions.fire();
    permissions.answerRead(1, false);
    await flush();
    assert.equal(checkbox.checked, true);
    permissions.fire();
    permissions.answerRequest(true);
    await flush();
    assert.equal(checkbox.checked, true);
    assert.deepEqual(announced, [NOTIFICATION_SENTENCES.asking, NOTIFICATION_SENTENCES.on]);
    permissions.answerRead(2, false);
    await flush();
    assert.equal(checkbox.checked, true);
    permissions.answerRead(3, false);
    await flush();
    assert.equal(checkbox.checked, false);
  });

  it("undoes a click while a removal is out, announcing nothing", async (t) => {
    const { click, checkbox, announced, permissions } = setupManual(t);
    permissions.answerRead(0, true);
    await flush();
    click();
    assert.equal(checkbox.checked, false);
    const { prevented } = click();
    assert.equal(prevented, true);
    assert.equal(checkbox.checked, false);
    assert.equal(permissions.requests(), 0);
    assert.equal(permissions.removals(), 1);
    assert.deepEqual(announced, []);
    permissions.answerRemoval();
    await flush();
    assert.deepEqual(announced, [NOTIFICATION_SENTENCES.off]);
  });

  it("shows each outcome at once, before the read after it answers", async (t) => {
    const outcomes = [
      ["granted", false, true, NOTIFICATION_SENTENCES.on],
      ["refused", false, false, NOTIFICATION_SENTENCES.refused],
      ["request failed", false, false, NOTIFICATION_SENTENCES.failed],
      ["removed", true, false, NOTIFICATION_SENTENCES.off],
      ["removal failed", true, true, NOTIFICATION_SENTENCES.removeFailed],
    ] as const;
    for (const [outcome, before, after, sentence] of outcomes) {
      const { click, checkbox, announced, permissions } = setupManual(t);
      permissions.answerRead(0, before);
      await flush();
      click();
      if (outcome === "granted") permissions.answerRequest(true);
      if (outcome === "refused") permissions.answerRequest(false);
      if (outcome === "request failed") permissions.failRequest(new Error("Failed."));
      if (outcome === "removed") permissions.answerRemoval();
      if (outcome === "removal failed") permissions.failRemoval(new Error("Failed."));
      await flush();
      assert.equal(checkbox.checked, after, outcome);
      assert.equal(announced.at(-1), sentence, outcome);
      assert.equal(permissions.reads(), 2, outcome);
      permissions.answerRead(1, after);
      await flush();
      assert.equal(checkbox.checked, after, outcome);
    }
  });
});

/** A checkbox as Firefox runs it: toggled before the click listener, toggled back when prevented. */
function createCheckbox() {
  let listener: ((event: { preventDefault(): void }) => void) | undefined;
  const checkbox = {
    checked: false,
    addEventListener(_type: "click", added: (event: { preventDefault(): void }) => void): void {
      listener = added;
    },
  };

  function click(): { prevented: boolean } {
    assert.ok(listener !== undefined, "no click listener");
    checkbox.checked = !checkbox.checked;
    let prevented = false;
    listener({
      preventDefault: () => {
        prevented = true;
      },
    });
    if (prevented) checkbox.checked = !checkbox.checked;
    return { prevented };
  }

  return { checkbox, click };
}

function setup(t: TestContext, options: { granted?: boolean } = {}) {
  const warn = t.mock.method(console, "warn", () => {});
  const fake = createFakeBrowser();
  if (options.granted === true) fake.grantedPermissions.add("notifications");
  const { checkbox, click } = createCheckbox();
  const announced: string[] = [];
  watchNotificationSetting({
    elements: { checkbox },
    browser: fake.browser,
    announce: (text) => announced.push(text),
  });

  function warnings(): unknown[] {
    return warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0])));
  }

  return { checkbox, click, announced, fake, warnings };
}

interface Pending<T> {
  resolve(value: T): void;
  reject(error: unknown): void;
}

/** A setup whose reads, request and removal answer only when the test says, in any order. */
function setupManual(t: TestContext) {
  const warn = t.mock.method(console, "warn", () => {});
  const fake = createFakeBrowser();
  const reads: Pending<boolean>[] = [];
  const requests: Pending<boolean>[] = [];
  const removals: Pending<boolean>[] = [];
  fake.browser.permissions.contains = (asked) => {
    assert.deepEqual(asked, NOTIFICATIONS_PERMISSION);
    return pending(reads);
  };
  fake.browser.permissions.request = () => pending(requests);
  fake.browser.permissions.remove = () => pending(removals);
  const { checkbox, click } = createCheckbox();
  const announced: string[] = [];
  watchNotificationSetting({
    elements: { checkbox },
    browser: fake.browser,
    announce: (text) => announced.push(text),
  });

  const permissions = {
    /** A permission event, as for any origin, which reads again. */
    fire(): void {
      fireAdded(fake);
    },
    answerRead(index: number, granted: boolean): void {
      at(reads, index).resolve(granted);
    },
    failRead(index: number, error: unknown): void {
      at(reads, index).reject(error);
    },
    answerRequest(granted: boolean): void {
      at(requests, 0).resolve(granted);
    },
    failRequest(error: unknown): void {
      at(requests, 0).reject(error);
    },
    answerRemoval(): void {
      at(removals, 0).resolve(true);
    },
    failRemoval(error: unknown): void {
      at(removals, 0).reject(error);
    },
    reads: () => reads.length,
    requests: () => requests.length,
    removals: () => removals.length,
  };

  function warnings(): unknown[] {
    return warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0])));
  }

  return { checkbox, click, announced, permissions, warnings };
}

function pending(list: Pending<boolean>[]): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    list.push({ resolve, reject });
  });
}

function at<T>(list: Pending<T>[], index: number): Pending<T> {
  const entry = list[index];
  assert.ok(entry !== undefined, `nothing pending at ${index}`);
  return entry;
}

/** Fires `permissions.onAdded` for an origin only, as the user granting all websites does. */
function fireAdded(fake: FakeBrowser): void {
  fake.setAllUrls(true);
}
