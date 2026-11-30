import { lstatSync, mkdirSync, readdirSync, type Stats, statSync } from "node:fs";
import path from "node:path";
import { applicationSupport, runningSystem, type System } from "./platform.ts";
import { type PathFlavour, pathFlavour } from "./save-file.ts";

export type SocketDirSource = "XDG_RUNTIME_DIR" | "/run/user" | "Application Support" | "/tmp";

export interface SocketDirResolution {
  dir: string;
  source: SocketDirSource;
  /**
   * Only for "Application Support": the `foxleash` folder above `dir`, which the host makes
   * before `dir` and every reader checks too.
   */
  parent?: string;
  skipped: string[];
}

export type SocketDirCheck = { ok: true } | { ok: false; reason: string };

export interface SocketEntry {
  path: string;
  pid: number;
  mtimeMs: number;
}

export class SocketDirError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SocketDirError";
  }
}

const SOCKET_NAME = /^([1-9][0-9]{0,9})\.sock$/;
const MAX_PID = 0x7fffffff;
const MISSING = "does not exist";
// macOS's sun_path holds 104 bytes, the last one the NUL.
const SUN_PATH_BYTES = 103;

export function resolveSocketDir(
  env: NodeJS.ProcessEnv,
  uid: number,
  system: System = runningSystem(),
  runUserBase = "/run/user",
): SocketDirResolution {
  const flavour = pathFlavour(system.platform);
  const skipped: string[] = [];
  const value = env.XDG_RUNTIME_DIR;
  if (value === "") {
    skipped.push("XDG_RUNTIME_DIR is empty");
  } else if (value !== undefined && !flavour.isAbsolute(value)) {
    skipped.push(`XDG_RUNTIME_DIR ${value} is not an absolute path`);
  } else if (value !== undefined) {
    // Checked on the same normalised string the result is built from.
    const base = flavour.resolve(value);
    const check = checkSocketDir(base, uid);
    if (check.ok) {
      return { dir: flavour.join(base, "foxleash"), source: "XDG_RUNTIME_DIR", skipped };
    }
    skipped.push(`XDG_RUNTIME_DIR ${base} ${check.reason}`);
  }
  if (system.platform === "darwin") {
    const support = applicationSupportCandidate(system.osHome, uid, flavour, skipped);
    if (support !== undefined) {
      return support;
    }
  } else {
    const base = flavour.join(runUserBase, String(uid));
    const check = checkSocketDir(base, uid);
    if (check.ok) {
      return { dir: flavour.join(base, "foxleash"), source: "/run/user", skipped };
    }
    skipped.push(`${base} ${check.reason}`);
  }
  // Literal /tmp, not os.tmpdir(): Firefox and the MCP client can give their children different
  // TMPDIRs, and both ends must agree.
  return { dir: `/tmp/foxleash-${uid}`, source: "/tmp", skipped };
}

/**
 * The macOS runtime folder, unless a socket in it could be too long, a level of it that exists is
 * not private, or another user could rename one: the account's home folder, `Library` and
 * `Application Support` must be the user's and writable by no one else. Decided from the path and
 * the folders alone, so the host and every reader agree without knowing each other's pid. A
 * missing level is fine: the host creates `foxleash` and `run`.
 */
function applicationSupportCandidate(
  osHome: string,
  uid: number,
  flavour: PathFlavour,
  skipped: string[],
): SocketDirResolution | undefined {
  const dir = applicationSupportSocketDir(osHome);
  const parent = flavour.dirname(dir);
  if (Buffer.byteLength(socketPath(dir, MAX_PID)) > SUN_PATH_BYTES) {
    skipped.push(`${dir} would make socket paths longer than ${SUN_PATH_BYTES} bytes`);
    return undefined;
  }
  const above = homeLevelsProblem(osHome, flavour.dirname(parent), uid);
  if (above !== undefined) {
    skipped.push(above);
    return undefined;
  }
  for (const level of [parent, dir]) {
    const check = checkSocketDir(level, uid);
    if (check.ok) {
      continue;
    }
    if (check.reason === MISSING) {
      break;
    }
    skipped.push(`${level} ${check.reason}`);
    return undefined;
  }
  return { dir, source: "Application Support", parent, skipped };
}

/** `<OS home>/Library/Application Support/foxleash/run`. */
export function applicationSupportSocketDir(osHome: string): string {
  return path.posix.join(applicationSupport(osHome), "foxleash", "run");
}

