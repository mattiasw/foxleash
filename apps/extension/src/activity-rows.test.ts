import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import {
  ACTIVITY_KEY,
  type ActivityEntry,
  type ActivityRow,
  announcementOf,
  entriesOf,
  jsonText,
  MAX_ACTIVITY_ENTRIES,
  rowsOf,
  rowText,
  sessionFilter,
  shownEntries,
  watchActivity,
} from "./activity-rows.ts";
import { createFakeBrowser, createFakeTimers, flush } from "./fake-browser.ts";
import { ANNOUNCE_INTERVAL_MS } from "./removed-rows.ts";

const CALL: ActivityEntry = {
  time: 1_000,
  session: 3,
  kind: "call",
  tool: "click",
  tab: 12,
  address: "https://a.example/form",
  outcome: "done",
  description: 'clicked button "Send"',
};

describe("entriesOf", () => {
  it("keeps well-formed entries, built anew with only their own fields", () => {
    const answer = {
      time: 2,
      session: 1,
      kind: "answer",
      site: "https://a.example",
      answer: "always",
    };
    const stop = { time: 3, session: 1, kind: "stop", extra: "dropped" };
    const refused = {
      time: 4,
      session: 1,
      kind: "call",
      tool: "navigate",
      tab: 0,
      outcome: "refused",
      code: "site_refused",
      reason: "you did not allow the site",
      description: "opened an address",
    };
    const kept = entriesOf([CALL, answer, stop, refused]);
    assert.deepEqual(kept, [CALL, answer, { time: 3, session: 1, kind: "stop" }, refused]);
    assert.notEqual(kept[0], CALL);
    assert.deepEqual(
      entriesOf([
        { time: 0, session: 1, kind: "start" },
        { time: 0, session: 1, kind: "end" },
      ]),
      [
        { time: 0, session: 1, kind: "start" },
        { time: 0, session: 1, kind: "end" },
      ],
    );
  });

  it("drops each malformed entry alone, and reads no non-array", () => {
    const start = { time: 1, session: 1, kind: "start" };
    const malformed: unknown[] = [
      undefined,
      null,
      "start",
      [start],
      { ...start, time: "1" },
      { ...start, time: Number.NaN },
      { ...start, time: Number.POSITIVE_INFINITY },
      { ...start, time: 8.64e15 + 1 },
      { ...start, session: 0 },
      { ...start, session: -1 },
      { ...start, session: 1.5 },
      { ...start, session: "1" },
      { ...start, session: 2 ** 53 },
      { ...start, kind: "begin" },
      { time: 1, session: 1 },
      Object.create(start),
      { ...CALL, tool: "javascript" },
      { ...CALL, tool: 1 },
      { ...CALL, tab: -1 },
      { ...CALL, tab: "12" },
      { ...CALL, address: 1 },
      { ...CALL, address: "a".repeat(502) },
      { ...CALL, outcome: "ok" },
      { ...CALL, code: "Bad code" },
      { ...CALL, code: 1 },
      { ...CALL, reason: "r".repeat(501) },
      { ...CALL, reason: 1 },
      { ...CALL, description: "d".repeat(501) },
      { ...CALL, description: undefined },
      { time: 1, session: 1, kind: "answer", site: "https://a.example/", answer: "once" },
      { time: 1, session: 1, kind: "answer", site: "ftp://a.example", answer: "once" },
      { time: 1, session: 1, kind: "answer", site: 1, answer: "once" },
      { time: 1, session: 1, kind: "answer", site: "https://a.example", answer: "maybe" },
    ];
    for (const value of malformed) {
      assert.deepEqual(entriesOf([value, start]), [start], JSON.stringify(value));
    }
    const edges = [
      { ...CALL, address: "a".repeat(501), reason: "r".repeat(500), description: "d".repeat(500) },
      { ...CALL, code: `a${"b".repeat(63)}` },
    ];
    assert.deepEqual(entriesOf(edges), edges);
    assert.deepEqual(entriesOf({ 0: start, length: 1 }), []);
    assert.deepEqual(entriesOf(undefined), []);
    // biome-ignore lint/suspicious/noSparseArray: a hole as a stored array can hold one
    assert.deepEqual(entriesOf([, start]), [start]);
  });

  it("keeps the newest 2,000", () => {
    const many = Array.from({ length: MAX_ACTIVITY_ENTRIES + 5 }, (_, index) => ({
      time: index,
      session: 1,
      kind: "start",
    }));
    const kept = entriesOf(many);
    assert.equal(kept.length, MAX_ACTIVITY_ENTRIES);
    assert.equal(kept[0]?.time, 5);
  });
});

