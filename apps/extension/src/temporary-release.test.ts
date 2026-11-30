import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { ALL_WEBSITES_ACCESS_STEPS, DEV_EXTENSION_ID, EXTENSION_ID } from "@foxleash/protocol";
import { createFakeBrowser } from "./fake-browser.ts";
import { runsAsTemporaryRelease, showTemporaryRelease } from "./temporary-release.ts";

const NOT_TEMPORARY_RELEASE: [string, { id: string; installType: string } | Error][] = [
  [
    "Foxleash (dev) loaded as a temporary add-on",
    { id: DEV_EXTENSION_ID, installType: "development" },
  ],
  ...["normal", "sideload", "admin", "other"].map(
    (installType): [string, { id: string; installType: string }] => [
      `the release build installed as ${installType}`,
      { id: EXTENSION_ID, installType },
    ],
  ),
  ["a getSelf that rejects", new Error("management unavailable")],
];

describe("runsAsTemporaryRelease", () => {
  it("is true for the release id loaded as a temporary add-on", async (t) => {
    const { fake, warnings } = setup(t, { id: EXTENSION_ID, installType: "development" });
    assert.equal(await runsAsTemporaryRelease(fake.browser), true);
    assert.deepEqual(warnings(), []);
  });

  for (const [name, self] of NOT_TEMPORARY_RELEASE) {
    it(`is false for ${name}`, async (t) => {
      const { fake } = setup(t, self);
      assert.equal(await runsAsTemporaryRelease(fake.browser), false);
    });
  }

  it("logs a getSelf that rejects, and rejects nothing", async (t) => {
    const { fake, warnings } = setup(t, new Error("management unavailable"));
    assert.equal(await runsAsTemporaryRelease(fake.browser), false);
    assert.deepEqual(warnings(), [
      { event: "get_self_failed", error: "Error: management unavailable" },
    ]);
  });
});

describe("showTemporaryRelease", () => {
  it("shows the warning with the access steps for the release id loaded as a temporary add-on", async (t) => {
    const { fake } = setup(t, { id: EXTENSION_ID, installType: "development" });
    const elements = { warning: { hidden: true }, steps: { textContent: "" } };
    await showTemporaryRelease({ elements, browser: fake.browser });
    assert.deepEqual(elements, {
      warning: { hidden: false },
      steps: { textContent: ALL_WEBSITES_ACCESS_STEPS },
    });
  });

  for (const [name, self] of NOT_TEMPORARY_RELEASE) {
    it(`leaves the warning hidden for ${name}`, async (t) => {
      const { fake } = setup(t, self);
      const elements = { warning: { hidden: true }, steps: { textContent: "" } };
      await showTemporaryRelease({ elements, browser: fake.browser });
      assert.deepEqual(elements, { warning: { hidden: true }, steps: { textContent: "" } });
    });
  }
});

function setup(t: TestContext, self: { id: string; installType: string } | Error) {
  const fake = createFakeBrowser();
  fake.self = self;
  const warn = t.mock.method(console, "warn", () => {});

  function warnings(): unknown[] {
    return warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0])));
  }

  return { fake, warnings };
}
