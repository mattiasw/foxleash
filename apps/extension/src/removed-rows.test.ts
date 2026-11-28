import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { createFakeTimers, flush } from "./fake-browser.ts";
import type { RemovalCause } from "./file-guard.ts";
import type { RemovedRow } from "./removed-files.ts";
import {
  ANNOUNCE_INTERVAL_MS,
  announcementOf,
  fromParts,
  MAX_ROWS,
  mergeRows,
  moreText,
  nameParts,
  POLL_MS,
  rowOf,
  stepsOf,
  tabParts,
  watchRemoved,
  whyText,
} from "./removed-rows.ts";

const CAUSES: RemovalCause[] = ["kept_load", "load_flood", "built_file", "document_flood"];
const CLOSE = "Close that tab, wait a few seconds, then download the file again.";
const WAIT = "Wait a few seconds, then download the file again.";
const MOVE =
  "Or move that tab out of the agent's tab group, wait a few seconds, then download the file again.";
const OWN_TAB =
  "Or open this site in a tab of your own, outside the agent's tab groups, and download the file there.";
const ALLOW =
  "If you trust this site and want the agent to use it, ask the agent to open it, and allow it when Foxleash asks you.";

describe("watchRemoved", { timeout: 10000 }, () => {
  it("asks at once and every POLL_MS, also while the page is hidden", (t) => {
    const { requests, timers } = setup(t, false);
    assert.deepEqual(
      requests.map((request) => request.message),
      [{ type: "removed_files" }],
    );
    timers.advance(POLL_MS - 1);
    assert.equal(requests.length, 1);
    timers.advance(1);
    timers.advance(POLL_MS);
    assert.equal(requests.length, 3);
  });

  it("asks at once when the page is shown, and not when it is hidden", (t) => {
    const { requests, show } = setup(t, false);
    show(false);
    assert.equal(requests.length, 1);
    show(true);
    assert.equal(requests.length, 2);
  });

  it("keeps polling when a request never settles or fails", async (t) => {
    const { requests, timers, warnings } = setup(t);
    timers.advance(POLL_MS);
    requests[1]?.reject(new Error("no background"));
    await flush();
    timers.advance(POLL_MS);
    assert.equal(requests.length, 3);
    assert.deepEqual(warnings(), [
      { event: "removed_files_failed", error: "Error: no background" },
    ]);
  });

  it("shows the rows of the first reply without announcing them", async (t) => {
    const { requests, rendered, announced } = setup(t);
    await answer(requests, 0, [row({ id: 1, at: 1 }), row({ id: 2, at: 2 })], 2);
    assert.deepEqual(rendered.at(-1), { ids: [2, 1], total: 2 });
    assert.deepEqual(announced, []);
  });

  it("keeps a row fetched while hidden when a restarted background answers with none, and adds a later one", async (t) => {
    const { requests, timers, rendered, announced } = setup(t, false);
    await answer(requests, 0, [row({ id: 1, at: 1 })], 1);
    timers.advance(POLL_MS);
    await answer(requests, 1, [], 0);
    assert.deepEqual(rendered.at(-1), { ids: [1], total: 0 });
    timers.advance(POLL_MS);
    await answer(requests, 2, [row({ id: 1, at: 50 })], 1);
    // Firefox gave the id again: a new download.
    assert.deepEqual(rendered.at(-1), { ids: [1, 1], total: 1 });
    assert.deepEqual(announced, ["Foxleash removed file-1.csv."]);
  });

  it("applies only the latest reply", async (t) => {
    const { requests, timers, rendered } = setup(t);
    timers.advance(POLL_MS);
    await answer(requests, 1, [row({ id: 2, at: 2 })], 2);
    await answer(requests, 0, [row({ id: 1, at: 1 })], 1);
    assert.deepEqual(rendered, [{ ids: [2], total: 2 }]);
  });

  it("ignores and logs a reply it cannot read, and drops a row it cannot read", async (t) => {
    const { requests, timers, rendered, announced, warnings } = setup(t);
    for (const [index, reply] of [
      undefined,
      { removals: [] },
      { removals: {}, total: 1 },
      { total: 1 },
    ].entries()) {
      if (index > 0) timers.advance(POLL_MS);
      requests[index]?.resolve(reply);
      await flush();
    }
    assert.deepEqual(rendered, []);
    assert.equal(warnings().length, 4);
    timers.advance(POLL_MS);
    await answer(requests, 4, [{ ...row({ id: 1 }), cause: "other" }, row({ id: 2 })], 2);
    assert.deepEqual(rendered, [{ ids: [2], total: 2 }]);
    // The first reply read.
    assert.deepEqual(announced, []);
  });

  it("announces the first added rows at once and those within ANNOUNCE_INTERVAL_MS together after it", async (t) => {
    const { requests, timers, announced } = setup(t);
    await answer(requests, 0, [], 0);
    timers.advance(POLL_MS);
    await answer(requests, 1, [row({ id: 1, at: 1, file: "a.csv" })], 1);
    assert.deepEqual(announced, ["Foxleash removed a.csv."]);
    timers.advance(POLL_MS);
    await answer(requests, 2, [row({ id: 2, at: 2 })], 2);
    timers.advance(POLL_MS);
    await answer(requests, 3, [row({ id: 3, at: 3 }), row({ id: 4, at: 4, file: "" })], 4);
    // The first announcement came at POLL_MS, the last rows at 3 * POLL_MS.
    timers.advance(ANNOUNCE_INTERVAL_MS - 2 * POLL_MS - 1);
    assert.equal(announced.length, 1);
    timers.advance(1);
    assert.deepEqual(announced, ["Foxleash removed a.csv.", "Foxleash removed 3 more downloads."]);
    // Nothing waits: the next one is announced at once once the interval passed.
    timers.advance(ANNOUNCE_INTERVAL_MS);
    await answer(requests, requests.length - 1, [row({ id: 5, at: 5, file: "" })], 5);
    assert.deepEqual(announced.at(-1), "Foxleash removed a download with no name.");
    assert.equal(announced.length, 3);
  });
});

