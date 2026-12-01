import type {
  ChildProcessByStdio,
  SpawnOptionsWithStdioTuple,
  StdioNull,
  StdioPipe,
} from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, win32 } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  ALL_WEBSITES_ACCESS_STEPS,
  compareVersions,
  EXTENSION_ID,
  NATIVE_HOST_NAME,
  type PartInfo,
  PROTOCOL_VERSION,
  parseMessage,
  protocolMismatch,
  updateCommandFor,
  versionDifference,
  versionsOf,
  type WelcomeMessage,
} from "@foxleash/protocol";
import { BridgeError, connectToHost } from "./bridge.ts";
import { createFrameReader, encodeFrame, NATIVE_MESSAGE_LIMIT } from "./framing.ts";
import {
  checkHostFilesLevel,
  DRIVE_PATH,
  type HostFiles,
  levelsOf,
  MISSING,
  type PipePlace,
  readHostFiles,
} from "./host-files.ts";
import { installPaths, launcherScript } from "./install.ts";
import {
  type NewestRelease,
  newestOf,
  olderRelease,
  pinnedCommand,
  withOverride,
} from "./newest-release.ts";
import type { AuthSecret } from "./pipe-auth.ts";
import { asciiLower, homesDiffer, type System } from "./platform.ts";
import { queryRegistryValue, readRegistryDefault } from "./registry.ts";
import { type Run, systemToolPath } from "./run-command.ts";
import { cmdUnsafe, runOnPath } from "./run-on-path.ts";
import { checkSocketDir, isAlive, listSockets, type SocketDirSource } from "./socket-dir.ts";
import { checkFolderAcl } from "./windows-acl.ts";
import {
  foldersBetween,
  NATIVE_HOST_KEY,
  windowsHostPaths,
  windowsLauncherScript,
} from "./windows-setup.ts";

export type Spawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioNull>,
) => ChildProcessByStdio<Writable, Readable, null>;

interface DoctorBaseOptions {
  home: string;
  system: System;
  version: string;
  node: string;
  main: string;
  /**
   * The setup command of the route this runs from, which the hints name when `newestRelease` is
   * absent.
   */
  setupCommand: string;
  run: Run;
  spawn: Spawn;
  out: NodeJS.WritableStream;
  timeouts?: { welcomeMs?: number; exitMs?: number; killMs?: number };
  /**
   * Asks npm for the newest release. Set on the bundle route only; with it, doctor also names
   * exact versions in the commands it prints.
   */
  newestRelease?: () => Promise<NewestRelease>;
}

export interface DoctorOptions extends DoctorBaseOptions {
  socketDir: string;
  /** Which candidate `socketDir` is. */
  socketSource: SocketDirSource;
  /** A folder above `socketDir` that must be private too. */
  socketParent?: string | undefined;
  skipped: readonly string[];
  uid: number;
  pipe?: undefined;
}

/** The named-pipe transport: host files in a runtime folder, whose ACL is read by SID. */
export interface PipeDoctorOptions extends DoctorBaseOptions {
  pipe: PipePlace;
  /** For `SystemRoot`, under which the ACL check runs whoami.exe and icacls.exe. */
  env: NodeJS.ProcessEnv;
  socketDir?: undefined;
  socketSource?: undefined;
  socketParent?: undefined;
  skipped?: undefined;
  uid?: undefined;
}

type AnyDoctorOptions = DoctorOptions | PipeDoctorOptions;

/**
 * The versions doctor has read besides its own: `programs` the installed program's, which the
 * hints read (the launcher's host; every hint comes before the running hosts), `all` also npm's
 * latest, each running host's and, when npm did not answer, each extension's: AMO can serve an
 * add-on version before npm has its release. Absent without a release lookup.
 */
interface Seen {
  programs: string[];
  all: string[];
  latest: string | undefined;
}

type Status = "ok" | "warn" | "FAIL";

interface Report {
  line(status: Status, check: string, detail: string): void;
  continuation(text: string): void;
  summary(): number;
}

type FileRead = { ok: true; text: string } | { ok: false; reason: string };

type LauncherOutcome =
  | { kind: "cannot-run"; code: string }
  | { kind: "no-answer" }
  | { kind: "exited-early"; how: string }
  | { kind: "not-welcome" }
  | { kind: "no-exit" }
  | { kind: "exited-after"; how: string }
  | { kind: "ok"; welcome: WelcomeMessage };

interface LauncherRun {
  outcome: LauncherOutcome;
  dir: string | undefined;
  removeError: string | undefined;
}

type LauncherChild = ChildProcessByStdio<Writable, Readable, null>;

type Probe =
  | { ok: true; welcome: WelcomeMessage }
  | { ok: false; code: string | undefined; message: string };

/** A host to report on: what the lines name it, its pid, and how to reach it. */
interface HostTarget {
  name: string;
  pid: number;
  probe: () => Promise<Probe>;
}

type HostFailure = (
  host: string,
  code: string | undefined,
  message: string,
  report: Report,
) => void;

