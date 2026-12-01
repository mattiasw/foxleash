import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";

// Unix socket paths must fit sun_path, which macOS's long tmpdir leaves no room for. Windows has
// no /tmp, and GitHub's runners give TEMP in its short 8.3 form, which the native realpath the
// code under test uses expands.
export const TEMP_ROOT = process.platform === "win32" ? realpathSync.native(tmpdir()) : "/tmp";
