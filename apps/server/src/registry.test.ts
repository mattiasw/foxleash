import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { after, describe, it } from "node:test";
import {
  deleteRegistryKey,
  queryRegistryValue,
  readRegistryDefault,
  setRegistryDefault,
} from "./registry.ts";
import { type Run, type RunResult, runCommand } from "./run-command.ts";

const KEY = "HKCU\\Software\\Example";
const NAME = "{374DE290-123F-4565-9164-39C4925E467B}";
const ENV = { SystemRoot: "C:\\Windows" };

interface Call {
  command: string;
  args: readonly string[];
  options: { timeoutMs: number };
}

/** A run that answers `result` and records each call, after `effect` on its arguments. */
function recorded(
  result: RunResult | (() => Promise<RunResult>),
  effect: (args: readonly string[]) => void = () => {},
): { run: Run; calls: Call[] } {
  const calls: Call[] = [];
  const run: Run = (command, args, options) => {
    calls.push({ command, args, options });
    effect(args);
    return typeof result === "function" ? result() : Promise.resolve(result);
  };
  return { run, calls };
}

function ok(stdout: string): RunResult {
  return { status: "ok", code: 0, stdout, stderr: "" };
}

function output(...lines: string[]): string {
  return ["", `HKEY_CURRENT_USER\\Software\\Example`, ...lines, "", ""].join("\r\n");
}

describe("queryRegistryValue", () => {
  it("runs reg.exe from SystemRoot with the key and value name", async () => {
    const { run, calls } = recorded(ok(output(`    ${NAME}    REG_SZ    D:\\Downloads`)));
    assert.deepEqual(await queryRegistryValue(KEY, NAME, { env: ENV, run }), {
      type: "REG_SZ",
      value: "D:\\Downloads",
    });
    assert.deepEqual(calls, [
      {
        command: "C:\\Windows\\System32\\reg.exe",
        args: ["query", KEY, "/v", NAME],
        options: { timeoutMs: 5000 },
      },
    ]);
  });

  it("reads a value by its type, with spaces in it, whatever the name's label", async () => {
    for (const [line, expected] of [
      [`    ${NAME}    REG_EXPAND_SZ    %USERPROFILE%\\My Downloads`, "REG_EXPAND_SZ"],
      [`    (Standard)    REG_SZ    E:\\Hamtade filer`, "REG_SZ"],
      [`    (Default)    REG_SZ    a    REG_SZ    b`, "REG_SZ"],
    ] as const) {
      const { run } = recorded(ok(output(line)));
      const value = line.slice(line.indexOf(expected) + expected.length + 4);
      assert.deepEqual(
        await queryRegistryValue(KEY, NAME, { env: ENV, run }),
        { type: expected, value },
        line,
      );
    }
    const { run } = recorded(ok(`    ${NAME}    REG_SZ    D:\\x\n`));
    assert.deepEqual(await queryRegistryValue(KEY, NAME, { env: ENV, run }), {
      type: "REG_SZ",
      value: "D:\\x",
    });
  });

  it("gives nothing for no string value, or two", async () => {
    for (const stdout of [
      output(`    ${NAME}    REG_SZ    D:\\a`, `    ${NAME}    REG_EXPAND_SZ    D:\\b`),
      output(),
      output(`    ${NAME}    REG_DWORD    0x1`),
      output(`    ${NAME}    REG_MULTI_SZ    D:\\a\\0D:\\b`),
      output(`${NAME}    REG_SZ    D:\\unindented`),
      output(`    ${NAME}   REG_SZ   D:\\three-spaces`),
    ]) {
      const { run } = recorded(ok(stdout));
      assert.equal(await queryRegistryValue(KEY, NAME, { env: ENV, run }), undefined, stdout);
    }
  });

  it("gives nothing when reg.exe fails, is missing, times out or cannot start", async () => {
    const line = output(`    ${NAME}    REG_SZ    D:\\x`);
    for (const result of [
      { status: "failed", code: 1, stdout: line, stderr: "ERROR" },
      { status: "missing" },
      { status: "timeout" },
    ] as const) {
      const { run } = recorded(result);
      assert.equal(
        await queryRegistryValue(KEY, NAME, { env: ENV, run }),
        undefined,
        result.status,
      );
    }
    const { run } = recorded(() => Promise.reject(new Error("spawn failed")));
    assert.equal(await queryRegistryValue(KEY, NAME, { env: ENV, run }), undefined);
  });

  it("runs nothing without a plain drive path in SystemRoot", async () => {
    const { run, calls } = recorded(ok(output(`    ${NAME}    REG_SZ    D:\\x`)));
    for (const env of [
      {},
      { SystemRoot: "\\\\srv\\Windows" },
      { SystemRoot: "Windows" },
      { SystemRoot: "\\\\?\\C:\\Windows" },
      { SystemRoot: "C:\\x\\..\\Windows" },
      { SystemRoot: "C:/Windows" },
      { SystemRoot: "C:Windows" },
    ]) {
      assert.equal(
        await queryRegistryValue(KEY, NAME, { env, run }),
        undefined,
        JSON.stringify(env),
      );
    }
    assert.deepEqual(calls, []);
  });
});

