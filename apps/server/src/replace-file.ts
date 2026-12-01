import { randomBytes } from "node:crypto";
import { closeSync, fchmodSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { codeOf } from "./save-file.ts";

/**
 * Writes `bytes` to `to` at mode 0600: under a new random name in the same folder, then renamed
 * onto `to`, so a reader sees the old file or the whole new one.
 */
export function replaceFile(to: string, bytes: Uint8Array): void {
  const temp = join(
    dirname(to),
    `.${basename(to)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  // O_EXCL: never through a symlink at the name, and never over an existing file.
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      // The umask may have removed bits from the mode openSync created the file with.
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
    // Replaces a file or a symlink at `to`, without following it.
    renameSync(temp, to);
  } catch (error) {
    removeFile(temp);
    throw error;
  }
}

/** Removes `path`; false when it was not there. */
export function removeFile(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if (codeOf(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}
