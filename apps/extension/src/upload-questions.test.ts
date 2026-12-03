import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  JOIN_WAIT_MS,
  PROMPT_PAGE_TITLE,
  type ResponseErrorData,
  UPLOAD_PAGE_TITLE,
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
import type { Question } from "./question-notices.ts";
import { createRecipePrompts, type RecipePrompts } from "./recipe-prompts.ts";
import { createSessionGroups } from "./session-groups.ts";
import { APPROVAL_WAIT_MS, createSiteAccess, FRONT_CHECK_MS } from "./site-access.ts";
import {
  createUploadQuestions,
  sizeText,
  type UploadAnswer,
  type UploadCall,
  type UploadQuestions,
} from "./upload-questions.ts";

const SITE = "https://a.example";
const PAGE_URL =
  /^moz-extension:\/\/[0-9a-f-]+\/confirm-upload\.html\?id=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BYTES = new Uint8Array([1, 2, 3, 4, 5]);
const A_TXT = { name: "a.txt", type: "text/plain", size: 2 };
const B_PNG = { name: "b.png", type: "image/png", size: 3 };
const FILES = [A_TXT, B_PNG];
const ASKING = `whether to upload files to ${SITE}`;
const ASK_AGAIN =
  "Write the user one line saying where the question is and to answer it there. Then, in the same turn, call upload_file again with the same arguments: that call waits up to 10 minutes for the answer. Do not end your turn to wait for the user.";
const REFUSED =
  "The user did not allow this upload, so no file reached the page. Ask the user before you try to upload these files again.";

