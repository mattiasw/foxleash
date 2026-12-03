import assert from "node:assert/strict";
import { describe as group, it, type TestContext } from "node:test";
import { METHOD_NAMES, type MethodName, type RequestMessage } from "@foxleash/protocol";
import {
  ACTIVITY_PAGE,
  createActivityLog,
  describe,
  originAndPath,
  WRITE_DELAY_MS,
} from "./activity-log.ts";
import {
  ACTIVITY_KEY,
  type ActivityEntry,
  entriesOf,
  MAX_ACTIVITY_ENTRIES,
} from "./activity-rows.ts";
import type { MessageSender } from "./browser-api.ts";
import {
  createFakeBrowser,
  createFakeTimers,
  FAKE_EXTENSION_ID,
  type FakeBrowser,
  flush,
} from "./fake-browser.ts";
import { ToolError } from "./handlers.ts";
import { createSessionGroups } from "./session-groups.ts";
import { saveActivityLog } from "./settings.ts";
import { createSiteAccess } from "./site-access.ts";

const SITE = "https://a.example";

group("describe", () => {
  it("says something for every tool, also with no parameters and no result", () => {
    for (const method of METHOD_NAMES) {
      const text = describe(method, {}, undefined);
      assert.ok(text.length > 0, method);
      assert.equal(describe(method, null, null), text, method);
    }
  });

  it("describes each tool from counts, fixed choices and the acted element only", () => {
    const after = (role: string, name: string) => ({ after: { element: { role, name } } });
    const cases: [MethodName, unknown, unknown, string][] = [
      ["tabs_list", {}, undefined, "listed the tabs"],
      ["tab_open", { url: `${SITE}/x` }, undefined, "opened a tab"],
      ["navigate", { action: "back" }, undefined, "went back"],
      ["navigate", { action: "forward" }, undefined, "went forward"],
      ["navigate", { action: "reload" }, undefined, "reloaded the page"],
      ["navigate", { url: `${SITE}/x` }, undefined, "opened an address"],
      ["tab_close", {}, undefined, "closed a tab"],
      ["tab_select", {}, undefined, "selected a tab"],
      ["wait_for", { text: "x" }, undefined, "waited for text"],
      ["wait_for", { selector: "x" }, undefined, "waited for an element"],
      ["wait_for", { navigation: true }, undefined, "waited for a navigation"],
      ["wait_for", {}, undefined, "waited"],
      ["resize_window", {}, undefined, "resized the window"],
      ["read_page", {}, undefined, "read the page"],
      ["read_page", { find: "x" }, undefined, "searched the page"],
      ["read_page", { role: "button" }, undefined, "searched the page"],
      ["read_page", { finds: [] }, undefined, "searched the page"],
      ["get_page_text", {}, undefined, "read the page's text"],
      ["screenshot", {}, undefined, "took a screenshot"],
      ["unremoved_files", {}, undefined, "checked for downloads Foxleash could not remove"],
      ["upload_chunk", {}, undefined, "sent part of a file"],
      ["upload_file", { files: [{}] }, after("button", "Drop"), "uploaded 1 file"],
      ["upload_file", { files: [{}, {}] }, undefined, "uploaded 2 files"],
      ["upload_file", { files: "x" }, undefined, "uploaded files"],
      ["click", {}, after("button", "Send"), 'clicked button "Send"'],
      ["click", { doubleClick: true }, after("link", "Home"), 'double-clicked link "Home"'],
      ["click", { button: "right" }, after("img", ""), "right-clicked img"],
      ["click", { button: "left", doubleClick: false }, undefined, "clicked"],
      ["hover", {}, after("menuitem", "File"), 'hovered over menuitem "File"'],
      ["hover", {}, undefined, "hovered"],
      ["scroll", { direction: "up" }, after("list", "Items"), "scrolled up"],
      ["scroll", { direction: "down" }, undefined, "scrolled down"],
      ["scroll", { direction: "left" }, undefined, "scrolled left"],
      ["scroll", { direction: "right" }, undefined, "scrolled right"],
      [
        "scroll",
        { direction: "sideways" },
        after("list", "Items"),
        'scrolled list "Items" into view',
      ],
      ["scroll", {}, undefined, "scrolled"],
      ["drag", {}, after("option", "Card"), 'dragged option "Card"'],
      ["drag", {}, undefined, "dragged"],
      ["type", { text: "abc" }, undefined, "typed 3 characters"],
      [
        "type",
        { text: "x" },
        after("textbox", "Search"),
        'typed 1 character into textbox "Search"',
      ],
      ["type", { text: "😀😀" }, after("textbox", ""), "typed 2 characters into textbox"],
      ["type", { text: 3 }, after("textbox", "Search"), "typed text"],
      ["fill_form", { fields: [{}] }, after("form", "Pay"), "filled 1 field"],
      ["fill_form", { fields: [{}, {}, {}] }, undefined, "filled 3 fields"],
      ["fill_form", {}, undefined, "filled a form"],
      ["read_console", {}, undefined, "read the console"],
      ["read_network", {}, undefined, "read the network requests"],
      ["download", {}, undefined, "downloaded a file"],
      ["recipe_propose", {}, undefined, "proposed a recipe"],
      ["recipe_list", {}, undefined, "listed the recipes"],
      ["recipe_get", {}, undefined, "read a recipe"],
      ["recipe_run", {}, undefined, "ran a recipe"],
      [
        "recipe_run",
        {},
        { allowed: ["a", "b"], refused: ["c"], blocked: [] },
        "ran a recipe: 2 allowed, 1 refused",
      ],
      [
        "recipe_run",
        {},
        { allowed: [], refused: [], blocked: ["d"] },
        "ran a recipe: 0 allowed, 0 refused, 1 blocked",
      ],
      ["recipe_run", {}, { allowed: [], blocked: [] }, "ran a recipe"],
      ["recipe_run", {}, { refused: [], blocked: [] }, "ran a recipe"],
      ["recipe_run", {}, { allowed: [], refused: [] }, "ran a recipe: 0 allowed, 0 refused"],
      ["sites_request", { sites: ["a"] }, undefined, "asked for 1 site"],
      [
        "sites_request",
        { sites: ["a", "b"] },
        { allowed: ["a"], refused: ["b"], blocked: [] },
        "asked for 2 sites: 1 allowed, 1 refused",
      ],
      ["sites_request", {}, undefined, "asked for sites"],
      ["probe_input", {}, undefined, "probed how the page takes input"],
    ];
    for (const [method, params, result, expected] of cases) {
      assert.equal(
        describe(method, params, result),
        expected,
        `${method} ${JSON.stringify(params)}`,
      );
    }
  });

  it("reads the acted element only when its role and name have their shape", () => {
    const click = (element: unknown) => describe("click", {}, { after: { element } });
    assert.equal(
      click({ role: "button", name: "x".repeat(201) }),
      `clicked button "${"x".repeat(201)}"`,
    );
    assert.equal(click({ role: "button", name: "x".repeat(202) }), "clicked");
    assert.equal(click({ role: "r".repeat(40), name: "" }), `clicked ${"r".repeat(40)}`);
    assert.equal(click({ role: "r".repeat(41), name: "" }), "clicked");
    assert.equal(click({ role: "", name: "Send" }), "clicked");
    assert.equal(click({ role: 1, name: "Send" }), "clicked");
    assert.equal(click({ role: "button", name: 1 }), "clicked");
    assert.equal(click("button"), "clicked");
    assert.equal(describe("click", {}, { after: "x" }), "clicked");
    assert.equal(click(Object.create({ role: "button", name: "Send" })), "clicked");
    assert.equal(click({ role: "button", name: 'Say "hi"' }), 'clicked button "Say \\"hi\\""');
    for (const character of ["\u0001", "\ud800"]) {
      const escaped = click({ role: "r".repeat(40), name: character.repeat(201) });
      assert.equal(escaped.length, 500);
      assert.ok(escaped.startsWith(`clicked ${"r".repeat(40)} "\\u`), escaped);
      assert.ok(escaped.endsWith("…"), escaped);
    }
    const fits = click({ role: "button", name: "\u0001".repeat(80) });
    assert.equal(fits, `clicked button ${JSON.stringify("\u0001".repeat(80))}`);
    assert.equal(fits.length, 497);
    const longest = `${"\u0001".repeat(74)}abcde`;
    const whole = click({ role: "r".repeat(40), name: longest });
    assert.equal(whole, `clicked ${"r".repeat(40)} ${JSON.stringify(longest)}`);
    assert.equal(whole.length, 500);
  });

  it("drops a typed-into element's name that can hold what was typed", () => {
    const type = (text: string, role: string, name: string) =>
      describe("type", { text }, { after: { element: { role, name } } });
    assert.equal(type("hello", "textbox", "Search"), 'typed 5 characters into textbox "Search"');
    assert.equal(type("hello", "heading", "Title"), "typed 5 characters into heading");
    assert.equal(type("Hello", "textbox", "Say hELLO there"), "typed 5 characters into textbox");
    const long = "abcdefghij".repeat(30);
    assert.equal(
      type(long, "textbox", `${long.slice(0, 200)}…`),
      "typed 300 characters into textbox",
    );
    assert.equal(type("4111\n1111", "textbox", "4111 1111"), "typed 9 characters into textbox");
    assert.equal(
      type("zzzz card-number zzzz", "textbox", "Enter your card-num please"),
      "typed 21 characters into textbox",
    );
    assert.equal(
      type("zzzzcard-nuzzzz", "textbox", "Enter your card-num please"),
      'typed 15 characters into textbox "Enter your card-num please"',
    );
    assert.equal(type("abc", "textbox", "Xabcy"), "typed 3 characters into textbox");
    assert.equal(type("abc", "textbox", "ABC"), "typed 3 characters into textbox");
    assert.equal(type("Xabcdefgh", "textbox", "-abcdefgh"), "typed 9 characters into textbox");
    assert.equal(type("abd", "textbox", "Xabcy"), 'typed 3 characters into textbox "Xabcy"');
    assert.equal(type("   ", "textbox", "A  B"), 'typed 3 characters into textbox "A  B"');
    assert.equal(type("xyz", "textbox", "Query"), 'typed 3 characters into textbox "Query"');
    assert.equal(type("quer", "textbox", "Query…"), "typed 4 characters into textbox");
    assert.equal(type("z…", "textbox", "Query…"), 'typed 2 characters into textbox "Query…"');
    assert.equal(
      type("4111111111111111", "textbox", "Card 4111 1111 1111 1111"),
      "typed 16 characters into textbox",
    );
    assert.equal(
      type("4111-1111-1111-1111", "textbox", "Card 4111111111111111"),
      "typed 19 characters into textbox",
    );
    assert.equal(type("4111\u00851111", "textbox", "4111 1111"), "typed 9 characters into textbox");
    assert.equal(type("Café", "textbox", "CAFÉ"), "typed 5 characters into textbox");
    assert.equal(type("ＡＢＣ", "textbox", "abc"), "typed 3 characters into textbox");
    assert.equal(type("!?", "textbox", "Say !? now"), "typed 2 characters into textbox");
    assert.equal(
      type("secretABCDEFG", "textbox", "Hi secretA"),
      'typed 13 characters into textbox "Hi secretA"',
    );
  });

  it("names a named key in its own spelling, and never a character or the text given", () => {
    const press = (key: unknown) => describe("press_key", { key }, undefined);
    assert.equal(press("Enter"), "pressed Enter");
    assert.equal(press("enter"), "pressed Enter");
    assert.equal(press("control+shift+tab"), "pressed Control+Shift+Tab");
    assert.equal(press("Meta+Alt+F5"), "pressed Alt+Meta+F5");
    assert.equal(press("a"), "pressed a character key");
    assert.equal(press("Control+q"), "pressed a character key");
    assert.equal(press("Space"), "pressed a character key");
    assert.equal(press("hunter2secret"), "pressed a key");
    assert.equal(press(5), "pressed a key");
  });
});