describe("rowOf", () => {
  it("takes a row as the background sends it, field by field", () => {
    for (const tab of [{ title: "T", site: "https://a.example" }, { gone: true }] as const) {
      const sent = { ...row({ id: 3 }), tab };
      assert.deepEqual(rowOf({ ...sent, extra: "dropped" }), sent);
    }
  });

  it("refuses a row with any field missing or of the wrong kind", () => {
    const good = row({ id: 3 });
    for (const bad of [
      null,
      "row",
      { ...good, id: "3" },
      { ...good, id: Number.NaN },
      { ...good, at: Number.POSITIVE_INFINITY },
      { ...good, at: 9e15 },
      { ...good, file: 1 },
      { ...good, site: undefined },
      { ...good, cause: "kept" },
      { ...good, tied: "false" },
      { ...good, blocked: 0 },
      { ...good, tab: null },
      { ...good, tab: { title: "T" } },
      { ...good, tab: { site: "https://a.example" } },
      { ...good, tab: { gone: "yes" } },
    ]) {
      assert.equal(rowOf(bad), undefined, JSON.stringify(bad));
    }
  });
});

describe("mergeRows", () => {
  it("adds the rows not shown, newest first by time and then by id, and keeps the shown ones", () => {
    const shown = [row({ id: 2, at: 20 }), row({ id: 1, at: 10 })];
    const { rows, added } = mergeRows(shown, [
      row({ id: 3, at: 20 }),
      row({ id: 1, at: 10 }),
      row({ id: 4, at: 5 }),
      row({ id: 4, at: 5 }),
    ]);
    assert.deepEqual(
      rows.map(({ id, at }) => [id, at]),
      [
        [3, 20],
        [2, 20],
        [1, 10],
        [4, 5],
      ],
    );
    assert.deepEqual(
      added.map(({ id }) => id),
      [3, 4],
    );
    assert.equal(rows[2], shown[1]);
  });

  it("keeps MAX_ROWS rows, and does not count one it drops as added", () => {
    const shown = Array.from({ length: MAX_ROWS }, (_, index) => row({ id: index + 10, at: 100 }));
    const { rows, added } = mergeRows(shown, [row({ id: 1, at: 1 }), row({ id: 2, at: 200 })]);
    assert.equal(rows.length, MAX_ROWS);
    assert.equal(rows[0]?.id, 2);
    assert.deepEqual(
      added.map(({ id }) => id),
      [2],
    );
  });
});