/** Why another user could rename a folder from `osHome` down to `support`, or undefined. */
function homeLevelsProblem(osHome: string, support: string, uid: number): string | undefined {
  for (const level of [osHome, path.posix.dirname(support), support]) {
    let stats: Stats;
    try {
      // The home folder may be a symlink, as HOME may; a symlink below it is refused.
      stats = level === osHome ? statSync(level) : lstatSync(level);
    } catch (error: unknown) {
      const code = errorCode(error);
      return code === "ENOENT" ? undefined : `${level} cannot be read: ${code}`;
    }
    const reason = writableFolderReason(stats, uid);
    if (reason !== undefined) {
      return `${level} ${reason}`;
    }
  }
  return undefined;
}

/** Why another user could change what the folder holds, or undefined. */
export function writableFolderReason(stats: Stats, uid: number | undefined): string | undefined {
  if (!stats.isDirectory()) {
    return "is not a directory";
  }
  if (stats.uid !== uid) {
    return `belongs to uid ${stats.uid}, not you (uid ${uid})`;
  }
  if ((stats.mode & 0o022) !== 0) {
    const mode = (stats.mode & 0o777).toString(8).padStart(3, "0");
    return `can be written by other users (mode 0${mode})`;
  }
  return undefined;
}

export function checkSocketDir(dir: string, uid: number): SocketDirCheck {
  try {
    // Resolved, so a trailing slash or /. cannot make lstat follow a symlink.
    return checkStats(lstatSync(path.resolve(dir)), uid);
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      return { ok: false, reason: MISSING };
    }
    return { ok: false, reason: `cannot be read: ${code}` };
  }
}

function checkStats(stats: Stats, uid: number): SocketDirCheck {
  if (!stats.isDirectory()) {
    return { ok: false, reason: "is not a directory" };
  }
  if (stats.uid !== uid) {
    return { ok: false, reason: `belongs to uid ${stats.uid}, not you (uid ${uid})` };
  }
  // A named-user ACL entry is limited by the ACL mask, which stat reports as the group bits.
  if ((stats.mode & 0o077) !== 0) {
    const mode = (stats.mode & 0o777).toString(8).padStart(3, "0");
    return { ok: false, reason: `is open to other users (mode 0${mode})` };
  }
  return { ok: true };
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const { code } = error;
    if (typeof code === "string") {
      return code;
    }
  }
  return "UNKNOWN";
}

export function ensureSocketDir(dir: string, uid: number): void {
  const target = path.resolve(dir);
  try {
    // Not recursive: the base must already exist. A planted symlink gives EEXIST, then the check
    // refuses it.
    mkdirSync(target, { mode: 0o700 });
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code !== "EEXIST") {
      throw new SocketDirError(sentence(target, `cannot be created: ${code}`));
    }
  }
  const check = checkSocketDir(target, uid);
  if (!check.ok) {
    throw new SocketDirError(sentence(target, check.reason));
  }
}

function sentence(dir: string, reason: string): string {
  return `The Foxleash socket directory ${dir} ${reason}; remove it, or set XDG_RUNTIME_DIR to a private directory, and try again.`;
}

export function socketPath(dir: string, pid: number): string {
  return path.join(dir, `${pid}.sock`);
}

export function listSockets(dir: string, uid: number, parent?: string): SocketEntry[] {
  // A folder another user can rename makes everything below it theirs.
  if (parent !== undefined && !privateDirExists(parent, uid)) {
    return [];
  }
  const target = path.resolve(dir);
  // The entry checks below mean nothing in a directory another user can swap.
  if (!privateDirExists(target, uid)) {
    return [];
  }
  const entries: SocketEntry[] = [];
  for (const name of readNames(target)) {
    const pid = pidFromName(name);
    if (pid === undefined) {
      continue;
    }
    const entryPath = path.join(target, name);
    try {
      const stats = lstatSync(entryPath);
      if (stats.isSocket() && stats.uid === uid) {
        entries.push({ path: entryPath, pid, mtimeMs: stats.mtimeMs });
      }
    } catch {
      // Vanished since readdir, or cannot be verified as the user's socket: not offered.
    }
  }
  return entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** True for a private folder of the user, false for a missing one; throws for anything else. */
function privateDirExists(dir: string, uid: number): boolean {
  const target = path.resolve(dir);
  const check = checkSocketDir(target, uid);
  if (check.ok) {
    return true;
  }
  if (check.reason === MISSING) {
    return false;
  }
  throw new SocketDirError(sentence(target, check.reason));
}

function readNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (error: unknown) {
    throw new SocketDirError(sentence(dir, `cannot be read: ${errorCode(error)}`));
  }
}

function pidFromName(name: string): number | undefined {
  const match = SOCKET_NAME.exec(name);
  if (match === null) {
    return undefined;
  }
  const pid = Number(match[1]);
  return pid <= MAX_PID ? pid : undefined;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return errorCode(error) !== "ESRCH";
  }
}
