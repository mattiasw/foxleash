import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { UPLOAD_PAGE_TITLE } from "@foxleash/protocol";
import { FRESH_FILE_MS } from "../apps/server/src/upload-policy.ts";
import { type Firefox, PAGE_TIMEOUT_MS, pollUntil } from "./firefox.ts";
import { type FixtureServer, startFixtureServer, TITLES } from "./fixture-server.ts";
import {
  createHarness,
  EXTENSION_DIST,
  type Harness,
  type Session,
  tabOf,
  titledTab,
  untrustedContent,
} from "./harness.ts";

const CONFIRM_PAGE = "confirm-upload.html";
const UPLOAD = 'button[data-answer="upload"]';
const DONT_UPLOAD = 'button[data-answer="no"]';
const REF = "([a-z]{1,7}[1-9][0-9]*)";
// What the question shows, as the user reads it.
const SHOWN = `JSON.stringify({
  title: document.title,
  heading: document.getElementById("heading").textContent,
  intro: document.getElementById("intro").hidden ? null : document.getElementById("intro").textContent.replace(/\\s+/g, " "),
  files: [...document.querySelectorAll("#files li")].map((item) => item.textContent),
})`;
const FILES =
  'JSON.stringify([...document.querySelectorAll("#files li")].map((item) => item.textContent))';
const STATUS = 'document.getElementById("status").textContent';
const STOPPED = "The user stopped this agent session in Firefox.";
// The files each of the upload page's file fields got.
const RECEIVED = `JSON.stringify(Object.fromEntries(Object.entries(window.received)
  .map(([target, list]) => [target, list.map((file) => file.name + " " + file.size)])))`;