describe("asking before an upload", { timeout: 10000 }, () => {
  it("opens the question in a new, selected tab of the session's group, leaving the agent's tab", async () => {
    const env = await setup();
    const created = recordCreates(env.fake);
    const agentBefore = { ...env.fake.tabs.get(env.agent.id) };
    const { tabId } = await openQuestion(env);
    const tab = env.fake.tabs.get(tabId);
    assert.ok(tab !== undefined);
    assert.match(tab.url, PAGE_URL);
    assert.deepEqual(created, [
      { url: tab.url, active: false, discarded: true, windowId: env.agent.windowId },
    ]);
    assert.equal(tab.active, true);
    assert.equal(tab.groupId, env.agent.groupId);
    assert.deepEqual(env.fake.tabUpdates, [
      { tabId, url: tab.url, active: true, loadReplace: true },
    ]);
    assert.deepEqual(env.fake.windowUpdates, [{ windowId: tab.windowId, drawAttention: true }]);
    const agentAfter = env.fake.tabs.get(env.agent.id);
    assert.equal(agentAfter?.url, agentBefore.url);
    assert.equal(agentAfter?.history.length, agentBefore.history?.length);
    assert.deepEqual(env.questions.openPrompt("s1"), {
      tabId,
      question: ASKING,
      place: pageIn(tabId),
    });
    assert.equal(env.questions.openPrompt("s2"), undefined);
  });

  it("shows the site, the agent's tab title and each file's name and size", async () => {
    const env = await setup();
    const { page } = await shownQuestion(env);
    assert.deepEqual(page.posted, [
      {
        type: "ask",
        site: SITE,
        tab: "Send a file",
        files: [
          { name: "a.txt", size: "2 bytes" },
          { name: "b.png", size: "3 bytes" },
        ],
      },
    ]);
  });

  it("replaces characters that hide or reorder text, and shows an empty title as (no title)", async () => {
    const env = await setup();
    const long = `${"n".repeat(250)}.pdf`;
    const call = callOf(env, {
      files: [
        { name: "invoice‮fdp.sh", type: "", size: 1 },
        { name: long, type: "", size: 1 },
      ],
    });
    env.fake.tabs.set(env.agent.id, { ...env.agent, title: "Bank⁦ login" });
    const { page } = await shownQuestion(env, call, new Uint8Array([1, 2]));
    assert.deepEqual(page.posted[0], {
      type: "ask",
      site: SITE,
      tab: "Bank� login",
      files: [
        { name: "invoice�fdp.sh", size: "1 byte" },
        { name: `${"n".repeat(180)}…${"n".repeat(16)}.pdf`, size: "1 byte" },
      ],
    });
    const untitled = await setup();
    untitled.fake.tabs.set(untitled.agent.id, { ...untitled.agent, title: "" });
    const shown = await shownQuestion(untitled);
    assert.equal(fieldsOf(shown.page.posted[0]).tab, "(no title)");
  });

  it("refuses a tab that does not exist, opening nothing", async () => {
    const env = await setup();
    const created = recordCreates(env.fake);
    await assert.rejects(env.questions.ask("s1", 0, callOf(env, { tabId: 999 }), SITE, BYTES), {
      code: "tab_not_found",
      message: "Tab 999 does not exist.",
    });
    assert.deepEqual(created, []);
  });

  it("refuses a session that ended since the call arrived, opening nothing", async () => {
    const env = await setup();
    const created = recordCreates(env.fake);
    const generation = env.access.generation("s1");
    env.access.endSession("s1");
    await assert.rejects(env.questions.ask("s1", generation, callOf(env), SITE, BYTES), {
      code: "session_ended",
    });
    assert.deepEqual(created, []);
  });

  it("refuses a session that ends while the question's tab is created, closing that tab", async () => {
    const env = await setup();
    const release = holdCreates(env.fake);
    const asked = track(env.questions.ask("s1", 0, callOf(env), SITE, BYTES));
    await flush();
    env.access.endSession("s1");
    release();
    await settle(asked);
    assertRejected(asked, "session_ended");
    assert.equal(env.questions.openPrompt("s1"), undefined);
    assert.deepEqual(questionTabs(env.fake), []);
  });

  it("refuses a stopped session at once", async () => {
    const env = await setup();
    env.access.admit("s1");
    env.access.stop("s1");
    await assert.rejects(env.questions.ask("s1", 0, callOf(env), SITE, BYTES), {
      code: "session_stopped",
    });
    assert.deepEqual(questionTabs(env.fake), []);
  });

  it("forgets the question and closes its tab when Firefox cannot show it", async () => {
    const env = await setup();
    const update = env.fake.browser.tabs.update;
    const failure = new Error("No tab");
    env.fake.browser.tabs.update = async () => {
      env.fake.browser.tabs.update = update;
      throw failure;
    };
    await assert.rejects(
      env.questions.ask("s1", 0, callOf(env), SITE, BYTES),
      (error: unknown) => error === failure,
    );
    assert.equal(env.questions.openPrompt("s1"), undefined);
    assert.deepEqual(questionTabs(env.fake), []);
  });

  it("shows the question's tab only once it is in the session's group", async () => {
    const env = await setup();
    const update = env.fake.browser.tabs.update;
    const groupsAtUpdate: (number | undefined)[] = [];
    env.fake.browser.tabs.update = (tabId, properties) => {
      groupsAtUpdate.push(env.fake.tabs.get(tabId)?.groupId);
      return update(tabId, properties);
    };
    await openQuestion(env);
    assert.deepEqual(groupsAtUpdate, [env.agent.groupId]);
  });

  it("names the question's window from where Firefox showed its tab", async () => {
    const env = await setup();
    const hold = holdUpdates(env.fake);
    const asked = track(env.questions.ask("s1", 0, callOf(env), SITE, BYTES));
    const tabId = await questionTab(env);
    env.fake.emitDetached(tabId);
    hold();
    for (let turn = 0; turn < 10; turn += 1) await flush();
    assert.equal(env.questions.openPrompt("s1")?.place, pageIn(tabId));
    assert.equal(asked.state, "pending");
  });

  it("forgets the question at once when Firefox can neither show nor close its tab", async () => {
    const env = await setup();
    const update = env.fake.browser.tabs.update;
    const remove = env.fake.browser.tabs.remove;
    env.fake.browser.tabs.update = async () => {
      env.fake.browser.tabs.update = update;
      throw new Error("No tab");
    };
    env.fake.browser.tabs.remove = async () => {
      env.fake.browser.tabs.remove = remove;
      throw new Error("Cannot close");
    };
    await assert.rejects(env.questions.ask("s1", 0, callOf(env), SITE, BYTES));
    assert.equal(env.questions.openPrompt("s1"), undefined);
    assert.equal(env.questions.anyPageOpen(), false);
  });

  it("refuses beside a site prompt that opened while its tab was created, closing that tab first", async () => {
    const env = await setup();
    const other = env.fake.openTab();
    const create = env.fake.browser.tabs.create;
    env.fake.browser.tabs.create = async (properties) => {
      env.fake.browser.tabs.create = create;
      await env.access.ask("s1", "https://b.example/", other.id, {
        generation: env.access.generation("s1"),
      });
      return create(properties);
    };
    // Firefox removes a tab some time after tabs.remove was called.
    const remove = env.fake.browser.tabs.remove;
    env.fake.browser.tabs.remove = async (tabIds) => {
      await new Promise((resolve) => setImmediate(resolve));
      return remove(tabIds);
    };
    const refused = await env.questions.ask("s1", 0, callOf(env), SITE, BYTES).then(
      () => assert.fail("the question opened beside the site prompt"),
      (error: unknown) => ({ error, tabs: questionTabs(env.fake) }),
    );
    assert.ok(refused.error instanceof ToolError);
    assert.equal(refused.error.code, "approval_pending");
    assert.deepEqual(refused.tabs, []);
    assert.equal(env.questions.openPrompt("s1"), undefined);
  });

  it("brings no window forward and checks none for a session stopped while its window is shown", async () => {
    const env = await setup();
    env.access.admit("s1");
    const update = env.fake.browser.windows.update;
    env.fake.browser.windows.update = async (windowId, properties) => {
      env.fake.browser.windows.update = update;
      await Promise.resolve();
      env.access.stop("s1");
      return update(windowId, properties);
    };
    const { answer } = await openQuestion(env);
    for (let turn = 0; turn < 10; turn += 1) await flush();
    // Only the call's own wait: no check whether the window is in front.
    assert.equal(env.timers.pending(), 1);
    assert.equal(answer.state, "pending");
  });
});

