import { statSync } from "node:fs";
import path from "node:path";
import { DRIVE_PATH } from "./host-files.ts";
import { type Run, type RunResult, systemToolPath } from "./run-command.ts";

export interface PathContext {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  run: Run;
  timeoutMs: number;
  /** A regular file; statSync by default. */
  isFile?: (path: string) => boolean;
}

// `%` expands even inside quotes, `!` under delayed expansion, `"` ends the quoting, and a control
// character ends the line.
const CMD_UNSAFE = /[%!"]|\p{Cc}/u;

/**
 * Runs `name` with `args`. On Windows it searches PATH itself, `<name>.exe` before `<name>.cmd` in
 * each entry, never the current folder (which the system's own search tries first), and runs a
 * `.cmd` through cmd.exe, since only a shell runs one. Elsewhere `name` goes to `run` as it is.
 */
export async function runOnPath(
  name: string,
  args: readonly string[],
  ctx: PathContext,
): Promise<RunResult> {
  const { run, timeoutMs } = ctx;
  if (ctx.platform !== "win32") {
    return run(name, args, { timeoutMs });
  }
  const isFile = ctx.isFile ?? isRegularFile;
  for (const entry of pathEntries(ctx.env)) {
    const exe = path.win32.join(entry, `${name}.exe`);
    if (isFile(exe)) {
      return run(exe, args, { timeoutMs });
    }
    const script = path.win32.join(entry, `${name}.cmd`);
    if (isFile(script)) {
      return runScript(script, args, ctx);
    }
  }
  return { status: "missing" };
}

/** The first character of `text` that cmd.exe reads as more than text inside quotes, if any. */
export function cmdUnsafe(text: string): string | undefined {
  return CMD_UNSAFE.exec(text)?.[0];
}

/**
 * The drive-path entries of PATH, whatever the case of its name. Relative entries, UNC entries
 * (no network access from a lookup) and entries cmd.exe would expand are skipped.
 */
function pathEntries(env: NodeJS.ProcessEnv): string[] {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  const value = key === undefined ? undefined : env[key];
  return (value ?? "")
    .split(";")
    .filter((entry) => DRIVE_PATH.test(entry) && cmdUnsafe(entry) === undefined);
}

function isRegularFile(file: string): boolean {
  try {
    return statSync(file, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
}

/**
 * `cmd.exe /d /s /c ""<script>" "<arg>" ..."`, passed verbatim: /s strips the outer quotes and
 * keeps the rest. Not run (missing) when a part holds a character cmd.exe expands or that ends
 * the quoting, or an argument ends in a backslash, which would escape its closing quote. npm's
 * shims start a bare `node` when none sits beside them, and cmd.exe would look for it in the
 * current folder first unless NoDefaultCurrentDirectoryInExePath is set, or through a relative
 * PATH entry: the script gets only the entries this search uses.
 */
function runScript(script: string, args: readonly string[], ctx: PathContext): Promise<RunResult> {
  const cmd = systemToolPath(ctx.env, "cmd.exe");
  const parts = [script, ...args];
  if (
    cmd === undefined ||
    parts.some((part) => cmdUnsafe(part) !== undefined) ||
    args.some((arg) => arg.endsWith("\\"))
  ) {
    return Promise.resolve({ status: "missing" });
  }
  const line = `"${parts.map((part) => `"${part}"`).join(" ")}"`;
  const env = Object.fromEntries(
    Object.entries(ctx.env).filter(([name]) => name.toUpperCase() !== "PATH"),
  );
  return ctx.run(cmd, ["/d", "/s", "/c", line], {
    timeoutMs: ctx.timeoutMs,
    windowsVerbatimArguments: true,
    env: { ...env, Path: pathEntries(ctx.env).join(";"), NoDefaultCurrentDirectoryInExePath: "1" },
  });
}
