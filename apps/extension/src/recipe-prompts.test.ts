import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  PROMPT_PAGE_TITLE,
  type Recipe,
  type RecipeFields,
  type ResponseErrorData,
  type Result,
  RUN_PAGE_TITLE,
  SAVE_RECIPE_TITLE,
} from "@foxleash/protocol";
import type { MessageSender } from "./browser-api.ts";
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
import { createRecipePrompts, type RecipePrompts } from "./recipe-prompts.ts";
import { deleteRecipe, readRecipes } from "./recipes.ts";
import { createSessionGroups } from "./session-groups.ts";
import { grantSite, grantSites, revokeSite, SESSION_GROUPS_KEY } from "./settings.ts";
import {
  APPROVAL_WAIT_MS,
  createSiteAccess,
  FRONT_CHECK_MS,
  type SessionMemory,
} from "./site-access.ts";

const RECIPE: RecipeFields = {
  name: "Receipt",
  description: "Download the latest receipt.",
  sites: ["https://shop.example"],
  steps: "Open https://shop.example/orders.\nClick Download receipt.",
};
const PAGE_URL =
  /^moz-extension:\/\/[0-9a-f-]+\/propose\.html\?id=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STORED: Recipe = { ...RECIPE, steps: "Old steps.", savedAt: "2026-01-02T03:04:05.000Z" };
const SAVING = "whether to save a recipe";
const ALLOWING = "whether to allow the recipe's sites";
const TRIP: Recipe = {
  name: "Trip",
  description: "Book a trip.",
  sites: ["https://a.example", "https://b.example"],
  steps: "Book the train on https://a.example.\nBook the hotel on https://b.example.",
  savedAt: "2026-01-02T03:04:05.000Z",
};
const RUN_URL =
  /^moz-extension:\/\/[0-9a-f-]+\/run\.html\?id=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REFUSED = "The user did not allow the recipe's sites in this session.";
const UNREADABLE =
  "Firefox could not read Foxleash's settings, so the recipe's sites were not allowed. Call start_recipe with the same name again.";
const ENDED_EARLY = "The session ended before the page opened.";
const BUDGET =
  "Foxleash opens no more recipe pages or pages asking for sites in this session after three that were discarded, refused or closed without an answer. Start a new session to be asked again.";
const SITES = ["https://b.example", "https://a.example"];
const ASKING_SITES = "whether to allow the sites the agent asked for";
const ASK_SITES_AGAIN =
  "Write the user one line saying where the question is and to answer it there. Then, in the same turn, call request_sites with the same sites again: that call waits up to 10 minutes for the answer. Do not end your turn to wait for the user.";
const ASK_RECIPE_AGAIN =
  "Write the user one line saying where the question is and to answer it there. Then, in the same turn, call start_recipe with the same name again: that call waits up to 10 minutes for the answer. Do not end your turn to wait for the user.";
const SITES_REFUSED =
  "The user did not allow these sites in this session. Each still asks on its own when opened.";
const SITES_UNREADABLE =
  "Firefox could not read Foxleash's settings, so the sites were not allowed. Call request_sites with the same sites again.";

describe("propose", { timeout: 10000 }, () => {
  it("opens one selected page in the session's group, drawing attention, and resolves with its tab", async () => {
    const { fake, groups, recipes } = setup();
    const { tabId } = await recipes.propose("s1", RECIPE);
    const tab = fake.tabs.get(tabId);
    assert.ok(tab !== undefined);
    assert.match(tab.url, PAGE_URL);
    assert.equal(tab.active, true);
    assert.equal(tab.discarded, false);
    const group = await groups.groupOf("s1");
    assert.equal(tab.groupId, group?.id);
    assert.deepEqual(fake.tabUpdates, [{ tabId, url: tab.url, active: true, loadReplace: true }]);
    assert.deepEqual(fake.windowUpdates, [{ windowId: tab.windowId, drawAttention: true }]);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, PROMPT_PAGE_TITLE),
    });
    assert.equal(recipes.openPrompt("s2"), undefined);
  });

  it("creates the tab unloaded on its page, so the page loads only once recorded", async () => {
    const { fake, recipes } = setup();
    const created = recordCreates(fake);
    const { tabId } = await recipes.propose("s1", RECIPE);
    assert.deepEqual(created, [{ url: fake.tabs.get(tabId)?.url, active: false, discarded: true }]);
  });

  it("opens the page in the window of the session's group", async () => {
    const { fake, groups, recipes } = setup();
    const other = fake.openTab({ windowId: 2, url: "https://a.example/" });
    await groups.ensureGroup("s1", other);
    const created = recordCreates(fake);
    const { tabId } = await recipes.propose("s1", RECIPE);
    const url = fake.tabs.get(tabId)?.url;
    assert.deepEqual(created, [{ url, active: false, discarded: true, windowId: 2 }]);
    assert.equal(fake.tabs.get(tabId)?.windowId, 2);
    assert.equal(fake.tabs.get(tabId)?.groupId, other.groupId);
  });

  it("gives each page its own URL", async () => {
    const { fake, recipes } = setup();
    const first = await recipes.propose("s1", RECIPE);
    const second = await recipes.propose("s2", RECIPE);
    assert.notEqual(fake.tabs.get(first.tabId)?.url, fake.tabs.get(second.tabId)?.url);
  });

  it("still opens the page when Firefox cannot draw attention to the window", async () => {
    const { fake, recipes } = setup();
    fake.browser.windows.update = async () => {
      throw new Error("No window");
    };
    const { tabId } = await recipes.propose("s1", RECIPE);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, PROMPT_PAGE_TITLE),
    });
  });

  it("refuses a second page while one is open, naming its tab", async () => {
    const { fake, recipes } = setup();
    const { tabId } = await recipes.propose("s1", RECIPE);
    const created = recordCreates(fake);
    await assert.rejects(recipes.propose("s1", RECIPE), {
      code: "recipe_prompt_open",
      message: `Foxleash is still asking the user whether to save a recipe ${pageIn(tabId, PROMPT_PAGE_TITLE)}. Try again after the user has answered there.`,
    });
    assert.deepEqual(created, []);
  });

  it("opens one page of two parallel proposals, closing the other's tab", async () => {
    const { fake, recipes } = setup();
    const tabs = fake.tabs.size;
    const results = await Promise.allSettled([
      recipes.propose("s1", RECIPE),
      recipes.propose("s1", RECIPE),
    ]);
    const opened = results.filter((result) => result.status === "fulfilled");
    const refused = results.filter((result) => result.status === "rejected");
    assert.equal(opened.length, 1);
    assert.equal(refused.length, 1);
    assert.ok(refused[0]?.reason instanceof ToolError);
    assert.equal(refused[0].reason.code, "recipe_prompt_open");
    await flush();
    assert.equal(fake.tabs.size, tabs + 1);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId: opened[0]?.value.tabId,
      question: SAVING,
      place: pageIn(opened[0]?.value.tabId, PROMPT_PAGE_TITLE),
    });
  });

  it("refuses while the session's site prompt is open, and the site prompt while the page is", async () => {
    const { fake, access, recipes } = setup();
    const tab = fake.openTab({ active: true });
    await access.ask("s1", "https://a.example/", tab.id, { generation: access.generation("s1") });
    const created = recordCreates(fake);
    await assert.rejects(recipes.propose("s1", RECIPE), {
      code: "approval_pending",
      message: `Foxleash is waiting for the user to answer whether to allow https://a.example ${pageIn(tab.id, PROMPT_PAGE_TITLE)}. Try again after the user has answered.`,
    });
    assert.deepEqual(created, []);
    const { tabId } = await recipes.propose("s2", RECIPE);
    const pending = `Foxleash is waiting for the user to answer whether to save a recipe ${pageIn(tabId, PROMPT_PAGE_TITLE)}. Try again after the user has answered.`;
    await assert.rejects(access.check("s2", "https://b.example/"), {
      code: "approval_pending",
      message: pending,
    });
    const other = fake.openTab();
    await assert.rejects(
      access.ask("s2", "https://b.example/", other.id, { generation: access.generation("s2") }),
      {
        code: "approval_pending",
        message: pending,
      },
    );
    assert.equal(access.openPrompt("s2"), undefined);
  });

  it("refuses when a site prompt opened while the page's tab was created, closing that tab", async () => {
    const { fake, access, recipes } = setup();
    const tab = fake.openTab({ active: true });
    const held = Promise.withResolvers<void>();
    const create = fake.browser.tabs.create;
    fake.browser.tabs.create = async (properties) => {
      await held.promise;
      return create(properties);
    };
    const proposing = recipes.propose("s1", RECIPE);
    let settled = false;
    proposing.catch(() => {
      settled = true;
    });
    await access.ask("s1", "https://a.example/", tab.id, { generation: access.generation("s1") });
    // The refusal waits until Firefox has removed the page's tab.
    const removal = Promise.withResolvers<void>();
    const remove = fake.browser.tabs.remove;
    fake.browser.tabs.remove = async (tabIds) => {
      await removal.promise;
      return remove(tabIds);
    };
    held.resolve();
    await pageTab(fake);
    for (let turn = 0; turn < 10; turn += 1) await flush();
    assert.equal(settled, false);
    removal.resolve();
    await assert.rejects(proposing, {
      code: "approval_pending",
      message: `Foxleash is waiting for the user to answer whether to allow https://a.example ${pageIn(tab.id, PROMPT_PAGE_TITLE)}. Try again after the user has answered.`,
    });
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.deepEqual(
      [...fake.tabs.values()].filter(({ url }) => url.includes("propose.html")),
      [],
    );
  });

  it("rejects and keeps no prompt, charging nothing, when the page cannot be loaded", async () => {
    const { fake, recipes } = setup();
    const update = fake.browser.tabs.update;
    let failures = 0;
    fake.browser.tabs.update = async (tabId, properties) => {
      if (properties.loadReplace === true && failures < 3) {
        failures += 1;
        throw new Error("Invalid tab ID");
      }
      return update(tabId, properties);
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assert.rejects(recipes.propose("s1", RECIPE), /Invalid tab ID/);
      assert.equal(recipes.openPrompt("s1"), undefined);
    }
    assert.deepEqual(
      [...fake.tabs.values()].filter(({ url }) => url.includes("propose.html")),
      [],
    );
    const { tabId } = await recipes.propose("s1", RECIPE);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, PROMPT_PAGE_TITLE),
    });
  });

  it("ends a page that connected before its group failed, and forgets it without charging", async () => {
    const { fake, recipes } = setup();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const held = Promise.withResolvers<void>();
      const group = fake.browser.tabs.group;
      fake.browser.tabs.group = async () => {
        fake.browser.tabs.group = group;
        await held.promise;
        throw new Error("No group");
      };
      const proposing = recipes.propose("s1", RECIPE);
      const tabId = await pageTab(fake);
      const page = connect(fake, tabId);
      held.resolve();
      await assert.rejects(proposing, /No group/);
      assert.deepEqual(page.posted, [{ type: "ended" }]);
      assert.equal(recipes.openPrompt("s1"), undefined);
      assert.equal(fake.tabs.has(tabId), false);
    }
    const opened = await recipes.propose("s1", RECIPE);
    assert.deepEqual(recipes.openPrompt("s1"), {
      ...opened,
      question: SAVING,
      place: pageIn(opened.tabId, PROMPT_PAGE_TITLE),
    });
  });

  it("drops a page that connected before it loaded once its tab navigates away, and leaves the tab to the user", async () => {
    const { fake, recipes } = setup();
    const release = holdGroups(fake);
    const proposing = recipes.propose("s1", RECIPE);
    const tabId = await pageTab(fake);
    const page = connect(fake, tabId);
    fake.pushState(tabId, "https://a.example/");
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.deepEqual(page.posted, [{ type: "ended" }]);
    release();
    assert.deepEqual(await proposing, { tabId });
    assert.equal(fake.tabs.get(tabId)?.url, "https://a.example/");
    assert.deepEqual(fake.tabUpdates, []);
  });

  it("leaves a page answered before it loaded as it is", async () => {
    const { fake, recipes } = setup();
    const release = holdGroups(fake);
    const proposing = recipes.propose("s1", RECIPE);
    const tabId = await pageTab(fake);
    const page = connect(fake, tabId);
    page.deliver({ type: "answer", answer: "discard" });
    assert.deepEqual(page.posted, [{ type: "done", answer: "discarded" }]);
    release();
    assert.deepEqual(await proposing, { tabId });
    assert.deepEqual(fake.tabUpdates, []);
    assert.deepEqual(page.posted, [{ type: "done", answer: "discarded" }]);
  });

  it("keeps a tab the user took over when its group then fails", async () => {
    const { fake, recipes } = setup();
    const held = Promise.withResolvers<void>();
    const group = fake.browser.tabs.group;
    fake.browser.tabs.group = async () => {
      fake.browser.tabs.group = group;
      await held.promise;
      throw new Error("No group");
    };
    const proposing = recipes.propose("s1", RECIPE);
    const tabId = await pageTab(fake);
    connect(fake, tabId);
    fake.navigateByUser(tabId, "https://a.example/");
    held.resolve();
    await assert.rejects(proposing, /No group/);
    await flush();
    assert.equal(fake.tabs.get(tabId)?.url, "https://a.example/");
  });

  it("forgets a page whose tab closed before it loaded, without charging", async () => {
    const { fake, recipes } = setup();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const release = holdGroups(fake);
      const proposing = recipes.propose("s1", RECIPE);
      const tabId = await pageTab(fake);
      fake.removeTab(tabId);
      assert.equal(recipes.openPrompt("s1"), undefined);
      release();
      await assert.rejects(proposing);
    }
    const { tabId } = await recipes.propose("s1", RECIPE);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, PROMPT_PAGE_TITLE),
    });
  });

  it("opens nothing and closes the unloaded tab when the user stops the session while its group is made", async () => {
    const { fake, access, recipes } = setup();
    // As the background script wires it.
    access.onStop((session) => recipes.endSession(session));
    const release = holdGroups(fake);
    const proposing = recipes.propose("s1", RECIPE);
    const tabId = await pageTab(fake);
    const url = fake.tabs.get(tabId)?.url ?? "";
    await flush();
    access.stop("s1");
    release();
    await assert.rejects(proposing, { code: "session_stopped" });
    await flush();
    assert.deepEqual(fake.tabUpdates, []);
    assert.equal(fake.tabs.has(tabId), false);
    // No page, detached or not, is kept for it.
    assert.equal(recipes.isBlankPage(url), true);
  });

  it("ends a page that started loading when the user stopped the session", async () => {
    const { fake, access, recipes } = setup();
    access.onStop((session) => recipes.endSession(session));
    const held = Promise.withResolvers<void>();
    const update = fake.browser.tabs.update;
    let loading = false;
    fake.browser.tabs.update = async (tabId, properties) => {
      const tab = await update(tabId, properties);
      loading = true;
      await held.promise;
      return tab;
    };
    const proposing = recipes.propose("s1", RECIPE);
    while (!loading) await flush();
    access.stop("s1");
    held.resolve();
    await assert.rejects(proposing, { code: "session_stopped" });
    const tabId = await pageTab(fake);
    assert.deepEqual(connect(fake, tabId).posted, [{ type: "ended" }]);
    assert.equal(fake.tabs.has(tabId), true);
  });

  it("opens nothing and closes the unloaded tab when the session ends while its group is made", async () => {
    const context = setup();
    const { fake, recipes } = context;
    const users = [...fake.tabs.keys()];
    const created = recordCreates(fake);
    const ended = endAfterGroup(context);
    await assert.rejects(recipes.propose("s1", RECIPE), {
      code: "recipe_prompt_closed",
      message: ENDED_EARLY,
    });
    await ended();
    assert.deepEqual(fake.tabUpdates, []);
    assert.deepEqual(fake.windowUpdates, []);
    assert.deepEqual([...fake.tabs.keys()], users);
    assert.equal(recipes.openPrompt("s1"), undefined);
    const url = (created as { url: string }[])[0]?.url ?? "";
    // No page, detached or not, is kept for it.
    assert.equal(recipes.isBlankPage(url), true);
  });

  it("closes the session's own window when the session ends while the page's group is made", async () => {
    const context = setup();
    const { fake, recipes } = context;
    await fake.browser.storage.local.set({ sessionWindow: true });
    const users = [...fake.tabs.keys()];
    const ended = endAfterGroup(context);
    await assert.rejects(recipes.propose("s1", RECIPE), { code: "recipe_prompt_closed" });
    await ended();
    await flush();
    assert.deepEqual(fake.tabUpdates, []);
    assert.equal(fake.windowCreations.length, 1);
    assert.equal(fake.windowRemovals.length, 1);
    assert.deepEqual([...fake.tabs.keys()], users);
  });

  it("opens nothing for a session that reconnected with the same id meanwhile", async () => {
    const context = setup();
    const { fake, recipes } = context;
    await fake.browser.storage.local.set({ sessionWindow: true });
    const ended = endAfterGroup(context, true);
    await assert.rejects(recipes.propose("s1", RECIPE), { code: "recipe_prompt_closed" });
    await ended();
    await flush();
    assert.deepEqual(fake.tabUpdates, []);
    assert.deepEqual(fake.windowUpdates, []);
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.deepEqual(
      [...fake.tabs.values()].filter(({ url }) => url.includes("propose.html")),
      [],
    );
  });

  it("leaves a page the user opened before the session ended, which can still save", async () => {
    const context = setup();
    const { fake, recipes } = context;
    const release = holdGroups(fake);
    const ended = endAfterGroup(context);
    const proposing = recipes.propose("s1", RECIPE);
    const tabId = await pageTab(fake);
    const page = connect(fake, tabId);
    release();
    assert.deepEqual(await proposing, { tabId });
    await ended();
    assert.deepEqual(fake.tabUpdates, []);
    assert.deepEqual(fake.windowUpdates, []);
    assert.equal(fake.tabs.has(tabId), true);
    page.deliver({ type: "ready" });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "propose", fields: RECIPE });
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: NEW });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "saved" });
  });
});

describe("the propose page", { timeout: 10000 }, () => {
  it("gets the proposal on ready", async () => {
    const { fake, recipes } = setup();
    const { tabId } = await recipes.propose("s1", RECIPE);
    const page = connect(fake, tabId);
    page.deliver({ type: "ready" });
    await flush();
    assert.deepEqual(page.posted, [{ type: "propose", fields: RECIPE }]);
  });

  it("gets the stored version of a name that is stored", async () => {
    const { fake, recipes } = setup();
    await seed(fake, STORED, { ...STORED, name: "Other" });
    const { page } = await shown(fake, recipes);
    assert.deepEqual(page.posted, [{ type: "propose", fields: RECIPE, current: STORED }]);
  });

  it("gets a reload problem and no proposal when the recipes cannot be read", async () => {
    const { fake, recipes } = setup();
    const { tabId } = await recipes.propose("s1", RECIPE);
    const get = fake.browser.storage.local.get;
    fake.browser.storage.local.get = async () => {
      fake.browser.storage.local.get = get;
      throw new Error("Storage is unavailable");
    };
    const page = connect(fake, tabId);
    page.deliver({ type: "ready" });
    await flush();
    assert.deepEqual(page.posted, [
      {
        type: "problems",
        problems: [
          { text: "Firefox could not read the stored recipes. Reload the page to try again." },
        ],
      },
    ]);
    page.deliver({ type: "ready" });
    await flush();
    assert.deepEqual(page.posted[1], { type: "propose", fields: RECIPE });
  });

  it("posts no proposal to a page that closed or was replaced while the recipes were read", async () => {
    const { fake, recipes } = setup();
    const { tabId } = await recipes.propose("s1", RECIPE);
    const reads = holdReads(fake);
    const replaced = connect(fake, tabId);
    replaced.deliver({ type: "ready" });
    const newer = connect(fake, tabId);
    reads.release();
    await flush();
    assert.deepEqual(replaced.posted, []);
    const second = holdReads(fake);
    newer.deliver({ type: "ready" });
    fake.removeTab(tabId);
    second.release();
    await flush();
    assert.deepEqual(newer.posted, [{ type: "ended" }]);
  });

  it("answers ready again after a reload, from the reloaded page", async () => {
    const { fake, recipes } = setup();
    const { tabId, page } = await shown(fake, recipes);
    await fake.browser.tabs.reload(tabId);
    await flush();
    page.drop();
    const reloaded = connect(fake, tabId);
    reloaded.deliver({ type: "ready" });
    await flush();
    assert.deepEqual(reloaded.posted, [{ type: "propose", fields: RECIPE }]);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, SAVE_RECIPE_TITLE),
    });
  });

  it("ignores messages from an older page once a newer one connected, and from a gone one", async () => {
    const { fake, recipes } = setup();
    const { tabId, page } = await shown(fake, recipes);
    const newer = connect(fake, tabId);
    page.deliver({ type: "ready" });
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: NEW });
    page.deliver({ type: "answer", answer: "discard" });
    await flush();
    assert.equal(page.posted.length, 1);
    newer.drop();
    newer.deliver({ type: "answer", answer: "discard" });
    await flush();
    assert.deepEqual(newer.posted, []);
    // The newer page never asked for the proposal, so it kept its static title.
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, PROMPT_PAGE_TITLE),
    });
    assert.deepEqual(await readRecipes(fake.browser), []);
  });

  it("ends a page from another URL, tab or extension, and leaves another page's port alone", async () => {
    const { fake, recipes } = setup();
    const { tabId } = await recipes.propose("s1", RECIPE);
    const url = fake.tabs.get(tabId)?.url ?? "";
    const other = fake.openTab();
    const senders: MessageSender[] = [
      { id: "other@example.org", url, tab: { id: tabId } },
      { url, tab: { id: tabId } },
      { id: FAKE_EXTENSION_ID, url: `${url}#`, tab: { id: tabId } },
      { id: FAKE_EXTENSION_ID, url: url.replace(/id=.*/, "id=x"), tab: { id: tabId } },
      { id: FAKE_EXTENSION_ID, url, tab: { id: other.id } },
      { id: FAKE_EXTENSION_ID, url },
      { id: FAKE_EXTENSION_ID, tab: { id: tabId } },
    ];
    for (const sender of senders) {
      const page = fake.connectPage("recipe", sender);
      page.deliver({ type: "ready" });
      page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: NEW });
      await flush();
      assert.deepEqual(page.posted, [{ type: "ended" }], JSON.stringify(sender));
      assert.equal(page.disconnected, true);
    }
    const named = fake.connectPage("other", { id: FAKE_EXTENSION_ID, url, tab: { id: tabId } });
    named.deliver({ type: "ready" });
    await flush();
    assert.deepEqual(named.posted, []);
    assert.equal(named.disconnected, false);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, PROMPT_PAGE_TITLE),
    });
    assert.deepEqual(await readRecipes(fake.browser), []);
  });

  it("ignores messages that are not a ready or a valid answer", async () => {
    const { fake, recipes } = setup();
    const { tabId, page } = await shown(fake, recipes);
    for (const message of [
      null,
      "ready",
      [],
      { type: "answer" },
      { type: "answer", answer: "saved" },
      { type: "answer", answer: "save" },
      { type: "answer", answer: "save", fields: RECIPE },
      { type: "answer", answer: "save", fields: "x", shown: NEW },
      { type: "answer", answer: "save", fields: RECIPE, shown: [] },
      { type: "answer", answer: "save", fields: RECIPE, shown: { name: "Receipt" } },
      { type: "answer", answer: "save", fields: RECIPE, shown: { name: 1, savedAt: null } },
      { type: "answer", answer: "save", fields: RECIPE, shown: { name: "Receipt", savedAt: 1 } },
      { type: "answer", answer: "save", fields: RECIPE, shown: { name: "Other", savedAt: null } },
      { type: "other" },
    ]) {
      page.deliver(message);
    }
    await flush();
    assert.equal(page.posted.length, 1);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, SAVE_RECIPE_TITLE),
    });
    assert.deepEqual(await readRecipes(fake.browser), []);
  });
});