describe("answering the upload question", { timeout: 10000 }, () => {
  it("gives the waiting call its bytes and the site on Upload", async () => {
    const env = await setup();
    const { answer, page, tabId } = await shownQuestion(env);
    page.deliver({ type: "answer", answer: "upload" });
    await flush();
    assert.equal(answer.state, "resolved");
    assert.equal(answer.value?.bytes, BYTES);
    assert.equal(answer.value?.site, SITE);
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "upload", late: false });
    assert.equal(env.questions.openPrompt("s1"), undefined);
    assert.equal(env.questions.anyPageOpen(), false);
    assert.equal(env.timers.pending(), 0);
    assert.equal(env.fake.tabs.has(tabId), true);
  });

  it("refuses the waiting call on Don't upload", async () => {
    const env = await setup();
    const { answer, page } = await shownQuestion(env);
    page.deliver({ type: "answer", answer: "no" });
    await flush();
    assertRejected(answer, "upload_refused", REFUSED);
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "no", late: false });
    assert.equal(env.questions.openPrompt("s1"), undefined);
    assert.equal(env.timers.pending(), 0);
    assert.equal(env.questions.join("s1", callOf(env), BYTES), undefined);
  });

  it("takes an answer only from the page the question was shown on, once", async () => {
    const env = await setup();
    const { answer, tabId } = await openQuestion(env);
    const pageUrl = env.fake.tabs.get(tabId)?.url ?? "";
    for (const sender of [
      { id: FAKE_EXTENSION_ID, url: `${pageUrl}x`, tab: { id: tabId } },
      { id: FAKE_EXTENSION_ID, url: pageUrl, tab: { id: env.agent.id } },
      { id: "other@example.org", url: pageUrl, tab: { id: tabId } },
      { id: FAKE_EXTENSION_ID, url: pageUrl },
    ]) {
      const other = connectAs(env.fake, sender);
      assert.deepEqual(other.posted, [{ type: "ended" }]);
      assert.equal(other.disconnected, true);
      other.deliver({ type: "answer", answer: "upload" });
    }
    const unready = connect(env.fake, tabId);
    unready.deliver({ type: "answer", answer: "upload" });
    await flush();
    assert.equal(answer.state, "pending");
    unready.deliver({ type: "ready" });
    const page = connect(env.fake, tabId);
    // A page that loaded again shows the question again before its answer counts.
    page.deliver({ type: "answer", answer: "upload" });
    unready.deliver({ type: "answer", answer: "upload" });
    page.deliver({ type: "answer", answer: "allow" });
    page.deliver("upload");
    await flush();
    assert.equal(answer.state, "pending");
    page.deliver({ type: "ready" });
    page.deliver({ type: "answer", answer: "no" });
    page.deliver({ type: "answer", answer: "upload" });
    await flush();
    assertRejected(answer, "upload_refused");
    assert.equal(env.questions.join("s1", callOf(env), BYTES), undefined);
  });

  it("ends the question when its tab closes", async () => {
    const env = await setup();
    const { answer, page, tabId } = await shownQuestion(env);
    env.fake.removeTab(tabId);
    await flush();
    assertRejected(answer, "upload_question_closed", questionClosed(tabId));
    assert.deepEqual(page.posted.at(-1), { type: "ended" });
    assert.equal(env.questions.openPrompt("s1"), undefined);
    assert.equal(env.timers.pending(), 0);
  });

  it("posts nothing more to a page that closed its port", async () => {
    const env = await setup();
    const { answer, page } = await shownQuestion(env);
    const shown = page.posted.length;
    page.drop();
    env.questions.endSession("s1");
    await flush();
    assertRejected(answer, "upload_question_closed");
    assert.equal(page.posted.length, shown);
  });

  it("ends the question when its tab leaves the page, but not for a late event before it loads", async () => {
    const env = await setup();
    const { answer, page, tabId } = await shownQuestion(env);
    env.fake.navigateByUser(tabId, "https://b.example/");
    await flush();
    assertRejected(answer, "upload_question_closed", questionClosed(tabId));
    assert.deepEqual(page.posted.at(-1), { type: "ended" });
    const late = connect(env.fake, tabId);
    assert.deepEqual(late.posted, [{ type: "ended" }]);
  });

  it("keeps a question whose tab reports another URL before the page committed", async () => {
    const env = await setup();
    const hold = holdUpdates(env.fake);
    const asked = track(env.questions.ask("s1", 0, callOf(env), SITE, BYTES));
    const tabId = await questionTab(env);
    env.fake.navigateByUser(tabId, "about:blank");
    await flush();
    assert.notEqual(env.questions.openPrompt("s1"), undefined);
    hold();
    await flush();
    const page = connect(env.fake, tabId);
    page.deliver({ type: "ready" });
    page.deliver({ type: "answer", answer: "upload" });
    await settle(asked);
    assert.equal(asked.state, "resolved");
  });

  it("keeps the question when its tab reports a change without a new URL", async () => {
    const env = await setup();
    const { answer, tabId } = await shownQuestion(env);
    env.fake.emitStatus(tabId, "loading");
    await flush();
    assert.equal(answer.state, "pending");
    assert.notEqual(env.questions.openPrompt("s1"), undefined);
  });

  it("ends the question when the user leaves its loaded page before the page connected", async () => {
    const env = await setup();
    const { answer, tabId } = await openQuestion(env);
    env.fake.navigateByUser(tabId, "https://b.example/");
    await flush();
    assertRejected(answer, "upload_question_closed", questionClosed(tabId));
  });

  it("ends the question when the user leaves a page that connected before its load was reported", async () => {
    const env = await setup();
    const hold = holdUpdates(env.fake);
    const asked = track(env.questions.ask("s1", 0, callOf(env), SITE, BYTES));
    const tabId = await questionTab(env);
    connect(env.fake, tabId);
    env.fake.navigateByUser(tabId, "https://b.example/");
    await flush();
    assert.equal(env.questions.openPrompt("s1"), undefined);
    hold();
    await settle(asked);
    assertRejected(asked, "upload_question_closed", questionClosed(tabId));
  });

  it("ends the question when the agent's tab closes", async () => {
    const env = await setup();
    const { answer, page } = await shownQuestion(env);
    env.fake.removeTab(env.agent.id);
    await flush();
    assertRejected(
      answer,
      "upload_question_closed",
      `Tab ${env.agent.id} closed before the user answered, so no file reached it.`,
    );
    assert.deepEqual(page.posted.at(-1), { type: "ended" });
  });

  it("ends the question and drops a kept answer when the session ends", async () => {
    const env = await setup();
    const { answer, page, tabId } = await shownQuestion(env);
    env.questions.endSession("s1");
    await flush();
    assertRejected(answer, "upload_question_closed", questionClosed(tabId));
    assert.deepEqual(page.posted.at(-1), { type: "ended" });
    assert.equal(env.timers.pending(), 0);
    const kept = await keptAnswer(env, "upload");
    env.questions.endSession("s1");
    assert.equal(env.timers.pending(), 0);
    assert.equal(env.questions.join("s1", kept.call, BYTES), undefined);
    env.questions.endSession("s2");
  });

  it("refuses the opener with the instruction to call again after 30 seconds, keeping the question", async () => {
    const env = await setup();
    const { answer, page, tabId } = await shownQuestion(env);
    env.timers.advance(APPROVAL_WAIT_MS - 1);
    await flush();
    assert.equal(answer.state, "pending");
    env.timers.advance(1);
    await flush();
    assertRejected(
      answer,
      "approval_timeout",
      `Foxleash is still asking the user whether to upload these files to ${SITE} ${pageIn(tabId)}. ${ASK_AGAIN}`,
    );
    assert.deepEqual(env.questions.openPrompt("s1"), {
      tabId,
      question: ASKING,
      place: pageIn(tabId),
    });
    assert.equal(page.posted.length, 1);
  });

  it("marks a joining call's timeout as a join", async () => {
    const env = await setup();
    const { tabId } = await shownQuestion(env);
    env.timers.advance(APPROVAL_WAIT_MS);
    const joined = track(joinOf(env, callOf(env, { upload: "u2" }), copy(BYTES)));
    env.timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(
      joined,
      "approval_timeout",
      `Foxleash is still asking the user whether to upload these files to ${SITE} ${pageIn(tabId)}. ${ASK_AGAIN}`,
      { join: true },
    );
  });

  it("closes a question the page never showed once its first wait ends", async () => {
    const env = await setup();
    const { answer, tabId } = await openQuestion(env);
    env.timers.advance(APPROVAL_WAIT_MS);
    await flush();
    assertRejected(answer, "upload_question_closed", questionClosed(tabId));
    assert.equal(env.questions.openPrompt("s1"), undefined);
    assert.equal(env.timers.pending(), 0);
    assert.deepEqual(connect(env.fake, tabId).posted, [{ type: "ended" }]);
  });
});

