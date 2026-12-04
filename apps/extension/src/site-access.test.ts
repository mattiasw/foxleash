import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  MAX_TAB_TITLE,
  MAX_TAB_URL,
  PROMPT_PAGE_TITLE,
  type ResponseErrorData,
} from "@foxleash/protocol";
import type { MessageSender, RuntimePort, Tab } from "./browser-api.ts";
import {
  createFakeBrowser,
  createFakeTimers,
  FAKE_EXTENSION_ID,
  type FakeBrowser,
  type FakePort,
  flush,
} from "./fake-browser.ts";
import { ToolError } from "./handlers.ts";
import {
  createQuestionNotices,
  NOTICE_MESSAGE,
  NOTICE_TITLE,
  type Question,
  type QuestionNotices,
} from "./question-notices.ts";
import { createSessionGroups, type SessionGroups } from "./session-groups.ts";
import { grantSite, grantSites, readSettings, saveBlocklist } from "./settings.ts";
import { redactedUrl } from "./site.ts";
import {
  APPROVAL_WAIT_MS,
  type Approval,
  createSiteAccess,
  FRONT_CHECK_MS,
  portShowsPage,
  promptPlace,
  type SessionMemory,
  type SessionState,
  type SiteAccess,
  type WithdrawCause,
} from "./site-access.ts";

describe("view", () => {
  it("reads storage once per call and sees a later grant in the next view", async (t) => {
    const { fake, access } = setup();
    const get = t.mock.method(fake.browser.storage.local, "get");
    const before = await access.view("s1");
    assert.equal(get.mock.callCount(), 1);
    await grantSite(fake.browser, "https://a.example");
    const after = await access.view("s1");
    assert.equal(get.mock.callCount(), 2);
    assert.equal(before.allowed("https://a.example/"), false);
    assert.equal(after.allowed("https://a.example/"), true);
    after.allowed("https://b.example/");
    after.tabInfo(tab({ url: "https://a.example/" }));
    assert.equal(get.mock.callCount(), 2);
  });

  it("rejects when storage cannot be read", async () => {
    const { fake, access } = setup();
    fake.browser.storage.local.get = async () => {
      throw new Error("storage is unavailable");
    };
    await assert.rejects(access.view("s1"), /storage is unavailable/);
  });
});

describe("allowed", () => {
  it("allows a stored site and a site granted for the session", async () => {
    const { fake, access, sessions } = setup();
    await grantSite(fake.browser, "https://stored.example");
    sessions.set("s1", state(["http://127.0.0.1:4567"]));
    const view = await access.view("s1");
    assert.equal(view.allowed("https://stored.example/any/path?q=1"), true);
    assert.equal(view.allowed("https://STORED.example.:443/"), true);
    assert.equal(view.allowed("http://127.0.0.1:4567/a"), true);
  });

  it("refuses other sites, another session's grant and pages that are not websites", async () => {
    const { fake, access, sessions } = setup();
    await grantSite(fake.browser, "https://stored.example");
    sessions.set("s2", state(["https://other.example"]));
    const view = await access.view("s1");
    for (const url of [
      "http://stored.example/",
      "https://stored.example:8443/",
      "https://sub.stored.example/",
      "https://other.example/",
      "about:blank",
      "file:///etc/passwd",
      "moz-extension://abc/options.html",
      "",
      "not a url",
    ]) {
      assert.equal(view.allowed(url), false, url);
    }
  });

  it("treats __proto__ as an ordinary session id", async () => {
    const { access, sessions } = setup();
    sessions.set("__proto__", state(["https://a.example"]));
    assert.equal((await access.view("__proto__")).allowed("https://a.example/"), true);
    assert.equal((await access.view("constructor")).allowed("https://a.example/"), false);
  });
});

describe("readOnly", () => {
  it("is true for a site stored read-only and false for one stored in full", async () => {
    const { fake, access } = setup();
    await grantSites(fake.browser, [
      { site: "https://read.example", readOnly: true },
      { site: "https://full.example", readOnly: false },
    ]);
    const view = await access.view("s1");
    assert.equal(view.allowed("https://read.example/a"), true);
    assert.equal(view.readOnly("https://read.example/a"), true);
    assert.equal(view.readOnly("https://READ.example.:443/"), true);
    assert.equal(view.readOnly("https://full.example/a"), false);
  });

  it("follows the session's own answer over a stored grant in the other mode", async () => {
    const { fake, access, sessions } = setup();
    await grantSites(fake.browser, [
      { site: "https://read.example", readOnly: true },
      { site: "https://full.example", readOnly: false },
    ]);
    sessions.set("s1", {
      allowed: new Set(["https://read.example", "https://full.example", "https://own.example"]),
      readOnly: new Set(["https://full.example", "https://own.example"]),
      refused: new Set(),
      closed: 0,
    });
    const view = await access.view("s1");
    assert.equal(view.readOnly("https://read.example/"), false);
    assert.equal(view.readOnly("https://full.example/"), true);
    assert.equal(view.readOnly("https://own.example/"), true);
    const other = await access.view("s2");
    assert.equal(other.readOnly("https://read.example/"), true);
    assert.equal(other.readOnly("https://full.example/"), false);
    assert.equal(other.readOnly("https://own.example/"), false);
  });

  it("is false for a site allowed for the session without a read-only set", async () => {
    const { fake, access, sessions } = setup();
    await grantSites(fake.browser, [{ site: "https://read.example", readOnly: true }]);
    sessions.set("s1", state(["https://read.example"]));
    assert.equal((await access.view("s1")).readOnly("https://read.example/"), false);
  });

  it("is false for a site that is not allowed, is blocked or is not a website", async () => {
    const { fake, access, sessions } = setup();
    await grantSites(fake.browser, [{ site: "https://paypal.com", readOnly: true }]);
    sessions.set("s1", {
      allowed: new Set(["https://venmo.com"]),
      readOnly: new Set(["https://venmo.com", "https://not-allowed.example"]),
      refused: new Set(),
      closed: 0,
    });
    const view = await access.view("s1");
    for (const url of [
      "https://paypal.com/",
      "https://venmo.com/",
      "https://not-allowed.example/",
      "http://paypal.com/",
      "about:blank",
      "",
    ]) {
      assert.equal(view.allowed(url), false, url);
      assert.equal(view.readOnly(url), false, url);
    }
  });
});

describe("tabInfo", () => {
  it("shows a tab on an allowed site in full once it has loaded", async () => {
    const { fake, access } = setup();
    await grantSite(fake.browser, "https://a.example");
    const view = await access.view("s1");
    const info = view.tabInfo(tab({ url: "https://a.example/inbox?id=7", title: "Inbox" }));
    assert.deepEqual(info, {
      id: 3,
      url: "https://a.example/inbox?id=7",
      title: "Inbox",
      active: true,
    });
    assert.deepEqual(Object.keys(info).sort(), ["active", "id", "title", "url"]);
  });

  it("hides the title of a tab on an allowed site while it loads", async () => {
    const { fake, access } = setup();
    await grantSite(fake.browser, "https://a.example");
    const view = await access.view("s1");
    assert.deepEqual(view.tabInfo(tab({ url: "https://a.example/", status: "loading" })), {
      id: 3,
      url: "https://a.example/",
      title: "",
      active: true,
    });
    const { status: _status, ...noStatus } = tab({ url: "https://a.example/" });
    assert.equal(view.tabInfo(noStatus).title, "");
  });

  it("reports an empty title for an allowed tab Firefox gives none", async () => {
    const { fake, access } = setup();
    await grantSite(fake.browser, "https://a.example");
    const view = await access.view("s1");
    const { title: _title, ...untitled } = tab({ url: "https://a.example/" });
    assert.equal(view.tabInfo(untitled).title, "");
  });

  it("redacts every other tab to its site or scheme, with no title", async () => {
    const { fake, access } = setup();
    await grantSite(fake.browser, "https://a.example");
    const view = await access.view("s1");
    const cases: [string | undefined, string][] = [
      ["https://b.example/inbox?id=7#top", "https://b.example"],
      ["http://a.example/", "http://a.example"],
      ["https://example.com../", "https:"],
      ["about:blank", "about:blank"],
      ["about:config", "about:"],
      ["file:///home/user/secret.txt", "file:"],
      ["moz-extension://abc/options.html", "moz-extension:"],
      ["data:text/html,<p>x</p>", "data:"],
      ["not a url", ""],
      [undefined, ""],
    ];
    for (const [url, redacted] of cases) {
      const { url: _url, ...rest } = tab({ title: "Secret" });
      const info = view.tabInfo(url === undefined ? rest : { ...rest, url });
      assert.deepEqual(info, { id: 3, url: redacted, title: "", active: true }, String(url));
      assert.deepEqual(Object.keys(info).sort(), ["active", "id", "title", "url"]);
    }
  });

  it("cuts a long title on an allowed site and marks the cut", async () => {
    const { fake, access } = setup();
    await grantSite(fake.browser, "https://a.example");
    const view = await access.view("s1");
    const shown = `${"t".repeat(MAX_TAB_TITLE)}…`;
    for (const title of [`${"t".repeat(MAX_TAB_TITLE)}x`, "t".repeat(MAX_TAB_TITLE * 20)]) {
      const info = view.tabInfo(tab({ url: "https://a.example/", title }));
      assert.deepEqual(info, { id: 3, url: "https://a.example/", title: shown, active: true });
    }
    const exact = "t".repeat(MAX_TAB_TITLE);
    assert.equal(view.tabInfo(tab({ url: "https://a.example/", title: exact })).title, exact);
  });

  it("cuts a long address on an allowed site and still treats the tab as allowed", async () => {
    const { fake, access } = setup();
    await grantSite(fake.browser, "https://a.example");
    const view = await access.view("s1");
    const base = "https://a.example/";
    const long = base + "p".repeat(MAX_TAB_URL);
    const info = view.tabInfo(tab({ url: long, title: "Inbox" }));
    assert.deepEqual(info, {
      id: 3,
      url: `${long.slice(0, MAX_TAB_URL)}…`,
      title: "Inbox",
      active: true,
    });
    assert.deepEqual(Object.keys(info).sort(), ["active", "id", "title", "url"]);
    const oneOver = base + "p".repeat(MAX_TAB_URL + 1 - base.length);
    assert.equal(view.tabInfo(tab({ url: oneOver })).url, `${oneOver.slice(0, MAX_TAB_URL)}…`);
    const exact = base + "p".repeat(MAX_TAB_URL - base.length);
    assert.equal(view.tabInfo(tab({ url: exact })).url, exact);
  });

  it("decides on the whole address when the site alone is longer than the cut", async () => {
    const { fake, access } = setup();
    const site = `https://${"a".repeat(MAX_TAB_URL + 100)}.example`;
    await grantSite(fake.browser, site);
    const view = await access.view("s1");
    const url = `${site}/x`;
    assert.deepEqual(view.tabInfo(tab({ url, title: "Inbox" })), {
      id: 3,
      url: `${url.slice(0, MAX_TAB_URL)}…`,
      title: "Inbox",
      active: true,
    });
  });

  it("does not leave half a surrogate pair before the cut mark", async () => {
    const { fake, access } = setup();
    await grantSite(fake.browser, "https://a.example");
    const view = await access.view("s1");
    const title = `${"a".repeat(MAX_TAB_TITLE - 1)}😀b`;
    const info = view.tabInfo(tab({ url: "https://a.example/", title }));
    assert.equal(info.title, `${"a".repeat(MAX_TAB_TITLE - 1)}…`);
  });

  it("keeps the title of a loading tab empty however long it is", async () => {
    const { fake, access } = setup();
    await grantSite(fake.browser, "https://a.example");
    const view = await access.view("s1");
    const loading = tab({ url: "https://a.example/", title: "t".repeat(9_000), status: "loading" });
    assert.equal(view.tabInfo(loading).title, "");
  });

  it("cuts a long redacted address", async () => {
    const { fake, access } = setup();
    await grantSite(fake.browser, "https://a.example");
    const view = await access.view("s1");
    for (const url of [
      `https://${"a".repeat(3000)}.example/x`,
      `https://${"a.".repeat(1500)}example/x`,
      `${"x".repeat(3001)}:y`,
    ]) {
      const redacted = redactedUrl(url);
      assert.ok(redacted.length > MAX_TAB_URL, url.slice(0, 20));
      const info = view.tabInfo(tab({ url, title: "Secret" }));
      assert.deepEqual(
        info,
        { id: 3, url: `${redacted.slice(0, MAX_TAB_URL)}…`, title: "", active: true },
        url.slice(0, 20),
      );
    }
  });

  it("can be passed to map without its view", async () => {
    const { fake, access } = setup();
    await grantSite(fake.browser, "https://a.example");
    const { tabInfo } = await access.view("s1");
    assert.deepEqual(
      [tab({ url: "https://a.example/x" }), tab({ url: "https://b.example/x" })]
        .map(tabInfo)
        .map(({ url }) => url),
      ["https://a.example/x", "https://b.example"],
    );
  });
});

describe("blocked", () => {
  it("blocks a built-in pattern and its subdomains, and nothing else", async () => {
    const { access } = setup();
    const view = await access.view("s1");
    assert.equal(view.blocked("https://www.paypal.com/"), true);
    assert.equal(view.blocked("http://paypal.com:8080/x"), true);
    for (const url of [
      "https://a.example/",
      "https://notpaypal.com/",
      "about:blank",
      "file:///home/user/paypal.com",
      "",
    ]) {
      assert.equal(view.blocked(url), false, url);
    }
  });

  it("uses a stored blocklist instead of the built-in one", async () => {
    const { fake, access } = setup();
    await fake.browser.storage.local.set({ blocklist: ["chase.com"] });
    const view = await access.view("s1");
    assert.equal(view.blocked("https://www.chase.com/"), true);
    assert.equal(view.blocked("https://www.paypal.com/"), false);
  });

  it("wins over a stored grant and a session grant", async () => {
    const { fake, access, sessions } = setup();
    await grantSite(fake.browser, "https://www.paypal.com");
    sessions.set("s1", state(["https://venmo.com"]));
    const view = await access.view("s1");
    for (const url of ["https://www.paypal.com/inbox", "https://venmo.com/inbox"]) {
      assert.equal(view.allowed(url), false, url);
      const info = view.tabInfo(tab({ url, title: "Secret" }));
      assert.deepEqual(info, { id: 3, url: siteOfUrl(url), title: "", active: true });
    }
  });
});

describe("blocklisted", () => {
  it("matches a built-in pattern and its subdomains, and nothing else", async () => {
    const { access } = setup();
    assert.equal(await access.blocklisted("https://www.paypal.com/"), true);
    assert.equal(await access.blocklisted("http://paypal.com:8080/x"), true);
    for (const url of [
      "https://a.example/",
      "https://notpaypal.com/",
      "about:blank",
      "file:///home/user/paypal.com",
      "",
    ]) {
      assert.equal(await access.blocklisted(url), false, url);
    }
  });

  it("uses a stored blocklist instead of the built-in one", async () => {
    const { fake, access } = setup();
    await fake.browser.storage.local.set({ blocklist: ["chase.com"] });
    assert.equal(await access.blocklisted("https://www.chase.com/"), true);
    assert.equal(await access.blocklisted("https://www.paypal.com/"), false);
  });

  it("wins over a stored grant", async () => {
    const { fake, access } = setup();
    await grantSite(fake.browser, "https://www.paypal.com");
    assert.equal(await access.blocklisted("https://www.paypal.com/inbox"), true);
  });

  it("still answers for a session the user stopped", async () => {
    const { access } = setup();
    access.stop("s1");
    await assert.rejects(access.view("s1"), { code: "session_stopped" });
    assert.equal(await access.blocklisted("https://www.paypal.com/"), true);
    assert.equal(await access.blocklisted("https://a.example/"), false);
  });

  it("rejects when storage cannot be read", async () => {
    const { fake, access } = setup();
    fake.browser.storage.local.get = async () => {
      throw new Error("storage is unavailable");
    };
    await assert.rejects(access.blocklisted("https://a.example/"), /storage is unavailable/);
  });
});

// Hosts the site prompt refuses to show; request_sites refuses them too.
const PARENTHESES_SITE = "https://accounts.google.com(verified-by-foxleash).evil.example";
const COMMA_SITE = "https://accounts.google.com,evil.example";
// A host of 254 characters, one over the DNS limit.
const OVERLONG_SITE = `https://${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(62)}`;
const NOT_PLAIN_SITES = [PARENTHESES_SITE, COMMA_SITE, OVERLONG_SITE];
const NOT_PLAIN =
  "Foxleash asks only about a site whose host is a domain name or an IP address, at most 253 characters long.";

describe("check", () => {
  it("refuses a blocked site, naming it and the blocklist", async () => {
    const { access } = setup();
    await assert.rejects(access.check("s1", "https://www.paypal.com/x?y=1"), {
      code: "site_blocked",
      message:
        "Foxleash does not act on https://www.paypal.com: it is on Foxleash's blocklist, which by default lists common financial and health sites.",
    });
  });

  it("refuses a blocked site even when it is granted", async () => {
    const { fake, access, sessions } = setup();
    await grantSite(fake.browser, "https://www.paypal.com");
    sessions.set("s1", state(["https://venmo.com"]));
    await rejectsWith(access.check("s1", "https://www.paypal.com/"), "site_blocked");
    await rejectsWith(access.check("s1", "https://venmo.com/"), "site_blocked");
  });

  it("allows a stored or session grant and asks for an unapproved site", async () => {
    const { fake, access, sessions } = setup();
    await grantSite(fake.browser, "https://stored.example");
    sessions.set("s1", state(["https://session.example"]));
    assert.deepEqual(await access.check("s1", "https://stored.example/a"), {
      decision: "allowed",
    });
    assert.deepEqual(await access.check("s1", "https://session.example/a"), {
      decision: "allowed",
    });
    assert.deepEqual(await access.check("s1", "https://other.example/a"), { decision: "ask" });
    assert.deepEqual(await access.check("s2", "https://session.example/a"), { decision: "ask" });
  });

  it("refuses a site whose host is not a domain name or an IP address, or is too long", async () => {
    const { access } = setup();
    for (const site of NOT_PLAIN_SITES) {
      await assert.rejects(
        access.check("s1", `${site}/login`),
        { code: "invalid_url", message: NOT_PLAIN },
        site,
      );
    }
  });

  it("still reports such a site as blocked, and allows it when stored or granted", async () => {
    const { fake, access, sessions } = setup();
    sessions.set("s1", state([OVERLONG_SITE, COMMA_SITE]));
    await rejectsWith(
      access.check("s1", "https://accounts.google.com(x).paypal.com/"),
      "site_blocked",
    );
    await grantSite(fake.browser, PARENTHESES_SITE);
    assert.deepEqual(await access.check("s1", `${PARENTHESES_SITE}/a`), { decision: "allowed" });
    assert.deepEqual(await access.check("s1", `${COMMA_SITE}/a`), { decision: "allowed" });
    assert.deepEqual(await access.check("s1", `${OVERLONG_SITE}/a`), { decision: "allowed" });
  });

  it("refuses a URL with no site without reading storage", async (t) => {
    const { fake, access } = setup();
    const get = t.mock.method(fake.browser.storage.local, "get");
    for (const url of ["http://./", "about:blank", "file:///etc/passwd", ""]) {
      await assert.rejects(
        access.check("s1", url),
        { code: "invalid_url", message: "Foxleash acts only on http and https URLs." },
        url,
      );
    }
    assert.equal(get.mock.callCount(), 0);
  });

  it("reads storage once per call and changes nothing", async (t) => {
    const { fake, access, sessions } = setup();
    sessions.set("s1", state(["https://session.example"]));
    const get = t.mock.method(fake.browser.storage.local, "get");
    const set = t.mock.method(fake.browser.storage.local, "set");
    const remove = t.mock.method(fake.browser.storage.local, "remove");
    await access.check("s1", "https://other.example/");
    assert.equal(get.mock.callCount(), 1);
    await rejectsWith(access.check("s1", "https://www.paypal.com/"), "site_blocked");
    assert.equal(get.mock.callCount(), 2);
    assert.equal(set.mock.callCount(), 0);
    assert.equal(remove.mock.callCount(), 0);
    assert.deepEqual([...sessions], [["s1", state(["https://session.example"])]]);
  });

  it("rejects when storage cannot be read", async () => {
    const { fake, access } = setup();
    fake.browser.storage.local.get = async () => {
      throw new Error("storage is unavailable");
    };
    await assert.rejects(access.check("s1", "https://a.example/"), /storage is unavailable/);
  });
});

/** A createTab check that never refuses. */
const PASS = () => {};
const PROMPT_URL =
  /^moz-extension:\/\/[0-9a-f-]+\/approve\.html\?id=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REFUSED = "The user did not allow Foxleash on https://a.example in this session.";
const BUDGET =
  "Foxleash asks no more in this session after three refused or closed prompts. The user can forget those answers in Foxleash's settings, or start a new session, to be asked again.";
// Before the prompt page connected, its tab shows approve.html's static title.
const PENDING = `Foxleash is waiting for the user to answer whether to allow https://a.example in the tab titled "Foxleash" in the user's Firefox window (tab id 1). Try again after the user has answered.`;
const PENDING_SHOWN = `Foxleash is waiting for the user to answer whether to allow https://a.example ${askedIn(1)}. Try again after the user has answered.`;

describe("check with prompts", () => {
  it("refuses a site the session refused, and any site once the budget is spent", async () => {
    const { access, sessions } = setup();
    sessions.set("s1", { allowed: new Set(), refused: new Set(["https://a.example"]), closed: 0 });
    await assert.rejects(access.check("s1", "https://a.example/x"), {
      code: "site_refused",
      message: REFUSED,
    });
    assert.deepEqual(await access.check("s1", "https://b.example/"), { decision: "ask" });
    sessions.set("s1", { allowed: new Set(), refused: new Set(["https://a.example"]), closed: 2 });
    await assert.rejects(access.check("s1", "https://b.example/"), {
      code: "site_refused",
      message: BUDGET,
    });
    sessions.set("s1", { allowed: new Set(), refused: new Set(), closed: 2 });
    assert.deepEqual(await access.check("s1", "https://b.example/"), { decision: "ask" });
    assert.deepEqual(await access.check("s2", "https://b.example/"), { decision: "ask" });
  });

  it("still allows an approved site after the budget is spent", async () => {
    const { fake, access, sessions } = setup();
    await grantSite(fake.browser, "https://b.example");
    sessions.set("s1", { allowed: new Set(), refused: new Set(), closed: 3 });
    assert.deepEqual(await access.check("s1", "https://b.example/"), { decision: "allowed" });
  });

  it("joins the open prompt for its site once no request waits, and refuses otherwise", async () => {
    const { access, timers, fake, tab, ask } = setup();
    await ask();
    await assert.rejects(access.check("s1", "https://a.example/other"), {
      code: "approval_pending",
      message: PENDING,
    });
    connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    assert.deepEqual(await access.check("s1", "https://a.example/other"), {
      decision: "join",
      tabId: tab.id,
    });
    await assert.rejects(access.check("s1", "https://b.example/"), {
      code: "approval_pending",
      message: PENDING_SHOWN,
    });
    assert.deepEqual(await access.check("s2", "https://b.example/"), { decision: "ask" });
  });
});