describe("the sentences of a row", () => {
  it("say why for each cause, each its own", () => {
    const texts = CAUSES.map((cause) => whyText(row({ cause })));
    assert.equal(new Set(texts).size, CAUSES.length);
    assert.match(whyText(row({ cause: "kept_load" })), /started loading this address/);
    assert.match(whyText(row({ cause: "load_flood" })), /more than 200 loads/);
    assert.match(whyText(row({ cause: "built_file" })), /built this file itself/);
    assert.match(whyText(row({ cause: "document_flood" })), /more than 200 sites within a minute/);
  });

  it("name the file, or say it has none, and its site and time", () => {
    assert.deepEqual(nameParts(row({ file: "a.csv" })), [{ isolate: "a.csv" }]);
    assert.deepEqual(nameParts(row({ file: "" })), ["A download with no name"]);
    assert.deepEqual(fromParts(row({ at: 7 })), [
      "From ",
      "https://b.example",
      ", removed at ",
      { time: 7 },
      ".",
    ]);
  });

  it("name the matched tab by its title and site, by its site alone, or as closed", () => {
    assert.deepEqual(tabParts(row({ tab: { title: "Reports", site: "https://a.example" } })), [
      "The agent's tab: ",
      { isolate: "Reports" },
      " (https://a.example).",
    ]);
    assert.deepEqual(tabParts(row({ tab: { title: "", site: "https://a.example" } })), [
      "The agent's tab, on https://a.example.",
    ]);
    assert.deepEqual(tabParts(row({ tab: { gone: true } })), ["That agent's tab is closed now."]);
  });

  it("give only the steps that work for the cause, the tab and the site", () => {
    const open = { title: "T", site: "https://a.example" };
    const gone = { gone: true } as const;
    for (const [fields, steps] of [
      [{ cause: "kept_load", tab: open }, [CLOSE, MOVE, ALLOW]],
      [{ cause: "kept_load", tab: open, tied: true }, [CLOSE, ALLOW]],
      [{ cause: "kept_load", tab: gone, blocked: true }, [WAIT]],
      [{ cause: "load_flood", tab: open }, [CLOSE, MOVE]],
      [{ cause: "load_flood", tab: gone }, [WAIT]],
      [{ cause: "built_file", tab: open }, [CLOSE, MOVE, OWN_TAB, ALLOW]],
      [{ cause: "built_file", tab: open, tied: true, blocked: true }, [CLOSE, OWN_TAB]],
      [{ cause: "built_file", tab: gone }, [WAIT, OWN_TAB, ALLOW]],
      [{ cause: "document_flood", tab: open }, [CLOSE, MOVE, OWN_TAB]],
      [{ cause: "document_flood", tab: gone, tied: true }, [WAIT, OWN_TAB]],
    ] as const) {
      assert.deepEqual(stepsOf(row(fields)), steps, JSON.stringify(fields));
    }
  });

  it("use no em dash", () => {
    const texts = [
      ...CAUSES.flatMap((cause) =>
        [false, true].flatMap((tied) => [
          whyText(row({ cause, tied })),
          ...stepsOf(row({ cause, tied })),
          ...stepsOf(row({ cause, tied, tab: { gone: true } })),
        ]),
      ),
      ...tabParts(row({ tab: { gone: true } })),
      announcementOf([row({}), row({})]),
      announcementOf([row({ file: "" })]),
      moreText(60, MAX_ROWS) ?? "",
    ].map(String);
    for (const text of texts) assert.equal(text.includes("\u2014"), false, text);
  });

  it("say that the page lists only the newest rows when the background counted more", () => {
    assert.equal(moreText(MAX_ROWS, MAX_ROWS), undefined);
    assert.equal(moreText(3, 7), undefined);
    assert.equal(
      moreText(MAX_ROWS + 1, MAX_ROWS),
      `Foxleash removed ${MAX_ROWS + 1} downloads since it last started. This page lists the newest ${MAX_ROWS}.`,
    );
  });
});

interface Request {
  message: unknown;
  resolve: (reply: unknown) => void;
  reject: (error: unknown) => void;
}

function row(fields: Partial<RemovedRow>): RemovedRow {
  const id = fields.id ?? 1;
  return {
    id,
    at: 1,
    file: `file-${id}.csv`,
    site: "https://b.example",
    cause: "built_file",
    tied: false,
    blocked: false,
    tab: { title: "Agent page", site: "https://b.example" },
    ...fields,
  };
}

function setup(t: TestContext, visible = true) {
  const warn = t.mock.method(console, "warn", () => {});
  const timers = createFakeTimers();
  const requests: Request[] = [];
  const visibilityListeners: (() => void)[] = [];
  const page = {
    visibilityState: visible ? "visible" : "hidden",
    addEventListener: (_type: "visibilitychange", listener: () => void) => {
      visibilityListeners.push(listener);
    },
  };
  const browser = {
    runtime: {
      sendMessage: (message: unknown) =>
        new Promise<unknown>((resolve, reject) => {
          requests.push({ message, resolve, reject });
        }),
    },
  };
  const rendered: { ids: number[]; total: number }[] = [];
  const announced: string[] = [];
  watchRemoved({
    browser,
    page,
    timers,
    render: (rows, total) => rendered.push({ ids: rows.map((each) => each.id), total }),
    announce: (text) => announced.push(text),
  });

  function show(shown: boolean): void {
    page.visibilityState = shown ? "visible" : "hidden";
    for (const listener of visibilityListeners) listener();
  }

  function warnings(): unknown[] {
    return warn.mock.calls.map((call) => JSON.parse(String(call.arguments[0])));
  }

  return { requests, timers, rendered, announced, show, warnings };
}

async function answer(
  requests: Request[],
  index: number,
  removals: unknown[],
  total: number,
): Promise<void> {
  const request = requests[index];
  assert.ok(request !== undefined, `no request ${index}`);
  request.resolve({ removals, total });
  await flush();
}
