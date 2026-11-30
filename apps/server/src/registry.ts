import path from "node:path";
import { type Run, runCommand } from "./run-command.ts";

export interface RegistryValue {
  type: "REG_SZ" | "REG_EXPAND_SZ";
  value: string;
}

const QUERY_TIMEOUT_MS = 5_000;
// The name is matched loosely: Windows translates labels such as "(Default)".
const VALUE_LINE = /^ +.*? {4}(REG_SZ|REG_EXPAND_SZ) {4}(.*)$/;

/**
 * A string value read with `reg.exe query`, run by its absolute path under `SystemRoot`, or
 * undefined when `SystemRoot` is not a plain drive path, the query fails, or its output does not
 * hold exactly one string value.
 */
export async function queryRegistryValue(
  key: string,
  name: string,
  ctx: { env: NodeJS.ProcessEnv; run?: Run },
): Promise<RegistryValue | undefined> {
  const systemRoot = ctx.env.SystemRoot;
  if (
    systemRoot === undefined ||
    !/^[A-Za-z]:\\/.test(systemRoot) ||
    path.win32.normalize(systemRoot) !== systemRoot
  ) {
    return undefined;
  }
  const run = ctx.run ?? runCommand;
  const result = await run(
    path.win32.join(systemRoot, "System32", "reg.exe"),
    ["query", key, "/v", name],
    { timeoutMs: QUERY_TIMEOUT_MS },
  ).catch(() => undefined);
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