describe("an upload question whose window is not in front", { timeout: 10000 }, () => {
  it("refuses the opener early and shows a notice, keeping the question", async () => {
    const notices = recordNotices();
    const env = await setup(notices.notices);
    const { answer, page, tabId } = await shownQuestion(env);
    env.fake.currentWindowId = 2;
    env.timers.advance(FRONT_CHECK_MS - 1);
    await flush();
    assert.equal(answer.state, "pending");
    env.timers.advance(1);
    await flush();
    assertRejected(
      answer,
      "approval_timeout",
      `Foxleash is asking the user whether to upload these files to ${SITE} ${pageIn(tabId)}, but that tab's Firefox window is not in front, so the user may not have seen the question. ${ASK_AGAIN}`,
    );
    assert.equal(env.timers.pending(), 0);
    assert.deepEqual(
      notices.shown.map(({ tabId: shown }) => shown),
      [tabId],
    );
    assert.equal(notices.shown[0]?.open(), true);
    page.deliver({ type: "answer", answer: "upload" });
    await flush();
    assert.deepEqual(page.posted.at(-1), { type: "done", answer: "upload", late: true });
    assert.equal(notices.shown[0]?.open(), false);
    assert.deepEqual(notices.cleared, [tabId]);
  });

  it("keeps waiting the full time when the window is in front", async () => {
    const env = await setup();
    const { answer } = await shownQuestion(env);
    env.timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(answer.state, "pending");
    env.timers.advance(APPROVAL_WAIT_MS - FRONT_CHECK_MS);
    await flush();
    assertRejected(answer, "approval_timeout");
  });

  it("checks once: a page that loads again after the window was in front does not end the wait", async () => {
    const env = await setup();
    const { answer, tabId } = await shownQuestion(env);
    env.timers.advance(FRONT_CHECK_MS);
    await flush();
    env.fake.currentWindowId = 2;
    connect(env.fake, tabId).deliver({ type: "ready" });
    await flush();
    assert.equal(answer.state, "pending");
  });

  it("checks when the page connects after the check was due", async () => {
    const env = await setup();
    const { answer, tabId } = await openQuestion(env);
    env.fake.currentWindowId = 2;
    env.timers.advance(FRONT_CHECK_MS * 2);
    await flush();
    assert.equal(answer.state, "pending");
    connect(env.fake, tabId);
    await flush();
    assertRejected(answer, "approval_timeout");
  });

  it("checks nothing for a call that joined", async () => {
    const env = await setup();
    const { answer } = await shownQuestion(env);
    const joined = track(joinOf(env, callOf(env, { upload: "u2" }), copy(BYTES)));
    await flush();
    assertRejected(answer, "approval_pending");
    env.fake.currentWindowId = 2;
    env.timers.advance(FRONT_CHECK_MS);
    await flush();
    assert.equal(joined.state, "pending");
  });
});