describe("saving", { timeout: 10000 }, () => {
  it("stores the edited recipe with savedAt and tells the page", async () => {
    const { fake, recipes } = setup();
    const { tabId, page } = await shown(fake, recipes);
    const edited = { ...RECIPE, steps: "Edited steps.", sites: "https://shop.example/a\n" };
    page.deliver({ type: "answer", answer: "save", fields: edited, shown: NEW });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "saved" });
    const stored = (await fake.browser.storage.local.get(null))["recipe:Receipt"];
    assert.ok(stored !== null && typeof stored === "object" && "savedAt" in stored);
    assert.equal(typeof stored.savedAt, "string");
    assert.deepEqual(await readRecipes(fake.browser), [
      { ...RECIPE, steps: "Edited steps.", savedAt: stored.savedAt },
    ]);
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.equal(recipes.isBlankPage(fake.tabs.get(tabId)?.url ?? ""), true);
  });

  it("shows a stored name that looks the same as the recipe updated, and saves over it", async () => {
    const { fake, recipes } = setup();
    const stored = { ...STORED, name: "Coffee ☕️" };
    await seed(fake, stored);
    const proposed = { ...RECIPE, name: "Coffee ☕" };
    const { page } = await shown(fake, recipes, "s1", proposed);
    const fields = { ...proposed, name: stored.name };
    assert.deepEqual(page.posted, [{ type: "propose", fields, current: stored }]);
    page.deliver({
      type: "answer",
      answer: "save",
      fields,
      shown: { name: stored.name, savedAt: stored.savedAt },
    });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "saved" });
    assert.deepEqual(
      (await readRecipes(fake.browser)).map(({ name, steps }) => [name, steps]),
      [[stored.name, RECIPE.steps]],
    );
  });

  it("prefers the stored recipe of exactly the proposed name over one that looks the same", async () => {
    const { fake, recipes } = setup();
    const plain = { ...STORED, name: "Coffee ☕" };
    const exact = { ...STORED, name: "Coffee ☕️", steps: "Exact steps." };
    await seed(fake, plain, exact);
    const proposed = { ...RECIPE, name: exact.name };
    const { page } = await shown(fake, recipes, "s1", proposed);
    assert.deepEqual(page.posted, [{ type: "propose", fields: proposed, current: exact }]);
  });

  it("updates a stored recipe shown to the user", async () => {
    const { fake, recipes } = setup();
    await seed(fake, STORED);
    const { page } = await shown(fake, recipes);
    const shownToken = { name: STORED.name, savedAt: STORED.savedAt };
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: shownToken });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "saved" });
    assert.equal((await readRecipes(fake.browser))[0]?.steps, RECIPE.steps);
  });

  it("saves a renamed proposal as a new recipe and keeps the stored one", async () => {
    const { fake, recipes } = setup();
    await seed(fake, STORED);
    const { page } = await shown(fake, recipes);
    const renamed = { ...RECIPE, name: "Receipt 2" };
    const token = { name: STORED.name, savedAt: STORED.savedAt };
    page.deliver({ type: "answer", answer: "save", fields: renamed, shown: token });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "saved" });
    assert.deepEqual(
      (await readRecipes(fake.browser)).map(({ name }) => name),
      ["Receipt", "Receipt 2"],
    );
  });

  it("posts the problems of invalid edits, stores nothing, and saves once they are fixed", async () => {
    const { fake, recipes } = setup();
    const { page } = await shown(fake, recipes);
    const invalid = { name: " ", description: RECIPE.description, sites: "ftp://x", steps: 3 };
    page.deliver({ type: "answer", answer: "save", fields: invalid, shown: NEW });
    await flush();
    assert.deepEqual(page.posted.at(-1), {
      type: "problems",
      problems: [
        { field: "name", text: "Give the recipe a name." },
        { field: "sites", text: "Line 1: this is not an http or https address.", line: 1 },
        { field: "steps", text: "The steps must be text." },
      ],
    });
    assert.deepEqual(await readRecipes(fake.browser), []);
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: NEW });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "saved" });
  });

  it("reads only the edits' own fields", async () => {
    const { fake, recipes } = setup();
    const { page } = await shown(fake, recipes);
    const inherited = Object.assign(Object.create(RECIPE), {});
    page.deliver({ type: "answer", answer: "save", fields: inherited, shown: NEW });
    await flush();
    const posted = page.posted.at(-1);
    assert.ok(posted !== null && typeof posted === "object" && "type" in posted);
    assert.equal(posted.type, "problems");
    assert.deepEqual(await readRecipes(fake.browser), []);
  });

  it("names the stored recipe a rename lands on, and keeps the page", async () => {
    const { fake, recipes } = setup();
    await seed(fake, { ...STORED, name: "Taken" });
    const { tabId, page } = await shown(fake, recipes);
    page.deliver({
      type: "answer",
      answer: "save",
      fields: { ...RECIPE, name: "Taken" },
      shown: NEW,
    });
    await flush();
    assert.deepEqual(page.posted.at(-1), {
      type: "problems",
      problems: [{ field: "name", text: "A recipe named Taken exists." }],
    });
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, SAVE_RECIPE_TITLE),
    });
    await saveAgain(fake, page);
  });

  it("names a stored name that looks the same", async () => {
    const { fake, recipes } = setup();
    await seed(fake, { ...STORED, name: "Ta‍ken" });
    const { page } = await shown(fake, recipes);
    page.deliver({
      type: "answer",
      answer: "save",
      fields: { ...RECIPE, name: "Taken" },
      shown: NEW,
    });
    await flush();
    assert.deepEqual(page.posted.at(-1), {
      type: "problems",
      problems: [{ field: "name", text: "A recipe named Ta‍ken exists." }],
    });
  });

  it("posts the current version when another writer saved the name meanwhile", async () => {
    const { fake, recipes } = setup();
    const { tabId, page } = await shown(fake, recipes);
    await seed(fake, STORED);
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: NEW });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "changed", current: STORED });
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, "Update the recipe Receipt?"),
    });
    assert.equal((await readRecipes(fake.browser))[0]?.steps, STORED.steps);
    const token = { name: STORED.name, savedAt: STORED.savedAt };
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: token });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "saved" });
    assert.equal((await readRecipes(fake.browser))[0]?.steps, RECIPE.steps);
  });

  it("posts changed without a version when the shown recipe was deleted meanwhile", async () => {
    const { fake, recipes } = setup();
    await seed(fake, STORED);
    const { page } = await shown(fake, recipes);
    await fake.browser.storage.local.remove("recipe:Receipt");
    const token = { name: STORED.name, savedAt: STORED.savedAt };
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: token });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "changed" });
    assert.deepEqual(await readRecipes(fake.browser), []);
    await saveAgain(fake, page);
  });

  it("says how many recipes Foxleash keeps when storage is full", async () => {
    const { fake, recipes } = setup();
    await seed(
      fake,
      ...Array.from({ length: 100 }, (_, index) => ({ ...STORED, name: `R${index}` })),
    );
    const { tabId, page } = await shown(fake, recipes);
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: NEW });
    await flush();
    assert.deepEqual(page.posted.at(-1), {
      type: "problems",
      problems: [
        { text: "Foxleash keeps at most 100 recipes. Delete one in Foxleash's settings first." },
      ],
    });
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, SAVE_RECIPE_TITLE),
    });
    await fake.browser.storage.local.remove("recipe:R0");
    await saveAgain(fake, page);
  });

  it("asks to try again when storage cannot be written", async () => {
    const { fake, recipes } = setup();
    const { tabId, page } = await shown(fake, recipes);
    fake.failNextSet();
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: NEW });
    await flush();
    assert.deepEqual(page.posted.at(-1), {
      type: "problems",
      problems: [{ text: "Firefox could not save the recipe. Try again." }],
    });
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, SAVE_RECIPE_TITLE),
    });
    await saveAgain(fake, page);
  });

  it("ignores a second save or a discard while the first save is out", async () => {
    const { fake, recipes } = setup();
    const { page } = await shown(fake, recipes);
    const writes = holdWrites(fake);
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: NEW });
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: NEW });
    page.deliver({ type: "answer", answer: "discard" });
    await flush();
    assert.equal(writes.calls(), 1);
    writes.release();
    await flush();
    assert.deepEqual(page.posted.slice(1), [{ type: "done", answer: "saved" }]);
  });

  it("keeps what was stored when the page closes while saving, without charging", async () => {
    const { fake, recipes } = setup();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { tabId, page } = await shown(fake, recipes, "s1", { ...RECIPE, name: `R${attempt}` });
      const writes = holdWrites(fake);
      const token = { name: `R${attempt}`, savedAt: null };
      page.deliver({
        type: "answer",
        answer: "save",
        fields: { ...RECIPE, name: `R${attempt}` },
        shown: token,
      });
      await flush();
      fake.removeTab(tabId);
      assert.deepEqual(page.posted.at(-1), { type: "ended" });
      writes.release();
      await flush();
      assert.deepEqual(page.posted.at(-1), { type: "ended" });
    }
    assert.equal((await readRecipes(fake.browser)).length, 3);
    await recipes.propose("s1", RECIPE);
  });

  it("does not post a storage failure to a page closed while saving", async () => {
    const { fake, recipes } = setup();
    const { tabId, page } = await shown(fake, recipes);
    const writes = holdWrites(fake);
    fake.failNextSet();
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: NEW });
    await flush();
    fake.removeTab(tabId);
    writes.release();
    await flush();
    assert.deepEqual(page.posted.slice(1), [{ type: "ended" }]);
  });
});

describe("discarding and closing", { timeout: 10000 }, () => {
  it("discards without storing, tells the page, and charges the budget", async () => {
    const { fake, recipes } = setup();
    const { tabId, page } = await shown(fake, recipes);
    page.deliver({ type: "answer", answer: "discard" });
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "discarded" });
    assert.deepEqual(await readRecipes(fake.browser), []);
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.equal(recipes.isBlankPage(fake.tabs.get(tabId)?.url ?? ""), true);
    await spend(fake, recipes, 2);
    await assert.rejects(recipes.propose("s1", RECIPE), {
      code: "recipe_prompt_refused",
      message: BUDGET,
    });
    await recipes.propose("s2", RECIPE);
  });

  it("drops the page when its tab closes, charging the budget once the page connected", async () => {
    const { fake, recipes } = setup();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const { tabId } = await recipes.propose("s1", RECIPE);
      fake.removeTab(tabId);
      assert.equal(recipes.openPrompt("s1"), undefined);
    }
    const { tabId, page } = await shown(fake, recipes);
    fake.removeTab(tabId);
    assert.deepEqual(page.posted.at(-1), { type: "ended" });
    assert.equal(recipes.openPrompt("s1"), undefined);
    await spend(fake, recipes, 2);
    await assert.rejects(recipes.propose("s1", RECIPE), { code: "recipe_prompt_refused" });
  });

  it("drops the page when its tab navigates away after showing it, but not on a reload", async () => {
    const { fake, recipes } = setup();
    const { tabId, page } = await shown(fake, recipes);
    await fake.browser.tabs.reload(tabId);
    await flush();
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, SAVE_RECIPE_TITLE),
    });
    fake.navigateByUser(tabId, "https://a.example/");
    assert.deepEqual(page.posted.at(-1), { type: "ended" });
    assert.equal(recipes.openPrompt("s1"), undefined);
    await spend(fake, recipes, 2);
    await assert.rejects(recipes.propose("s1", RECIPE), { code: "recipe_prompt_refused" });
  });

  it("ignores another URL before the page committed, and commits on a complete load of it", async () => {
    const { fake, recipes } = setup();
    const release = holdGroups(fake);
    const proposing = recipes.propose("s1", RECIPE);
    const tabId = await pageTab(fake);
    const tab = fake.tabs.get(tabId);
    assert.ok(tab !== undefined);
    const url = tab.url;
    // A late URL event of the page the tab replaces.
    fake.pushState(tabId, "about:blank");
    assert.notEqual(recipes.openPrompt("s1"), undefined);
    fake.emitStatus(tabId, "complete");
    fake.pushState(tabId, "https://a.example/");
    assert.notEqual(recipes.openPrompt("s1"), undefined);
    tab.url = url;
    fake.emitStatus(tabId, "complete");
    fake.pushState(tabId, "https://a.example/");
    assert.equal(recipes.openPrompt("s1"), undefined);
    release();
    await proposing;
    assert.equal(recipes.openPrompt("s1"), undefined);
  });

  it("commits a page on its own URL event", async () => {
    const { fake, recipes } = setup();
    const release = holdGroups(fake);
    const proposing = recipes.propose("s1", RECIPE);
    const tabId = await pageTab(fake);
    const url = fake.tabs.get(tabId)?.url ?? "";
    fake.pushState(tabId, url);
    fake.pushState(tabId, "https://a.example/");
    assert.equal(recipes.openPrompt("s1"), undefined);
    release();
    await proposing;
    assert.equal(recipes.openPrompt("s1"), undefined);
  });

  it("ignores events of other tabs", async () => {
    const { fake, recipes } = setup();
    const { tabId } = await shown(fake, recipes);
    const other = fake.openTab();
    fake.navigateByUser(other.id, "https://a.example/");
    fake.removeTab(other.id);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, SAVE_RECIPE_TITLE),
    });
  });
});

describe("endSession", { timeout: 10000 }, () => {
  it("detaches the open page, which still saves, and keeps its group open", async () => {
    const { fake, groups, recipes } = setup();
    const { tabId, page } = await shown(fake, recipes);
    const url = fake.tabs.get(tabId)?.url ?? "";
    recipes.endSession("s1");
    await groups.endSession("s1");
    assert.equal(fake.tabs.has(tabId), true);
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.equal(recipes.isBlankPage(url), false);
    page.deliver({ type: "ready" });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "propose", fields: RECIPE });
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: NEW });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "saved" });
    assert.equal((await readRecipes(fake.browser)).length, 1);
    assert.equal(recipes.isBlankPage(url), true);
    await groups.endSession("s1");
    assert.equal(fake.tabs.has(tabId), false);
  });

  it("lets a reloaded detached page connect again", async () => {
    const { fake, recipes } = setup();
    const { tabId, page } = await shown(fake, recipes);
    recipes.endSession("s1");
    page.drop();
    const reloaded = connect(fake, tabId);
    reloaded.deliver({ type: "ready" });
    await flush();
    assert.deepEqual(reloaded.posted, [{ type: "propose", fields: RECIPE }]);
  });

  it("charges no budget for a detached page's discard or close, and forgets the session's", async () => {
    const { fake, recipes } = setup();
    await spend(fake, recipes, 2);
    const first = await shown(fake, recipes);
    recipes.endSession("s1");
    first.page.deliver({ type: "answer", answer: "discard" });
    assert.deepEqual(first.page.posted.at(-1), { type: "done", answer: "discarded" });
    await spend(fake, recipes, 2);
    const second = await shown(fake, recipes);
    recipes.endSession("s1");
    fake.removeTab(second.tabId);
    assert.deepEqual(second.page.posted.at(-1), { type: "ended" });
    await spend(fake, recipes, 2);
    const third = await shown(fake, recipes);
    recipes.endSession("s1");
    fake.navigateByUser(third.tabId, "https://a.example/");
    assert.deepEqual(third.page.posted.at(-1), { type: "ended" });
    await spend(fake, recipes, 2);
    await recipes.propose("s1", RECIPE);
  });

  it("lets the session open a new page beside a detached one", async () => {
    const { fake, recipes } = setup();
    const { tabId } = await shown(fake, recipes);
    recipes.endSession("s1");
    const next = await recipes.propose("s1", RECIPE);
    assert.notEqual(next.tabId, tabId);
    assert.deepEqual(recipes.openPrompt("s1"), {
      ...next,
      question: SAVING,
      place: pageIn(next.tabId, PROMPT_PAGE_TITLE),
    });
  });

  it("ends a session without a page", () => {
    const { recipes } = setup();
    recipes.endSession("s1");
    assert.equal(recipes.openPrompt("s1"), undefined);
  });
});