describe("sessionFilter", () => {
  it("reads a positive session number from the query, and nothing else", () => {
    assert.equal(sessionFilter("?session=3"), 3);
    assert.equal(sessionFilter("?x=1&session=999999"), 999_999);
    for (const search of [
      "?session=0",
      "?session=03",
      "?session=-1",
      "?session=3x",
      "?session=1000000",
      "?session=",
      "",
      "?other=3",
    ]) {
      assert.equal(sessionFilter(search), undefined, search);
    }
  });
});

describe("shownEntries", () => {
  const entries: ActivityEntry[] = [
    { time: 1, session: 1, kind: "start" },
    { time: 2, session: 1, kind: "end" },
    { time: 3, session: 2, kind: "stop" },
    { time: 4, session: 1, kind: "start" },
    { time: 5, session: 2, kind: "end" },
    { time: 6, session: 1, kind: "end" },
  ];

  it("shows every entry with no filter, and a number's from its newest start with one", () => {
    assert.deepEqual(shownEntries(entries, undefined), entries);
    assert.notEqual(shownEntries(entries, undefined), entries);
    assert.deepEqual(
      shownEntries(entries, 1).map((entry) => entry.time),
      [4, 6],
    );
    assert.deepEqual(
      shownEntries(entries, 2).map((entry) => entry.time),
      [3, 5],
    );
    assert.deepEqual(shownEntries(entries, 7), []);
  });
});

describe("rowsOf", () => {
  it("lists rows newest first, with keys that stay as entries come and go", () => {
    const first: ActivityEntry = { time: 1, session: 1, kind: "start" };
    const same: ActivityEntry = { time: 1, session: 1, kind: "start" };
    const later: ActivityEntry = { time: 2, session: 1, kind: "end" };
    const rows = rowsOf([first, same]);
    assert.deepEqual(rows, [
      { key: `1/${JSON.stringify(same)}`, time: 1, text: "Session 1 started" },
      { key: `0/${JSON.stringify(first)}`, time: 1, text: "Session 1 started" },
    ]);
    const more = rowsOf([first, same, later]);
    assert.deepEqual(
      more.map((row) => row.key),
      [`0/${JSON.stringify(later)}`, ...rows.map((row) => row.key)],
    );
    const dropped = rowsOf([{ time: 0, session: 1, kind: "stop" }, later]);
    assert.equal(rowsOf([later])[0]?.key, dropped[0]?.key);
  });
});