const NO_FIREFOX = "is Firefox running with the Foxleash extension?";
const FLATPAK_FIREFOX = ".var/app/org.mozilla.firefox";
const PORTAL_SETTING = "widget.use-xdg-desktop-portal.native-messaging";
const TEMP_PREFIX = "/tmp/foxleash-doctor-";
const LAUNCHER_PATH = "/usr/bin:/bin";
const CLAUDE_TIMEOUT_MS = 15_000;
const OTHER_LIMIT = 200;
// /bin/sh exits with 127 when the program it execs is not there (for example a Node.js that a
// version manager removed) and with 126 when it cannot run it; macOS's sh, bash 3.2, gives 126
// for both.
const SHELL_FAILURES = new Map([
  ["code 126", "could not start"],
  ["code 127", "did not find"],
]);
// The launcher exits with 9009 when node.exe is missing; cmd.exe's own codes for another
// launcher are 9009 for a missing command and 3 for a missing folder.
const CMD_FAILURES = new Map([
  ["code 3", "did not find"],
  ["code 9009", "did not find"],
]);
const TASKKILL_TIMEOUT_MS = 5_000;
const RUNNABLE = /\.(bat|cmd|exe)$/i;
const COMMAND_PROCESSOR = "Software\\Microsoft\\Command Processor";

export async function doctor(options: DoctorOptions | PipeDoctorOptions): Promise<number> {
  const report = createReport(options.out);
  const seen =
    options.newestRelease === undefined
      ? undefined
      : await checkRelease(options.version, options.newestRelease, platformOf(options), report);
  const manifest =
    options.system.platform === "win32"
      ? await registeredManifest(options, report, seen)
      : posixManifest(options, report);
  const launcher =
    manifest === undefined ? undefined : checkManifest(manifest, options, report, seen);
  const windows = options.system.platform === "win32";
  // Before the launcher runs: doctor runs none another account could have replaced.
  const open =
    windows &&
    manifest !== undefined &&
    !(await checkNativeHostFolder(manifest, launcher, options, report));
  if (launcher !== undefined && !open) {
    await checkLauncher(launcher, options, report, seen);
  }
  if (windows) {
    await checkAutoRun(options, report);
  }
  await checkClaude(options, report, seen);
  if (options.pipe !== undefined) {
    if (await checkRuntimeFolder(options, report)) {
      await checkPipeHosts(options, report, seen);
    }
  } else if (checkSocketDirectory(options, report)) {
    await checkHosts(options, report, seen);
  }
  return report.summary() > 0 ? 1 : 0;
}

function createReport(out: NodeJS.WritableStream): Report {
  let checks = 0;
  let failed = 0;
  return {
    line(status, check, detail) {
      checks += 1;
      if (status === "FAIL") {
        failed += 1;
      }
      write(`${status} ${check}: ${detail}`);
    },
    continuation(text) {
      write(`  ${text}`);
    },
    summary() {
      write(`${checks} checks, ${failed} failed`);
      return failed;
    },
  };

  function write(text: string): void {
    out.write(`${escapeControls(text)}\n`);
  }
}