describe("joining the upload question", { timeout: 10000 }, () => {
  it("lets a call with equal bytes wait instead of the call before, and moves the held upload id", async () => {
    const env = await setup();
    const { answer, page, tabId } = await shownQuestion(env);
    const updates = env.fake.windowUpdates.length;
    const other = copy(BYTES);
    const joined = track(joinOf(env, callOf(env, { upload: "u2" }), other));
    await flush();
    assertRejected(
      answer,
      "approval_pending",
      `Another upload_file call for the same files now waits for the user's answer ${pageIn(tabId)}; this call uploaded nothing.`,
    );
    // The older call's wait and its front check are gone; the joiner's wait has no check.
    assert.equal(env.timers.pending(), 1);
    await flush();
    assert.deepEqual(env.fake.windowUpdates.slice(updates), [
      { windowId: env.fake.tabs.get(tabId)?.windowId, drawAttention: true },
    ]);
    // Without bytes, only the held upload id joins.
    assert.throws(() => env.questions.join("s1", callOf(env), undefined), {
      code: "approval_pending",
    });
    const repeated = track(joinOf(env, callOf(env, { upload: "u2" }), undefined));
    await flush();
    assertRejected(joined, "approval_pending");
    page.deliver({ type: "answer", answer: "upload" });
    await flush();
    assert.equal(repeated.state, "resolved");
    assert.equal(repeated.value?.bytes, BYTES);
  });

  it("keeps a joining call waiting when Firefox cannot draw attention to the window", async () => {
    const env = await setup();
    await shownQuestion(env);
    const update = env.fake.browser.windows.update;
    env.fake.browser.windows.update = async () => {
      env.fake.browser.windows.update = update;
      throw new Error("No window");
    };
    const joined = track(joinOf(env, callOf(env, { upload: "u2" }), copy(BYTES)));
    for (let turn = 0; turn < 5; turn += 1) await flush();
    assert.equal(joined.state, "pending");
  });

  it("refuses a call with other bytes, element, tab or files, naming the question", async () => {
    const env = await setup();
    const { answer, tabId } = await shownQuestion(env);
    const pending = `Foxleash is waiting for the user to answer ${ASKING} ${pageIn(tabId)}. Try again after the user has answered.`;
    const cases: [UploadCall, Uint8Array | undefined][] = [
      [callOf(env), new Uint8Array([1, 2, 3, 4, 6])],
      [callOf(env), new Uint8Array([1, 2, 3, 4])],
      [callOf(env, { upload: "u2" }), undefined],
      [callOf(env, { ref: "b6" }), copy(BYTES)],
      [callOf(env, { tabId: tabId }), copy(BYTES)],
      [callOf(env, { files: [A_TXT] }), copy(BYTES)],
      [callOf(env, { files: [...FILES, { name: "c", type: "", size: 0 }] }), copy(BYTES)],
      [callOf(env, { files: [{ ...A_TXT, name: "c.txt" }, B_PNG] }), copy(BYTES)],
      [callOf(env, { files: [{ ...A_TXT, type: "text/html" }, B_PNG] }), copy(BYTES)],
      [
        callOf(env, {
          files: [
            { ...A_TXT, size: 1 },
            { ...B_PNG, size: 4 },
          ],
        }),
        copy(BYTES),
      ],
    ];
    for (const [call, bytes] of cases) {
      assert.throws(
        () => env.questions.join("s1", call, bytes),
        { code: "approval_pending", message: pending },
        JSON.stringify(call),
      );
    }
    assert.equal(answer.state, "pending");
    assert.equal(env.questions.join("s2", callOf(env), copy(BYTES)), undefined);
  });

  it("joins an upload of only empty files, which has empty bytes", async () => {
    const env = await setup();
    const call = callOf(env, { files: [{ name: "empty.txt", type: "", size: 0 }] });
    const { answer, page } = await shownQuestion(env, call, new Uint8Array(0));
    const joined = track(joinOf(env, { ...call, upload: "u2" }, new Uint8Array(0)));
    await flush();
    assertRejected(answer, "approval_pending");
    page.deliver({ type: "answer", answer: "upload" });
    await flush();
    assert.equal(joined.state, "resolved");
    assert.deepEqual(joined.value?.bytes, new Uint8Array(0));
  });

  it("joins a question opened while the call's own tab was created, closing that tab", async () => {
    const env = await setup();
    const release = holdCreates(env.fake);
    const first = track(env.questions.ask("s1", 0, callOf(env), SITE, BYTES));
    const second = track(
      env.questions.ask("s1", 0, callOf(env, { upload: "u2" }), SITE, copy(BYTES)),
    );
    await flush();
    release();
    await flush();
    await flush();
    const tabId = env.questions.openPrompt("s1")?.tabId;
    assert.ok(tabId !== undefined);
    for (let turn = 0; turn < 20; turn += 1) await flush();
    assert.deepEqual(questionTabs(env.fake), [tabId]);
    assertRejected(first, "approval_pending");
    const page = connect(env.fake, tabId);
    page.deliver({ type: "ready" });
    page.deliver({ type: "answer", answer: "upload" });
    await settle(second);
    assert.equal(second.value?.bytes, BYTES);
  });

  it("refuses a different upload opened while the call's own tab was created, closing that tab", async () => {
    const env = await setup();
    const release = holdCreates(env.fake);
    const first = track(env.questions.ask("s1", 0, callOf(env), SITE, BYTES));
    const second = track(env.questions.ask("s1", 0, callOf(env, { ref: "b6" }), SITE, BYTES));
    await flush();
    release();
    await settle(second);
    assertRejected(second, "approval_pending");
    for (let turn = 0; turn < 20; turn += 1) await flush();
    assert.equal(first.state, "pending");
    assert.equal(questionTabs(env.fake).length, 1);
  });
});

