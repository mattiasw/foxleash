import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";

export type Platform = "linux" | "darwin";

/** The supported systems, as messages name them. */
export const SUPPORTED_SYSTEMS = "Linux and macOS";

/**
 * What the path functions need to know about the system. Only macOS reads the OS home, which is
 * always an absolute path: `supportedSystem` refuses another.
 */
export type System = { platform: "linux" } | { platform: "darwin"; osHome: string };

export interface SystemProcess {
  platform: NodeJS.Platform;
  getuid?: () => number;
}

/** The system and uid when `proc` runs on Linux or macOS with getuid, else undefined. */
export function supportedSystem(
  proc: SystemProcess,
  readOsHome: () => string = osHomeOf,
): { system: System; uid: number } | undefined {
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