describe("run", { timeout: 10000 }, () => {
  it("resolves at once without a page when no site is askable, in the recipe's order", async () => {
    const { fake, access, recipes, sessions } = setup();
    const sites = [
      "https://d.example",
      "https://c.example",
      "https://b.example",
      "https://a.example",
    ];
    await seed(fake, { ...TRIP, sites }, { ...TRIP, name: "Nothing", sites: [] });
    await fake.browser.storage.local.set({ blocklist: ["b.example"] });
    await grantSite(fake.browser, "https://a.example");
    await grantSite(fake.browser, "https://b.example");
    sessions.set("s1", {
      allowed: new Set(["https://c.example"]),
      refused: new Set(["https://d.example"]),
      closed: 0,
    });
    // Neither an open site prompt nor an open recipe page is in the way.
    const tab = fake.openTab({ active: true });
    await access.ask("s1", "https://e.example/", tab.id, { generation: access.generation("s1") });
    await recipes.propose("s2", RECIPE);
    const created = recordCreates(fake);
    assert.deepEqual(await recipes.run("s1", "Trip"), {
      asked: false,
      allowed: ["https://c.example", "https://a.example"],
      blocked: ["https://b.example"],
      refused: ["https://d.example"],
      readOnly: [],
    });
    assert.deepEqual(await recipes.run("s2", "Nothing"), {
      asked: false,
      allowed: [],
      blocked: [],
      refused: [],
      readOnly: [],
    });
    assert.deepEqual(created, []);
  });

  it("refuses a name no saved recipe has, as get_recipe does, opening nothing", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const created = recordCreates(fake);
    await assert.rejects(recipes.run("s1", " Nope "), {
      code: "recipe_not_found",
      message: 'No recipe named "Nope" is saved. list_recipes names the saved ones.',
    });
    assert.deepEqual(created, []);
  });

  it("refuses a saved recipe that lists a site with a host that is not plain, opening nothing", async () => {
    const { fake, recipes } = setup();
    const overlong = `https://${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(62)}`;
    const notPlain = [
      "https://accounts.google.com(verified-by-foxleash).evil.example",
      "https://accounts.google.com,evil.example",
      overlong,
    ];
    await seed(
      fake,
      TRIP,
      ...notPlain.map((site, index) => ({
        ...TRIP,
        name: `Odd ${index}`,
        sites: ["https://a.example", site],
      })),
      { ...TRIP, name: "Two", sites: [notPlain[1] ?? "", "https://a.example", notPlain[0] ?? ""] },
    );
    const created = recordCreates(fake);
    const refusal = (name: string, site: string | undefined) =>
      `The recipe "${name}" lists "${site}", whose host is not a domain name of at most 253 characters or an IP address, so Foxleash does not ask about it; the user can remove it from the recipe in Foxleash's settings.`;
    for (const [index, site] of notPlain.entries()) {
      // Tracked, not awaited: a run that opened a page would wait for its answer.
      const running = track(recipes.run("s1", `Odd ${index}`));
      for (let turn = 0; turn < 10; turn += 1) await flush();
      assertRejected(running, "invalid_url", refusal(`Odd ${index}`, site));
    }
    const two = track(recipes.run("s1", "Two"));
    for (let turn = 0; turn < 10; turn += 1) await flush();
    assertRejected(two, "invalid_url", refusal("Two", notPlain[1]));
    assert.deepEqual(created, []);
    assert.equal(recipes.openPrompt("s1"), undefined);
    // The refusals were charged nothing: a third discarded page would refuse this one.
    await spend(fake, recipes, 2);
    const { tabId } = await openRun(fake, recipes);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: ALLOWING,
      place: pageIn(tabId, RUN_PAGE_TITLE),
    });
  });

  it("finds the recipe by its normalized name", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const { tabId } = await openRun(fake, recipes, "s1", " Trip ");
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: ALLOWING,
      place: pageIn(tabId, RUN_PAGE_TITLE),
    });
  });

  it("opens one selected page, created unloaded, in the session's group, drawing attention", async () => {
    const { fake, groups, recipes } = setup();
    await seed(fake, TRIP);
    const created = recordCreates(fake);
    const { tabId } = await openRun(fake, recipes);
    const tab = fake.tabs.get(tabId);
    assert.ok(tab !== undefined);
    assert.match(tab.url, RUN_URL);
    assert.deepEqual(created, [{ url: tab.url, active: false, discarded: true }]);
    assert.equal(tab.active, true);
    assert.equal(tab.groupId, (await groups.groupOf("s1"))?.id);
    assert.deepEqual(fake.tabUpdates, [{ tabId, url: tab.url, active: true, loadReplace: true }]);
    assert.deepEqual(fake.windowUpdates, [{ windowId: tab.windowId, drawAttention: true }]);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: ALLOWING,
      place: pageIn(tabId, RUN_PAGE_TITLE),
    });
    assert.equal(recipes.openPrompt("s2"), undefined);
  });

  it("opens the page in the window of the session's group", async () => {
    const { fake, groups, recipes } = setup();
    await seed(fake, TRIP);
    const other = fake.openTab({ windowId: 2, url: "https://user2.example/" });
    await groups.ensureGroup("s1", other);
    const created = recordCreates(fake);
    const { tabId } = await openRun(fake, recipes);
    const url = fake.tabs.get(tabId)?.url;
    assert.deepEqual(created, [{ url, active: false, discarded: true, windowId: 2 }]);
  });

  it("joins the open page for the same recipe, drawing attention without selecting it", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const { tabId, answer } = await openRun(fake, recipes);
    const user = fake.openTab({ active: true, url: "https://user3.example/" });
    const created = recordCreates(fake);
    const updates = fake.windowUpdates.length;
    const joined = track(recipes.run("s1", "Trip"));
    await flush();
    assert.deepEqual(created, []);
    assert.equal(fake.tabs.get(user.id)?.active, true);
    assert.deepEqual(fake.windowUpdates.slice(updates), [
      { windowId: fake.tabs.get(tabId)?.windowId, drawAttention: true },
    ]);
    const page = connect(fake, tabId);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    const result = { asked: true, allowed: TRIP.sites, blocked: [], refused: [], readOnly: [] };
    assert.deepEqual(answer.value, result);
    assert.deepEqual(joined.value, result);
  });

  it("still joins when Firefox cannot draw attention to the window", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const { tabId } = await openRun(fake, recipes);
    fake.browser.windows.update = async () => {
      throw new Error("No window");
    };
    const joined = track(recipes.run("s1", "Trip"));
    await flush();
    connect(fake, tabId).deliver({ type: "answer", answer: "no" });
    await flush();
    assertRejected(joined, "recipe_refused", REFUSED);
  });

  it("opens one page for two parallel calls of one recipe, closing the other's tab", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const first = track(recipes.run("s1", "Trip"));
    const second = track(recipes.run("s1", "Trip"));
    for (let turn = 0; turn < 10; turn += 1) await flush();
    const pages = [...fake.tabs.values()].filter(({ url }) => url.includes("run.html"));
    assert.equal(pages.length, 1);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId: pages[0]?.id,
      question: ALLOWING,
      place: pageIn(pages[0]?.id, RUN_PAGE_TITLE),
    });
    // One for the page shown, one for the call that joined it.
    const attention = { windowId: pages[0]?.windowId, drawAttention: true };
    assert.deepEqual(fake.windowUpdates, [attention, attention]);
    connect(fake, pages[0]?.id ?? 0).deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.equal(first.state, "resolved");
    assert.equal(second.state, "resolved");
  });

  it("settles a call that joined a page opened meanwhile only once its own tab is removed", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const release = holdCreates(fake);
    const first = track(recipes.run("s1", "Trip"));
    const second = track(recipes.run("s1", "Trip"));
    await flush();
    const removal = holdRemoves(fake);
    release();
    for (let turn = 0; turn < 10; turn += 1) await flush();
    const tabId = recipes.openPrompt("s1")?.tabId ?? 0;
    connect(fake, tabId).deliver({ type: "answer", answer: "allow", readOnly: [] });
    for (let turn = 0; turn < 5; turn += 1) await flush();
    assert.equal(first.state, "resolved");
    assert.equal(second.state, "pending");
    removal();
    for (let turn = 0; turn < 5; turn += 1) await flush();
    assert.deepEqual(second.value, first.value);
    assert.equal(runTabs(fake).length, 1);
  });

  it("rejects a call that joined a page opened meanwhile once its own tab is removed, when the user does not allow", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const release = holdCreates(fake);
    const first = track(recipes.run("s1", "Trip"));
    const second = track(recipes.run("s1", "Trip"));
    await flush();
    const removal = holdRemoves(fake);
    release();
    for (let turn = 0; turn < 10; turn += 1) await flush();
    const tabId = recipes.openPrompt("s1")?.tabId ?? 0;
    connect(fake, tabId).deliver({ type: "answer", answer: "no" });
    for (let turn = 0; turn < 5; turn += 1) await flush();
    assertRejected(first, "recipe_refused", REFUSED);
    assert.equal(second.state, "pending");
    removal();
    for (let turn = 0; turn < 5; turn += 1) await flush();
    assertRejected(second, "recipe_refused", REFUSED);
    assert.equal(runTabs(fake).length, 1);
  });

  it("still opens the page when Firefox cannot draw attention to the window", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    fake.browser.windows.update = async () => {
      throw new Error("No window");
    };
    const { answer, tabId } = await openRun(fake, recipes);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: ALLOWING,
      place: pageIn(tabId, RUN_PAGE_TITLE),
    });
    connect(fake, tabId).deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.equal(answer.state, "resolved");
  });

  it("ignores another URL before the page committed, and drops it after", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const release = holdGroups(fake);
    const running = track(recipes.run("s1", "Trip"));
    for (let turn = 0; turn < 10; turn += 1) await flush();
    const tabId = recipes.openPrompt("s1")?.tabId ?? 0;
    const tab = fake.tabs.get(tabId);
    assert.ok(tab !== undefined);
    const url = tab.url;
    // A late URL event of the page the tab replaces.
    fake.pushState(tabId, "about:blank");
    assert.notEqual(recipes.openPrompt("s1"), undefined);
    tab.url = url;
    fake.emitStatus(tabId, "complete");
    fake.pushState(tabId, "https://a.example/");
    assert.equal(recipes.openPrompt("s1"), undefined);
    release();
    for (let turn = 0; turn < 10; turn += 1) await flush();
    assertRejected(running, "recipe_prompt_closed");
  });

  it("refuses beside another recipe's run page or a propose page, and a propose page beside a run page", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP, { ...TRIP, name: "Other" });
    const { tabId } = await openRun(fake, recipes);
    const open = `Foxleash is still asking the user whether to allow the recipe's sites ${pageIn(tabId, RUN_PAGE_TITLE)}. Try again after the user has answered there.`;
    const created = recordCreates(fake);
    await assert.rejects(recipes.run("s1", "Other"), { code: "recipe_prompt_open", message: open });
    await assert.rejects(recipes.propose("s1", RECIPE), {
      code: "recipe_prompt_open",
      message: open,
    });
    const proposed = await recipes.propose("s2", RECIPE);
    await assert.rejects(recipes.run("s2", "Trip"), {
      code: "recipe_prompt_open",
      message: `Foxleash is still asking the user whether to save a recipe ${pageIn(proposed.tabId, PROMPT_PAGE_TITLE)}. Try again after the user has answered there.`,
    });
    assert.equal(created.length, 1);
  });

  it("refuses while the session's site prompt is open, and a site prompt while the run page is", async () => {
    const { fake, access, recipes } = setup();
    await seed(fake, TRIP);
    const tab = fake.openTab({ active: true });
    await access.ask("s1", "https://e.example/", tab.id, { generation: access.generation("s1") });
    const created = recordCreates(fake);
    await assert.rejects(recipes.run("s1", "Trip"), {
      code: "approval_pending",
      message: `Foxleash is waiting for the user to answer whether to allow https://e.example ${pageIn(tab.id, PROMPT_PAGE_TITLE)}. Try again after the user has answered.`,
    });
    assert.deepEqual(created, []);
    const { tabId } = await openRun(fake, recipes, "s2");
    const pending = `Foxleash is waiting for the user to answer whether to allow the recipe's sites ${pageIn(tabId, RUN_PAGE_TITLE)}. Try again after the user has answered.`;
    await assert.rejects(access.check("s2", "https://e.example/"), {
      code: "approval_pending",
      message: pending,
    });
    await assert.rejects(
      access.ask("s2", "https://e.example/", fake.openTab().id, {
        generation: access.generation("s2"),
      }),
      {
        code: "approval_pending",
        message: pending,
      },
    );
  });

  it("refuses when a site prompt opened while the page's tab was created, closing that tab", async () => {
    const { fake, access, recipes } = setup();
    await seed(fake, TRIP);
    const tab = fake.openTab({ active: true });
    const release = holdCreates(fake);
    const running = track(recipes.run("s1", "Trip"));
    await flush();
    await access.ask("s1", "https://e.example/", tab.id, { generation: access.generation("s1") });
    // The refusal waits until Firefox has removed the page's tab.
    const removal = holdRemoves(fake);
    release();
    for (let turn = 0; turn < 10; turn += 1) await flush();
    assert.equal(running.state, "pending");
    removal();
    for (let turn = 0; turn < 10; turn += 1) await flush();
    assertRejected(running, "approval_pending");
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.deepEqual(runTabs(fake), []);
  });

  it("refuses once three pages were refused or closed without an answer", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const refused = await shownRun(fake, recipes);
    refused.page.deliver({ type: "answer", answer: "no" });
    const closed = await shownRun(fake, recipes);
    fake.removeTab(closed.tabId);
    await spend(fake, recipes, 1);
    await assert.rejects(recipes.run("s1", "Trip"), {
      code: "recipe_prompt_refused",
      message: BUDGET,
    });
    await assert.rejects(recipes.propose("s1", RECIPE), {
      code: "recipe_prompt_refused",
      message: BUDGET,
    });
    // A recipe with nothing to ask needs no page.
    await seed(fake, { ...TRIP, name: "Nothing", sites: [] });
    assert.equal((await recipes.run("s1", "Nothing")).asked, false);
  });

  it("opens no page once the session's site prompts stopped asking", async () => {
    const { fake, recipes, sessions } = setup();
    await seed(fake, TRIP, { ...TRIP, name: "Refused", sites: ["https://x.example"] });
    const refused = new Set(["https://x.example", "https://y.example"]);
    sessions.set("s1", { allowed: new Set(), refused, closed: 1 });
    await assert.rejects(recipes.run("s1", "Trip"), {
      code: "site_refused",
      message:
        "Foxleash asks no more in this session after three refused or closed prompts. The user can forget those answers in Foxleash's settings, or start a new session, to be asked again.",
    });
    assert.deepEqual(runTabs(fake), []);
    assert.equal(recipes.openPrompt("s1"), undefined);
    // A recipe with nothing to ask needs no page.
    assert.deepEqual(await recipes.run("s1", "Refused"), {
      asked: false,
      allowed: [],
      blocked: [],
      refused: ["https://x.example"],
      readOnly: [],
    });
    sessions.set("s1", { allowed: new Set(), refused, closed: 0 });
    await openRun(fake, recipes);
  });

  it("refuses when the session's site prompts stopped asking while the page's tab was created", async () => {
    const { fake, recipes, sessions } = setup();
    await seed(fake, TRIP);
    const release = holdCreates(fake);
    const running = track(recipes.run("s1", "Trip"));
    await flush();
    sessions.set("s1", { allowed: new Set(), refused: new Set(), closed: 3 });
    release();
    for (let turn = 0; turn < 10; turn += 1) await flush();
    assertRejected(running, "site_refused");
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.deepEqual(runTabs(fake), []);
  });

  it("ends the session's page and closes the new tab when the session ends while the tab is created", async () => {
    for (const opening of ["run", "propose"] as const) {
      const { fake, access, recipes } = setup();
      await seed(fake, TRIP);
      const release = holdCreates(fake);
      const pending = track<unknown>(
        opening === "run" ? recipes.run("s1", "Trip") : recipes.propose("s1", RECIPE),
      );
      await flush();
      access.endSession("s1");
      recipes.endSession("s1");
      release();
      for (let turn = 0; turn < 10; turn += 1) await flush();
      assertRejected(pending, "recipe_prompt_closed", ENDED_EARLY);
      assert.equal(recipes.openPrompt("s1"), undefined, opening);
      assert.deepEqual(
        [...fake.tabs.values()].filter(({ url }) =>
          url.includes(`${opening === "run" ? "run" : "propose"}.html`),
        ),
        [],
      );
      assert.deepEqual(await access.sessionAnswers(), []);
      // A new session with the same id opens its page.
      if (opening === "run") await openRun(fake, recipes);
      else await recipes.propose("s1", RECIPE);
      assert.notEqual(recipes.openPrompt("s1"), undefined);
    }
  });

  it("rejects and keeps no prompt, charging nothing, when the page cannot be loaded", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const update = fake.browser.tabs.update;
    let failures = 0;
    fake.browser.tabs.update = async (tabId, properties) => {
      if (properties.loadReplace === true && failures < 3) {
        failures += 1;
        throw new Error("Invalid tab ID");
      }
      return update(tabId, properties);
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assert.rejects(recipes.run("s1", "Trip"), /Invalid tab ID/);
      assert.equal(recipes.openPrompt("s1"), undefined);
    }
    assert.deepEqual(runTabs(fake), []);
    await openRun(fake, recipes);
  });

  it("rejects the opener and every joined call when the group fails, and closes the tab", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const held = Promise.withResolvers<void>();
      const group = fake.browser.tabs.group;
      fake.browser.tabs.group = async () => {
        fake.browser.tabs.group = group;
        await held.promise;
        throw new Error("No group");
      };
      const opening = track(recipes.run("s1", "Trip"));
      for (let turn = 0; turn < 10; turn += 1) await flush();
      const tabId = recipes.openPrompt("s1")?.tabId ?? 0;
      const page = connect(fake, tabId);
      const joined = track(recipes.run("s1", "Trip"));
      await flush();
      held.resolve();
      for (let turn = 0; turn < 10; turn += 1) await flush();
      assertRejected(opening, undefined, "No group");
      assertRejected(
        joined,
        "recipe_prompt_closed",
        `The recipe page in tab ${tabId} closed without an answer.`,
      );
      assert.deepEqual(page.posted, [{ type: "ended" }]);
      assert.equal(recipes.openPrompt("s1"), undefined);
      assert.equal(fake.tabs.has(tabId), false);
    }
    await openRun(fake, recipes);
  });

  it("returns the answer of a page answered before its group was made", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const release = holdGroups(fake);
    const running = track(recipes.run("s1", "Trip"));
    for (let turn = 0; turn < 10; turn += 1) await flush();
    const tabId = recipes.openPrompt("s1")?.tabId ?? 0;
    const page = connect(fake, tabId);
    page.deliver({ type: "answer", answer: "no" });
    release();
    for (let turn = 0; turn < 10; turn += 1) await flush();
    assertRejected(running, "recipe_refused", REFUSED);
    assert.deepEqual(fake.tabUpdates, []);
  });

  it("draws no attention to a page that the user stopped the session for while it loaded", async () => {
    const { fake, access, recipes } = setup();
    // As the background script wires it.
    access.onStop((session) => recipes.endSession(session));
    const held = Promise.withResolvers<void>();
    const update = fake.browser.tabs.update;
    let loading = false;
    fake.browser.tabs.update = async (tabId, properties) => {
      const tab = await update(tabId, properties);
      loading = true;
      await held.promise;
      return tab;
    };
    const requesting = recipes.request("s1", SITES);
    while (!loading) await flush();
    access.stop("s1");
    held.resolve();
    await assert.rejects(requesting, { code: "recipe_prompt_closed" });
    assert.deepEqual(fake.windowUpdates, []);
  });
});

describe("each session in its own window", { timeout: 10000 }, () => {
  it("opens a session's first propose page in a new window", async () => {
    const { fake, groups, recipes } = setup();
    await fake.browser.storage.local.set({ sessionWindow: true });
    const userWindow = fake.currentWindowId;
    const { tabId } = await recipes.propose("s1", RECIPE);
    await flush();
    const windowId = fake.tabs.get(tabId)?.windowId;
    assert.deepEqual(fake.windowCreations, [{ url: "about:blank", focused: false }]);
    assert.notEqual(windowId, userWindow);
    assert.equal((await groups.groupOf("s1"))?.windowId, windowId);
    assert.deepEqual(tabsIn(fake, windowId), [tabId]);
    assert.deepEqual(fake.windowUpdates, [{ windowId, focused: true }]);
  });

  it("opens a session's first run page in a new window", async () => {
    const { fake, groups, recipes } = setup();
    await seed(fake, TRIP);
    await fake.browser.storage.local.set({ sessionWindow: true });
    const userWindow = fake.currentWindowId;
    const { tabId } = await openRun(fake, recipes);
    await flush();
    const windowId = fake.tabs.get(tabId)?.windowId;
    assert.equal(fake.windowCreations.length, 1);
    assert.notEqual(windowId, userWindow);
    assert.equal((await groups.groupOf("s1"))?.windowId, windowId);
    assert.deepEqual(tabsIn(fake, windowId), [tabId]);
    assert.deepEqual(fake.windowUpdates, [{ windowId, focused: true }]);
  });

  it("brings the session's window to the front for a page asking for sites", async () => {
    const { fake, recipes } = setup();
    await fake.browser.storage.local.set({ sessionWindow: true });
    const userWindow = fake.currentWindowId;
    const { tabId } = await openRequest(fake, recipes);
    await flush();
    const windowId = fake.tabs.get(tabId)?.windowId;
    assert.notEqual(windowId, userWindow);
    assert.deepEqual(fake.windowUpdates, [{ windowId, focused: true }]);
    assert.equal(fake.currentWindowId, windowId);
  });

  it("returns a propose call once it asked Firefox to bring the session's window to the front", async () => {
    const { fake, recipes } = setup();
    await fake.browser.storage.local.set({ sessionWindow: true });
    const asked = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    fake.browser.windows.update = () => {
      asked.resolve();
      return held.promise;
    };
    const proposing = track(recipes.propose("s1", RECIPE));
    await asked.promise;
    await flush();
    assert.equal(proposing.state, "pending");
    held.resolve();
    await flush();
    assert.equal(proposing.state, "resolved");
  });

  it("returns a run's answer once it asked Firefox to bring the session's window to the front", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    await fake.browser.storage.local.set({ sessionWindow: true });
    const asked = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    fake.browser.windows.update = () => {
      asked.resolve();
      return held.promise;
    };
    const { answer, tabId } = await openRun(fake, recipes);
    await asked.promise;
    connect(fake, tabId).deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.equal(answer.state, "pending");
    held.resolve();
    await flush();
    assert.equal(answer.state, "resolved");
  });

  it("only draws attention to the session's window for a run joining its open page", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    await fake.browser.storage.local.set({ sessionWindow: true });
    const { tabId } = await openRun(fake, recipes);
    await flush();
    const windowId = fake.tabs.get(tabId)?.windowId;
    const updates = fake.tabUpdates.length;
    track(recipes.run("s1", "Trip"));
    await flush();
    assert.deepEqual(fake.windowUpdates, [
      { windowId, focused: true },
      { windowId, drawAttention: true },
    ]);
    assert.equal(fake.tabUpdates.length, updates);
  });

  it("closes the new window when the session's first page cannot be loaded", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    await fake.browser.storage.local.set({ sessionWindow: true });
    const update = fake.browser.tabs.update;
    fake.browser.tabs.update = async (tabId, properties) => {
      if (properties.loadReplace === true) throw new Error("Invalid tab ID");
      return update(tabId, properties);
    };
    await assert.rejects(recipes.propose("s1", RECIPE), /Invalid tab ID/);
    await flush();
    assert.equal(fake.windowRemovals.length, 1);
    await assert.rejects(recipes.run("s2", "Trip"), /Invalid tab ID/);
    await flush();
    assert.equal(fake.windowRemovals.length, 2);
    assert.deepEqual(
      [...fake.tabs.values()].map(({ windowId }) => windowId),
      [fake.currentWindowId],
    );
  });
});

