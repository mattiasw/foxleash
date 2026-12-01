import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, win32 } from "node:path";
import {
  ADDON_PAGE_URL,
  compareVersions,
  DEV_EXTENSION_ID,
  EXTENSION_ID,
  NATIVE_HOST_NAME,
} from "@foxleash/protocol";
import {
  checkHostFilesLevel,
  ensureHostFilesDir,
  HostFilesError,
  levelsOf,
  resolveHostFilesDir,
} from "./host-files.ts";
import { type NewestRelease, olderRelease, pinnedCommand } from "./newest-release.ts";
import {
  applicationSupport,
  homesDiffer,
  type PosixSystem,
  realFolder,
  type System,
  type WindowsSystem,
} from "./platform.ts";
import { deleteRegistryKey, setRegistryDefault } from "./registry.ts";
import { removeFile, replaceFile } from "./replace-file.ts";
import type { Launch, Run, RunResult } from "./run-command.ts";
import { runOnPath } from "./run-on-path.ts";
import { codeOf, pathFlavour } from "./save-file.ts";
import { applicationSupportSocketDir, writableFolderReason } from "./socket-dir.ts";
import {
  aclProblems,
  cmdPathRefusal,
  foldersBetween,
  NATIVE_HOST_KEY,
  windowsHomeRefusal,
  windowsHostPaths,
  windowsLauncherScript,
} from "./windows-setup.ts";

const CLAUDE_SERVER_NAME = "foxleash";
const CLAUDE_TIMEOUT_MS = 30_000;
const REMOVE_ARGS = ["mcp", "remove", "-s", "user", CLAUDE_SERVER_NAME];

/** The program setup points Firefox and Claude Code at. */
export type Program = { kind: "source"; main: string } | { kind: "bundle"; file: string };

export type ExtensionSource = { kind: "page" } | { kind: "file"; path: string } | { kind: "none" };

export interface InstallOptions {
  home: string;
  system: System;
  node: string;
  program: Program;
  claude: boolean;
  extension: ExtensionSource;
  run: Run;
  launch: Launch;
  out: NodeJS.WritableStream;
  /** For PATH, and on Windows SystemRoot, under which reg.exe, whoami.exe and icacls.exe run. */
  env: NodeJS.ProcessEnv;
  uid?: number;
  /** This program's version, which the bundle route's last line names. */
  version: string;
  /** Asks npm for the newest release. Set on the bundle route only. */
  newestRelease?: () => Promise<NewestRelease>;
}

export interface UninstallOptions {
  home: string;
  system: System;
  claude: boolean;
  run: Run;
  out: NodeJS.WritableStream;
  /** For PATH, and on Windows SystemRoot, under which reg.exe runs. */
  env: NodeJS.ProcessEnv;
  uid?: number;
}

export async function install(options: InstallOptions): Promise<number> {
  const { home, system, node, program, claude, run, out, env } = options;
  const main = programPath(program, home, system);
  const written =
    system.platform === "win32"
      ? await writeWindowsHost(options, system, main)
      : writePosixHost(options, system, main);
  if (!written) {
    return 1;
  }
  if (claude) {
    const onPath = { platform: system.platform, env, run, timeoutMs: CLAUDE_TIMEOUT_MS };
    const removed = await runOnPath("claude", REMOVE_ARGS, onPath);
    if (removed.status === "timeout") {
      // A remove still running in a grandchild could undo the add that follows.
      out.write("claude mcp remove did not finish in 30 s\n");
      return 1;
    }
    const addArgs = claudeAddArgs(node, main);
    const added = await runOnPath("claude", addArgs, onPath);
    if (added.status === "ok") {
      out.write("registered Foxleash with Claude Code\n");
    } else if (added.status === "missing") {
      out.write(
        "Claude Code (claude) was not found on PATH; to register Foxleash yourself, run:\n",
      );
      out.write(`${pastedCommand(["claude", ...addArgs], system.platform)}\n`);
    } else if (added.status === "failed") {
      out.write(`claude mcp add: ${detail(added)}\n`);
      return 1;
    } else {
      out.write("claude mcp add did not finish in 30 s\n");
      return 1;
    }
  }
  out.write("For another MCP client, register this stdio server:\n");
  out.write(
    `${JSON.stringify({ mcpServers: { foxleash: { command: node, args: [main, "mcp"] } } })}\n`,
  );
  if (!(await installExtension(options))) {
    return 1;
  }
  if (options.newestRelease !== undefined) {
    reportRelease(options.version, await options.newestRelease(), system.platform, out);
  }
  out.write(
    `Next: ${program.kind === "bundle" ? pinnedCommand(options.version, "doctor", system.platform) : "npm run doctor"}\n`,
  );
  return 0;
}