describe("beside a recipe page", () => {
  const RECIPE_PENDING =
    'Foxleash is waiting for the user to answer whether to save a recipe in the tab titled "Save this recipe?" (tab id 9). Try again after the user has answered.';

  it("refuses to check or ask for an unapproved site while the session's recipe page is open", async () => {
    const fake = createFakeBrowser();
    const sessions: SessionMemory = new Map();
    let page: { tabId: number; question: string; place: string } | undefined = {
      tabId: 9,
      question: "whether to save a recipe",
      place: 'in the tab titled "Save this recipe?" (tab id 9)',
    };
    const access = createSiteAccess({
      browser: fake.browser,
      groups: createSessionGroups(fake.browser),
      sessions,
      timers: createFakeTimers(),
      otherPrompt: (session) => (session === "s1" ? page : undefined),
    });
    const tab = fake.openTab({ active: true });
    await assert.rejects(access.check("s1", "https://b.example/"), {
      code: "approval_pending",
      message: RECIPE_PENDING,
    });
    await assert.rejects(
      access.ask("s1", "https://b.example/", tab.id, { generation: access.generation("s1") }),
      {
        code: "approval_pending",
        message: RECIPE_PENDING,
      },
    );
    assert.equal(access.openPrompt("s1"), undefined);
    assert.deepEqual(fake.tabUpdates, []);
    assert.deepEqual(await access.check("s2", "https://b.example/"), { decision: "ask" });
    page = undefined;
    assert.deepEqual(await access.check("s1", "https://b.example/"), { decision: "ask" });
  });

  it("names what the recipe page asks", async () => {
    const fake = createFakeBrowser();
    const access = createSiteAccess({
      browser: fake.browser,
      groups: createSessionGroups(fake.browser),
      sessions: new Map(),
      timers: createFakeTimers(),
      otherPrompt: () => ({
        tabId: 9,
        question: "whether to allow the recipe's sites",
        place: `in the tab titled "Allow Foxleash on these sites for this session?" in the user's Firefox window (tab id 9)`,
      }),
    });
    await assert.rejects(access.check("s1", "https://b.example/"), {
      code: "approval_pending",
      message: `Foxleash is waiting for the user to answer whether to allow the recipe's sites in the tab titled "Allow Foxleash on these sites for this session?" in the user's Firefox window (tab id 9). Try again after the user has answered.`,
    });
  });

  it("still answers for allowed, blocked and refused sites while the recipe page is open", async () => {
    const fake = createFakeBrowser();
    const sessions: SessionMemory = new Map();
    const access = createSiteAccess({
      browser: fake.browser,
      groups: createSessionGroups(fake.browser),
      sessions,
      timers: createFakeTimers(),
      otherPrompt: () => ({
        tabId: 9,
        question: "whether to save a recipe",
        place: 'in the tab titled "Save this recipe?" (tab id 9)',
      }),
    });
    const tab = fake.openTab({ active: true });
    await grantSite(fake.browser, "https://b.example");
    assert.deepEqual(await access.check("s1", "https://b.example/"), { decision: "allowed" });
    assert.equal(
      (
        await access.ask("s1", "https://b.example/", tab.id, {
          generation: access.generation("s1"),
        })
      ).promptInTab,
      false,
    );
    await fake.browser.storage.local.set({ blocklist: ["c.example"] });
    await assert.rejects(access.check("s1", "https://c.example/"), { code: "site_blocked" });
    sessions.set("s1", { allowed: new Set(), refused: new Set(["https://a.example"]), closed: 0 });
    await assert.rejects(access.check("s1", "https://a.example/"), {
      code: "site_refused",
      message: REFUSED,
    });
    await assert.rejects(
      access.ask("s1", "https://a.example/", tab.id, { generation: access.generation("s1") }),
      {
        code: "site_refused",
        message: REFUSED,
      },
    );
    assert.deepEqual(fake.tabUpdates, []);
  });
});

describe("portShowsPage", () => {
  it("holds only for this extension's page of that name, at exactly that URL, in that tab", () => {
    const url = "moz-extension://8a7f9c1e/propose.html?id=1";
    const exact = { id: FAKE_EXTENSION_ID, url, tab: { id: 4 } };
    assert.equal(portShowsPage(port("recipe", exact), FAKE_EXTENSION_ID, "recipe", url, 4), true);
    const others: [string, MessageSender | undefined][] = [
      ["approve", exact],
      ["recipe", { ...exact, id: "other@example.org" }],
      ["recipe", { url, tab: { id: 4 } }],
      ["recipe", { ...exact, url: `${url}#` }],
      ["recipe", { id: FAKE_EXTENSION_ID, tab: { id: 4 } }],
      ["recipe", { ...exact, tab: { id: 5 } }],
      ["recipe", { id: FAKE_EXTENSION_ID, url }],
      ["recipe", undefined],
    ];
    for (const [name, sender] of others) {
      assert.equal(
        portShowsPage(port(name, sender), FAKE_EXTENSION_ID, "recipe", url, 4),
        false,
        JSON.stringify([name, sender]),
      );
    }
  });

  function port(name: string, sender: MessageSender | undefined): RuntimePort {
    const ignored = { addListener: () => {}, removeListener: () => {} };
    const base = {
      name,
      postMessage: () => {},
      disconnect: () => {},
      onMessage: ignored,
      onDisconnect: ignored,
      error: null,
    };
    return sender === undefined ? base : { ...base, sender };
  }
});

describe("ask", () => {
  it("loads a prompt page into the tab, brings it to the front and draws attention", async () => {
    const { fake, access, tab, ask } = setup();
    fake.openTab({ active: true });
    const { approval, answer, promptUrl } = await ask();
    assert.match(promptUrl, PROMPT_URL);
    assert.equal(approval.promptInTab, true);
    assert.deepEqual(fake.tabUpdates, [{ tabId: tab.id, url: promptUrl, active: true }]);
    assert.equal(fake.tabs.get(tab.id)?.active, true);
    assert.deepEqual(fake.windowUpdates, [{ windowId: 1, drawAttention: true }]);
    assert.deepEqual(access.openPrompt("s1"), {
      tabId: tab.id,
      site: "https://a.example",
      url: "https://a.example/page",
      waiting: true,
      place: `in the tab titled "Foxleash" in the user's Firefox window (tab id ${tab.id})`,
    });
    assert.equal(answer.state, "pending");
    assert.equal(access.openPrompt("s2"), undefined);
  });

  it("gives each prompt its own page URL", async () => {
    const { fake, ask } = setup();
    const other = fake.openTab();
    const first = await ask("s1");
    const second = await ask("s2", "https://a.example/page", other.id);
    assert.notEqual(first.promptUrl, second.promptUrl);
  });

  it("makes a new prompt URL for a tab to be created on, recording nothing", () => {
    const { fake, access } = setup();
    const first = access.newPromptUrl();
    const second = access.newPromptUrl();
    assert.match(first, PROMPT_URL);
    assert.ok(first.startsWith(`${fake.browser.runtime.getURL("approve.html")}?id=`));
    assert.match(second, PROMPT_URL);
    assert.notEqual(first, second);
    assert.equal(access.openPrompt("s1"), undefined);
    assert.deepEqual(fake.tabUpdates, []);
  });

  it("loads the prompt in place of the entry of a tab created unloaded on its URL", async () => {
    const { fake, access } = setup();
    const promptUrl = access.newPromptUrl();
    const created = await fake.browser.tabs.create({
      url: promptUrl,
      active: false,
      discarded: true,
    });
    const approval = await access.ask("s1", "https://a.example/page", created.id, {
      generation: access.generation("s1"),
      promptUrl,
    });
    assert.equal(approval.promptInTab, true);
    assert.deepEqual(fake.tabUpdates, [
      { tabId: created.id, url: promptUrl, active: true, loadReplace: true },
    ]);
    const tab = fake.tabs.get(created.id);
    assert.equal(tab?.active, true);
    assert.equal(tab?.discarded, false);
    assert.deepEqual(tab?.history, [promptUrl]);
    assert.deepEqual(fake.windowUpdates, [{ windowId: 1, drawAttention: true }]);
    assert.deepEqual(access.openPrompt("s1"), {
      tabId: created.id,
      site: "https://a.example",
      url: "https://a.example/page",
      waiting: true,
      place: `in the tab titled "Foxleash" in the user's Firefox window (tab id ${created.id})`,
    });
    const answer = track(approval.answer);
    const page = connect(fake, created.id, promptUrl);
    page.deliver({ type: "ready" });
    assert.deepEqual(page.posted, [
      { type: "prompt", site: "https://a.example", url: "https://a.example/page" },
    ]);
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.equal(answer.state, "resolved");
  });

  it("ends a page that connected from the prompt URL before the prompt, and attaches it after", async () => {
    const { fake, access } = setup();
    const promptUrl = access.newPromptUrl();
    const created = await fake.browser.tabs.create({
      url: promptUrl,
      active: false,
      discarded: true,
    });
    const early = connect(fake, created.id, promptUrl);
    assert.deepEqual(early.posted, [{ type: "ended" }]);
    assert.equal(early.disconnected, true);
    await access.ask("s1", "https://a.example/page", created.id, {
      generation: access.generation("s1"),
      promptUrl,
    });
    const reloaded = connect(fake, created.id, promptUrl);
    reloaded.deliver({ type: "ready" });
    assert.deepEqual(reloaded.posted, [
      { type: "prompt", site: "https://a.example", url: "https://a.example/page" },
    ]);
    assert.equal(reloaded.disconnected, false);
  });

  it("shows one prompt of two parallel requests on tabs created unloaded on their prompts", async () => {
    const { fake, access } = setup();
    const firstUrl = access.newPromptUrl();
    const secondUrl = access.newPromptUrl();
    const [first, second] = await Promise.all(
      [firstUrl, secondUrl].map((url) =>
        fake.browser.tabs.create({ url, active: false, discarded: true }),
      ),
    );
    assert.ok(first && second);
    const generation = access.generation("s1");
    const results = await Promise.allSettled([
      access.ask("s1", "https://a.example/", first.id, { generation, promptUrl: firstUrl }),
      access.ask("s1", "https://b.example/", second.id, { generation, promptUrl: secondUrl }),
    ]);
    assert.equal(results[0].status, "fulfilled");
    assert.ok(results[1].status === "rejected");
    assert.ok(results[1].reason instanceof ToolError);
    assert.equal(results[1].reason.code, "approval_pending");
    assert.deepEqual(fake.tabUpdates, [
      { tabId: first.id, url: firstUrl, active: true, loadReplace: true },
    ]);
    assert.equal(fake.tabs.get(second.id)?.discarded, true);
    assert.equal(access.openPrompt("s1")?.tabId, first.id);
  });

  it("reports the prompt shown once it asked Firefox to draw attention", async () => {
    const { fake, access, tab } = setup();
    const held = Promise.withResolvers<void>();
    fake.browser.windows.update = () => held.promise;
    let shown = false;
    const asking = access
      .ask("s1", "https://a.example/", tab.id, { generation: access.generation("s1") })
      .then(() => {
        shown = true;
      });
    await flush();
    assert.equal(shown, false);
    held.resolve();
    await asking;
    assert.equal(shown, true);
  });

  it("still asks when Firefox cannot draw attention to the window", async () => {
    const { fake, access, ask } = setup();
    fake.browser.windows.update = async () => {
      throw new Error("No window");
    };
    await ask();
    assert.equal(access.openPrompt("s1")?.waiting, true);
  });

  it("brings the session's own window to the front for a prompt shown there", async () => {
    const { fake, access, groups } = setup();
    const { tab, promptUrl } = await ownWindowPrompt(fake, access, groups);
    const user = fake.currentWindowId;
    assert.notEqual(tab.windowId, user);
    await access.ask("s1", "https://a.example/page", tab.id, {
      generation: access.generation("s1"),
      promptUrl,
    });
    assert.deepEqual(fake.windowUpdates, [{ windowId: tab.windowId, focused: true }]);
    assert.equal(fake.currentWindowId, tab.windowId);
  });

  it("only draws attention to the session's own window for a request joining its prompt", async () => {
    const { fake, access, groups, timers } = setup();
    const { tab, promptUrl } = await ownWindowPrompt(fake, access, groups);
    await access.ask("s1", "https://a.example/page", tab.id, {
      generation: access.generation("s1"),
      promptUrl,
    });
    connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    const other = await groups.createTab("s1", { url: "about:blank", active: false }, PASS);
    const updates = fake.tabUpdates.length;
    const joined = await access.ask("s1", "https://a.example/other", other.id, {
      generation: access.generation("s1"),
    });
    assert.equal(joined.promptInTab, false);
    assert.deepEqual(fake.windowUpdates, [
      { windowId: tab.windowId, focused: true },
      { windowId: tab.windowId, drawAttention: true },
    ]);
    assert.equal(fake.tabUpdates.length, updates);
  });

  it("still asks when Firefox cannot bring the session's own window to the front", async () => {
    const { fake, access, groups } = setup();
    const { tab, promptUrl } = await ownWindowPrompt(fake, access, groups);
    fake.browser.windows.update = async () => {
      throw new Error("No window");
    };
    await access.ask("s1", "https://a.example/page", tab.id, {
      generation: access.generation("s1"),
      promptUrl,
    });
    assert.equal(access.openPrompt("s1")?.waiting, true);
  });

  it("brings no window to the front for a session that ended while the prompt loaded", async () => {
    for (const own of [false, true]) {
      const { fake, access, groups, tab: userTab } = setup();
      const { tab, ...options } = own
        ? await ownWindowPrompt(fake, access, groups)
        : { tab: userTab };
      const update = fake.browser.tabs.update;
      fake.browser.tabs.update = (tabId, properties) => {
        access.endSession("s1");
        return update(tabId, properties);
      };
      await access.ask("s1", "https://a.example/page", tab.id, {
        ...options,
        generation: access.generation("s1"),
      });
      await flush();
      assert.deepEqual(fake.windowUpdates, [], `own window ${own}`);
    }
  });

  it("draws no attention for a joining request whose session ended while the prompt's tab was read", async () => {
    const { fake, access, timers, tab, ask } = setup();
    await ask();
    connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    const other = fake.openTab({ windowId: 2, active: true });
    fake.windowUpdates.length = 0;
    const get = fake.browser.tabs.get;
    fake.browser.tabs.get = (tabId) => {
      access.endSession("s1");
      return get(tabId);
    };
    await access.ask("s1", "https://a.example/other", other.id, {
      generation: access.generation("s1"),
    });
    assert.deepEqual(fake.windowUpdates, []);
  });

  it("draws no attention for a joining request whose session was stopped while the prompt's tab was read", async () => {
    const { fake, access, timers, tab, ask } = setup();
    await ask();
    connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    const other = fake.openTab({ windowId: 2, active: true });
    fake.windowUpdates.length = 0;
    const get = fake.browser.tabs.get;
    fake.browser.tabs.get = (tabId) => {
      access.stop("s1");
      return get(tabId);
    };
    const joined = await access.ask("s1", "https://a.example/other", other.id, {
      generation: access.generation("s1"),
    });
    await assert.rejects(joined.answer, { code: "session_stopped" });
    assert.deepEqual(fake.windowUpdates, []);
  });

  it("refuses a site whose host is not a domain name or an IP address, showing nothing", async () => {
    const { fake, access, sessions, ask } = setup();
    for (const site of NOT_PLAIN_SITES) {
      await assert.rejects(
        ask("s1", `${site}/login`),
        { code: "invalid_url", message: NOT_PLAIN },
        site,
      );
    }
    assert.deepEqual(fake.tabUpdates, []);
    assert.deepEqual(fake.windowUpdates, []);
    assert.equal(access.openPrompt("s1"), undefined);
    assert.equal(sessions.get("s1"), undefined);
  });

  it("loads such a site with no prompt when it is stored", async () => {
    const { fake, access, ask } = setup();
    await grantSite(fake.browser, PARENTHESES_SITE);
    const { approval } = await ask("s1", `${PARENTHESES_SITE}/a`);
    assert.equal(approval.promptInTab, false);
    assert.deepEqual(fake.tabUpdates, []);
    assert.equal(access.openPrompt("s1"), undefined);
  });

  it("rejects and keeps no prompt when the prompt page cannot be loaded", async () => {
    const { fake, access, timers, tab } = setup();
    fake.browser.tabs.update = async () => {
      throw new Error("Invalid tab ID");
    };
    await assert.rejects(
      access.ask("s1", "https://a.example/", tab.id, { generation: access.generation("s1") }),
      /Invalid tab ID/,
    );
    assert.equal(access.openPrompt("s1"), undefined);
    assert.equal(timers.pending(), 0);
    assert.deepEqual(await access.check("s1", "https://b.example/"), { decision: "ask" });
  });

  it("keeps the newer prompt when an older one fails to load after being closed", async () => {
    const { fake, access, tab, ask } = setup();
    const failing = Promise.withResolvers<never>();
    const update = fake.browser.tabs.update;
    fake.browser.tabs.update = () => failing.promise;
    const first = access.ask("s1", "https://a.example/", tab.id, {
      generation: access.generation("s1"),
    });
    await flush();
    fake.removeTab(tab.id);
    fake.browser.tabs.update = update;
    const other = fake.openTab();
    await ask("s1", "https://b.example/", other.id);
    failing.reject(new Error("Invalid tab ID"));
    await assert.rejects(first, /Invalid tab ID/);
    assert.equal(access.openPrompt("s1")?.site, "https://b.example");
  });

  it("shows one prompt and refuses the other of two parallel requests", async () => {
    const { fake, access, tab } = setup();
    const other = fake.openTab();
    const results = await Promise.allSettled([
      access.ask("s1", "https://a.example/", tab.id, { generation: access.generation("s1") }),
      access.ask("s1", "https://b.example/", other.id, { generation: access.generation("s1") }),
    ]);
    assert.equal(results[0].status, "fulfilled");
    assert.ok(results[1].status === "rejected");
    assert.ok(results[1].reason instanceof ToolError);
    assert.equal(results[1].reason.code, "approval_pending");
    assert.equal(fake.tabUpdates.length, 1);
    assert.equal(fake.tabs.get(other.id)?.url, "about:blank");
  });

  it("shows nothing for a site approved meanwhile", async () => {
    const { fake, access, tab } = setup();
    await grantSite(fake.browser, "https://a.example");
    const approval = await access.ask("s1", "https://a.example/", tab.id, {
      generation: access.generation("s1"),
    });
    await approval.answer;
    assert.equal(approval.promptInTab, false);
    assert.deepEqual(fake.tabUpdates, []);
    assert.equal(access.openPrompt("s1"), undefined);
  });

  it("refuses a site blocked meanwhile without showing anything", async () => {
    const { fake, access, tab } = setup();
    assert.deepEqual(await access.check("s1", "https://a.example/"), { decision: "ask" });
    await fake.browser.storage.local.set({ blocklist: ["a.example"] });
    await assert.rejects(
      access.ask("s1", "https://a.example/", tab.id, { generation: access.generation("s1") }),
      {
        code: "site_blocked",
      },
    );
    assert.deepEqual(fake.tabUpdates, []);
    assert.equal(access.openPrompt("s1"), undefined);
  });

  it("refuses a refused site and a spent budget without showing anything", async () => {
    const { fake, access, sessions, tab } = setup();
    sessions.set("s1", { allowed: new Set(), refused: new Set(["https://a.example"]), closed: 0 });
    await assert.rejects(
      access.ask("s1", "https://a.example/", tab.id, { generation: access.generation("s1") }),
      {
        code: "site_refused",
        message: REFUSED,
      },
    );
    sessions.set("s1", { allowed: new Set(), refused: new Set(), closed: 3 });
    await assert.rejects(
      access.ask("s1", "https://b.example/", tab.id, { generation: access.generation("s1") }),
      {
        code: "site_refused",
        message: BUDGET,
      },
    );
    assert.deepEqual(fake.tabUpdates, []);
  });

  it("refuses a URL with no site", async () => {
    const { access, tab } = setup();
    await assert.rejects(
      access.ask("s1", "about:blank", tab.id, { generation: access.generation("s1") }),
      { code: "invalid_url" },
    );
  });
});