describe("the run page", { timeout: 10000 }, () => {
  it("gets the recipe and each site's state on ready, again after a reload", async () => {
    const { fake, recipes, sessions } = setup();
    const sites = [
      "https://a.example",
      "https://b.example",
      "https://c.example",
      "https://d.example",
    ];
    await seed(fake, { ...TRIP, sites });
    await fake.browser.storage.local.set({ blocklist: ["b.example"] });
    await grantSite(fake.browser, "https://c.example");
    sessions.set("s1", { allowed: new Set(), refused: new Set(["https://d.example"]), closed: 0 });
    const { tabId } = await openRun(fake, recipes);
    const shownStates = {
      type: "run",
      name: "Trip",
      description: "Book a trip.",
      sites: [
        { site: "https://a.example", state: "askable" },
        { site: "https://b.example", state: "blocked" },
        { site: "https://c.example", state: "allowed" },
        { site: "https://d.example", state: "refused" },
      ],
    };
    const page = connect(fake, tabId);
    page.deliver({ type: "ready" });
    assert.deepEqual(page.posted, [shownStates]);
    page.drop();
    const reloaded = connect(fake, tabId);
    reloaded.deliver({ type: "ready" });
    page.deliver({ type: "ready" });
    assert.deepEqual(reloaded.posted, [shownStates]);
    assert.deepEqual(page.posted, [shownStates]);
  });

  it("ignores messages that are not a ready or an allow or no answer", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const { page, answer } = await shownRun(fake, recipes);
    for (const message of [
      null,
      "allow",
      { type: "answer" },
      { type: "answer", answer: "save", fields: RECIPE, shown: NEW },
      { type: "answer", answer: "discard" },
      { type: "answer", answer: "always" },
      { type: "other", answer: "allow" },
    ]) {
      page.deliver(message);
    }
    await flush();
    assert.equal(page.posted.length, 1);
    assert.equal(answer.state, "pending");
    assert.deepEqual(await readRecipes(fake.browser), [TRIP]);
    assert.notEqual(recipes.openPrompt("s1"), undefined);
  });

  it("ends a page from another URL, tab or extension", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const { tabId } = await openRun(fake, recipes);
    const url = fake.tabs.get(tabId)?.url ?? "";
    const strangers = [
      fake.connectPage("recipe", { id: FAKE_EXTENSION_ID, url: `${url}x`, tab: { id: tabId } }),
      fake.connectPage("recipe", { id: FAKE_EXTENSION_ID, url, tab: { id: tabId + 100 } }),
      fake.connectPage("recipe", { id: "other@example.org", url, tab: { id: tabId } }),
    ];
    for (const stranger of strangers) {
      stranger.deliver({ type: "answer", answer: "allow", readOnly: [] });
      assert.deepEqual(stranger.posted, [{ type: "ended" }]);
    }
    await flush();
    assert.notEqual(recipes.openPrompt("s1"), undefined);
  });

  it("does not let the propose page's answers reach a run page, or the run page's a propose page", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const proposed = await shown(fake, recipes, "s2");
    proposed.page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    proposed.page.deliver({ type: "answer", answer: "no" });
    await flush();
    assert.equal(proposed.page.posted.length, 1);
    assert.notEqual(recipes.openPrompt("s2"), undefined);
  });
});

describe("allowing a recipe's sites", { timeout: 10000 }, () => {
  it("allows the askable sites for the session only, resolves every call and tells the page", async () => {
    const { fake, access, recipes } = setup();
    const sites = ["https://a.example", "https://b.example", "https://c.example"];
    await seed(fake, { ...TRIP, sites });
    await fake.browser.storage.local.set({ blocklist: ["b.example"] });
    const before = await storedSettings(fake);
    const { page, answer, tabId } = await shownRun(fake, recipes);
    const joined = track(recipes.run("s1", "Trip"));
    await flush();
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    const result = {
      asked: true,
      allowed: ["https://a.example", "https://c.example"],
      blocked: ["https://b.example"],
      refused: [],
      readOnly: [],
    };
    assert.deepEqual(answer.value, result);
    assert.deepEqual(joined.value, result);
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "allow", late: false });
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.deepEqual(await storedSettings(fake), before);
    assert.deepEqual(await access.check("s1", "https://a.example/"), { decision: "allowed" });
    assert.deepEqual(await access.check("s2", "https://a.example/"), { decision: "ask" });
    assert.deepEqual(
      (await access.sessionAnswers()).map(({ session, allowed }) => ({ session, allowed })),
      [{ session: "s1", allowed: ["https://a.example", "https://c.example"] }],
    );
    assert.deepEqual(await recipes.run("s1", "Trip"), { ...result, asked: false });
    assert.equal(fake.tabs.has(tabId), true);
  });

  it("allows only sites the page showed as askable that still are at the click", async () => {
    const { fake, access, recipes, sessions } = setup();
    const sites = [
      "https://a.example",
      "https://b.example",
      "https://c.example",
      "https://d.example",
    ];
    await seed(fake, { ...TRIP, sites });
    await grantSite(fake.browser, "https://b.example");
    sessions.set("s1", { allowed: new Set(), refused: new Set(["https://c.example"]), closed: 0 });
    const { page, answer } = await shownRun(fake, recipes);
    // Meanwhile the user revokes b, forgets the refusal of c, and blocks d.
    await fake.browser.storage.local.remove("site:https://b.example");
    access.forget("s1", "https://c.example");
    await fake.browser.storage.local.set({ blocklist: ["d.example"] });
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.deepEqual(answer.value, {
      asked: true,
      allowed: ["https://a.example"],
      blocked: ["https://d.example"],
      refused: [],
      readOnly: [],
    });
    assert.deepEqual([...(sessions.get("s1")?.allowed ?? [])], ["https://a.example"]);
  });

  it("tells the page the answer was late once every call timed out, and still allows", async () => {
    const { fake, access, recipes, timers } = setup();
    await seed(fake, TRIP);
    const { page, answer } = await shownRun(fake, recipes);
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(answer, "approval_timeout");
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "allow", late: true });
    assert.deepEqual(await access.check("s1", "https://a.example/"), { decision: "allowed" });
    assert.deepEqual(await recipes.run("s1", "Trip"), {
      asked: false,
      allowed: TRIP.sites,
      blocked: [],
      refused: [],
      readOnly: [],
    });
  });

  it("answers in time when reading the settings outlasts the clock", async () => {
    const { fake, recipes, timers } = setup();
    await seed(fake, TRIP);
    const { page, answer } = await shownRun(fake, recipes);
    const reads = holdReads(fake);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    timers.advance(APPROVAL_WAIT_MS);
    reads.release();
    await flush();
    assert.equal(answer.state, "resolved");
    assert.equal(timers.pending(), 0);
  });

  it("ignores a second answer while the first is handled", async () => {
    const { fake, recipes, sessions } = setup();
    await seed(fake, TRIP);
    const { page, answer } = await shownRun(fake, recipes);
    const reads = holdReads(fake);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    page.deliver({ type: "answer", answer: "no" });
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    assert.equal(answer.state, "pending");
    reads.release();
    await flush();
    assert.equal(answer.state, "resolved");
    assert.deepEqual(
      page.posted.filter((message) => fieldsOfMessage(message).type === "done"),
      [{ type: "done", answer: "allow", late: false }],
    );
    assert.deepEqual([...(sessions.get("s1")?.allowed ?? [])], TRIP.sites);
  });

  it("allows nothing, charging nothing, and ends the page when the settings cannot be read", async () => {
    for (const failing of [1, 2]) {
      const { fake, recipes, sessions } = setup();
      await seed(fake, TRIP);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const { page, answer } = await shownRun(fake, recipes);
        const joined = track(recipes.run("s1", "Trip"));
        await flush();
        failRead(fake, failing);
        page.deliver({ type: "answer", answer: "allow", readOnly: [] });
        for (let turn = 0; turn < 5; turn += 1) await flush();
        assertRejected(answer, "recipe_prompt_closed", UNREADABLE);
        assertRejected(joined, "recipe_prompt_closed", UNREADABLE);
        assert.deepEqual(page.posted.at(-1), { type: "ended" });
        assert.equal(recipes.openPrompt("s1"), undefined);
        assert.equal(sessions.has("s1"), false, `read ${failing}`);
      }
      await openRun(fake, recipes);
    }
  });

  it("allows nothing when the tab closes while the settings are read", async () => {
    const { fake, recipes, sessions } = setup();
    await seed(fake, TRIP);
    const { page, answer, tabId } = await shownRun(fake, recipes);
    const reads = holdReads(fake);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    fake.removeTab(tabId);
    reads.release();
    for (let turn = 0; turn < 5; turn += 1) await flush();
    assertRejected(answer, "recipe_prompt_closed");
    assert.equal(sessions.has("s1"), false);
    // Not charged: the user answered.
    await spend(fake, recipes, 2);
    await openRun(fake, recipes);
  });
});

describe("not allowing a recipe's sites", { timeout: 10000 }, () => {
  it("rejects every call, tells the page, charges the budget, and refuses no site", async () => {
    const { fake, access, recipes, sessions } = setup();
    await seed(fake, TRIP);
    const { page, answer } = await shownRun(fake, recipes);
    const joined = track(recipes.run("s1", "Trip"));
    await flush();
    page.deliver({ type: "answer", answer: "no" });
    await flush();
    assertRejected(answer, "recipe_refused", REFUSED);
    assertRejected(joined, "recipe_refused", REFUSED);
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "no", late: false });
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.equal(sessions.has("s1"), false);
    assert.deepEqual(await access.check("s1", "https://a.example/"), { decision: "ask" });
    await spend(fake, recipes, 2);
    await assert.rejects(recipes.run("s1", "Trip"), { code: "recipe_prompt_refused" });
  });

  it("tells the page the answer was late once every call timed out", async () => {
    const { fake, recipes, timers } = setup();
    await seed(fake, TRIP);
    const { page } = await shownRun(fake, recipes);
    timers.advance(APPROVAL_WAIT_MS);
    page.deliver({ type: "answer", answer: "no" });
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "no", late: true });
  });
});

describe("taking an answered run page", { timeout: 10000 }, () => {
  it("takes the run page once after Allow", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const { page, tabId } = await shownRun(fake, recipes);
    const pageUrl = fake.tabs.get(tabId)?.url ?? "";
    assert.match(pageUrl, RUN_URL);
    assert.equal(recipes.take("s1"), undefined);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.deepEqual(recipes.take("s1"), { tabId, pageUrl });
    assert.equal(recipes.take("s1"), undefined);
  });

  it("takes the run page after Don't allow, and after a late Allow", async () => {
    for (const late of [false, true]) {
      const { fake, recipes, timers } = setup();
      await seed(fake, TRIP);
      const { page, tabId, answer } = await shownRun(fake, recipes);
      if (late) {
        timers.advance(APPROVAL_WAIT_MS);
        await flush();
        assertRejected(answer, "approval_timeout");
      }
      page.deliver({ type: "answer", answer: late ? "allow" : "no", readOnly: [] });
      await flush();
      assert.deepEqual(recipes.take("s1"), { tabId, pageUrl: fake.tabs.get(tabId)?.url });
    }
  });

  it("takes the page of a request, for its own session only", async () => {
    const { fake, recipes } = setup();
    const { page, tabId } = await shownRequest(fake, recipes, "s2");
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.equal(recipes.take("s1"), undefined);
    assert.deepEqual(recipes.take("s2"), { tabId, pageUrl: fake.tabs.get(tabId)?.url });
  });

  it("takes the newer of two answered pages first, then the older", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const first = await shownRun(fake, recipes);
    first.page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    const second = await shownRequest(fake, recipes, "s1", ["https://c.example"]);
    second.page.deliver({ type: "answer", answer: "no" });
    await flush();
    assert.equal(recipes.take("s1")?.tabId, second.tabId);
    assert.equal(recipes.take("s1")?.tabId, first.tabId);
    assert.equal(recipes.take("s1"), undefined);
  });

  it("forgets the page once its tab closes or leaves it, or its session ends", async () => {
    const leave: [string, (env: ReturnType<typeof setup>, tabId: number) => void][] = [
      ["closed", ({ fake }, tabId) => fake.removeTab(tabId)],
      ["navigated", ({ fake }, tabId) => fake.navigateByUser(tabId, "https://a.example/")],
      ["moved by pushState", ({ fake }, tabId) => fake.pushState(tabId, "https://a.example/")],
      ["ended", ({ recipes }) => recipes.endSession("s1")],
    ];
    for (const [name, gone] of leave) {
      const env = setup();
      const { fake, recipes } = env;
      await seed(fake, TRIP);
      const { page, tabId } = await shownRun(fake, recipes);
      page.deliver({ type: "answer", answer: "allow", readOnly: [] });
      await flush();
      gone(env, tabId);
      await flush();
      assert.equal(recipes.take("s1"), undefined, name);
    }
  });

  it("forgets only the pages in the tab that left them", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const first = await shownRun(fake, recipes);
    first.page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    const other = await shownRequest(fake, recipes, "s2");
    other.page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    fake.removeTab(first.tabId);
    await flush();
    assert.equal(recipes.take("s1"), undefined);
    assert.equal(recipes.take("s2")?.tabId, other.tabId);
  });

  it("keeps the page through an update of the tab that does not change its URL", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const { page, tabId } = await shownRun(fake, recipes);
    const pageUrl = fake.tabs.get(tabId)?.url ?? "";
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    fake.emitStatus(tabId, "loading");
    fake.emitStatus(tabId, "complete");
    fake.pushState(tabId, pageUrl);
    await flush();
    assert.deepEqual(recipes.take("s1"), { tabId, pageUrl });
  });

  it("never takes a page that was not answered", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const { tabId } = await shownRun(fake, recipes);
    assert.equal(recipes.take("s1"), undefined);
    fake.removeTab(tabId);
    await flush();
    assert.equal(recipes.take("s1"), undefined);
    const { page } = await shownRun(fake, recipes);
    failRead(fake, 1);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    for (let turn = 0; turn < 5; turn += 1) await flush();
    assert.deepEqual(page.posted.at(-1), { type: "ended" });
    assert.equal(recipes.take("s1"), undefined);
    const proposed = await shown(fake, recipes);
    proposed.page.deliver({ type: "answer", answer: "discard" });
    await flush();
    assert.equal(recipes.take("s1"), undefined);
  });
});

describe("waiting for a run page", { timeout: 10000 }, () => {
  it("times out each call on its own clock and keeps the page", async () => {
    const { fake, recipes, timers } = setup();
    await seed(fake, TRIP);
    const { page, answer, tabId } = await shownRun(fake, recipes);
    timers.advance(10_000);
    const joined = track(recipes.run("s1", "Trip"));
    await flush();
    timers.advance(APPROVAL_WAIT_MS - 10_000);
    await flush();
    assertRejected(
      answer,
      "approval_timeout",
      `Foxleash is still asking the user to allow the recipe's sites ${pageIn(tabId, RUN_PAGE_TITLE)}. ${ASK_RECIPE_AGAIN}`,
    );
    assert.equal(joined.state, "pending");
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: ALLOWING,
      place: pageIn(tabId, RUN_PAGE_TITLE),
    });
    timers.advance(10_000);
    await flush();
    assertRejected(
      joined,
      "approval_timeout",
      `Foxleash is still asking the user to allow the recipe's sites ${pageIn(tabId, RUN_PAGE_TITLE)}. ${ASK_RECIPE_AGAIN}`,
      { join: true },
    );
    const again = track(recipes.run("s1", "Trip"));
    await flush();
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.equal(again.state, "resolved");
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "allow", late: false });
  });

  it("marks only the timeout of a request_sites call that joined the page", async () => {
    const { fake, recipes, timers } = setup();
    const { answer, tabId } = await shownRequest(fake, recipes);
    timers.advance(10_000);
    const joined = track(recipes.request("s1", SITES));
    await flush();
    timers.advance(APPROVAL_WAIT_MS - 10_000);
    await flush();
    const stillAsking = `Foxleash is still asking the user to allow the sites ${pageIn(tabId, RUN_PAGE_TITLE)}. ${ASK_SITES_AGAIN}`;
    assertRejected(answer, "approval_timeout", stillAsking);
    assert.equal(joined.state, "pending");
    timers.advance(10_000);
    await flush();
    assertRejected(joined, "approval_timeout", stillAsking, { join: true });
  });

  it("forgets a page that never connected at the first call's timeout, without charging", async () => {
    const { fake, recipes, timers } = setup();
    await seed(fake, TRIP);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { answer, tabId } = await openRun(fake, recipes);
      timers.advance(10_000);
      const joined = track(recipes.run("s1", "Trip"));
      await flush();
      timers.advance(APPROVAL_WAIT_MS - 10_000);
      await flush();
      const closed = `The recipe page in tab ${tabId} closed without an answer.`;
      assertRejected(answer, "recipe_prompt_closed", closed);
      assertRejected(joined, "recipe_prompt_closed", closed);
      assert.equal(recipes.openPrompt("s1"), undefined);
      assert.equal(timers.pending(), 0);
      const late = connect(fake, tabId);
      assert.deepEqual(late.posted, [{ type: "ended" }]);
    }
    await openRun(fake, recipes);
  });
});

