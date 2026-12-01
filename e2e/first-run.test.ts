import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ALL_WEBSITES_ACCESS_STEPS, NODE_REQUIREMENT, setupCommandFor } from "@foxleash/protocol";
import { type Firefox, isRecord, PAGE_TIMEOUT_MS, pollUntil } from "./firefox.ts";
import { createHarness, EXTENSION_DIST, type Harness } from "./harness.ts";

// Above the extension's 10 s reconnect backoff plus the host's start.
const CONNECT_TIMEOUT_MS = 30_000;

// How each state's sentence begins. The checking and missing sentences also contain
// "is connected", so a page is matched on the start of its sentence.
const MISSING = "The Foxleash program is not found";
const CONNECTED = "The Foxleash program is connected.";
// The setup's step for Firefox from Flatpak shows only on Linux.
const FLATPAK_HIDDEN = process.platform !== "linux";

// What a page shows about the Foxleash program, and whether the mark set at the start is still
// there, so a reload would show.
const PROGRAM_STATE = `JSON.stringify({
  status: document.getElementById("program-status").textContent,
  setupHidden: document.getElementById("program-setup").hidden,
  command: document.getElementById("program-command").textContent,
  requirement: document.getElementById("program-requirement").textContent,
  flatpakHidden: document.getElementById("program-flatpak").hidden,
  marked: window.firstRunMark === true,
})`;

// The warning's text once it shows, else null.
const TEMPORARY_WARNING = `(() => {
  const warning = document.getElementById("temporary-release");
  return warning.hidden ? null : warning.textContent;
})()`;

interface ProgramState {
  status: string;
  setupHidden: boolean;
  command: string;
  requirement: string;
  flatpakHidden: boolean;
  marked: boolean;
}

describe("the first-run page, in real Firefox", () => {
  let harness: Harness;
  let firefox: Firefox;

  before(
    async () => {
      harness = createHarness();
      // No install: the program is not on this computer yet.
      firefox = await harness.startFirefox(EXTENSION_DIST, { keepWelcome: true });
    },
    { timeout: 120_000 },
  );

  after(
    async () => {
      await harness?.close();
    },
    { timeout: 60_000 },
  );

  test("an install shows the program as missing, then connected", {
    timeout: 120_000,
  }, async () => {
    const welcome = await harness.pageContext("welcome.html");
    await firefox.evaluate(welcome, "window.firstRunMark = true");
    assertMissing(await waitForMissing(welcome));

    // A new selected tab: the welcome page is now in the background.
    const settings = await harness.settingsPage();
    await firefox.evaluate(settings, "window.firstRunMark = true");
    assertMissing(await waitForMissing(settings));

    harness.install();
    assertConnected(await waitForStatus(settings, CONNECTED, CONNECT_TIMEOUT_MS));
    await harness.waitForHost();

    // A background tab's document is hidden and does not ask; showing it asks at once.
    await firefox.activate(welcome);
    assertConnected(await waitForStatus(welcome, CONNECTED, PAGE_TIMEOUT_MS));
  });

  // The harness loads dist/, the release build, as a temporary add-on: the case the warning is for.
  test("the release build loaded as a temporary add-on warns on both pages", {
    timeout: 60_000,
  }, async () => {
    const welcome = await harness.pageContext("welcome.html");
    assertTemporaryWarning(await waitForTemporaryWarning(welcome));
    const settings = await harness.settingsPage();
    assertTemporaryWarning(await waitForTemporaryWarning(settings));
  });

  async function waitForTemporaryWarning(context: string): Promise<string> {
    return pollUntil(
      async () => {
        const text = await firefox.evaluate(context, TEMPORARY_WARNING);
        if (typeof text === "string") return text;
        throw new Error("the temporary add-on warning is hidden");
      },
      PAGE_TIMEOUT_MS,
      "the page to show the temporary add-on warning",
    );
  }

  // The Flatpak step's visibility is set once the platform is read, apart from the status.
  async function waitForMissing(context: string): Promise<ProgramState> {
    return pollUntil(
      async () => {
        const state = await readState(context);
        if (state.status.startsWith(MISSING) && state.flatpakHidden === FLATPAK_HIDDEN)
          return state;
        throw new Error(
          `the page says ${JSON.stringify(state.status)}, with the Flatpak step ${state.flatpakHidden ? "hidden" : "shown"}`,
        );
      },
      PAGE_TIMEOUT_MS,
      `the page to say ${JSON.stringify(MISSING)}, with the Flatpak step ${FLATPAK_HIDDEN ? "hidden" : "shown"}`,
    );
  }

  async function waitForStatus(context: string, start: string, ms: number): Promise<ProgramState> {
    return pollUntil(
      async () => {
        const state = await readState(context);
        if (state.status.startsWith(start)) return state;
        throw new Error(`the page says ${JSON.stringify(state.status)}`);
      },
      ms,
      `the page to say ${JSON.stringify(start)}`,
    );
  }

  async function readState(context: string): Promise<ProgramState> {
    const raw = await firefox.evaluate(context, PROGRAM_STATE);
    const value: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (
      !isRecord(value) ||
      typeof value.status !== "string" ||
      typeof value.setupHidden !== "boolean" ||
      typeof value.command !== "string" ||
      typeof value.requirement !== "string" ||
      typeof value.flatpakHidden !== "boolean" ||
      typeof value.marked !== "boolean"
    ) {
      throw new Error(`the page's program state is ${String(raw)}`);
    }
    return {
      status: value.status,
      setupHidden: value.setupHidden,
      command: value.command,
      requirement: value.requirement,
      flatpakHidden: value.flatpakHidden,
      marked: value.marked,
    };
  }
});

function assertMissing(state: ProgramState): void {
  assert.equal(state.command, setupCommandFor(process.platform));
  assert.equal(state.requirement, NODE_REQUIREMENT);
  assert.equal(state.setupHidden, false);
  assert.equal(state.flatpakHidden, FLATPAK_HIDDEN);
}

function assertConnected(state: ProgramState): void {
  assert.equal(state.marked, true, "the page was reloaded");
  assert.equal(state.setupHidden, true);
}

function assertTemporaryWarning(text: string): void {
  assert.ok(text.includes("apps/extension/dist-dev/manifest.json"), text);
  assert.ok(text.includes(ALL_WEBSITES_ACCESS_STEPS), text);
}