describe("an answer given while no call waits", { timeout: 10000 }, () => {
  it("keeps Upload for the next matching call, once, with the question's bytes", async () => {
    const env = await setup();
    const kept = await keptAnswer(env, "upload");
    assert.deepEqual(kept.page.posted.at(-1), { type: "done", answer: "upload", late: true });
    assert.equal(env.questions.openPrompt("s1"), undefined);
    assert.equal(env.questions.anyPageOpen(), false);
    const taken = await joinOf(env, callOf(env, { upload: "u3" }), copy(BYTES));
    assert.deepEqual(taken, { bytes: BYTES, site: SITE });
    assert.equal(taken?.bytes, BYTES);
    assert.equal(env.timers.pending(), 0);
    assert.equal(env.questions.join("s1", callOf(env, { upload: "u4" }), copy(BYTES)), undefined);
  });

  it("gives a kept Upload to a call without bytes only with the held upload id", async () => {
    const env = await setup();
    await keptAnswer(env, "upload");
    assert.equal(env.questions.join("s1", callOf(env, { upload: "u9" }), undefined), undefined);
    await keptAnswer(env, "upload");
    const taken = await joinOf(env, callOf(env), undefined);
    assert.equal(taken?.bytes, BYTES);
  });

  it("drops a kept Upload for a call with other bytes or files", async () => {
    const env = await setup();
    await keptAnswer(env, "upload");
    assert.equal(env.questions.join("s1", callOf(env), new Uint8Array([9, 9, 9, 9, 9])), undefined);
    assert.equal(env.questions.join("s1", callOf(env), copy(BYTES)), undefined);
    await keptAnswer(env, "upload");
    assert.equal(env.questions.join("s1", callOf(env, { ref: "b6" }), copy(BYTES)), undefined);
    assert.equal(env.questions.join("s1", callOf(env), copy(BYTES)), undefined);
    assert.equal(env.timers.pending(), 0);
  });

  it("keeps Don't upload for the next call with the same files, whatever its bytes", async () => {
    const env = await setup();
    const kept = await keptAnswer(env, "no");
    assert.deepEqual(kept.page.posted.at(-1), { type: "done", answer: "no", late: true });
    const refused = track(joinOf(env, callOf(env, { upload: "u3" }), new Uint8Array(5)));
    await flush();
    assertRejected(refused, "upload_refused", REFUSED);
    assert.equal(env.questions.join("s1", callOf(env), copy(BYTES)), undefined);
  });

  it("lets a kept answer lapse after 10 minutes", async () => {
    const env = await setup();
    await keptAnswer(env, "upload");
    env.timers.advance(JOIN_WAIT_MS - 1);
    assert.equal(env.timers.pending(), 1);
    env.timers.advance(1);
    assert.equal(env.questions.join("s1", callOf(env), copy(BYTES)), undefined);
  });

  it("drops a kept answer when a new question opens", async () => {
    const env = await setup();
    await keptAnswer(env, "upload");
    const { answer, page } = await shownQuestion(env, callOf(env, { ref: "b6" }));
    page.deliver({ type: "answer", answer: "no" });
    await flush();
    assertRejected(answer, "upload_refused");
    assert.equal(env.questions.join("s1", callOf(env), copy(BYTES)), undefined);
    assert.equal(env.timers.pending(), 0);
  });
});