describe("a run page whose window is not in front", { timeout: 10000 }, () => {
  it("ends a request_sites call once the check finds the page's window behind, keeping the page", async () => {
    const { fake, recipes, timers } = setup();
    const { page, answer, tabId } = await shownRequest(fake, recipes);
    fake.currentWindowId = 2;
    timers.advance(FRONT_CHECK_MS - 1);
    await flush();
    assert.equal(answer.state, "pending");
    timers.advance(1);
    await flush();
    assertRejected(
      answer,
      "approval_timeout",
      `Foxleash is asking the user to allow the sites ${pageIn(tabId, RUN_PAGE_TITLE)}, but that tab's Firefox window is not in front, so the user may not have seen the question. ${ASK_SITES_AGAIN}`,
    );
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: ASKING_SITES,
      place: pageIn(tabId, RUN_PAGE_TITLE),
    });
    assert.equal(timers.pending(), 0);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "allow", late: true });
  });

  it("ends a start_recipe call the same way, charging no budget", async () => {
    const { fake, recipes, timers } = setup();
    await seed(fake, TRIP);
    const { page, answer, tabId } = await shownRun(fake, recipes);
    fake.currentWindowId = 2;
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assertRejected(
      answer,
      "approval_timeout",
      `Foxleash is asking the user to allow the recipe's sites ${pageIn(tabId, RUN_PAGE_TITLE)}, but that tab's Firefox window is not in front, so the user may not have seen the question. ${ASK_RECIPE_AGAIN}`,
    );
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: ALLOWING,
      place: pageIn(tabId, RUN_PAGE_TITLE),
    });
    page.deliver({ type: "answer", answer: "no" });
    await flush();
    fake.currentWindowId = 1;
    await spend(fake, recipes, 1);
    await openRun(fake, recipes);
  });

  it("keeps waiting the full time when the page's window is in front", async () => {
    const { fake, recipes, timers } = setup();
    await seed(fake, TRIP);
    const { answer, tabId } = await shownRun(fake, recipes);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(answer.state, "pending");
    timers.advance(APPROVAL_WAIT_MS - FRONT_CHECK_MS);
    await flush();
    assertRejected(
      answer,
      "approval_timeout",
      `Foxleash is still asking the user to allow the recipe's sites ${pageIn(tabId, RUN_PAGE_TITLE)}. ${ASK_RECIPE_AGAIN}`,
    );
  });

  it("checks when the page connects after the check was due", async () => {
    const { fake, recipes, timers } = setup();
    const { answer, tabId } = await openRequest(fake, recipes);
    fake.currentWindowId = 2;
    timers.advance(FRONT_CHECK_MS * 2);
    await flush();
    assert.equal(answer.state, "pending");
    connect(fake, tabId);
    await flush();
    assertRejected(answer, "approval_timeout");
  });

  it("checks once per showing, also when the page connects again", async () => {
    const { fake, recipes, timers } = setup();
    const reads = countWindowReads(fake);
    const { answer, tabId } = await shownRequest(fake, recipes);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    connect(fake, tabId);
    await flush();
    assert.equal(reads(), 1);
    assert.equal(answer.state, "pending");
  });

  it("lets a call joining the page after an early end wait the full time", async () => {
    const { fake, recipes, timers } = setup();
    await seed(fake, TRIP);
    const { answer } = await shownRun(fake, recipes);
    fake.currentWindowId = 2;
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assertRejected(answer, "approval_timeout");
    const joined = track(recipes.run("s1", "Trip"));
    await flush();
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(joined.state, "pending");
    timers.advance(APPROVAL_WAIT_MS - FRONT_CHECK_MS);
    await flush();
    assertRejected(joined, "approval_timeout", undefined, { join: true });
  });

  it("does not check while an Allow is handled", async () => {
    const { fake, recipes, timers } = setup();
    const { page, answer } = await shownRequest(fake, recipes);
    fake.currentWindowId = 2;
    const reads = countWindowReads(fake);
    const settings = holdReads(fake);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(reads(), 0);
    settings.release();
    await flush();
    assert.equal(answer.state, "resolved");
  });

  it("settles with the answer for an Allow given while the window is read", async () => {
    for (const slow of [false, true]) {
      const { fake, recipes, timers } = setup();
      const { page, answer } = await shownRequest(fake, recipes);
      fake.currentWindowId = 2;
      const read = holdWindowReads(fake);
      timers.advance(FRONT_CHECK_MS);
      await flush();
      assert.equal(read.calls(), 1);
      const settings = slow ? holdReads(fake) : undefined;
      page.deliver({ type: "answer", answer: "allow", readOnly: [] });
      read.release();
      await flush();
      settings?.release();
      await flush();
      assert.deepEqual(
        answer.value,
        { asked: true, allowed: SITES, blocked: [], refused: [], readOnly: [] },
        `slow ${slow}`,
      );
    }
  });

  it("does not check for a session stopped while the page's window was shown", async () => {
    const { fake, access, recipes, timers } = setup();
    const held = Promise.withResolvers<void>();
    fake.browser.windows.update = () => held.promise;
    const requesting = track(recipes.request("s1", SITES));
    for (let turn = 0; turn < 50 && fake.tabUpdates.length === 0; turn += 1) await flush();
    await flush();
    access.stop("s1");
    held.resolve();
    await flush();
    const reads = countWindowReads(fake);
    connect(fake, recipes.openPrompt("s1")?.tabId ?? 0);
    fake.currentWindowId = 2;
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(reads(), 0);
    assert.equal(requesting.state, "pending");
  });

  it("does not check for a page answered while its window was shown", async () => {
    const { fake, recipes, timers } = setup();
    const held = Promise.withResolvers<void>();
    fake.browser.windows.update = () => held.promise;
    const requesting = track(recipes.request("s1", SITES));
    for (let turn = 0; turn < 50 && fake.tabUpdates.length === 0; turn += 1) await flush();
    await flush();
    const page = connect(fake, recipes.openPrompt("s1")?.tabId ?? 0);
    page.deliver({ type: "answer", answer: "no" });
    held.resolve();
    await flush();
    const reads = countWindowReads(fake);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assertRejected(requesting, "sites_refused");
    assert.equal(reads(), 0);
    assert.equal(timers.pending(), 0);
  });

  it("does not check for an Allow being handled when its window was shown", async () => {
    const { fake, recipes, timers } = setup();
    const held = Promise.withResolvers<void>();
    fake.browser.windows.update = () => held.promise;
    const requesting = track(recipes.request("s1", SITES));
    for (let turn = 0; turn < 50 && fake.tabUpdates.length === 0; turn += 1) await flush();
    await flush();
    const page = connect(fake, recipes.openPrompt("s1")?.tabId ?? 0);
    fake.currentWindowId = 2;
    const reads = countWindowReads(fake);
    const settings = holdReads(fake);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    held.resolve();
    await flush();
    assert.equal(timers.pending(), 0);
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(reads(), 0);
    settings.release();
    await flush();
    assert.equal(requesting.state, "resolved");
  });

  it("stops a check not yet due when the wait ends first", async () => {
    const { fake, recipes, timers } = setup();
    const held = Promise.withResolvers<void>();
    fake.browser.windows.update = () => held.promise;
    const requesting = track(recipes.request("s1", SITES));
    for (let turn = 0; turn < 50 && fake.tabUpdates.length === 0; turn += 1) await flush();
    await flush();
    connect(fake, recipes.openPrompt("s1")?.tabId ?? 0);
    timers.advance(APPROVAL_WAIT_MS - 1_000);
    held.resolve();
    await flush();
    timers.advance(1_000);
    await flush();
    assertRejected(requesting, "approval_timeout");
    assert.equal(timers.pending(), 0);
  });
});

describe("a desktop notification for a run page whose window is not in front", {
  timeout: 10000,
}, () => {
  it("is shown once, for the page's tab, when a request_sites call ends early", async () => {
    const notices = recordNotices();
    const { fake, recipes, timers } = setup(notices.create);
    const { page, answer, tabId } = await shownRequest(fake, recipes);
    fake.currentWindowId = 2;
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assertRejected(answer, "approval_timeout");
    assert.deepEqual(
      notices.shown.map((question) => question.tabId),
      [tabId],
    );
    assert.equal(notices.shown[0]?.open(), true);
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assert.equal(notices.shown.length, 1);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.equal(notices.shown[0]?.open(), false);
    assert.deepEqual(notices.cleared, [tabId]);
  });

  it("is shown once when a start_recipe call ends early", async () => {
    const notices = recordNotices();
    const { fake, recipes, timers } = setup(notices.create);
    await seed(fake, TRIP);
    const { answer, tabId } = await shownRun(fake, recipes);
    fake.currentWindowId = 2;
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assertRejected(answer, "approval_timeout");
    assert.deepEqual(
      notices.shown.map((question) => question.tabId),
      [tabId],
    );
  });

  it("is not shown when the page's window is in front, nor for a call that joined", async () => {
    const notices = recordNotices();
    const { fake, recipes, timers } = setup(notices.create);
    await seed(fake, TRIP);
    const { answer } = await shownRun(fake, recipes);
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(answer, "approval_timeout");
    fake.currentWindowId = 2;
    const joined = track(recipes.run("s1", "Trip"));
    await flush();
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(joined, "approval_timeout", undefined, { join: true });
    assert.deepEqual(notices.shown, []);
  });

  it("is not shown for a call joining after an early end", async () => {
    const notices = recordNotices();
    const { fake, recipes, timers } = setup(notices.create);
    await seed(fake, TRIP);
    await shownRun(fake, recipes);
    fake.currentWindowId = 2;
    timers.advance(FRONT_CHECK_MS);
    await flush();
    const joined = track(recipes.run("s1", "Trip"));
    await flush();
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(joined, "approval_timeout", undefined, { join: true });
    assert.equal(notices.shown.length, 1);
  });

  it("is not shown after an answer given before the check", async () => {
    const notices = recordNotices();
    const { fake, recipes, timers } = setup(notices.create);
    const { page } = await shownRequest(fake, recipes);
    fake.currentWindowId = 2;
    page.deliver({ type: "answer", answer: "no" });
    await flush();
    timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.deepEqual(notices.shown, []);
  });

  it("is cleared when the page is answered or closes", async () => {
    const closes = {
      allowed: (_fake: FakeBrowser, _recipes: Recipes, page: FakePort) =>
        page.deliver({ type: "answer", answer: "allow", readOnly: [] }),
      refused: (_fake: FakeBrowser, _recipes: Recipes, page: FakePort) =>
        page.deliver({ type: "answer", answer: "no" }),
      "tab closed": (fake: FakeBrowser, _recipes: Recipes, _page: FakePort, tabId: number) =>
        fake.removeTab(tabId),
      "tab left": (fake: FakeBrowser, _recipes: Recipes, _page: FakePort, tabId: number) =>
        fake.navigateByUser(tabId, "https://c.example/"),
      "session ended": (_fake: FakeBrowser, recipes: Recipes) => recipes.endSession("s1"),
    };
    for (const [how, close] of Object.entries(closes)) {
      const notices = recordNotices();
      const { fake, recipes, timers } = setup(notices.create);
      const { page, tabId } = await shownRequest(fake, recipes);
      fake.currentWindowId = 2;
      timers.advance(FRONT_CHECK_MS);
      await flush();
      close(fake, recipes, page, tabId);
      await flush();
      assert.equal(recipes.openPrompt("s1"), undefined, how);
      assert.deepEqual(notices.cleared, [tabId], how);
      assert.equal(notices.shown[0]?.open(), false, how);
    }
  });

  it("shows the fixed text with the permission, and the call ends the same with or without it", async (t) => {
    t.mock.method(console, "warn", () => {});
    for (const permission of ["granted", "missing", "failing"] as const) {
      const { fake, recipes, timers } = setup((browser) => {
        if (permission !== "missing") browser.grantedPermissions.add("notifications");
        if (permission === "failing" && browser.browser.notifications !== undefined) {
          browser.browser.notifications.create = async () => {
            throw new Error("Notifications are off.");
          };
        }
        return createQuestionNotices({ browser: browser.browser });
      });
      const { answer, tabId } = await shownRequest(fake, recipes);
      fake.currentWindowId = 2;
      timers.advance(FRONT_CHECK_MS);
      await flush();
      assertRejected(
        answer,
        "approval_timeout",
        `Foxleash is asking the user to allow the sites ${pageIn(tabId, RUN_PAGE_TITLE)}, but that tab's Firefox window is not in front, so the user may not have seen the question. ${ASK_SITES_AGAIN}`,
      );
      assert.deepEqual(
        fake.notificationsCreated,
        permission === "granted"
          ? [
              {
                id: `question-${tabId}`,
                options: { type: "basic", title: NOTICE_TITLE, message: NOTICE_MESSAGE },
              },
            ]
          : [],
        permission,
      );
    }
  });
});

describe("ending a run page", { timeout: 10000 }, () => {
  it("rejects every call when its tab closes, charging once the page connected", async () => {
    const { fake, recipes, timers } = setup();
    await seed(fake, TRIP);
    const { page, answer, tabId } = await shownRun(fake, recipes);
    const joined = track(recipes.run("s1", "Trip"));
    await flush();
    fake.removeTab(tabId);
    await flush();
    const closed = `The recipe page in tab ${tabId} closed without an answer.`;
    assertRejected(answer, "recipe_prompt_closed", closed);
    assertRejected(joined, "recipe_prompt_closed", closed);
    assert.deepEqual(page.posted.at(-1), { type: "ended" });
    assert.equal(timers.pending(), 0);
    await spend(fake, recipes, 2);
    await assert.rejects(recipes.run("s1", "Trip"), { code: "recipe_prompt_refused" });
  });

  it("charges nothing for a page closed before it connected", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { answer, tabId } = await openRun(fake, recipes);
      fake.removeTab(tabId);
      await flush();
      assertRejected(answer, "recipe_prompt_closed");
    }
    await openRun(fake, recipes);
  });

  it("rejects every call when its tab navigates away after showing it, but not on a reload", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const { page, answer, tabId } = await shownRun(fake, recipes);
    const url = fake.tabs.get(tabId)?.url ?? "";
    fake.emitStatus(tabId, "complete");
    fake.navigateByUser(tabId, url);
    assert.equal(answer.state, "pending");
    fake.navigateByUser(tabId, "https://a.example/");
    await flush();
    assertRejected(answer, "recipe_prompt_closed");
    assert.deepEqual(page.posted.at(-1), { type: "ended" });
  });

  it("ends with its session: rejects every call, tells the page, and lets its group close", async () => {
    const { fake, access, groups, recipes, timers } = setup();
    await seed(fake, TRIP);
    const { page, answer, tabId } = await shownRun(fake, recipes);
    const joined = track(recipes.run("s1", "Trip"));
    await flush();
    const url = fake.tabs.get(tabId)?.url ?? "";
    assert.equal(recipes.isBlankPage(url), false);
    access.endSession("s1");
    recipes.endSession("s1");
    await flush();
    const closed = `The recipe page in tab ${tabId} closed without an answer.`;
    assertRejected(answer, "recipe_prompt_closed", closed);
    assertRejected(joined, "recipe_prompt_closed", closed);
    assert.deepEqual(page.posted.at(-1), { type: "ended" });
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.equal(timers.pending(), 0);
    assert.equal(recipes.isBlankPage(url), true);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.deepEqual(await access.sessionAnswers(), []);
    await groups.endSession("s1");
    assert.equal(fake.tabs.has(tabId), false);
  });

  it("does not let an allow re-create a session that ended while the settings were read", async () => {
    const { fake, access, recipes, sessions } = setup();
    await seed(fake, TRIP);
    const { page, answer } = await shownRun(fake, recipes);
    const reads = holdReads(fake);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    access.endSession("s1");
    recipes.endSession("s1");
    reads.release();
    for (let turn = 0; turn < 5; turn += 1) await flush();
    assertRejected(answer, "recipe_prompt_closed");
    assert.equal(sessions.has("s1"), false);
    assert.deepEqual(page.posted.at(-1), { type: "ended" });
  });
});

describe("a page asked for while its session ends", { timeout: 10000 }, () => {
  /** propose, run and request, each asking for its page in session s1. */
  const ASKS: [string, (recipes: Recipes) => Promise<unknown>][] = [
    ["propose", (recipes) => recipes.propose("s1", RECIPE)],
    ["run", (recipes) => recipes.run("s1", TRIP.name)],
    ["request", (recipes) => recipes.request("s1", SITES)],
  ];

  it("creates no tab when the session ends while the session's group is read", async () => {
    for (const [name, ask] of ASKS) {
      const context = setup();
      const { fake, access, groups, recipes } = context;
      await seed(fake, TRIP);
      await groups.ensureGroup("s1", fake.openTab({ url: "https://user2.example/" }));
      const created = recordCreates(fake);
      const get = fake.browser.tabGroups.get;
      fake.browser.tabGroups.get = (groupId) => {
        fake.browser.tabGroups.get = get;
        access.endSession("s1");
        recipes.endSession("s1");
        return get(groupId);
      };
      await assert.rejects(
        ask(recipes),
        { code: "recipe_prompt_closed", message: ENDED_EARLY },
        name,
      );
      assert.deepEqual(created, [], name);
      assert.equal(recipes.openPrompt("s1"), undefined, name);
    }
  });

  it("brings no window to the front when the session ends while the page loads", async () => {
    for (const [name, ask] of ASKS) {
      for (const own of [false, true]) {
        const label = `${name}, own window ${own}`;
        const { fake, access, recipes } = setup();
        await seed(fake, TRIP);
        if (own) await fake.browser.storage.local.set({ sessionWindow: true });
        const update = fake.browser.tabs.update;
        fake.browser.tabs.update = async (tabId, properties) => {
          const tab = await update(tabId, properties);
          access.endSession("s1");
          recipes.endSession("s1");
          return tab;
        };
        await ask(recipes).catch(() => {});
        await flush();
        assert.equal(fake.tabUpdates.length, 1, label);
        assert.deepEqual(fake.windowUpdates, [], label);
      }
    }
  });

  it("brings no window to the front when the user stops the session while the window is read", async () => {
    for (const [name, ask] of ASKS) {
      const { fake, access, recipes } = setup();
      await seed(fake, TRIP);
      await fake.browser.storage.local.set({ sessionWindow: true });
      const get = fake.browser.windows.get;
      fake.browser.windows.get = (windowId) => {
        access.stop("s1");
        return get(windowId);
      };
      track(ask(recipes));
      for (let turn = 0; turn < 10; turn += 1) await flush();
      assert.equal(fake.tabUpdates.length, 1, name);
      assert.deepEqual(fake.windowUpdates, [], name);
    }
  });

  it("draws no attention for a joining call whose session ended while the page's tab was read", async () => {
    const { fake, access, recipes } = setup();
    await seed(fake, TRIP);
    await openRun(fake, recipes);
    const updates = fake.windowUpdates.length;
    const get = fake.browser.tabs.get;
    fake.browser.tabs.get = (tabId) => {
      fake.browser.tabs.get = get;
      access.endSession("s1");
      recipes.endSession("s1");
      return get(tabId);
    };
    await assert.rejects(recipes.run("s1", TRIP.name), { code: "recipe_prompt_closed" });
    assert.deepEqual(fake.windowUpdates.slice(updates), []);
  });
});