// One Firefox for the file, with the question before each upload turned on.
describe("the question before each upload in real Firefox", () => {
  let harness: Harness;
  let fixtures: FixtureServer;
  let firefox: Firefox;
  let session: Session;
  let outer = "";
  let allowed = "";
  let tabId = -1;
  let context = "";
  const refs = { single: "", many: "" };

  before(
    async () => {
      outer = await realpath(await mkdtemp(join(tmpdir(), "fh-upload-confirm-")));
      allowed = join(outer, "allowed");
      await mkdir(allowed);
      await writeFile(join(allowed, "notes.txt"), "notes");
      harness = createHarness();
      harness.install();
      fixtures = await startFixtureServer();
      firefox = await harness.startFirefox(EXTENSION_DIST);
      await harness.seedSettings({
        [`site:${fixtures.site}`]: { grantedAt: new Date().toISOString() },
        confirmUploads: true,
      });
      session = await harness.connect({ FOXLEASH_UPLOAD_DIRS: allowed });
      await harness.waitUntilReady(session);
      const opened = await openUploadPage(session);
      tabId = opened.tabId;
      refs.single = opened.single;
      refs.many = opened.many;
      const found = (await firefox.contexts()).find(({ url }) => url === fixtures.url("/upload"));
      assert.ok(found !== undefined, "no tab shows the upload page");
      context = found.context;
      // upload_file refuses a file saved or changed in the last FRESH_FILE_MS.
      const info = await stat(join(allowed, "notes.txt"));
      const written = Math.max(info.mtimeMs, info.ctimeMs, info.birthtimeMs);
      // Rounded up: a file's times carry fractions of the millisecond.
      const wait = Math.ceil(written + FRESH_FILE_MS - Date.now());
      if (wait > 0) await sleep(wait);
    },
    { timeout: 120_000 },
  );

  after(
    async () => {
      try {
        await harness?.close();
      } finally {
        try {
          await fixtures?.close();
        } finally {
          if (outer !== "") await rm(outer, { recursive: true, force: true });
        }
      }
    },
    { timeout: 60_000 },
  );

  test("Upload hands the files to the page only after the click", async () => {
    const existing = (await firefox.contexts()).map((tab) => tab.context);
    const uploading = pending(
      harness.call(session, "upload_file", {
        tabId,
        ref: refs.single,
        paths: [join(allowed, "notes.txt")],
      }),
    );
    const page = await harness.pageContext(CONFIRM_PAGE, existing);
    await waitFor(
      page,
      SHOWN,
      JSON.stringify({
        title: UPLOAD_PAGE_TITLE,
        heading: UPLOAD_PAGE_TITLE,
        intro: `The agent asks to upload these files to a page on ${fixtures.site}, in its tab titled “${TITLES.upload}”.`,
        files: ["notes.txt, 5 bytes"],
      }),
    );
    assert.deepEqual(await receivedNames(), { single: [], many: [] });
    assert.equal(await firefox.evaluate(context, "location.href"), fixtures.url("/upload"));

    await harness.waitForArmed(page, 2);
    await firefox.click(page, UPLOAD);
    const result = await uploading;
    assert.equal(result.isError, false, result.text);
    assert.equal(
      result.text,
      `Put 1 file into the file field ${refs.single} in tab ${tabId}:\n- ${JSON.stringify(join(allowed, "notes.txt"))}, 5 bytes`,
    );
    assert.deepEqual(await receivedNames(), { single: ["notes.txt 5"], many: [] });
    assert.equal(await firefox.evaluate(context, "location.href"), fixtures.url("/upload"));
    await waitFor(page, STATUS, JSON.stringify("Upload allowed. The agent is continuing."));
    await firefox.closeContext(page);
  });

  test("Don't upload refuses the call and the page gets nothing", async () => {
    const existing = (await firefox.contexts()).map((tab) => tab.context);
    const uploading = pending(
      harness.call(session, "upload_file", {
        tabId,
        ref: refs.many,
        paths: [join(allowed, "notes.txt")],
      }),
    );
    const page = await harness.pageContext(CONFIRM_PAGE, existing);
    await waitFor(page, FILES, JSON.stringify(["notes.txt, 5 bytes"]));
    await harness.waitForArmed(page, 2);
    await firefox.click(page, DONT_UPLOAD);
    const result = await uploading;
    assert.equal(result.isError, true, result.text);
    assert.ok(
      result.text.includes(
        "The user did not allow this upload, so no file reached the page. Ask the user before you try to upload these files again.",
      ),
      result.text,
    );
    assert.deepEqual((await receivedNames()).many, []);
    await waitFor(page, STATUS, JSON.stringify("Not uploaded. The agent was told."));
    await firefox.closeContext(page);
  });

  test("stopping the session ends its question, and the call uploads nothing", async (t) => {
    // The second session: its Stop button is named after it.
    const stopping = await harness.connect({ FOXLEASH_UPLOAD_DIRS: allowed });
    t.after(() => stopping.close());
    await harness.waitUntilReady(stopping);
    const opened = await openUploadPage(stopping);
    const existing = (await firefox.contexts()).map((tab) => tab.context);
    const uploading = pending(
      harness.call(stopping, "upload_file", {
        tabId: opened.tabId,
        ref: opened.single,
        paths: [join(allowed, "notes.txt")],
      }),
    );
    const page = await harness.pageContext(CONFIRM_PAGE, existing);
    await waitFor(page, FILES, JSON.stringify(["notes.txt, 5 bytes"]));

    const settings = await harness.settingsPage();
    const stop = 'button[aria-label^="Stop this session (session 2 "]';
    // The settings page reads the sessions again when it gets focus.
    await waitFor(
      settings,
      `dispatchEvent(new Event("focus")); String(document.querySelector(${JSON.stringify(stop)}) !== null)`,
      "true",
    );
    await firefox.click(settings, stop);
    const result = await uploading;
    assert.ok(result.isError && result.text.includes(STOPPED), result.text);
    await waitFor(page, STATUS, JSON.stringify("This request has ended."));
    await firefox.closeContext(settings);
    await firefox.closeContext(page);
  });

  test("the end of the session ends its question", async () => {
    const ending = await harness.connect({ FOXLEASH_UPLOAD_DIRS: allowed });
    await harness.waitUntilReady(ending);
    const opened = await openUploadPage(ending);
    const existing = (await firefox.contexts()).map((tab) => tab.context);
    // Closing its session fails the call before Foxleash answers it.
    pending(
      harness.call(ending, "upload_file", {
        tabId: opened.tabId,
        ref: opened.single,
        paths: [join(allowed, "notes.txt")],
      }),
    );
    const page = await harness.pageContext(CONFIRM_PAGE, existing);
    await waitFor(page, FILES, JSON.stringify(["notes.txt, 5 bytes"]));
    await ending.close();
    // The group holds a page, so it stays open with the question in it.
    await waitFor(page, STATUS, JSON.stringify("This request has ended."));
    await firefox.closeContext(page);
  });

  /** Opens the fixture's upload page in a tab of `on`'s group, with the refs of its file fields. */
  async function openUploadPage(
    on: Session,
  ): Promise<{ tabId: number; single: string; many: string }> {
    const tab = tabOf(await harness.ok(on, "tab_open", { url: fixtures.url("/upload") }));
    await titledTab(harness, on, tab, TITLES.upload);
    const read = await harness.call(on, "read_page", { tabId: tab.id });
    assert.equal(read.isError, false, read.text);
    const tree = untrustedContent(read.text) ?? "";
    const found = { tabId: tab.id, single: "", many: "" };
    for (const [key, pattern] of [
      ["single", new RegExp(`^ *button "Single file" \\[${REF}\\] file field$`, "m")],
      ["many", new RegExp(`^ *button "Many files" \\[${REF}\\] file field$`, "m")],
    ] as const) {
      const ref = pattern.exec(tree)?.[1];
      assert.ok(ref !== undefined, `no ref for ${pattern} in:\n${tree}`);
      found[key] = ref;
    }
    return found;
  }

  async function waitFor(page: string, expression: string, expected: string): Promise<void> {
    await pollUntil(
      async () => {
        const value = await firefox.evaluate(page, expression);
        // An expression that returns a plain string is compared as its JSON.
        if (value === expected || JSON.stringify(value) === expected) return true;
        throw new Error(`the page has ${String(value)}`);
      },
      PAGE_TIMEOUT_MS,
      `${expression} to be ${expected}`,
    );
  }

  async function receivedNames(): Promise<Record<string, string[]>> {
    const all: Record<string, string[]> = JSON.parse(
      String(await firefox.evaluate(context, RECEIVED)),
    );
    return { single: all.single ?? [], many: all.many ?? [] };
  }
});

function pending<T>(call: Promise<T>): Promise<T> {
  call.catch(() => undefined);
  return call;
}