describe("one question at a time", { timeout: 10000 }, () => {
  it("opens no upload question beside a site prompt, and no site prompt beside it", async () => {
    const env = await setup();
    const other = env.fake.openTab();
    await env.access.ask("s1", "https://b.example/", other.id, {
      generation: env.access.generation("s1"),
    });
    const created = recordCreates(env.fake);
    await assert.rejects(env.questions.ask("s1", 0, callOf(env), SITE, BYTES), {
      code: "approval_pending",
      message: `Foxleash is waiting for the user to answer whether to allow https://b.example in the tab titled ${JSON.stringify(PROMPT_PAGE_TITLE)} in the user's Firefox window (tab id ${other.id}). Try again after the user has answered.`,
    });
    assert.deepEqual(created, []);
    const s2 = await setup();
    const { tabId } = await openQuestion(s2);
    await assert.rejects(s2.access.check("s1", "https://b.example/"), {
      code: "approval_pending",
      message: `Foxleash is waiting for the user to answer ${ASKING} ${pageIn(tabId)}. Try again after the user has answered.`,
    });
  });

  it("opens no upload question beside a recipe page", async () => {
    const env = await setup();
    const { tabId } = await env.recipes.propose("s1", {
      name: "Receipt",
      description: "Download the latest receipt.",
      sites: ["https://shop.example"],
      steps: "Open the orders.",
    });
    await assert.rejects(env.questions.ask("s1", 0, callOf(env), SITE, BYTES), {
      code: "approval_pending",
      message: `Foxleash is waiting for the user to answer whether to save a recipe ${pageIn(tabId, PROMPT_PAGE_TITLE)}. Try again after the user has answered.`,
    });
  });

  it("says whether a question is open, and which pages may close with the group", async () => {
    const env = await setup();
    assert.equal(env.questions.anyPageOpen(), false);
    const { page, tabId } = await shownQuestion(env);
    const pageUrl = env.fake.tabs.get(tabId)?.url ?? "";
    assert.equal(env.questions.anyPageOpen(), true);
    assert.equal(env.questions.isBlankPage(pageUrl), false);
    assert.equal(
      env.questions.isBlankPage(
        pageUrl.replace(/id=.*/, "id=00000000-0000-0000-0000-000000000000"),
      ),
      true,
    );
    assert.equal(env.questions.isBlankPage(pageUrl.replace("confirm-upload", "run")), false);
    assert.equal(env.questions.isBlankPage("https://a.example/confirm-upload.html"), false);
    page.deliver({ type: "answer", answer: "upload" });
    await flush();
    assert.equal(env.questions.anyPageOpen(), false);
    assert.equal(env.questions.isBlankPage(pageUrl), true);
  });

  it("names no window once the question's tab left its window", async () => {
    const env = await setup();
    const { tabId } = await openQuestion(env);
    env.fake.emitDetached(tabId);
    assert.equal(
      env.questions.openPrompt("s1")?.place,
      `in the tab titled ${JSON.stringify(UPLOAD_PAGE_TITLE)} (tab id ${tabId})`,
    );
  });
});

describe("the upload question page", () => {
  it("carries the title the background names it by", () => {
    const html = readFileSync(new URL("./confirm-upload.html", import.meta.url), "utf8");
    assert.ok(html.includes(`<title>${UPLOAD_PAGE_TITLE}</title>`));
    assert.ok(html.includes(`>${UPLOAD_PAGE_TITLE}</h1>`));
  });
});

describe("sizeText", () => {
  it("writes sizes in bytes, KB and MB, counted in 1024s", () => {
    const cases: [number, string][] = [
      [0, "0 bytes"],
      [1, "1 byte"],
      [2, "2 bytes"],
      [1023, "1023 bytes"],
      [1024, "1 KB"],
      [1536, "1.5 KB"],
      [1100, "1.1 KB"],
      [10188, "9.9 KB"],
      [10189, "10 KB"],
      [10240, "10 KB"],
      [10700, "10 KB"],
      [1048063, "1023 KB"],
      [1048064, "1 MB"],
      [1048575, "1 MB"],
      [1572864, "1.5 MB"],
      [10485760, "10 MB"],
    ];
    for (const [bytes, text] of cases) assert.equal(sizeText(bytes), text, String(bytes));
  });
});

async function setup(notices?: { show(question: Question): void; clear(tabId: number): void }) {
  const fake = createFakeBrowser();
  const timers = createFakeTimers();
  const groups = createSessionGroups(
    fake.browser,
    undefined,
    (url) => recipes.isBlankPage(url) || questions.isBlankPage(url),
  );
  const access = createSiteAccess({
    browser: fake.browser,
    groups,
    sessions: new Map(),
    timers,
    otherPrompt: (session) => recipes.openPrompt(session) ?? questions.openPrompt(session),
  });
  const recipes: RecipePrompts = createRecipePrompts({
    browser: fake.browser,
    groups,
    access,
    timers,
    otherPrompt: (session) => questions.openPrompt(session),
  });
  const questions: UploadQuestions = createUploadQuestions({
    browser: fake.browser,
    groups,
    access,
    timers,
    ...(notices === undefined ? {} : { notices }),
    otherPrompt: (session) => recipes.openPrompt(session),
  });
  // Keeps the window open, so a group of only blank tabs can close.
  fake.openTab({ url: "https://user.example/" });
  const agent = fake.openTab({ url: `${SITE}/form`, title: "Send a file" });
  await groups.ensureGroup("s1", agent);
  return { fake, timers, groups, access, recipes, questions, agent };
}

