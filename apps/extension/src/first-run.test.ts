import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { DEV_EXTENSION_ID, EXTENSION_ID } from "@foxleash/protocol";
import { createFakeBrowser, flush } from "./fake-browser.ts";
import { watchInstall } from "./first-run.ts";

const TEMPORARY_RELEASE = { id: EXTENSION_ID, installType: "development" };
const TEMPORARY_DEV = { id: DEV_EXTENSION_ID, installType: "development" };
const INSTALLED_RELEASE = { id: EXTENSION_ID, installType: "normal" };

describe("first-run page", { timeout: 10000 }, () => {
  for (const temporary of [undefined, true]) {
    it(`opens the welcome page, selected, on an install (temporary ${temporary})`, async (t) => {
      const { fake } = setup(t);
      fake.emitInstalled(
        temporary === undefined ? { reason: "install" } : { reason: "install", temporary },
      );
      await flush();
      assert.deepEqual(openTabs(fake), [
        { url: fake.browser.runtime.getURL("welcome.html"), active: true },
      ]);
    });
  }

  for (const reason of ["update", "browser_update", "shared_module_update"]) {
    it(`opens nothing on ${reason}`, async (t) => {
      const { fake } = setup(t);
      fake.emitInstalled({ reason });
      await flush();
      assert.deepEqual(openTabs(fake), []);
    });
  }

  it("listens from the call on, so an install event at load is not missed", (t) => {
    const { fake } = setup(t);
    fake.emitInstalled({ reason: "install" });
    assert.equal(fake.tabs.size, 1);
  });

  it("logs a page Firefox could not open, and throws nothing", async (t) => {
    const fake = createFakeBrowser();
    const warn = t.mock.method(console, "warn", () => {});
    fake.browser.tabs.create = async () => {
      throw new Error("tabs unavailable");
    };
    watchInstall({ browser: fake.browser });
    fake.emitInstalled({ reason: "install" });
    await flush();
    assert.deepEqual(
      warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0]))),
      [{ event: "open_welcome_failed", error: "Error: tabs unavailable" }],
    );
  });
});

describe("first-run page of the release build loaded as a temporary add-on", {
  timeout: 10000,
}, () => {
  it("opens the welcome page, selected, when Firefox reports no install at all", async (t) => {
    const { fake } = await load(t, TEMPORARY_RELEASE);
    await flush();
    assert.deepEqual(openTabs(fake), [
      { url: fake.browser.runtime.getURL("welcome.html"), active: true },
    ]);
    assert.deepEqual(await stored(fake), { temporaryWarning: true });
  });

  it("opens the welcome page once on an update", async (t) => {
    const { fake } = await load(t, TEMPORARY_RELEASE);
    fake.emitInstalled({ reason: "update" });
    await flush();
    assert.equal(fake.tabs.size, 1);
    assert.deepEqual(await stored(fake), { temporaryWarning: true });
  });

  it("opens nothing on a reload after it warned", async (t) => {
    const { fake } = await load(t, TEMPORARY_RELEASE);
    fake.emitInstalled({ reason: "update" });
    await flush();
    watchInstall({ browser: fake.browser });
    fake.emitInstalled({ reason: "update" });
    await flush();
    assert.equal(fake.tabs.size, 1);
  });

  it("opens one page for an install followed by reloads", async (t) => {
    const fake = createFakeBrowser();
    t.mock.method(console, "warn", () => {});
    fake.self = TEMPORARY_RELEASE;
    watchInstall({ browser: fake.browser });
    fake.emitInstalled({ reason: "install" });
    await flush();
    for (let reload = 0; reload < 2; reload += 1) {
      watchInstall({ browser: fake.browser });
      fake.emitInstalled({ reason: "update" });
      await flush();
    }
    assert.equal(fake.tabs.size, 1);
    assert.deepEqual(await stored(fake), { temporaryWarning: true });
  });

  it("opens one page when the install event comes after the check", async (t) => {
    const { fake } = await load(t, TEMPORARY_RELEASE);
    await flush();
    fake.emitInstalled({ reason: "install" });
    await flush();
    assert.equal(fake.tabs.size, 1);
  });

  it("logs storage it cannot read, opens nothing and throws nothing", async (t) => {
    const fake = createFakeBrowser();
    const warn = t.mock.method(console, "warn", () => {});
    fake.self = TEMPORARY_RELEASE;
    fake.failNextGet();
    watchInstall({ browser: fake.browser });
    await flush();
    assert.equal(fake.tabs.size, 0);
    assert.deepEqual(
      warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0]))),
      [{ event: "temporary_warning_flag_failed", error: "Error: Storage cannot be read" }],
    );
  });

  it("logs a flag it cannot store, after opening the page", async (t) => {
    const fake = createFakeBrowser();
    const warn = t.mock.method(console, "warn", () => {});
    fake.self = TEMPORARY_RELEASE;
    fake.failNextSet();
    watchInstall({ browser: fake.browser });
    await flush();
    assert.equal(fake.tabs.size, 1);
    assert.deepEqual(
      warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0]))),
      [{ event: "temporary_warning_flag_failed", error: "Error: Storage is full" }],
    );
  });
});

