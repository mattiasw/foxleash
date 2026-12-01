import { randomBytes } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import { replaceFile } from "./replace-file.ts";
import { codeOf } from "./save-file.ts";

/** Maps a pipe name to the path a server listens on and a client connects to. */
export type Endpoint = (name: string) => string;

/** Where the hosts of the named-pipe transport keep their host files. */
export interface PipePlace {
  dir: string;
  /** A folder above `dir` that the host makes first and every reader checks too. */
  parent?: string | undefined;
  /** The pipe path of a name; `\\.\pipe\<name>` when absent. */
  endpoint?: Endpoint | undefined;
}

export interface HostFilesResolution {
  dir: string;
  parent: string;
}

export type LevelCheck = { ok: true } | { ok: false; reason: string };

export interface HostFileEntry {
  file: string;
  pid: number;
  mtimeMs: number;
  pipe: string;
  /** Built from the validated pipe name alone, never from a path in the file. */
  path: string;
  key: Buffer;
}

export interface BadHostFile {
  file: string;
  reason: string;
}

export interface HostFiles {
  entries: HostFileEntry[];
  bad: BadHostFile[];
}

export class HostFilesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostFilesError";
  }
}

type HostFileRead =
  | { ok: true; pipe: string; key: Buffer; mtimeMs: number }
  | { ok: false; reason: string }
  | undefined;

export const MISSING = "does not exist";
const HOST_FILE_NAME = /^([1-9][0-9]{0,9})\.json$/;
const MAX_PID = 0x7fffffff;
const PIPE_NAME = /^foxleash-[0-9a-f]{32}$/;
const KEY_HEX = /^[0-9a-f]{64}$/;
const MAX_HOST_FILE_BYTES = 4096;
export const DRIVE_PATH = /^[A-Za-z]:[\\/]/;

/** `\\.\pipe\<name>`, the local pipe namespace: never a pipe on another machine. */
export function windowsPipePath(name: string): string {
  return `\\\\.\\pipe\\${name}`;
}

/**
 * The runtime folder of the named-pipe transport, `<OS home>\AppData\Local\foxleash\hosts`, which
 * only the account can write above. Built from the OS home alone, never from the environment
 * (LOCALAPPDATA, USERPROFILE, XDG_RUNTIME_DIR), so a host Firefox starts and an MCP server a
 * client starts agree, and no variable can move the key to a folder others may open.
 */
export function resolveHostFilesDir(osHome: string): HostFilesResolution {
  if (!DRIVE_PATH.test(osHome)) {
    throw new Error(`your account's home folder ${JSON.stringify(osHome)} is not an absolute path`);
  }
  const parent = path.win32.join(osHome, "AppData", "Local", "foxleash");
  return { dir: path.win32.join(parent, "hosts"), parent };
}

/** A level of the runtime folder must be a folder, not a link: Node reports a junction as one. */
export function checkHostFilesLevel(level: string): LevelCheck {
  let stats: Stats;
  try {
    stats = lstatSync(level);
  } catch (error: unknown) {
    const code = errorCode(error);
    return { ok: false, reason: code === "ENOENT" ? MISSING : `cannot be read: ${code}` };
  }
  // Before the folder check: lstat of a link never says folder either.
  if (stats.isSymbolicLink()) {
    return { ok: false, reason: "is a link, not a folder" };
  }
  if (!stats.isDirectory()) {
    return { ok: false, reason: "is not a directory" };
  }
  return { ok: true };
}

function errorCode(error: unknown): string {
  return String(codeOf(error) ?? "UNKNOWN");
}

/** Makes each missing level, one at a time, and checks each; throws HostFilesError. */
export function ensureHostFilesDir(place: PipePlace): void {
  for (const level of levelsOf(place)) {
    try {
      // Not recursive: the level above must exist. A planted link gives EEXIST, then the check
      // refuses it.
      mkdirSync(level, { mode: 0o700 });
    } catch (error: unknown) {
      const code = errorCode(error);
      if (code !== "EEXIST") {
        throw new HostFilesError(sentence(level, `cannot be created: ${code}`));
      }
    }
    const check = checkHostFilesLevel(level);
    if (!check.ok) {
      throw new HostFilesError(sentence(level, check.reason));
    }
  }
}

/** The parent first: a level a link can redirect makes everything below it someone else's. */
export function levelsOf(place: PipePlace): string[] {
  return place.parent === undefined ? [place.dir] : [place.parent, place.dir];
}

function sentence(dir: string, reason: string): string {
  return `The Foxleash runtime folder ${dir} ${reason}; remove it and try again.`;
}