function reportRelease(
  version: string,
  newest: NewestRelease,
  platform: NodeJS.Platform,
  out: NodeJS.WritableStream,
): void {
  if (!newest.ok) {
    out.write(`could not ask npm for the newest release: ${newest.reason}\n`);
  } else if (compareVersions(version, newest.version) === -1) {
    for (const line of olderRelease(version, newest.version, ["setup"], platform)) {
      out.write(`${line}\n`);
    }
  }
}

/** Linux and macOS: the launcher, the manifest and the bundle's copy; false after a refusal. */
function writePosixHost(options: InstallOptions, system: PosixSystem, main: string): boolean {
  const { home, node, program, out, uid = process.getuid?.() } = options;
  const paths = installPaths(home, system);
  const { launcher, manifest } = paths;
  const homes = homesDiffer(home, system);
  const refusal =
    homeRefusal(home, uid) ??
    (homes === undefined
      ? undefined
      : launcherFolderRefusal(realFolder(home), dirname(launcher), uid));
  if (refusal !== undefined) {
    out.write(refusal);
    return false;
  }
  mkdirSync(dirname(launcher), { recursive: true, mode: 0o700 });
  // Only Foxleash uses this directory; the shared native-messaging-hosts one keeps its mode.
  chmodSync(dirname(launcher), 0o700);
  if (program.kind === "bundle") {
    // Before the launcher and the manifest, so they never name a missing file.
    copyProgram(program.file, paths.program);
    out.write(`wrote ${paths.program}\n`);
  }
  writeFileSync(launcher, launcherScript(node, main), { mode: 0o700 });
  // writeFileSync's mode applies only when it creates the file; this repairs an existing one.
  chmodSync(launcher, 0o700);
  mkdirSync(dirname(manifest), { recursive: true, mode: 0o700 });
  writeFileSync(manifest, nativeManifest(launcher, program.kind), { mode: 0o600 });
  chmodSync(manifest, 0o600);
  out.write(`wrote ${launcher}\n`);
  out.write(`wrote ${manifest}\n`);
  if (homes !== undefined) {
    out.write(`${homes}\n`);
  }
  return true;
}

/**
 * Windows: the folders, each checked; the program, the launcher and the manifest; then the
 * registry value, so nothing names a missing file. False after it printed a refusal.
 */
async function writeWindowsHost(
  options: InstallOptions,
  system: WindowsSystem,
  main: string,
): Promise<boolean> {
  const { home, node, program, out, env, run } = options;
  const paths = windowsHostPaths(system.localAppData);
  const own = win32.dirname(paths.folder);
  const refuse = (text: string): false => {
    out.write(text);
    return false;
  };
  const refusal =
    cmdPathRefusal([
      { what: "the native host folder", path: paths.folder },
      { what: "Node.js", path: node },
      ...(program.kind === "source" ? [{ what: "the program", path: main }] : []),
    ]) ?? windowsHomeRefusal(home);
  if (refusal !== undefined) {
    return refuse(refusal);
  }
  const folderProblem = makeNativeHostFolder(system.localAppData, [own, paths.folder]);
  if (folderProblem !== undefined) {
    return refuse(`cannot set up the native host: ${folderProblem}\n`);
  }
  const runtime = resolveHostFilesDir(system.osHome);
  try {
    ensureHostFilesDir(runtime);
  } catch (error: unknown) {
    if (error instanceof HostFilesError) {
      return refuse(`${error.message}\n`);
    }
    throw error;
  }
  const folders = [
    ...foldersBetween(system.osHome, system.localAppData),
    system.localAppData,
    own,
    paths.folder,
    ...levelsOf(runtime),
  ];
  const acl = await aclProblems(folders, { env, run });
  for (const warning of acl.warnings) {
    out.write(warning);
  }
  if (acl.refusal !== undefined) {
    return refuse(acl.refusal);
  }
  const write = (file: string, action: () => string): boolean => {
    try {
      out.write(`${action()}\n`);
      return true;
    } catch (error: unknown) {
      // A host Firefox runs holds its files open, and Windows then refuses to replace them.
      return refuse(
        `could not write ${file}: ${String(codeOf(error))}; quit Firefox and run setup again\n`,
      );
    }
  };
  if (program.kind === "bundle") {
    // Read first: setup run from the installed copy replaces the file it runs from.
    const bytes = readFileSync(program.file);
    const copied = write(paths.program, () => {
      replaceFile(paths.program, bytes);
      return `wrote ${paths.program}`;
    });
    if (!copied) {
      return false;
    }
  }
  const launcherText = windowsLauncherScript(node, main, paths.folder);
  const manifestText = nativeManifest(win32.basename(paths.launcher), program.kind);
  if (
    !write(paths.launcher, () => replaceWhenChanged(paths.launcher, launcherText)) ||
    !write(paths.manifest, () => {
      replaceFile(paths.manifest, Buffer.from(manifestText));
      return `wrote ${paths.manifest}`;
    })
  ) {
    return false;
  }
  const registered = await setRegistryDefault(NATIVE_HOST_KEY, paths.manifest, { env, run });
  if (!registered.ok) {
    return refuse(`could not write ${NATIVE_HOST_KEY}: ${registered.reason}\n`);
  }
  out.write(`registered ${paths.manifest} in ${NATIVE_HOST_KEY}\n`);
  return true;
}