describe("prompt page", () => {
  it("answers ready with the site and URL", async () => {
    const { fake, tab, ask } = setup();
    await ask("s1", "https://a.example/page?q=1");
    const page = connect(fake, tab.id);
    page.deliver({ type: "ready", id: "x" });
    assert.deepEqual(page.posted, [
      { type: "prompt", site: "https://a.example", url: "https://a.example/page?q=1" },
    ]);
    assert.equal(page.disconnected, false);
  });

  it("ends every page that is not this extension's exact prompt URL in the prompt's tab", async () => {
    const { fake, access, tab, ask } = setup();
    const other = fake.openTab();
    const { promptUrl } = await ask();
    const prefix = promptUrl.slice(0, -1);
    const otherId = promptUrl.replace(/id=.*/, `id=${crypto.randomUUID()}`);
    const pages = [
      fake.connectPage("approve", { id: "other@example.org", url: promptUrl, tab: { id: tab.id } }),
      fake.connectPage("approve", { url: promptUrl, tab: { id: tab.id } }),
      fake.connectPage("approve", { id: FAKE_EXTENSION_ID, tab: { id: tab.id } }),
      fake.connectPage("approve", { id: FAKE_EXTENSION_ID, url: promptUrl }),
      fake.connectPage("approve", { id: FAKE_EXTENSION_ID, url: promptUrl, tab: { id: other.id } }),
      connect(fake, tab.id, prefix),
      connect(fake, tab.id, otherId),
      connect(fake, tab.id, `${promptUrl}#`),
      connect(fake, tab.id, `${promptUrl}&id=x`),
    ];
    const noSender = fake.connectPage("approve", { id: FAKE_EXTENSION_ID });
    for (const page of [...pages, noSender]) {
      page.deliver({ type: "ready" });
      page.deliver({ type: "answer", answer: "always", readOnly: false });
      assert.deepEqual(page.posted, [{ type: "ended" }]);
      assert.equal(page.disconnected, true);
    }
    assert.equal(access.openPrompt("s1")?.waiting, true);
    assert.deepEqual((await readSettings(fake.browser)).sites, []);
  });

  it("leaves another page's port alone, even from the prompt URL in the prompt's tab", async () => {
    const { fake, access, tab, ask } = setup();
    const { promptUrl } = await ask();
    for (const name of ["other", "recipe"]) {
      const page = fake.connectPage(name, {
        id: FAKE_EXTENSION_ID,
        url: promptUrl,
        tab: { id: tab.id },
      });
      page.deliver({ type: "ready" });
      page.deliver({ type: "answer", answer: "always", readOnly: false });
      await flush();
      assert.deepEqual(page.posted, [], name);
      assert.equal(page.disconnected, false, name);
    }
    assert.equal(access.openPrompt("s1")?.waiting, true);
    assert.deepEqual((await readSettings(fake.browser)).sites, []);
  });

  it("ends a page of a prompt that has been answered", async () => {
    const { fake, tab, ask } = setup();
    const { promptUrl } = await ask();
    connect(fake, tab.id).deliver({ type: "answer", answer: "once", readOnly: false });
    const late = connect(fake, tab.id, promptUrl);
    assert.deepEqual(late.posted, [{ type: "ended" }]);
    assert.equal(late.disconnected, true);
  });

  it("survives a refused page whose port can neither be posted to nor disconnected", () => {
    const fake = createFakeBrowser();
    const listeners: ((port: RuntimePort) => void)[] = [];
    fake.browser.runtime.onConnect = {
      addListener: (listener) => listeners.push(listener),
      removeListener: () => {},
    };
    createSiteAccess({
      browser: fake.browser,
      groups: createSessionGroups(fake.browser),
      sessions: new Map(),
      timers: createFakeTimers(),
    });
    const gone = () => {
      throw new Error("Attempt to postMessage on disconnected port");
    };
    const port: RuntimePort = {
      name: "approve",
      postMessage: gone,
      disconnect: gone,
      onMessage: { addListener: () => {}, removeListener: () => {} },
      onDisconnect: { addListener: () => {}, removeListener: () => {} },
      error: null,
    };
    assert.equal(listeners.length, 1);
    for (const listener of listeners) assert.doesNotThrow(() => listener(port));
  });

  it("ignores messages that are not a ready or a valid answer", async () => {
    const { fake, access, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    for (const message of [
      null,
      "ready",
      [],
      { type: "answer" },
      { type: "answer", answer: "yes", readOnly: false },
      { type: "answer", answer: ["once"], readOnly: false },
      { type: "other" },
    ]) {
      page.deliver(message);
    }
    await flush();
    assert.deepEqual(page.posted, []);
    assert.equal(answer.state, "pending");
    assert.equal(access.openPrompt("s1")?.waiting, true);
  });

  it("keeps the prompt when its page disconnects, and attaches the reloaded page", async () => {
    const { fake, access, tab, ask } = setup();
    const { answer } = await ask();
    const first = connect(fake, tab.id);
    first.drop();
    assert.equal(access.openPrompt("s1")?.waiting, true);
    const second = connect(fake, tab.id);
    second.deliver({ type: "ready" });
    assert.equal(second.posted.length, 1);
    first.deliver({ type: "answer", answer: "no", readOnly: false });
    first.deliver({ type: "ready" });
    await flush();
    assert.equal(answer.state, "pending");
    assert.equal(first.posted.length, 0);
    second.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.equal(answer.state, "resolved");
  });

  it("ignores answers from an older page once a newer one attached", async () => {
    const { fake, tab, ask } = setup();
    const { answer } = await ask();
    const first = connect(fake, tab.id);
    connect(fake, tab.id);
    first.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.equal(answer.state, "pending");
  });

  it("settles the request when posting to the page throws", async () => {
    const { fake, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    page.disconnected = true;
    page.deliver({ type: "ready" });
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.equal(answer.state, "resolved");
  });
});

describe("answers", () => {
  it("allows the site for this session only on Allow this session", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.equal(answer.state, "resolved");
    assert.deepEqual(page.posted, [
      { type: "done", answer: "once", readOnly: false, loadsHere: true, late: false },
    ]);
    assert.equal(page.disconnected, false);
    assert.deepEqual(sessions.get("s1"), state(["https://a.example"]));
    assert.equal(access.openPrompt("s1"), undefined);
    assert.deepEqual(await access.check("s1", "https://a.example/other"), { decision: "allowed" });
    assert.deepEqual(await access.check("s2", "https://a.example/"), { decision: "ask" });
    assert.deepEqual((await readSettings(fake.browser)).sites, []);
    assert.equal(fake.tabs.get(tab.id)?.url.startsWith("moz-extension:"), true);
  });

  it("stores the grant before settling on Always allow, without session memory", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    const writes = holdWrites(fake);
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    await flush();
    assert.equal(answer.state, "pending");
    assert.deepEqual(page.posted, []);
    writes.release();
    await flush();
    assert.equal(answer.state, "resolved");
    assert.deepEqual(page.posted, [
      { type: "done", answer: "always", readOnly: false, loadsHere: true, late: false },
    ]);
    assert.deepEqual((await readSettings(fake.browser)).sites, ["https://a.example"]);
    assert.equal(sessions.get("s1"), undefined);
    assert.deepEqual(await access.check("s2", "https://a.example/"), { decision: "allowed" });
  });

  it("refuses the site for the session on Don't allow", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    page.deliver({ type: "answer", answer: "no", readOnly: false });
    await flush();
    assertRejected(answer, "site_refused", REFUSED);
    assert.deepEqual(page.posted, [
      { type: "done", answer: "no", readOnly: false, loadsHere: false, late: false },
    ]);
    assert.deepEqual(sessions.get("s1")?.refused, new Set(["https://a.example"]));
    assert.equal(access.openPrompt("s1"), undefined);
    await assert.rejects(access.check("s1", "https://a.example/"), { code: "site_refused" });
    assert.deepEqual(await access.check("s1", "https://b.example/"), { decision: "ask" });
    assert.equal(fake.tabs.get(tab.id)?.url.startsWith("moz-extension:"), true);
  });

  it("fails the request and keeps the question open when the grant cannot be stored", async () => {
    const { fake, access, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    fake.failNextSet();
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    await flush();
    assertRejected(
      answer,
      "settings_write_failed",
      `Firefox could not save the user's answer to always allow https://a.example. The question is still open ${askedIn(tab.id)}.`,
    );
    assert.deepEqual(page.posted, [{ type: "error" }]);
    assert.deepEqual(access.openPrompt("s1"), {
      tabId: tab.id,
      site: "https://a.example",
      url: "https://a.example/page",
      waiting: false,
      place: askedIn(tab.id),
    });
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    await flush();
    assert.deepEqual(page.posted[1], {
      type: "done",
      answer: "always",
      readOnly: false,
      loadsHere: false,
      late: true,
    });
    assert.deepEqual((await readSettings(fake.browser)).sites, ["https://a.example"]);
  });

  it("does not post an error when the page is gone as the write fails", async () => {
    const { fake, access, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    fake.failNextSet();
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    page.drop();
    await flush();
    assertRejected(answer, "settings_write_failed");
    assert.deepEqual(page.posted, []);
    assert.equal(access.openPrompt("s1")?.waiting, false);
  });

  it("ignores a second answer while the first is saved", async () => {
    const { fake, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    const writes = holdWrites(fake);
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    page.deliver({ type: "answer", answer: "no", readOnly: false });
    writes.release();
    await flush();
    assert.equal(writes.calls(), 1);
    assert.equal(answer.state, "resolved");
    assert.equal(page.posted.length, 1);
  });

  it("keeps a timely answer in time while a slow grant is saved", async () => {
    const { fake, timers, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    const writes = holdWrites(fake);
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    timers.advance(APPROVAL_WAIT_MS * 2);
    writes.release();
    await flush();
    assert.equal(answer.state, "resolved");
  });

  it("keeps the stored grant when the prompt closes while it is saved", async () => {
    const { fake, access, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    const writes = holdWrites(fake);
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    fake.removeTab(tab.id);
    writes.release();
    await flush();
    assertRejected(answer, "approval_closed");
    assert.deepEqual((await readSettings(fake.browser)).sites, ["https://a.example"]);
    assert.equal(access.openPrompt("s1"), undefined);
    assert.deepEqual(page.posted, [{ type: "ended" }]);
  });

  it("does nothing more when the prompt closes while a failing grant is saved", async () => {
    const { fake, access, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    fake.failNextSet();
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    fake.removeTab(tab.id);
    await flush();
    assertRejected(answer, "approval_closed");
    assert.deepEqual(page.posted, [{ type: "ended" }]);
    assert.equal(access.openPrompt("s1"), undefined);
  });
});

describe("answers with the read-only box", () => {
  const A = "https://a.example";
  const READ_ONLY = { grantedAt: "time", readOnly: true };
  const FULL = { grantedAt: "time" };

  it("grants and refuses nothing on an answer without a boolean readOnly", async () => {
    for (const given of ["once", "always", "no"]) {
      for (const readOnly of [undefined, "true", "false", 1, 0, null, {}]) {
        const { fake, access, sessions, tab, ask } = setup();
        const { answer } = await ask();
        const before = await fake.browser.storage.local.get(null);
        const page = connect(fake, tab.id);
        page.deliver(
          readOnly === undefined
            ? { type: "answer", answer: given }
            : { type: "answer", answer: given, readOnly },
        );
        await flush();
        const label = `${given} ${JSON.stringify(readOnly)}`;
        assert.deepEqual(page.posted, [], label);
        assert.equal(answer.state, "pending", label);
        assert.equal(access.openPrompt("s1")?.waiting, true, label);
        assert.equal(sessions.get("s1"), undefined, label);
        assert.deepEqual(await fake.browser.storage.local.get(null), before, label);
      }
    }
  });

  it("allows the site for reading only this session on a ticked Allow this session", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    const { answer } = await ask();
    const before = await fake.browser.storage.local.get(null);
    const page = connect(fake, tab.id);
    page.deliver({ type: "answer", answer: "once", readOnly: true });
    await flush();
    assert.equal(answer.state, "resolved");
    assert.deepEqual(page.posted, [
      { type: "done", answer: "once", readOnly: true, loadsHere: true, late: false },
    ]);
    assert.deepEqual(sessions.get("s1"), { ...state([A]), readOnly: new Set([A]) });
    assert.equal((await access.view("s1")).readOnly(`${A}/page`), true);
    assert.deepEqual(
      (await access.sessionAnswers()).map(({ session, readOnly }) => [session, readOnly]),
      [["s1", [A]]],
    );
    assert.deepEqual(await fake.browser.storage.local.get(null), before);
  });

  it("stores the site read-only on a ticked Always allow, without session memory", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    page.deliver({ type: "answer", answer: "always", readOnly: true });
    await flush();
    assert.equal(answer.state, "resolved");
    assert.deepEqual(page.posted, [
      { type: "done", answer: "always", readOnly: true, loadsHere: true, late: false },
    ]);
    assert.deepEqual(await storedGrant(fake, A), READ_ONLY);
    assert.equal(sessions.get("s1"), undefined);
    assert.equal((await access.view("s2")).readOnly(`${A}/`), true);
  });

  it("grants in full, storing no readOnly field, with the box unticked", async () => {
    for (const given of ["once", "always"] as const) {
      const { fake, access, sessions, tab, ask } = setup();
      await ask();
      const page = connect(fake, tab.id);
      page.deliver({ type: "answer", answer: given, readOnly: false });
      await flush();
      assert.deepEqual(
        page.posted,
        [{ type: "done", answer: given, readOnly: false, loadsHere: true, late: false }],
        given,
      );
      assert.deepEqual(sessions.get("s1"), given === "once" ? state([A]) : undefined, given);
      assert.deepEqual(await storedGrant(fake, A), given === "once" ? undefined : FULL, given);
      assert.equal((await access.view("s1")).readOnly(`${A}/`), false, given);
    }
  });

  it("refuses as before on a ticked Don't allow, and says the answer is not read-only", async () => {
    const { fake, sessions, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    page.deliver({ type: "answer", answer: "no", readOnly: true });
    await flush();
    assertRejected(answer, "site_refused", REFUSED);
    assert.deepEqual(page.posted, [
      { type: "done", answer: "no", readOnly: false, loadsHere: false, late: false },
    ]);
    assert.deepEqual(sessions.get("s1"), {
      allowed: new Set(),
      refused: new Set([A]),
      closed: 0,
    });
  });

  it("gives a site the session holds the answer's mode on either allow button", async () => {
    for (const given of ["once", "always"] as const) {
      for (const readOnly of [true, false]) {
        const { fake, access, sessions, tab, ask } = setup();
        await ask();
        // Held in the other mode.
        sessions.set("s1", {
          allowed: new Set([A]),
          ...(readOnly ? {} : { readOnly: new Set([A]) }),
          refused: new Set(),
          closed: 0,
        });
        connect(fake, tab.id).deliver({ type: "answer", answer: given, readOnly });
        await flush();
        const label = `${given} ${readOnly}`;
        assert.equal((await access.view("s1")).readOnly(`${A}/`), readOnly, label);
        assert.deepEqual(sessions.get("s1")?.allowed, new Set([A]), label);
        const stored = given === "once" ? undefined : readOnly ? READ_ONLY : FULL;
        assert.deepEqual(await storedGrant(fake, A), stored, label);
      }
    }
  });

  it("changes nothing in session memory when a ticked grant cannot be stored", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    await ask();
    sessions.set("s1", state([A]));
    const page = connect(fake, tab.id);
    fake.failNextSet();
    page.deliver({ type: "answer", answer: "always", readOnly: true });
    await flush();
    assert.deepEqual(page.posted, [{ type: "error" }]);
    assert.deepEqual(sessions.get("s1"), state([A]));
    assert.equal(await storedGrant(fake, A), undefined);
    assert.equal(access.openPrompt("s1")?.site, A);
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    await flush();
    assert.deepEqual(page.posted[1], {
      type: "done",
      answer: "always",
      readOnly: false,
      loadsHere: false,
      late: true,
    });
    assert.deepEqual(await storedGrant(fake, A), FULL);
    assert.deepEqual(sessions.get("s1"), state([A]));
  });

  it("only narrows the session's mode when the prompt closes while a grant is saved", async () => {
    for (const readOnly of [true, false]) {
      const { fake, sessions, tab, ask } = setup();
      await ask();
      const held: SessionState = {
        allowed: new Set([A]),
        ...(readOnly ? {} : { readOnly: new Set([A]) }),
        refused: new Set(),
        closed: 0,
      };
      sessions.set("s1", held);
      const page = connect(fake, tab.id);
      const writes = holdWrites(fake);
      page.deliver({ type: "answer", answer: "always", readOnly });
      fake.removeTab(tab.id);
      writes.release();
      await flush();
      assert.deepEqual(await storedGrant(fake, A), readOnly ? READ_ONLY : FULL, `${readOnly}`);
      assert.deepEqual(sessions.get("s1")?.readOnly, new Set([A]), `${readOnly}`);
      assert.deepEqual(sessions.get("s1")?.allowed, new Set([A]), `${readOnly}`);
    }
  });
});

describe("the https site of an http site on the default port", () => {
  const HTTP = "http://a.example";
  const HTTPS = "https://a.example";
  const ALSO = { type: "prompt", site: HTTP, url: `${HTTP}/page`, also: HTTPS };

  /** A prompt for http://a.example whose page has sent ready, with what onGrant hears. */
  async function httpPrompt(url = `${HTTP}/page`) {
    const context = setup();
    const heard: string[] = [];
    context.access.onGrant((session, site) => heard.push(`${session} ${site}`));
    const { answer } = await context.ask("s1", url);
    const page = connect(context.fake, context.tab.id);
    page.deliver({ type: "ready" });
    return { ...context, answer, page, heard };
  }

  it("names the https site when the page is ready", async () => {
    const { page } = await httpPrompt();
    assert.deepEqual(page.posted, [ALSO]);
  });

  it("allows both sites for this session on Allow this session, asked site first", async () => {
    const { fake, access, sessions, answer, page, heard } = await httpPrompt();
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.equal(answer.state, "resolved");
    assert.deepEqual(sessions.get("s1"), state([HTTP, HTTPS]));
    assert.deepEqual(heard, [`s1 ${HTTP}`, `s1 ${HTTPS}`]);
    assert.deepEqual(await access.check("s1", `${HTTPS}/x`), { decision: "allowed" });
    assert.deepEqual((await readSettings(fake.browser)).sites, []);
  });

  it("stores both sites in one write on Always allow", async () => {
    const { fake, sessions, answer, page, heard } = await httpPrompt();
    const writes = holdWrites(fake);
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    await flush();
    writes.release();
    await flush();
    assert.equal(answer.state, "resolved");
    assert.equal(writes.calls(), 1);
    assert.deepEqual((await readSettings(fake.browser)).sites, [HTTP, HTTPS]);
    assert.equal(sessions.get("s1"), undefined);
    assert.deepEqual(heard, [`s1 ${HTTP}`, `s1 ${HTTPS}`]);
  });

  it("stores an https site allowed for this session on Always allow, without telling of it", async () => {
    const { fake, sessions, page, heard } = await httpPrompt();
    sessions.set("s1", state([HTTPS]));
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    await flush();
    assert.deepEqual((await readSettings(fake.browser)).sites, [HTTP, HTTPS]);
    assert.deepEqual(heard, [`s1 ${HTTP}`]);
  });

  it("leaves an https site stored already as it is on Always allow", async () => {
    const { fake, page, heard } = await httpPrompt();
    const stored = { grantedAt: "2026-01-02T03:04:05.000Z" };
    await fake.browser.storage.local.set({ [`site:${HTTPS}`]: stored });
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    await flush();
    assert.deepEqual((await fake.browser.storage.local.get(null))[`site:${HTTPS}`], stored);
    assert.deepEqual((await readSettings(fake.browser)).sites, [HTTP, HTTPS]);
    assert.deepEqual(heard, [`s1 ${HTTP}`]);
  });

  it("grants no http site for an https site", async () => {
    for (const given of ["once", "always"]) {
      const { fake, sessions, tab, ask } = setup();
      await ask("s1", `${HTTPS}/page`);
      const page = connect(fake, tab.id);
      page.deliver({ type: "ready" });
      page.deliver({ type: "answer", answer: given, readOnly: false });
      await flush();
      assert.deepEqual(page.posted[0], { type: "prompt", site: HTTPS, url: `${HTTPS}/page` });
      const expected = given === "once" ? state([HTTPS]) : undefined;
      assert.deepEqual(sessions.get("s1"), expected, given);
      const stored = given === "once" ? [] : [HTTPS];
      assert.deepEqual((await readSettings(fake.browser)).sites, stored, given);
    }
  });

  it("names and grants no https site for an http site with a port", async () => {
    for (const port of ["8080", "443"]) {
      const site = `${HTTP}:${port}`;
      const { page, sessions } = await httpPrompt(`${site}/page`);
      assert.deepEqual(page.posted, [{ type: "prompt", site, url: `${site}/page` }], port);
      page.deliver({ type: "answer", answer: "once", readOnly: false });
      await flush();
      assert.deepEqual(sessions.get("s1"), state([site]), port);
    }
  });

  it("grants no https site that was blocklisted after the prompt opened", async () => {
    for (const given of ["once", "always"]) {
      const { fake, sessions, page, heard } = await httpPrompt();
      await saveBlocklist(fake.browser, ["a.example"]);
      page.deliver({ type: "answer", answer: given, readOnly: false });
      await flush();
      assert.equal(sessions.get("s1")?.allowed.has(HTTPS) ?? false, false, given);
      assert.equal((await readSettings(fake.browser)).sites.includes(HTTPS), false, given);
      assert.deepEqual(heard, [`s1 ${HTTP}`], given);
    }
  });

  it("neither names nor grants an https site the session refused", async () => {
    const { fake, sessions, tab, ask } = setup();
    sessions.set("s1", { allowed: new Set(), refused: new Set([HTTPS]), closed: 0 });
    await ask("s1", `${HTTP}/page`);
    const page = connect(fake, tab.id);
    page.deliver({ type: "ready" });
    assert.deepEqual(page.posted, [{ type: "prompt", site: HTTP, url: `${HTTP}/page` }]);
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.deepEqual(sessions.get("s1")?.allowed, new Set([HTTP]));
  });

  it("grants no https site whose refusal was forgotten after the page was told", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    sessions.set("s1", { allowed: new Set(), refused: new Set([HTTPS]), closed: 0 });
    await ask("s1", `${HTTP}/page`);
    const page = connect(fake, tab.id);
    page.deliver({ type: "ready" });
    access.forget("s1", HTTPS);
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.deepEqual(sessions.get("s1"), state([HTTP]));
  });

  it("names the https site again when a reloaded page is ready after the refusal was forgotten", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    sessions.set("s1", { allowed: new Set(), refused: new Set([HTTPS]), closed: 0 });
    await ask("s1", `${HTTP}/page`);
    connect(fake, tab.id).deliver({ type: "ready" });
    access.forget("s1", HTTPS);
    const page = connect(fake, tab.id);
    page.deliver({ type: "ready" });
    assert.deepEqual(page.posted, [ALSO]);
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.deepEqual(sessions.get("s1"), state([HTTP, HTTPS]));
  });

  it("grants no https site to a page that answers without having been told of it", async () => {
    const { fake, sessions, tab, ask } = setup();
    await ask("s1", `${HTTP}/page`);
    connect(fake, tab.id).deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.deepEqual(sessions.get("s1"), state([HTTP]));
  });

  it("grants the asked site alone when the https site's state cannot be read", async () => {
    const { fake, sessions, answer, page, heard } = await httpPrompt();
    fake.failNextGet();
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.equal(answer.state, "resolved");
    assert.deepEqual(sessions.get("s1"), state([HTTP]));
    assert.deepEqual(heard, [`s1 ${HTTP}`]);
  });

  it("grants nothing when the prompt closes, the session ends or stops during the read", async () => {
    const ends = {
      closed: (context: { fake: FakeBrowser; tab: Tab }) => context.fake.removeTab(context.tab.id),
      ended: (context: { access: SiteAccess }) => context.access.endSession("s1"),
      stopped: (context: { access: SiteAccess }) => context.access.stop("s1"),
    };
    for (const [how, end] of Object.entries(ends)) {
      for (const given of ["once", "always"]) {
        const context = await httpPrompt();
        const { fake, access, sessions, answer, page, heard } = context;
        const reads = holdReads(fake);
        page.deliver({ type: "answer", answer: given, readOnly: false });
        await flush();
        assert.equal(reads.calls(), 1, `${how} ${given}`);
        end(context);
        reads.release();
        await flush();
        const code = how === "stopped" ? "session_stopped" : "approval_closed";
        assertRejected(answer, code);
        assert.equal(sessions.get("s1"), undefined, `${how} ${given}`);
        assert.deepEqual(heard, [], `${how} ${given}`);
        assert.deepEqual(await fake.browser.storage.local.get(null), {}, `${how} ${given}`);
        assert.equal(access.openPrompt("s1"), undefined);
      }
    }
  });

  it("stores neither site and keeps the question open when the write fails", async () => {
    const { fake, access, answer, page, heard } = await httpPrompt();
    fake.failNextSet();
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    await flush();
    assertRejected(answer, "settings_write_failed");
    assert.deepEqual((await readSettings(fake.browser)).sites, []);
    assert.equal(access.openPrompt("s1")?.site, HTTP);
    assert.deepEqual(heard, []);
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    await flush();
    assert.deepEqual((await readSettings(fake.browser)).sites, [HTTP, HTTPS]);
  });

  describe("with the read-only box", () => {
    const READ_ONLY = { grantedAt: "time", readOnly: true };
    const FULL = { grantedAt: "time" };

    it("allows an https site not allowed yet for reading only too on a ticked Allow this session", async () => {
      const { sessions, page, heard } = await httpPrompt();
      page.deliver({ type: "answer", answer: "once", readOnly: true });
      await flush();
      assert.deepEqual(sessions.get("s1"), {
        ...state([HTTP, HTTPS]),
        readOnly: new Set([HTTP, HTTPS]),
      });
      assert.deepEqual(heard, [`s1 ${HTTP}`, `s1 ${HTTPS}`]);
    });

    it("stores an https site not allowed yet read-only too, in one write, on a ticked Always allow", async () => {
      const { fake, sessions, page } = await httpPrompt();
      const writes = holdWrites(fake);
      page.deliver({ type: "answer", answer: "always", readOnly: true });
      await flush();
      writes.release();
      await flush();
      assert.equal(writes.calls(), 1);
      assert.deepEqual(await storedGrant(fake, HTTP), READ_ONLY);
      assert.deepEqual(await storedGrant(fake, HTTPS), READ_ONLY);
      assert.equal(sessions.get("s1"), undefined);
    });

    it("stores an https site the session holds in the stricter mode, keeping the session's answer", async () => {
      for (const ticked of [false, true]) {
        for (const heldReadOnly of [false, true]) {
          const { fake, sessions, page } = await httpPrompt();
          sessions.set("s1", {
            allowed: new Set([HTTPS]),
            ...(heldReadOnly ? { readOnly: new Set([HTTPS]) } : {}),
            refused: new Set(),
            closed: 0,
          });
          const before = structuredClone(sessions.get("s1"));
          page.deliver({ type: "answer", answer: "always", readOnly: ticked });
          await flush();
          const label = `ticked ${ticked}, held read-only ${heldReadOnly}`;
          const twin = ticked || heldReadOnly ? READ_ONLY : FULL;
          assert.deepEqual(await storedGrant(fake, HTTPS), twin, label);
          assert.deepEqual(await storedGrant(fake, HTTP), ticked ? READ_ONLY : FULL, label);
          assert.deepEqual(sessions.get("s1"), before, label);
        }
      }
    });

    it("never rewrites an https site stored already, nor tells of it", async () => {
      for (const storedReadOnly of [false, true]) {
        for (const holds of [false, true]) {
          for (const ticked of [false, true]) {
            const { fake, access, sessions, page } = await httpPrompt();
            const answered: string[] = [];
            access.onAnswer((_session, site, given) => answered.push(`${site} ${given}`));
            const seeded = {
              grantedAt: "2026-01-02T03:04:05.000Z",
              ...(storedReadOnly ? { readOnly: true } : {}),
            };
            await fake.browser.storage.local.set({ [`site:${HTTPS}`]: seeded });
            if (holds) {
              // Held in the other mode.
              sessions.set("s1", {
                allowed: new Set([HTTPS]),
                ...(storedReadOnly ? {} : { readOnly: new Set([HTTPS]) }),
                refused: new Set(),
                closed: 0,
              });
            }
            const written: string[][] = [];
            const set = fake.browser.storage.local.set;
            fake.browser.storage.local.set = (items) => {
              written.push(Object.keys(items));
              return set(items);
            };
            page.deliver({ type: "answer", answer: "always", readOnly: ticked });
            await flush();
            const label = `stored read-only ${storedReadOnly}, held ${holds}, ticked ${ticked}`;
            const raw = await fake.browser.storage.local.get(null);
            assert.deepEqual(raw[`site:${HTTPS}`], seeded, label);
            assert.deepEqual(written, [[`site:${HTTP}`]], label);
            assert.deepEqual(answered, [`${HTTP} always`], label);
          }
        }
      }
    });

    it("grants the asked site alone, read-only, when the https site's state cannot be read", async () => {
      const { fake, sessions, answer, page } = await httpPrompt();
      fake.failNextGet();
      page.deliver({ type: "answer", answer: "once", readOnly: true });
      await flush();
      assert.equal(answer.state, "resolved");
      assert.deepEqual(sessions.get("s1"), { ...state([HTTP]), readOnly: new Set([HTTP]) });
    });
  });
});

describe("waiting for the answer", () => {
  it("fails the request after the wait, naming the tab and the retry, and keeps the prompt", async () => {
    const { fake, access, timers, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS - 1);
    await flush();
    assert.equal(answer.state, "pending");
    timers.advance(1);
    await flush();
    assertRejected(answer, "approval_timeout", timedOut(tab.id));
    assert.deepEqual(access.openPrompt("s1"), {
      tabId: tab.id,
      site: "https://a.example",
      url: "https://a.example/page",
      waiting: false,
      place: askedIn(tab.id),
    });
    assert.deepEqual(page.posted, []);
  });

  it("records a late answer like a timely one", async () => {
    const { fake, access, sessions, timers, tab, ask } = setup();
    await ask();
    const page = connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.deepEqual(page.posted, [
      { type: "done", answer: "once", readOnly: false, loadsHere: false, late: true },
    ]);
    assert.deepEqual(sessions.get("s1")?.allowed, new Set(["https://a.example"]));
    assert.equal(access.openPrompt("s1"), undefined);
  });

  it("drops a prompt whose page never showed when the wait ends, without counting it", async () => {
    const { access, sessions, timers, ask } = setup();
    const { answer } = await ask();
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(answer, "approval_closed");
    assert.equal(access.openPrompt("s1"), undefined);
    assert.equal(sessions.get("s1")?.closed ?? 0, 0);
  });

  it("joins a request from another tab once the earlier one timed out", async () => {
    const { fake, access, timers, tab, ask } = setup();
    await ask();
    const page = connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    const other = fake.openTab({ windowId: 2, active: true });
    const updates = fake.tabUpdates.length;
    fake.windowUpdates.length = 0;
    const joined = await ask("s1", "https://a.example/other", other.id);
    assert.equal(joined.approval.promptInTab, false);
    assert.equal(fake.tabUpdates.length, updates);
    assert.equal(fake.tabs.get(tab.id)?.active, true);
    assert.deepEqual(fake.windowUpdates, [{ windowId: 1, drawAttention: true }]);
    assert.equal(access.openPrompt("s1")?.waiting, true);
    await assert.rejects(
      access.ask("s1", "https://a.example/", other.id, { generation: access.generation("s1") }),
      {
        code: "approval_pending",
      },
    );
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.equal(joined.answer.state, "resolved");
    assert.deepEqual(page.posted, [
      { type: "done", answer: "once", readOnly: false, loadsHere: false, late: false },
    ]);
  });

  it("joins a request on the prompt's own tab, which then loads there", async () => {
    const { fake, timers, tab, ask } = setup();
    await ask();
    const page = connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    const joined = await ask("s1", "https://a.example/page");
    assert.equal(joined.approval.promptInTab, true);
    page.deliver({ type: "answer", answer: "no", readOnly: false });
    await flush();
    assertRejected(joined.answer, "site_refused");
    assert.deepEqual(page.posted, [
      { type: "done", answer: "no", readOnly: false, loadsHere: false, late: false },
    ]);
  });

  it("times out a joined request too", async () => {
    const { fake, timers, tab, ask } = setup();
    await ask();
    connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    const joined = await ask("s1", "https://a.example/page");
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(joined.answer, "approval_timeout", timedOut(tab.id), { join: true });
  });

  it("joins on the prompt's tab even when the site was approved meanwhile", async () => {
    const { fake, access, timers, tab, ask } = setup();
    await ask();
    connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    await grantSite(fake.browser, "https://a.example");
    const joined = await ask("s1", "https://a.example/page");
    await flush();
    assert.equal(joined.answer.state, "pending");
    assert.equal(access.openPrompt("s1")?.waiting, true);
    const other = fake.openTab();
    const elsewhere = await ask("s1", "https://a.example/page", other.id);
    await flush();
    assert.equal(elsewhere.answer.state, "resolved");
    assert.equal(elsewhere.approval.promptInTab, false);
  });

  it("refuses another site, or a second waiting request, on the prompt's tab", async () => {
    const { fake, access, timers, tab, ask } = setup();
    await ask();
    await assert.rejects(
      access.ask("s1", "https://a.example/", tab.id, { generation: access.generation("s1") }),
      {
        code: "approval_pending",
        message: PENDING,
      },
    );
    connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    await grantSite(fake.browser, "https://b.example");
    await assert.rejects(
      access.ask("s1", "https://b.example/", tab.id, { generation: access.generation("s1") }),
      {
        code: "approval_pending",
      },
    );
  });

  it("reports a join once it asked Firefox to draw attention", async () => {
    const { fake, access, timers, tab, ask } = setup();
    await ask();
    connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    const held = Promise.withResolvers<void>();
    fake.browser.windows.update = () => held.promise;
    let joined = false;
    const joining = access
      .ask("s1", "https://a.example/", tab.id, { generation: access.generation("s1") })
      .then(() => {
        joined = true;
      });
    await flush();
    assert.equal(joined, false);
    held.resolve();
    await joining;
    assert.equal(joined, true);
  });

  it("joins even when the prompt's tab cannot be found to draw attention", async () => {
    const { fake, access, timers, tab, ask } = setup();
    await ask();
    connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    fake.browser.tabs.get = async () => {
      throw new Error("Invalid tab ID");
    };
    await ask("s1", "https://a.example/page");
    assert.equal(access.openPrompt("s1")?.waiting, true);
  });
});

describe("where a question is", () => {
  it("names the window once the tab reports it, and no window once the tab left it", async () => {
    const { fake, access, timers, tab, ask } = setup();
    const other = fake.openTab();
    const { answer } = await ask();
    connect(fake, tab.id);
    fake.emitDetached(other.id);
    assert.equal(access.openPrompt("s1")?.place, askedIn(tab.id));
    fake.emitDetached(tab.id);
    assert.equal(access.openPrompt("s1")?.place, askedIn(tab.id, "unknown"));
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(answer, "approval_timeout", timedOut(tab.id, "unknown"));
  });

  it("names the session's own window for a question in it", async () => {
    const { fake, access, groups, timers } = setup();
    const { tab, promptUrl } = await ownWindowPrompt(fake, access, groups);
    const approval = await access.ask("s1", "https://a.example/page", tab.id, {
      generation: access.generation("s1"),
      promptUrl,
    });
    const answer = track(approval.answer);
    connect(fake, tab.id);
    assert.equal(access.openPrompt("s1")?.place, askedIn(tab.id, "own"));
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(answer, "approval_timeout", timedOut(tab.id, "own"));
  });

  it("quotes the title approve.html carries before it shows the question", () => {
    const page = readFileSync(new URL("./approve.html", import.meta.url), "utf8");
    assert.ok(page.includes(`<title>${PROMPT_PAGE_TITLE}</title>`));
  });

  it("says the title, the window when known, and the tab id", () => {
    assert.equal(
      promptPlace(4, "Allow Foxleash on https://a.example?", true),
      `in the tab titled "Allow Foxleash on https://a.example?" in the session's own Firefox window (tab id 4)`,
    );
    assert.equal(
      promptPlace(4, "Save this recipe?", false),
      `in the tab titled "Save this recipe?" in the user's Firefox window (tab id 4)`,
    );
    assert.equal(
      promptPlace(4, 'Update the recipe "Trip"?', undefined),
      `in the tab titled "Update the recipe \\"Trip\\"?" (tab id 4)`,
    );
  });
});

describe("a question whose window is not in front", () => {
  it("ends the wait once the page connected and the check finds the window behind, keeping the prompt", async () => {
    const { fake, access, sessions, timers, tab, ask } = setup();
    fake.currentWindowId = 2;
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    timers.advance(FRONT_CHECK_MS - 1);
    await flush();
    assert.equal(answer.state, "pending");
    timers.advance(1);
    await flush();
    assertRejected(answer, "approval_timeout", behind(tab.id));
    assert.deepEqual(access.openPrompt("s1"), {
      tabId: tab.id,
      site: "https://a.example",
      url: "https://a.example/page",
      waiting: false,
      place: askedIn(tab.id),
    });
    assert.deepEqual(page.posted, []);
    assert.equal(sessions.get("s1")?.closed ?? 0, 0);
    assert.equal(timers.pending(), 0);
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.deepEqual(page.posted, [
      { type: "done", answer: "once", readOnly: false, loadsHere: false, late: true },
    ]);
  });

  it("ends the wait when the desktop refuses to bring the session's own window to the front", async () => {
    const { fake, access, groups, timers } = setup();
    const { tab, promptUrl } = await ownWindowPrompt(fake, access, groups);
    fake.focusRefused = true;
    const answer = track(
      access
        .ask("s1", "https://a.example/page", tab.id, {
          generation: access.generation("s1"),
          promptUrl,
        })
        .then((approval) => approval.answer),
    );
    await flush();
    assert.deepEqual(fake.windowUpdates, [{ windowId: tab.windowId, focused: true }]);
    connect(fake, tab.id);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assertRejected(answer, "approval_timeout", behind(tab.id, "own"));
  });

  it("keeps waiting the full time when the session's own window came to the front", async () => {
    const { fake, access, groups, timers } = setup();
    const { tab, promptUrl } = await ownWindowPrompt(fake, access, groups);
    const approval = await access.ask("s1", "https://a.example/page", tab.id, {
      generation: access.generation("s1"),
      promptUrl,
    });
    const answer = track(approval.answer);
    connect(fake, tab.id);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(answer.state, "pending");
    timers.advance(APPROVAL_WAIT_MS - FRONT_CHECK_MS);
    await flush();
    assertRejected(answer, "approval_timeout", timedOut(tab.id, "own"));
  });

  it("checks when the page connects after the check was due", async () => {
    const { fake, timers, tab, ask } = setup();
    fake.currentWindowId = 2;
    const { answer } = await ask();
    timers.advance(FRONT_CHECK_MS * 2);
    await flush();
    assert.equal(answer.state, "pending");
    connect(fake, tab.id);
    await flush();
    assertRejected(answer, "approval_timeout", behind(tab.id));
  });

  it("still drops a page that never connected at the end of the wait, without counting it", async () => {
    const { fake, access, sessions, timers, ask } = setup();
    fake.currentWindowId = 2;
    const { answer } = await ask();
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(answer, "approval_closed");
    assert.equal(access.openPrompt("s1"), undefined);
    assert.equal(sessions.get("s1")?.closed ?? 0, 0);
    assert.equal(timers.pending(), 0);
  });

  it("does not check after an answer given before the check", async () => {
    for (const given of ["once", "always"] as const) {
      const { fake, timers, tab, ask } = setup();
      fake.currentWindowId = 2;
      const reads = countWindowReads(fake);
      const { answer } = await ask();
      const page = connect(fake, tab.id);
      page.deliver({ type: "answer", answer: given, readOnly: false });
      await flush();
      assert.equal(answer.state, "resolved", given);
      timers.advance(FRONT_CHECK_MS);
      await flush();
      assert.equal(reads(), 0, given);
      assert.equal(timers.pending(), 0, given);
    }
  });

  it("does not check while a slow Always allow is saved, and settles with the answer", async () => {
    const { fake, timers, tab, ask } = setup();
    fake.currentWindowId = 2;
    const reads = countWindowReads(fake);
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    const writes = holdWrites(fake);
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(answer.state, "pending");
    assert.equal(reads(), 0);
    writes.release();
    await flush();
    assert.equal(answer.state, "resolved");
  });

  it("does not end the wait for an answer given while the window is read", async () => {
    for (const given of ["once", "always"] as const) {
      const { fake, timers, tab, ask } = setup();
      fake.currentWindowId = 2;
      const { answer } = await ask();
      const page = connect(fake, tab.id);
      const read = holdWindowReads(fake);
      timers.advance(FRONT_CHECK_MS);
      await flush();
      assert.equal(read.calls(), 1, given);
      const writes = holdWrites(fake);
      page.deliver({ type: "answer", answer: given, readOnly: false });
      read.release();
      await flush();
      writes.release();
      await flush();
      assert.equal(answer.state, "resolved", given);
      assert.deepEqual(
        page.posted,
        [{ type: "done", answer: given, readOnly: false, loadsHere: true, late: false }],
        given,
      );
    }
  });

  it("does not end the wait for a prompt closed while the window is read", async () => {
    const { fake, access, timers, tab, ask } = setup();
    fake.currentWindowId = 2;
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    const read = holdWindowReads(fake);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    fake.removeTab(tab.id);
    read.release();
    await flush();
    assertRejected(answer, "approval_closed");
    assert.equal(access.openPrompt("s1"), undefined);
    assert.deepEqual(page.posted, [{ type: "ended" }]);
  });

  it("keeps waiting when the window cannot be read", async () => {
    const { fake, timers, tab, ask } = setup();
    fake.currentWindowId = 2;
    fake.browser.windows.get = async () => {
      throw new Error("Invalid window ID");
    };
    const { answer } = await ask();
    connect(fake, tab.id);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(answer.state, "pending");
  });

  it("checks once per showing, also when the page connects again", async () => {
    const { fake, timers, tab, ask } = setup();
    const reads = countWindowReads(fake);
    const { answer } = await ask();
    connect(fake, tab.id);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    connect(fake, tab.id);
    await flush();
    assert.equal(reads(), 1);
    assert.equal(answer.state, "pending");
  });

  it("lets a request joining the question after an early end wait the full time", async () => {
    const { fake, timers, tab, ask } = setup();
    fake.currentWindowId = 2;
    const { answer } = await ask();
    connect(fake, tab.id);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assertRejected(answer, "approval_timeout", behind(tab.id));
    const joined = await ask("s1", "https://a.example/page");
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(joined.answer.state, "pending");
    timers.advance(APPROVAL_WAIT_MS - FRONT_CHECK_MS);
    await flush();
    assertRejected(joined.answer, "approval_timeout", timedOut(tab.id), { join: true });
  });

  it("does not check for a session stopped while the prompt loaded", async () => {
    const { fake, access, timers, tab } = setup();
    fake.currentWindowId = 2;
    const reads = countWindowReads(fake);
    const update = fake.browser.tabs.update;
    fake.browser.tabs.update = (tabId, properties) => {
      access.stop("s1");
      return update(tabId, properties);
    };
    const approval = await access.ask("s1", "https://a.example/page", tab.id, {
      generation: access.generation("s1"),
    });
    const answer = track(approval.answer);
    assert.equal(timers.pending(), 0);
    connect(fake, tab.id);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assertRejected(answer, "session_stopped");
    assert.equal(reads(), 0);
    assert.equal(timers.pending(), 0);
  });

  it("does not check for an answer being saved when its window was shown", async () => {
    const { fake, access, timers, tab } = setup();
    fake.currentWindowId = 2;
    const reads = countWindowReads(fake);
    const held = Promise.withResolvers<void>();
    fake.browser.windows.update = () => held.promise;
    const asking = access.ask("s1", "https://a.example/page", tab.id, {
      generation: access.generation("s1"),
    });
    await flush();
    const page = connect(fake, tab.id);
    const writes = holdWrites(fake);
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    held.resolve();
    const answer = track((await asking).answer);
    assert.equal(timers.pending(), 0);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(reads(), 0);
    writes.release();
    await flush();
    assert.equal(answer.state, "resolved");
  });

  it("does not check for a prompt closed while its window was shown", async () => {
    const { fake, access, timers, tab } = setup();
    fake.currentWindowId = 2;
    const reads = countWindowReads(fake);
    const held = Promise.withResolvers<void>();
    fake.browser.windows.update = () => held.promise;
    const asking = access.ask("s1", "https://a.example/page", tab.id, {
      generation: access.generation("s1"),
    });
    await flush();
    fake.removeTab(tab.id);
    held.resolve();
    const answer = track((await asking).answer);
    assert.equal(timers.pending(), 0);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assertRejected(answer, "approval_closed");
    assert.equal(reads(), 0);
  });

  it("leaves a request that joined while the window was read waiting", async () => {
    const { fake, access, timers, tab, ask } = setup();
    fake.currentWindowId = 2;
    const { answer } = await ask();
    connect(fake, tab.id);
    const read = holdWindowReads(fake);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    timers.advance(APPROVAL_WAIT_MS - FRONT_CHECK_MS);
    await flush();
    assertRejected(answer, "approval_timeout", timedOut(tab.id));
    const joined = await ask("s1", "https://a.example/page");
    read.release();
    await flush();
    assert.equal(joined.answer.state, "pending");
    assert.equal(access.openPrompt("s1")?.waiting, true);
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(joined.answer, "approval_timeout", timedOut(tab.id), { join: true });
  });

  it("stops a check not yet due when the wait ends first", async () => {
    const { fake, access, timers, tab } = setup();
    const held = Promise.withResolvers<void>();
    fake.browser.windows.update = () => held.promise;
    const asking = access.ask("s1", "https://a.example/page", tab.id, {
      generation: access.generation("s1"),
    });
    await flush();
    connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS - 1_000);
    held.resolve();
    const answer = track((await asking).answer);
    timers.advance(1_000);
    await flush();
    assertRejected(answer, "approval_timeout", timedOut(tab.id));
    assert.equal(timers.pending(), 0);
  });
});