describe("readRegistryDefault", () => {
  const MANIFEST = "C:\\Users\\José\\AppData\\Local\\foxleash\\native host\\foxleash.json";
  const ESCAPED = MANIFEST.replaceAll("\\", "\\\\");

  it("exports the key with reg.exe and reads the default value from the UTF-16LE file", async () => {
    for (const bom of [true, false]) {
      const { run, calls } = exporting(regFile(`@="${ESCAPED}"`), bom);
      assert.equal(await readRegistryDefault(KEY, { env: ENV, run }), MANIFEST);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.command, "C:\\Windows\\System32\\reg.exe");
      assert.deepEqual(calls[0]?.args.slice(0, 2), ["export", KEY]);
      assert.equal(calls[0]?.args[3], "/y");
      assert.match(calls[0]?.args[2] ?? "", /foxleash-reg-[^\\/]+[\\/]key\.reg$/);
      assert.deepEqual(calls[0]?.options, { timeoutMs: 5000 });
      // The folder it exported into is gone again.
      assert.equal(existsSync(dirname(calls[0]?.args[2] ?? "")), false);
    }
  });

  it("reads the key's own default value, not a subkey's", async () => {
    const { run } = exporting(
      regFile(`@="${ESCAPED}"`, "", "[HKEY_CURRENT_USER\\Software\\Example\\x]", '@="D:\\\\x"'),
    );
    assert.equal(await readRegistryDefault(KEY, { env: ENV, run }), MANIFEST);
  });

  it("unescapes a quote", async () => {
    const { run } = exporting(regFile('@="a\\"b\\\\c"'));
    assert.equal(await readRegistryDefault(KEY, { env: ENV, run }), 'a"b\\c');
  });

  for (const [name, text] of [
    ["no default value", regFile('"Other"="x"')],
    ["a default value that is not a string", regFile("@=hex(2):43,00,00,00")],
    ["two default values", regFile(`@="${ESCAPED}"`, '@="D:\\\\x"')],
    ["an unknown escape", regFile('@="C:\\x"')],
    ["a bare quote inside", regFile('@="a"b"')],
    ["a backslash at its end", regFile('@="a\\"')],
    [
      "a default value of a subkey only",
      regFile("", "[HKEY_CURRENT_USER\\Software\\Example\\x]", `@="${ESCAPED}"`),
    ],
    [
      "a file without a key's section",
      `Windows Registry Editor Version 5.00\r\n\r\n@="${ESCAPED}"\r\n`,
    ],
  ] as const) {
    it(`gives nothing for ${name}`, async () => {
      const { run } = exporting(text);
      assert.equal(await readRegistryDefault(KEY, { env: ENV, run }), undefined);
    });
  }

  it("gives nothing when reg.exe fails, writes no file, or cannot start", async () => {
    for (const result of [
      { status: "failed", code: 1, stdout: "", stderr: "ERROR" },
      { status: "missing" },
      { status: "timeout" },
      { status: "ok", code: 0, stdout: "", stderr: "" },
    ] as const) {
      const { run } = recorded(result);
      assert.equal(await readRegistryDefault(KEY, { env: ENV, run }), undefined, result.status);
    }
    const { run } = recorded(() => Promise.reject(new Error("spawn failed")));
    assert.equal(await readRegistryDefault(KEY, { env: ENV, run }), undefined);
    // A file a failed or timed-out export left behind is not read.
    const partial = recorded({ status: "timeout" }, (args) => {
      writeFileSync(args[2] ?? "", Buffer.from(regFile(`@="x"`), "utf16le"));
    });
    assert.equal(await readRegistryDefault(KEY, { env: ENV, run: partial.run }), undefined);
  });

  it("runs nothing without a plain drive path in SystemRoot", async () => {
    const { run, calls } = exporting(regFile('@="x"'));
    assert.equal(await readRegistryDefault(KEY, { env: {}, run }), undefined);
    assert.deepEqual(calls, []);
  });
});

