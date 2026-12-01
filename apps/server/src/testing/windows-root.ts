import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TEMP_ROOT } from "./temp-root.ts";

/**
 * Off Windows a drive path such as `C:\root\LA\foxleash` is one relative file name, so a test that
 * works in a fresh working folder runs the Windows code on real files. On Windows it would be a
 * real drive path: such tests are skipped there.
 */
export const OFF_WINDOWS =
  process.platform === "win32" &&
  "off Windows, file names in a temporary working folder stand in for drive paths";

/** The drive path the names below a Windows root start with. */
export const WINDOWS_ROOT = "C:\\root";

/**
 * Runs `body` in a fresh working folder under TEMP_ROOT, then goes back to the working folder it
 * left and removes the fresh one, once `body` has settled.
 */
export async function inWindowsRoot<T>(body: () => Promise<T> | T): Promise<T> {
  const previous = process.cwd();
  const dir = mkdtempSync(join(TEMP_ROOT, "foxleash-windows-"));
  process.chdir(dir);
  try {
    return await body();
  } finally {
    process.chdir(previous);
    rmSync(dir, { recursive: true, force: true });
  }
}