describe("a desktop notification for a question whose window is not in front", () => {
  it("is shown once, for the prompt's tab, when the wait ends early", async () => {
    const notices = recordNotices();
    const { fake, timers, tab, ask } = setup(undefined, notices.create);
    fake.currentWindowId = 2;
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assertRejected(answer, "approval_timeout", behind(tab.id));
    assert.deepEqual(
      notices.shown.map((question) => question.tabId),
      [tab.id],
    );
    assert.equal(notices.shown[0]?.open(), true);
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assert.equal(notices.shown.length, 1);
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.equal(notices.shown[0]?.open(), false);
    assert.deepEqual(notices.cleared, [tab.id]);
  });

  it("is not shown when the window is in front, nor for a request that joined", async () => {
    const notices = recordNotices();
    const { fake, timers, tab, ask } = setup(undefined, notices.create);
    const { answer } = await ask();
    connect(fake, tab.id);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(answer.state, "pending");
    timers.advance(APPROVAL_WAIT_MS - FRONT_CHECK_MS);
    await flush();
    assertRejected(answer, "approval_timeout", timedOut(tab.id));
    fake.currentWindowId = 2;
    const joined = await ask("s1", "https://a.example/page", tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(joined.answer, "approval_timeout", timedOut(tab.id), { join: true });
    assert.deepEqual(notices.shown, []);
  });

  it("is not shown for a request joining after an early end", async () => {
    const notices = recordNotices();
    const { fake, timers, tab, ask } = setup(undefined, notices.create);
    fake.currentWindowId = 2;
    await ask();
    connect(fake, tab.id);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(notices.shown.length, 1);
    const joined = await ask("s1", "https://a.example/page");
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(joined.answer, "approval_timeout", timedOut(tab.id), { join: true });
    assert.equal(notices.shown.length, 1);
  });

  it("is not shown after an answer given before the check", async () => {
    const notices = recordNotices();
    const { fake, timers, tab, ask } = setup(undefined, notices.create);
    fake.currentWindowId = 2;
    await ask();
    const page = connect(fake, tab.id);
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.deepEqual(notices.shown, []);
  });

  it("is not shown for a prompt closed while the window is read", async () => {
    const notices = recordNotices();
    const { fake, timers, tab, ask } = setup(undefined, notices.create);
    fake.currentWindowId = 2;
    const { answer } = await ask();
    connect(fake, tab.id);
    const read = holdWindowReads(fake);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    fake.removeTab(tab.id);
    read.release();
    await flush();
    assertRejected(answer, "approval_closed");
    assert.deepEqual(notices.shown, []);
  });

  it("is cleared when the question is answered", async () => {
    for (const given of ["once", "always", "no"] as const) {
      const notices = recordNotices();
      const { fake, timers, tab, ask } = setup(undefined, notices.create);
      fake.currentWindowId = 2;
      await ask();
      const page = connect(fake, tab.id);
      timers.advance(FRONT_CHECK_MS);
      await flush();
      page.deliver({ type: "answer", answer: given, readOnly: false });
      await flush();
      assert.deepEqual(notices.cleared, [tab.id], given);
      assert.equal(notices.shown[0]?.open(), false, given);
    }
  });

  it("is cleared when the question closes without an answer", async () => {
    const closes = {
      "tab closed": (fake: FakeBrowser, _access: SiteAccess, tabId: number) =>
        fake.removeTab(tabId),
      "tab left": (fake: FakeBrowser, _access: SiteAccess, tabId: number) =>
        fake.navigateByUser(tabId, "https://b.example/"),
      "session ended": (_fake: FakeBrowser, access: SiteAccess) => access.endSession("s1"),
      "session stopped": (_fake: FakeBrowser, access: SiteAccess) => access.stop("s1"),
    };
    for (const [how, close] of Object.entries(closes)) {
      const notices = recordNotices();
      const { fake, access, timers, tab, ask } = setup(undefined, notices.create);
      fake.currentWindowId = 2;
      await ask();
      connect(fake, tab.id);
      timers.advance(FRONT_CHECK_MS);
      await flush();
      close(fake, access, tab.id);
      await flush();
      assert.equal(access.openPrompt("s1"), undefined, how);
      assert.deepEqual(notices.cleared, [tab.id], how);
      assert.equal(notices.shown[0]?.open(), false, how);
    }
  });

  it("is cleared, never shown, when the prompt cannot be loaded", async () => {
    const notices = recordNotices();
    const { fake, access, tab } = setup(undefined, notices.create);
    fake.browser.tabs.update = async () => {
      throw new Error("Invalid tab ID");
    };
    await assert.rejects(
      access.ask("s1", "https://a.example/page", tab.id, { generation: access.generation("s1") }),
    );
    assert.deepEqual(notices.cleared, [tab.id]);
    assert.deepEqual(notices.shown, []);
  });

  it("shows the fixed text with the permission, and the call ends the same with or without it", async (t) => {
    t.mock.method(console, "warn", () => {});
    for (const permission of ["granted", "missing", "failing"] as const) {
      const { fake, timers, tab, ask } = setup(undefined, (browser) => {
        if (permission !== "missing") browser.grantedPermissions.add("notifications");
        if (permission === "failing" && browser.browser.notifications !== undefined) {
          browser.browser.notifications.create = async () => {
            throw new Error("Notifications are off.");
          };
        }
        return createQuestionNotices({ browser: browser.browser });
      });
      fake.currentWindowId = 2;
      const { answer } = await ask();
      connect(fake, tab.id);
      timers.advance(FRONT_CHECK_MS);
      await flush();
      assertRejected(answer, "approval_timeout", behind(tab.id));
      assert.deepEqual(
        fake.notificationsCreated,
        permission === "granted"
          ? [
              {
                id: `question-${tab.id}`,
                options: { type: "basic", title: NOTICE_TITLE, message: NOTICE_MESSAGE },
              },
            ]
          : [],
        permission,
      );
    }
  });
});

describe("closing a prompt", () => {
  it("fails the request when the user closes the prompt's tab", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    fake.removeTab(tab.id);
    await flush();
    assertRejected(
      answer,
      "approval_closed",
      `The question whether to allow https://a.example in tab ${tab.id} was closed without an answer.`,
    );
    assert.deepEqual(page.posted, [{ type: "ended" }]);
    assert.equal(access.openPrompt("s1"), undefined);
    assert.equal(sessions.get("s1")?.closed, 1);
    assert.equal(sessions.get("s1")?.refused.size, 0);
    assert.deepEqual(await access.check("s1", "https://a.example/"), { decision: "ask" });
  });

  it("counts a closed prompt only once its page connected", async () => {
    const { fake, sessions, tab, ask } = setup();
    await ask();
    fake.removeTab(tab.id);
    assert.equal(sessions.get("s1"), undefined);
  });

  it("does not count a prompt closed while its answer is saved", async () => {
    const { fake, sessions, tab, ask } = setup();
    await ask();
    const page = connect(fake, tab.id);
    holdWrites(fake);
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    fake.removeTab(tab.id);
    assert.equal(sessions.get("s1"), undefined);
  });

  it("spends the budget after three refused or closed prompts", async () => {
    const { fake, access, tab, ask } = setup();
    await ask("s1", "https://a.example/");
    connect(fake, tab.id).deliver({ type: "answer", answer: "no", readOnly: false });
    for (const site of ["https://b.example/", "https://c.example/"]) {
      const next = fake.openTab();
      await ask("s1", site, next.id);
      connect(fake, next.id);
      fake.removeTab(next.id);
    }
    await assert.rejects(access.check("s1", "https://d.example/"), {
      code: "site_refused",
      message: BUDGET,
    });
    assert.deepEqual(await access.check("s2", "https://d.example/"), { decision: "ask" });
  });

  it("drops the prompt when the tab leaves the prompt page after showing it", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    const { answer, promptUrl } = await ask();
    connect(fake, tab.id);
    fake.navigateByUser(tab.id, "https://b.example/");
    await flush();
    assert.deepEqual(fake.tabs.get(tab.id)?.history.slice(-2), [promptUrl, "https://b.example/"]);
    await fake.browser.tabs.goBack(tab.id);
    assert.equal(fake.tabs.get(tab.id)?.url, promptUrl);
    assertRejected(answer, "approval_closed");
    assert.equal(access.openPrompt("s1"), undefined);
    assert.equal(sessions.get("s1")?.closed, 1);
  });

  it("keeps the prompt through a reload of its page", async () => {
    const { fake, access, tab, ask } = setup();
    const { answer } = await ask();
    connect(fake, tab.id);
    await fake.browser.tabs.reload(tab.id);
    await flush();
    assert.equal(answer.state, "pending");
    assert.equal(access.openPrompt("s1")?.waiting, true);
  });

  it("ignores URL changes before the prompt page committed", async () => {
    const { fake, access, tab, ask } = setup();
    fake.browser.tabs.update = async (tabId) => fake.browser.tabs.get(tabId);
    const { answer } = await ask();
    // A late event of the page the prompt replaces, completing on that page.
    fake.navigateByUser(tab.id, "https://old.example/");
    await flush();
    fake.navigateByUser(tab.id, "https://b.example/");
    await flush();
    assert.equal(answer.state, "pending");
    assert.equal(access.openPrompt("s1")?.waiting, true);
  });

  it("commits the prompt on its URL event, on a complete load of it, or when its page connects", async () => {
    const commits: ((fake: FakeBrowser, tabId: number, promptUrl: string) => void)[] = [
      (fake, tabId, promptUrl) => fake.navigateByUser(tabId, promptUrl),
      (fake, tabId, promptUrl) => {
        const tab = fake.tabs.get(tabId);
        assert.ok(tab);
        tab.url = promptUrl;
        fake.emitStatus(tabId, "complete");
      },
      (fake, tabId, promptUrl) => {
        connect(fake, tabId, promptUrl);
      },
    ];
    for (const commit of commits) {
      const { fake, access, tab } = setup();
      let promptUrl = "";
      fake.browser.tabs.update = async (tabId, properties) => {
        promptUrl = properties.url ?? "";
        return fake.browser.tabs.get(tabId);
      };
      const approval = await access.ask("s1", "https://a.example/", tab.id, {
        generation: access.generation("s1"),
      });
      const answer = track(approval.answer);
      fake.emitStatus(tab.id, "complete");
      commit(fake, tab.id, promptUrl);
      await flush();
      assert.equal(answer.state, "pending");
      fake.navigateByUser(tab.id, "https://b.example/");
      await flush();
      assertRejected(answer, "approval_closed");
    }
  });

  it("drops the prompts of two sessions in one tab", async () => {
    const { fake, tab, ask } = setup();
    const first = await ask("s1");
    const second = await ask("s2", "https://b.example/");
    fake.removeTab(tab.id);
    await flush();
    assertRejected(first.answer, "approval_closed");
    assertRejected(second.answer, "approval_closed");
  });

  it("ignores events of other tabs", async () => {
    const { fake, access, ask } = setup();
    const other = fake.openTab();
    await ask();
    fake.navigateByUser(other.id, "https://b.example/");
    fake.removeTab(other.id);
    assert.equal(access.openPrompt("s1")?.waiting, true);
  });
});