// A manifest path or another program's output must not put an escape code or a line break here.
function escapeControls(text: string): string {
  return text.replace(
    /\p{Cc}/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function platformOf(options: AnyDoctorOptions): NodeJS.Platform {
  return options.system.platform;
}

async function checkRelease(
  own: string,
  lookup: () => Promise<NewestRelease>,
  platform: NodeJS.Platform,
  report: Report,
): Promise<Seen> {
  const newest = await lookup();
  if (!newest.ok) {
    report.line("warn", "release", `could not ask npm for the newest release: ${newest.reason}`);
    return { programs: [], all: [], latest: undefined };
  }
  const latest = newest.version;
  const seen: Seen = { programs: [], all: [latest], latest };
  const order = compareVersions(own, latest);
  if (order === -1) {
    const [first = "", ...rest] = olderRelease(own, latest, ["setup", "doctor"], platform);
    report.line("warn", "release", first);
    for (const line of rest) {
      report.continuation(line);
    }
  } else if (order === 0) {
    report.line("ok", "release", `version ${own} is the newest release`);
  } else {
    report.line("ok", "release", `version ${own}; the newest release on npm is ${latest}`);
  }
  return seen;
}

/**
 * The manifest the HKCU value names, which is the file Firefox reads, or undefined after a FAIL
 * line when it names none.
 */
async function registeredManifest(
  options: AnyDoctorOptions,
  report: Report,
  seen: Seen | undefined,
): Promise<string | undefined> {
  const value = await readRegistryDefault(NATIVE_HOST_KEY, {
    env: envOf(options),
    run: options.run,
  });
  const hint = setupHint(options, seen);
  if (value === undefined || !DRIVE_PATH.test(value)) {
    const names = value === undefined ? "names no manifest" : `names ${JSON.stringify(value)}`;
    report.line("FAIL", "native manifest", `${NATIVE_HOST_KEY} ${names}; run ${hint}`);
    return undefined;
  }
  const expected = installPaths(options.home, options.system).manifest;
  if (comparable(value) !== comparable(expected)) {
    report.line(
      "warn",
      "native host registry",
      `${NATIVE_HOST_KEY} names ${value}, not ${expected}; run ${hint}`,
    );
  } else {
    report.line("ok", "native host registry", `${NATIVE_HOST_KEY} names ${value}`);
  }
  return value;
}

/** SystemRoot and the rest for the Windows checks; the socket kind never runs on Windows. */
function envOf(options: AnyDoctorOptions): NodeJS.ProcessEnv {
  return options.pipe === undefined ? {} : options.env;
}

function comparable(file: string): string {
  return asciiLower(win32.normalize(file));
}

function posixManifest(options: AnyDoctorOptions, report: Report): string {
  const homes = homesDiffer(options.home, options.system);
  if (homes !== undefined) {
    report.line("warn", "home", homes);
  }
  return installPaths(options.home, options.system).manifest;
}

function checkManifest(
  manifest: string,
  options: AnyDoctorOptions,
  report: Report,
  seen: Seen | undefined,
): string | undefined {
  const fail = (detail: string): void =>
    report.line(
      "FAIL",
      "native manifest",
      `${manifest} ${detail}; run ${setupHint(options, seen)}`,
    );
  const read = readRegularFile(manifest);
  if (!read.ok) {
    fail(read.reason);
    return undefined;
  }
  const value = parseJson(read.text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail("is not a JSON object");
    return undefined;
  }
  const failures: string[] = [];
  if (own(value, "name") !== NATIVE_HOST_NAME) {
    failures.push(`has a name other than "${NATIVE_HOST_NAME}"`);
  }
  if (own(value, "type") !== "stdio") {
    failures.push('has a type other than "stdio"');
  }
  const allowed = own(value, "allowed_extensions");
  if (!Array.isArray(allowed) || !allowed.includes(EXTENSION_ID)) {
    failures.push(`does not allow the extension ${EXTENSION_ID}`);
  }
  const path = own(value, "path");
  const windows = options.system.platform === "win32";
  const launcher = windows ? windowsLauncherPath(path, manifest) : posixLauncherPath(path);
  if (launcher === undefined) {
    failures.push(
      windows ? "has no usable path to the launcher" : "has no absolute path to the launcher",
    );
  }
  for (const failure of failures) {
    fail(failure);
  }
  if (failures.length === 0) {
    report.line("ok", "native manifest", manifest);
  }
  return launcher;
}

function posixLauncherPath(path: unknown): string | undefined {
  return typeof path === "string" && isAbsolute(path) ? path : undefined;
}

/**
 * The launcher as Firefox on Windows finds it: `/` read as `\`, and a relative path joined to the
 * manifest's folder. Only a drive path is run, never a UNC or rooted one, and only a program or
 * batch file: cmd.exe would open any other file with the program its type is associated with.
 */
function windowsLauncherPath(path: unknown, manifest: string): string | undefined {
  if (typeof path !== "string") {
    return undefined;
  }
  const given = path.replaceAll("/", "\\");
  const resolved = win32.isAbsolute(given) ? given : win32.join(win32.dirname(manifest), given);
  return DRIVE_PATH.test(resolved) && RUNNABLE.test(resolved) ? resolved : undefined;
}

// A repair, not an update: the newest program version seen (doctor's own until the launcher has
// answered), so it never writes a program older than one doctor has read, and never npm's latest,
// which a release-age limit may refuse.
function setupHint(options: AnyDoctorOptions, seen: Seen | undefined): string {
  return seen === undefined
    ? options.setupCommand
    : pinnedCommand(newestOf(options.version, seen.programs), "setup", platformOf(options));
}

// Stat first: opening a FIFO blocks with no timer to end it, and a device can read forever.
function readRegularFile(path: string): FileRead {
  try {
    if (!statSync(path).isFile()) {
      return { ok: false, reason: "is not a regular file" };
    }
    return { ok: true, text: readFileSync(path, "utf8") };
  } catch (error: unknown) {
    const code = errorCode(error);
    return { ok: false, reason: code === "ENOENT" ? "does not exist" : `cannot be read: ${code}` };
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function own(value: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

async function checkLauncher(
  launcher: string,
  options: AnyDoctorOptions,
  report: Report,
  seen: Seen | undefined,
): Promise<void> {
  const fail = (detail: string): void =>
    report.line("FAIL", "launcher", `${detail}; run ${setupHint(options, seen)}`);
  const read = readRegularFile(launcher);
  if (!read.ok) {
    fail(`${launcher} ${read.reason}`);
    return;
  }
  const windows = options.system.platform === "win32";
  const unsafe = windows ? cmdUnsafe(launcher) : undefined;
  if (unsafe !== undefined) {
    fail(`cannot run ${launcher}: its path holds ${JSON.stringify(unsafe)}`);
    return;
  }
  const { outcome, dir, removeError } = await runLauncher(launcher, options);
  switch (outcome.kind) {
    case "cannot-run":
      fail(`cannot run ${launcher}: ${outcome.code}`);
      break;
    case "no-answer":
      fail(`${launcher} did not answer within ${seconds(welcomeMsOf(options))} s`);
      break;
    case "exited-early": {
      const failure = (windows ? CMD_FAILURES : SHELL_FAILURES).get(outcome.how);
      fail(
        failure !== undefined
          ? `${launcher} exited with ${outcome.how} before answering, so the shell ${failure} what it runs: ${launcherCommand(read.text, windows)}`
          : `${launcher} exited with ${outcome.how} before answering`,
      );
      break;
    }
    case "not-welcome":
      fail(`${launcher} did not answer with a welcome`);
      break;
    case "no-exit":
      fail(
        `${launcher} did not exit within ${seconds(exitMsOf(options))} s after its input closed`,
      );
      break;
    case "exited-after":
      fail(`${launcher} exited with ${outcome.how} after answering`);
      break;
    case "ok": {
      const { protocol, version } = outcome.welcome;
      report.line(
        "ok",
        "launcher",
        `${launcher} runs host version ${version}, protocol ${protocol}`,
      );
      seen?.programs.push(version);
      seen?.all.push(version);
      const mismatch = protocolMismatch(
        { part: "host", protocol, version },
        { part: "mcp", protocol: PROTOCOL_VERSION, version: options.version },
        updateOf(options, seen),
      );
      if (mismatch !== null) {
        report.line(
          "FAIL",
          "launcher",
          olderDoctor(options, seen, outcome.welcome, "the installed program") ?? mismatch,
        );
      }
      break;
    }
  }
  if (removeError !== undefined) {
    report.line("warn", "launcher", `cannot remove ${dir}: ${removeError}`);
  }
  if (read.text !== expectedLauncher(options)) {
    report.line(
      "warn",
      "launcher",
      `the launcher runs ${launcherCommand(read.text, windows)}; run ${setupHint(options, seen)} to switch`,
    );
  }
}

/** The launcher text setup writes now. */
function expectedLauncher(options: AnyDoctorOptions): string {
  const { system, node, main } = options;
  return system.platform === "win32"
    ? windowsLauncherScript(node, main, windowsHostPaths(system.localAppData).folder)
    : launcherScript(node, main);
}

// The update names the newest version seen, so it never installs an older program.
function updateOf(options: AnyDoctorOptions, seen: Seen | undefined): string {
  return seen === undefined
    ? `\`${updateCommandFor(platformOf(options))}\``
    : withOverride(newestOf(options.version, seen.all), "setup", platformOf(options));
}

// A doctor that npx served from an older release must not advise the setup that writes it back.
function olderDoctor(
  options: AnyDoctorOptions,
  seen: Seen | undefined,
  host: WelcomeMessage,
  name: string,
): string | undefined {
  if (
    seen === undefined ||
    PROTOCOL_VERSION >= host.protocol ||
    compareVersions(options.version, host.version) !== -1
  ) {
    return undefined;
  }
  return `this doctor (version ${options.version}) is older than ${name} (version ${host.version}); run ${withOverride(newestOf(options.version, seen.all), "doctor", platformOf(options))} instead`;
}

function runLauncher(launcher: string, options: AnyDoctorOptions): Promise<LauncherRun> {
  if (options.system.platform === "win32") {
    return runWindowsLauncher(launcher, options);
  }
  let dir: string | undefined;
  let child: LauncherChild;
  try {
    dir = mkdtempSync(TEMP_PREFIX);
    // Only these three, as a clean session would give them; the private XDG_RUNTIME_DIR keeps
    // the host this starts out of the real socket directory.
    child = options.spawn(launcher, [], {
      env: { HOME: options.home, PATH: LAUNCHER_PATH, XDG_RUNTIME_DIR: dir },
      stdio: ["pipe", "pipe", "ignore"],
    });
  } catch (error: unknown) {
    // spawn throws for most execve errors (ELOOP, ETXTBSY); only a few arrive as an error event.
    return Promise.resolve({
      outcome: { kind: "cannot-run", code: errorCode(error) },
      dir,
      removeError: dir === undefined ? undefined : removeDir(dir),
    });
  }
  return watchLauncher(child, dir, options);
}

/**
 * Runs the `.bat` through cmd.exe, as Firefox does: Node refuses to spawn a batch file without a
 * shell. No variable moves the runtime folder, which the pipe host builds from the OS home alone,
 * so the host this starts writes its host file in the real one for the run and removes it when it
 * exits cleanly. Windows adds the variables it requires, PATH among them, to the child's.
 */
function runWindowsLauncher(launcher: string, options: AnyDoctorOptions): Promise<LauncherRun> {
  const env = envOf(options);
  const cmd = systemToolPath(env, "cmd.exe");
  if (cmd === undefined) {
    return Promise.resolve({
      outcome: { kind: "cannot-run", code: "SystemRoot is not a plain drive path" },
      dir: undefined,
      removeError: undefined,
    });
  }
  let child: LauncherChild;
  try {
    child = options.spawn(cmd, ["/d", "/s", "/c", `""${launcher}""`], {
      cwd: win32.dirname(launcher),
      env: { SystemRoot: env.SystemRoot, USERPROFILE: env.USERPROFILE },
      stdio: ["pipe", "pipe", "ignore"],
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
  } catch (error: unknown) {
    return Promise.resolve({
      outcome: { kind: "cannot-run", code: errorCode(error) },
      dir: undefined,
      removeError: undefined,
    });
  }
  return watchLauncher(child, undefined, options);
}

function watchLauncher(
  child: LauncherChild,
  dir: string | undefined,
  options: AnyDoctorOptions,
): Promise<LauncherRun> {
  const killMs = options.timeouts?.killMs ?? 1_000;
  const { promise, resolve } = Promise.withResolvers<LauncherRun>();
  const reader = createFrameReader(NATIVE_MESSAGE_LIMIT);
  let spawnError: string | undefined;
  let answered = false;
  let welcome: WelcomeMessage | null = null;
  let expired: "welcome" | "exit" | undefined;
  let exitTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let closed = false;
  // A launcher without its exec bit gives EACCES here, then close, and never exit.
  child.on("error", (error) => {
    spawnError ??= errorCode(error);
  });
  // EPIPE when the child is already gone; without a listener it would be an uncaught error.
  child.stdin.on("error", ignore);
  child.stdout.on("error", ignore);
  child.on("close", onClose);
  const welcomeTimer = setTimeout(() => expire("welcome"), welcomeMsOf(options));
  child.stdout.on("data", onData);
  child.stdin.write(
    encodeFrame(
      JSON.stringify({
        type: "hello",
        role: "extension",
        protocol: PROTOCOL_VERSION,
        version: options.version,
      }),
    ),
  );
  return promise;

  function onData(chunk: Buffer): void {
    const [first] = reader.push(chunk);
    if (first === undefined || answered) {
      return;
    }
    answered = true;
    welcome = first.ok ? welcomeOf(first.value) : null;
    clearTimeout(welcomeTimer);
    child.stdin.end();
    exitTimer = setTimeout(() => expire("exit"), exitMsOf(options));
  }

  function expire(which: "welcome" | "exit"): void {
    expired = which;
    // A grandchild holding the pipe would otherwise keep close from ever firing.
    child.stdout.destroy();
    const taskkill =
      options.system.platform === "win32"
        ? systemToolPath(envOf(options), "taskkill.exe")
        : undefined;
    // An exited cmd.exe's pid may already name another process.
    const exited = child.exitCode !== null || child.signalCode !== null;
    if (taskkill === undefined || child.pid === undefined || exited) {
      kill();
      return;
    }
    // Killing cmd.exe alone would leave its node.exe running, with a host file in the real
    // runtime folder; taskkill finds that child only while cmd.exe is alive.
    options
      .run(taskkill, ["/pid", String(child.pid), "/t", "/f"], { timeoutMs: TASKKILL_TIMEOUT_MS })
      .catch(ignore)
      .finally(() => {
        if (!closed) {
          kill();
        }
      });
  }

  function kill(): void {
    child.kill();
    killTimer = setTimeout(() => child.kill("SIGKILL"), killMs);
  }

  function onClose(code: number | null, signal: NodeJS.Signals | null): void {
    closed = true;
    clearTimeout(welcomeTimer);
    clearTimeout(exitTimer);
    clearTimeout(killTimer);
    const removeError = dir === undefined ? undefined : removeDir(dir);
    resolve({ outcome: outcomeOf(code, signal), dir, removeError });
  }

  function outcomeOf(code: number | null, signal: NodeJS.Signals | null): LauncherOutcome {
    const how = code !== null ? `code ${code}` : `signal ${signal}`;
    if (spawnError !== undefined) {
      return { kind: "cannot-run", code: spawnError };
    }
    if (expired === "welcome") {
      return { kind: "no-answer" };
    }
    if (!answered) {
      return { kind: "exited-early", how };
    }
    if (welcome === null) {
      return { kind: "not-welcome" };
    }
    if (expired === "exit") {
      return { kind: "no-exit" };
    }
    if (code !== 0) {
      return { kind: "exited-after", how };
    }
    return { kind: "ok", welcome };
  }
}

function ignore(): void {}

function welcomeMsOf(options: AnyDoctorOptions): number {
  return options.timeouts?.welcomeMs ?? 10_000;
}

function exitMsOf(options: AnyDoctorOptions): number {
  return options.timeouts?.exitMs ?? 5_000;
}

function welcomeOf(value: unknown): WelcomeMessage | null {
  const parsed = parseMessage(value);
  return parsed.ok && parsed.message.type === "welcome" ? parsed.message : null;
}

// A throw here, in a close listener, would be an uncaught exception with no summary.
function removeDir(dir: string): string | undefined {
  try {
    rmSync(dir, { recursive: true, force: true });
    return undefined;
  } catch (error: unknown) {
    return errorCode(error);
  }
}

function seconds(ms: number): number {
  return ms / 1000;
}

/**
 * The launcher's last line: after `exec ` in a sh script, between the node.exe check and
 * ` & exit /b` in a `.bat`.
 */
function launcherCommand(text: string, windows: boolean): string {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const last = lines.at(-1);
  if (last === undefined) {
    return "nothing";
  }
  const command = windows
    ? last.replace(/^if not exist "[^"]*" \(exit \/b 9009\) else /, "").replace(/ & exit \/b$/, "")
    : last.startsWith("exec ")
      ? last.slice("exec ".length)
      : last;
  return command.length > OTHER_LIMIT ? `${command.slice(0, OTHER_LIMIT)}...` : command;
}

/**
 * The folder of the manifest the registry names and the two above it, which are setup's
 * `native host`, `foxleash` and LOCALAPPDATA, the folders setup checks above LOCALAPPDATA, and the
 * launcher's folder: another account that can open one could replace what Firefox runs. False
 * when one is open.
 */
async function checkNativeHostFolder(
  manifest: string,
  launcher: string | undefined,
  options: AnyDoctorOptions,
  report: Report,
): Promise<boolean> {
  const { system } = options;
  const folder = win32.dirname(manifest);
  const levels = new Map<string, string>();
  for (const level of [
    folder,
    win32.dirname(folder),
    win32.dirname(win32.dirname(folder)),
    ...(system.platform === "win32"
      ? foldersBetween(system.osHome, system.localAppData).reverse()
      : []),
    ...(launcher === undefined ? [] : [win32.dirname(launcher)]),
  ]) {
    levels.set(comparable(level), level);
  }
  let checked = true;
  for (const level of levels.values()) {
    const acl = await checkFolderAcl(level, { env: envOf(options), run: options.run });
    if (acl.status === "open") {
      report.line(
        "FAIL",
        "native host folder",
        `${level} is open to other accounts (${acl.trustees.join(", ")}); another account could replace the launcher Firefox runs`,
      );
      return false;
    }
    if (acl.status === "unchecked") {
      checked = false;
      report.line(
        "warn",
        "native host folder",
        `could not check who can open ${level}: ${acl.reason}`,
      );
    }
  }
  if (checked) {
    report.line("ok", "native host folder", folder);
  }
  return true;
}

/** Firefox starts cmd.exe without /d, so an AutoRun command runs before the launcher. */
async function checkAutoRun(options: AnyDoctorOptions, report: Report): Promise<void> {
  for (const root of ["HKCU", "HKLM"]) {
    const key = `${root}\\${COMMAND_PROCESSOR}`;
    const autoRun = await queryRegistryValue(key, "AutoRun", {
      env: envOf(options),
      run: options.run,
    });
    if (autoRun === undefined || autoRun.value.trim() === "") {
      continue;
    }
    const value =
      autoRun.value.length > OTHER_LIMIT
        ? `${autoRun.value.slice(0, OTHER_LIMIT)}...`
        : autoRun.value;
    report.line(
      "warn",
      "cmd AutoRun",
      `${key} AutoRun runs ${value} each time cmd.exe starts, also before the Foxleash launcher, and anything it prints breaks Firefox's connection to the host`,
    );
  }
}

async function checkClaude(
  options: AnyDoctorOptions,
  report: Report,
  seen: Seen | undefined,
): Promise<void> {
  const result = await runOnPath("claude", ["mcp", "get", "foxleash"], {
    platform: platformOf(options),
    env: envOf(options),
    run: options.run,
    timeoutMs: CLAUDE_TIMEOUT_MS,
  });
  switch (result.status) {
    case "ok": {
      const lines = result.stdout.split("\n");
      const command = field(lines, /^\s*Command:(.*)$/);
      const args = field(lines, /^\s*Args:(.*)$/);
      const expected = [options.node, options.main, "mcp"].join(" ");
      if (command !== undefined && args !== undefined && `${command} ${args}` !== expected) {
        report.line(
          "warn",
          "claude code",
          `registered as ${command} ${args}, expected ${expected}; run ${setupHint(options, seen)}`,
        );
        return;
      }
      report.line("ok", "claude code", "foxleash is registered");
      if (command !== undefined) {
        report.continuation(`Command: ${command}`);
      }
      if (args !== undefined) {
        report.continuation(`Args: ${args}`);
      }
      return;
    }
    case "failed":
      report.line("FAIL", "claude code", `not registered; run ${setupHint(options, seen)}`);
      return;
    case "missing":
      report.line("warn", "claude code", "claude is not on PATH; skipped");
      return;
    case "timeout":
      report.line(
        "warn",
        "claude code",
        `claude mcp get did not finish in ${seconds(CLAUDE_TIMEOUT_MS)} s`,
      );
      return;
  }
}

function field(lines: readonly string[], pattern: RegExp): string | undefined {
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match !== null) {
      return match[1]?.trim();
    }
  }
  return undefined;
}

function checkSocketDirectory(options: DoctorOptions, report: Report): boolean {
  const { socketDir, socketParent, skipped, uid } = options;
  for (const reason of skipped) {
    report.line("warn", "socket directory", `skipped ${reason}`);
  }
  // The parent first: a folder another user can rename makes everything below it theirs.
  for (const dir of socketParent === undefined ? [socketDir] : [socketParent, socketDir]) {
    const check = checkSocketDir(dir, uid);
    if (check.ok) {
      continue;
    }
    if (check.reason === "does not exist") {
      report.line(
        "FAIL",
        "socket directory",
        `no host has started yet in ${socketDir}; ${NO_FIREFOX}`,
      );
      noHostSteps(options, report);
    } else {
      report.line(
        "FAIL",
        "socket directory",
        `${dir} ${check.reason}; remove it and restart Firefox`,
      );
    }
    return false;
  }
  report.line("ok", "socket directory", socketDir);
  return true;
}

async function checkHosts(
  options: DoctorOptions,
  report: Report,
  seen: Seen | undefined,
): Promise<void> {
  const { socketDir, socketParent, uid } = options;
  let entries: ReturnType<typeof listSockets>;
  try {
    entries = listSockets(socketDir, uid, socketParent);
  } catch (error: unknown) {
    report.line("FAIL", "hosts", errorMessage(error));
    return;
  }
  const targets = entries.map((entry) => ({
    name: entry.path,
    pid: entry.pid,
    probe: () => probeHost(entry.path, options.version),
  }));
  const answered = await reportHosts(targets, options, report, seen, reportHostFailure);
  if (answered === 0) {
    report.line("FAIL", "hosts", `no running host answered in ${socketDir}; ${NO_FIREFOX}`);
    noHostSteps(options, report);
  }
}

/** Probes each live host, then reports them all; returns how many answered. */
async function reportHosts(
  targets: readonly HostTarget[],
  options: AnyDoctorOptions,
  report: Report,
  seen: Seen | undefined,
  onFailure: HostFailure,
): Promise<number> {
  // Every host first, so that each host's advice names the newest version of them all.
  const probes: { target: HostTarget; probe: Probe | undefined }[] = [];
  for (const target of targets) {
    const probe = isAlive(target.pid) ? await target.probe() : undefined;
    if (probe?.ok === true && seen !== undefined) {
      seen.all.push(probe.welcome.version);
      if (probe.welcome.extension?.connected === true && seen.latest === undefined) {
        seen.all.push(probe.welcome.extension.version);
      }
    }
    probes.push({ target, probe });
  }
  const update = updateOf(options, seen);
  let answered = 0;
  for (const { target, probe } of probes) {
    const host = `host ${target.name}`;
    if (probe === undefined) {
      report.line("warn", host, `stale (no process ${target.pid})`);
      continue;
    }
    if (probe.ok) {
      answered += 1;
      const { protocol, version } = probe.welcome;
      report.line("ok", `${host} (pid ${target.pid})`, `version ${version}, protocol ${protocol}`);
      const mismatch = protocolMismatch(
        { part: "mcp", protocol: PROTOCOL_VERSION, version: options.version },
        { part: "host", protocol, version },
        update,
      );
      if (mismatch !== null) {
        report.line(
          "FAIL",
          host,
          olderDoctor(options, seen, probe.welcome, "this host") ?? mismatch,
        );
      }
      checkExtension(target.name, probe.welcome, report, update);
    } else {
      onFailure(host, probe.code, probe.message, report);
    }
  }
  return answered;
}

/** What may keep Firefox's host away, after a FAIL line saying no host is there. */
function noHostSteps(options: DoctorOptions, report: Report): void {
  if (options.system.platform === "linux") {
    flatpakStep(options.home, report);
  } else if (options.socketSource === "XDG_RUNTIME_DIR") {
    report.line(
      "warn",
      "XDG_RUNTIME_DIR",
      `${options.socketDir} comes from XDG_RUNTIME_DIR, and a Firefox started from the Dock does not get a variable set in a shell profile, so its host listens elsewhere; unset XDG_RUNTIME_DIR where your MCP client starts, or set it for Firefox too`,
    );
  }
}

function flatpakStep(home: string, report: Report): void {
  if (!hasFlatpakFirefox(home)) {
    return;
  }
  report.continuation(
    `Firefox from Flatpak is installed (${join(home, FLATPAK_FIREFOX)}). It starts the`,
  );
  report.continuation(
    "Foxleash host only after one setting: open about:config in that Firefox, set",
  );
  report.continuation(`${PORTAL_SETTING} to 2, and click Allow when it asks to`);
  report.continuation(
    "start the WebExtension backend. The README's install section has the steps.",
  );
}

// Flatpak keeps each app's data under ~/.var/app.
function hasFlatpakFirefox(home: string): boolean {
  try {
    return statSync(join(home, FLATPAK_FIREFOX)).isDirectory();
  } catch {
    return false;
  }
}

async function probeHost(path: string, version: string, auth?: AuthSecret): Promise<Probe> {
  try {
    const { socket, welcome } = await connectToHost(path, { version, log: ignore, auth });
    socket.on("error", ignore);
    socket.destroy();
    return { ok: true, welcome };
  } catch (error: unknown) {
    const code = error instanceof BridgeError ? error.code : undefined;
    return { ok: false, code, message: errorMessage(error) };
  }
}

function reportHostFailure(
  host: string,
  code: string | undefined,
  message: string,
  report: Report,
): void {
  if (code === "ECONNREFUSED") {
    report.line("warn", host, "stale (nothing listening)");
  } else if (code === "ENOENT") {
    // The host exited between listing and connecting, e.g. Firefox closing during the run.
    report.line("warn", host, "stale (the socket is gone)");
  } else {
    report.line("FAIL", host, code ?? message);
  }
}

/**
 * The runtime folder of the named-pipe transport: each level a folder, not a link, and open to
 * no account but the user, SYSTEM and Administrators.
 */
async function checkRuntimeFolder(options: PipeDoctorOptions, report: Report): Promise<boolean> {
  const { pipe } = options;
  const levels = levelsOf(pipe);
  for (const level of levels) {
    const check = checkHostFilesLevel(level);
    if (check.ok) {
      continue;
    }
    report.line(
      "FAIL",
      "runtime folder",
      check.reason === MISSING
        ? `no host has started yet in ${pipe.dir}; ${NO_FIREFOX}`
        : `${level} ${check.reason}; remove it and restart Firefox`,
    );
    return false;
  }
  let checked = true;
  for (const level of levels) {
    const acl = await checkFolderAcl(level, { env: options.env, run: options.run });
    if (acl.status === "open") {
      report.line(
        "FAIL",
        "runtime folder",
        `${level} is open to other accounts (${acl.trustees.join(", ")}); remove it and restart Firefox`,
      );
      return false;
    }
    if (acl.status === "unchecked") {
      checked = false;
      report.line("warn", "runtime folder", `could not check who can open ${level}: ${acl.reason}`);
    }
  }
  // An ok line only for a folder whose every level was found private.
  if (checked) {
    report.line("ok", "runtime folder", pipe.dir);
  }
  return true;
}

async function checkPipeHosts(
  options: PipeDoctorOptions,
  report: Report,
  seen: Seen | undefined,
): Promise<void> {
  let files: HostFiles;
  try {
    files = readHostFiles(options.pipe);
  } catch (error: unknown) {
    report.line("FAIL", "hosts", errorMessage(error));
    return;
  }
  for (const { file, reason } of files.bad) {
    report.line("warn", `host ${file}`, reason);
  }
  const targets = files.entries.map((entry) => ({
    name: entry.file,
    pid: entry.pid,
    probe: () => probeHost(entry.path, options.version, { key: entry.key, pipe: entry.pipe }),
  }));
  const answered = await reportHosts(targets, options, report, seen, reportPipeFailure);
  if (answered === 0) {
    report.line("FAIL", "hosts", `no running host answered in ${options.pipe.dir}; ${NO_FIREFOX}`);
  }
}

function reportPipeFailure(
  host: string,
  code: string | undefined,
  message: string,
  report: Report,
): void {
  if (code === "ENOENT") {
    // The host exited between listing and connecting.
    report.line("warn", host, "stale (the pipe is gone)");
  } else {
    report.line("FAIL", host, code ?? message);
  }
}

function checkExtension(
  path: string,
  welcome: WelcomeMessage,
  report: Report,
  update: string | undefined,
): void {
  const extension = welcome.extension;
  if (extension === undefined || !extension.connected) {
    report.line(
      "FAIL",
      "extension",
      `not connected to the host at ${path}; is the Foxleash extension installed and enabled?`,
    );
    return;
  }
  const { protocol, version, allUrls, oldestProtocol } = extension;
  const part: PartInfo = {
    part: "extension",
    protocol,
    version,
    ...(oldestProtocol === undefined ? {} : { oldest: oldestProtocol }),
  };
  report.line("ok", "extension", versionsOf(part));
  const host: PartInfo = { part: "host", protocol: welcome.protocol, version: welcome.version };
  const mismatch = protocolMismatch(part, host, update);
  if (mismatch !== null) {
    report.line("FAIL", "extension", mismatch);
  }
  const difference = versionDifference(part, host, update);
  if (difference !== null) {
    report.line("warn", "extension", difference);
  }
  if (allUrls === false) {
    report.line(
      "FAIL",
      "extension permissions",
      `access to all websites is not granted; ${ALL_WEBSITES_ACCESS_STEPS}`,
    );
  } else if (allUrls === true) {
    report.line("ok", "extension permissions", "access to all websites granted");
  } else {
    report.line("warn", "extension permissions", "not reported by this extension version");
  }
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