/** `foxleash-<32 lowercase hex>`, 128 random bits. */
export function newPipeName(): string {
  return `foxleash-${randomBytes(16).toString("hex")}`;
}

/** Writes `<pid>.json` with the pipe name and key, replacing it whole; returns its path. */
export function writeHostFile(dir: string, pid: number, pipe: string, key: Buffer): string {
  const file = hostFilePath(dir, pid);
  replaceFile(file, Buffer.from(JSON.stringify({ pipe, key: key.toString("hex") })));
  return file;
}

export function hostFilePath(dir: string, pid: number): string {
  return path.join(dir, `${pid}.json`);
}

/** The `<pid>.json` names in `dir`, with their pids; throws HostFilesError when unreadable. */
export function hostFileNames(dir: string): { file: string; pid: number }[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error: unknown) {
    throw new HostFilesError(sentence(dir, `cannot be read: ${errorCode(error)}`));
  }
  const found: { file: string; pid: number }[] = [];
  for (const name of names) {
    const match = HOST_FILE_NAME.exec(name);
    if (match === null) {
      continue;
    }
    const pid = Number(match[1]);
    if (pid <= MAX_PID) {
      found.push({ file: hostFilePath(dir, pid), pid });
    }
  }
  return found;
}

/**
 * The host files of `place`, newest first, and the files skipped with why. No folder means no
 * host; a level that is not a plain folder throws HostFilesError, as nothing below it can be
 * trusted.
 */
export function readHostFiles(place: PipePlace): HostFiles {
  for (const level of levelsOf(place)) {
    const check = checkHostFilesLevel(level);
    if (check.ok) {
      continue;
    }
    if (check.reason === MISSING) {
      return { entries: [], bad: [] };
    }
    throw new HostFilesError(sentence(level, check.reason));
  }
  const endpoint = place.endpoint ?? windowsPipePath;
  const entries: HostFileEntry[] = [];
  const bad: BadHostFile[] = [];
  for (const { file, pid } of hostFileNames(place.dir)) {
    const read = readHostFile(file);
    if (read === undefined) {
      continue;
    }
    if (!read.ok) {
      bad.push({ file, reason: read.reason });
      continue;
    }
    const { pipe, key, mtimeMs } = read;
    entries.push({ file, pid, mtimeMs, pipe, path: endpoint(pipe), key });
  }
  return { entries: entries.sort((a, b) => b.mtimeMs - a.mtimeMs), bad };
}

/** Undefined when the file vanished since the folder was listed. */
function readHostFile(file: string): HostFileRead {
  let stats: Stats;
  try {
    stats = lstatSync(file);
  } catch (error: unknown) {
    return unreadable(error);
  }
  if (stats.isSymbolicLink()) {
    return { ok: false, reason: "is a link" };
  }
  if (!stats.isFile()) {
    return { ok: false, reason: "is not a regular file" };
  }
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error: unknown) {
    return unreadable(error);
  }
  let bytes: Buffer;
  try {
    // One byte over the bound, so a file that grew since lstat is refused too.
    bytes = readAtMost(fd, MAX_HOST_FILE_BYTES + 1);
  } catch (error: unknown) {
    return unreadable(error);
  } finally {
    closeSync(fd);
  }
  if (bytes.length > MAX_HOST_FILE_BYTES) {
    return { ok: false, reason: `is larger than ${MAX_HOST_FILE_BYTES} bytes` };
  }
  return parseHostFile(bytes, stats.mtimeMs);
}

function unreadable(error: unknown): HostFileRead {
  const code = errorCode(error);
  return code === "ENOENT" ? undefined : { ok: false, reason: `cannot be read: ${code}` };
}

function readAtMost(fd: number, limit: number): Buffer {
  const buffer = Buffer.alloc(limit);
  let filled = 0;
  while (filled < limit) {
    const count = readSync(fd, buffer, filled, limit - filled, null);
    if (count === 0) {
      break;
    }
    filled += count;
  }
  return buffer.subarray(0, filled);
}

function parseHostFile(bytes: Buffer, mtimeMs: number): HostFileRead {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { ok: false, reason: "is not JSON" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "is not a JSON object" };
  }
  const pipe = Object.hasOwn(value, "pipe") ? Reflect.get(value, "pipe") : undefined;
  if (typeof pipe !== "string" || !PIPE_NAME.test(pipe)) {
    return { ok: false, reason: "has no valid pipe name" };
  }
  const key = Object.hasOwn(value, "key") ? Reflect.get(value, "key") : undefined;
  if (typeof key !== "string" || !KEY_HEX.test(key)) {
    return { ok: false, reason: "has no valid key" };
  }
  return { ok: true, pipe, key: Buffer.from(key, "hex"), mtimeMs };
}