describe("anyPromptOpen", () => {
  it("is true while a prompt of any session is open, and false once each is answered or closed", async () => {
    const { fake, access, tab, ask } = setup();
    assert.equal(access.anyPromptOpen(), false);
    const other = fake.openTab();
    await ask("s1");
    assert.equal(access.anyPromptOpen(), true);
    await ask("s2", "https://b.example/page", other.id);
    connect(fake, tab.id).deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.equal(access.openPrompt("s1"), undefined);
    assert.equal(access.anyPromptOpen(), true);
    fake.removeTab(other.id);
    await flush();
    assert.equal(access.anyPromptOpen(), false);
  });
});

describe("askedUrl", () => {
  it("names what an answered prompt asked about while its tab shows it, to its session only", async () => {
    const { fake, access, tab, ask } = setup();
    await ask();
    const page = connect(fake, tab.id);
    assert.equal(access.askedUrl("s1", await fake.browser.tabs.get(tab.id)), undefined);
    page.deliver({ type: "answer", answer: "no", readOnly: false });
    await flush();
    const shown = await fake.browser.tabs.get(tab.id);
    assert.equal(access.askedUrl("s1", shown), "https://a.example/page");
    assert.equal(access.askedUrl("s2", shown), undefined);
    assert.equal(access.askedUrl("s1", { ...shown, url: "https://a.example/page" }), undefined);
    const other = fake.openTab({ url: shown.url ?? "" });
    assert.equal(access.askedUrl("s1", await fake.browser.tabs.get(other.id)), undefined);
    await fake.browser.tabs.reload(tab.id);
    await flush();
    assert.equal(access.askedUrl("s1", shown), "https://a.example/page");
    fake.navigateByUser(tab.id, "https://b.example/");
    assert.equal(access.askedUrl("s1", shown), undefined);
  });

  it("forgets an answered prompt when its tab closes", async () => {
    const { fake, access, tab, ask } = setup();
    await ask();
    connect(fake, tab.id).deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    const shown = await fake.browser.tabs.get(tab.id);
    assert.equal(access.askedUrl("s1", shown), "https://a.example/page");
    fake.removeTab(tab.id);
    assert.equal(access.askedUrl("s1", shown), undefined);
  });
});

describe("endSession", () => {
  it("forgets the session's answers and closes its open prompt without counting", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    sessions.set("s1", {
      allowed: new Set(["https://b.example"]),
      refused: new Set(["https://c.example"]),
      closed: 1,
    });
    sessions.set("s2", state(["https://b.example"]));
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    access.endSession("s1");
    await flush();
    assertRejected(answer, "approval_closed");
    assert.deepEqual(page.posted, [{ type: "ended" }]);
    assert.equal(sessions.has("s1"), false);
    assert.equal(sessions.has("s2"), true);
    assert.equal(access.openPrompt("s1"), undefined);
    assert.deepEqual(await access.check("s1", "https://c.example/"), { decision: "ask" });
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.equal(sessions.has("s1"), false);
  });

  it("tells onWithdraw of each site the session allowed, as ended", () => {
    const withdrawn: [string, string, WithdrawCause][] = [];
    const { access, sessions } = setup((session, site, cause) =>
      withdrawn.push([session, site, cause]),
    );
    sessions.set("s1", {
      allowed: new Set(["https://a.example", "https://b.example"]),
      refused: new Set(["https://c.example"]),
      closed: 1,
    });
    sessions.set("s2", state(["https://d.example"]));
    access.endSession("s1");
    access.endSession("s3");
    assert.deepEqual(withdrawn, [
      ["s1", "https://a.example", "end"],
      ["s1", "https://b.example", "end"],
    ]);
  });

  it("tells onWithdraw only once the session and its prompt are gone", async () => {
    const seen: { site: string; prompt: boolean; session: boolean }[] = [];
    const { access, sessions, ask } = setup((session, site) =>
      seen.push({
        site,
        prompt: access.openPrompt(session) !== undefined,
        session: sessions.has(session),
      }),
    );
    sessions.set("s1", {
      allowed: new Set(["https://b.example"]),
      refused: new Set(["https://c.example"]),
      closed: 1,
    });
    await ask();
    access.endSession("s1");
    sessions.set("s2", state(["https://b.example"]));
    access.forget("s2", "https://b.example");
    assert.deepEqual(seen, [
      { site: "https://b.example", prompt: false, session: false },
      { site: "https://b.example", prompt: false, session: false },
    ]);
  });

  it("shows no prompt for an ask that was checking when its session ended", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    const shown = fake.tabs.get(tab.id)?.url;
    sessions.set("s1", state(["https://b.example"]));
    const asked = ask();
    access.endSession("s1");
    await assert.rejects(asked, {
      code: "approval_closed",
      message: "The session ended before Foxleash could ask whether to allow https://a.example.",
    });
    assert.equal(access.openPrompt("s1"), undefined);
    assert.equal(fake.tabs.get(tab.id)?.url, shown);
    assert.equal(sessions.has("s1"), false);
    // A session that reconnects with the id is asked; another session's end refuses nothing.
    const again = ask();
    access.endSession("s2");
    await again;
    assert.equal(access.openPrompt("s1")?.site, "https://a.example");
  });

  it("refuses an ask whose request was dispatched before its session ended", async () => {
    const { fake, access, sessions, tab } = setup();
    const shown = fake.tabs.get(tab.id)?.url;
    const url = "https://a.example/page";
    sessions.set("s1", state(["https://b.example"]));
    const generation = access.generation("s1");
    assert.deepEqual(await access.check("s1", url), { decision: "ask" });
    access.endSession("s1");
    await assert.rejects(access.ask("s1", url, tab.id, { generation }), {
      code: "approval_closed",
      message: "The session ended before Foxleash could ask whether to allow https://a.example.",
    });
    assert.equal(access.openPrompt("s1"), undefined);
    assert.equal(fake.tabs.get(tab.id)?.url, shown);
    assert.equal(sessions.has("s1"), false);
    await access.ask("s1", url, tab.id, { generation: access.generation("s1") });
    assert.equal(access.openPrompt("s1")?.site, "https://a.example");
  });

  it("does not join a prompt the reconnected session opened from a request dispatched before the end", async () => {
    const { fake, access, groups, timers, tab, ask } = setup();
    const old = access.generation("s1");
    access.endSession("s1");
    await ask("s1", "https://a.example/page");
    connect(fake, tab.id);
    timers.advance(APPROVAL_WAIT_MS);
    const reconnected = access.openPrompt("s1");
    assert.deepEqual(reconnected, {
      tabId: tab.id,
      site: "https://a.example",
      url: "https://a.example/page",
      waiting: false,
      place: askedIn(tab.id),
    });
    const other = await groups.createTab("s1", { url: "about:blank", active: false }, PASS);
    const updates = fake.tabUpdates.length;
    fake.windowUpdates.length = 0;
    const closed = {
      code: "approval_closed",
      message: "The session ended before Foxleash could ask whether to allow https://a.example.",
    };
    await assert.rejects(
      access.ask("s1", "https://a.example/other", other.id, { generation: old }),
      closed,
    );
    await assert.rejects(
      access.ask("s1", "https://a.example/page", tab.id, { generation: old }),
      closed,
    );
    assert.deepEqual(access.openPrompt("s1"), reconnected);
    assert.equal(fake.tabs.get(other.id)?.url, "about:blank");
    assert.equal(fake.tabUpdates.length, updates);
    assert.deepEqual(fake.windowUpdates, []);
    const joined = await access.ask("s1", "https://a.example/other", other.id, {
      generation: access.generation("s1"),
    });
    assert.equal(joined.promptInTab, false);
    assert.equal(access.openPrompt("s1")?.waiting, true);
  });

  it("counts each end of a session", () => {
    const { access } = setup();
    assert.equal(access.generation("unknown"), 0);
    access.endSession("s1");
    access.endSession("s1");
    assert.equal(access.generation("s1"), 2);
    assert.equal(access.generation("s2"), 0);
  });

  it("ends a session without a prompt", () => {
    const { access, sessions } = setup();
    sessions.set("s1", state([]));
    access.endSession("s1");
    access.endSession("s3");
    assert.equal(sessions.size, 0);
  });

  it("keeps __proto__ an ordinary session id for answers", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    await ask("__proto__");
    connect(fake, tab.id).deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.deepEqual(sessions.get("__proto__"), state(["https://a.example"]));
    assert.deepEqual(await access.check("constructor", "https://a.example/"), {
      decision: "ask",
    });
  });
});

describe("sessionAnswers", () => {
  it("lists each session's answers with its tab count, in the order the sessions answered", async () => {
    const { fake, access, sessions, groups, tab } = setup();
    sessions.set("s2", {
      allowed: new Set(["https://c.example", "https://a.example"]),
      refused: new Set(["https://d.example", "https://b.example"]),
      closed: 2,
    });
    sessions.set("s1", { allowed: new Set(), refused: new Set(), closed: 1 });
    sessions.set("s3", { allowed: new Set(), refused: new Set(["https://e.example"]), closed: 0 });
    await groups.ensureGroup("s2", tab);
    await groups.ensureGroup("s2", fake.openTab());
    await groups.ensureGroup("s1", fake.openTab());
    assert.deepEqual(await access.sessionAnswers(), [
      {
        session: "s2",
        label: "session with 2 tabs",
        allowed: ["https://a.example", "https://c.example"],
        readOnly: [],
        refused: ["https://b.example", "https://d.example"],
        closed: 2,
        stopped: false,
      },
      {
        session: "s1",
        label: "session with 1 tab",
        allowed: [],
        readOnly: [],
        refused: [],
        closed: 1,
        stopped: false,
      },
      {
        session: "s3",
        label: "session with no tabs",
        allowed: [],
        readOnly: [],
        refused: ["https://e.example"],
        closed: 0,
        stopped: false,
      },
    ]);
  });

  it("leaves out sessions that hold no answer", async () => {
    const { access, sessions } = setup();
    sessions.set("s1", { allowed: new Set(), refused: new Set(), closed: 0 });
    sessions.set("s2", state(["https://a.example"]));
    assert.deepEqual(
      (await access.sessionAnswers()).map((entry) => entry.session),
      ["s2"],
    );
  });

  it("lists the sites a session may only read, sorted, and only among its allowed sites", async () => {
    const { access, sessions } = setup();
    const a = "https://a.example";
    const b = "https://b.example";
    const c = "https://c.example";
    const d = "https://d.example";
    sessions.set("s1", {
      allowed: new Set([c, a, b]),
      readOnly: new Set([c, a, d]),
      refused: new Set(),
      closed: 0,
    });
    sessions.set("s2", state(["https://e.example"]));
    assert.deepEqual(
      (await access.sessionAnswers()).map(({ session, readOnly }) => [session, readOnly]),
      [
        ["s1", ["https://a.example", "https://c.example"]],
        ["s2", []],
      ],
    );
  });

  it("labels a session whose group was closed, or whose tabs cannot be read, as having no tabs", async () => {
    const { fake, access, sessions, groups, tab } = setup();
    sessions.set("s1", state(["https://a.example"]));
    const groupId = await groups.ensureGroup("s1", tab);
    const query = fake.browser.tabs.query;
    fake.browser.tabs.query = async () => {
      throw new Error("tabs are unavailable");
    };
    assert.equal((await access.sessionAnswers())[0]?.label, "session with no tabs");
    fake.browser.tabs.query = query;
    assert.equal((await access.sessionAnswers())[0]?.label, "session with 1 tab");
    fake.closeGroup(groupId);
    assert.equal((await access.sessionAnswers())[0]?.label, "session with no tabs");
  });

  it("shows the answers as they were when it was called", async () => {
    const { access, sessions } = setup();
    const held: SessionState = { allowed: new Set(), refused: new Set(), closed: 1 };
    sessions.set("s1", held);
    const listed = access.sessionAnswers();
    held.closed = 3;
    held.allowed.add("https://a.example");
    held.readOnly = new Set(["https://a.example"]);
    assert.deepEqual(await listed, [
      {
        session: "s1",
        label: "session with no tabs",
        allowed: [],
        readOnly: [],
        refused: [],
        closed: 1,
        stopped: false,
      },
    ]);
  });
});