describe("request", { timeout: 10000 }, () => {
  it("resolves at once without a page when no site is askable, in the request's order", async () => {
    const { fake, access, recipes, sessions } = setup();
    await fake.browser.storage.local.set({ blocklist: ["b.example"] });
    await grantSite(fake.browser, "https://a.example");
    // Neither an open site prompt, a session that stopped asking nor an open page is in the way.
    const tab = fake.openTab({ active: true });
    await access.ask("s1", "https://e.example/", tab.id, { generation: access.generation("s1") });
    const state = {
      allowed: new Set(["https://c.example"]),
      refused: new Set(["https://d.example"]),
      closed: 3,
    };
    sessions.set("s1", state);
    sessions.set("s2", state);
    await recipes.propose("s2", RECIPE);
    const created = recordCreates(fake);
    for (const session of ["s1", "s2"]) {
      assert.deepEqual(
        await recipes.request(session, [
          "https://d.example",
          "https://a.example",
          "https://b.example",
          "https://c.example",
        ]),
        {
          asked: false,
          allowed: ["https://a.example", "https://c.example"],
          blocked: ["https://b.example"],
          refused: ["https://d.example"],
          readOnly: [],
        },
      );
    }
    assert.deepEqual(created, []);
  });

  it("opens one selected page, created unloaded, in the session's group, drawing attention", async () => {
    const { fake, groups, recipes } = setup();
    const created = recordCreates(fake);
    const { tabId } = await openRequest(fake, recipes);
    const tab = fake.tabs.get(tabId);
    assert.ok(tab !== undefined);
    assert.match(tab.url, RUN_URL);
    assert.deepEqual(created, [{ url: tab.url, active: false, discarded: true }]);
    assert.equal(tab.active, true);
    assert.equal(tab.groupId, (await groups.groupOf("s1"))?.id);
    assert.deepEqual(fake.tabUpdates, [{ tabId, url: tab.url, active: true, loadReplace: true }]);
    assert.deepEqual(fake.windowUpdates, [{ windowId: tab.windowId, drawAttention: true }]);
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: ASKING_SITES,
      place: pageIn(tabId, RUN_PAGE_TITLE),
    });
  });

  it("sends the page only the sites and their states, again after a reload", async () => {
    const { fake, recipes, sessions } = setup();
    await fake.browser.storage.local.set({ blocklist: ["b.example"] });
    await grantSite(fake.browser, "https://c.example");
    sessions.set("s1", { allowed: new Set(), refused: new Set(["https://d.example"]), closed: 0 });
    const { tabId } = await openRequest(fake, recipes, "s1", [
      "https://d.example",
      "https://a.example",
      "https://c.example",
      "https://b.example",
    ]);
    const shownStates = {
      type: "sites",
      sites: [
        { site: "https://d.example", state: "refused" },
        { site: "https://a.example", state: "askable" },
        { site: "https://c.example", state: "allowed" },
        { site: "https://b.example", state: "blocked" },
      ],
    };
    const page = connect(fake, tabId);
    page.deliver({ type: "ready" });
    assert.deepEqual(page.posted, [shownStates]);
    page.drop();
    const reloaded = connect(fake, tabId);
    reloaded.deliver({ type: "ready" });
    assert.deepEqual(reloaded.posted, [shownStates]);
  });

  it("allows only the askable sites, for the session only, in the request's order", async () => {
    const { fake, access, recipes, sessions } = setup();
    await fake.browser.storage.local.set({ blocklist: ["b.example"] });
    await grantSite(fake.browser, "https://c.example");
    sessions.set("s1", { allowed: new Set(), refused: new Set(["https://d.example"]), closed: 0 });
    const before = await storedSettings(fake);
    const sites = [
      "https://e.example",
      "https://d.example",
      "https://c.example",
      "https://b.example",
      "https://a.example",
    ];
    const { page, answer } = await shownRequest(fake, recipes, "s1", sites);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    const result = {
      asked: true,
      allowed: ["https://e.example", "https://c.example", "https://a.example"],
      blocked: ["https://b.example"],
      refused: ["https://d.example"],
      readOnly: [],
    };
    assert.deepEqual(answer.value, result);
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "allow", late: false });
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.deepEqual(await storedSettings(fake), before);
    assert.deepEqual(
      [...(sessions.get("s1")?.allowed ?? [])],
      ["https://e.example", "https://a.example"],
    );
    assert.deepEqual([...(sessions.get("s1")?.refused ?? [])], ["https://d.example"]);
    assert.deepEqual(await access.check("s2", "https://a.example/"), { decision: "ask" });
    assert.deepEqual(await recipes.request("s1", sites), { ...result, asked: false });
  });

  it("allows nothing on a message that is not the page's allow answer", async () => {
    const { fake, recipes, sessions } = setup();
    const { page, answer } = await shownRequest(fake, recipes);
    for (const message of [
      { type: "answer", answer: "save", fields: RECIPE, shown: NEW },
      { type: "answer", answer: "always" },
      { type: "sites", sites: SITES },
    ]) {
      page.deliver(message);
    }
    await flush();
    assert.equal(page.posted.length, 1);
    assert.equal(answer.state, "pending");
    assert.equal(sessions.has("s1"), false);
  });

  it("rejects every call when the user does not allow, charges the budget, and refuses no site", async () => {
    const { fake, access, recipes, sessions } = setup();
    const { page, answer } = await shownRequest(fake, recipes);
    const joined = track(recipes.request("s1", SITES));
    await flush();
    page.deliver({ type: "answer", answer: "no" });
    await flush();
    assertRejected(answer, "sites_refused", SITES_REFUSED);
    assertRejected(joined, "sites_refused", SITES_REFUSED);
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "no", late: false });
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.equal(sessions.has("s1"), false);
    assert.deepEqual(
      await access.siteStates("s1", SITES),
      new Map(SITES.map((site) => [site, "askable"])),
    );
    await spend(fake, recipes, 2);
    await assert.rejects(recipes.request("s1", SITES), {
      code: "recipe_prompt_refused",
      message: BUDGET,
    });
  });

  it("rejects every call when its tab closes, charging once the page connected", async () => {
    const { fake, recipes } = setup();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { answer, tabId } = await openRequest(fake, recipes);
      fake.removeTab(tabId);
      await flush();
      assertRejected(answer, "recipe_prompt_closed", requestClosed(tabId));
    }
    const { answer, tabId } = await shownRequest(fake, recipes);
    const joined = track(recipes.request("s1", SITES));
    await flush();
    fake.removeTab(tabId);
    await flush();
    assertRejected(answer, "recipe_prompt_closed", requestClosed(tabId));
    assertRejected(joined, "recipe_prompt_closed", requestClosed(tabId));
    await spend(fake, recipes, 2);
    await assert.rejects(recipes.request("s1", SITES), { code: "recipe_prompt_refused" });
  });

  it("times out a call on a page the user saw, and closes a page that never connected", async () => {
    const { fake, recipes, timers } = setup();
    const unseen = await openRequest(fake, recipes);
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(unseen.answer, "recipe_prompt_closed", requestClosed(unseen.tabId));
    assert.equal(recipes.openPrompt("s1"), undefined);
    const { answer, tabId } = await shownRequest(fake, recipes);
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(
      answer,
      "approval_timeout",
      `Foxleash is still asking the user to allow the sites ${pageIn(tabId, RUN_PAGE_TITLE)}. ${ASK_SITES_AGAIN}`,
    );
    assert.deepEqual(recipes.openPrompt("s1"), {
      tabId,
      question: ASKING_SITES,
      place: pageIn(tabId, RUN_PAGE_TITLE),
    });
  });

  it("joins one page and one click for the same sites in any order, each in its own order", async () => {
    const { fake, recipes } = setup();
    await fake.browser.storage.local.set({ blocklist: ["c.example", "d.example"] });
    const a = "https://a.example";
    const b = "https://b.example";
    const c = "https://c.example";
    const d = "https://d.example";
    const first = track(recipes.request("s1", [d, a, c, b]));
    const second = track(recipes.request("s1", [c, b, d, a]));
    for (let turn = 0; turn < 10; turn += 1) await flush();
    assert.equal(runTabs(fake).length, 1);
    const tabId = recipes.openPrompt("s1")?.tabId ?? 0;
    const created = recordCreates(fake);
    const third = track(recipes.request("s1", [b, a, d, c]));
    await flush();
    assert.deepEqual(created, []);
    connect(fake, tabId).deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.deepEqual(first.value, {
      asked: true,
      allowed: [a, b],
      blocked: [d, c],
      refused: [],
      readOnly: [],
    });
    assert.deepEqual(second.value, {
      asked: true,
      allowed: [b, a],
      blocked: [c, d],
      refused: [],
      readOnly: [],
    });
    assert.deepEqual(third.value, {
      asked: true,
      allowed: [b, a],
      blocked: [d, c],
      refused: [],
      readOnly: [],
    });
  });

  it("refuses other sites, a recipe and a proposal beside its page, and itself beside theirs", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const { tabId } = await openRequest(fake, recipes);
    const open = `Foxleash is still asking the user whether to allow the sites the agent asked for ${pageIn(tabId, RUN_PAGE_TITLE)}. Try again after the user has answered there.`;
    const created = recordCreates(fake);
    for (const opening of [
      () => recipes.request("s1", ["https://a.example"]),
      () => recipes.request("s1", [...SITES, "https://c.example"]),
      () => recipes.run("s1", "Trip"),
      () => recipes.propose("s1", RECIPE),
    ]) {
      await assert.rejects(opening(), { code: "recipe_prompt_open", message: open });
    }
    const run = await openRun(fake, recipes, "s2");
    await assert.rejects(recipes.request("s2", SITES), {
      code: "recipe_prompt_open",
      message: `Foxleash is still asking the user whether to allow the recipe's sites ${pageIn(run.tabId, RUN_PAGE_TITLE)}. Try again after the user has answered there.`,
    });
    const proposed = await recipes.propose("s3", RECIPE);
    await assert.rejects(recipes.request("s3", SITES), {
      code: "recipe_prompt_open",
      message: `Foxleash is still asking the user whether to save a recipe ${pageIn(proposed.tabId, PROMPT_PAGE_TITLE)}. Try again after the user has answered there.`,
    });
    assert.equal(created.length, 2);
  });

  it("does not join a recipe and a request that name the same text", async () => {
    const { fake, recipes } = setup();
    const sites = ["https://a.example", "https://b.example"];
    const name = `sites:${sites.join(" ")}`;
    await seed(fake, { ...TRIP, name, sites });
    await openRequest(fake, recipes, "s1", sites);
    await assert.rejects(recipes.run("s1", name), { code: "recipe_prompt_open" });
    await openRun(fake, recipes, "s2", name);
    await assert.rejects(recipes.request("s2", sites), { code: "recipe_prompt_open" });
  });

  it("refuses while the session's site prompt is open, and a site prompt while its page is", async () => {
    const { fake, access, recipes } = setup();
    const tab = fake.openTab({ active: true });
    await access.ask("s1", "https://e.example/", tab.id, { generation: access.generation("s1") });
    const created = recordCreates(fake);
    await assert.rejects(recipes.request("s1", SITES), {
      code: "approval_pending",
      message: `Foxleash is waiting for the user to answer whether to allow https://e.example ${pageIn(tab.id, PROMPT_PAGE_TITLE)}. Try again after the user has answered.`,
    });
    assert.deepEqual(created, []);
    const { tabId } = await openRequest(fake, recipes, "s2");
    await assert.rejects(access.check("s2", "https://e.example/"), {
      code: "approval_pending",
      message: `Foxleash is waiting for the user to answer whether to allow the sites the agent asked for ${pageIn(tabId, RUN_PAGE_TITLE)}. Try again after the user has answered.`,
    });
  });

  it("opens no page once the session's site prompts stopped asking", async () => {
    const { fake, recipes, sessions } = setup();
    sessions.set("s1", { allowed: new Set(), refused: new Set(), closed: 3 });
    await assert.rejects(recipes.request("s1", SITES), { code: "site_refused" });
    assert.deepEqual(runTabs(fake), []);
    assert.equal(recipes.openPrompt("s1"), undefined);
  });

  it("shares the budget of three with the recipe pages", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    await spend(fake, recipes, 1);
    const run = await shownRun(fake, recipes);
    run.page.deliver({ type: "answer", answer: "no" });
    const request = await shownRequest(fake, recipes);
    request.page.deliver({ type: "answer", answer: "no" });
    for (const opening of [
      () => recipes.request("s1", SITES),
      () => recipes.run("s1", "Trip"),
      () => recipes.propose("s1", RECIPE),
    ]) {
      await assert.rejects(opening(), { code: "recipe_prompt_refused", message: BUDGET });
    }
  });

  it("ends with its session, and refuses when the session ended while its tab was created", async () => {
    const { fake, access, recipes } = setup();
    const { page, answer, tabId } = await shownRequest(fake, recipes);
    access.endSession("s1");
    recipes.endSession("s1");
    await flush();
    assertRejected(answer, "recipe_prompt_closed", requestClosed(tabId));
    assert.deepEqual(page.posted.at(-1), { type: "ended" });
    const release = holdCreates(fake);
    const opening = track(recipes.request("s1", SITES));
    await flush();
    recipes.endSession("s1");
    release();
    for (let turn = 0; turn < 10; turn += 1) await flush();
    assertRejected(opening, "recipe_prompt_closed", ENDED_EARLY);
  });

  it("allows nothing and ends the page when the settings cannot be read", async () => {
    const { fake, recipes, sessions } = setup();
    const { page, answer } = await shownRequest(fake, recipes);
    failRead(fake, 1);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    for (let turn = 0; turn < 5; turn += 1) await flush();
    assertRejected(answer, "recipe_prompt_closed", SITES_UNREADABLE);
    assert.deepEqual(page.posted.at(-1), { type: "ended" });
    assert.equal(sessions.has("s1"), false);
  });
});

describe("the https site of an http site on a run page", { timeout: 10000 }, () => {
  const HTTP = "http://a.example";
  const HTTPS = "https://a.example";
  const KINDS = ["request", "run"] as const;

  /**
   * Opens a request page or a recipe's run page for `sites` in session s1, after `prepare`, and
   * connects it; `shown` is the list of sites it was sent.
   */
  async function open(
    kind: (typeof KINDS)[number],
    sites: string[],
    prepare?: (context: ReturnType<typeof setup>) => Promise<void> | void,
  ) {
    const context = setup();
    await prepare?.(context);
    const { fake, recipes } = context;
    let opened: { answer: Tracked<RunResult>; page: FakePort };
    if (kind === "request") opened = await shownRequest(fake, recipes, "s1", sites);
    else {
      await seed(fake, { ...TRIP, sites });
      opened = await shownRun(fake, recipes);
    }
    const shown = fieldsOfMessage(opened.page.posted[0]).sites;
    const before = await storedSettings(fake);
    return { ...context, ...opened, shown, before };
  }

  /** Allows on the page and returns the result and the sites the session holds. */
  async function allow(opened: Awaited<ReturnType<typeof open>>) {
    opened.page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.deepEqual(await storedSettings(opened.fake), opened.before);
    return {
      result: opened.answer.value,
      held: [...(opened.sessions.get("s1")?.allowed ?? [])].sort(),
    };
  }

  it("names the https site and allows both for the session only, listing the asked site", async () => {
    for (const kind of KINDS) {
      const opened = await open(kind, [HTTP]);
      assert.deepEqual(opened.shown, [{ site: HTTP, state: "askable", also: HTTPS }], kind);
      assert.deepEqual(await allow(opened), {
        result: { asked: true, allowed: [HTTP], blocked: [], refused: [], readOnly: [] },
        held: [HTTP, HTTPS],
      });
      assert.equal(opened.before[`site:${HTTPS}`], undefined, kind);
    }
  });

  it("grants no http site for an https site, and no https site for another port", async () => {
    for (const kind of KINDS) {
      for (const site of [HTTPS, `${HTTP}:8080`]) {
        const opened = await open(kind, [site]);
        assert.deepEqual(opened.shown, [{ site, state: "askable" }], `${kind} ${site}`);
        assert.deepEqual((await allow(opened)).held, [site], `${kind} ${site}`);
      }
    }
  });

  it("neither names nor grants an https site that is blocked, refused or allowed already", async () => {
    const twins = {
      blocked: async ({ fake }: ReturnType<typeof setup>) => {
        await fake.browser.storage.local.set({ blocklist: ["a.example"] });
      },
      refused: ({ sessions }: ReturnType<typeof setup>) => {
        sessions.set("s1", { allowed: new Set(), refused: new Set([HTTPS]), closed: 0 });
      },
      stored: async ({ fake }: ReturnType<typeof setup>) => {
        await grantSite(fake.browser, HTTPS);
      },
    };
    for (const kind of KINDS) {
      for (const [how, prepare] of Object.entries(twins)) {
        const opened = await open(kind, [HTTP, "https://b.example"], prepare);
        const httpState = how === "blocked" ? "blocked" : "askable";
        assert.deepEqual(
          opened.shown,
          [
            { site: HTTP, state: httpState },
            { site: "https://b.example", state: "askable" },
          ],
          `${kind} ${how}`,
        );
        const { result, held } = await allow(opened);
        assert.equal(held.includes(HTTPS), false, `${kind} ${how}`);
        const blocked = how === "blocked" ? [HTTP] : [];
        assert.deepEqual(result?.blocked, blocked, `${kind} ${how}`);
        assert.deepEqual(result?.refused, [], `${kind} ${how}`);
      }
    }
  });

  it("lists http and https of one host each on its own when both are named", async () => {
    for (const kind of KINDS) {
      const opened = await open(kind, [HTTPS, HTTP]);
      assert.deepEqual(
        opened.shown,
        [
          { site: HTTPS, state: "askable" },
          { site: HTTP, state: "askable" },
        ],
        kind,
      );
      assert.deepEqual(await allow(opened), {
        result: { asked: true, allowed: [HTTPS, HTTP], blocked: [], refused: [], readOnly: [] },
        held: [HTTP, HTTPS],
      });
    }
  });

  it("grants no https site once its http site is no longer askable at the click", async () => {
    for (const kind of KINDS) {
      const opened = await open(kind, [HTTP, "https://b.example"]);
      await grantSite(opened.fake.browser, HTTP);
      opened.before = await storedSettings(opened.fake);
      const { result, held } = await allow(opened);
      assert.deepEqual(held, ["https://b.example"], kind);
      assert.deepEqual(result?.allowed, [HTTP, "https://b.example"], kind);
    }
  });

  it("grants no https site refused or allowed after the page opened", async () => {
    for (const kind of KINDS) {
      const refused = await open(kind, [HTTP]);
      refused.sessions.set("s1", { allowed: new Set(), refused: new Set([HTTPS]), closed: 0 });
      assert.deepEqual((await allow(refused)).held, [HTTP], `${kind} refused`);

      const stored = await open(kind, [HTTP]);
      await grantSite(stored.fake.browser, HTTPS);
      stored.before = await storedSettings(stored.fake);
      assert.deepEqual((await allow(stored)).held, [HTTP], `${kind} stored`);
    }
  });
});

describe("the Read only box on a run page", { timeout: 10000 }, () => {
  const A = "https://a.example";
  const B = "https://b.example";
  const C = "https://c.example";
  const KINDS = ["request", "run"] as const;

  /** Opens a request page or a recipe's run page for `sites` in session s1 and connects it. */
  async function open(
    kind: (typeof KINDS)[number],
    sites: string[],
    prepare?: (context: ReturnType<typeof setup>) => Promise<void> | void,
  ) {
    const context = setup();
    await prepare?.(context);
    const { fake, recipes } = context;
    let opened: { answer: Tracked<RunResult>; page: FakePort };
    if (kind === "request") opened = await shownRequest(fake, recipes, "s1", sites);
    else {
      await seed(fake, { ...TRIP, sites });
      opened = await shownRun(fake, recipes);
    }
    const before = await storedSettings(fake);
    return { ...context, ...opened, before };
  }

  it("allows the ticked sites for reading only and the rest in full, for the session only", async () => {
    for (const kind of KINDS) {
      const opened = await open(kind, [C, B, A], async ({ fake }) => {
        await fake.browser.storage.local.set({ blocklist: ["b.example"] });
      });
      // In another order than the sites', and once twice.
      opened.page.deliver({ type: "answer", answer: "allow", readOnly: [A, C, A] });
      await flush();
      assert.deepEqual(
        opened.answer.value,
        { asked: true, allowed: [C, A], blocked: [B], refused: [], readOnly: [C, A] },
        kind,
      );
      assert.deepEqual(
        opened.sessions.get("s1"),
        { allowed: new Set([C, A]), readOnly: new Set([C, A]), refused: new Set(), closed: 0 },
        kind,
      );
      assert.deepEqual(await storedSettings(opened.fake), opened.before, kind);
      const view = await opened.access.view("s1");
      assert.equal(view.readOnly(`${A}/`), true, kind);
      assert.equal((await opened.access.view("s2")).allowed(`${A}/`), false, kind);
    }
  });

  it("allows a site whose box is not ticked in full", async () => {
    for (const kind of KINDS) {
      const opened = await open(kind, [A, B]);
      opened.page.deliver({ type: "answer", answer: "allow", readOnly: [B] });
      await flush();
      assert.deepEqual(
        opened.answer.value,
        { asked: true, allowed: [A, B], blocked: [], refused: [], readOnly: [B] },
        kind,
      );
      const view = await opened.access.view("s1");
      assert.equal(view.allowed(`${A}/`), true, kind);
      assert.equal(view.readOnly(`${A}/`), false, kind);
      assert.equal(view.readOnly(`${B}/`), true, kind);
    }
  });

  it("ignores an Allow whose readOnly is not a list of the sites it offered a box for", async () => {
    const HTTP = "http://h.example";
    const holed: string[] = [];
    holed[1] = A;
    const values: unknown[] = [
      undefined,
      null,
      A,
      { 0: A },
      [1],
      [null],
      [[A]],
      new Array(1),
      holed,
      // The https site of an http site, which follows that site's box.
      ["https://h.example"],
      // Allowed, blocked and refused already: no box.
      [B],
      ["https://c.example"],
      ["https://d.example"],
      ["https://e.example"],
      [`${A}/`],
      ["HTTPS://A.EXAMPLE"],
      [A, "https://e.example"],
    ];
    for (const kind of KINDS) {
      const opened = await open(
        kind,
        [A, B, C, "https://d.example", HTTP],
        async ({ fake, sessions }) => {
          await grantSite(fake.browser, B);
          await fake.browser.storage.local.set({ blocklist: ["c.example"] });
          sessions.set("s1", {
            allowed: new Set(),
            refused: new Set(["https://d.example"]),
            closed: 0,
          });
        },
      );
      for (const readOnly of values) {
        opened.page.deliver(
          readOnly === undefined
            ? { type: "answer", answer: "allow" }
            : { type: "answer", answer: "allow", readOnly },
        );
      }
      await flush();
      assert.equal(opened.page.posted.length, 1, kind);
      assert.equal(opened.answer.state, "pending", kind);
      assert.deepEqual(opened.sessions.get("s1")?.allowed, new Set(), kind);
      assert.deepEqual(await storedSettings(opened.fake), opened.before, kind);
      assert.notEqual(opened.recipes.openPrompt("s1"), undefined, kind);
      // The page is still asking, and a valid answer is taken.
      opened.page.deliver({ type: "answer", answer: "allow", readOnly: [HTTP] });
      await flush();
      assert.deepEqual(opened.answer.value?.readOnly, [HTTP], kind);
    }
  });

  it("takes a Don't allow whatever readOnly it carries", async () => {
    for (const kind of KINDS) {
      const opened = await open(kind, [A]);
      opened.page.deliver({ type: "answer", answer: "no", readOnly: [A] });
      await flush();
      assertRejected(opened.answer, kind === "run" ? "recipe_refused" : "sites_refused");
      assert.equal(opened.sessions.has("s1"), false, kind);
    }
  });

  it("allows the https site of a ticked http site for reading only too, of an unticked one in full", async () => {
    const HTTP_A = "http://a.example";
    const HTTP_B = "http://b.example";
    for (const kind of KINDS) {
      const opened = await open(kind, [HTTP_A, HTTP_B]);
      opened.page.deliver({ type: "answer", answer: "allow", readOnly: [HTTP_A] });
      await flush();
      assert.deepEqual(
        opened.answer.value,
        { asked: true, allowed: [HTTP_A, HTTP_B], blocked: [], refused: [], readOnly: [HTTP_A] },
        kind,
      );
      assert.deepEqual(
        opened.sessions.get("s1"),
        {
          allowed: new Set([HTTP_A, HTTP_B, A, B]),
          readOnly: new Set([HTTP_A, A]),
          refused: new Set(),
          closed: 0,
        },
        kind,
      );
      assert.deepEqual(await storedSettings(opened.fake), opened.before, kind);
    }
  });

  it("sends a recipe's page read_only for a site allowed for reading only, asks nothing about it, and lists it", async () => {
    const opened = await open("run", [A, B, C], async ({ fake, sessions }) => {
      await grantSites(fake.browser, [{ site: A, readOnly: true }]);
      sessions.set("s1", {
        allowed: new Set([B]),
        readOnly: new Set([B]),
        refused: new Set(),
        closed: 0,
      });
    });
    assert.deepEqual(fieldsOfMessage(opened.page.posted[0]).sites, [
      { site: A, state: "read_only" },
      { site: B, state: "read_only" },
      { site: C, state: "askable" },
    ]);
    // A or B named: no box was offered for them.
    opened.page.deliver({ type: "answer", answer: "allow", readOnly: [A] });
    await flush();
    assert.equal(opened.answer.state, "pending");
    opened.page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.deepEqual(opened.answer.value, {
      asked: true,
      allowed: [A, B, C],
      blocked: [],
      refused: [],
      readOnly: [A, B],
    });
  });

  it("returns at once without a page when every site is allowed, a recipe's also when some only for reading", async () => {
    const { fake, recipes, sessions } = setup();
    await grantSites(fake.browser, [
      { site: A, readOnly: true },
      { site: C, readOnly: false },
    ]);
    sessions.set("s1", {
      allowed: new Set([B]),
      readOnly: new Set([B]),
      refused: new Set(),
      closed: 0,
    });
    await seed(fake, { ...TRIP, sites: [C, B, A] });
    const created = recordCreates(fake);
    assert.deepEqual(await recipes.run("s1", "Trip"), {
      asked: false,
      allowed: [C, B, A],
      blocked: [],
      refused: [],
      readOnly: [B, A],
    });
    // A request asks about a site allowed for reading only, so it names only sites allowed in full.
    sessions.set("s1", { allowed: new Set([B]), refused: new Set(), closed: 0 });
    assert.deepEqual(await recipes.request("s1", [C, B]), {
      asked: false,
      allowed: [C, B],
      blocked: [],
      refused: [],
      readOnly: [],
    });
    assert.deepEqual(created, []);
  });

  it("holds a ticked site allowed in full meanwhile for reading only, and leaves the others' grants as they are", async () => {
    for (const kind of KINDS) {
      const opened = await open(kind, [A, B, C]);
      await grantSites(opened.fake.browser, [
        { site: A, readOnly: false },
        { site: B, readOnly: true },
        { site: C, readOnly: false },
      ]);
      const stored = await storedSettings(opened.fake);
      opened.page.deliver({ type: "answer", answer: "allow", readOnly: [A, B] });
      await flush();
      assert.deepEqual(
        opened.answer.value,
        { asked: true, allowed: [A, B, C], blocked: [], refused: [], readOnly: [A, B] },
        kind,
      );
      assert.deepEqual(
        opened.sessions.get("s1"),
        { allowed: new Set([A]), readOnly: new Set([A]), refused: new Set(), closed: 0 },
        kind,
      );
      assert.deepEqual(await storedSettings(opened.fake), stored, kind);
      const view = await opened.access.view("s1");
      assert.equal(view.readOnly(`${A}/`), true, kind);
      assert.equal(view.readOnly(`${C}/`), false, kind);
    }
  });

  it("lets the https site follow a ticked http site allowed in full meanwhile", async () => {
    const HTTP_A = "http://a.example";
    const HTTP_B = "http://b.example";
    const HTTP_C = "http://c.example";
    for (const kind of KINDS) {
      const opened = await open(kind, [HTTP_A, HTTP_B, HTTP_C]);
      // The https site of C stays askable.
      await grantSites(opened.fake.browser, [
        { site: HTTP_A, readOnly: false },
        { site: A, readOnly: false },
        { site: HTTP_B, readOnly: false },
        { site: B, readOnly: false },
        { site: HTTP_C, readOnly: false },
      ]);
      const stored = await storedSettings(opened.fake);
      opened.page.deliver({ type: "answer", answer: "allow", readOnly: [HTTP_A, HTTP_C] });
      await flush();
      assert.deepEqual(
        opened.answer.value,
        {
          asked: true,
          allowed: [HTTP_A, HTTP_B, HTTP_C],
          blocked: [],
          refused: [],
          readOnly: [HTTP_A, HTTP_C],
        },
        kind,
      );
      assert.deepEqual(
        opened.sessions.get("s1"),
        {
          allowed: new Set([HTTP_A, HTTP_C, A, C]),
          readOnly: new Set([HTTP_A, HTTP_C, A, C]),
          refused: new Set(),
          closed: 0,
        },
        kind,
      );
      assert.deepEqual(await storedSettings(opened.fake), stored, kind);
    }
  });

  it("gives each joined request the read-only sites in its own order", async () => {
    const { fake, recipes } = setup();
    const first = track(recipes.request("s1", [A, B, C]));
    const second = track(recipes.request("s1", [C, B, A]));
    for (let turn = 0; turn < 10; turn += 1) await flush();
    const tabId = recipes.openPrompt("s1")?.tabId ?? 0;
    connect(fake, tabId).deliver({ type: "answer", answer: "allow", readOnly: [C, A] });
    await flush();
    assert.deepEqual(first.value?.readOnly, [A, C]);
    assert.deepEqual(second.value?.readOnly, [C, A]);
    assert.deepEqual(second.value?.allowed, [C, B, A]);
  });
});