group("originAndPath", () => {
  it("keeps an http(s) address's site and path, and only the scheme of any other", () => {
    assert.equal(
      originAndPath("https://user:pw@a.example:8443/p/q?token=abc#frag"),
      "https://a.example:8443/p/q",
    );
    assert.equal(originAndPath("http://a.example./"), "http://a.example/");
    assert.equal(originAndPath("http://./"), "http:");
    assert.equal(originAndPath("about:blank"), "about:blank");
    assert.equal(originAndPath("about:blank?x"), "about:");
    assert.equal(originAndPath("file:///home/me/secret.txt"), "file:");
    assert.equal(originAndPath("moz-extension://id/page.html?x"), "moz-extension:");
    assert.equal(originAndPath("not an address"), undefined);
  });

  it("cuts a long address at 500 characters and marks the cut", () => {
    const path = `/${"p".repeat(600)}`;
    const cut = originAndPath(`${SITE}${path}`);
    assert.equal(cut, `${`${SITE}${path}`.slice(0, 500)}…`);
    const exact = `${SITE}/${"p".repeat(500 - SITE.length - 1)}`;
    assert.equal(originAndPath(exact), exact);
    assert.equal(originAndPath(`${"s".repeat(600)}:x`), `${"s".repeat(500)}…`);
  });
});