type Env = Awaited<ReturnType<typeof setup>>;

function callOf(env: Env, change: Partial<UploadCall> = {}): UploadCall {
  return { upload: "u1", tabId: env.agent.id, ref: "b5", files: FILES, ...change };
}

function copy(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes);
}

/** `join`, which must find something to join or take. */
function joinOf(env: Env, call: UploadCall, bytes: Uint8Array | undefined): Promise<UploadAnswer> {
  const joined = env.questions.join("s1", call, bytes);
  assert.ok(joined !== undefined);
  return joined;
}

/** Asks in session s1 and waits until the question is recorded and its tab selected. */
async function openQuestion(
  env: Env,
  call = callOf(env),
  bytes = BYTES,
): Promise<{ answer: Tracked<UploadAnswer>; tabId: number }> {
  const answer = track(env.questions.ask("s1", env.access.generation("s1"), call, SITE, bytes));
  const tabId = await questionTab(env);
  for (let turn = 0; turn < 50; turn += 1) {
    if (env.fake.tabs.get(tabId)?.active === true) {
      await flush();
      return { answer, tabId };
    }
    await flush();
  }
  assert.fail("the question's tab was never selected");
}

/** The tab of session s1's question, once it is recorded. */
async function questionTab(env: Env): Promise<number> {
  for (let turn = 0; turn < 50; turn += 1) {
    const question = env.questions.openPrompt("s1");
    if (question !== undefined) return question.tabId;
    await flush();
  }
  assert.fail("no upload question");
}

/** Opens the question and connects its page, which has been shown the question. */
async function shownQuestion(
  env: Env,
  call = callOf(env),
  bytes = BYTES,
): Promise<{ answer: Tracked<UploadAnswer>; tabId: number; page: FakePort }> {
  const { answer, tabId } = await openQuestion(env, call, bytes);
  const page = connect(env.fake, tabId);
  page.deliver({ type: "ready" });
  assert.equal(fieldsOf(page.posted[0]).type, "ask");
  return { answer, tabId, page };
}

/** A question answered with `given` after its only call's wait ended. */
async function keptAnswer(
  env: Env,
  given: "upload" | "no",
): Promise<{ call: UploadCall; page: FakePort }> {
  const call = callOf(env);
  const { answer, page } = await shownQuestion(env, call);
  env.timers.advance(APPROVAL_WAIT_MS);
  await flush();
  assertRejected(answer, "approval_timeout");
  page.deliver({ type: "answer", answer: given });
  await flush();
  return { call, page };
}

/** The page in `tabId` connecting from the URL that tab shows. */
function connect(fake: FakeBrowser, tabId: number): FakePort {
  return connectAs(fake, {
    id: FAKE_EXTENSION_ID,
    url: fake.tabs.get(tabId)?.url ?? "",
    tab: { id: tabId },
  });
}

function connectAs(fake: FakeBrowser, sender: MessageSender): FakePort {
  return fake.connectPage("upload", sender);
}

function questionTabs(fake: FakeBrowser): number[] {
  return [...fake.tabs.values()]
    .filter(({ url }) => url.includes("confirm-upload.html"))
    .map(({ id }) => id);
}

function recordNotices() {
  const shown: Question[] = [];
  const cleared: number[] = [];
  return {
    notices: {
      show: (question: Question) => {
        shown.push(question);
      },
      clear: (tabId: number) => {
        cleared.push(tabId);
      },
    },
    shown,
    cleared,
  };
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

/** Holds every `tabs.update` until the returned release runs. */
function holdUpdates(fake: FakeBrowser): () => void {
  const held = Promise.withResolvers<void>();
  const update = fake.browser.tabs.update;
  fake.browser.tabs.update = async (tabId, properties) => {
    await held.promise;
    return update(tabId, properties);
  };
  return () => {
    fake.browser.tabs.update = update;
    held.resolve();
  };
}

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

async function settle(tracked: Tracked<unknown>): Promise<void> {
  for (let turn = 0; turn < 50 && tracked.state === "pending"; turn += 1) await flush();
}

/** Checks the rejection's code and its data (none unless given), and its message when given. */
function assertRejected(
  tracked: Tracked<unknown>,
  code: string,
  message?: string,
  data?: ResponseErrorData,
): void {
  assert.equal(tracked.state, "rejected");
  assert.ok(tracked.error instanceof ToolError);
  assert.equal(tracked.error.code, code);
  assert.deepEqual(tracked.error.data, data);
  if (message !== undefined) assert.equal(tracked.error.message, message);
}

function fieldsOf(message: unknown): Record<string, unknown> {
  return typeof message === "object" && message !== null ? { ...message } : {};
}

function questionClosed(tabId: number): string {
  return `The question whether to upload these files, in tab ${tabId}, closed without an answer, so no file reached the page.`;
}

/** Where a question is: its tab's title, in the user's window, and its tab id. */
function pageIn(tabId: number | undefined, title = UPLOAD_PAGE_TITLE): string {
  return `in the tab titled ${JSON.stringify(title)} in the user's Firefox window (tab id ${tabId})`;
}