describe("rowText", () => {
  it("says each kind of entry in one sentence", () => {
    const cases: [ActivityEntry, string][] = [
      [CALL, 'Session 3: click on https://a.example/form, tab 12: done, clicked button "Send"'],
      [
        {
          time: 1,
          session: 3,
          kind: "call",
          tool: "navigate",
          tab: 12,
          outcome: "refused",
          code: "site_refused",
          reason: "you did not allow the site",
          description: "opened an address",
        },
        "Session 3: navigate, tab 12: refused (you did not allow the site), opened an address",
      ],
      [
        {
          time: 1,
          session: 3,
          kind: "call",
          tool: "navigate",
          outcome: "refused",
          code: "site_refused",
          description: "opened an address",
        },
        "Session 3: navigate: refused (site_refused), opened an address",
      ],
      [
        {
          time: 1,
          session: 3,
          kind: "call",
          tool: "tabs_list",
          outcome: "refused",
          description: "x",
        },
        "Session 3: tabs_list: refused (no reason given), x",
      ],
      [
        {
          time: 1,
          session: 3,
          kind: "call",
          tool: "type",
          tab: 12,
          address: "https://a.example/",
          outcome: "error",
          code: "page_timeout",
          description: 'typed 12 characters into textbox "Search"',
        },
        'Session 3: type on https://a.example/, tab 12: error page_timeout, typed 12 characters into textbox "Search"',
      ],
      [
        {
          time: 1,
          session: 3,
          kind: "call",
          tool: "tabs_list",
          outcome: "error",
          description: "x",
        },
        "Session 3: tabs_list: error, x",
      ],
      [{ time: 1, session: 3, kind: "start" }, "Session 3 started"],
      [{ time: 1, session: 3, kind: "end" }, "Session 3 ended"],
      [{ time: 1, session: 3, kind: "stop" }, "You stopped session 3"],
      [
        { time: 1, session: 3, kind: "answer", site: "https://a.example", answer: "once" },
        "You allowed https://a.example for session 3",
      ],
      [
        { time: 1, session: 3, kind: "answer", site: "https://a.example", answer: "always" },
        "You allowed https://a.example always (session 3)",
      ],
      [
        { time: 1, session: 3, kind: "answer", site: "https://a.example", answer: "no" },
        "You refused https://a.example for session 3",
      ],
      [
        { time: 1, session: 3, kind: "answer", site: "https://a.example", answer: "closed" },
        "You closed the question about https://a.example without an answer (session 3)",
      ],
    ];
    for (const [entry, text] of cases) assert.equal(rowText(entry), text);
  });
});

describe("jsonText", () => {
  it("writes the entries oldest first, indented, with a final newline", () => {
    const start: ActivityEntry = { time: 1, session: 3, kind: "start" };
    assert.equal(
      jsonText([start, CALL]),
      `[
  {
    "time": 1,
    "session": 3,
    "kind": "start"
  },
  {
    "time": 1000,
    "session": 3,
    "kind": "call",
    "tool": "click",
    "tab": 12,
    "address": "https://a.example/form",
    "outcome": "done",
    "description": "clicked button \\"Send\\""
  }
]
`,
    );
    assert.equal(jsonText([]), "[]\n");
  });
});

describe("announcementOf", () => {
  it("counts the new entries", () => {
    assert.equal(announcementOf(1), "1 new entry");
    assert.equal(announcementOf(3), "3 new entries");
  });
});