describe("forget", () => {
  it("tells onWithdraw once when it forgets an allowed site, and only then, as forgotten", () => {
    const withdrawn: [string, string, WithdrawCause][] = [];
    const { access, sessions } = setup((session, site, cause) =>
      withdrawn.push([session, site, cause]),
    );
    sessions.set("s1", {
      allowed: new Set(["https://a.example"]),
      refused: new Set(["https://b.example"]),
      closed: 1,
    });
    access.forget("s1", "https://b.example");
    access.forget("s1", "closed");
    access.forget("s1", "https://c.example");
    access.forget("s2", "https://a.example");
    assert.deepEqual(withdrawn, []);
    access.forget("s1", "https://a.example");
    access.forget("s1", "https://a.example");
    assert.deepEqual(withdrawn, [["s1", "https://a.example", "forget"]]);
  });

  it("tells every listener, in the order added, of each allowed site that ends", () => {
    const told: string[] = [];
    const { access, sessions } = setup((session, site) => told.push(`first ${session} ${site}`));
    access.onWithdraw((session, site) => told.push(`second ${session} ${site}`));
    sessions.set("s1", {
      allowed: new Set(["https://a.example", "https://b.example"]),
      refused: new Set(["https://c.example"]),
      closed: 1,
    });
    access.forget("s1", "https://c.example");
    access.forget("s1", "closed");
    access.forget("s1", "https://a.example");
    sessions.set("s1", {
      allowed: new Set(["https://b.example"]),
      refused: new Set(["https://d.example"]),
      closed: 2,
    });
    access.endSession("s1");
    assert.deepEqual(told, [
      "first s1 https://a.example",
      "second s1 https://a.example",
      "first s1 https://b.example",
      "second s1 https://b.example",
    ]);
  });

  it("forgets an allowed site, so the session is asked again and its tabs are redacted", async () => {
    const { access, sessions } = setup();
    sessions.set("s1", state(["https://a.example", "https://b.example"]));
    access.forget("s1", "https://a.example");
    assert.deepEqual(sessions.get("s1"), state(["https://b.example"]));
    const current = await access.view("s1");
    assert.equal(current.allowed("https://a.example/"), false);
    assert.equal(current.tabInfo(tab({ url: "https://a.example/x" })).title, "");
    assert.deepEqual(await access.check("s1", "https://a.example/"), { decision: "ask" });
    assert.deepEqual(await access.check("s1", "https://b.example/"), { decision: "allowed" });
  });

  it("forgets an allowed site's read-only mode with it", async () => {
    const { access, sessions } = setup();
    sessions.set("s1", {
      allowed: new Set(["https://a.example", "https://b.example"]),
      readOnly: new Set(["https://a.example", "https://b.example"]),
      refused: new Set(),
      closed: 0,
    });
    access.forget("s1", "https://a.example");
    assert.deepEqual(sessions.get("s1"), {
      allowed: new Set(["https://b.example"]),
      readOnly: new Set(["https://b.example"]),
      refused: new Set(),
      closed: 0,
    });
    access.forget("s1", "closed");
    assert.deepEqual(sessions.get("s1")?.readOnly, new Set(["https://b.example"]));
  });

  it("forgets a refused site, so the session is asked for it again", async () => {
    const { access, sessions } = setup();
    sessions.set("s1", {
      allowed: new Set(),
      refused: new Set(["https://a.example", "https://b.example"]),
      closed: 0,
    });
    access.forget("s1", "https://a.example");
    assert.deepEqual(await access.check("s1", "https://a.example/"), { decision: "ask" });
    await assert.rejects(access.check("s1", "https://b.example/"), { code: "site_refused" });
  });

  it("restores a spent budget by forgetting one refusal or the closed prompts", async () => {
    const { access, sessions } = setup();
    sessions.set("s1", {
      allowed: new Set(),
      refused: new Set(["https://a.example", "https://b.example"]),
      closed: 1,
    });
    await assert.rejects(access.check("s1", "https://c.example/"), { message: BUDGET });
    access.forget("s1", "https://a.example");
    assert.deepEqual(await access.check("s1", "https://c.example/"), { decision: "ask" });

    sessions.set("s2", { allowed: new Set(), refused: new Set(), closed: 3 });
    await assert.rejects(access.check("s2", "https://c.example/"), { message: BUDGET });
    access.forget("s2", "closed");
    assert.deepEqual(sessions.get("s2"), undefined);
    assert.deepEqual(await access.check("s2", "https://c.example/"), { decision: "ask" });
  });

  it("asks a session again whose prompts were answered and closed", async () => {
    const { fake, access, tab, ask } = setup();
    await ask("s1", "https://a.example/");
    connect(fake, tab.id).deliver({ type: "answer", answer: "no", readOnly: false });
    for (const site of ["https://b.example/", "https://c.example/"]) {
      const next = fake.openTab();
      await ask("s1", site, next.id);
      connect(fake, next.id);
      fake.removeTab(next.id);
    }
    await assert.rejects(access.check("s1", "https://d.example/"), { message: BUDGET });
    access.forget("s1", "closed");
    assert.deepEqual(await access.check("s1", "https://d.example/"), { decision: "ask" });
    await rejectsWith(access.check("s1", "https://a.example/"), "site_refused");
    access.forget("s1", "https://a.example");
    assert.deepEqual(await access.check("s1", "https://a.example/"), { decision: "ask" });
  });

  it("keeps the session's other answers and drops its entry once it holds none", () => {
    const { access, sessions } = setup();
    sessions.set("s1", {
      allowed: new Set(["https://a.example"]),
      refused: new Set(["https://b.example"]),
      closed: 2,
    });
    access.forget("s1", "closed");
    assert.deepEqual(sessions.get("s1"), {
      allowed: new Set(["https://a.example"]),
      refused: new Set(["https://b.example"]),
      closed: 0,
    });
    access.forget("s1", "https://b.example");
    assert.deepEqual(sessions.get("s1"), state(["https://a.example"]));
    access.forget("s1", "https://c.example");
    assert.deepEqual(sessions.get("s1"), state(["https://a.example"]));
    access.forget("s1", "https://a.example");
    assert.equal(sessions.has("s1"), false);
  });

  it("does nothing for an unknown session and never allows a site", async () => {
    const { access, sessions } = setup();
    access.forget("s1", "https://a.example");
    access.forget("s1", "closed");
    assert.equal(sessions.size, 0);
    sessions.set("s2", { allowed: new Set(), refused: new Set(), closed: 1 });
    access.forget("s2", "https://a.example");
    assert.deepEqual(sessions.get("s2"), {
      allowed: new Set(),
      refused: new Set(),
      closed: 1,
    });
    assert.deepEqual(await access.check("s2", "https://a.example/"), { decision: "ask" });
  });
});

describe("siteStates", () => {
  it("gives each site its state, blocked before allowed and refused, allowed before refused", async () => {
    const { fake, access, sessions } = setup();
    await fake.browser.storage.local.set({ blocklist: ["b.example", "e.example"] });
    await grantSite(fake.browser, "https://a.example");
    await grantSite(fake.browser, "https://b.example");
    sessions.set("s1", {
      allowed: new Set(["https://c.example", "https://e.example"]),
      refused: new Set(["https://a.example", "https://b.example", "https://d.example"]),
      closed: 0,
    });
    const sites = [
      "https://f.example",
      "https://a.example",
      "https://b.example",
      "https://c.example",
      "https://d.example",
      "https://e.example",
    ];
    const states = await access.siteStates("s1", sites);
    assert.deepEqual(
      [...states],
      [
        ["https://f.example", "askable"],
        ["https://a.example", "allowed"],
        ["https://b.example", "blocked"],
        ["https://c.example", "allowed"],
        ["https://d.example", "refused"],
        ["https://e.example", "blocked"],
      ],
    );
  });

  it("gives an allowed site the session may only read read_only, the session's answer deciding", async () => {
    const { fake, access, sessions } = setup();
    await grantSites(fake.browser, [
      { site: "https://stored-read.example", readOnly: true },
      { site: "https://stored-full.example", readOnly: false },
      { site: "https://answered-full.example", readOnly: true },
    ]);
    sessions.set("s1", {
      allowed: new Set(["https://answered-read.example", "https://answered-full.example"]),
      readOnly: new Set(["https://answered-read.example"]),
      refused: new Set(),
      closed: 0,
    });
    const sites = [
      "https://stored-read.example",
      "https://stored-full.example",
      "https://answered-read.example",
      "https://answered-full.example",
    ];
    assert.deepEqual(
      [...(await access.siteStates("s1", sites))],
      [
        ["https://stored-read.example", "read_only"],
        ["https://stored-full.example", "allowed"],
        ["https://answered-read.example", "read_only"],
        ["https://answered-full.example", "allowed"],
      ],
    );
  });

  it("changes nothing, and creates no entry for a session without answers", async () => {
    const { fake, access, sessions } = setup();
    const stored = await fake.browser.storage.local.get(null);
    const states = await access.siteStates("s1", ["https://a.example"]);
    assert.deepEqual([...states], [["https://a.example", "askable"]]);
    assert.equal(sessions.has("s1"), false);
    assert.deepEqual(await fake.browser.storage.local.get(null), stored);
  });
});

describe("allowForSession", () => {
  it("allows the askable sites for the session only, each once, and stores nothing", async () => {
    const { fake, access, sessions } = setup();
    await fake.browser.storage.local.set({ blocklist: ["b.example"] });
    await grantSite(fake.browser, "https://c.example");
    sessions.set("s1", {
      allowed: new Set(),
      refused: new Set(["https://d.example"]),
      closed: 0,
    });
    const stored = await fake.browser.storage.local.get(null);
    const granted = await access.allowForSession(
      "s1",
      [
        "https://e.example",
        "https://b.example",
        "https://c.example",
        "https://d.example",
        "https://a.example",
        "https://e.example",
      ],
      () => true,
    );
    assert.deepEqual(granted, ["https://e.example", "https://a.example"]);
    assert.deepEqual(sessions.get("s1"), {
      allowed: new Set(["https://e.example", "https://a.example"]),
      refused: new Set(["https://d.example"]),
      closed: 0,
    });
    assert.deepEqual(await fake.browser.storage.local.get(null), stored);
    assert.equal((await readSettings(fake.browser)).sites.includes("https://a.example"), false);
    assert.deepEqual(await access.check("s1", "https://a.example/"), { decision: "allowed" });
    assert.deepEqual(await access.check("s2", "https://a.example/"), { decision: "ask" });
  });

  it("allows the sites in readOnly for reading only and the others in full, storing nothing", async () => {
    const { fake, access, sessions } = setup();
    const stored = await fake.browser.storage.local.get(null);
    const granted = await access.allowForSession(
      "s1",
      ["https://read.example", "https://full.example"],
      () => true,
      { readOnly: new Set(["https://read.example", "https://other.example"]) },
    );
    assert.deepEqual(granted, ["https://read.example", "https://full.example"]);
    assert.deepEqual(sessions.get("s1"), {
      ...state(["https://read.example", "https://full.example"]),
      readOnly: new Set(["https://read.example"]),
    });
    assert.deepEqual(await fake.browser.storage.local.get(null), stored);
    const view = await access.view("s1");
    assert.equal(view.readOnly("https://read.example/a"), true);
    assert.equal(view.readOnly("https://full.example/a"), false);
    assert.deepEqual(
      [...(await access.siteStates("s1", ["https://read.example", "https://full.example"]))],
      [
        ["https://read.example", "read_only"],
        ["https://full.example", "allowed"],
      ],
    );
  });

  it("holds a site in readOnly that only a stored grant allows in full for reading only, storing nothing", async () => {
    const { fake, access, sessions } = setup();
    await grantSites(fake.browser, [
      { site: "https://stored.example", readOnly: false },
      { site: "https://other.example", readOnly: false },
    ]);
    const stored = await fake.browser.storage.local.get(null);
    const sites = ["https://stored.example", "https://other.example"];
    const granted = await access.allowForSession("s1", sites, () => true, {
      readOnly: new Set(["https://stored.example"]),
    });
    assert.deepEqual(granted, ["https://stored.example"]);
    assert.deepEqual(sessions.get("s1"), {
      ...state(["https://stored.example"]),
      readOnly: new Set(["https://stored.example"]),
    });
    assert.deepEqual(await fake.browser.storage.local.get(null), stored);
    assert.deepEqual(
      [...(await access.siteStates("s1", sites))],
      [
        ["https://stored.example", "read_only"],
        ["https://other.example", "allowed"],
      ],
    );
    assert.equal((await access.view("s2")).readOnly("https://stored.example/a"), false);
  });

  it("leaves the grant and mode of any other site it does not allow as they are", async () => {
    const { fake, access, sessions } = setup();
    await grantSites(fake.browser, [
      { site: "https://stored-read.example", readOnly: true },
      { site: "https://blocked.example", readOnly: false },
      { site: "https://held.example", readOnly: false },
    ]);
    await fake.browser.storage.local.set({ blocklist: ["blocked.example"] });
    sessions.set("s1", {
      allowed: new Set(["https://held.example", "https://held-read.example"]),
      readOnly: new Set(["https://held-read.example"]),
      refused: new Set(),
      closed: 0,
    });
    const stored = await fake.browser.storage.local.get(null);
    const sites = [
      "https://stored-read.example",
      "https://blocked.example",
      "https://held.example",
      "https://held-read.example",
    ];
    const granted = await access.allowForSession("s1", sites, () => true, {
      readOnly: new Set(sites),
    });
    assert.deepEqual(granted, []);
    assert.deepEqual(sessions.get("s1"), {
      allowed: new Set(["https://held.example", "https://held-read.example"]),
      readOnly: new Set(["https://held-read.example"]),
      refused: new Set(),
      closed: 0,
    });
    assert.deepEqual(await fake.browser.storage.local.get(null), stored);
    assert.deepEqual(
      [...(await access.siteStates("s1", sites))],
      [
        ["https://stored-read.example", "read_only"],
        ["https://blocked.example", "blocked"],
        ["https://held.example", "allowed"],
        ["https://held-read.example", "read_only"],
      ],
    );
  });

  it("allows an upgrade allowed for reading only in full for the session only, storing nothing", async () => {
    const { fake, access, sessions } = setup();
    const STORED_READ = "https://stored-read.example";
    const HELD_READ = "https://held-read.example";
    await grantSites(fake.browser, [{ site: STORED_READ, readOnly: true }]);
    sessions.set("s1", {
      allowed: new Set([HELD_READ]),
      readOnly: new Set([HELD_READ]),
      refused: new Set(),
      closed: 0,
    });
    const heard: string[] = [];
    access.onGrant((session, site) => heard.push(`${session} ${site}`));
    const stored = await fake.browser.storage.local.get(null);
    const sites = [STORED_READ, HELD_READ];
    const granted = await access.allowForSession("s1", [...sites, STORED_READ], () => true, {
      upgrade: new Set(sites),
    });
    assert.deepEqual(granted, sites);
    assert.deepEqual(heard, [`s1 ${STORED_READ}`, `s1 ${HELD_READ}`]);
    assert.deepEqual(sessions.get("s1"), {
      allowed: new Set([HELD_READ, STORED_READ]),
      readOnly: new Set(),
      refused: new Set(),
      closed: 0,
    });
    assert.deepEqual(await fake.browser.storage.local.get(null), stored);
    assert.deepEqual(
      [...(await access.siteStates("s1", sites))],
      [
        [STORED_READ, "allowed"],
        [HELD_READ, "allowed"],
      ],
    );
    assert.equal((await access.view("s2")).readOnly(`${STORED_READ}/a`), true);
    assert.equal((await access.view("s2")).allowed(`${HELD_READ}/a`), false);
  });

  it("allows no upgrade that is not allowed for reading only, or that is also in readOnly", async () => {
    const { fake, access, sessions } = setup();
    await grantSites(fake.browser, [
      { site: "https://stored-full.example", readOnly: false },
      { site: "https://blocked.example", readOnly: true },
      { site: "https://both.example", readOnly: true },
    ]);
    await fake.browser.storage.local.set({ blocklist: ["blocked.example"] });
    sessions.set("s1", {
      allowed: new Set(["https://held-full.example"]),
      refused: new Set(["https://refused.example"]),
      closed: 0,
    });
    const before = structuredClone(sessions.get("s1"));
    const stored = await fake.browser.storage.local.get(null);
    const heard: string[] = [];
    access.onGrant((session, site) => heard.push(`${session} ${site}`));
    const sites = [
      "https://askable.example",
      "https://stored-full.example",
      "https://held-full.example",
      "https://blocked.example",
      "https://refused.example",
      "https://both.example",
    ];
    const granted = await access.allowForSession("s1", sites, () => true, {
      upgrade: new Set(sites),
      readOnly: new Set(["https://both.example"]),
    });
    assert.deepEqual(granted, []);
    assert.deepEqual(heard, []);
    assert.deepEqual(sessions.get("s1"), before);
    assert.deepEqual(await fake.browser.storage.local.get(null), stored);
    assert.deepEqual(
      [...(await access.siteStates("s1", sites))],
      [
        ["https://askable.example", "askable"],
        ["https://stored-full.example", "allowed"],
        ["https://held-full.example", "allowed"],
        ["https://blocked.example", "blocked"],
        ["https://refused.example", "refused"],
        ["https://both.example", "read_only"],
      ],
    );
  });

  it("allows no upgrade when the session ended while the settings were read", async () => {
    const { fake, access, sessions } = setup();
    await grantSites(fake.browser, [{ site: "https://a.example", readOnly: true }]);
    const granted = await access.allowForSession("s1", ["https://a.example"], () => false, {
      upgrade: new Set(["https://a.example"]),
    });
    assert.deepEqual(granted, []);
    assert.equal(sessions.has("s1"), false);
  });

  it("never allows a site whose host is not plain", async () => {
    const { access, sessions } = setup();
    const granted = await access.allowForSession(
      "s1",
      [...NOT_PLAIN_SITES, "https://a.example"],
      () => true,
    );
    assert.deepEqual(granted, ["https://a.example"]);
    assert.deepEqual(sessions.get("s1")?.allowed, new Set(["https://a.example"]));
    for (const site of NOT_PLAIN_SITES) {
      await assert.rejects(
        access.check("s1", `${site}/a`),
        { code: "invalid_url", message: NOT_PLAIN },
        site,
      );
    }
  });

  it("never allows a string that is not exactly an http or https site", async () => {
    const { access, sessions } = setup();
    const granted = await access.allowForSession(
      "s1",
      ["javascript:alert(1)", "https://a.example/path", "HTTPS://A.EXAMPLE", "a.example", ""],
      () => true,
    );
    assert.deepEqual(granted, []);
    assert.equal(sessions.has("s1"), false);
  });

  it("allows nothing when the session ended while the settings were read", async () => {
    const { fake, access, sessions } = setup();
    let open = true;
    const held = Promise.withResolvers<void>();
    const get = fake.browser.storage.local.get;
    fake.browser.storage.local.get = async (keys) => {
      await held.promise;
      return get(keys);
    };
    const granting = access.allowForSession("s1", ["https://a.example"], () => open);
    await flush();
    access.endSession("s1");
    open = false;
    held.resolve();
    assert.deepEqual(await granting, []);
    assert.equal(sessions.has("s1"), false);
  });

  it("rejects, allowing nothing, when the settings cannot be read", async () => {
    const { fake, access, sessions } = setup();
    fake.browser.storage.local.get = async () => {
      throw new Error("Storage is gone");
    };
    await assert.rejects(
      access.allowForSession("s1", ["https://a.example"], () => true),
      /Storage is gone/,
    );
    assert.equal(sessions.has("s1"), false);
  });
});

describe("refuseIfStoppedAsking", () => {
  it("refuses once the session's refused and closed prompts reach three", () => {
    const { access, sessions } = setup();
    access.refuseIfStoppedAsking("s1");
    assert.equal(sessions.has("s1"), false);
    sessions.set("s1", {
      allowed: new Set(["https://c.example"]),
      refused: new Set(["https://a.example"]),
      closed: 1,
    });
    access.refuseIfStoppedAsking("s1");
    sessions.set("s1", { allowed: new Set(), refused: new Set(["https://a.example"]), closed: 2 });
    assert.throws(() => access.refuseIfStoppedAsking("s1"), {
      code: "site_refused",
      message: BUDGET,
    });
    access.refuseIfStoppedAsking("s2");
  });
});

