import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aimsWithoutRef,
  type FoundLines,
  fillChars,
  foundLinesOf,
  loadLeftOf,
  MAX_TAB_URL,
  onlySpaces,
  PAGE_VIEW_MAX_CHARS,
  pageViewOf,
  READ_PAGE_MAX_CHARS,
  READ_PAGE_MAX_MATCHES,
} from "./methods.ts";

describe("fillChars", () => {
  it("counts nothing for a checkbox's or radio's state", () => {
    assert.equal(fillChars([{ value: true }, { value: false }]), 0);
  });

  it("counts a string's length, and an empty string as one", () => {
    assert.equal(fillChars([{ value: "abc" }]), 3);
    assert.equal(fillChars([{ value: "" }]), 1);
  });

  it("counts each entry of a list the same way", () => {
    assert.equal(fillChars([{ value: ["ab", "", "cde"] }]), 6);
    assert.equal(fillChars([{ value: [] }]), 0);
  });

  it("adds up a mixed request", () => {
    assert.equal(
      fillChars([{ value: "hello" }, { value: true }, { value: ["a", ""] }, { value: "" }]),
      8,
    );
  });

  it("counts a string by its UTF-16 units", () => {
    assert.equal(fillChars([{ value: "\u{1F600}" }]), 2);
  });
});

describe("onlySpaces", () => {
  it("is true for empty text and text of only whitespace, NEL included", () => {
    for (const text of ["", " ", "\n\t", "\u0085", "\u00a0", "\u2028", " \u0085 "]) {
      assert.equal(onlySpaces(text), true, JSON.stringify(text));
    }
  });

  it("is false for text with anything else in it", () => {
    for (const text of ["a", " a ", "\u0085a", "a\n"]) {
      assert.equal(onlySpaces(text), false, JSON.stringify(text));
    }
  });
});

describe("foundLinesOf", () => {
  const many = Array.from({ length: 25 }, (_, index) => `link "${index}"`).join("\n");

  it("accepts consistent counts as a fresh object without other keys", () => {
    assert.deepEqual(foundLinesOf({ shown: 0, matches: 0, searched: 0 }, "", false), {
      shown: 0,
      matches: 0,
      searched: 0,
    });
    const given = { shown: 20, matches: 970, searched: 4001, extra: "page text" };
    const found = foundLinesOf(given, many, false);
    assert.deepEqual(found, { shown: 20, matches: 970, searched: 4001 });
    assert.notEqual(found, given);
    assert.deepEqual(Object.keys(found ?? {}), ["shown", "matches", "searched"]);
    assert.deepEqual(foundLinesOf({ shown: 3, matches: 3, searched: 3 }, "a\nb\nc", false), {
      shown: 3,
      matches: 3,
      searched: 3,
    });
  });

  it("refuses what is not an object of three own counts", () => {
    const counts = { shown: 1, matches: 2, searched: 3 };
    assert.deepEqual(foundLinesOf(counts, "main", true), counts);
    const cases: unknown[] = [
      undefined,
      null,
      [],
      [1, 2, 3],
      "counts",
      3,
      { matches: 2, searched: 3 },
      { shown: 1, searched: 3 },
      { shown: 1, matches: 2 },
      Object.create(counts),
      JSON.parse('{"__proto__": {"shown": 1, "matches": 2, "searched": 3}}'),
      { ...counts, shown: "1" },
      { ...counts, matches: null },
      { ...counts, searched: 3.5 },
      { ...counts, shown: Number.NaN },
      { ...counts, searched: Number.POSITIVE_INFINITY },
      { ...counts, searched: 2 ** 53 },
      { ...counts, shown: -1 },
    ];
    for (const value of cases) {
      assert.equal(foundLinesOf(value, "main", true), undefined, String(value));
    }
  });

  it("refuses counts that cannot all be true", () => {
    assert.equal(foundLinesOf({ shown: 3, matches: 2, searched: 50 }, many, true), undefined);
    assert.equal(foundLinesOf({ shown: 1, matches: 60, searched: 50 }, many, true), undefined);
    assert.equal(READ_PAGE_MAX_MATCHES, 20);
    assert.equal(foundLinesOf({ shown: 21, matches: 100, searched: 100 }, many, true), undefined);
    assert.deepEqual(foundLinesOf({ shown: 20, matches: 100, searched: 100 }, many, true), {
      shown: 20,
      matches: 100,
      searched: 100,
    });
  });

  it("refuses counts the tree they came with cannot have", () => {
    const cases: [FoundLines, string, boolean, boolean][] = [
      // No match: nothing written, so nothing cut.
      [{ shown: 0, matches: 0, searched: 5 }, "", false, true],
      [{ shown: 0, matches: 0, searched: 5 }, "main", false, false],
      [{ shown: 0, matches: 0, searched: 5 }, "", true, false],
      // A match: at least the start of its first ancestor line is written.
      [{ shown: 3, matches: 3, searched: 3 }, "", false, false],
      [{ shown: 0, matches: 3, searched: 3 }, "", true, false],
      // Every match up to the cap is shown unless the tree is full.
      [{ shown: 0, matches: 9, searched: 9 }, "main", false, false],
      [{ shown: 0, matches: 9, searched: 9 }, "main", true, true],
      [{ shown: 2, matches: 3, searched: 3 }, "main", false, false],
      [{ shown: 19, matches: 30, searched: 40 }, many, false, false],
      [{ shown: 19, matches: 30, searched: 40 }, many, true, true],
      [{ shown: 20, matches: 30, searched: 40 }, many, false, true],
      // Every line written is searched, and every match shown is a line.
      [{ shown: 20, matches: 20, searched: 20 }, "main", false, false],
      [{ shown: 1, matches: 1, searched: 1 }, "a\nb\nc", false, false],
      [{ shown: 1, matches: 1, searched: 3 }, "a\nb\nc", false, true],
      [{ shown: 3, matches: 3, searched: 3 }, "a\nb\nc", false, true],
    ];
    for (const [counts, tree, truncated, accepted] of cases) {
      assert.deepEqual(
        foundLinesOf(counts, tree, truncated),
        accepted ? counts : undefined,
        JSON.stringify([counts, tree, truncated]),
      );
    }
  });
});