describe("watchActivity", () => {
  const start = (time: number, session = 1): ActivityEntry => ({ time, session, kind: "start" });

  it("renders the stored log at load without announcing it", async (t) => {
    const { renders, announced } = await watch(t, [start(1), start(2, 2)]);
    assert.deepEqual(renders(), [[2, 1]]);
    assert.deepEqual(announced, []);
  });

  it("renders each change and announces new rows at most once an interval", async (t) => {
    const { fake, timers, renders, announced, shown } = await watch(t, [start(1)]);
    await fake.browser.storage.session.set({ [ACTIVITY_KEY]: [start(1), start(2)] });
    assert.deepEqual(announced, ["1 new entry"]);
    await fake.browser.storage.session.set({ [ACTIVITY_KEY]: [start(1), start(2), start(3)] });
    await fake.browser.storage.session.set({
      [ACTIVITY_KEY]: [start(1), start(2), start(3), start(4)],
    });
    assert.deepEqual(announced, ["1 new entry"]);
    timers.advance(ANNOUNCE_INTERVAL_MS - 1);
    assert.deepEqual(announced, ["1 new entry"]);
    timers.advance(1);
    assert.deepEqual(announced, ["1 new entry", "2 new entries"]);
    timers.advance(ANNOUNCE_INTERVAL_MS);
    assert.equal(announced.length, 2);
    await fake.browser.storage.session.set({ [ACTIVITY_KEY]: [start(4)] });
    timers.advance(ANNOUNCE_INTERVAL_MS);
    assert.equal(announced.length, 2);
    await fake.browser.storage.session.set({ [ACTIVITY_KEY]: [start(4), start(5)] });
    assert.deepEqual(announced, ["1 new entry", "2 new entries", "1 new entry"]);
    assert.deepEqual(renders().at(-1), [5, 4]);
    assert.deepEqual(shown().at(-1), [start(4), start(5)]);
  });

  it("ignores other keys and areas, and renders an empty log when the key is removed", async (t) => {
    const { fake, renders } = await watch(t, [start(1)]);
    await fake.browser.storage.session.set({ other: [start(2)] });
    await fake.browser.storage.local.set({ [ACTIVITY_KEY]: [start(3)] });
    assert.equal(renders().length, 1);
    await fake.browser.storage.session.remove(ACTIVITY_KEY);
    assert.deepEqual(renders(), [[1], []]);
  });

  it("shows only the filtered session", async (t) => {
    const { renders } = await watch(t, [start(1), start(2, 2), start(3)], 1);
    assert.deepEqual(renders(), [[3]]);
  });

  it("lets a change that arrives before the first read win over it", async (t) => {
    const fake = createFakeBrowser();
    await fake.browser.storage.session.set({ [ACTIVITY_KEY]: [start(1)] });
    const held = Promise.withResolvers<void>();
    const get = fake.browser.storage.session.get;
    fake.browser.storage.session.get = async (keys) => {
      await held.promise;
      return get(keys);
    };
    const { renders } = await watch(t, undefined, undefined, fake);
    await fake.browser.storage.session.set({ [ACTIVITY_KEY]: [start(1), start(2)] });
    held.resolve();
    await flush();
    assert.deepEqual(renders(), [[2, 1]]);
  });

  it("warns about a failed read and renders an empty log", async (t) => {
    const fake = createFakeBrowser();
    fake.browser.storage.session.get = async () => {
      throw new Error("Unreadable");
    };
    const { renders, warnings } = await watch(t, undefined, undefined, fake);
    assert.deepEqual(renders(), [[]]);
    assert.deepEqual(warnings(), [{ event: "activity_read_failed", error: "Error: Unreadable" }]);
  });

  it("keeps a failed read's empty render behind a change that came first", async (t) => {
    const fake = createFakeBrowser();
    const held = Promise.withResolvers<void>();
    fake.browser.storage.session.get = async () => {
      await held.promise;
      throw new Error("Unreadable");
    };
    const { renders } = await watch(t, undefined, undefined, fake);
    await fake.browser.storage.session.set({ [ACTIVITY_KEY]: [start(1)] });
    held.resolve();
    await flush();
    assert.deepEqual(renders(), [[1]]);
  });
});

/** Watches the log, stored first when `stored` is given; `renders` lists each render's times. */
async function watch(
  t: TestContext,
  stored?: ActivityEntry[],
  filter?: number,
  fake = createFakeBrowser(),
) {
  const warn = t.mock.method(console, "warn", () => {});
  if (stored !== undefined) await fake.browser.storage.session.set({ [ACTIVITY_KEY]: stored });
  const timers = createFakeTimers();
  const rendered: (readonly ActivityRow[])[] = [];
  const shownEntries: (readonly ActivityEntry[])[] = [];
  const announced: string[] = [];
  watchActivity({
    browser: fake.browser,
    timers,
    filter,
    render: (rows, shown) => {
      rendered.push(rows);
      shownEntries.push(shown);
    },
    announce: (text) => announced.push(text),
  });
  await flush();
  return {
    fake,
    timers,
    announced,
    renders: () => rendered.map((rows) => rows.map((row) => row.time)),
    shown: () => shownEntries,
    warnings: () => warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0]))),
  };
}
