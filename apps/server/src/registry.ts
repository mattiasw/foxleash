import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Run, type RunResult, runCommand, systemToolPath } from "./run-command.ts";
import { decodeSaved } from "./windows-acl.ts";

export interface RegistryValue {
  type: "REG_SZ" | "REG_EXPAND_SZ";
  value: string;
}

export interface RegistryContext {
  env: NodeJS.ProcessEnv;
  run?: Run;
}

export type RegistryWrite = { ok: true } | { ok: false; reason: string };

export type RegistryDelete =
  | { status: "deleted" }
  | { status: "absent" }
  | { status: "failed"; reason: string };

type RegRun = { ok: true; result: RunResult } | { ok: false; reason: string };

const QUERY_TIMEOUT_MS = 5_000;
// The name is matched loosely: Windows translates labels such as "(Default)".
const VALUE_LINE = /^ +.*? {4}(REG_SZ|REG_EXPAND_SZ) {4}(.*)$/;
const NO_SYSTEM_ROOT = "SystemRoot is not a plain drive path";
const DEFAULT_LINE = /^@="(.*)"$/;

/**
 * A string value read with `reg.exe query`, run by its absolute path under `SystemRoot`, or
 * undefined when `SystemRoot` is not a plain drive path, the query fails, or its output does not
 * hold exactly one string value.
 */
export async function queryRegistryValue(
  key: string,
  name: string,
  ctx: RegistryContext,
): Promise<RegistryValue | undefined> {
  const reg = systemToolPath(ctx.env, "reg.exe");
  if (reg === undefined) {
    return undefined;
  }
  const run = ctx.run ?? runCommand;
  const result = await run(reg, ["query", key, "/v", name], { timeoutMs: QUERY_TIMEOUT_MS }).catch(
    () => undefined,
  );
  if (result?.status !== "ok") return undefined;
  const values: RegistryValue[] = [];
  for (const line of result.stdout.split("\n")) {
    const match = VALUE_LINE.exec(line.replace(/\r$/, ""));
    if (match !== null) {
      values.push({
        type: match[1] === "REG_SZ" ? "REG_SZ" : "REG_EXPAND_SZ",
        value: match[2] ?? "",
      });
    }
  }
  return values.length === 1 ? values[0] : undefined;
}

/**
 * The key's default string value, through `reg.exe export`: its file is UTF-16LE, where a query's
 * piped output is in the console's code page and garbles a path outside it. Undefined when the
 * key or the value is absent, reg.exe fails, or the file holds anything but one `@="..."` line.
 */
export async function readRegistryDefault(
  key: string,
  ctx: RegistryContext,
): Promise<string | undefined> {
  const reg = systemToolPath(ctx.env, "reg.exe");
  if (reg === undefined) {
    return undefined;
  }
  let temp: string;
  try {
    temp = mkdtempSync(join(tmpdir(), "foxleash-reg-"));
  } catch {
    return undefined;
  }
  try {
    const file = join(temp, "key.reg");
    const run = ctx.run ?? runCommand;
    const result = await run(reg, ["export", key, file, "/y"], {
      timeoutMs: QUERY_TIMEOUT_MS,
    }).catch(() => undefined);
    if (result?.status !== "ok") {
      return undefined;
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(file);
    } catch {
      return undefined;
    }
    return defaultValueOf(decodeSaved(bytes));
  } finally {
    removeTemp(temp);
  }
}

/**
 * The default value of an exported key's text, unescaped; undefined unless exactly one string.
 * The export holds the key's section first, then one per subkey: only the first one counts.
 */
function defaultValueOf(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith("["));
  if (start === -1) {
    return undefined;
  }
  const end = lines.findIndex((line, at) => at > start && line.startsWith("["));
  const defaults = lines
    .slice(start + 1, end === -1 ? undefined : end)
    .filter((line) => line.startsWith("@="));
  if (defaults.length !== 1) {
    return undefined;
  }
  const quoted = DEFAULT_LINE.exec(defaults[0] ?? "")?.[1];
  return quoted === undefined ? undefined : unescapeRegString(quoted);
}

// A file reg.exe still holds after its timeout must not turn the read into a crash.
function removeTemp(temp: string): void {
  try {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
}

/** `\\` and `\"` unescaped; any other backslash, or a bare quote, makes it unreadable. */
function unescapeRegString(quoted: string): string | undefined {
  let value = "";
  for (let at = 0; at < quoted.length; at += 1) {
    const char = quoted[at];
    if (char === '"') {
      return undefined;
    }
    if (char === "\\") {
      const next = quoted[at + 1];
      if (next !== "\\" && next !== '"') {
        return undefined;
      }
      value += next;
      at += 1;
    } else {
      value += char;
    }
  }
  return value;
}

/** Sets the key's default value to the string `value`, creating the key. */
export async function setRegistryDefault(
  key: string,
  value: string,
  ctx: RegistryContext,
): Promise<RegistryWrite> {
  const ran = await runReg(["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"], ctx);
  if (!ran.ok) {
    return ran;
  }
  return ran.result.status === "ok" ? { ok: true } : { ok: false, reason: reasonOf(ran.result) };
}

/**
 * Deletes the key. reg.exe's messages are translated, so a key that was already gone is told by a
 * query of it failing too.
 */
export async function deleteRegistryKey(
  key: string,
  ctx: RegistryContext,
): Promise<RegistryDelete> {
  const ran = await runReg(["delete", key, "/f"], ctx);
  if (!ran.ok) {
    return { status: "failed", reason: ran.reason };
  }
  if (ran.result.status === "ok") {
    return { status: "deleted" };
  }
  const query = await runReg(["query", key], ctx);
  if (query.ok && query.result.status === "failed") {
    return { status: "absent" };
  }
  return { status: "failed", reason: reasonOf(ran.result) };
}

async function runReg(args: readonly string[], ctx: RegistryContext): Promise<RegRun> {
  const reg = systemToolPath(ctx.env, "reg.exe");
  if (reg === undefined) {
    return { ok: false, reason: NO_SYSTEM_ROOT };
  }
  const run = ctx.run ?? runCommand;
  try {
    return { ok: true, result: await run(reg, args, { timeoutMs: QUERY_TIMEOUT_MS }) };
  } catch (error: unknown) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function reasonOf(result: RunResult): string {
  switch (result.status) {
    case "missing":
      return "reg.exe was not found";
    case "timeout":
      return `reg.exe did not finish in ${QUERY_TIMEOUT_MS / 1000} s`;
    case "ok":
    case "failed": {
      const stderr = result.stderr.trim();
      return stderr === "" ? `exited with code ${result.code}` : stderr;
    }
  }
}