describe("first-run page of other builds", { timeout: 10000 }, () => {
  for (const [name, self] of [
    ["Foxleash (dev) loaded as a temporary add-on", TEMPORARY_DEV],
    ["the release build installed", INSTALLED_RELEASE],
  ] as const) {
    for (const reason of ["update", undefined]) {
      it(`opens nothing and stores nothing for ${name} on ${reason ?? "no event"}`, async (t) => {
        const { fake } = await load(t, self);
        if (reason !== undefined) fake.emitInstalled({ reason });
        await flush();
        assert.equal(fake.tabs.size, 0);
        assert.deepEqual(await stored(fake), {});
      });
    }
  }

  it("still opens the welcome page on an install, and stores nothing", async (t) => {
    const { fake } = await load(t, INSTALLED_RELEASE);
    fake.emitInstalled({ reason: "install" });
    await flush();
    assert.equal(fake.tabs.size, 1);
    assert.deepEqual(await stored(fake), {});
  });

  it("removes the flag a temporary copy left before Firefox quit, and keeps the rest", async (t) => {
    const { fake } = await load(t, INSTALLED_RELEASE, {
      temporaryWarning: true,
      "site:https://a.example": { grantedAt: "2026-01-02T03:04:05.000Z" },
    });
    await flush();
    assert.equal(fake.tabs.size, 0);
    assert.deepEqual(await stored(fake), {
      "site:https://a.example": { grantedAt: "2026-01-02T03:04:05.000Z" },
    });
  });

  it("logs a flag it cannot remove", async (t) => {
    const fake = createFakeBrowser();
    const warn = t.mock.method(console, "warn", () => {});
    await fake.browser.storage.local.set({ temporaryWarning: true });
    t.mock.method(fake.browser.storage.local, "remove", async () => {
      throw new Error("Storage cannot be written");
    });
    watchInstall({ browser: fake.browser });
    await flush();
    assert.equal(fake.tabs.size, 0);
    assert.deepEqual(
      warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0]))),
      [{ event: "temporary_warning_flag_failed", error: "Error: Storage cannot be written" }],
    );
  });

  it("changes no storage when there is no flag to remove", async (t) => {
    const fake = createFakeBrowser();
    t.mock.method(console, "warn", () => {});
    fake.self = TEMPORARY_DEV;
    let changes = 0;
    fake.browser.storage.onChanged.addListener(() => {
      changes += 1;
    });
    const remove = t.mock.method(fake.browser.storage.local, "remove");
    watchInstall({ browser: fake.browser });
    await flush();
    assert.equal(changes, 0);
    assert.equal(remove.mock.callCount(), 0);
    assert.deepEqual(await stored(fake), {});
  });

  it("opens the page on an install when Firefox cannot say how it was installed, and stores nothing", async (t) => {
    const fake = createFakeBrowser();
    const warn = t.mock.method(console, "warn", () => {});
    fake.self = new Error("management unavailable");
    watchInstall({ browser: fake.browser });
    fake.emitInstalled({ reason: "install" });
    await flush();
    assert.equal(fake.tabs.size, 1);
    assert.deepEqual(
      warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0]))),
      [{ event: "get_self_failed", error: "Error: management unavailable" }],
    );
    assert.deepEqual(await stored(fake), {});
  });
});

/** Stores `items`, then loads the background as Firefox does at a start. */
async function load(
  t: TestContext,
  self: { id: string; installType: string },
  items: Record<string, unknown> = {},
) {
  const fake = createFakeBrowser();
  t.mock.method(console, "warn", () => {});
  fake.self = self;
  await fake.browser.storage.local.set(items);
  watchInstall({ browser: fake.browser });
  return { fake };
}

function stored(fake: ReturnType<typeof createFakeBrowser>) {
  return fake.browser.storage.local.get(null);
}

function setup(t: TestContext) {
  const fake = createFakeBrowser();
  t.mock.method(console, "warn", () => {});
  watchInstall({ browser: fake.browser });
  return { fake };
}

function openTabs(fake: ReturnType<typeof createFakeBrowser>) {
  return [...fake.tabs.values()].map((tab) => ({ url: tab.url, active: tab.active }));
}
