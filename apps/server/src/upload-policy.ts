import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { lstat, open, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { queryRegistryValue } from "./registry.ts";
import type { Run } from "./run-command.ts";
import { codeOf, hasDotPart, isInside, type PathFlavour, pathFlavour } from "./save-file.ts";
import {
  hasDeviceName,
  hasStream,
  hasTrailingDotOrSpace,
  isDevicePath,
  isUncPath,
} from "./windows-paths.ts";

export interface UploadFolders {
  folders: string[];
  notes: { folder: string; reason: string }[];
}

export type ReadResult =
  | { ok: true; path: string; name: string; bytes: Buffer }
  | { ok: false; reason: string };

/** What `readAllowedFile` needs of an open file; `FileHandle` is one. */
export interface ReadHandle {
  fd: number;
  stat(): Promise<{
    isFile(): boolean;
    size: number;
    nlink: number;
    mtimeMs: number;
    ctimeMs: number;
    birthtimeMs: number;
  }>;
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

/** A file's identity: its device and inode, or volume and file index on Windows. */
export interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

export interface ReadContext {
  cwd: string | undefined;
  home: string;
  /** What is left of UPLOAD_MAX_BYTES for this call. */
  remaining: number;
  /**
   * The files of downloads the extension's file guard refused and could not remove; refused
   * whatever path names them. Required, so that no caller skips the check by leaving it out.
   */
  unremoved: readonly FileIdentity[];
  open?: (file: string, flags: number) => Promise<ReadHandle>;
  /** Finds the requested path's real path before the open. */
  realpath?: (file: string) => Promise<string>;
  /** The epoch clock a file's times are compared with. */
  now?: () => number;
  platform?: NodeJS.Platform;
}

/** The folders and path rules a path is judged by. */
interface Policy {
  folders: readonly string[];
  realFolders: readonly string[];
  platform: NodeJS.Platform;
  flavour: PathFlavour;
  /** Where macOS and Windows apps keep their data, which a dot folder holds on Linux. */
  appData: string | undefined;
}

/**
 * A file saved or changed less than this long ago is refused: a file guard in the extension may
 * still be removing it, after the fact, when a page in the agent's tabs got it saved. It removes
 * such a file again later (`REMOVE_AGAIN_MS` in the extension's `file-guard.ts`), so this must stay
 * above the last of those delays; a test of the extension holds it there.
 */
export const FRESH_FILE_MS = 5_000;

const KEY_EXTENSIONS = new Set([
  "pem",
  "key",
  "p12",
  "pfx",
  "ppk",
  "jks",
  "keystore",
  "kdbx",
  "keytab",
  "skr",
]);
// Text only a private key's own file format holds, matched raw and as base64 (a kubeconfig's
// client-key-data is a base64 PEM key).
const PRIVATE_KEY_MARKERS = [
  "PRIVATE KEY-----", // PEM: PKCS#1, PKCS#8 (also encrypted), SEC1, OpenSSH
  "PRIVATE KEY BLOCK-----", // an armored OpenPGP secret key
  "PRIVATE KEY ----", // an SSH2 key as ssh.com and PuTTYgen write it
  "PuTTY-User-Key-File-", // a PuTTY .ppk key
  "AGE-SECRET-KEY-", // an age identity
  "openssh-key-v1\u0000", // an OpenSSH key's own bytes, also without its PEM lines
].flatMap((marker) => [marker, ...base64Forms(marker)]);
// The smallest real secret key packet body is larger; keeps small binary data, such as
// MessagePack arrays, from matching.
const MIN_KEY_BODY = 40;
// O_NONBLOCK: opening a FIFO swapped in after the pre-check would otherwise hang the server.
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOCTTY | constants.O_NONBLOCK;
// xdg-user-dirs writes well under 1 KiB.
const MAX_USER_DIRS_BYTES = 64 * 1024;
const DOWNLOAD_LINE = /^[ \t]*XDG_DOWNLOAD_DIR[ \t]*=[ \t]*"/;
// The Downloads known folder (FOLDERID_Downloads), where Windows keeps it for this user.
const SHELL_FOLDERS =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders";
const DOWNLOADS_VALUE = "{374DE290-123F-4565-9164-39C4925E467B}";
const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;
const TYPES = new Map([
  ["pdf", "application/pdf"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["svg", "image/svg+xml"],
  ["txt", "text/plain"],
  ["csv", "text/csv"],
  ["json", "application/json"],
  ["html", "text/html"],
  ["htm", "text/html"],
  ["zip", "application/zip"],
  ["doc", "application/msword"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["xls", "application/vnd.ms-excel"],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["mp3", "audio/mpeg"],
  ["mp4", "video/mp4"],
]);

const NUL = "contains a NUL character; give a path without one.";
const RELATIVE_WITHOUT_CWD =
  "is a relative path, and the folder Foxleash was started in no longer exists; give an absolute path.";
const DOT_NAME =
  "has a folder or file name starting with a dot below its upload folder; Foxleash never uploads those.";
const KEY_NAME = "is named like a key file; Foxleash never uploads those.";
const PRIVATE_KEY = "holds a private key; Foxleash never uploads those.";
const NOT_FILE = "is not a regular file; Foxleash uploads only files.";
const MISSING = "does not exist.";
const UNREADABLE = "cannot be read.";
const CHANGED = "changed while Foxleash read it; try again.";
const FRESH = "was saved or changed a moment ago; try again in a few seconds.";
const UNREMOVED =
  "is a download Foxleash refused and could not remove; it stays refused until the user deletes it.";
const TOO_LARGE = "would bring this upload over 10 MB, the most Foxleash uploads in one call.";
const DEVICE_PATH =
  "starts with \\\\?\\, \\\\.\\ or \\??\\, which Windows passes on unchecked; give a plain file path.";
const STREAM = "names an alternate data stream; give a plain file path.";
const TRAILING =
  "has a folder or file name ending in a dot or a space, which Windows drops; give the name without it.";
const DEVICE_NAME = "names a Windows device such as CON or NUL; Foxleash uploads only files.";
const APP_DATA =
  "is in the folder where your apps keep their data; Foxleash never uploads from it.";
const HOME_NOTE = "is your home folder or contains it, so it would cover your whole home folder";
const DOT_NOTE = "is inside a folder whose name starts with a dot";
const APP_DATA_NOTE = "is inside the folder where your apps keep their data";
const NETWORK_NOTE = "is a network folder; add it with FOXLEASH_UPLOAD_DIRS to upload from it";

/**
 * The folders uploads may read from, and a note for each folder left out. `FOXLEASH_UPLOAD_DIRS`
 * replaces the defaults, also when none of its entries is usable; the defaults are the folder
 * Foxleash was started in and the desktop's download folder, each unless it covers the whole home
 * folder, lies in a folder whose name starts with a dot or in the folder where macOS or Windows
 * apps keep their data, or is a network folder on Windows. The download folder is
 * `XDG_DOWNLOAD_DIR` in `user-dirs.dirs` on Linux, the Downloads known folder on Windows, and
 * `~/Downloads` otherwise or when those name none.
 */
export async function uploadFolders(ctx: {
  env: NodeJS.ProcessEnv;
  cwd: string | undefined;
  home: string;
  platform?: NodeJS.Platform;
  run?: Run;
}): Promise<UploadFolders> {
  const platform = ctx.platform ?? process.platform;
  const configured = ctx.env.FOXLEASH_UPLOAD_DIRS;
  if (configured !== undefined && configured !== "") {
    return configuredFolders(configured, ctx.home, platform);
  }
  return defaultFolders(ctx, platform);
}

/**
 * Reads `requested` when it is a regular file inside one of `folders` with no name below the
 * folder starting with a dot and no key-shaped name, is none of the files in `ctx.unremoved`, was
 * not saved or changed in the last FRESH_FILE_MS, fits in `ctx.remaining`, and whose bytes hold no
 * private key. The deciding checks run on the real path and the bytes of the descriptor
 * that is read. Never throws for a file-system error: a refusal is one sentence that follows the
 * quoted path.
 */
export async function readAllowedFile(
  requested: string,
  folders: readonly string[],
  ctx: ReadContext,
): Promise<ReadResult> {
  // Before any fs call: open throws a TypeError, not an errno, on a NUL.
  if (requested.includes("\0")) return refused(NUL);
  const platform = ctx.platform ?? process.platform;
  const flavour = pathFlavour(platform);
  const expanded = expandHome(requested, ctx.home, platform);
  if (!isAbsolutePath(expanded, platform) && ctx.cwd === undefined) {
    return refused(RELATIVE_WITHOUT_CWD);
  }
  const resolved = flavour.resolve(ctx.cwd ?? "/", expanded);
  // By string, before any fs call: a network path makes Windows contact its host.
  const windows = platform === "win32" ? windowsProblem(requested, resolved, folders) : undefined;
  if (windows !== undefined) return refused(windows);
  const name = flavour.basename(resolved);
  // Also catches a symlink named like a dotfile or a key that leads to a plain file.
  if (name.startsWith(".")) return refused(DOT_NAME);
  if (keyNamed(name, platform)) return refused(KEY_NAME);
  const policy: Policy = {
    folders,
    realFolders: await existingRealFolders(folders),
    platform,
    flavour,
    appData: await appDataFolder(ctx.home, platform),
  };
  const checked = await preCheck(resolved, policy, ctx.realpath ?? realpath);
  if ("problem" in checked) return refused(checked.problem);
  // Linux reads the descriptor's own path back from /proc. Elsewhere the checked real path is
  // opened, without following a link at its end where the system has O_NOFOLLOW.
  const linux = platform === "linux";
  const openFile = ctx.open ?? openForRead;
  let handle: ReadHandle;
  try {
    handle = linux
      ? await openFile(resolved, OPEN_FLAGS)
      : await openFile(checked.real, OPEN_FLAGS | (constants.O_NOFOLLOW ?? 0));
  } catch (error: unknown) {
    return refused(fileSystemProblem(error));
  }
  try {
    const read = await readOpened(
      handle,
      linux ? undefined : checked.real,
      policy,
      ctx.remaining,
      ctx.unremoved,
      ctx.now ?? Date.now,
    );
    return "reason" in read
      ? refused(read.reason)
      : { ok: true, path: read.path, name, bytes: read.bytes };
  } catch (error: unknown) {
    return refused(fileSystemProblem(error));
  } finally {
    await handle.close().catch(ignore);
  }
}

/**
 * The identities of the files at `paths`, following links, as Firefox's path can run through a
 * linked folder. A path with no file there any more (deleted, moved or renamed) is left out; any
 * other failure gives undefined, and the caller then refuses the upload.
 */
export async function fileIdentities(
  paths: readonly string[],
): Promise<FileIdentity[] | undefined> {
  const found = await Promise.all(
    paths.map(async (file): Promise<FileIdentity | "gone" | "unknown"> => {
      try {
        const { dev, ino } = await stat(file, { bigint: true });
        return { dev, ino };
      } catch (error: unknown) {
        const code = codeOf(error);
        return code === "ENOENT" || code === "ENOTDIR" ? "gone" : "unknown";
      }
    }),
  );
  if (found.includes("unknown")) return undefined;
  return found.filter((identity) => typeof identity === "object");
}

/** The MIME type for a file name's extension, or "" for one not in the map. */
export function fileType(name: string): string {
  return TYPES.get(path.extname(name).slice(1).toLowerCase()) ?? "";
}

function configuredFolders(
  configured: string,
  home: string,
  platform: NodeJS.Platform,
): UploadFolders {
  const flavour = pathFlavour(platform);
  const folders: string[] = [];
  const notes: UploadFolders["notes"] = [];
  for (const entry of configured.split(flavour.delimiter)) {
    if (entry === "") continue;
    const expanded = expandHome(entry, home, platform);
    if (isAbsolutePath(expanded, platform)) {
      folders.push(flavour.resolve(expanded));
    } else {
      notes.push({ folder: entry, reason: "is not an absolute path" });
    }
  }
  return { folders, notes };
}

async function defaultFolders(
  ctx: { env: NodeJS.ProcessEnv; cwd: string | undefined; home: string; run?: Run },
  platform: NodeJS.Platform,
): Promise<UploadFolders> {
  const flavour = pathFlavour(platform);
  const folders: string[] = [];
  const notes: UploadFolders["notes"] = [];
  const candidates: string[] = [];
  if (ctx.cwd === undefined) {
    notes.push({ folder: "the folder Foxleash was started in", reason: "no longer exists" });
  } else {
    candidates.push(flavour.resolve(ctx.cwd));
  }
  candidates.push(await downloadFolder(ctx.env, ctx.home, platform, ctx.run));
  const realHome = realOrResolved(ctx.home, flavour);
  const appData = appDataIn(realHome, platform);
  for (const candidate of candidates) {
    // Decided before realpath, which would contact the host.
    if (platform === "win32" && /^[\\/]{2}/.test(candidate)) {
      notes.push({ folder: candidate, reason: NETWORK_NOTE });
      continue;
    }
    const real = realOrResolved(candidate, flavour);
    if (inFolder(realHome, real, flavour)) {
      notes.push({ folder: candidate, reason: HOME_NOTE });
    } else if (hasDotPart(real.slice(flavour.parse(real).root.length), flavour)) {
      notes.push({ folder: candidate, reason: DOT_NOTE });
    } else if (appData !== undefined && inFolder(real, appData, flavour)) {
      notes.push({ folder: candidate, reason: APP_DATA_NOTE });
    } else {
      folders.push(candidate);
    }
  }
  return { folders, notes };
}

/**
 * The desktop's download folder. On Linux `XDG_DOWNLOAD_DIR` from xdg-user-dirs' `user-dirs.dirs`,
 * read as its reference lookup reads it, which Firefox's own lookup follows: the last valid line
 * wins, `~/Downloads` when none is valid. On Windows the Downloads known folder; elsewhere
 * `~/Downloads`.
 */
async function downloadFolder(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
  run: Run | undefined,
): Promise<string> {
  if (platform === "win32") return windowsDownloadFolder(env, home, run);
  if (platform !== "linux") return path.posix.join(home, "Downloads");
  const configured = env.XDG_CONFIG_HOME;
  const config =
    configured !== undefined && path.posix.isAbsolute(configured)
      ? configured
      : path.posix.join(home, ".config");
  const text = readUserDirs(path.posix.join(config, "user-dirs.dirs"));
  let found: string | undefined;
  for (const line of text?.split("\n") ?? []) {
    const folder = downloadLine(line.split("\0")[0] ?? "", home);
    if (folder !== undefined) found = folder;
  }
  return found === undefined ? path.posix.join(home, "Downloads") : path.posix.resolve(found);
}

/**
 * The Downloads known folder from the registry, its `%NAME%` parts expanded from `env`, or
 * `<home>\Downloads` when it is not a drive or network path. `reg.exe` writes in the console's
 * code page, so a value holding a character outside printable ASCII may arrive garbled, or as `?`,
 * which a path cannot hold.
 */
async function windowsDownloadFolder(
  env: NodeJS.ProcessEnv,
  home: string,
  run: Run | undefined,
): Promise<string> {
  const fallback = path.win32.join(home, "Downloads");
  const ctx = run === undefined ? { env } : { env, run };
  const found = await queryRegistryValue(SHELL_FOLDERS, DOWNLOADS_VALUE, ctx);
  if (found === undefined || /[^\x20-\x7E]|[<>"|?*]/.test(found.value)) return fallback;
  const value = found.type === "REG_EXPAND_SZ" ? expandVariables(found.value, env) : found.value;
  if (/%[^%]*%/.test(value)) return fallback;
  if (!DRIVE_ABSOLUTE.test(value) && !isUncPath(value)) return fallback;
  return path.win32.resolve(value);
}

/** Each `%NAME%` replaced by the variable of that name in any case, as Windows looks it up. */
function expandVariables(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/%([^%]+)%/g, (whole: string, name: string) => {
    const key = Object.keys(env).find(
      (candidate) => candidate.toUpperCase() === name.toUpperCase(),
    );
    return (key === undefined ? undefined : env[key]) ?? whole;
  });
}

/** The whole file, or undefined when it is not a regular file, too large or cannot be read. */
function readUserDirs(file: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(file, OPEN_FLAGS);
  } catch {
    return undefined;
  }
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    const buffer = Buffer.alloc(MAX_USER_DIRS_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const bytesRead = readSync(fd, buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    // Not TextDecoder, which drops a leading BOM that the reference lookup sees.
    return length > MAX_USER_DIRS_BYTES ? undefined : buffer.toString("utf8", 0, length);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** The folder a valid `XDG_DOWNLOAD_DIR="..."` line names, by string, not path, joining. */
function downloadLine(line: string, home: string): string | undefined {
  const start = DOWNLOAD_LINE.exec(line);
  if (start === null) return undefined;
  const rest = line.slice(start[0].length);
  if (rest.startsWith("$HOME/")) return `${home}/${unquoted(rest.slice("$HOME/".length))}`;
  return rest.startsWith("/") ? unquoted(rest) : undefined;
}

/** Up to the first unescaped quote or the end; a backslash makes the next character literal. */
function unquoted(value: string): string {
  let result = "";
  for (let i = 0; i < value.length && value[i] !== '"'; i += 1) {
    if (value[i] === "\\" && i + 1 < value.length) i += 1;
    result += value[i];
  }
  return result;
}

/** The real path, or the path as given when it cannot be resolved, such as one not made yet. */
function realOrResolved(folder: string, flavour: PathFlavour): string {
  try {
    // Native: the name as stored, on a file system that ignores case, and no 8.3 alias.
    return realpathSync.native(folder);
  } catch {
    return flavour.resolve(folder);
  }
}

/** The folder where macOS or Windows apps keep their data, below the real home folder. */
function appDataIn(realHome: string, platform: NodeJS.Platform): string | undefined {
  if (platform === "darwin") return path.posix.join(realHome, "Library");
  return platform === "win32" ? path.win32.join(realHome, "AppData") : undefined;
}

/** Whether `inner` is `folder` or lies in it. */
function inFolder(inner: string, folder: string, flavour: PathFlavour): boolean {
  const relative = flavour.relative(folder, inner);
  return relative === "" || isInside(relative, flavour);
}

function expandHome(given: string, home: string, platform: NodeJS.Platform): string {
  if (given === "~") return home;
  const tilde = given.startsWith("~/") || (platform === "win32" && given.startsWith("~\\"));
  return tilde ? pathFlavour(platform).join(home, given.slice(2)) : given;
}

/**
 * On Windows only a drive path (`C:\`) or a network or device path with a host and a share
 * (`\\host\share`, `\\?\C:`): `\x`, `C:x` and `\\x` take their drive or folder from the process.
 */
function isAbsolutePath(given: string, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return path.posix.isAbsolute(given);
  return DRIVE_ABSOLUTE.test(given) || /^[\\/]{2}[^\\/]+[\\/]+[^\\/]/.test(given);
}

/** Why Windows path forms that slip past the name rules or reach the network are refused. */
function windowsProblem(
  requested: string,
  resolved: string,
  folders: readonly string[],
): string | undefined {
  // The requested string too: `\??\` loses its prefix when resolved.
  if (isDevicePath(requested) || isDevicePath(resolved)) return DEVICE_PATH;
  const held = folders.some((folder) => holds(folder, resolved));
  if (isUncPath(resolved) && !held) return outside(folders);
  return windowsNameProblem(resolved);
}

/**
 * Whether `folder` holds `resolved` on the same host and share, alike but for the case of ASCII
 * letters: `path.win32.relative` also lower-cases the Kelvin sign `K`, which names another host.
 */
function holds(folder: string, resolved: string): boolean {
  const relative = path.win32.relative(folder, resolved);
  const root = (given: string) =>
    path.win32.parse(given).root.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return relative !== "" && isInside(relative, path.win32) && root(folder) === root(resolved);
}

/** Names Win32 reads as something else: a stream, a shortened name, a device. */
function windowsNameProblem(given: string): string | undefined {
  if (hasStream(given)) return STREAM;
  if (hasTrailingDotOrSpace(given)) return TRAILING;
  return hasDeviceName(given) ? DEVICE_NAME : undefined;
}

/**
 * Key-shaped as written, and, where the file system folds case, also once upper-cased: APFS and
 * NTFS open `secring.gpg` for `ſecring.gpg`, which lower-casing alone leaves as it is.
 */
function keyNamed(name: string, platform: NodeJS.Platform): boolean {
  return keyShaped(name) || (platform !== "linux" && keyShaped(name.toUpperCase()));
}

/**
 * `id_*`, `krb5cc*` (Kerberos credential caches), `secring*` (PGP and GnuPG secret keyrings), or
 * a key extension anywhere after the first part: `server.pem.bak`, `tls.key~`.
 */
function keyShaped(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.startsWith("id_") ||
    lower.startsWith("krb5cc") ||
    lower.startsWith("secring") ||
    lower
      .split(".")
      .slice(1)
      .some((extension) => KEY_EXTENSIONS.has(extension.replace(/~+$/, "")))
  );
}

/** The real paths of the folders that exist now. */
async function existingRealFolders(folders: readonly string[]): Promise<string[]> {
  const real = await Promise.all(folders.map((folder) => realpath(folder).catch(ignore)));
  return real.filter((folder) => folder !== undefined);
}

/** The app-data folder below the real home folder; Linux has none outside its dot folders. */
async function appDataFolder(home: string, platform: NodeJS.Platform): Promise<string | undefined> {
  if (platform !== "darwin" && platform !== "win32") return undefined;
  const realHome = await realpath(home).catch(() => pathFlavour(platform).resolve(home));
  return appDataIn(realHome, platform);
}

/**
 * The real path when the path passes, else why it is refused before it is opened: opening a
 * device can have side effects, and an open's error would tell which paths outside the folders
 * exist.
 */
async function preCheck(
  resolved: string,
  policy: Policy,
  realpathOf: (file: string) => Promise<string>,
): Promise<{ real: string } | { problem: string }> {
  let real: string;
  let isFile: boolean;
  try {
    real = await realpathOf(resolved);
    // The name on disk can differ from the one given, through an 8.3 alias or a link.
    const windows = policy.platform === "win32" ? windowsNameProblem(real) : undefined;
    if (windows !== undefined) return { problem: windows };
    isFile = (await stat(real)).isFile();
  } catch (error: unknown) {
    const wouldBe = await realPrefixed(resolved, policy.flavour);
    return { problem: missingProblem(error, wouldBe, policy) };
  }
  const problem = placeProblem(real, policy) ?? (isFile ? undefined : NOT_FILE);
  return problem === undefined ? { real } : { problem };
}

/**
 * `resolved` with its longest leading part that exists replaced by that part's real path, so a
 * link inside a folder to a folder outside it does not make a missing path look inside.
 */
async function realPrefixed(resolved: string, flavour: PathFlavour): Promise<string> {
  const rest: string[] = [];
  // Up to the root, which is its own parent: `/`, `C:\` or `\\host\share\`.
  for (let head = resolved; flavour.dirname(head) !== head; head = flavour.dirname(head)) {
    const real = await realpath(head).catch(ignore);
    if (real !== undefined) return flavour.join(real, ...rest);
    rest.unshift(flavour.basename(head));
  }
  return flavour.join(flavour.parse(resolved).root, ...rest);
}

/**
 * A path that cannot be resolved says "outside" unless `wouldBe` lies in a folder, and is refused
 * by its place when every folder it lies in refuses it there.
 */
function missingProblem(error: unknown, wouldBe: string, policy: Policy): string {
  const { flavour } = policy;
  const refusals = [...policy.folders, ...policy.realFolders].flatMap((folder) => {
    const relative = flavour.relative(folder, wouldBe);
    if (relative === "" || !isInside(relative, flavour)) return [];
    return [placeRefusal(folder, relative, wouldBe, policy)];
  });
  if (refusals.length === 0) return outside(policy.folders);
  if (refusals.includes(undefined)) return fileSystemProblem(error);
  return refusals.includes(DOT_NAME) ? DOT_NAME : APP_DATA;
}

/** Why `folder` does not hold the path at `relative` below it, or undefined when it does. */
function placeRefusal(
  folder: string,
  relative: string,
  file: string,
  policy: Policy,
): string | undefined {
  const { appData, flavour } = policy;
  if (hasDotPart(relative, flavour)) return DOT_NAME;
  // A folder inside the app-data folder serves its own files, as a dot folder does.
  const refused =
    appData !== undefined &&
    inFolder(file, appData, flavour) &&
    !inFolder(folder, appData, flavour);
  return refused ? APP_DATA : undefined;
}

/**
 * Why a file at real path `real` is not one uploads may read, or undefined: some folder must
 * hold it with no name below the folder starting with a dot, not in the app-data folder unless
 * the folder is, and its real name is not key-shaped.
 */
function placeProblem(real: string, policy: Policy): string | undefined {
  const { flavour } = policy;
  const refusals: string[] = [];
  for (const folder of policy.realFolders) {
    const relative = flavour.relative(folder, real);
    if (relative === "" || !isInside(relative, flavour)) continue;
    const refusal = placeRefusal(folder, relative, real, policy);
    if (refusal === undefined) {
      return keyNamed(flavour.basename(real), policy.platform) ? KEY_NAME : undefined;
    }
    refusals.push(refusal);
  }
  if (refusals.length === 0) return outside(policy.folders);
  return refusals.includes(DOT_NAME) ? DOT_NAME : APP_DATA;
}

async function readOpened(
  handle: ReadHandle,
  checked: string | undefined,
  policy: Policy,
  remaining: number,
  unremoved: readonly FileIdentity[],
  now: () => number,
): Promise<{ path: string; bytes: Buffer } | { reason: string }> {
  // The descriptor's own path, so a symlink swapped after the pre-check cannot change what is
  // read; it also holds against a folder swapped at that moment. Only Linux has /proc: macOS and
  // Windows instead tie the descriptor to the checked path.
  const real =
    checked === undefined
      ? await readlink(`/proc/self/fd/${handle.fd}`)
      : await stillAt(handle.fd, checked);
  if (real === undefined) return { reason: CHANGED };
  const problem = placeProblem(real, policy);
  if (problem !== undefined) return { reason: problem };
  // Also refuses a descriptor whose link is no path, such as a pipe's "pipe:[...]".
  const info = await handle.stat();
  if (!info.isFile()) return { reason: NOT_FILE };
  // Deleted after the open: its link then ends in " (deleted)", so the name checks miss it.
  if (info.nlink === 0) return { reason: CHANGED };
  // Before the freshness check, so a file the guard could not remove gets its own reason.
  const { dev, ino } = fstatSync(handle.fd, { bigint: true });
  if (unremoved.some((file) => file.dev === dev && file.ino === ino)) return { reason: UNREMOVED };
  // ctime becomes now on any change and cannot be set back as mtime can; a file system with no
  // birth time gives 0. An mtime ahead of the clock, as an unpacked archive can have, is left
  // out: the ctime of setting it still counts.
  const at = now();
  const mtimeMs = info.mtimeMs > at ? 0 : info.mtimeMs;
  if (at - Math.max(mtimeMs, info.ctimeMs, info.birthtimeMs) < FRESH_FILE_MS) {
    return { reason: FRESH };
  }
  if (info.size > remaining) return { reason: TOO_LARGE };
  const bytes = Buffer.alloc(info.size);
  let offset = 0;
  while (offset < info.size) {
    const { bytesRead } = await handle.read(bytes, offset, info.size - offset, offset);
    if (bytesRead === 0) return { reason: CHANGED };
    offset += bytesRead;
  }
  const { bytesRead: beyond } = await handle.read(Buffer.alloc(1), 0, 1, info.size);
  if (beyond > 0) return { reason: CHANGED };
  if (holdsPrivateKey(bytes)) return { reason: PRIVATE_KEY };
  return { path: real, bytes };
}

/**
 * The checked real path when the descriptor is the file there, found again without following a
 * link at its end, and the path still leads there; else undefined.
 */
async function stillAt(fd: number, real: string): Promise<string | undefined> {
  const opened = fstatSync(fd, { bigint: true });
  const there = await lstat(real, { bigint: true }).catch(ignore);
  if (there === undefined || opened.dev !== there.dev || opened.ino !== there.ino) return undefined;
  return (await realpath(real).catch(ignore)) === real ? real : undefined;
}

function holdsPrivateKey(bytes: Buffer): boolean {
  return (
    startsWithSecretKeyPacket(bytes) || PRIVATE_KEY_MARKERS.some((marker) => bytes.includes(marker))
  );
}

/** Whether the file starts with an OpenPGP Secret-Key or Secret-Subkey packet that fits in it. */
function startsWithSecretKeyPacket(bytes: Buffer): boolean {
  const packet = firstPacket(bytes);
  if (packet === undefined || (packet.tag !== 5 && packet.tag !== 7)) return false;
  if (packet.length < MIN_KEY_BODY || packet.start + packet.length > bytes.length) return false;
  const version = bytes[packet.start];
  return version !== undefined && version >= 2 && version <= 6;
}

// RFC 9580 section 4.2: an old- or new-format packet header with a definite length.
function firstPacket(bytes: Buffer): { tag: number; start: number; length: number } | undefined {
  const first = bytes[0];
  if (first === undefined || (first & 0x80) === 0) return undefined;
  if ((first & 0x40) === 0) {
    const size = [1, 2, 4][first & 0x03];
    if (size === undefined || bytes.length < 1 + size) return undefined;
    const length =
      size === 1 ? bytes.readUInt8(1) : size === 2 ? bytes.readUInt16BE(1) : bytes.readUInt32BE(1);
    return { tag: (first >> 2) & 0x0f, start: 1 + size, length };
  }
  const tag = first & 0x3f;
  const octet = bytes[1];
  if (octet === undefined) return undefined;
  if (octet < 192) return { tag, start: 2, length: octet };
  if (octet <= 223) {
    const second = bytes[2];
    if (second === undefined) return undefined;
    return { tag, start: 3, length: ((octet - 192) << 8) + second + 192 };
  }
  if (octet === 255 && bytes.length >= 6) return { tag, start: 6, length: bytes.readUInt32BE(2) };
  return undefined;
}

/**
 * `marker` (ASCII) as it shows inside base64 wherever it starts in a 3-byte group: the
 * encoding of the whole groups it fills after skipping 0, 1 or 2 of its bytes.
 */
function base64Forms(marker: string): string[] {
  return [0, 1, 2].map((skip) => {
    const whole = marker.length - ((marker.length - skip) % 3);
    return Buffer.from(marker.slice(skip, whole)).toString("base64");
  });
}

function openForRead(file: string, flags: number): Promise<ReadHandle> {
  return open(file, flags);
}

function fileSystemProblem(error: unknown): string {
  const code = codeOf(error);
  return code === "ENOENT" || code === "ENOTDIR" ? MISSING : UNREADABLE;
}

function outside(folders: readonly string[]): string {
  const list = folders.length === 0 ? "none" : folders.join(", ");
  return `is outside the upload folders (${list}); the user can change them with FOXLEASH_UPLOAD_DIRS.`;
}

function refused(reason: string): ReadResult {
  return { ok: false, reason };
}

function ignore(): undefined {
  return undefined;
}