group("recording calls", () => {
  it("returns the handler's own promise, its result and its error unchanged", async (t) => {
    const { log, access } = await setup(t);
    const result = { tabs: [] };
    const resolved = Promise.resolve(result);
    const wrapped = log.wrap(() => {
      access.admit("s1");
      return resolved;
    });
    const returned = wrapped(request("tabs_list"));
    assert.equal(returned, resolved);
    assert.equal(await returned, result);

    const error = new ToolError("invalid_params", "Bad.");
    const rejected = Promise.reject(error);
    const failing = log.wrap(() => rejected);
    const failed = failing(request("tabs_list"));
    assert.equal(failed, rejected);
    await assert.rejects(failed, (thrown) => thrown === error);
  });

  it("records the time it settled, the session's number, the tool and done", async (t) => {
    const context = await setup(t, { admit: false });
    context.access.admit("s0");
    const { promise, resolve } = Promise.withResolvers<unknown>();
    const pending = context.wrapped(request("tabs_list"), promise);
    context.clock.time = 5_000;
    resolve({ tabs: [] });
    await pending;
    await context.settle();
    assert.deepEqual(context.calls(), [
      {
        time: 5_000,
        session: 2,
        kind: "call",
        tool: "tabs_list",
        outcome: "done",
        description: "listed the tabs",
      },
    ]);
  });

  it("records a refusal with its fixed reason, and an error with its code", async (t) => {
    const reasons: [string, string][] = [
      ["site_refused", "you did not allow the site"],
      ["sites_refused", "you did not allow the sites"],
      ["recipe_refused", "you did not allow the recipe's sites"],
      ["recipe_prompt_refused", "Foxleash stopped asking in this session"],
      ["site_blocked", "the site is on the blocklist"],
      ["site_not_approved", "the site is not allowed in this session"],
      ["tab_not_in_group", "the tab is not one of the session's tabs"],
      ["session_stopped", "you stopped the session"],
      ["approval_closed", "the question was closed without an answer"],
      ["recipe_prompt_closed", "the question was closed without an answer"],
      ["approval_timeout", "the question was not answered in time"],
      ["close_declined", "you chose to keep the tab open"],
      ["file_refused", "a file from a site the session may not use was stopped"],
      ["redirect_unchecked", "a redirect went to an address Foxleash could not check"],
      ["site_access_withheld", "Firefox withholds Foxleash's access to websites"],
      ["cross_site_navigation", "the act would leave for a site the session may not use"],
      ["protected_get_form", "the form would put a protected field's value in the page's address"],
      ["site_read_only", "you allowed the site for reading only"],
      ["upload_refused", "you did not allow the upload"],
      ["upload_question_closed", "the question was closed without an answer"],
    ];
    const context = await setup(t);
    for (const [code] of reasons) {
      await context.reject(request("navigate"), new ToolError(code, `Secret message ${code}.`));
    }
    const errors: unknown[] = [
      new ToolError("page_timeout", "Secret message."),
      new ToolError("approval_pending", "Secret message."),
      new ToolError("Not-a-code", "Secret message."),
      new ToolError(`a${"b".repeat(64)}`, "Secret message."),
      new Error("Secret message."),
      "Secret message.",
    ];
    for (const error of errors) await context.reject(request("navigate"), error);
    const calls = context.calls();
    assert.deepEqual(
      calls.map((entry) => ("outcome" in entry ? [entry.outcome, entry.code, entry.reason] : [])),
      [
        ...reasons.map(([code, reason]) => ["refused", code, reason]),
        ["error", "page_timeout", undefined],
        ["error", "approval_pending", undefined],
        ["error", "browser_error", undefined],
        ["error", "browser_error", undefined],
        ["error", "browser_error", undefined],
        ["error", "browser_error", undefined],
      ],
    );
    assert.doesNotMatch(JSON.stringify(calls), /Secret message/);
    const longest = `a${"b".repeat(63)}`;
    await context.reject(request("navigate"), new ToolError(longest, "x"));
    assert.equal(context.calls().at(-1)?.code, longest);
  });

  it("records no upload_chunk and no unremoved_files, and records probe_input", async (t) => {
    const context = await setup(t);
    let calls = 0;
    const wrapped = context.log.wrap(async (sent) => {
      context.access.admit(sent.session);
      calls += 1;
      return {};
    });
    for (const method of ["upload_chunk", "unremoved_files", "probe_input"] as const) {
      await wrapped(request(method, { tabId: 1 }));
    }
    await context.settle();
    assert.equal(calls, 3);
    assert.deepEqual(
      context.calls().map((entry) => entry.tool),
      ["probe_input"],
    );
  });

  it("keeps no content of a call: no typed text, values, names, queries or fragments", async (t) => {
    const context = await setup(t);
    const tab = await context.groupTab(`${SITE}/form?token=query-secret#frag-secret`);
    const element = (name: string) => ({ after: { element: { role: "textbox", name } } });
    const made: [MethodName, Record<string, unknown>, unknown][] = [
      ["type", { tabId: tab.id, ref: "e1", text: "secret-typed-text" }, element("Search")],
      ["type", { tabId: tab.id, ref: "e1", text: "secret-echo" }, element("secret-echo")],
      ["fill_form", { tabId: tab.id, fields: [{ ref: "e1", value: "secret-value" }] }, {}],
      ["wait_for", { tabId: tab.id, text: "secret-wait-text" }, {}],
      ["wait_for", { tabId: tab.id, selector: "#secret-selector" }, {}],
      ["read_page", { tabId: tab.id, find: "secret-find" }, {}],
      ["read_page", { tabId: tab.id, role: "secret-role" }, {}],
      ["read_page", { tabId: tab.id, finds: [{ find: "secret-finds" }] }, {}],
      ["navigate", { tabId: tab.id, url: "https://user:secret-pw@b.example/?token=abc#frag" }, {}],
      ["tab_open", { url: "https://b.example/?secret-open" }, { tab: { id: tab.id } }],
      [
        "upload_file",
        { tabId: tab.id, ref: "e1", upload: "u", files: [{ name: "secret-file.txt" }] },
        { files: [{ name: "secret-file.txt" }], ...element("Dropped secret-file.txt") },
      ],
      ["download", { url: "https://b.example/secret-download", filename: "secret-name.txt" }, {}],
      ["recipe_get", { name: "secret-recipe" }, {}],
      ["recipe_run", { name: "secret-recipe" }, { allowed: ["https://secret.example"] }],
      ["sites_request", { sites: ["https://secret-site.example"] }, {}],
      ["press_key", { tabId: tab.id, key: "hunter2secret" }, {}],
      ["press_key", { tabId: tab.id, key: "Control+q" }, {}],
    ];
    for (const [method, params, result] of made) {
      await context.succeed(request(method, params), result);
    }
    await context.written();
    const stored = await context.fake.browser.storage.session.get(null);
    for (const text of [JSON.stringify(context.log.entries()), JSON.stringify(stored)]) {
      assert.doesNotMatch(text, /secret|hunter2|\?|#frag|user:|token|"q"|Control/);
    }
    assert.equal(context.calls().length, made.length);
    const local = await context.fake.browser.storage.local.get(null);
    assert.equal(Object.hasOwn(local, ACTIVITY_KEY), false);
    assert.doesNotMatch(JSON.stringify(local), /secret|typed|"call"/);
  });

  it("writes only entries the Activity page reads back, also at every cap", async (t) => {
    const context = await setup(t);
    const tab = await context.groupTab(`${SITE}/${"p".repeat(600)}`);
    const named = (name: string) => ({ after: { element: { role: "r".repeat(40), name } } });
    await context.succeed(request("click", { tabId: tab.id }), named("\u0001".repeat(201)));
    await context.succeed(request("hover", { tabId: tab.id }), named("\ud800".repeat(201)));
    await context.reject(
      request("navigate", { tabId: tab.id }),
      new ToolError("protected_get_form", "x"),
    );
    await context.written();
    const stored = await context.fake.browser.storage.session.get(ACTIVITY_KEY);
    assert.equal(context.calls().length, 3);
    assert.deepEqual(entriesOf(stored[ACTIVITY_KEY]), context.log.entries());
  });

  it("records the address of a tab in the session's group as its origin and path", async (t) => {
    const context = await setup(t);
    const tab = await context.groupTab(`${SITE}/form?token=abc#frag`);
    const outside = context.fake.openTab({ url: `${SITE}/mine` });
    const other = context.fake.openTab({ url: `${SITE}/other` });
    await context.groups.ensureGroup("s2", other);
    await context.succeed(request("tab_select", { tabId: tab.id }), {});
    await context.reject(
      request("tab_select", { tabId: outside.id }),
      new ToolError("tab_not_in_group", "x"),
    );
    await context.reject(
      request("tab_select", { tabId: other.id }),
      new ToolError("tab_not_in_group", "x"),
    );
    await context.reject(
      request("tab_select", { tabId: 999 }),
      new ToolError("tab_not_found", "x"),
    );
    await context.succeed(request("tab_select", { tabId: 0 }), {});
    const get = t.mock.method(context.fake.browser.tabs, "get");
    await context.succeed(request("tab_select", { tabId: -1 }), {});
    await context.succeed(request("tab_select", { tabId: 1.5 }), {});
    await context.succeed(request("tab_select", { tabId: "1" }), {});
    await context.succeed(request("tabs_list"), {});
    assert.equal(get.mock.callCount(), 0);
    assert.deepEqual(
      context.calls().map((entry) => [entry.tab, entry.address]),
      [
        [tab.id, `${SITE}/form`],
        [outside.id, undefined],
        [other.id, undefined],
        [999, undefined],
        [0, undefined],
        [undefined, undefined],
        [undefined, undefined],
        [undefined, undefined],
        [undefined, undefined],
      ],
    );
  });

  it("records no address for a session with no group or a tab with no address", async (t) => {
    const context = await setup(t);
    const tab = await context.groupTab(`${SITE}/form`);
    const loose = context.fake.openTab({ url: `${SITE}/loose` });
    await context.succeed(request("tab_select", { tabId: tab.id }, "s9"), {});
    await context.succeed(request("tab_select", { tabId: loose.id }, "s9"), {});
    const get = context.fake.browser.tabs.get;
    context.fake.browser.tabs.get = async (id) => {
      const { url: _url, ...rest } = await get(id);
      return rest;
    };
    await context.succeed(request("tab_select", { tabId: tab.id }), {});
    context.fake.browser.tabs.get = async (id) => {
      const { groupId: _groupId, ...rest } = await get(id);
      return rest;
    };
    await context.succeed(request("tab_select", { tabId: tab.id }), {});
    await context.succeed(request("tab_select", { tabId: loose.id }, "s9"), {});
    context.fake.browser.tabs.get = get;
    assert.deepEqual(
      context.calls().map((entry) => [entry.session, entry.tab, entry.address]),
      [
        [2, tab.id, undefined],
        [2, loose.id, undefined],
        [1, tab.id, undefined],
        [1, tab.id, undefined],
        [2, loose.id, undefined],
      ],
    );
  });

  it("takes tab_open's tab from its result, and tab_close's address from before the close", async (t) => {
    const context = await setup(t);
    const opened = await context.groupTab(`${SITE}/new?x=1`);
    await context.succeed(request("tab_open", { url: `${SITE}/new` }), {
      tab: { id: opened.id, url: "x" },
    });
    await context.reject(
      request("tab_open", { url: `${SITE}/new` }),
      new ToolError("site_refused", "x"),
    );
    await context.succeed(request("tab_open", {}), { tab: "x" });
    const closing = await context.groupTab(`${SITE}/closing`);
    const wrapped = context.log.wrap(async (sent) => {
      context.access.admit(sent.session);
      context.fake.removeTab(closing.id);
      return { tabs: [] };
    });
    await wrapped(request("tab_close", { tabId: closing.id }));
    await context.settle();
    await context.succeed(request("tab_select", { tabId: closing.id }), {});
    assert.deepEqual(
      context.calls().map((entry) => [entry.tool, entry.tab, entry.address]),
      [
        ["tab_open", opened.id, `${SITE}/new`],
        ["tab_open", undefined, undefined],
        ["tab_open", undefined, undefined],
        ["tab_close", closing.id, `${SITE}/closing`],
        ["tab_select", closing.id, undefined],
      ],
    );
  });

  it("never fails a call because recording failed", async (t) => {
    const context = await setup(t);
    const tab = await context.groupTab(`${SITE}/form`);
    context.fake.browser.tabs.get = async () => {
      throw new Error("No tab");
    };
    await context.succeed(request("tab_select", { tabId: tab.id }), { tab: {} });
    context.fake.browser.storage.session.set = async () => {
      throw new Error("Storage is full");
    };
    await context.succeed(request("tabs_list"), {});
    await context.written();
    assert.deepEqual(
      context.calls().map((entry) => [entry.tool, entry.address]),
      [
        ["tab_select", undefined],
        ["tabs_list", undefined],
      ],
    );
    assert.deepEqual(context.warnings(), [
      { event: "activity_write_failed", error: "Error: Storage is full" },
    ]);
  });

  it("warns when building an entry throws, and still answers the call", async (t) => {
    const context = await setup(t);
    const params = {
      get tabId(): number {
        throw new Error("Unreadable");
      },
    };
    await context.succeed(request("screenshot", params), {});
    assert.deepEqual(context.calls(), []);
    assert.deepEqual(context.warnings(), [
      { event: "activity_record_failed", error: "Error: Unreadable" },
    ]);
  });

  it("keeps the number of a session that ended before its call settled", async (t) => {
    const context = await setup(t);
    const { promise, resolve } = Promise.withResolvers<unknown>();
    const pending = context.wrapped(request("tabs_list"), promise);
    context.access.endSession("s1");
    resolve({});
    await pending;
    await context.settle();
    assert.deepEqual(
      context.log.entries().map((entry) => [entry.kind, entry.session]),
      [
        ["start", 1],
        ["end", 1],
        ["call", 1],
      ],
    );
  });

  it("records a call of a session that was not admitted only once it has a number", async (t) => {
    const context = await setup(t);
    const { promise, resolve } = Promise.withResolvers<unknown>();
    const wrapped = context.log.wrap(() => promise);
    const pending = wrapped(request("tabs_list", {}, "late"));
    context.access.admit("late");
    resolve({});
    await pending;
    await context.settle();
    const unknown = context.log.wrap(async () => ({}));
    await unknown(request("tabs_list", {}, "never"));
    await context.settle();
    assert.deepEqual(
      context.log.entries().map((entry) => [entry.kind, entry.session]),
      [
        ["start", 1],
        ["start", 2],
        ["call", 2],
      ],
    );
  });

  it("lists a call before an event that came after it settled, though recorded later", async (t) => {
    const context = await setup(t);
    const tab = await context.groupTab(`${SITE}/a`);
    const held = Promise.withResolvers<void>();
    const get = context.fake.browser.tabs.get;
    context.fake.browser.tabs.get = async (id) => {
      await held.promise;
      return get(id);
    };
    context.clock.time = 5_000;
    await context.wrapped(request("tab_select", { tabId: tab.id }), Promise.resolve({}));
    await context.settle();
    context.clock.time = 6_000;
    context.access.endSession("s1");
    context.clock.time = 7_000;
    context.access.admit("s2");
    held.resolve();
    await flush();
    assert.deepEqual(
      context.log.entries().map(({ kind, time }) => [kind, time]),
      [
        ["start", 1_000],
        ["call", 5_000],
        ["end", 6_000],
        ["start", 7_000],
      ],
    );
  });

  it("keeps the newest 2,000 entries", async (t) => {
    const context = await setup(t);
    for (let index = 0; index < MAX_ACTIVITY_ENTRIES; index += 1) {
      context.clock.time = 10_000 + index;
      context.access.admit(`x${index}`);
    }
    const entries = context.log.entries();
    assert.equal(entries.length, MAX_ACTIVITY_ENTRIES);
    assert.equal(entries[0]?.kind, "start");
    assert.equal(entries[0]?.time, 10_000);
    assert.equal(entries.at(-1)?.time, 10_000 + MAX_ACTIVITY_ENTRIES - 1);
  });
});

group("session events", () => {
  it("records start and end with the number, also for a session that comes back", async (t) => {
    const { log, access, clock } = await setup(t, { admit: false });
    clock.time = 2;
    access.admit("s1");
    access.admit("s1");
    access.admit("s2");
    clock.time = 3;
    access.endSession("s1");
    access.endSession("s1");
    access.admit("s1");
    assert.deepEqual(log.entries(), [
      { time: 2, session: 1, kind: "start" },
      { time: 2, session: 2, kind: "start" },
      { time: 3, session: 1, kind: "end" },
      { time: 3, session: 3, kind: "start" },
    ]);
  });

  it("records a stop, and a stopped session's call as refused with no new start", async (t) => {
    const context = await setup(t);
    context.access.stop("s1");
    context.access.stop("never");
    context.access.admit("s2");
    context.access.endSession("s2");
    context.access.stop("s2");
    const wrapped = context.log.wrap(async (sent) => {
      context.access.admit(sent.session);
      return {};
    });
    await assert.rejects(wrapped(request("tabs_list")), { code: "session_stopped" });
    await context.settle();
    assert.deepEqual(
      context.log
        .entries()
        .map((entry) => [entry.kind, entry.session, "code" in entry ? entry.code : ""]),
      [
        ["start", 1, ""],
        ["stop", 1, ""],
        ["start", 2, ""],
        ["end", 2, ""],
        ["call", 1, "session_stopped"],
      ],
    );
  });

  it("records each answer to a site question with the number and the site", async (t) => {
    const context = await setup(t);
    for (const given of ["once", "always", "no"] as const) {
      const tab = context.fake.openTab({ active: true });
      await context.access.ask("s1", `${SITE}/page`, tab.id, { generation: 0 });
      connectPrompt(context.fake, tab.id).deliver({
        type: "answer",
        answer: given,
        readOnly: false,
      });
      await flush();
      await context.fake.browser.storage.local.remove(`site:${SITE}`);
      context.access.forget("s1", SITE);
    }
    const tab = context.fake.openTab({ active: true });
    await context.access.ask("s1", "https://b.example/page", tab.id, { generation: 0 });
    connectPrompt(context.fake, tab.id);
    context.fake.removeTab(tab.id);
    const unnumbered = context.fake.openTab({ active: true });
    await context.access.ask("s7", `${SITE}/page`, unnumbered.id, { generation: 0 });
    connectPrompt(context.fake, unnumbered.id).deliver({
      type: "answer",
      answer: "no",
      readOnly: false,
    });
    await flush();
    assert.deepEqual(
      context.log.entries().filter((entry) => entry.kind === "answer"),
      [
        { time: 1_000, session: 1, kind: "answer", site: SITE, answer: "once" },
        { time: 1_000, session: 1, kind: "answer", site: SITE, answer: "always" },
        { time: 1_000, session: 1, kind: "answer", site: SITE, answer: "no" },
        { time: 1_000, session: 1, kind: "answer", site: "https://b.example", answer: "closed" },
      ],
    );
  });
});

group("storing the log", () => {
  it("writes many entries in one write, and a change during a write in one more", async (t) => {
    const context = await setup(t);
    const set = t.mock.method(context.fake.browser.storage.session, "set");
    for (let index = 0; index < 5; index += 1) await context.succeed(request("tabs_list"), {});
    context.timers.advance(WRITE_DELAY_MS - 1);
    assert.equal(set.mock.callCount(), 0);
    context.timers.advance(1);
    assert.equal(set.mock.callCount(), 1);
    const hold = holdSessionWrites(context.fake);
    await context.succeed(request("tabs_list"), {});
    context.timers.advance(WRITE_DELAY_MS);
    await context.succeed(request("tabs_list"), {});
    await context.succeed(request("tabs_list"), {});
    context.timers.advance(WRITE_DELAY_MS * 4);
    assert.equal(hold.calls(), 1);
    hold.release();
    await flush();
    context.timers.advance(WRITE_DELAY_MS - 1);
    assert.equal(hold.calls(), 1);
    context.timers.advance(1);
    assert.equal(hold.calls(), 2);
    hold.release();
    await flush();
    context.timers.advance(WRITE_DELAY_MS * 4);
    assert.equal(hold.calls(), 2);
    const stored = await context.fake.browser.storage.session.get(ACTIVITY_KEY);
    assert.deepEqual(stored[ACTIVITY_KEY], context.log.entries());
    assert.equal(context.log.entries().length, 9);
  });

  it("writes nothing before both start reads settle, and keeps stored entries first", async (t) => {
    const fake = createFakeBrowser();
    const old: ActivityEntry = { time: 1, session: 4, kind: "start" };
    await fake.browser.storage.session.set({ [ACTIVITY_KEY]: [old, { kind: "bad" }] });
    const reads = holdGet(fake, "session");
    const settings = holdGet(fake, "local");
    const context = await setup(t, { fake });
    const set = t.mock.method(fake.browser.storage.session, "set");
    await context.succeed(request("tabs_list"), {});
    context.timers.advance(WRITE_DELAY_MS * 4);
    reads.release();
    await flush();
    context.timers.advance(WRITE_DELAY_MS * 4);
    assert.equal(set.mock.callCount(), 0);
    settings.release();
    await flush();
    context.timers.advance(WRITE_DELAY_MS);
    assert.equal(set.mock.callCount(), 1);
    assert.deepEqual(
      context.log.entries().map((entry) => [entry.kind, entry.session]),
      [
        ["start", 4],
        ["start", 1],
        ["call", 1],
      ],
    );
  });

  it("loads at most the newest 2,000 stored entries, and writes nothing it only read", async (t) => {
    const fake = createFakeBrowser();
    const stored = Array.from({ length: 2_100 }, (_, index) => ({
      time: index,
      session: 1,
      kind: "start",
    }));
    await fake.browser.storage.session.set({ [ACTIVITY_KEY]: stored });
    const context = await setup(t, { fake, admit: false });
    const set = t.mock.method(fake.browser.storage.session, "set");
    context.timers.advance(WRITE_DELAY_MS * 4);
    assert.equal(set.mock.callCount(), 0);
    const entries = context.log.entries();
    assert.equal(entries.length, MAX_ACTIVITY_ENTRIES);
    assert.equal(entries[0]?.time, 100);
    context.access.admit("s1");
    assert.equal(context.log.entries()[0]?.time, 101);
  });

  it("warns about a failed start read of the log and keeps recording", async (t) => {
    const fake = createFakeBrowser();
    const get = fake.browser.storage.session.get;
    fake.browser.storage.session.get = async () => {
      throw new Error("Unreadable");
    };
    const context = await setup(t, { fake });
    fake.browser.storage.session.get = get;
    await context.succeed(request("tabs_list"), {});
    await context.written();
    assert.deepEqual(context.warnings(), [
      { event: "activity_read_failed", error: "Error: Unreadable" },
    ]);
    assert.equal(context.calls().length, 1);
    assert.deepEqual(
      (await fake.browser.storage.session.get(null))[ACTIVITY_KEY],
      context.log.entries(),
    );
  });

  it("keeps nothing while a failed read leaves the setting unknown, and reads it again", async (t) => {
    const fake = createFakeBrowser();
    await fake.browser.storage.session.set({
      [ACTIVITY_KEY]: [{ time: 1, session: 4, kind: "start" }],
    });
    fake.failNextGet();
    const context = await setup(t, { fake });
    context.access.stop("s1");
    await context.written();
    assert.deepEqual(context.log.entries(), []);
    assert.deepEqual(await fake.browser.storage.session.get(null), {});
    fake.failNextGet();
    const get = t.mock.method(fake.browser.storage.local, "get");
    // Each call while the setting is unknown reads it again, and is not recorded.
    await context.succeed(request("tabs_list", {}, "s2"), {});
    await context.succeed(request("tabs_list", {}, "s2"), {});
    await context.succeed(request("tabs_list", {}, "s2"), {});
    await context.succeed(request("tabs_list", {}, "s2"), {});
    const failed = {
      event: "activity_setting_read_failed",
      error: "Error: Storage cannot be read",
    };
    assert.deepEqual(context.warnings(), [failed, failed]);
    assert.equal(context.calls().length, 2);
    assert.equal(get.mock.callCount(), 2);
  });

  it("reads the setting no more once a change told it", async (t) => {
    const fake = createFakeBrowser();
    fake.failNextGet();
    const context = await setup(t, { fake });
    const get = t.mock.method(fake.browser.storage.local, "get");
    await saveActivityLog(fake.browser, false);
    await saveActivityLog(fake.browser, true);
    await context.succeed(request("tabs_list"), {});
    assert.equal(get.mock.callCount(), 0);
    assert.equal(context.calls().length, 1);
  });

  it("reads the setting once at start, also for calls before that read settles", async (t) => {
    const fake = createFakeBrowser();
    const get = t.mock.method(fake.browser.storage.local, "get");
    const settings = holdGet(fake, "local");
    const context = await setup(t, { fake });
    await context.wrapped(request("tabs_list"), Promise.resolve({}));
    settings.release();
    await context.settle();
    await context.succeed(request("tabs_list"), {});
    assert.equal(get.mock.callCount(), 1);
    assert.equal(context.calls().length, 2);
  });

  it("reads an unknown setting again only once at a time", async (t) => {
    const fake = createFakeBrowser();
    fake.failNextGet();
    const context = await setup(t, { fake });
    const get = t.mock.method(fake.browser.storage.local, "get");
    const held = holdGet(fake, "local");
    void context.wrapped(request("tabs_list"), Promise.resolve({}));
    void context.wrapped(request("tabs_list"), Promise.resolve({}));
    assert.equal(get.mock.callCount(), 1);
    held.release();
    await context.settle();
    assert.equal(context.calls().length, 0);
    await context.succeed(request("tabs_list"), {});
    assert.equal(context.calls().length, 1);
  });
});

group("the setting", () => {
  it("records nothing while off at start, and removes the stored log", async (t) => {
    const fake = createFakeBrowser();
    await fake.browser.storage.session.set({
      [ACTIVITY_KEY]: [{ time: 1, session: 4, kind: "start" }],
    });
    await saveActivityLog(fake.browser, false);
    const context = await setup(t, { fake });
    await context.succeed(request("tabs_list"), {});
    context.access.stop("s1");
    await context.written();
    assert.deepEqual(context.log.entries(), []);
    assert.deepEqual(await fake.browser.storage.session.get(null), {});
  });

  it("clears memory and storage when switched off, also with a write under way", async (t) => {
    const context = await setup(t);
    await context.succeed(request("tabs_list"), {});
    const hold = holdSessionWrites(context.fake);
    const remove = t.mock.method(context.fake.browser.storage.session, "remove");
    context.timers.advance(WRITE_DELAY_MS);
    assert.equal(hold.calls(), 1);
    await saveActivityLog(context.fake.browser, false);
    assert.deepEqual(context.log.entries(), []);
    context.timers.advance(WRITE_DELAY_MS * 4);
    assert.equal(remove.mock.callCount(), 0);
    hold.release();
    await flush();
    context.timers.advance(WRITE_DELAY_MS);
    await flush();
    assert.equal(remove.mock.callCount(), 1);
    assert.deepEqual(await context.fake.browser.storage.session.get(null), {});
  });

  it("records again once switched on, and nothing a change of other keys does", async (t) => {
    const context = await setup(t);
    await saveActivityLog(context.fake.browser, false);
    await context.succeed(request("tabs_list"), {});
    await context.fake.browser.storage.local.set({ other: 1 });
    await context.succeed(request("tabs_list"), {});
    context.fake.emitStorageChanged("session");
    assert.deepEqual(context.log.entries(), []);
    await saveActivityLog(context.fake.browser, true);
    await context.succeed(request("tabs_list"), {});
    assert.deepEqual(
      context.calls().map((entry) => entry.tool),
      ["tabs_list"],
    );
  });

  it("drops a call that settles after the log was switched off", async (t) => {
    const context = await setup(t);
    const { promise, resolve } = Promise.withResolvers<unknown>();
    const pending = context.wrapped(request("tabs_list"), promise);
    await saveActivityLog(context.fake.browser, false);
    resolve({});
    await pending;
    await context.settle();
    await saveActivityLog(context.fake.browser, true);
    assert.deepEqual(context.log.entries(), []);
  });

  it("drops a call that settled before a clear or a switch off and on not yet recorded", async (t) => {
    for (const overtake of ["clear", "off and on"] as const) {
      const context = await setup(t);
      await context.wrapped(request("tabs_list"), Promise.resolve({}));
      if (overtake === "clear") {
        assert.equal(await clearFrom(context.fake, activityPage(context.fake)), true);
      } else {
        await saveActivityLog(context.fake.browser, false);
        await saveActivityLog(context.fake.browser, true);
      }
      await context.settle();
      await context.written();
      assert.deepEqual(context.log.entries(), [], overtake);
      assert.deepEqual(await context.fake.browser.storage.session.get(null), {}, overtake);
    }
  });

  it("records the end of a session that started while the log was off", async (t) => {
    const context = await setup(t, { admit: false });
    await saveActivityLog(context.fake.browser, false);
    context.access.admit("s1");
    await saveActivityLog(context.fake.browser, true);
    context.access.endSession("s1");
    assert.deepEqual(context.log.entries(), [{ time: 1_000, session: 1, kind: "end" }]);
  });

  it("follows a change that arrives before the start read of the setting settles", async (t) => {
    const fake = createFakeBrowser();
    await saveActivityLog(fake.browser, false);
    const settings = holdGet(fake, "local");
    const context = await setup(t, { fake });
    await saveActivityLog(fake.browser, true);
    settings.release();
    await flush();
    await context.succeed(request("tabs_list"), {});
    assert.equal(context.calls().length, 1);
  });

  it("discards a stored log that a clear or a switch off overtook", async (t) => {
    for (const overtake of ["clear", "off"] as const) {
      const fake = createFakeBrowser();
      await fake.browser.storage.session.set({
        [ACTIVITY_KEY]: [{ time: 1, session: 4, kind: "start" }],
      });
      const reads = holdGet(fake, "session");
      const context = await setup(t, { fake, admit: false });
      if (overtake === "clear") {
        assert.equal(await clearFrom(fake, activityPage(fake)), true);
      } else {
        await saveActivityLog(fake.browser, false);
        await saveActivityLog(fake.browser, true);
      }
      reads.release();
      await flush();
      context.timers.advance(WRITE_DELAY_MS);
      await flush();
      assert.deepEqual(context.log.entries(), [], overtake);
      assert.deepEqual(await fake.browser.storage.session.get(null), {}, overtake);
    }
  });
});

group("activity_clear", () => {
  it("clears the log for the Activity page only, also with a session filter", async (t) => {
    const context = await setup(t);
    const { fake } = context;
    const page = fake.browser.runtime.getURL(ACTIVITY_PAGE);
    const refused: MessageSender[] = [
      { id: FAKE_EXTENSION_ID, url: fake.browser.runtime.getURL("options.html") },
      { id: FAKE_EXTENSION_ID, url: `${page}x` },
      { id: FAKE_EXTENSION_ID, url: `${page}/x` },
      { id: FAKE_EXTENSION_ID, url: "https://a.example/activity.html" },
      { id: "other@example.org", url: page },
      { id: FAKE_EXTENSION_ID },
      { url: page },
    ];
    for (const sender of refused) {
      assert.equal(await clearFrom(fake, sender), undefined, JSON.stringify(sender));
    }
    assert.equal(context.log.entries().length, 1);
    assert.equal(fake.sendMessage({ type: "activity_other" }, activityPage(fake)), undefined);
    assert.equal(fake.sendMessage("activity_clear", activityPage(fake)), undefined);
    assert.equal(context.log.entries().length, 1);

    assert.equal(await clearFrom(fake, { id: FAKE_EXTENSION_ID, url: page }), true);
    assert.deepEqual(context.log.entries(), []);
    await context.succeed(request("tabs_list"), {});
    await context.written();
    assert.equal(
      await clearFrom(fake, { id: FAKE_EXTENSION_ID, url: `${page}?session=3#x` }),
      true,
    );
    await context.written();
    assert.deepEqual(context.log.entries(), []);
    assert.deepEqual(await fake.browser.storage.session.get(null), {});
  });
});

interface Clock {
  time: number;
}

/**
 * The log over a fake browser and a real SiteAccess, the clock at 1,000. Unless `admit` is false,
 * session s1 is admitted, as number 1.
 */
async function setup(t: TestContext, options: { fake?: FakeBrowser; admit?: boolean } = {}) {
  const fake = options.fake ?? createFakeBrowser();
  const warn = t.mock.method(console, "warn", () => {});
  const timers = createFakeTimers();
  const groups = createSessionGroups(fake.browser);
  const access = createSiteAccess({ browser: fake.browser, groups, sessions: new Map(), timers });
  const clock: Clock = { time: 1_000 };
  const log = createActivityLog({
    browser: fake.browser,
    access,
    groups,
    timers,
    now: () => clock.time,
  });
  await flush();
  if (options.admit !== false) access.admit("s1");

  function warnings(): unknown[] {
    return warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0])));
  }

  /** The handler as handleRequest is: it admits the session before it awaits. */
  function wrapped(sent: RequestMessage, answer: Promise<unknown>): Promise<unknown> {
    return log.wrap((received) => {
      access.admit(received.session);
      return answer;
    })(sent);
  }

  async function succeed(sent: RequestMessage, result: unknown): Promise<void> {
    await wrapped(sent, Promise.resolve(result));
    await settle();
  }

  async function reject(sent: RequestMessage, error: unknown): Promise<void> {
    await wrapped(sent, Promise.reject(error)).catch(() => {});
    await settle();
  }

  async function settle(): Promise<void> {
    await flush();
    timers.advance(0);
    await flush();
  }

  async function written(): Promise<void> {
    timers.advance(WRITE_DELAY_MS);
    await flush();
  }

  /** A tab in the session's group, showing `url`. */
  async function groupTab(url: string, session = "s1") {
    const tab = fake.openTab({ url });
    await groups.ensureGroup(session, tab);
    return tab;
  }

  function calls() {
    return log.entries().filter((entry) => entry.kind === "call");
  }

  return {
    fake,
    timers,
    groups,
    access,
    clock,
    log,
    warnings,
    wrapped,
    succeed,
    reject,
    settle,
    written,
    groupTab,
    calls,
  };
}

