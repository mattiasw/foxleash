import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { DRIVE_PATH } from "./host-files.ts";
import { isInside } from "./save-file.ts";

export type Platform = "linux" | "darwin" | "win32";

/** The supported systems, as messages name them. */
export const SUPPORTED_SYSTEMS = "Linux, macOS and Windows";

/**
 * What the path functions need to know about the system. Only macOS and Windows read the OS
 * home, which is always an absolute path: `supportedSystem` refuses another.
 */
export type PosixSystem = { platform: "linux" } | { platform: "darwin"; osHome: string };

export type WindowsSystem = { platform: "win32"; osHome: string; localAppData: string };

export type System = PosixSystem | WindowsSystem;

export interface SystemProcess {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  getuid?: () => number;
}

/** Windows has no uid: the folder ACLs, read by SID, stand in for owner checks there. */
export type SupportedSystem =
  | { system: PosixSystem; uid: number }
  | { system: WindowsSystem; uid?: undefined };

/** The system, and the uid on Linux and macOS, when `proc` runs on one of them; else undefined. */
export function supportedSystem(
  proc: SystemProcess,
  readOsHome: () => string = osHomeOf,
): SupportedSystem | undefined {
  if (proc.platform === "win32") {
    const osHome = readOsHome();
    if (!DRIVE_PATH.test(osHome)) {
      throw new Error(
        `your account's home folder ${JSON.stringify(osHome)} is not an absolute path`,
      );
    }
    return {
      system: { platform: "win32", osHome, localAppData: localAppDataOf(proc.env, osHome) },
    };
  }
  if (proc.getuid === undefined) {
    return undefined;
  }
  if (proc.platform === "linux") {
    // Never the OS home here: os.userInfo() throws for a uid without a passwd entry.
    return { system: { platform: "linux" }, uid: proc.getuid() };
  }
  if (proc.platform !== "darwin") {
    return undefined;
  }
  const osHome = readOsHome();
  if (!path.posix.isAbsolute(osHome)) {
    throw new Error(`your account's home folder ${JSON.stringify(osHome)} is not an absolute path`);
  }
  return { system: { platform: "darwin", osHome }, uid: proc.getuid() };
}

/**
 * LOCALAPPDATA when it is a plain, normalized drive path inside the account's profile, else
 * `<osHome>\AppData\Local`. Outside the profile, an account allowed to rename children of a
 * folder above it could swap the launcher's folder. Local, not Roaming: a roaming profile would
 * copy a machine-specific Node.js path to other machines.
 */
export function localAppDataOf(env: NodeJS.ProcessEnv, osHome: string): string {
  const value = env.LOCALAPPDATA;
  if (
    value !== undefined &&
    DRIVE_PATH.test(value) &&
    path.win32.normalize(value) === value &&
    insideProfile(value, osHome)
  ) {
    return value;
  }
  return path.win32.join(osHome, "AppData", "Local");
}

// path.win32.relative folds case beyond ASCII (the Kelvin sign to k), which NTFS does not: the
// leading part must also match with ASCII letters folded alone.
function insideProfile(value: string, osHome: string): boolean {
  const relative = path.win32.relative(osHome, value);
  return (
    relative !== "" &&
    isInside(relative, path.win32) &&
    asciiLower(value.slice(0, osHome.length)) === asciiLower(osHome)
  );
}

/** `text` with only its ASCII letters lower-cased, a fold NTFS agrees with. */
export function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** The running process's system, for callers that do not gate. */
export function runningSystem(): System {
  return supportedSystem(process)?.system ?? { platform: "linux" };
}

/** `<home>/Library/Application Support`. */
export function applicationSupport(home: string): string {
  return path.posix.join(home, "Library", "Application Support");
}

/** The sentence setup prints and doctor warns with, or undefined (Linux, or one folder). */
export function homesDiffer(home: string, system: System): string | undefined {
  if (system.platform !== "darwin" || realFolder(home) === realFolder(system.osHome)) {
    return undefined;
  }
  const { osHome } = system;
  return `HOME is ${home}, but your account's home folder is ${osHome}: Firefox reads the native manifest from ${osHome}, and Foxleash keeps its own files in ${home}`;
}

// Firefox on macOS finds ~/Library through FSFindFolder, which does not read HOME.
export function osHomeOf(): string {
  return userInfo().homedir;
}

/**
 * The folder as the file system names it, or resolved when it is missing: on a case-insensitive
 * volume /Users/Alice and /Users/alice are one folder, and so are a symlink and its target.
 */
export function realFolder(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return path.posix.resolve(folder);
  }
}