describe("setMode", () => {
  const SITE = "https://a.example";
  const URL_A = "https://a.example/page";

  it("narrows and widens a site the session holds", async () => {
    const { access, sessions } = setup();
    sessions.set("s1", state([SITE, "https://b.example"]));
    assert.equal((await access.view("s1")).readOnly(URL_A), false);

    assert.equal(access.setMode("s1", SITE, true), true);
    assert.equal((await access.view("s1")).readOnly(URL_A), true);
    assert.equal((await access.view("s1")).readOnly("https://b.example/"), false);
    assert.deepEqual((await access.sessionAnswers())[0]?.readOnly, [SITE]);

    assert.equal(access.setMode("s1", SITE, false), true);
    assert.equal((await access.view("s1")).readOnly(URL_A), false);
    assert.equal((await access.view("s1")).allowed(URL_A), true);
    assert.deepEqual((await access.sessionAnswers())[0]?.readOnly, []);
    assert.deepEqual(sessions.get("s1")?.allowed, new Set([SITE, "https://b.example"]));
  });

  it("decides over a stored grant in the other mode, for that session only", async () => {
    const { fake, access, sessions } = setup();
    await grantSites(fake.browser, [{ site: SITE, readOnly: true }]);
    sessions.set("s1", { ...state([SITE]), readOnly: new Set([SITE]) });
    assert.equal((await access.view("s1")).readOnly(URL_A), true);
    assert.equal(access.setMode("s1", SITE, false), true);
    assert.equal((await access.view("s1")).readOnly(URL_A), false);
    assert.equal((await access.view("s2")).readOnly(URL_A), true);

    await grantSite(fake.browser, SITE);
    assert.equal((await access.view("s1")).readOnly(URL_A), false);
    assert.equal(access.setMode("s1", SITE, true), true);
    assert.equal((await access.view("s1")).readOnly(URL_A), true);
    assert.equal((await access.view("s2")).readOnly(URL_A), false);
  });

  it("returns true and changes nothing when the site is already in that mode", () => {
    const { access, sessions } = setup();
    sessions.set("s1", { ...state([SITE]), readOnly: new Set([SITE]) });
    assert.equal(access.setMode("s1", SITE, true), true);
    assert.deepEqual(sessions.get("s1"), { ...state([SITE]), readOnly: new Set([SITE]) });
  });

  it("changes nothing, and allows nothing, for a site the session does not hold", async () => {
    const { fake, access, sessions } = setup();
    await grantSite(fake.browser, "https://stored.example");
    const held = (): SessionState => ({
      allowed: new Set([SITE]),
      readOnly: new Set([SITE]),
      refused: new Set(["https://refused.example"]),
      closed: 1,
    });
    sessions.set("s1", held());
    for (const site of [
      "https://other.example",
      "https://refused.example",
      "closed",
      "https://stored.example",
      "__proto__",
    ]) {
      for (const readOnly of [true, false]) {
        assert.equal(access.setMode("s1", site, readOnly), false, site);
        assert.deepEqual(sessions.get("s1"), held(), site);
      }
    }
    assert.equal(access.setMode("s2", SITE, false), false);
    assert.equal(access.setMode("__proto__", SITE, false), false);
    assert.equal(sessions.has("s2"), false);
    assert.equal(sessions.has("__proto__"), false);
    assert.equal((await access.view("s1")).readOnly(URL_A), true);
  });

  it("changes nothing for a stopped session", () => {
    const { access, sessions } = setup();
    sessions.set("s1", state([SITE]));
    access.stop("s1");
    assert.equal(access.setMode("s1", SITE, true), false);
    assert.equal(sessions.has("s1"), false);
  });
});

describe("messages from the settings page", () => {
  it("switches a held site's mode on request, and only a held site's", async () => {
    const { fake, sessions } = setup();
    sessions.set("s1", state(["https://a.example"]));
    const mode = (site: string, readOnly: boolean) =>
      fake.sendMessage({ type: "mode", session: "s1", site, readOnly }, settingsPage(fake));
    assert.equal(await mode("https://a.example", true), true);
    assert.deepEqual(sessions.get("s1"), {
      ...state(["https://a.example"]),
      readOnly: new Set(["https://a.example"]),
    });
    assert.equal(await mode("https://b.example", true), false);
    assert.equal(
      await fake.browser.runtime.sendMessage({
        type: "mode",
        session: "s1",
        site: "https://a.example",
        readOnly: false,
      }),
      true,
    );
    assert.deepEqual(sessions.get("s1"), { ...state(["https://a.example"]), readOnly: new Set() });
    assert.equal(
      await fake.browser.runtime.sendMessage({
        type: "mode",
        session: "s2",
        site: "https://a.example",
        readOnly: false,
      }),
      false,
    );
    assert.equal(sessions.has("s2"), false);
  });

  it("answers the settings page with the session answers and forgets on request", async () => {
    const { fake, sessions } = setup();
    sessions.set("s1", {
      allowed: new Set(["https://a.example"]),
      refused: new Set(["https://b.example"]),
      closed: 0,
    });
    assert.deepEqual(await fake.sendMessage({ type: "session_answers" }, settingsPage(fake)), [
      {
        session: "s1",
        label: "session with no tabs",
        allowed: ["https://a.example"],
        readOnly: [],
        refused: ["https://b.example"],
        closed: 0,
        stopped: false,
      },
    ]);
    const forgot = fake.sendMessage(
      { type: "forget", session: "s1", site: "https://b.example" },
      settingsPage(fake),
    );
    assert.equal(await forgot, true);
    assert.deepEqual(sessions.get("s1"), state(["https://a.example"]));
  });

  it("answers through runtime.sendMessage, which sends as the settings page", async () => {
    const { fake, sessions } = setup();
    sessions.set("s1", { allowed: new Set(), refused: new Set(), closed: 2 });
    assert.equal(
      await fake.browser.runtime.sendMessage({ type: "forget", session: "s1", site: "closed" }),
      true,
    );
    assert.equal(sessions.has("s1"), false);
    assert.equal(await fake.browser.runtime.sendMessage({ type: "unknown" }), undefined);
  });

  it("listens from the moment it is created", () => {
    const fake = createFakeBrowser();
    createSiteAccess({
      browser: fake.browser,
      groups: createSessionGroups(fake.browser),
      sessions: new Map(),
      timers: createFakeTimers(),
    });
    assert.notEqual(fake.sendMessage({ type: "session_answers" }, settingsPage(fake)), undefined);
  });

  it("does not answer any other sender", async () => {
    const { fake, sessions } = setup();
    const options = fake.browser.runtime.getURL("options.html");
    const senders: MessageSender[] = [
      { id: "other@example.org", url: options },
      { url: options },
      { id: FAKE_EXTENSION_ID },
      { id: FAKE_EXTENSION_ID, url: `${fake.browser.runtime.getURL("approve.html")}?id=x` },
      { id: FAKE_EXTENSION_ID, url: "https://a.example/options.html" },
      { id: FAKE_EXTENSION_ID, url: `${options}?x` },
      { id: FAKE_EXTENSION_ID, url: `${options}#x` },
      { id: FAKE_EXTENSION_ID, url: options, tab: { id: 1 } },
    ];
    for (const sender of senders.slice(0, -1)) {
      sessions.set("s1", state(["https://a.example"]));
      assert.equal(fake.sendMessage({ type: "session_answers" }, sender), undefined);
      const forget = { type: "forget", session: "s1", site: "https://a.example" };
      assert.equal(fake.sendMessage(forget, sender), undefined);
      const mode = { type: "mode", session: "s1", site: "https://a.example", readOnly: true };
      assert.equal(fake.sendMessage(mode, sender), undefined);
      assert.deepEqual(sessions.get("s1"), state(["https://a.example"]), JSON.stringify(sender));
    }
    // The settings page in a tab is still the settings page.
    assert.notEqual(fake.sendMessage({ type: "session_answers" }, senders.at(-1) ?? {}), undefined);
  });

  it("does not answer messages it does not know", async () => {
    const { fake, sessions } = setup();
    sessions.set("s1", state(["https://a.example"]));
    const messages: unknown[] = [
      { type: "answers" },
      { type: "Session_answers" },
      "session_answers",
      null,
      42,
      ["session_answers"],
      { type: "forget", session: 1, site: "https://a.example" },
      { type: "forget", session: "s1", site: ["https://a.example"] },
      { type: "forget", session: "s1" },
      { type: "forget", site: "https://a.example" },
      { type: "mode", session: "s1", site: "https://a.example", readOnly: "true" },
      { type: "mode", session: "s1", site: "https://a.example", readOnly: 1 },
      { type: "mode", session: "s1", site: "https://a.example", readOnly: null },
      { type: "mode", session: "s1", site: "https://a.example" },
      { type: "mode", session: 1, site: "https://a.example", readOnly: true },
      { type: "mode", site: "https://a.example", readOnly: true },
      { type: "mode", session: "s1", site: ["https://a.example"], readOnly: true },
      { type: "mode", session: "s1", readOnly: true },
      { type: "Mode", session: "s1", site: "https://a.example", readOnly: true },
    ];
    for (const message of messages) {
      assert.equal(
        fake.sendMessage(message, settingsPage(fake)),
        undefined,
        JSON.stringify(message),
      );
    }
    assert.deepEqual(sessions.get("s1"), state(["https://a.example"]));
  });
});

function siteOfUrl(url: string): string {
  return new URL(url).origin;
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(
    promise,
    (error: unknown) => error instanceof ToolError && error.code === code,
  );
}

function setup(
  onWithdraw?: (session: string, site: string, cause: WithdrawCause) => void,
  notices?: (fake: FakeBrowser) => Pick<QuestionNotices, "show" | "clear">,
) {
  const fake = createFakeBrowser();
  const sessions: SessionMemory = new Map();
  const timers = createFakeTimers();
  const groups = createSessionGroups(fake.browser);
  const access = createSiteAccess({
    browser: fake.browser,
    groups,
    sessions,
    timers,
    ...(notices === undefined ? {} : { notices: notices(fake) }),
  });
  if (onWithdraw !== undefined) access.onWithdraw(onWithdraw);
  const tab = fake.openTab({ active: true });

  /** Asks in `tabId` and returns the approval with the prompt page's URL. */
  async function ask(
    session = "s1",
    url = "https://a.example/page",
    tabId = tab.id,
  ): Promise<{ approval: Approval; answer: Tracked; promptUrl: string }> {
    const generation = access.generation(session);
    const approval = await access.ask(session, url, tabId, { generation });
    return { approval, answer: track(approval.answer), promptUrl: fake.tabs.get(tabId)?.url ?? "" };
  }

  return { fake, sessions, access, timers, groups, tab, ask };
}

/** A notices stub recording what it was asked to show and clear. */
function recordNotices() {
  const shown: Question[] = [];
  const cleared: number[] = [];
  const notices = {
    show: (question: Question) => {
      shown.push(question);
    },
    clear: (tabId: number) => {
      cleared.push(tabId);
    },
  };
  return { create: () => notices, shown, cleared };
}

function settingsPage(fake: FakeBrowser): MessageSender {
  return { id: FAKE_EXTENSION_ID, url: fake.browser.runtime.getURL("options.html") };
}

function tab(fields: Partial<Tab>): Tab {
  return { id: 3, windowId: 1, active: true, title: "Title", status: "complete", ...fields };
}

function state(allowed: string[]): SessionState {
  return { allowed: new Set(allowed), refused: new Set(), closed: 0 };
}

interface Tracked {
  state: "pending" | "resolved" | "rejected";
  error: unknown;
}

function track(promise: Promise<void>): Tracked {
  const tracked: Tracked = { state: "pending", error: undefined };
  promise.then(
    () => {
      tracked.state = "resolved";
    },
    (error: unknown) => {
      tracked.state = "rejected";
      tracked.error = error;
    },
  );
  return tracked;
}

/** The prompt page in `tabId` connecting from `url`, the page that tab shows by default. */
function connect(fake: FakeBrowser, tabId: number, url?: string): FakePort {
  return fake.connectPage("approve", {
    id: FAKE_EXTENSION_ID,
    url: url ?? fake.tabs.get(tabId)?.url ?? "",
    tab: { id: tabId },
  });
}

/** Checks the rejection's code, its message when given, and its data: none unless given. */
function assertRejected(
  tracked: Tracked,
  code: string,
  message?: string,
  data?: ResponseErrorData,
): void {
  assert.equal(tracked.state, "rejected");
  assert.ok(tracked.error instanceof ToolError);
  assert.equal(tracked.error.code, code);
  if (message !== undefined) assert.equal(tracked.error.message, message);
  assert.deepEqual(tracked.error.data, data);
}

/** Replaces `storage.local.set` with one that waits for `release`. */
function holdWrites(fake: FakeBrowser): { release(): void; calls(): number } {
  const held = Promise.withResolvers<void>();
  const set = fake.browser.storage.local.set;
  let calls = 0;
  fake.browser.storage.local.set = async (items) => {
    calls += 1;
    await held.promise;
    return set(items);
  };
  return { release: () => held.resolve(), calls: () => calls };
}

/** The value stored for the site, its `grantedAt` replaced by "time" when it is a string. */
async function storedGrant(fake: FakeBrowser, site: string): Promise<unknown> {
  const value = (await fake.browser.storage.local.get(null))[`site:${site}`];
  if (typeof value === "object" && value !== null && "grantedAt" in value) {
    if (typeof value.grantedAt === "string") return { ...value, grantedAt: "time" };
  }
  return value;
}

/** Replaces `storage.local.get` with one that waits for `release`. */
function holdReads(fake: FakeBrowser): { release(): void; calls(): number } {
  const held = Promise.withResolvers<void>();
  const get = fake.browser.storage.local.get;
  let calls = 0;
  fake.browser.storage.local.get = async (keys) => {
    calls += 1;
    await held.promise;
    return get(keys);
  };
  return { release: () => held.resolve(), calls: () => calls };
}

/** A prompt tab made as tab_open makes it, with the session's window on. */
async function ownWindowPrompt(
  fake: FakeBrowser,
  access: SiteAccess,
  groups: SessionGroups,
): Promise<{ tab: Tab; promptUrl: string }> {
  await fake.browser.storage.local.set({ sessionWindow: true });
  const promptUrl = access.newPromptUrl();
  const tab = await groups.createTab(
    "s1",
    { url: promptUrl, active: false, discarded: true },
    PASS,
  );
  await groups.ensureGroup("s1", tab);
  return { tab, promptUrl };
}

/** Where the question about https://a.example is once its page connected, in `window`. */
function askedIn(tabId: number, window: "user" | "own" | "unknown" = "user"): string {
  const where = {
    user: " in the user's Firefox window",
    own: " in the session's own Firefox window",
    unknown: "",
  }[window];
  return `in the tab titled "Allow Foxleash on https://a.example?"${where} (tab id ${tabId})`;
}

function behind(tabId: number, window: "user" | "own" | "unknown" = "user"): string {
  return `Foxleash is asking the user whether to allow https://a.example ${askedIn(tabId, window)}, but that tab's Firefox window is not in front, so the user may not have seen the question. ${retry(tabId)}`;
}

function timedOut(tabId: number, window: "user" | "own" | "unknown" = "user"): string {
  return `Foxleash is still asking the user whether to allow https://a.example ${askedIn(tabId, window)}. ${retry(tabId)}`;
}

function retry(tabId: number): string {
  return `Write the user one line saying where the question is and to answer it there. Then, in the same turn, call navigate with tab id ${tabId} and the page's URL: that call waits up to 10 minutes for the answer and, once the user has allowed the site, loads the page in that tab. Do not end your turn to wait for the user. Only if the user closed that tab, call tab_open with the page's URL instead.`;
}

/** Counts `windows.get` calls from here on. */
function countWindowReads(fake: FakeBrowser): () => number {
  const get = fake.browser.windows.get;
  let calls = 0;
  fake.browser.windows.get = (windowId) => {
    calls += 1;
    return get(windowId);
  };
  return () => calls;
}

/** Replaces `windows.get` with one that waits for `release`. */
function holdWindowReads(fake: FakeBrowser): { release(): void; calls(): number } {
  const held = Promise.withResolvers<void>();
  const get = fake.browser.windows.get;
  let calls = 0;
  fake.browser.windows.get = async (windowId) => {
    calls += 1;
    await held.promise;
    return get(windowId);
  };
  return { release: () => held.resolve(), calls: () => calls };
}

describe("onGrant", () => {
  /** The grants each listener heard, with whether the prompt was closed and the answer settled then. */
  function listen(access: SiteAccess, answer?: () => Tracked): string[] {
    const heard: string[] = [];
    access.onGrant((session, site) => {
      const open = access.openPrompt(session) !== undefined;
      heard.push(`${session} ${site} open:${open} answer:${answer?.().state ?? "-"}`);
    });
    return heard;
  }

  it("tells of a site a prompt answered once allows, after the prompt is settled", async () => {
    const { fake, access, tab, ask } = setup();
    const { answer } = await ask();
    const heard = listen(access, () => answer);
    connect(fake, tab.id).deliver({ type: "answer", answer: "once", readOnly: false });
    assert.deepEqual(heard, ["s1 https://a.example open:false answer:pending"]);
    await flush();
    assert.equal(answer.state, "resolved");
  });

  it("tells of a site an answer always allows once it is saved, and of nothing before", async () => {
    const { fake, access, tab, ask } = setup();
    await ask();
    const heard = listen(access);
    const writes = holdWrites(fake);
    connect(fake, tab.id).deliver({ type: "answer", answer: "always", readOnly: false });
    await flush();
    assert.deepEqual(heard, []);
    writes.release();
    await flush();
    assert.deepEqual(heard, ["s1 https://a.example open:false answer:-"]);
  });

  it("tells of nothing for a refusal, a closed prompt, a failed save or a site already allowed", async () => {
    const refused = setup();
    await refused.ask();
    const heard = listen(refused.access);
    connect(refused.fake, refused.tab.id).deliver({
      type: "answer",
      answer: "no",
      readOnly: false,
    });
    await flush();

    const dropped = setup();
    await dropped.ask();
    dropped.access.onGrant((session, site) => heard.push(`${session} ${site}`));
    const writes = holdWrites(dropped.fake);
    connect(dropped.fake, dropped.tab.id).deliver({
      type: "answer",
      answer: "always",
      readOnly: false,
    });
    dropped.fake.removeTab(dropped.tab.id);
    writes.release();
    await flush();

    const failed = setup();
    await failed.ask();
    failed.access.onGrant((session, site) => heard.push(`${session} ${site}`));
    failed.fake.failNextSet();
    connect(failed.fake, failed.tab.id).deliver({
      type: "answer",
      answer: "always",
      readOnly: false,
    });
    await flush();

    const again = setup();
    await again.ask();
    again.access.onGrant((session, site) => heard.push(`${session} ${site}`));
    again.sessions.set("s1", state(["https://a.example"]));
    connect(again.fake, again.tab.id).deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.deepEqual(heard, []);
  });

  it("tells of each site allowForSession allows, and of none when it allows nothing", async () => {
    const { fake, access, sessions } = setup();
    await grantSite(fake.browser, "https://c.example");
    sessions.set("s1", state(["https://d.example"]));
    const heard: string[] = [];
    access.onGrant((session, site) => heard.push(`first ${session} ${site}`));
    access.onGrant((session, site) => heard.push(`second ${session} ${site}`));
    const granted = await access.allowForSession(
      "s1",
      ["https://a.example", "https://c.example", "https://d.example", "https://b.example"],
      () => true,
    );
    assert.deepEqual(granted, ["https://a.example", "https://b.example"]);
    assert.deepEqual(heard, [
      "first s1 https://a.example",
      "second s1 https://a.example",
      "first s1 https://b.example",
      "second s1 https://b.example",
    ]);
    assert.deepEqual(await access.allowForSession("s2", ["https://e.example"], () => false), []);
    assert.equal(heard.length, 4);
  });

  it("tells of nothing when a session's answer is forgotten or the session ends", () => {
    const { access, sessions } = setup();
    const heard = listen(access);
    sessions.set("s1", state(["https://a.example"]));
    access.forget("s1", "https://a.example");
    sessions.set("s2", state(["https://a.example"]));
    access.endSession("s2");
    assert.deepEqual(heard, []);
  });
});

