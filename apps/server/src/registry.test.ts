import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { queryRegistryValue } from "./registry.ts";
import type { Run, RunResult } from "./run-command.ts";

const KEY = "HKCU\\Software\\Example";
const NAME = "{374DE290-123F-4565-9164-39C4925E467B}";
const ENV = { SystemRoot: "C:\\Windows" };

interface Call {
  command: string;
  args: readonly string[];
  options: { timeoutMs: number };
}

/** A run that answers `result` and records each call. */
function recorded(result: RunResult | (() => Promise<RunResult>)): { run: Run; calls: Call[] } {
  const calls: Call[] = [];
  const run: Run = (command, args, options) => {
    calls.push({ command, args, options });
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