describe("pageViewOf", () => {
  const LONGEST = "x".repeat(PAGE_VIEW_MAX_CHARS);
  const VIEWS = [
    { kind: "tree", tree: "main", omitted: 0, truncated: false },
    { kind: "tree", tree: LONGEST, omitted: READ_PAGE_MAX_CHARS, truncated: true },
    { kind: "tree", tree: "", omitted: 3, truncated: false },
    { kind: "changes", lines: "+ main", truncated: false },
    { kind: "changes", lines: LONGEST, truncated: true },
    { kind: "unchanged", truncated: false },
    { kind: "unchanged", truncated: true },
    { kind: "site", url: "https://a.example" },
    { kind: "site", url: LONGEST },
    { kind: "none", reason: "not_web" },
    { kind: "none", reason: "loading" },
    { kind: "none", reason: "unreadable" },
  ];

  it("accepts each kind of view as a fresh object of its own fields", () => {
    for (const view of VIEWS) {
      const checked = pageViewOf({ ...view, extra: "page" });
      assert.deepEqual(checked, view);
      assert.notEqual(checked, view);
    }
  });

  it("refuses anything else", () => {
    const bad: unknown[] = [
      undefined,
      null,
      "tree",
      [],
      [{ kind: "unchanged", truncated: false }],
      {},
      { kind: "other", truncated: false },
      Object.create({ kind: "unchanged", truncated: false }),
      { kind: "tree", tree: `${LONGEST}x`, omitted: 0, truncated: false },
      { kind: "tree", tree: 1, omitted: 0, truncated: false },
      { kind: "tree", omitted: 0, truncated: false },
      { kind: "tree", tree: "a", omitted: -1, truncated: false },
      { kind: "tree", tree: "a", omitted: 0.5, truncated: false },
      { kind: "tree", tree: "a", omitted: "1", truncated: false },
      { kind: "tree", tree: "a", omitted: READ_PAGE_MAX_CHARS + 1, truncated: false },
      { kind: "tree", tree: "a", omitted: 0, truncated: "false" },
      { kind: "tree", tree: "a", omitted: 0 },
      Object.assign(Object.create({ tree: "a" }), { kind: "tree", omitted: 0, truncated: false }),
      { kind: "changes", lines: `${LONGEST}x`, truncated: false },
      { kind: "changes", lines: ["+ a"], truncated: false },
      { kind: "changes", lines: "+ a" },
      { kind: "unchanged" },
      { kind: "unchanged", truncated: 0 },
      Object.assign(Object.create({ truncated: true }), { kind: "unchanged" }),
      { kind: "site", url: `${LONGEST}x` },
      { kind: "site" },
      { kind: "site", url: null },
      { kind: "none", reason: "blocked" },
      { kind: "none" },
      Object.assign(Object.create({ reason: "loading" }), { kind: "none" }),
    ];
    for (const value of bad) assert.equal(pageViewOf(value), undefined, JSON.stringify(value));
  });
});