function request(
  method: MethodName,
  params: Record<string, unknown> = {},
  session = "s1",
): RequestMessage {
  return { type: "request", id: "r1", session, method, params };
}

function activityPage(fake: FakeBrowser): MessageSender {
  return { id: FAKE_EXTENSION_ID, url: fake.browser.runtime.getURL(ACTIVITY_PAGE) };
}

function clearFrom(fake: FakeBrowser, sender: MessageSender): Promise<unknown> | undefined {
  return fake.sendMessage({ type: "activity_clear" }, sender);
}

function connectPrompt(fake: FakeBrowser, tabId: number) {
  return fake.connectPage("approve", {
    id: FAKE_EXTENSION_ID,
    url: fake.tabs.get(tabId)?.url ?? "",
    tab: { id: tabId },
  });
}

/** Replaces `storage.session.set` with one that waits for each `release`. */
function holdSessionWrites(fake: FakeBrowser): { release(): void; calls(): number } {
  const set = fake.browser.storage.session.set;
  const waiting: (() => void)[] = [];
  let calls = 0;
  fake.browser.storage.session.set = async (items) => {
    calls += 1;
    await new Promise<void>((resolve) => waiting.push(resolve));
    return set(items);
  };
  return { release: () => waiting.shift()?.(), calls: () => calls };
}

/** Replaces the area's `get` with one that reads at once and answers at `release`. */
function holdGet(fake: FakeBrowser, area: "local" | "session"): { release(): void } {
  const held = Promise.withResolvers<void>();
  const storage = fake.browser.storage[area];
  const get = storage.get;
  storage.get = async (keys) => {
    const items = await get(keys);
    await held.promise;
    return items;
  };
  return { release: () => held.resolve() };
}