/**
 * Makes each missing level below `localAppData`, one at a time, and checks each is a folder, not
 * a link or junction; returns why it cannot.
 */
function makeNativeHostFolder(localAppData: string, levels: readonly string[]): string | undefined {
  if (!isFolder(localAppData)) {
    return `${localAppData} does not exist`;
  }
  for (const level of levels) {
    try {
      // Not recursive: a planted link gives EEXIST, then the check refuses it.
      mkdirSync(level, { mode: 0o700 });
    } catch (error: unknown) {
      const code = codeOf(error);
      if (code !== "EEXIST") {
        return `${level} cannot be created: ${String(code)}`;
      }
    }
    const check = checkHostFilesLevel(level);
    if (!check.ok) {
      return `${level} ${check.reason}`;
    }
  }
  return undefined;
}

function isFolder(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

/**
 * Replaces the launcher only when its text changed: cmd.exe reads a running batch file again by
 * offset, and an unchanged file needs no rename while a host may be running it.
 */
function replaceWhenChanged(file: string, text: string): string {
  let current: string | undefined;
  try {
    current = readFileSync(file, "utf8");
  } catch {}
  if (current === text) {
    return `${file} is up to date`;
  }
  replaceFile(file, Buffer.from(text));
  return `wrote ${file}`;
}

/**
 * Writes `from`'s bytes to `to` at mode 0600, through `replaceFile`, so a host Firefox starts
 * meanwhile runs the old file or the new one.
 */
function copyProgram(from: string, to: string): void {
  // Read first: setup run from the installed copy replaces the file it runs from.
  replaceFile(to, readFileSync(from));
}

/** False after it printed why the extension step failed. */
async function installExtension(options: InstallOptions): Promise<boolean> {
  const { extension, launch, out } = options;
  if (extension.kind === "none") {
    return true;
  }
  if (extension.kind === "page") {
    out.write(`Install the Foxleash add-on in Firefox from ${ADDON_PAGE_URL}\n`);
    return true;
  }
  const path = localExtension(extension.path, out);
  if (path === undefined) {
    return false;
  }
  if (options.system.platform === "darwin" || options.system.platform === "win32") {
    // Not `open -a Firefox` on macOS: it would pick one of the installed Firefox channels.
    out.write(`Open ${path} in Firefox to install the extension\n`);
    return true;
  }
  // The file stays: Firefox reads it again when the user confirms the installation.
  const launched = await launch("firefox", [path]);
  if (launched.status === "ok") {
    out.write(`opened ${path} in Firefox; confirm the installation there\n`);
    return true;
  }
  if (launched.status === "missing") {
    out.write(
      `Firefox (firefox) was not found on PATH; open ${path} in Firefox to install the extension\n`,
    );
    return true;
  }
  out.write(
    `could not start firefox: ${launched.error}; open ${path} in Firefox to install the extension\n`,
  );
  return false;
}

function localExtension(path: string, out: NodeJS.WritableStream): string | undefined {
  if (!isFile(path)) {
    out.write(`no file at ${path}\n`);
    return undefined;
  }
  return path;
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

export async function uninstall(options: UninstallOptions): Promise<number> {
  const { home, system, claude, run, out, env, uid = process.getuid?.() } = options;
  const refusal = system.platform === "win32" ? windowsHomeRefusal(home) : homeRefusal(home, uid);
  if (refusal !== undefined) {
    out.write(refusal);
    return 1;
  }
  if (claude) {
    const result = await runOnPath("claude", REMOVE_ARGS, {
      platform: system.platform,
      env,
      run,
      timeoutMs: CLAUDE_TIMEOUT_MS,
    });
    out.write(`${removeMessage(result)}\n`);
  }
  if (system.platform === "win32") {
    return removeWindowsHost(options, system);
  }
  const { launcher, manifest, program } = installPaths(home, system);
  const removed = [manifest, launcher, program].filter((path) => removeFile(path));
  for (const path of removed) {
    out.write(`removed ${path}\n`);
  }
  if (system.platform === "darwin") {
    // The host's runtime folder; one that still holds a socket stays.
    const runtime = applicationSupportSocketDir(system.osHome);
    removeEmptyDir(runtime);
    removeEmptyDir(dirname(runtime));
  }
  removeEmptyDir(dirname(launcher));
  if (removed.length === 0) {
    out.write("the native host was not installed\n");
  }
  return 0;
}

/**
 * The registry value first, then the files and the folders that are empty, so nothing names a
 * missing file. Firefox runs a host in the launcher's folder, and Windows then refuses to remove
 * that folder or a file the host holds: such a failure is printed, the rest still done, exit 1.
 */
async function removeWindowsHost(
  options: UninstallOptions,
  system: WindowsSystem,
): Promise<number> {
  const { out, env, run } = options;
  let code = 0;
  const failed = (path: string, error: unknown): void => {
    code = 1;
    out.write(
      `could not remove ${path}: ${String(codeOf(error))}; quit Firefox and run uninstall again\n`,
    );
  };
  const deleted = await deleteRegistryKey(NATIVE_HOST_KEY, { env, run });
  if (deleted.status === "deleted") {
    out.write(`removed ${NATIVE_HOST_KEY}\n`);
  } else if (deleted.status === "failed") {
    code = 1;
    out.write(`could not remove ${NATIVE_HOST_KEY}: ${deleted.reason}\n`);
  }
  const paths = windowsHostPaths(system.localAppData);
  let removed = 0;
  for (const path of [paths.manifest, paths.launcher, paths.program]) {
    try {
      if (removeFile(path)) {
        removed += 1;
        out.write(`removed ${path}\n`);
      }
    } catch (error: unknown) {
      failed(path, error);
    }
  }
  const runtime = resolveHostFilesDir(system.osHome);
  for (const folder of [runtime.dir, paths.folder, win32.dirname(paths.folder), runtime.parent]) {
    try {
      removeEmptyDir(folder);
    } catch (error: unknown) {
      failed(folder, error);
    }
  }
  if (removed === 0 && deleted.status === "absent") {
    out.write("the native host was not installed\n");
  }
  return code;
}

function homeRefusal(home: string, uid: number | undefined): string | undefined {
  if (!isAbsolute(home)) {
    return `HOME is not an absolute path: ${JSON.stringify(home)}\n`;
  }
  if (statSync(home).uid !== uid) {
    return `HOME belongs to another user: ${JSON.stringify(home)}\n`;
  }
  return undefined;
}

/**
 * Why the launcher's folder cannot be trusted when HOME is not the account's home folder: the
 * manifest Firefox reads from the account's home names that launcher, so no other user may be
 * able to rename or write any folder on its path. `home` is HOME's real path, which `folder`
 * starts with. A missing level is fine: setup creates it at 0700.
 */
function launcherFolderRefusal(
  home: string,
  folder: string,
  uid: number | undefined,
): string | undefined {
  const refusal = (path: string, reason: string): string =>
    `${path} ${reason}, and every Firefox of this account would run the launcher below it\n`;
  for (const path of foldersAbove(home)) {
    const reason = aboveHomeProblem(lstatSync(path), uid);
    if (reason !== undefined) {
      return refusal(path, reason);
    }
  }
  let path = home;
  for (const name of ["", ...relative(home, folder).split("/")]) {
    path = join(path, name);
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (stats === undefined) {
      break;
    }
    const reason = writableFolderReason(stats, uid);
    if (reason !== undefined) {
      return refusal(path, reason);
    }
  }
  return undefined;
}

/** The folders above `folder`, from the root down. */
function foldersAbove(folder: string): string[] {
  const above: string[] = [];
  for (let path = folder; path !== dirname(path); ) {
    path = dirname(path);
    above.unshift(path);
  }
  return above;
}

// Writable by everyone is fine when sticky, as /tmp is: only an entry's owner or root can then
// rename it, and the next level is checked to be root's or the user's.
export function aboveHomeProblem(
  stats: Pick<Stats, "uid" | "mode">,
  uid: number | undefined,
): string | undefined {
  if (stats.uid !== 0 && stats.uid !== uid) {
    return `belongs to uid ${stats.uid}, not you (uid ${uid}) or root`;
  }
  if ((stats.mode & 0o022) !== 0 && (stats.mode & 0o1000) === 0) {
    const mode = (stats.mode & 0o777).toString(8).padStart(3, "0");
    return `can be written by other users (mode 0${mode})`;
  }
  return undefined;
}

export function installPaths(
  home: string,
  system: System,
): {
  launcher: string;
  manifest: string;
  program: string;
} {
  if (system.platform === "win32") {
    const { launcher, manifest, program } = windowsHostPaths(system.localAppData);
    return { launcher, manifest, program };
  }
  const flavour = pathFlavour(system.platform);
  if (system.platform === "darwin") {
    // The real folder: the manifest outside HOME names this launcher, and a symlink on its way
    // could be changed by whoever can write the folder that holds the link.
    const own = flavour.join(applicationSupport(realFolder(home)), "foxleash");
    return {
      launcher: flavour.join(own, "foxleash-host"),
      manifest: flavour.join(
        applicationSupport(system.osHome),
        "Mozilla",
        "NativeMessagingHosts",
        `${NATIVE_HOST_NAME}.json`,
      ),
      program: flavour.join(own, "foxleash.mjs"),
    };
  }
  return {
    launcher: flavour.join(home, ".local", "share", "foxleash", "foxleash-host"),
    manifest: flavour.join(home, ".mozilla", "native-messaging-hosts", `${NATIVE_HOST_NAME}.json`),
    program: flavour.join(home, ".local", "share", "foxleash", "foxleash.mjs"),
  };
}

/** The file Firefox and Claude Code run: the checkout's main.ts, or the installed copy. */
export function programPath(program: Program, home: string, system: System): string {
  return program.kind === "source" ? program.main : installPaths(home, system).program;
}

export function launcherScript(node: string, main: string): string {
  return `#!/bin/sh\nexec ${shellQuote(node)} ${shellQuote(main)} host\n`;
}

export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

/**
 * The command for the user to paste: POSIX-quoted, or on Windows the program bare (PowerShell
 * reads a quoted first word as a string) and each argument in double quotes.
 */
export function pastedCommand(words: readonly string[], platform: NodeJS.Platform): string {
  if (platform !== "win32") {
    return words.map(shellQuote).join(" ");
  }
  const [program = "", ...args] = words;
  return [program, ...args.map((arg) => `"${arg}"`)].join(" ");
}

export function nativeManifest(launcherPath: string, kind: Program["kind"]): string {
  const manifest = {
    name: NATIVE_HOST_NAME,
    description: "Foxleash native messaging host",
    path: launcherPath,
    type: "stdio",
    // Nobody holds the dev id on AMO, so any add-on could be signed under it: only a setup from
    // a checkout, whose user can build the dev build, admits it.
    allowed_extensions: kind === "source" ? [EXTENSION_ID, DEV_EXTENSION_ID] : [EXTENSION_ID],
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function claudeAddArgs(node: string, main: string): string[] {
  return ["mcp", "add", "-s", "user", CLAUDE_SERVER_NAME, "--", node, main, "mcp"];
}

function detail(result: { code: number; stderr: string }): string {
  const stderr = result.stderr.trim();
  return stderr === "" ? `exited with code ${result.code}` : stderr;
}

function removeMessage(result: RunResult): string {
  switch (result.status) {
    case "ok":
      return "removed the Claude Code registration";
    case "missing":
      return "claude is not on PATH; registration not touched";
    case "failed":
      return `claude mcp remove: ${detail(result)}`;
    case "timeout":
      return "claude mcp remove did not finish in 30 s; registration unknown";
  }
}

function removeEmptyDir(path: string): void {
  try {
    rmdirSync(path);
  } catch (error) {
    const code = errorCode(error);
    // ENOTDIR: the directory is a symlink (dotfile managers make those); the link stays.
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "ENOTDIR") {
      throw error;
    }
  }
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}