describe("loadLeftOf", () => {
  const LONGEST = `${"x".repeat(MAX_TAB_URL)}…`;
  const LONGEST_SITE = `https://${"a".repeat(MAX_TAB_URL + 1 - "https://".length)}`;

  it("accepts a start and an end site as a fresh object of those fields", () => {
    const left = { from: "http://a.example/go", site: "https://a.example" };
    const checked = loadLeftOf({ ...left, extra: "page" });
    assert.deepEqual(checked, left);
    assert.notEqual(checked, left);
    for (const site of [LONGEST_SITE, "http://[::1]:8080", "https://a.example:8443"]) {
      assert.deepEqual(loadLeftOf({ from: LONGEST, site }), { from: LONGEST, site }, site);
    }
  });

  it("refuses anything else", () => {
    const site = "https://a.example";
    const bad: unknown[] = [
      undefined,
      null,
      site,
      [],
      [{ from: site, site }],
      {},
      { site },
      { from: site },
      { from: 1, site },
      { from: site, site: null },
      { from: "", site },
      { from: site, site: "" },
      { from: `${LONGEST}x`, site },
      { from: site, site: `${LONGEST_SITE}a` },
      ...["\n", "\v", "\f", "\r", "\u0085", "\u2028", "\u2029"].map((lineBreak) => ({
        from: `https://a.example/${lineBreak}b`,
        site,
      })),
      ...[
        "https://a.example/",
        "https://a.example/landing",
        "https://A.example",
        "https://a.example:443",
        "a.example",
        "about:blank",
        "ftp://a.example",
        "wss://a.example",
      ].map((notSite) => ({ from: site, site: notSite })),
      Object.create({ from: site, site }),
      Object.assign(Object.create({ site }), { from: site }),
      Object.assign(Object.create({ from: site }), { site }),
    ];
    for (const value of bad) assert.equal(loadLeftOf(value), undefined, JSON.stringify(value));
  });
});

describe("aimsWithoutRef", () => {
  it("is true for a click or press_key without its own ref", () => {
    assert.equal(aimsWithoutRef("click", { x: 1, y: 2 }), true);
    assert.equal(aimsWithoutRef("press_key", { key: "Enter" }), true);
    assert.equal(aimsWithoutRef("click", Object.create({ ref: "a1" })), true);
  });

  it("is false for a click or press_key by ref", () => {
    assert.equal(aimsWithoutRef("click", { ref: "a1" }), false);
    assert.equal(aimsWithoutRef("press_key", { key: "Enter", ref: "a1" }), false);
  });

  it("is true for a drag whose start or end is a point", () => {
    assert.equal(aimsWithoutRef("drag", { x: 1, y: 2, targetRef: "a2" }), true);
    assert.equal(aimsWithoutRef("drag", { ref: "a1", targetX: 1, targetY: 2 }), true);
    assert.equal(aimsWithoutRef("drag", { x: 1, y: 2, targetX: 3, targetY: 4 }), true);
  });

  it("is false for a drag from a ref to a ref", () => {
    assert.equal(aimsWithoutRef("drag", { ref: "a1", targetRef: "a2" }), false);
  });

  it("is false for hover, scroll, the acts that always take a ref, and other tools", () => {
    for (const method of ["hover", "scroll", "type", "fill_form", "upload_file", "read_page"]) {
      assert.equal(aimsWithoutRef(method, { x: 1, y: 2 }), false, method);
      assert.equal(aimsWithoutRef(method, {}), false, method);
    }
  });
});