describe("setRegistryDefault", () => {
  it("adds the default string value with reg.exe, forcing over an old one", async () => {
    const { run, calls } = recorded(ok(""));
    assert.deepEqual(await setRegistryDefault(KEY, "C:\\a b\\m.json", { env: ENV, run }), {
      ok: true,
    });
    assert.deepEqual(calls, [
      {
        command: "C:\\Windows\\System32\\reg.exe",
        args: ["add", KEY, "/ve", "/t", "REG_SZ", "/d", "C:\\a b\\m.json", "/f"],
        options: { timeoutMs: 5000 },
      },
    ]);
  });

  for (const [result, reason] of [
    [
      { status: "failed", code: 1, stdout: "", stderr: " ERROR: Access is denied.\r\n" },
      "ERROR: Access is denied.",
    ],
    [{ status: "failed", code: 5, stdout: "", stderr: "" }, "exited with code 5"],
    [{ status: "missing" }, "reg.exe was not found"],
    [{ status: "timeout" }, "reg.exe did not finish in 5 s"],
  ] as const) {
    it(`gives the reason for ${result.status}${"code" in result ? ` ${result.code}` : ""}`, async () => {
      const { run } = recorded(result);
      assert.deepEqual(await setRegistryDefault(KEY, "x", { env: ENV, run }), {
        ok: false,
        reason,
      });
    });
  }

  it("gives the reason when reg.exe cannot start, or SystemRoot is not a drive path", async () => {
    const { run } = recorded(() => Promise.reject(new Error("spawn EINVAL")));
    assert.deepEqual(await setRegistryDefault(KEY, "x", { env: ENV, run }), {
      ok: false,
      reason: "spawn EINVAL",
    });
    assert.deepEqual(await setRegistryDefault(KEY, "x", { env: {}, run }), {
      ok: false,
      reason: "SystemRoot is not a plain drive path",
    });
  });
});

describe("deleteRegistryKey", () => {
  it("deletes the key with reg.exe", async () => {
    const { run, calls } = recorded(ok(""));
    assert.deepEqual(await deleteRegistryKey(KEY, { env: ENV, run }), { status: "deleted" });
    assert.deepEqual(calls, [
      {
        command: "C:\\Windows\\System32\\reg.exe",
        args: ["delete", KEY, "/f"],
        options: { timeoutMs: 5000 },
      },
    ]);
  });

  it("tells a key already gone by a query of it failing too", async () => {
    const failed: RunResult = { status: "failed", code: 1, stdout: "", stderr: "ERROR" };
    const { run, calls } = recorded(failed);
    assert.deepEqual(await deleteRegistryKey(KEY, { env: ENV, run }), { status: "absent" });
    assert.deepEqual(
      calls.map((call) => call.args),
      [
        ["delete", KEY, "/f"],
        ["query", KEY],
      ],
    );
  });

  it("fails with the delete's reason when the key is still there or the query did not run", async () => {
    const denied: RunResult = { status: "failed", code: 1, stdout: "", stderr: "denied" };
    for (const query of [ok(""), { status: "timeout" } as const, { status: "missing" } as const]) {
      const results = [denied, query];
      const { run } = recorded(async () => results.shift() ?? assert.fail("a third run"));
      assert.deepEqual(await deleteRegistryKey(KEY, { env: ENV, run }), {
        status: "failed",
        reason: "denied",
      });
    }
    const { run } = recorded({ status: "timeout" });
    assert.deepEqual(await deleteRegistryKey(KEY, { env: ENV, run }), {
      status: "failed",
      reason: "reg.exe did not finish in 5 s",
    });
    assert.deepEqual(await deleteRegistryKey(KEY, { env: {}, run }), {
      status: "failed",
      reason: "SystemRoot is not a plain drive path",
    });
  });
});

describe("the registry helpers against reg.exe", {
  skip: process.platform !== "win32" && "reg.exe runs only on Windows",
}, () => {
  const key = `HKCU\\Software\\foxleash-test-${process.pid}-${Date.now()}`;
  const ctx = { env: process.env, run: runCommand };

  after(async () => {
    await deleteRegistryKey(key, ctx);
  });

  it("writes, reads back, and deletes a value beyond ASCII", { timeout: 30_000 }, async (t) => {
    const value = "C:\\Users\\José Ünal\\AppData\\Local\\foxleash\\native host\\foxleash.json";
    assert.deepEqual(await setRegistryDefault(key, value, ctx), { ok: true });
    assert.equal(await readRegistryDefault(key, ctx), value);
    assert.deepEqual(await deleteRegistryKey(key, ctx), { status: "deleted" });
    assert.deepEqual(await deleteRegistryKey(key, ctx), { status: "absent" });
    assert.equal(await readRegistryDefault(key, ctx), undefined);
    t.diagnostic("reg.exe wrote, exported and deleted a value beyond ASCII");
  });
});

/** The text reg.exe exports for KEY, with `lines` in its section. */
function regFile(...lines: string[]): string {
  return [
    "Windows Registry Editor Version 5.00",
    "",
    "[HKEY_CURRENT_USER\\Software\\Example]",
    ...lines,
    "",
    "",
  ].join("\r\n");
}

/** A run that writes `text` as reg.exe export does, UTF-16LE, to the file it is given. */
function exporting(text: string, bom = true): { run: Run; calls: Call[] } {
  return recorded(
    async () => {
      return { status: "ok", code: 0, stdout: "", stderr: "" };
    },
    (args) => {
      const body = Buffer.from(text, "utf16le");
      writeFileSync(args[2] ?? "", bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body);
    },
  );
}