describe("an upgrade row on the request page", { timeout: 10000 }, () => {
  const A = "https://a.example";
  const B = "https://b.example";
  const C = "https://c.example";
  const D = "https://d.example";
  const KEPT =
    "The user kept these sites read only in this session. Do not ask again unless the user asks.";
  const MIXED_REFUSED =
    "The user did not allow these sites in this session. Each site not allowed yet still asks on its own when opened, and a site allowed for reading only stays so.";

  /**
   * Opens a request page in session s1 for `sites`, with A stored read only and B held read only
   * by the session, and connects it.
   */
  async function open(sites: string[]) {
    const context = setup();
    const { fake, recipes, sessions } = context;
    await grantSites(fake.browser, [{ site: A, readOnly: true }]);
    sessions.set("s1", {
      allowed: new Set([B]),
      readOnly: new Set([B]),
      refused: new Set(),
      closed: 0,
    });
    const opened = await shownRequest(fake, recipes, "s1", sites);
    const before = await storedSettings(fake);
    return { ...context, ...opened, before };
  }

  /** Whether session s1 can still open a page after `spent` more charged pages. */
  async function opensAfter(opened: Awaited<ReturnType<typeof open>>, spent: number) {
    await spend(opened.fake, opened.recipes, spent);
    const answer = track(opened.recipes.request("s1", [D]));
    for (let turn = 0; turn < 10; turn += 1) await flush();
    return answer.state === "pending" && opened.recipes.openPrompt("s1") !== undefined;
  }

  it("marks each named site allowed for reading only as an upgrade, with no https site", async () => {
    const opened = await open([A, B, C]);
    assert.deepEqual(fieldsOfMessage(opened.page.posted[0]).sites, [
      { site: A, state: "read_only", upgrade: true },
      { site: B, state: "read_only", upgrade: true },
      { site: C, state: "askable" },
    ]);
  });

  it("allows an unticked upgrade in full for the session only and stores nothing", async () => {
    const opened = await open([A, B]);
    opened.page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.deepEqual(opened.answer.value, {
      asked: true,
      allowed: [A, B],
      blocked: [],
      refused: [],
      readOnly: [],
    });
    assert.deepEqual(opened.page.posted.at(-1), { type: "done", answer: "allow", late: false });
    assert.deepEqual(
      await opened.access.siteStates("s1", [A, B]),
      new Map([
        [A, "allowed"],
        [B, "allowed"],
      ]),
    );
    assert.deepEqual(opened.sessions.get("s1"), {
      allowed: new Set([B, A]),
      readOnly: new Set(),
      refused: new Set(),
      closed: 0,
    });
    assert.deepEqual(await storedSettings(opened.fake), opened.before);
    assert.equal((await opened.access.siteStates("s2", [A])).get(A), "read_only");
    // Not charged: the session's three pages are all left.
    assert.equal(await opensAfter(opened, 2), true);
  });

  it("allows the unticked upgrades and keeps the ticked ones on a page of only upgrades", async () => {
    const opened = await open([A, B]);
    opened.page.deliver({ type: "answer", answer: "allow", readOnly: [B] });
    await flush();
    assert.deepEqual(opened.answer.value, {
      asked: true,
      allowed: [A, B],
      blocked: [],
      refused: [],
      readOnly: [B],
    });
    assert.deepEqual(opened.sessions.get("s1"), {
      allowed: new Set([B, A]),
      readOnly: new Set([B]),
      refused: new Set(),
      closed: 0,
    });
    assert.deepEqual(await storedSettings(opened.fake), opened.before);
  });

  it("refuses the call when Allow keeps every upgrade on a page of only upgrades, charging it", async () => {
    const opened = await open([A, B]);
    const joined = track(opened.recipes.request("s1", [B, A]));
    await flush();
    opened.page.deliver({ type: "answer", answer: "allow", readOnly: [B, A] });
    await flush();
    assertRejected(opened.answer, "sites_refused", KEPT);
    assertRejected(joined, "sites_refused", KEPT);
    assert.deepEqual(opened.page.posted.at(-1), { type: "done", answer: "kept", late: false });
    assert.deepEqual(opened.sessions.get("s1"), {
      allowed: new Set([B]),
      readOnly: new Set([B]),
      refused: new Set(),
      closed: 0,
    });
    assert.deepEqual(await storedSettings(opened.fake), opened.before);
    assert.equal(await opensAfter(opened, 1), true);
    opened.recipes.endSession("s1");
  });

  it("charges a page of only upgrades that kept them all toward the session's three", async () => {
    const opened = await open([A]);
    opened.page.deliver({ type: "answer", answer: "allow", readOnly: [A] });
    await flush();
    assertRejected(opened.answer, "sites_refused", KEPT);
    await spend(opened.fake, opened.recipes, 2);
    await assert.rejects(opened.recipes.request("s1", [A]), {
      code: "recipe_prompt_refused",
      message: BUDGET,
    });
  });

  it("refuses with the kept text when Don't allow answers a page of only upgrades", async () => {
    const opened = await open([A, B]);
    opened.page.deliver({ type: "answer", answer: "no" });
    await flush();
    assertRejected(opened.answer, "sites_refused", KEPT);
    assert.deepEqual(opened.page.posted.at(-1), { type: "done", answer: "kept", late: false });
    assert.deepEqual(opened.sessions.get("s1")?.readOnly, new Set([B]));
    assert.deepEqual(await storedSettings(opened.fake), opened.before);
    await spend(opened.fake, opened.recipes, 2);
    await assert.rejects(opened.recipes.request("s1", [A]), { code: "recipe_prompt_refused" });
  });

  it("says a site allowed for reading only stays so when Don't allow answers a page that also asked others", async () => {
    const opened = await open([A, C]);
    opened.page.deliver({ type: "answer", answer: "no" });
    await flush();
    assertRejected(opened.answer, "sites_refused", MIXED_REFUSED);
    assert.deepEqual(opened.page.posted.at(-1), { type: "done", answer: "no", late: false });
    assert.deepEqual(
      await opened.access.siteStates("s1", [A, C]),
      new Map([
        [A, "read_only"],
        [C, "askable"],
      ]),
    );
    assert.deepEqual(await storedSettings(opened.fake), opened.before);
    await spend(opened.fake, opened.recipes, 2);
    await assert.rejects(opened.recipes.request("s1", [A]), { code: "recipe_prompt_refused" });
  });

  it("takes Allow keeping every upgrade on a page that also asked others as an Allow", async () => {
    const opened = await open([A, C]);
    opened.page.deliver({ type: "answer", answer: "allow", readOnly: [A] });
    await flush();
    assert.deepEqual(opened.answer.value, {
      asked: true,
      allowed: [A, C],
      blocked: [],
      refused: [],
      readOnly: [A],
    });
    assert.deepEqual(opened.page.posted.at(-1), { type: "done", answer: "allow", late: false });
    assert.deepEqual(opened.sessions.get("s1"), {
      allowed: new Set([B, C]),
      readOnly: new Set([B]),
      refused: new Set(),
      closed: 0,
    });
    assert.deepEqual(await storedSettings(opened.fake), opened.before);
    assert.equal(await opensAfter(opened, 2), true);
  });

  it("skips an upgrade no longer allowed for reading only when the user answers", async () => {
    const E = "https://e.example";
    const context = setup();
    const { fake, recipes, sessions, access } = context;
    await grantSites(fake.browser, [
      { site: A, readOnly: true },
      { site: C, readOnly: true },
      { site: D, readOnly: true },
    ]);
    sessions.set("s1", {
      allowed: new Set([B, E]),
      readOnly: new Set([B, E]),
      refused: new Set(),
      closed: 0,
    });
    const { page, answer } = await shownRequest(fake, recipes, "s1", [A, B, C, D, E]);
    // Revoked, made full by the session, blocked, stored in full, forgotten by the session.
    await revokeSite(fake.browser, A);
    assert.equal(access.setMode("s1", B, false), true);
    await fake.browser.storage.local.set({ blocklist: ["c.example"] });
    await grantSites(fake.browser, [{ site: D, readOnly: false }]);
    access.forget("s1", E);
    const stored = await storedSettings(fake);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.deepEqual(answer.value, {
      asked: true,
      allowed: [B, D],
      blocked: [C],
      refused: [],
      readOnly: [],
    });
    assert.deepEqual(sessions.get("s1"), {
      allowed: new Set([B]),
      readOnly: new Set(),
      refused: new Set(),
      closed: 0,
    });
    assert.deepEqual(await storedSettings(fake), stored);
  });

  it("leaves the https site of an http upgrade as it is", async () => {
    const HTTP_H = "http://h.example";
    const H = "https://h.example";
    const { fake, recipes, sessions, access } = setup();
    await grantSites(fake.browser, [{ site: HTTP_H, readOnly: true }]);
    const { page, answer } = await shownRequest(fake, recipes, "s1", [HTTP_H]);
    assert.deepEqual(fieldsOfMessage(page.posted[0]).sites, [
      { site: HTTP_H, state: "read_only", upgrade: true },
    ]);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.deepEqual(answer.value, {
      asked: true,
      allowed: [HTTP_H],
      blocked: [],
      refused: [],
      readOnly: [],
    });
    assert.deepEqual(sessions.get("s1")?.allowed, new Set([HTTP_H]));
    assert.equal((await access.siteStates("s1", [H])).get(H), "askable");
  });

  it("ignores an Allow whose readOnly names a site without a box, and takes an upgrade's", async () => {
    const { fake, recipes, sessions } = setup();
    await grantSites(fake.browser, [
      { site: A, readOnly: true },
      { site: B, readOnly: false },
    ]);
    await fake.browser.storage.local.set({ blocklist: ["c.example"] });
    const { page, answer } = await shownRequest(fake, recipes, "s1", [A, B, C]);
    for (const readOnly of [[B], [C], [D], [A, B]]) {
      page.deliver({ type: "answer", answer: "allow", readOnly });
    }
    await flush();
    assert.equal(answer.state, "pending");
    assert.equal(page.posted.length, 1);
    page.deliver({ type: "answer", answer: "allow", readOnly: [A] });
    await flush();
    assertRejected(answer, "sites_refused", KEPT);
    assert.equal(sessions.has("s1"), false);
  });

  it("tells the page a kept answer was late once every call timed out", async () => {
    const opened = await open([A]);
    opened.timers.advance(APPROVAL_WAIT_MS);
    opened.page.deliver({ type: "answer", answer: "allow", readOnly: [A] });
    assert.deepEqual(opened.page.posted.at(-1), { type: "done", answer: "kept", late: true });
  });
});

describe("the sites a request names in readOnly", { timeout: 10000 }, () => {
  const A = "https://a.example";
  const B = "https://b.example";
  const C = "https://c.example";
  const D = "https://d.example";
  const HTTP_H = "http://h.example";
  const H = "https://h.example";
  const ASK_HINTED_AGAIN = ASK_SITES_AGAIN.replace(
    "with the same sites again",
    "with the same sites and readOnly again",
  );

  it("opens the box of each askable site it names ticked, and of no other row", async () => {
    const { fake, recipes } = setup();
    await grantSites(fake.browser, [{ site: B, readOnly: false }]);
    await fake.browser.storage.local.set({ blocklist: ["d.example"] });
    const { page } = await shownRequest(
      fake,
      recipes,
      "s1",
      [A, B, C, D, HTTP_H],
      [HTTP_H, B, A, D],
    );
    assert.deepEqual(fieldsOfMessage(page.posted[0]).sites, [
      { site: A, state: "askable", ticked: true },
      { site: B, state: "allowed" },
      { site: C, state: "askable" },
      { site: D, state: "blocked" },
      { site: HTTP_H, state: "askable", also: H, ticked: true },
    ]);
  });

  it("asks nothing about a site it names that is already allowed, in full or for reading only", async () => {
    const { fake, recipes, sessions } = setup();
    await grantSites(fake.browser, [
      { site: A, readOnly: false },
      { site: B, readOnly: true },
    ]);
    sessions.set("s1", {
      allowed: new Set([C]),
      readOnly: new Set([C]),
      refused: new Set(),
      closed: 0,
    });
    const created = recordCreates(fake);
    const cases: [string[], string[]][] = [
      [[B], [B]],
      [[C], [C]],
      [
        [A, B, C],
        [C, A, B],
      ],
    ];
    for (const [sites, readOnly] of cases) {
      assert.deepEqual(await recipes.request("s1", sites, readOnly), {
        asked: false,
        allowed: sites,
        blocked: [],
        refused: [],
        readOnly: sites.filter((site) => site !== A),
      });
    }
    assert.deepEqual(created, []);
    assert.equal(recipes.openPrompt("s1"), undefined);
    // Not named in readOnly, a site allowed for reading only is asked about as an upgrade.
    const { page } = await shownRequest(fake, recipes, "s1", [A, B, C], [B]);
    assert.deepEqual(fieldsOfMessage(page.posted[0]).sites, [
      { site: A, state: "allowed" },
      { site: B, state: "read_only" },
      { site: C, state: "read_only", upgrade: true },
    ]);
  });

  it("leaves a site it names that is allowed for reading only so when the user allows the others", async () => {
    const { fake, recipes, sessions, access } = setup();
    await grantSites(fake.browser, [{ site: B, readOnly: true }]);
    const { page, answer } = await shownRequest(fake, recipes, "s1", [B, C], [B]);
    assert.deepEqual(fieldsOfMessage(page.posted[0]).sites, [
      { site: B, state: "read_only" },
      { site: C, state: "askable" },
    ]);
    const before = await storedSettings(fake);
    // No row offers B a box.
    page.deliver({ type: "answer", answer: "allow", readOnly: [B] });
    await flush();
    assert.equal(answer.state, "pending");
    assert.equal(page.posted.length, 1);
    page.deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.deepEqual(answer.value, {
      asked: true,
      allowed: [B, C],
      blocked: [],
      refused: [],
      readOnly: [B],
    });
    assert.deepEqual(sessions.get("s1"), {
      allowed: new Set([C]),
      refused: new Set(),
      closed: 0,
    });
    assert.equal((await access.siteStates("s1", [B])).get(B), "read_only");
    assert.deepEqual(await storedSettings(fake), before);
  });

  it("grants a site it names as the box is when the user allows", async () => {
    const cases: [string[], string[]][] = [
      [[A], [A]],
      [[], []],
    ];
    for (const [ticked, readOnly] of cases) {
      const { fake, recipes, access } = setup();
      const { page, answer } = await shownRequest(fake, recipes, "s1", [A, C], [A]);
      page.deliver({ type: "answer", answer: "allow", readOnly: ticked });
      await flush();
      assert.deepEqual(answer.value, {
        asked: true,
        allowed: [A, C],
        blocked: [],
        refused: [],
        readOnly,
      });
      const view = await access.view("s1");
      assert.equal(view.allowed(`${A}/`), true);
      assert.equal(view.readOnly(`${A}/`), readOnly.length > 0);
    }
  });

  it("joins a call naming the same sites and readOnly in any order, and no other", async () => {
    const { fake, recipes } = setup();
    const { tabId } = await openRequest(fake, recipes, "s1", [A, B, C], [A, B]);
    const created = recordCreates(fake);
    const joined = track(recipes.request("s1", [C, B, A], [B, A, B]));
    await flush();
    for (const readOnly of [[A], [A, B, C], [], undefined]) {
      await assert.rejects(recipes.request("s1", [A, B, C], readOnly), {
        code: "recipe_prompt_open",
      });
    }
    assert.deepEqual(created, []);
    connect(fake, tabId).deliver({ type: "answer", answer: "allow", readOnly: [B] });
    await flush();
    assert.deepEqual(joined.value, {
      asked: true,
      allowed: [C, B, A],
      blocked: [],
      refused: [],
      readOnly: [B],
    });
    const unhinted = await openRequest(fake, recipes, "s2", [A, B]);
    const joinedEmpty = track(recipes.request("s2", [B, A], []));
    await flush();
    await assert.rejects(recipes.request("s2", [A, B], [A]), { code: "recipe_prompt_open" });
    connect(fake, unhinted.tabId).deliver({ type: "answer", answer: "allow", readOnly: [] });
    await flush();
    assert.equal(joinedEmpty.state, "resolved");
  });

  it("tells a call on a page with a hint to name readOnly again", async () => {
    const { fake, recipes, timers } = setup();
    const { answer, tabId } = await shownRequest(fake, recipes, "s1", [A, C], [A]);
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(
      answer,
      "approval_timeout",
      `Foxleash is still asking the user to allow the sites ${pageIn(tabId, RUN_PAGE_TITLE)}. ${ASK_HINTED_AGAIN}`,
    );
    const { page, answer: joined } = await shownRequest(fake, recipes, "s1", [A, C], [A]);
    failRead(fake, 1);
    page.deliver({ type: "answer", answer: "allow", readOnly: [A] });
    for (let turn = 0; turn < 5; turn += 1) await flush();
    assertRejected(
      joined,
      "recipe_prompt_closed",
      SITES_UNREADABLE.replace(
        "with the same sites again",
        "with the same sites and readOnly again",
      ),
    );
  });

  it("never ticks a box on a recipe's page", async () => {
    const { fake, recipes } = setup();
    await seed(fake, { ...TRIP, sites: [A, HTTP_H] });
    const { page } = await shownRun(fake, recipes);
    assert.deepEqual(fieldsOfMessage(page.posted[0]).sites, [
      { site: A, state: "askable" },
      { site: HTTP_H, state: "askable", also: H },
    ]);
  });
});

