import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Bridge } from "../apps/server/src/bridge.ts";
import { resolveHostFilesDir } from "../apps/server/src/host-files.ts";
import { osHomeOf } from "../apps/server/src/platform.ts";
import { resolveSocketDir } from "../apps/server/src/socket-dir.ts";
import { FRESH_FILE_MS } from "../apps/server/src/upload-policy.ts";
import { SERVER_VERSION } from "../apps/server/src/version.ts";
import type { Firefox } from "./firefox.ts";
import { type FixtureServer, startFixtureServer, TITLES } from "./fixture-server.ts";
import {
  createHarness,
  EXTENSION_DIST,
  type Harness,
  type Session,
  tabOf,
  titledTab,
  untrustedContent,
  withoutAfter,
} from "./harness.ts";

const REF = "([a-z]{1,7}[1-9][0-9]*)";

interface Page {
  url: string;
  tabId: number;
  context: string;
  tree: string;
}

// One Firefox for the file: the tests run in order, the last one with the site allowed in full.
describe("tools on a read-only site in real Firefox", () => {
  let harness: Harness;
  let fixtures: FixtureServer;
  let firefox: Firefox;
  let session: Session;
  let folder = "";
  let opened = 0;

  before(
    async () => {
      folder = await realpath(await mkdtemp(join(tmpdir(), "fh-read-only-")));
      await writeFile(join(folder, "notes.txt"), "notes");
      harness = createHarness();
      harness.install();
      fixtures = await startFixtureServer();
      firefox = await harness.startFirefox(EXTENSION_DIST);
      await harness.seedSettings({
        [`site:${fixtures.site}`]: { grantedAt: new Date().toISOString(), readOnly: true },
      });
      session = await harness.connect({ FOXLEASH_UPLOAD_DIRS: folder });
      await harness.waitUntilReady(session);
      // upload_file refuses a file saved or changed in the last FRESH_FILE_MS.
      const info = await stat(join(folder, "notes.txt"));
      const written = Math.max(info.mtimeMs, info.ctimeMs, info.birthtimeMs);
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
          if (folder !== "") await rm(folder, { recursive: true, force: true });
        }
      }
    },
    { timeout: 60_000 },
  );

  test("read_page, get_page_text, screenshot and wait_for read the page", async () => {
    const act = await open("/act", TITLES.act);
    assert.match(act.tree, /button "Toggle"/);
    const text = await harness.call(session, "get_page_text", { tabId: act.tabId });
    assert.equal(text.isError, false, text.text);
    assert.ok(untrustedContent(text.text)?.includes("Plain text"), text.text);
    const shot = await harness.call(session, "screenshot", { tabId: act.tabId });
    assert.equal(shot.isError, false, shot.text);
    assert.equal(shot.images.length, 1);
    const waited = await harness.call(session, "wait_for", {
      tabId: act.tabId,
      text: "Plain text",
    });
    assert.equal(waited.isError, false, waited.text);
  });

  test("hover and scroll reach the page", async () => {
    const act = await open("/act", TITLES.act);
    await evaluate(act, "window.log.length = 0");
    await harness.ok(session, "hover", {
      tabId: act.tabId,
      ref: refOf(act.tree, 'button "Trigger"'),
    });
    assert.equal(await evaluate(act, 'document.getElementById("menu").hidden'), false);
    assert.deepEqual(await evaluate(act, "window.log"), ["mouseenter:trigger"]);
    await harness.ok(session, "scroll", { tabId: act.tabId, direction: "down", amount: 300 });
    assert.equal(await evaluate(act, "window.scrollY"), 300);
  });

  test("navigate loads another page of the site", async () => {
    const act = await open("/act", TITLES.act);
    const url = fixtures.url("/a");
    const tab = tabOf(await harness.ok(session, "navigate", { tabId: act.tabId, url }));
    assert.equal(tab.url, url);
    await titledTab(harness, session, tab, TITLES.a);
  });

  test("click and type are refused and leave the page as it was", async () => {
    const act = await open("/act", TITLES.act);
    await evaluate(act, "window.log.length = 0");
    await assertRefused("click", { tabId: act.tabId, ref: refOf(act.tree, 'button "Toggle"') });
    await assertRefused("type", {
      tabId: act.tabId,
      ref: refOf(act.tree, 'textbox "Field"'),
      text: "Typed",
    });
    assert.deepEqual(await evaluate(act, "window.log"), []);
    assert.equal(
      await evaluate(act, 'document.getElementById("toggle").getAttribute("aria-expanded")'),
      "false",
    );
    assert.equal(await evaluate(act, 'document.getElementById("field").value'), "");
    assert.equal(await evaluate(act, "document.activeElement === document.body"), true);
  });

  test("drag is refused and moves nothing", async () => {
    const page = await open("/act-drag", TITLES.actDrag);
    const left = await evaluate(page, 'document.getElementById("item").style.left');
    await assertRefused("drag", {
      tabId: page.tabId,
      ref: refOf(page.tree, 'button "Item"'),
      targetRef: refOf(page.tree, 'region "Target"'),
    });
    assert.equal(await evaluate(page, 'document.getElementById("item").style.left'), left);
    assert.deepEqual(await evaluate(page, "window.pressed"), []);
    assert.deepEqual(await evaluate(page, "window.log"), []);
  });

  test("fill_form is refused and changes no field", async () => {
    const form = await open("/fill-form", TITLES.fillForm);
    await assertRefused("fill_form", {
      tabId: form.tabId,
      fields: [{ ref: refOf(form.tree, 'textbox "Text"'), value: "New text" }],
    });
    assert.equal(await evaluate(form, 'document.getElementById("text").value'), "Old text");
  });

  test("upload_file is refused and the page gets no file", async () => {
    const upload = await open("/upload", TITLES.upload);
    await assertRefused("upload_file", {
      tabId: upload.tabId,
      ref: refOf(upload.tree, 'button "Single file"'),
      paths: [join(folder, "notes.txt")],
    });
    assert.deepEqual(await evaluate(upload, "window.received.single"), []);
    assert.deepEqual(await evaluate(upload, "window.events.single"), []);
  });

  test("probe_input is refused", async () => {
    const bridge = ownBridge();
    try {
      const tab = tabOf(await bridge.call("tab_open", { url: fixtures.url("/a") }));
      await assert.rejects(bridge.call("probe_input", { tabId: tab.id }), {
        code: "site_read_only",
        message: refusal("probe_input"),
      });
    } finally {
      bridge.close();
    }
  });

  test("press_key refuses Enter and a character before the page sees them", async () => {
    const page = await open("/read-only", TITLES.readOnly);
    await evaluate(page, "document.activeElement.blur()");
    for (const key of ["Enter", "a", "Shift+PageDown"]) {
      await assertRefused("press_key", { tabId: page.tabId, key });
    }
    assert.deepEqual(await evaluate(page, "window.keys"), []);
  });

  test("press_key sends PageDown with the body focused", async () => {
    const page = await open("/read-only", TITLES.readOnly);
    await evaluate(page, "document.activeElement.blur()");
    assert.deepEqual(
      withoutAfter(await harness.ok(session, "press_key", { tabId: page.tabId, key: "PageDown" })),
      {
        action: "none",
        prevented: false,
      },
    );
    assert.deepEqual(await evaluate(page, "window.keys"), ["keydown::PageDown", "keyup::PageDown"]);
  });

  for (const line of [
    'textbox "Field"',
    'textbox "Notes"',
    'combobox "Fruit"',
    'textbox "Editor"',
    'link "Inside link"',
    'button "Island"',
    'option "Banana"',
    'textbox "Shadow field"',
  ]) {
    test(`press_key ArrowDown aimed at ${line} is refused before it takes focus`, async () => {
      const page = await open("/read-only", TITLES.readOnly);
      await evaluate(page, "document.activeElement.blur()");
      await evaluate(page, "window.focuses.length = 0");
      await assertRefused("press_key", {
        tabId: page.tabId,
        key: "ArrowDown",
        ref: refOf(page.tree, line),
      });
      assert.deepEqual(await evaluate(page, "window.focuses"), []);
      assert.deepEqual(await evaluate(page, "window.keys"), []);
      assert.equal(await evaluate(page, "document.activeElement === document.body"), true);
      assert.equal(await evaluate(page, 'document.getElementById("fruit").selectedIndex'), 0);
    });
  }

  test("press_key ArrowDown without a ref is refused while the page has a drop-down focused", async () => {
    const page = await open("/read-only", TITLES.readOnly);
    await evaluate(page, 'document.getElementById("fruit").focus()');
    await assertRefused("press_key", { tabId: page.tabId, key: "ArrowDown" });
    assert.equal(await evaluate(page, 'document.getElementById("fruit").selectedIndex'), 0);
    assert.deepEqual(await evaluate(page, "window.changes"), []);
    assert.deepEqual(await evaluate(page, "window.keys"), []);
  });

  test("press_key PageDown without a ref is refused in a document in design mode", async () => {
    const page = await open("/read-only", TITLES.readOnly);
    await evaluate(page, 'document.designMode = "on"');
    try {
      await assertRefused("press_key", { tabId: page.tabId, key: "PageDown" });
      assert.deepEqual(await evaluate(page, "window.keys"), []);
    } finally {
      await evaluate(page, 'document.designMode = "off"');
    }
  });

  test("a batch stops at a refused click", async () => {
    const act = await open("/act", TITLES.act);
    await evaluate(act, "window.log.length = 0");
    const toggle = refOf(act.tree, 'button "Toggle"');
    const result = await harness.call(session, "batch", {
      steps: [
        { tool: "read_page", args: { tabId: act.tabId, find: "Toggle" } },
        { tool: "click", args: { tabId: act.tabId, ref: toggle } },
        { tool: "hover", args: { tabId: act.tabId, ref: toggle } },
      ],
    });
    assert.equal(result.isError, true);
    const texts = result.texts;
    assert.equal(texts[0], "Step 1 of 3, read_page: ok");
    const failed = texts.indexOf("Step 2 of 3, click: failed");
    assert.ok(failed > 0, texts.join("\n"));
    assert.equal(untrustedContent(texts[failed + 1] ?? ""), refusal("click"));
    assert.deepEqual(texts.slice(failed + 2), [
      "Error code: site_read_only",
      "Step 3 (hover) was not run because step 2 failed.",
    ]);
    assert.deepEqual(await evaluate(act, "window.log"), []);
  });

  // Last: it allows the site in full for the rest of the file.
  test("a click works once the stored grant is replaced by a full one, with no restart", async () => {
    const act = await open("/act", TITLES.act);
    await evaluate(act, "window.log.length = 0");
    const ref = refOf(act.tree, 'button "Toggle"');
    await assertRefused("click", { tabId: act.tabId, ref });
    await harness.seedSettings({
      [`site:${fixtures.site}`]: { grantedAt: new Date().toISOString() },
    });
    assert.equal(
      withoutAfter(await harness.ok(session, "click", { tabId: act.tabId, ref })).ref,
      ref,
    );
    assert.equal(
      await evaluate(act, 'document.getElementById("toggle").getAttribute("aria-expanded")'),
      "true",
    );
  });

  /** The refusal of `tool` on the fixture site, as the agent reads it. */
  function refusal(tool: string): string {
    const keys =
      tool === "press_key"
        ? " On such a site press_key sends only PageUp, PageDown, Home, End, the arrow keys and Escape, without modifiers, and only to an element that is not a field, a drop-down or an editable area. To scroll, use scroll."
        : "";
    return `The user allowed Foxleash on ${fixtures.site} for reading only, so ${tool} was refused and nothing was done in the page.${keys} To act there, call request_sites with this site: it asks the user to allow acting on it.`;
  }

  /**
   * That the tool is refused with the read-only sentence. Only that sentence comes with the code
   * site_read_only, and a page's reply with another code reaches the agent with another sentence.
   */
  async function assertRefused(tool: string, args: Record<string, unknown>): Promise<void> {
    const text = await harness.refused(session, tool, args);
    assert.equal(untrustedContent(text), refusal(tool), text);
  }

  async function open(path: string, title: string): Promise<Page> {
    opened += 1;
    const url = fixtures.url(`${path}?tab=${opened}`);
    const tab = tabOf(await harness.ok(session, "tab_open", { url }));
    await titledTab(harness, session, tab, title);
    const found = (await firefox.contexts()).find((context) => context.url === url);
    assert.ok(found !== undefined, `no tab shows ${url}`);
    const read = await harness.call(session, "read_page", { tabId: tab.id });
    assert.equal(read.isError, false, read.text);
    return { url, tabId: tab.id, context: found.context, tree: untrustedContent(read.text) ?? "" };
  }

  /** The page's value of a JavaScript expression, through JSON. */
  async function evaluate(page: Page, expression: string): Promise<unknown> {
    const json = await firefox.evaluate(page.context, `JSON.stringify(${expression}) ?? "null"`);
    return JSON.parse(String(json));
  }

  /**
   * A Bridge where `foxleash mcp` finds the host, for a method no MCP tool calls: the run's socket
   * folder, or on Windows the account's own host folder.
   */
  function ownBridge(): Bridge {
    const common = { version: SERVER_VERSION, session: randomUUID(), log: () => {} };
    if (process.platform === "win32") {
      return new Bridge({ pipe: resolveHostFilesDir(osHomeOf()), ...common });
    }
    const uid = process.getuid?.();
    assert.ok(uid !== undefined);
    return new Bridge({ socketDir: resolveSocketDir(harness.env, uid).dir, uid, ...common });
  }
});

function refOf(tree: string, line: string): string {
  const ref = new RegExp(`${line} \\[${REF}\\]`).exec(tree)?.[1];
  assert.ok(ref !== undefined, `no ref for ${line} in:\n${tree}`);
  return ref;
}
