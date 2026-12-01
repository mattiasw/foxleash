import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  checkHostFilesLevel,
  ensureHostFilesDir,
  HostFilesError,
  hostFileNames,
  hostFilePath,
  levelsOf,
  newPipeName,
  readHostFiles,
  resolveHostFilesDir,
  windowsPipePath,
  writeHostFile,
} from "./host-files.ts";
import { TEMP_ROOT } from "./testing/temp-root.ts";

const root = mkdtempSync(path.join(TEMP_ROOT, "foxleash-test-"));
const HOME = "C:\\Users\\a";
const DEFAULT_PARENT = "C:\\Users\\a\\AppData\\Local\\foxleash";
const DEFAULT_DIR = `${DEFAULT_PARENT}\\hosts`;
const PIPE = `foxleash-${"0123456789abcdef".repeat(2)}`;
const KEY = "fedcba9876543210".repeat(4);
const UNIX_ONLY = process.platform === "win32" && "Unix paths and mode bits";
// Root reads every file whatever its mode.
const MODE_BITS =
  (process.platform === "win32" && "mode bits") ||
  (process.getuid?.() === 0 && "root reads any file");
const DIR_LINK = process.platform === "win32" ? "junction" : "dir";
let counter = 0;

after(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("resolveHostFilesDir", () => {
  it("uses AppData under the OS home", () => {
    assert.deepEqual(resolveHostFilesDir(HOME), { dir: DEFAULT_DIR, parent: DEFAULT_PARENT });
  });

  it("takes a drive path with either separator", () => {
    assert.deepEqual(resolveHostFilesDir("C:/Users/a"), {
      dir: DEFAULT_DIR,
      parent: DEFAULT_PARENT,
    });
  });

  it("refuses an OS home that is not a drive path", () => {
    for (const osHome of ["", "Users\\a", "\\Users\\a", "C:Users", "\\\\srv\\home\\a", "/home/a"]) {
      assert.throws(
        () => resolveHostFilesDir(osHome),
        { message: `your account's home folder ${JSON.stringify(osHome)} is not an absolute path` },
        osHome,
      );
    }
  });
});

describe("ensureHostFilesDir", () => {
  it("makes the parent and the folder, privately, and accepts them made", () => {
    const base = folder();
    const parent = path.join(base, "foxleash");
    const dir = path.join(parent, "hosts");
    ensureHostFilesDir({ dir, parent });
    ensureHostFilesDir({ dir, parent });
    assert.equal(statSync(dir).isDirectory(), true);
    if (process.platform !== "win32") {
      assert.equal(statSync(parent).mode & 0o777, 0o700);
      assert.equal(statSync(dir).mode & 0o777, 0o700);
    }
  });

  it("makes no level above the parent", () => {
    const base = folder();
    const parent = path.join(base, "missing", "foxleash");
    assert.throws(() => ensureHostFilesDir({ dir: path.join(parent, "hosts"), parent }), {
      name: "HostFilesError",
      message: `The Foxleash runtime folder ${parent} cannot be created: ENOENT; remove it and try again.`,
    });
  });

  it("refuses a link at a level", () => {
    const base = folder();
    const dir = path.join(base, "foxleash");
    symlinkSync(folder(), dir, DIR_LINK);
    assert.throws(() => ensureHostFilesDir({ dir }), {
      message: `The Foxleash runtime folder ${dir} is a link, not a folder; remove it and try again.`,
    });
  });

  it("refuses a file at a level", () => {
    const base = folder();
    const parent = path.join(base, "foxleash");
    writeFileSync(parent, "");
    assert.throws(() => ensureHostFilesDir({ dir: path.join(parent, "hosts"), parent }), {
      message: `The Foxleash runtime folder ${parent} is not a directory; remove it and try again.`,
    });
  });
});

describe("checkHostFilesLevel", () => {
  it("names a level that cannot be read", () => {
    const file = path.join(folder(), "file");
    writeFileSync(file, "");
    const below = path.join(file, "below");
    const code = process.platform === "win32" ? "ENOENT" : "ENOTDIR";
    assert.deepEqual(
      checkHostFilesLevel(below),
      code === "ENOENT"
        ? { ok: false, reason: "does not exist" }
        : { ok: false, reason: "cannot be read: ENOTDIR" },
    );
  });

  it("lists the parent before the folder", () => {
    assert.deepEqual(levelsOf({ dir: "/a/b", parent: "/a" }), ["/a", "/a/b"]);
    assert.deepEqual(levelsOf({ dir: "/a/b" }), ["/a/b"]);
  });
});

describe("host files", () => {
  it("names pipes in the local pipe namespace", () => {
    assert.equal(windowsPipePath(PIPE), `\\\\.\\pipe\\${PIPE}`);
  });

  it("makes 128-bit random pipe names", () => {
    const name = newPipeName();
    assert.match(name, /^foxleash-[0-9a-f]{32}$/);
    assert.notEqual(newPipeName(), name);
  });

  it("closes every file it reads", {
    skip: process.platform !== "linux" && "counts /proc/self/fd",
  }, () => {
    const dir = folder();
    for (let pid = 1; pid <= 20; pid += 1) {
      writeHostFile(dir, pid, PIPE, Buffer.from(KEY, "hex"));
    }
    writeFileSync(path.join(dir, "30.json"), "x".repeat(5000));
    writeFileSync(path.join(dir, "31.json"), "{");
    const open = readdirSync("/proc/self/fd").length;
    const { entries, bad } = readHostFiles({ dir });
    assert.equal(entries.length + bad.length, 22);
    assert.equal(readdirSync("/proc/self/fd").length, open);
  });

  it("writes the pipe name and key, and reads them back", () => {
    const dir = folder();
    const key = randomBytes(32);
    const file = writeHostFile(dir, 1234, PIPE, key);
    assert.equal(file, path.join(dir, "1234.json"));
    assert.equal(hostFilePath(dir, 1234), file);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
      pipe: PIPE,
      key: key.toString("hex"),
    });
    assert.deepEqual(readdirSync(dir), ["1234.json"]);
    const { entries, bad } = readHostFiles({ dir, endpoint: (name) => `endpoint:${name}` });
    assert.deepEqual(bad, []);
    assert.equal(entries.length, 1);
    const [entry] = entries;
    assert.equal(entry?.file, file);
    assert.equal(entry?.pid, 1234);
    assert.equal(entry?.pipe, PIPE);
    assert.equal(entry?.path, `endpoint:${PIPE}`);
    assert.deepEqual(entry?.key, key);
    assert.equal(entry?.mtimeMs, statSync(file).mtimeMs);
  });

  it("builds the pipe path from the name alone, by default in the local namespace", () => {
    const dir = folder();
    writeFileSync(
      path.join(dir, "7.json"),
      JSON.stringify({ pipe: PIPE, key: KEY, path: "\\\\server\\pipe\\x" }),
    );
    const [entry] = readHostFiles({ dir }).entries;
    assert.equal(entry?.path, `\\\\.\\pipe\\${PIPE}`);
  });

  it("writes the file at mode 0600", { skip: UNIX_ONLY }, () => {
    const file = writeHostFile(folder(), 5, PIPE, randomBytes(32));
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  it("lists only <pid>.json names with a pid in range", () => {
    const dir = folder();
    for (const name of [
      "1.json",
      "2147483647.json",
      "2147483648.json",
      "12345678901.json",
      "0.json",
      "01.json",
      "-1.json",
      "1.json.tmp",
      ".1.json.1234.abcdef.tmp",
      "1.sock",
      "x.json",
      "1.JSON",
    ]) {
      writeFileSync(path.join(dir, name), JSON.stringify({ pipe: PIPE, key: KEY }));
    }
    assert.deepEqual(
      hostFileNames(dir)
        .map(({ pid }) => pid)
        .sort((a, b) => a - b),
      [1, 2147483647],
    );
    assert.deepEqual(
      readHostFiles({ dir })
        .entries.map(({ pid }) => pid)
        .sort((a, b) => a - b),
      [1, 2147483647],
    );
  });

  const bad: [string, string | Buffer, string][] = [
    ["text that is not JSON", "{pipe", "is not JSON"],
    ["an array", JSON.stringify([PIPE, KEY]), "is not a JSON object"],
    ["null", "null", "is not a JSON object"],
    ["a string", JSON.stringify(PIPE), "is not a JSON object"],
    ["no pipe", JSON.stringify({ key: KEY }), "has no valid pipe name"],
    [
      "a pipe path",
      JSON.stringify({ pipe: `\\\\srv\\pipe\\${PIPE}`, key: KEY }),
      "has no valid pipe name",
    ],
    [
      "a pipe name in capitals",
      JSON.stringify({ pipe: PIPE.toUpperCase(), key: KEY }),
      "has no valid pipe name",
    ],
    [
      "a short pipe name",
      JSON.stringify({ pipe: PIPE.slice(0, -1), key: KEY }),
      "has no valid pipe name",
    ],
    ["a long pipe name", JSON.stringify({ pipe: `${PIPE}0`, key: KEY }), "has no valid pipe name"],
    ["another prefix", JSON.stringify({ pipe: `x${PIPE}`, key: KEY }), "has no valid pipe name"],
    ["a numeric pipe", JSON.stringify({ pipe: 1, key: KEY }), "has no valid pipe name"],
    [
      "a pipe only on the prototype",
      `{"__proto__":{"pipe":"${PIPE}","key":"${KEY}"}}`,
      "has no valid pipe name",
    ],
    ["no key", JSON.stringify({ pipe: PIPE }), "has no valid key"],
    ["a short key", JSON.stringify({ pipe: PIPE, key: KEY.slice(2) }), "has no valid key"],
    ["a long key", JSON.stringify({ pipe: PIPE, key: `${KEY}00` }), "has no valid key"],
    [
      "a key in capitals",
      JSON.stringify({ pipe: PIPE, key: KEY.toUpperCase() }),
      "has no valid key",
    ],
    ["a key as an array", JSON.stringify({ pipe: PIPE, key: [KEY] }), "has no valid key"],
    [
      "a key only on the prototype",
      `{"pipe":"${PIPE}","__proto__":{"key":"${KEY}"}}`,
      "has no valid key",
    ],
    [
      "4097 bytes",
      JSON.stringify({ pipe: PIPE, key: KEY }).padEnd(4097, " "),
      "is larger than 4096 bytes",
    ],
  ];
  for (const [name, content, reason] of bad) {
    it(`skips a host file with ${name}`, () => {
      const dir = folder();
      writeFileSync(path.join(dir, "9.json"), content);
      assert.deepEqual(readHostFiles({ dir }), {
        entries: [],
        bad: [{ file: path.join(dir, "9.json"), reason }],
      });
    });
  }

  it("reads a file of exactly 4096 bytes", () => {
    const dir = folder();
    writeFileSync(path.join(dir, "9.json"), JSON.stringify({ pipe: PIPE, key: KEY }).padEnd(4096));
    assert.equal(readHostFiles({ dir }).entries.length, 1);
  });

  it("skips a link and a folder at a host file's name", () => {
    const dir = folder();
    mkdirSync(path.join(dir, "2.json"));
    symlinkSync(folder(), path.join(dir, "3.json"), DIR_LINK);
    assert.deepEqual(readHostFiles({ dir }).bad, [
      { file: path.join(dir, "2.json"), reason: "is not a regular file" },
      { file: path.join(dir, "3.json"), reason: "is a link" },
    ]);
  });

  it("skips a host file it may not read", { skip: MODE_BITS }, () => {
    const dir = folder();
    const file = path.join(dir, "4.json");
    writeFileSync(file, JSON.stringify({ pipe: PIPE, key: KEY }));
    chmodSync(file, 0);
    assert.deepEqual(readHostFiles({ dir }).bad, [{ file, reason: "cannot be read: EACCES" }]);
  });

  it("orders host files newest first", () => {
    const dir = folder();
    for (const [pid, age] of [
      [11, 300],
      [12, 100],
      [13, 200],
    ] as const) {
      const file = writeHostFile(dir, pid, PIPE, randomBytes(32));
      const when = new Date(Date.now() - age * 1000);
      utimesSync(file, when, when);
    }
    assert.deepEqual(
      readHostFiles({ dir }).entries.map(({ pid }) => pid),
      [12, 13, 11],
    );
  });

  it("finds no host when a level is missing", () => {
    const base = folder();
    const parent = path.join(base, "foxleash");
    assert.deepEqual(readHostFiles({ dir: path.join(parent, "hosts"), parent }), {
      entries: [],
      bad: [],
    });
    mkdirSync(parent);
    assert.deepEqual(readHostFiles({ dir: path.join(parent, "hosts"), parent }), {
      entries: [],
      bad: [],
    });
  });

  it("refuses to read below a level that is a link or a file", () => {
    const base = folder();
    const parent = path.join(base, "foxleash");
    const dir = path.join(parent, "hosts");
    symlinkSync(folder(), parent, DIR_LINK);
    assert.throws(() => readHostFiles({ dir, parent }), {
      name: "HostFilesError",
      message: `The Foxleash runtime folder ${parent} is a link, not a folder; remove it and try again.`,
    });
    const file = path.join(base, "file");
    writeFileSync(file, "");
    assert.throws(() => readHostFiles({ dir: file }), HostFilesError);
  });

  it("refuses a folder it may not list", { skip: MODE_BITS }, () => {
    const dir = folder();
    chmodSync(dir, 0o300);
    try {
      assert.throws(() => readHostFiles({ dir }), {
        name: "HostFilesError",
        message: `The Foxleash runtime folder ${dir} cannot be read: EACCES; remove it and try again.`,
      });
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});

function folder(): string {
  counter += 1;
  const dir = path.join(root, `f${counter}`);
  mkdirSync(dir);
  return dir;
}