describe("where a recipe page is", { timeout: 10000 }, () => {
  it("quotes the title the propose page was last sent", async () => {
    const { fake, recipes } = setup();
    await seed(fake, STORED);
    const { tabId, page } = await shown(fake, recipes);
    const update = pageIn(tabId, "Update the recipe Receipt?");
    assert.equal(recipes.openPrompt("s1")?.place, update);
    await assert.rejects(recipes.propose("s1", RECIPE), {
      code: "recipe_prompt_open",
      message: `Foxleash is still asking the user whether to save a recipe ${update}. Try again after the user has answered there.`,
    });
    await deleteRecipe(fake.browser, STORED.name);
    const token = { name: STORED.name, savedAt: STORED.savedAt };
    page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: token });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "changed" });
    assert.equal(recipes.openPrompt("s1")?.place, pageIn(tabId, SAVE_RECIPE_TITLE));
  });

  it("quotes the stored name of a recipe whose name only looks the same", async () => {
    const { fake, recipes } = setup();
    await seed(fake, { ...STORED, name: "Rec\u200deipt" });
    const { tabId } = await shown(fake, recipes);
    assert.equal(
      recipes.openPrompt("s1")?.place,
      pageIn(tabId, "Update the recipe Rec\u200deipt?"),
    );
  });

  it("keeps the title a page shows when the stored recipes cannot be read", async () => {
    const { fake, recipes } = setup();
    const { tabId } = await recipes.propose("s1", RECIPE);
    const page = connect(fake, tabId);
    failRead(fake, 1);
    page.deliver({ type: "ready" });
    await flush();
    assert.equal(fieldsOfMessage(page.posted[0]).type, "problems");
    assert.equal(recipes.openPrompt("s1")?.place, pageIn(tabId, PROMPT_PAGE_TITLE));
  });

  it("quotes the static title again once the page loaded again and the stored recipes cannot be read", async () => {
    const { fake, recipes } = setup();
    const { tabId } = await shown(fake, recipes);
    assert.equal(recipes.openPrompt("s1")?.place, pageIn(tabId, SAVE_RECIPE_TITLE));
    await fake.browser.tabs.reload(tabId);
    await flush();
    const reloaded = connect(fake, tabId);
    failRead(fake, 1);
    reloaded.deliver({ type: "ready" });
    await flush();
    assert.equal(fieldsOfMessage(reloaded.posted[0]).type, "problems");
    assert.equal(recipes.openPrompt("s1")?.place, pageIn(tabId, PROMPT_PAGE_TITLE));
  });

  it("names the session's own window for pages in it", async () => {
    const { fake, recipes, timers } = setup();
    await fake.browser.storage.local.set({ sessionWindow: true });
    await seed(fake, TRIP);
    const { tabId, page } = await shown(fake, recipes);
    assert.equal(recipes.openPrompt("s1")?.place, pageIn(tabId, SAVE_RECIPE_TITLE, "own"));
    page.deliver({ type: "answer", answer: "discard" });
    const run = await shownRun(fake, recipes);
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(
      run.answer,
      "approval_timeout",
      `Foxleash is still asking the user to allow the recipe's sites ${pageIn(run.tabId, RUN_PAGE_TITLE, "own")}. ${ASK_RECIPE_AGAIN}`,
    );
  });

  it("names no window once the page's tab left its window", async () => {
    const { fake, recipes, timers } = setup();
    const { answer, tabId } = await shownRequest(fake, recipes);
    const other = fake.openTab();
    fake.emitDetached(other.id);
    assert.equal(recipes.openPrompt("s1")?.place, pageIn(tabId, RUN_PAGE_TITLE));
    fake.emitDetached(tabId);
    assert.equal(recipes.openPrompt("s1")?.place, pageIn(tabId, RUN_PAGE_TITLE, "unknown"));
    timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(
      answer,
      "approval_timeout",
      `Foxleash is still asking the user to allow the sites ${pageIn(tabId, RUN_PAGE_TITLE, "unknown")}. ${ASK_SITES_AGAIN}`,
    );
  });

  it("learns the window again when the page's tab left its window before the page loaded", async () => {
    const { fake, recipes } = setup();
    const release = holdGroups(fake);
    const proposing = recipes.propose("s1", RECIPE);
    const tabId = await pageTab(fake);
    await flush();
    fake.emitDetached(tabId);
    assert.equal(recipes.openPrompt("s1")?.place, pageIn(tabId, PROMPT_PAGE_TITLE, "unknown"));
    release();
    await proposing;
    assert.equal(recipes.openPrompt("s1")?.place, pageIn(tabId, PROMPT_PAGE_TITLE));

    const releaseRun = holdGroups(fake);
    const asking = track(recipes.request("s2", SITES));
    let run: { tabId: number } | undefined;
    for (let turn = 0; turn < 50 && run === undefined; turn += 1) {
      await flush();
      run = recipes.openPrompt("s2");
    }
    assert.ok(run !== undefined);
    fake.emitDetached(run.tabId);
    assert.equal(recipes.openPrompt("s2")?.place, pageIn(run.tabId, RUN_PAGE_TITLE, "unknown"));
    releaseRun();
    for (let turn = 0; turn < 10; turn += 1) await flush();
    assert.equal(recipes.openPrompt("s2")?.place, pageIn(run.tabId, RUN_PAGE_TITLE));
    assert.equal(asking.state, "pending");
  });

  it("quotes the titles propose.html and run.html carry", () => {
    const propose = readFileSync(new URL("./propose.html", import.meta.url), "utf8");
    assert.ok(propose.includes(`<title>${PROMPT_PAGE_TITLE}</title>`));
    const run = readFileSync(new URL("./run.html", import.meta.url), "utf8");
    assert.ok(run.includes(`<title>${RUN_PAGE_TITLE}</title>`));
    assert.ok(run.includes(`>${RUN_PAGE_TITLE}</h1>`));
  });
});

describe("a recipe page beside an upload question", { timeout: 10000 }, () => {
  it("opens no propose, run or request page, nor joins one, while the upload question is open", async () => {
    let uploading = false;
    const upload = {
      tabId: 99,
      question: "whether to upload files to https://a.example",
      place: pageIn(99, "Upload these files?"),
    };
    const { fake, recipes } = setup(undefined, (session) =>
      uploading && session === "s1" ? upload : undefined,
    );
    await seed(fake, TRIP);
    const { answer } = await openRequest(fake, recipes);
    uploading = true;
    const created = recordCreates(fake);
    const pending = {
      code: "approval_pending",
      message: `Foxleash is waiting for the user to answer whether to upload files to https://a.example ${upload.place}. Try again after the user has answered.`,
    };
    await assert.rejects(recipes.propose("s1", RECIPE), pending);
    await assert.rejects(recipes.run("s1", TRIP.name), pending);
    await assert.rejects(recipes.request("s1", SITES), pending);
    assert.deepEqual(created, []);
    assert.equal(answer.state, "pending");
    await recipes.propose("s2", RECIPE);
  });
});

describe("anyPageOpen", { timeout: 10000 }, () => {
  it("is true while a propose, run or request_sites page of any session is open, and false once it is closed", async () => {
    for (const kind of ["propose", "run", "request"] as const) {
      const { fake, recipes } = setup();
      await seed(fake, TRIP);
      assert.equal(recipes.anyPageOpen(), false, kind);
      const { tabId } =
        kind === "propose"
          ? await recipes.propose("s2", RECIPE)
          : kind === "run"
            ? await openRun(fake, recipes, "s2")
            : await openRequest(fake, recipes, "s2");
      assert.equal(recipes.anyPageOpen(), true, kind);
      fake.removeTab(tabId);
      await flush();
      assert.equal(recipes.anyPageOpen(), false, kind);
    }
  });

  it("is true while a detached propose page is open, and false once it is answered", async () => {
    const { fake, recipes } = setup();
    const { page } = await shown(fake, recipes);
    recipes.endSession("s1");
    assert.equal(recipes.openPrompt("s1"), undefined);
    assert.equal(recipes.anyPageOpen(), true);
    page.deliver({ type: "answer", answer: "discard" });
    await flush();
    assert.equal(recipes.anyPageOpen(), false);
  });
});

describe("isBlankPage", { timeout: 10000 }, () => {
  it("holds only for a propose page that no open or detached prompt shows", async () => {
    const { fake, recipes } = setup();
    const base = fake.browser.runtime.getURL("propose.html");
    assert.equal(recipes.isBlankPage(`${base}?id=unknown`), true);
    assert.equal(recipes.isBlankPage(base), true);
    for (const url of [
      fake.browser.runtime.getURL("approve.html?id=1"),
      fake.browser.runtime.getURL("options.html"),
      "moz-extension://other/propose.html?id=1",
      "about:blank",
      "https://a.example/propose.html",
    ]) {
      assert.equal(recipes.isBlankPage(url), false, url);
    }
    const { tabId } = await recipes.propose("s1", RECIPE);
    const url = fake.tabs.get(tabId)?.url ?? "";
    assert.equal(recipes.isBlankPage(url), false);
    fake.removeTab(tabId);
    assert.equal(recipes.isBlankPage(url), true);
  });

  it("holds for a run page that no open prompt shows", async () => {
    const { fake, recipes } = setup();
    await seed(fake, TRIP);
    const base = fake.browser.runtime.getURL("run.html");
    assert.equal(recipes.isBlankPage(`${base}?id=unknown`), true);
    assert.equal(recipes.isBlankPage("moz-extension://other/run.html?id=1"), false);
    const { tabId } = await openRun(fake, recipes);
    const url = fake.tabs.get(tabId)?.url ?? "";
    assert.equal(recipes.isBlankPage(url), false);
    fake.removeTab(tabId);
    assert.equal(recipes.isBlankPage(url), true);
  });

  it("treats __proto__ as an ordinary session", async () => {
    const { fake, recipes } = setup();
    const { tabId, page } = await shown(fake, recipes, "__proto__");
    assert.deepEqual(recipes.openPrompt("__proto__"), {
      tabId,
      question: SAVING,
      place: pageIn(tabId, SAVE_RECIPE_TITLE),
    });
    assert.equal(recipes.openPrompt("constructor"), undefined);
    recipes.endSession("__proto__");
    page.deliver({ type: "answer", answer: "discard" });
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "discarded" });
  });
});

const NEW = { name: RECIPE.name, savedAt: null };

function setup(
  notices?: (fake: FakeBrowser) => Pick<QuestionNotices, "show" | "clear">,
  otherPrompt?: (session: string) => { tabId: number; question: string; place: string } | undefined,
) {
  const fake = createFakeBrowser();
  const timers = createFakeTimers();
  const groups = createSessionGroups(fake.browser, undefined, (url) => recipes.isBlankPage(url));
  const sessions: SessionMemory = new Map();
  const access = createSiteAccess({
    browser: fake.browser,
    groups,
    sessions,
    timers,
    otherPrompt: (session) => recipes.openPrompt(session),
  });
  const recipes: RecipePrompts = createRecipePrompts({
    browser: fake.browser,
    groups,
    access,
    timers,
    ...(notices === undefined ? {} : { notices: notices(fake) }),
    ...(otherPrompt === undefined ? {} : { otherPrompt }),
  });
  // Keeps the window open, so a group of only blank tabs can close.
  fake.openTab({ url: "https://user.example/" });
  return { fake, groups, access, recipes, sessions, timers };
}

type Recipes = ReturnType<typeof setup>["recipes"];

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

/** The page in `tabId` connecting from the URL that tab shows. */
function connect(fake: FakeBrowser, tabId: number): FakePort {
  return fake.connectPage("recipe", {
    id: FAKE_EXTENSION_ID,
    url: fake.tabs.get(tabId)?.url ?? "",
    tab: { id: tabId },
  });
}

/** Proposes and connects its page, which has had its proposal. */
async function shown(
  fake: FakeBrowser,
  recipes: Recipes,
  session = "s1",
  recipe = RECIPE,
): Promise<{ tabId: number; page: FakePort }> {
  const { tabId } = await recipes.propose(session, recipe);
  const page = connect(fake, tabId);
  page.deliver({ type: "ready" });
  await flush();
  assert.equal(page.posted.length, 1);
  return { tabId, page };
}

/** Discards `count` connected pages of session s1. */
async function spend(fake: FakeBrowser, recipes: Recipes, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const { page } = await shown(fake, recipes);
    page.deliver({ type: "answer", answer: "discard" });
  }
}

/** Saves the proposal as a new recipe from the page, which must still be open. */
async function saveAgain(fake: FakeBrowser, page: FakePort): Promise<void> {
  const before = (await readRecipes(fake.browser)).length;
  page.deliver({ type: "answer", answer: "save", fields: RECIPE, shown: NEW });
  await flush();
  assert.deepEqual(page.posted.at(-1), { type: "done", answer: "saved" });
  assert.equal((await readRecipes(fake.browser)).length, before + 1);
}

/** The propose page's tab once it exists, other than `except`. */
async function pageTab(fake: FakeBrowser, except?: number): Promise<number> {
  for (let turn = 0; turn < 50; turn += 1) {
    const tab = [...fake.tabs.values()].find(
      ({ id, url }) => id !== except && url.includes("propose.html"),
    );
    if (tab !== undefined) return tab.id;
    await flush();
  }
  assert.fail("no propose page tab");
}

/** Records the properties of every `tabs.create` call from now on. */
function recordCreates(fake: FakeBrowser): unknown[] {
  const created: unknown[] = [];
  const create = fake.browser.tabs.create;
  fake.browser.tabs.create = (properties) => {
    created.push(properties);
    return create(properties);
  };
  return created;
}

/** Holds the next `storage.local.get` until `release` runs. */
function holdReads(fake: FakeBrowser): { release(): void } {
  const held = Promise.withResolvers<void>();
  const get = fake.browser.storage.local.get;
  fake.browser.storage.local.get = async (keys) => {
    fake.browser.storage.local.get = get;
    await held.promise;
    return get(keys);
  };
  return { release: () => held.resolve() };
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

/** Holds `tabs.group` until the returned release runs. */
function holdGroups(fake: FakeBrowser): () => void {
  const held = Promise.withResolvers<void>();
  const group = fake.browser.tabs.group;
  fake.browser.tabs.group = async (options) => {
    await held.promise;
    return group(options);
  };
  return () => {
    fake.browser.tabs.group = group;
    held.resolve();
  };
}

/**
 * Admits "s1", as a request's arrival does, and ends it as the background script does right after
 * the next `tabs.group`; with `reconnect`, admits it again at once. The returned function waits
 * for the end's turn in the session's groups.
 */
function endAfterGroup(
  { fake, access, groups, recipes }: ReturnType<typeof setup>,
  reconnect = false,
): () => Promise<void> {
  access.admit("s1");
  let ending: Promise<void> | undefined;
  const group = fake.browser.tabs.group;
  fake.browser.tabs.group = async (options) => {
    fake.browser.tabs.group = group;
    const grouped = await group(options);
    access.endSession("s1");
    recipes.endSession("s1");
    // Not awaited: it waits its turn behind the grouping.
    ending = groups.endSession("s1");
    if (reconnect) access.admit("s1");
    return grouped;
  };
  return async () => {
    await ending;
  };
}

async function seed(fake: FakeBrowser, ...stored: Recipe[]): Promise<void> {
  await fake.browser.storage.local.set(
    Object.fromEntries(stored.map((recipe) => [`recipe:${recipe.name}`, recipe])),
  );
}

/** Replaces `storage.local.set` with one that waits for `release`. */
function holdWrites(fake: FakeBrowser): { release(): void; calls(): number } {
  const held = Promise.withResolvers<void>();
  const set = fake.browser.storage.local.set;
  let calls = 0;
  fake.browser.storage.local.set = async (items) => {
    calls += 1;
    await held.promise;
    fake.browser.storage.local.set = set;
    return set(items);
  };
  return { release: () => held.resolve(), calls: () => calls };
}

type RunResult = Result<"recipe_run">;

interface Tracked<T> {
  state: "pending" | "resolved" | "rejected";
  value: T | undefined;
  error: unknown;
}

function track<T>(promise: Promise<T>): Tracked<T> {
  const tracked: Tracked<T> = { state: "pending", value: undefined, error: undefined };
  promise.then(
    (value) => {
      tracked.state = "resolved";
      tracked.value = value;
    },
    (error: unknown) => {
      tracked.state = "rejected";
      tracked.error = error;
    },
  );
  return tracked;
}

/**
 * Checks the rejection's code and its data (none unless given), and its message when given.
 * `code` undefined: the error is not a ToolError, only its message is checked.
 */
function assertRejected(
  tracked: Tracked<unknown>,
  code: string | undefined,
  message?: string,
  data?: ResponseErrorData,
): void {
  assert.equal(tracked.state, "rejected");
  if (code !== undefined) {
    assert.ok(tracked.error instanceof ToolError);
    assert.equal(tracked.error.code, code);
    assert.deepEqual(tracked.error.data, data);
  }
  assert.ok(tracked.error instanceof Error);
  if (message !== undefined) assert.equal(tracked.error.message, message);
}

/** Calls run and waits until its page is recorded and selected. */
async function openRun(
  fake: FakeBrowser,
  recipes: Recipes,
  session = "s1",
  name = TRIP.name,
): Promise<{ answer: Tracked<RunResult>; tabId: number }> {
  const answer = track(recipes.run(session, name));
  for (let turn = 0; turn < 50; turn += 1) {
    const page = recipes.openPrompt(session);
    if (page !== undefined && fake.tabs.get(page.tabId)?.active === true) {
      await flush();
      return { answer, tabId: page.tabId };
    }
    await flush();
  }
  assert.fail("no run page");
}

/** Opens the run page of session s1 and connects it, which has had the recipe. */
async function shownRun(
  fake: FakeBrowser,
  recipes: Recipes,
): Promise<{ answer: Tracked<RunResult>; tabId: number; page: FakePort & { tabId: number } }> {
  const { answer, tabId } = await openRun(fake, recipes);
  const page = connect(fake, tabId);
  page.deliver({ type: "ready" });
  assert.equal(fieldsOfMessage(page.posted[0]).type, "run");
  return { answer, tabId, page: Object.assign(page, { tabId }) };
}

/** Calls request and waits until its page is recorded and selected. */
async function openRequest(
  fake: FakeBrowser,
  recipes: Recipes,
  session = "s1",
  sites = SITES,
  readOnly?: string[],
): Promise<{ answer: Tracked<RunResult>; tabId: number }> {
  const answer = track(recipes.request(session, sites, readOnly));
  for (let turn = 0; turn < 50; turn += 1) {
    const page = recipes.openPrompt(session);
    if (page !== undefined && fake.tabs.get(page.tabId)?.active === true) {
      await flush();
      return { answer, tabId: page.tabId };
    }
    await flush();
  }
  assert.fail("no request page");
}

/** Opens a request page and connects it, which has had the sites. */
async function shownRequest(
  fake: FakeBrowser,
  recipes: Recipes,
  session = "s1",
  sites = SITES,
  readOnly?: string[],
): Promise<{ answer: Tracked<RunResult>; tabId: number; page: FakePort }> {
  const { answer, tabId } = await openRequest(fake, recipes, session, sites, readOnly);
  const page = connect(fake, tabId);
  page.deliver({ type: "ready" });
  assert.equal(fieldsOfMessage(page.posted[0]).type, "sites");
  return { answer, tabId, page };
}

/** Everything stored but the remembered tab groups, which showing a prompt adds to. */
async function storedSettings(fake: FakeBrowser): Promise<Record<string, unknown>> {
  const { [SESSION_GROUPS_KEY]: _groups, ...settings } = await fake.browser.storage.local.get(null);
  return settings;
}

function requestClosed(tabId: number): string {
  return `The page asking about the agent's sites in tab ${tabId} closed without an answer.`;
}

function tabsIn(fake: FakeBrowser, windowId: number | undefined): number[] {
  return [...fake.tabs.values()].filter((tab) => tab.windowId === windowId).map((tab) => tab.id);
}

function runTabs(fake: FakeBrowser): number[] {
  return [...fake.tabs.values()].filter(({ url }) => url.includes("run.html")).map(({ id }) => id);
}

function fieldsOfMessage(message: unknown): Record<string, unknown> {
  return typeof message === "object" && message !== null ? { ...message } : {};
}

/** Holds every `tabs.create` until the returned release runs. */
function holdCreates(fake: FakeBrowser): () => void {
  const held = Promise.withResolvers<void>();
  const create = fake.browser.tabs.create;
  fake.browser.tabs.create = async (properties) => {
    await held.promise;
    return create(properties);
  };
  return () => {
    fake.browser.tabs.create = create;
    held.resolve();
  };
}

/** Holds every `tabs.remove` until the returned release runs. */
function holdRemoves(fake: FakeBrowser): () => void {
  const held = Promise.withResolvers<void>();
  const remove = fake.browser.tabs.remove;
  fake.browser.tabs.remove = async (tabIds) => {
    await held.promise;
    return remove(tabIds);
  };
  return () => {
    fake.browser.tabs.remove = remove;
    held.resolve();
  };
}

/** Makes the `nth` `storage.local.get` from now on throw. */
function failRead(fake: FakeBrowser, nth: number): void {
  const get = fake.browser.storage.local.get;
  let calls = 0;
  fake.browser.storage.local.get = async (keys) => {
    calls += 1;
    if (calls === nth) {
      fake.browser.storage.local.get = get;
      throw new Error("Storage is gone");
    }
    return get(keys);
  };
}

/** Where a recipe page is: its tab's title, in `window`, and its tab id. */
function pageIn(
  tabId: number | undefined,
  title: string,
  window: "user" | "own" | "unknown" = "user",
): string {
  const where = {
    user: " in the user's Firefox window",
    own: " in the session's own Firefox window",
    unknown: "",
  }[window];
  return `in the tab titled ${JSON.stringify(title)}${where} (tab id ${tabId})`;
}