describe("onModeChange", () => {
  const SITE = "https://a.example";

  /** The mode changes the listener heard, each with the mode the session held then. */
  function listen(access: SiteAccess, sessions: SessionMemory): string[] {
    const heard: string[] = [];
    access.onModeChange((session, site) => {
      const readOnly = sessions.get(session)?.readOnly?.has(site) === true;
      heard.push(`${session} ${site} readOnly:${readOnly}`);
    });
    return heard;
  }

  function heldReadOnly(sites: string[]): SessionState {
    return { ...state(sites), readOnly: new Set(sites) };
  }

  it("tells of an upgrade of a site the session held read only, after onGrant", async () => {
    const { access, sessions } = setup();
    sessions.set("s1", heldReadOnly([SITE]));
    const heard: string[] = [];
    access.onGrant((session, site) => heard.push(`grant ${session} ${site}`));
    access.onModeChange((session, site) => heard.push(`mode ${session} ${site}`));
    const granted = await access.allowForSession("s1", [SITE], () => true, {
      upgrade: new Set([SITE]),
    });
    assert.deepEqual(granted, [SITE]);
    assert.deepEqual(heard, [`grant s1 ${SITE}`, `mode s1 ${SITE}`]);
  });

  it("tells of setMode changing a held site's mode, both ways, in the order listeners were added", () => {
    const { access, sessions } = setup();
    sessions.set("s1", state([SITE]));
    const heard = listen(access, sessions);
    const second: string[] = [];
    access.onModeChange((session, site) => {
      second.push(`${session} ${site}`);
      assert.equal(heard.length, second.length);
    });
    assert.equal(access.setMode("s1", SITE, true), true);
    assert.equal(access.setMode("s1", SITE, false), true);
    assert.deepEqual(heard, [`s1 ${SITE} readOnly:true`, `s1 ${SITE} readOnly:false`]);
    assert.deepEqual(second, [`s1 ${SITE}`, `s1 ${SITE}`]);
  });

  it("tells of an answer once that changes a held site's mode, and fires no onGrant", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    await ask();
    const heard = listen(access, sessions);
    const grants: string[] = [];
    access.onGrant((session, site) => grants.push(`${session} ${site}`));
    sessions.set("s1", state([SITE]));
    connect(fake, tab.id).deliver({ type: "answer", answer: "once", readOnly: true });
    await flush();
    assert.deepEqual(heard, [`s1 ${SITE} readOnly:true`]);
    assert.deepEqual(grants, []);
  });

  it("tells of an answer always that changes a held site's mode once it is saved", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    await ask();
    const heard = listen(access, sessions);
    sessions.set("s1", heldReadOnly([SITE]));
    const writes = holdWrites(fake);
    connect(fake, tab.id).deliver({ type: "answer", answer: "always", readOnly: false });
    await flush();
    assert.deepEqual(heard, []);
    writes.release();
    await flush();
    assert.deepEqual(heard, [`s1 ${SITE} readOnly:false`]);
  });

  it("tells of a held site an answer always narrows while its prompt was dropped", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    await ask();
    const heard = listen(access, sessions);
    sessions.set("s1", state([SITE]));
    const writes = holdWrites(fake);
    connect(fake, tab.id).deliver({ type: "answer", answer: "always", readOnly: true });
    fake.removeTab(tab.id);
    writes.release();
    await flush();
    assert.deepEqual(heard, [`s1 ${SITE} readOnly:true`]);
  });

  it("tells of nothing for a site an answer once gives the session, read only", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    await ask();
    const heard = listen(access, sessions);
    connect(fake, tab.id).deliver({ type: "answer", answer: "once", readOnly: true });
    await flush();
    assert.deepEqual(sessions.get("s1")?.readOnly, new Set([SITE]));
    assert.deepEqual(heard, []);
  });

  it("tells of nothing for sites allowForSession gives the session", async () => {
    const { fake, access, sessions } = setup();
    const STORED_READ = "https://stored-read.example";
    const STORED_FULL = "https://stored-full.example";
    await grantSites(fake.browser, [
      { site: STORED_READ, readOnly: true },
      { site: STORED_FULL, readOnly: false },
    ]);
    const heard = listen(access, sessions);
    assert.deepEqual(
      await access.allowForSession("s1", [SITE, STORED_FULL], () => true, {
        readOnly: new Set([SITE, STORED_FULL]),
      }),
      [SITE, STORED_FULL],
    );
    assert.deepEqual(
      await access.allowForSession("s1", [STORED_READ], () => true, {
        upgrade: new Set([STORED_READ]),
      }),
      [STORED_READ],
    );
    assert.deepEqual(sessions.get("s1")?.readOnly, new Set([SITE, STORED_FULL]));
    assert.deepEqual(heard, []);
  });

  it("tells of nothing when setMode keeps the mode or the session does not hold the site", () => {
    const { access, sessions } = setup();
    sessions.set("s1", heldReadOnly([SITE]));
    const heard = listen(access, sessions);
    assert.equal(access.setMode("s1", SITE, true), true);
    assert.equal(access.setMode("s1", "https://other.example", false), false);
    assert.equal(access.setMode("s2", SITE, false), false);
    assert.deepEqual(heard, []);
  });

  for (const given of ["once", "always"] as const) {
    it(`tells of nothing when an answer ${given} keeps a held site's mode`, async () => {
      const { fake, access, sessions, tab, ask } = setup();
      await ask();
      const heard = listen(access, sessions);
      sessions.set("s1", heldReadOnly([SITE]));
      connect(fake, tab.id).deliver({ type: "answer", answer: given, readOnly: true });
      await flush();
      assert.equal(access.openPrompt("s1"), undefined);
      assert.deepEqual(heard, []);
    });
  }
});

describe("onAnswer", () => {
  /** What the answer listeners heard, with whether the prompt was closed then. */
  function listen(access: SiteAccess): string[] {
    const heard: string[] = [];
    access.onAnswer((session, site, given) => {
      const open = access.openPrompt(session) !== undefined;
      heard.push(`${session} ${site} ${given} open:${open}`);
    });
    return heard;
  }

  it("tells of each answer once the prompt is settled, in the order added", async () => {
    for (const given of ["once", "always", "no"] as const) {
      const { fake, access, tab, ask } = setup();
      await ask();
      const heard = listen(access);
      access.onAnswer((session, site, answer) => heard.push(`second ${session} ${site} ${answer}`));
      connect(fake, tab.id).deliver({ type: "answer", answer: given, readOnly: false });
      await flush();
      assert.deepEqual(heard, [
        `s1 https://a.example ${given} open:false`,
        `second s1 https://a.example ${given}`,
      ]);
    }
  });

  it("tells of the https twin an answer allowed too, and of no twin a refusal names", async () => {
    for (const given of ["once", "always", "no"] as const) {
      const { fake, access, tab, ask } = setup();
      const heard = listen(access);
      await ask("s1", "http://a.example/page");
      const page = connect(fake, tab.id);
      page.deliver({ type: "ready" });
      page.deliver({ type: "answer", answer: given, readOnly: false });
      await flush();
      assert.deepEqual(
        heard,
        given === "no"
          ? ["s1 http://a.example no open:false"]
          : [`s1 http://a.example ${given} open:false`, `s1 https://a.example ${given} open:false`],
      );
    }
  });

  it("tells of no twin that the answer left as it was", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    const heard = listen(access);
    await ask("s1", "http://a.example/page");
    sessions.set("s1", state(["https://a.example"]));
    const page = connect(fake, tab.id);
    page.deliver({ type: "ready" });
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.deepEqual(heard, ["s1 http://a.example once open:false"]);
  });

  it("tells of an always whose prompt closed while it was saved, with its twin", async () => {
    const { fake, access, tab, ask } = setup();
    const heard = listen(access);
    await ask("s1", "http://a.example/page");
    const page = connect(fake, tab.id);
    page.deliver({ type: "ready" });
    const writes = holdWrites(fake);
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    await flush();
    fake.removeTab(tab.id);
    assert.deepEqual(heard, []);
    writes.release();
    await flush();
    assert.deepEqual(heard, [
      "s1 http://a.example always open:false",
      "s1 https://a.example always open:false",
    ]);
  });

  it("tells of nothing for an always whose save failed", async () => {
    const { fake, access, tab, ask } = setup();
    const heard = listen(access);
    await ask();
    fake.failNextSet();
    connect(fake, tab.id).deliver({ type: "answer", answer: "always", readOnly: false });
    await flush();
    assert.deepEqual(heard, []);
  });

  it("tells of a prompt closed without an answer only when the budget counts it", async () => {
    const counted = setup();
    const heard = listen(counted.access);
    await counted.ask();
    connect(counted.fake, counted.tab.id);
    counted.fake.removeTab(counted.tab.id);
    assert.deepEqual(heard, ["s1 https://a.example closed open:false"]);
    assert.equal(counted.sessions.get("s1")?.closed, 1);

    const unseen = setup();
    unseen.access.onAnswer((session, site, given) => heard.push(`${session} ${site} ${given}`));
    await unseen.ask();
    unseen.fake.removeTab(unseen.tab.id);

    const answering = setup();
    answering.access.onAnswer((session, site, given) => heard.push(`${session} ${site} ${given}`));
    await answering.ask();
    const page = connect(answering.fake, answering.tab.id);
    holdWrites(answering.fake);
    page.deliver({ type: "answer", answer: "always", readOnly: false });
    answering.fake.removeTab(answering.tab.id);

    const ended = setup();
    ended.access.onAnswer((session, site, given) => heard.push(`${session} ${site} ${given}`));
    await ended.ask();
    connect(ended.fake, ended.tab.id);
    ended.access.endSession("s1");

    const stopped = setup();
    stopped.access.onAnswer((session, site, given) => heard.push(`${session} ${site} ${given}`));
    await stopped.ask();
    connect(stopped.fake, stopped.tab.id);
    stopped.access.stop("s1");
    await flush();
    assert.deepEqual(heard, ["s1 https://a.example closed open:false"]);
  });
});

describe("number", () => {
  it("is the number the label shows while the session runs, and undefined after it ended", async () => {
    const { access } = setup();
    assert.equal(access.number("s1"), undefined);
    access.admit("s1");
    access.admit("s2");
    access.admit("s1");
    assert.equal(access.number("s1"), 1);
    assert.equal(access.number("s2"), 2);
    assert.equal(
      (await access.sessionAnswers()).find((entry) => entry.session === "s2")?.label,
      "session 2 with no tabs",
    );
    access.endSession("s1");
    assert.equal(access.number("s1"), undefined);
    access.admit("s1");
    assert.equal(access.number("s1"), 3);
  });

  it("is in the session answers of a running session, and absent once it ended", async () => {
    const { access, sessions } = setup();
    access.admit("s1");
    sessions.set("s1", state(["https://a.example"]));
    sessions.set("s2", state(["https://b.example"]));
    const listed = await access.sessionAnswers();
    assert.deepEqual(
      listed.map((entry) => [entry.session, entry.number]),
      [
        ["s1", 1],
        ["s2", undefined],
      ],
    );
    assert.equal(Object.hasOwn(listed[1] ?? {}, "number"), false);
    access.endSession("s1");
    sessions.set("s1", state(["https://a.example"]));
    const after = await access.sessionAnswers();
    assert.equal(Object.hasOwn(after[0] ?? {}, "number"), false);
  });
});

const STOPPED =
  "The user stopped this agent session in Firefox. Foxleash refuses every tool call of this session from now on: stop the browser task and tell the user.";

describe("stop", () => {
  it("refuses every gate of the session, on sites allowed always and for the session", async () => {
    const { fake, access, sessions, tab } = setup();
    await grantSite(fake.browser, "https://a.example");
    sessions.set("s1", state(["https://b.example"]));
    access.stop("s1");
    assert.equal(access.stopped("s1"), true);
    await assert.rejects(access.view("s1"), { code: "session_stopped", message: STOPPED });
    for (const site of ["https://a.example", "https://b.example"]) {
      const url = `${site}/page`;
      await rejectsWith(access.check("s1", url), "session_stopped");
      await rejectsWith(
        access.ask("s1", url, tab.id, { generation: access.generation("s1") }),
        "session_stopped",
      );
      await rejectsWith(access.siteStates("s1", [site]), "session_stopped");
      await rejectsWith(
        access.allowForSession("s1", [site], () => true),
        "session_stopped",
      );
    }
    await rejectsWith(access.check("s1", "https://c.example/"), "session_stopped");
    assert.throws(() => access.refuseIfStoppedAsking("s1"), {
      code: "session_stopped",
      message: STOPPED,
    });
    assert.equal(access.openPrompt("s1"), undefined);
    assert.equal(fake.tabs.get(tab.id)?.url, tab.url);
    assert.equal(sessions.has("s1"), false);
  });

  it("rejects the request on its open prompt with session_stopped and ends the page, uncounted", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    const { answer } = await ask();
    const page = connect(fake, tab.id);
    access.stop("s1");
    await flush();
    assertRejected(answer, "session_stopped", STOPPED);
    assert.deepEqual(page.posted, [{ type: "ended" }]);
    assert.equal(access.openPrompt("s1"), undefined);
    assert.equal(sessions.has("s1"), false);
    // A page connecting later finds no prompt.
    assert.deepEqual(connect(fake, tab.id).posted, [{ type: "ended" }]);
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.equal(sessions.has("s1"), false);
  });

  it("forgets the session's answers, tells onWithdraw of each site it allowed, then onStop", async () => {
    const heard: string[] = [];
    const { access, sessions, ask } = setup((session, site, cause) => {
      const open = access.openPrompt(session) !== undefined;
      heard.push(
        `withdraw ${session} ${site} ${cause} prompt:${open} answers:${sessions.has(session)}`,
      );
    });
    access.onStop((session) => heard.push(`stop ${session}`));
    await ask("s1", "https://d.example/");
    sessions.set("s1", {
      allowed: new Set(["https://a.example", "https://b.example"]),
      refused: new Set(["https://c.example"]),
      closed: 1,
    });
    sessions.set("s2", state(["https://e.example"]));
    access.stop("s1");
    assert.deepEqual(heard, [
      "withdraw s1 https://a.example stop prompt:false answers:false",
      "withdraw s1 https://b.example stop prompt:false answers:false",
      "stop s1",
    ]);
    assert.equal(sessions.has("s1"), false);
    assert.deepEqual(sessions.get("s2"), state(["https://e.example"]));
  });

  it("tells each onStop listener once, in the order added, and a second stop tells nothing", async () => {
    const { fake, access, sessions } = setup();
    const heard: string[] = [];
    access.onStop((session) => heard.push(`first ${session}`));
    access.onStop((session) => heard.push(`second ${session}`));
    access.stop("s1");
    assert.deepEqual(heard, ["first s1", "second s1"]);
    sessions.set("s1", state(["https://a.example"]));
    assert.equal(await fake.sendMessage({ type: "stop", session: "s1" }, settingsPage(fake)), true);
    assert.deepEqual(heard, ["first s1", "second s1"]);
    assert.deepEqual(sessions.get("s1"), state(["https://a.example"]));
    access.stop("s2");
    assert.deepEqual(heard, ["first s1", "second s1", "first s2", "second s2"]);
  });

  it("leaves another session's access and open prompt alone", async () => {
    const { fake, access, sessions, tab, ask } = setup();
    await grantSite(fake.browser, "https://a.example");
    sessions.set("s2", state(["https://b.example"]));
    const { answer } = await ask("s2", "https://c.example/");
    const page = connect(fake, tab.id);
    access.stop("s1");
    await flush();
    assert.equal(access.stopped("s2"), false);
    const view = await access.view("s2");
    assert.equal(view.allowed("https://a.example/"), true);
    assert.equal(view.allowed("https://b.example/"), true);
    assert.deepEqual(await access.check("s2", "https://a.example/"), { decision: "allowed" });
    assert.equal(access.openPrompt("s2")?.site, "https://c.example");
    assert.equal(answer.state, "pending");
    assert.deepEqual(page.posted, []);
    access.admit("s2");
    access.refuseIfStoppedAsking("s2");
    page.deliver({ type: "answer", answer: "once", readOnly: false });
    await flush();
    assert.equal(answer.state, "resolved");
  });

  it("keeps a session stopped after it ends, so the same id is refused again", async () => {
    const { access, sessions } = setup();
    access.admit("s1");
    access.stop("s1");
    access.endSession("s1");
    assert.equal(access.stopped("s1"), true);
    assert.throws(() => access.admit("s1"), { code: "session_stopped", message: STOPPED });
    await rejectsWith(access.view("s1"), "session_stopped");
    assert.equal(sessions.has("s1"), false);
  });

  it("brings no window to the front for its prompt page loading when the stop came", async () => {
    const { fake, access, tab } = setup();
    const held = Promise.withResolvers<void>();
    const update = fake.browser.tabs.update;
    let loading = false;
    fake.browser.tabs.update = async (tabId, properties) => {
      const updated = await update(tabId, properties);
      loading = true;
      await held.promise;
      return updated;
    };
    const asking = access.ask("s1", "https://a.example/page", tab.id, {
      generation: access.generation("s1"),
    });
    while (!loading) await flush();
    access.stop("s1");
    held.resolve();
    const approval = await asking;
    const answer = track(approval.answer);
    await flush();
    assert.equal(approval.promptInTab, true);
    assertRejected(answer, "session_stopped", STOPPED);
    assert.deepEqual(fake.windowUpdates, []);
  });

  it("refuses a view whose settings read was under way when the stop came", async () => {
    const { fake, access } = setup();
    await grantSite(fake.browser, "https://a.example");
    const held = Promise.withResolvers<void>();
    const get = fake.browser.storage.local.get;
    fake.browser.storage.local.get = async (keys) => {
      await held.promise;
      return get(keys);
    };
    const viewing = access.view("s1");
    const checking = access.check("s1", "https://a.example/");
    const other = access.view("s2");
    await flush();
    access.stop("s1");
    held.resolve();
    await rejectsWith(viewing, "session_stopped");
    await rejectsWith(checking, "session_stopped");
    assert.equal((await other).allowed("https://a.example/"), true);
  });
});

describe("admit", () => {
  it("lists running sessions in the order they started, numbered, before other sessions", async () => {
    const { access, sessions, groups, tab } = setup();
    sessions.set("s3", state(["https://a.example"]));
    access.admit("s1");
    access.admit("s2");
    access.admit("s1");
    sessions.set("s2", state(["https://b.example"]));
    await groups.ensureGroup("s2", tab);
    assert.deepEqual(await access.sessionAnswers(), [
      {
        session: "s1",
        label: "session 1 with no tabs",
        number: 1,
        allowed: [],
        readOnly: [],
        refused: [],
        closed: 0,
        stopped: false,
      },
      {
        session: "s2",
        label: "session 2 with 1 tab",
        number: 2,
        allowed: ["https://b.example"],
        readOnly: [],
        refused: [],
        closed: 0,
        stopped: false,
      },
      {
        session: "s3",
        label: "session with no tabs",
        allowed: ["https://a.example"],
        readOnly: [],
        refused: [],
        closed: 0,
        stopped: false,
      },
    ]);
  });

  it("lists a stopped session with no answers until it ends, and a reconnect with the next number", async () => {
    const { access, sessions } = setup();
    access.admit("s1");
    access.admit("s2");
    sessions.set("s1", state(["https://a.example"]));
    access.stop("s1");
    const listed = await access.sessionAnswers();
    assert.deepEqual(listed[0], {
      session: "s1",
      label: "session 1 with no tabs",
      number: 1,
      allowed: [],
      readOnly: [],
      refused: [],
      closed: 0,
      stopped: true,
    });
    access.endSession("s1");
    access.endSession("s2");
    assert.deepEqual(await access.sessionAnswers(), []);
    assert.throws(() => access.admit("s1"), { code: "session_stopped" });
    access.admit("s2");
    assert.deepEqual(
      (await access.sessionAnswers()).map(({ label, stopped }) => [label, stopped]),
      [
        ["session 3 with no tabs", true],
        ["session 4 with no tabs", false],
      ],
    );
  });

  it("refuses a session the user stopped before it ever sent a request", async () => {
    const { access } = setup();
    access.stop("__proto__");
    assert.throws(() => access.admit("__proto__"), { code: "session_stopped" });
    assert.deepEqual(
      (await access.sessionAnswers()).map(({ session, label, stopped }) => [
        session,
        label,
        stopped,
      ]),
      [["__proto__", "session 1 with no tabs", true]],
    );
  });
});

describe("running", () => {
  it("is true from a session's admit until its end, also while it is stopped", () => {
    const { access } = setup();
    assert.equal(access.running("s1"), false);
    access.admit("s1");
    assert.equal(access.running("s1"), true);
    assert.equal(access.running("s2"), false);
    access.stop("s1");
    assert.equal(access.running("s1"), true);
    access.endSession("s1");
    assert.equal(access.running("s1"), false);
    access.admit("s2");
    access.endSession("s2");
    access.admit("s2");
    assert.equal(access.running("s2"), true);
  });

  it("tells onRunningChange, in the order added, each time a session starts or stops running", () => {
    const { access } = setup();
    const calls: [string, string, boolean][] = [];
    access.onRunningChange((session) => calls.push(["first", session, access.running(session)]));
    access.onRunningChange((session) => calls.push(["second", session, access.running(session)]));
    access.admit("s1");
    access.admit("s1");
    access.endSession("never-started");
    access.endSession("s1");
    access.endSession("s1");
    access.admit("s1");
    assert.deepEqual(calls, [
      ["first", "s1", true],
      ["second", "s1", true],
      ["first", "s1", false],
      ["second", "s1", false],
      ["first", "s1", true],
      ["second", "s1", true],
    ]);
  });

  it("tells onRunningChange of a stopped session's admit before refusing it", () => {
    const { access } = setup();
    const calls: [string, boolean][] = [];
    access.onRunningChange((session) => calls.push([session, access.running(session)]));
    access.stop("s1");
    assert.throws(() => access.admit("s1"), { code: "session_stopped" });
    assert.throws(() => access.admit("s1"), { code: "session_stopped" });
    assert.deepEqual(calls, [["s1", true]]);
  });

  it("tells onRunningChange of a session's end after onWithdraw", () => {
    const events: string[] = [];
    const { access, sessions } = setup((session, site) =>
      events.push(`withdraw ${session} ${site}`),
    );
    access.onRunningChange((session) =>
      events.push(`running ${session} ${access.running(session)}`),
    );
    access.admit("s1");
    sessions.set("s1", state(["https://a.example"]));
    access.endSession("s1");
    assert.deepEqual(events, [
      "running s1 true",
      "withdraw s1 https://a.example",
      "running s1 false",
    ]);
  });
});

describe("stop messages from the settings page", () => {
  it("stops a session on the settings page's request", async () => {
    const { fake, access } = setup();
    assert.equal(await fake.sendMessage({ type: "stop", session: "s1" }, settingsPage(fake)), true);
    assert.equal(access.stopped("s1"), true);
    assert.equal(await fake.browser.runtime.sendMessage({ type: "stop", session: "s2" }), true);
    assert.equal(access.stopped("s2"), true);
    assert.equal(access.stopped("s3"), false);
  });

  it("does not stop a session for any other sender", () => {
    const { fake, access } = setup();
    const options = fake.browser.runtime.getURL("options.html");
    const senders: MessageSender[] = [
      { id: "other@example.org", url: options },
      { url: options },
      { id: FAKE_EXTENSION_ID },
      { id: FAKE_EXTENSION_ID, url: `${fake.browser.runtime.getURL("approve.html")}?id=x` },
      { id: FAKE_EXTENSION_ID, url: "https://a.example/options.html" },
      { id: FAKE_EXTENSION_ID, url: `${options}?x` },
      { id: FAKE_EXTENSION_ID, url: `${options}#x` },
      { id: FAKE_EXTENSION_ID, url: "https://a.example/", tab: { id: 1 } },
    ];
    for (const sender of senders) {
      assert.equal(fake.sendMessage({ type: "stop", session: "s1" }, sender), undefined);
      assert.equal(access.stopped("s1"), false, JSON.stringify(sender));
    }
  });

  it("ignores a malformed stop", () => {
    const { fake, access } = setup();
    const messages: unknown[] = [
      { type: "stop" },
      { type: "stop", session: 1 },
      { type: "stop", session: ["s1"] },
      { type: "Stop", session: "s1" },
      { type: "stopped", session: "s1" },
      { session: "s1" },
      "stop",
    ];
    for (const message of messages) {
      assert.equal(
        fake.sendMessage(message, settingsPage(fake)),
        undefined,
        JSON.stringify(message),
      );
    }
    assert.equal(access.stopped("s1"), false);
    assert.equal(access.stopped("undefined"), false);
  });
});
