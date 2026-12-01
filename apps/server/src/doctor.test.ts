import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { PassThrough, type Readable, Writable } from "node:stream";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ADDON_PAGE_URL,
  ALL_WEBSITES_ACCESS_STEPS,
  EXTENSION_ID,
  PROTOCOL_VERSION,
  protocolMismatch,
  SETUP_COMMAND,
  versionDifference,
} from "@foxleash/protocol";
import { type DoctorOptions, doctor, type PipeDoctorOptions, type Spawn } from "./doctor.ts";
import { createFrameReader, encodeFrame, FRAME_LIMIT } from "./framing.ts";
import {
  type Endpoint,
  type PipePlace,
  resolveHostFilesDir,
  windowsPipePath,
  writeHostFile,
} from "./host-files.ts";
import { type ExtensionSource, install, installPaths, nativeManifest } from "./install.ts";
import { type NewestRelease, withOverride } from "./newest-release.ts";
import type { System, WindowsSystem } from "./platform.ts";
import type { Launch, Run, RunResult } from "./run-command.ts";
import { type FakeHost, startFakeHost, testEndpoint } from "./testing/fake-host.ts";
import { TEMP_ROOT } from "./testing/temp-root.ts";
import { inWindowsRoot, OFF_WINDOWS } from "./testing/windows-root.ts";
import { SERVER_VERSION } from "./version.ts";
import { windowsHostPaths, windowsLauncherScript } from "./windows-setup.ts";

interface Fixture {
  home: string;
  main: string;
  manifest: string;
  launcher: string;
  socketDir: string;
}

interface Result {
  code: number;
  lines: string[];
}

interface RunCall {
  command: string;
  args: readonly string[];
  options: { timeoutMs: number };
}

interface SpawnCall {
  command: string;
  args: readonly string[];
  options: Parameters<Spawn>[2];
  child: ReturnType<Spawn> | undefined;
}

interface SpawnRecorder {
  spawn: Spawn;
  calls: SpawnCall[];
}

const LINUX: System = { platform: "linux" };
const uid = currentUid();
const root = mkdtempSync(path.join(TEMP_ROOT, "foxleash-test-"));
// The launcher is a /bin/sh script and the hosts listen on Unix sockets.
const UNIX_ONLY = process.platform === "win32" && "sh launchers and Unix sockets";
const pipeDir = path.join(root, "p");
mkdirSync(pipeDir);
const endpoint: Endpoint = testEndpoint(pipeDir) ?? windowsPipePath;
const WINDOWS_ENV = { SystemRoot: "C:\\Windows" };
const WHOAMI = "C:\\Windows\\System32\\whoami.exe";
const USER_SID = "S-1-5-21-1-2-3-1001";
const WIN_PRIVATE = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`;
const VERSION = "1.2.3";
const HOST_VERSION = "2.0.0";
// The host's, so that only the tests about a version difference see its warning.
const EXTENSION_VERSION = HOST_VERSION;
const SH = "/bin/sh";
const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const LIMIT = { timeout: 10_000 };
const REAL_LIMIT = { timeout: 20_000 };
const SHORT = { welcomeMs: 300, exitMs: 300, killMs: 300 };
const SETUP = "run npm run setup";
const FLATPAK_FIREFOX = ".var/app/org.mozilla.firefox";
const DEAD_PID = 2147483647;
// An unreadable host file's pid: never the test process's or its parent's, whose files
// the same tests write.
const BAD_PID = DEAD_PID - 1;
const PERMISSION_OK = "ok extension permissions: access to all websites granted";
// Linux refuses a script that names itself as its interpreter with ELOOP; macOS refuses any script
// as an interpreter.
const SELF_INTERPRETER = process.platform === "darwin" ? "ENOEXEC" : "ELOOP";
// Node's recursive rmSync reports the file it cannot delete on Linux, the folder left non-empty on
// macOS.
const UNDELETABLE = process.platform === "darwin" ? "ENOTEMPTY" : "EACCES";
const hosts: FakeHost[] = [];
const servers: net.Server[] = [];
let counter = 0;

after(async () => {
  setTimeout(() => process.exit(1), 5000).unref();
  await Promise.all(hosts.map((host) => host.close()));
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  rmSync(root, { recursive: true, force: true });
});

describe("doctor, everything in order", { skip: UNIX_ONLY }, () => {
  it("passes with the real host behind the launcher", REAL_LIMIT, async () => {
    const f = await fixture();
    await install({
      home: f.home,
      node: process.execPath,
      program: { kind: "source", main: MAIN },
      ...quiet(),
    });
    const host = await fakeHost(f.socketDir, process.pid);
    const closed = once(host.events, "close");
    const claude = fakeRun(claudeOk(process.execPath, MAIN));
    const result = await runDoctor(f, { node: process.execPath, main: MAIN, run: claude.run });
    assert.deepEqual(result.lines, [
      `ok native manifest: ${f.manifest}`,
      `ok launcher: ${f.launcher} runs host version ${SERVER_VERSION}, protocol ${PROTOCOL_VERSION}`,
      "ok claude code: foxleash is registered",
      `  Command: ${process.execPath}`,
      `  Args: ${MAIN} mcp`,
      `ok socket directory: ${f.socketDir}`,
      hostOk(host, process.pid),
      extensionOk(),
      PERMISSION_OK,
      "7 checks, 0 failed",
    ]);
    assert.equal(result.code, 0);
    assert.deepEqual(host.hellos, [
      { type: "hello", role: "mcp", protocol: PROTOCOL_VERSION, version: VERSION },
    ]);
    await closed;
    assert.equal(host.closes, 1);
  });

  it("passes with a fast launcher and sends it one extension hello", LIMIT, async () => {
    const f = await fixture();
    const host = await fakeHost(f.socketDir, process.pid);
    const recorder = recordingSpawn();
    const result = await runDoctor(f, { spawn: recorder.spawn });
    assert.deepEqual(result.lines, [...allOk(f, host), "7 checks, 0 failed"]);
    assert.equal(result.code, 0);
    assert.deepEqual(
      readFileSync(path.join(f.home, "stdin.bin")),
      encodeFrame(
        JSON.stringify({
          type: "hello",
          role: "extension",
          protocol: PROTOCOL_VERSION,
          version: VERSION,
        }),
      ),
    );
    const [call] = recorder.calls;
    assert.ok(call !== undefined && recorder.calls.length === 1);
    assert.equal(call.command, f.launcher);
    assert.deepEqual(call.args, []);
    assert.deepEqual(call.options.stdio, ["pipe", "pipe", "ignore"]);
    assert.equal(call.child?.exitCode, 0);
  });
});

describe("doctor, the native manifest", { skip: UNIX_ONLY }, () => {
  it("fails without a manifest and skips the launcher", LIMIT, async () => {
    const f = await fixture();
    const host = await fakeHost(f.socketDir, process.pid);
    unlinkSync(f.manifest);
    const recorder = recordingSpawn();
    const result = await runDoctor(f, { spawn: recorder.spawn });
    assert.deepEqual(result.lines, [
      `FAIL native manifest: ${f.manifest} does not exist; ${SETUP}`,
      ...claudeLines(f),
      `ok socket directory: ${f.socketDir}`,
      hostOk(host, process.pid),
      extensionOk(),
      PERMISSION_OK,
      "6 checks, 1 failed",
    ]);
    assert.equal(result.code, 1);
    assert.equal(recorder.calls.length, 0);
  });

  it(
    "fails a manifest that allows another extension and still runs the launcher",
    LIMIT,
    async () => {
      const f = await fixture();
      rewriteManifest(f, { allowed_extensions: ["other@example.com"] });
      const result = await runDoctor(f);
      assert.deepEqual(section(result, ["native manifest", "launcher"]), [
        `FAIL native manifest: ${f.manifest} does not allow the extension ${EXTENSION_ID}; ${SETUP}`,
        launcherOk(f),
      ]);
      assert.equal(result.code, 1);
    },
  );

  it("fails an allowed_extensions that is not a list", LIMIT, async () => {
    const f = await fixture();
    rewriteManifest(f, { allowed_extensions: EXTENSION_ID });
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["native manifest", "launcher"]), [
      `FAIL native manifest: ${f.manifest} does not allow the extension ${EXTENSION_ID}; ${SETUP}`,
      launcherOk(f),
    ]);
  });

  it("reports each bad field and skips a relative launcher path", LIMIT, async () => {
    const f = await fixture();
    rewriteManifest(f, { name: "other", type: "pipe", path: "relative/foxleash-host" });
    const recorder = recordingSpawn();
    const result = await runDoctor(f, { spawn: recorder.spawn });
    assert.deepEqual(section(result, ["native manifest", "launcher"]), [
      `FAIL native manifest: ${f.manifest} has a name other than "foxleash"; ${SETUP}`,
      `FAIL native manifest: ${f.manifest} has a type other than "stdio"; ${SETUP}`,
      `FAIL native manifest: ${f.manifest} has no absolute path to the launcher; ${SETUP}`,
    ]);
    assert.equal(result.code, 1);
    assert.equal(recorder.calls.length, 0);
  });

  it("reports every field of an empty object", LIMIT, async () => {
    const f = await fixture();
    writeFileSync(f.manifest, "{}");
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["native manifest", "launcher"]), [
      `FAIL native manifest: ${f.manifest} has a name other than "foxleash"; ${SETUP}`,
      `FAIL native manifest: ${f.manifest} has a type other than "stdio"; ${SETUP}`,
      `FAIL native manifest: ${f.manifest} does not allow the extension ${EXTENSION_ID}; ${SETUP}`,
      `FAIL native manifest: ${f.manifest} has no absolute path to the launcher; ${SETUP}`,
    ]);
  });

  for (const text of ["{", "[]", "null", "3", ""]) {
    it(`fails a manifest of ${JSON.stringify(text)} as not a JSON object`, LIMIT, async () => {
      const f = await fixture();
      writeFileSync(f.manifest, text);
      const recorder = recordingSpawn();
      const result = await runDoctor(f, { spawn: recorder.spawn });
      assert.deepEqual(section(result, ["native manifest", "launcher"]), [
        `FAIL native manifest: ${f.manifest} is not a JSON object; ${SETUP}`,
      ]);
      assert.equal(result.code, 1);
      assert.equal(recorder.calls.length, 0);
    });
  }

  it("fails a directory at the manifest path", LIMIT, async () => {
    const f = await fixture();
    unlinkSync(f.manifest);
    mkdirSync(f.manifest);
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["native manifest", "launcher"]), [
      `FAIL native manifest: ${f.manifest} is not a regular file; ${SETUP}`,
    ]);
    assert.equal(result.code, 1);
  });

  it("fails a manifest it cannot read", LIMIT, async () => {
    const f = await fixture();
    chmodSync(f.manifest, 0);
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["native manifest", "launcher"]), [
      `FAIL native manifest: ${f.manifest} cannot be read: EACCES; ${SETUP}`,
    ]);
    assert.equal(result.code, 1);
  });
});

describe("doctor, running the launcher", { skip: UNIX_ONLY }, () => {
  it("runs it with only HOME, PATH and a private runtime directory", LIMIT, async () => {
    const f = await fixture("exit 3\n");
    const recorder = recordingSpawn();
    const result = await runDoctor(f, { spawn: recorder.spawn });
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} exited with code 3 before answering; ${SETUP}`,
    ]);
    assert.equal(result.code, 1);
    const xdg = runtimeDir(recorder);
    assert.deepEqual(recorder.calls[0]?.options.env, {
      HOME: f.home,
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: xdg,
    });
    assert.ok(xdg.startsWith("/tmp/foxleash-doctor-"), xdg);
    assert.equal(existsSync(xdg), false);
  });

  it("names the cause when the launcher's program is not there", LIMIT, async () => {
    const f = await fixture();
    const node = path.join(f.home, "removed-node");
    await install({ home: f.home, node, program: { kind: "source", main: f.main }, ...quiet() });
    const result = await runDoctor(f, { node, run: fakeRun(claudeOk(node, f.main)).run });
    // macOS's default sh (bash 3.2) exits with 126 for an exec of a missing file; dash and later
    // bash exit with 127.
    const cause =
      process.platform === "darwin"
        ? "code 126 before answering, so the shell could not start"
        : "code 127 before answering, so the shell did not find";
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} exited with ${cause} what it runs: '${node}' '${f.main}' host; ${SETUP}`,
    ]);
    assert.equal(result.code, 1);
  });

  it("names the cause when the shell cannot start the launcher's program", LIMIT, async () => {
    const f = await fixture();
    const node = path.join(f.home, "not-executable-node");
    writeFileSync(node, "", { mode: 0o644 });
    await install({ home: f.home, node, program: { kind: "source", main: f.main }, ...quiet() });
    const result = await runDoctor(f, { node, run: fakeRun(claudeOk(node, f.main)).run });
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} exited with code 126 before answering, so the shell could not start what it runs: '${node}' '${f.main}' host; ${SETUP}`,
    ]);
    assert.equal(result.code, 1);
  });

  it("survives a launcher that exits without reading its input", LIMIT, async () => {
    const f = await fixture("exit 3\n");
    // Larger than a pipe buffer, so the write is still pending when the launcher exits.
    const result = await runDoctor(f, { version: "1".repeat(1_000_000) });
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} exited with code 3 before answering; ${SETUP}`,
    ]);
  });

  it("stops waiting for a launcher whose child holds its output", LIMIT, async () => {
    const f = await fixture('sleep 30 &\necho $! > "$HOME/child.pid"\nexec sleep 30\n');
    const started = performance.now();
    const result = await runDoctor(f, { timeouts: SHORT });
    process.kill(Number(readFileSync(path.join(f.home, "child.pid"), "utf8")));
    assert.ok(performance.now() - started < 3000);
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} did not answer within 0.3 s; ${SETUP}`,
    ]);
  });

  it("kills a launcher that never answers", LIMIT, async () => {
    const f = await fixture("exec sleep 30\n");
    const recorder = recordingSpawn();
    const started = performance.now();
    const result = await runDoctor(f, { spawn: recorder.spawn, timeouts: SHORT });
    assert.ok(performance.now() - started < 3000);
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} did not answer within 0.3 s; ${SETUP}`,
    ]);
    assert.equal(result.code, 1);
    assert.equal(recorder.calls[0]?.child?.signalCode, "SIGTERM");
    assert.equal(existsSync(runtimeDir(recorder)), false);
  });

  it("kills a launcher that ignores SIGTERM with SIGKILL", LIMIT, async () => {
    const f = await fixture(`trap '' TERM\n${printfFrame(launcherWelcome())}\nexec sleep 30\n`);
    const recorder = recordingSpawn();
    const result = await runDoctor(f, { spawn: recorder.spawn, timeouts: SHORT });
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} did not exit within 0.3 s after its input closed; ${SETUP}`,
    ]);
    assert.equal(recorder.calls[0]?.child?.signalCode, "SIGKILL");
    assert.equal(existsSync(runtimeDir(recorder)), false);
  });

  it("kills a launcher that answers but does not exit", LIMIT, async () => {
    const f = await fixture(`${printfFrame(launcherWelcome())}\nexec sleep 30\n`);
    const recorder = recordingSpawn();
    const started = performance.now();
    const result = await runDoctor(f, { spawn: recorder.spawn, timeouts: SHORT });
    assert.ok(performance.now() - started < 3000);
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} did not exit within 0.3 s after its input closed; ${SETUP}`,
    ]);
    assert.equal(result.code, 1);
    assert.equal(recorder.calls[0]?.child?.signalCode, "SIGTERM");
    assert.equal(existsSync(runtimeDir(recorder)), false);
  });

  it("fails a launcher that exits non-zero after answering", LIMIT, async () => {
    const f = await fixture(`${printfFrame(launcherWelcome())}\ncat > /dev/null\nexit 4\n`);
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} exited with code 4 after answering; ${SETUP}`,
    ]);
    assert.equal(result.code, 1);
  });

  it("names the signal that ended a launcher", LIMIT, async () => {
    const f = await fixture("kill -KILL $$\n");
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} exited with signal SIGKILL before answering; ${SETUP}`,
    ]);
  });

  it("fails a launcher that answers with something else", LIMIT, async () => {
    const f = await fixture(`${printfFrame({})}\nexec cat > /dev/null\n`);
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} did not answer with a welcome; ${SETUP}`,
    ]);
    assert.equal(result.code, 1);
  });

  it("fails a launcher that answers with an unreadable frame", LIMIT, async () => {
    const f = await fixture(`${printfBytes(encodeFrame("{"))}\nexec cat > /dev/null\n`);
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} did not answer with a welcome; ${SETUP}`,
    ]);
  });

  it("judges the first frame only", LIMIT, async () => {
    const f = await fixture(
      `${printfFrame({})}\nsleep 0.2\n${printfFrame(launcherWelcome())}\nexec cat > /dev/null\n`,
    );
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} did not answer with a welcome; ${SETUP}`,
    ]);
  });

  it("waits for a welcome split across writes", LIMIT, async () => {
    const frame = encodeFrame(JSON.stringify(launcherWelcome()));
    const f = await fixture(
      `${printfBytes(frame.subarray(0, 6))}\nsleep 0.2\n${printfBytes(frame.subarray(6))}\nexec cat > /dev/null\n`,
    );
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["launcher"]), [launcherOk(f)]);
  });

  it("reports a launcher without its exec bit, without a stack trace", LIMIT, async () => {
    const f = await fixture();
    chmodSync(f.launcher, 0o644);
    const recorder = recordingSpawn();
    const result = await runDoctor(f, { spawn: recorder.spawn });
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: cannot run ${f.launcher}: EACCES; ${SETUP}`,
    ]);
    assert.equal(result.code, 1);
    for (const line of result.lines) {
      assert.ok(!line.includes("    at ") && !line.includes("Error"), line);
    }
    assert.equal(existsSync(runtimeDir(recorder)), false);
  });

  it("reports a launcher that spawn refuses at once", LIMIT, async () => {
    const f = await fixture();
    writeFileSync(f.launcher, `#!${f.launcher}\n`);
    const recorder = recordingSpawn();
    const result = await runDoctor(f, { spawn: recorder.spawn });
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: cannot run ${f.launcher}: ${SELF_INTERPRETER}; ${SETUP}`,
      `warn launcher: the launcher runs #!${f.launcher}; run npm run setup to switch`,
    ]);
    assert.equal(result.code, 1);
    assert.equal(existsSync(runtimeDir(recorder)), false);
  });

  it("names the error code of any spawn failure", LIMIT, async () => {
    const f = await fixture();
    const spawns: Spawn[] = [
      () => {
        throw new Error("no code");
      },
      () => {
        throw Object.assign(new Error("numeric"), { code: 7 });
      },
    ];
    for (const failing of spawns) {
      const result = await runDoctor(f, { spawn: failing });
      assert.deepEqual(section(result, ["launcher"]), [
        `FAIL launcher: cannot run ${f.launcher}: UNKNOWN; ${SETUP}`,
      ]);
    }
  });

  it("fails a missing launcher without running anything", LIMIT, async () => {
    const f = await fixture();
    const missing = path.join(f.home, "missing-launcher");
    rewriteManifest(f, { path: missing });
    const recorder = recordingSpawn();
    const result = await runDoctor(f, { spawn: recorder.spawn });
    assert.deepEqual(section(result, ["native manifest", "launcher"]), [
      `ok native manifest: ${f.manifest}`,
      `FAIL launcher: ${missing} does not exist; ${SETUP}`,
    ]);
    assert.equal(result.code, 1);
    assert.equal(recorder.calls.length, 0);
  });

  it("fails a directory at the launcher path", LIMIT, async () => {
    const f = await fixture();
    rewriteManifest(f, { path: f.home });
    const recorder = recordingSpawn();
    const result = await runDoctor(f, { spawn: recorder.spawn });
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.home} is not a regular file; ${SETUP}`,
    ]);
    assert.equal(recorder.calls.length, 0);
  });

  it("fails a launcher it cannot read", LIMIT, async () => {
    const f = await fixture();
    chmodSync(f.launcher, 0);
    const recorder = recordingSpawn();
    const result = await runDoctor(f, { spawn: recorder.spawn });
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${f.launcher} cannot be read: EACCES; ${SETUP}`,
    ]);
    assert.equal(result.code, 1);
    assert.equal(recorder.calls.length, 0);
  });

  it("warns when it cannot remove the runtime directory", LIMIT, async () => {
    const f = await fixture(
      [
        'mkdir "$XDG_RUNTIME_DIR/x"',
        ': > "$XDG_RUNTIME_DIR/x/f"',
        'chmod 500 "$XDG_RUNTIME_DIR/x"',
        printfFrame(launcherWelcome()),
        "exec cat > /dev/null",
        "",
      ].join("\n"),
    );
    const recorder = recordingSpawn();
    await fakeHost(f.socketDir, process.pid);
    try {
      const result = await runDoctor(f, { spawn: recorder.spawn });
      assert.deepEqual(section(result, ["launcher"]), [
        launcherOk(f),
        `warn launcher: cannot remove ${runtimeDir(recorder)}: ${UNDELETABLE}`,
      ]);
      assert.equal(result.code, 0);
    } finally {
      // Outside root, so after() would not remove it.
      const xdg = recorder.calls[0]?.options.env?.XDG_RUNTIME_DIR;
      if (xdg !== undefined && existsSync(path.join(xdg, "x"))) {
        chmodSync(path.join(xdg, "x"), 0o700);
      }
      if (xdg !== undefined) {
        rmSync(xdg, { recursive: true, force: true });
      }
    }
  });

  it("says an empty launcher runs nothing", LIMIT, async () => {
    const f = await fixture();
    writeFileSync(f.launcher, "");
    const result = await runDoctor(f);
    // Linux spawns through execvp, which runs an empty file with /bin/sh; macOS's posix_spawn
    // refuses it.
    const outcome =
      process.platform === "darwin"
        ? `cannot run ${f.launcher}: ENOEXEC`
        : `${f.launcher} exited with code 0 before answering`;
    assert.deepEqual(section(result, ["launcher"]), [
      `FAIL launcher: ${outcome}; ${SETUP}`,
      "warn launcher: the launcher runs nothing; run npm run setup to switch",
    ]);
  });

  it("cuts a long launcher line at 200 characters", LIMIT, async () => {
    const f = await fixture();
    const tail = `cat > /dev/null #${"x".repeat(300)}`;
    writeFileSync(
      f.launcher,
      `#!/bin/sh\n${printfFrame(launcherWelcome())}\n  exec ${tail}  \n\n  \n`,
    );
    await fakeHost(f.socketDir, process.pid);
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["launcher"]), [
      launcherOk(f),
      `warn launcher: the launcher runs ${tail.slice(0, 200)}...; run npm run setup to switch`,
    ]);
    assert.equal(result.code, 0);
  });

  it("keeps a launcher line of exactly 200 characters whole", LIMIT, async () => {
    const f = await fixture();
    const tail = `#${"x".repeat(199)}`;
    writeFileSync(
      f.launcher,
      `#!/bin/sh\n${printfFrame(launcherWelcome())}\ncat >/dev/null\n${tail}\n`,
    );
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["launcher"]), [
      launcherOk(f),
      `warn launcher: the launcher runs ${tail}; run npm run setup to switch`,
    ]);
  });

  it("fails a launcher on another protocol", LIMIT, async () => {
    const other = PROTOCOL_VERSION + 1;
    const f = await fixture(answering(launcherWelcome(other)));
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["launcher"]), [
      `ok launcher: ${f.launcher} runs host version ${HOST_VERSION}, protocol ${other}`,
      `FAIL launcher: ${protocolMismatch(
        { part: "host", protocol: other, version: HOST_VERSION },
        { part: "mcp", protocol: PROTOCOL_VERSION, version: VERSION },
      )}`,
    ]);
    assert.equal(result.code, 1);
  });

  it("warns about a launcher for another checkout", LIMIT, async () => {
    const f = await fixture();
    const otherMain = path.join(f.home, "other main.sh");
    writeFileSync(otherMain, answering(launcherWelcome()));
    await install({
      home: f.home,
      node: SH,
      program: { kind: "source", main: otherMain },
      ...quiet(),
    });
    const host = await fakeHost(f.socketDir, process.pid);
    const result = await runDoctor(f);
    assert.deepEqual(result.lines, [
      `ok native manifest: ${f.manifest}`,
      launcherOk(f),
      `warn launcher: the launcher runs '${SH}' '${otherMain}' host; run npm run setup to switch`,
      ...claudeLines(f),
      `ok socket directory: ${f.socketDir}`,
      hostOk(host, process.pid),
      extensionOk(),
      PERMISSION_OK,
      "8 checks, 0 failed",
    ]);
    assert.equal(result.code, 0);
  });
});

describe("doctor, the setup command it names", { skip: UNIX_ONLY }, () => {
  it("names the setup command it is given", LIMIT, async () => {
    const f = await fixture();
    unlinkSync(f.manifest);
    const result = await runDoctor(f, { setupCommand: SETUP_COMMAND });
    assert.deepEqual(section(result, ["native manifest"]), [
      `FAIL native manifest: ${f.manifest} does not exist; run ${SETUP_COMMAND}`,
    ]);
  });

  it("expects the installed copy after a setup from the bundle", LIMIT, async () => {
    const f = await fixture();
    const bundle = path.join(f.home, "bundle.sh");
    writeFileSync(bundle, answering(launcherWelcome()));
    await install({
      home: f.home,
      node: SH,
      program: { kind: "bundle", file: bundle },
      ...quiet(),
    });
    const copy = installPaths(f.home, LINUX).program;
    const result = await runDoctor(f, {
      main: copy,
      setupCommand: SETUP_COMMAND,
      run: fakeRun(claudeOk(SH, copy)).run,
    });
    assert.deepEqual(section(result, ["launcher", "claude code"]), [
      launcherOk(f),
      "ok claude code: foxleash is registered",
      `  Command: ${SH}`,
      `  Args: ${copy} mcp`,
    ]);
  });
});

describe("doctor, Claude Code", { skip: UNIX_ONLY }, () => {
  it("asks claude mcp get for foxleash with a 15 s limit", LIMIT, async () => {
    const f = await fixture();
    const claude = fakeRun(claudeOk(SH, f.main));
    const result = await runDoctor(f, { run: claude.run });
    assert.deepEqual(claude.calls, [
      { command: "claude", args: ["mcp", "get", "foxleash"], options: { timeoutMs: 15_000 } },
    ]);
    assert.deepEqual(section(result, ["claude code"]), claudeLines(f));
  });

  it("warns when the registration runs something else", LIMIT, async () => {
    const f = await fixture();
    const claude = fakeRun(claudeOk("npx", "chrome-devtools-mcp@latest"));
    const result = await runDoctor(f, { run: claude.run });
    assert.deepEqual(section(result, ["claude code"]), [
      `warn claude code: registered as npx chrome-devtools-mcp@latest mcp, expected ${SH} ${f.main} mcp; ${SETUP}`,
    ]);
  });

  it("shows the one line it found", LIMIT, async () => {
    const f = await fixture();
    for (const [stdout, line] of [
      ["foxleash:\n  Command: npx\n", "  Command: npx"],
      ["foxleash:\n  Args: x y\n", "  Args: x y"],
    ] as const) {
      const claude = fakeRun({ status: "ok", code: 0, stdout, stderr: "" });
      const result = await runDoctor(f, { run: claude.run });
      assert.deepEqual(section(result, ["claude code"]), [
        "ok claude code: foxleash is registered",
        line,
      ]);
    }
  });

  it("shows no lines when it found none, and uses the first of each", LIMIT, async () => {
    const f = await fixture();
    const none = fakeRun({ status: "ok", code: 0, stdout: "foxleash:\n", stderr: "" });
    assert.deepEqual(section(await runDoctor(f, { run: none.run }), ["claude code"]), [
      "ok claude code: foxleash is registered",
    ]);
    const twice = fakeRun({
      status: "ok",
      code: 0,
      stdout: `Command:   ${SH}  \nArgs: ${f.main} mcp\nCommand: npx\nArgs: other\n`,
      stderr: "",
    });
    assert.deepEqual(
      section(await runDoctor(f, { run: twice.run }), ["claude code"]),
      claudeLines(f),
    );
  });

  const others: [RunResult, string][] = [
    [
      { status: "failed", code: 1, stdout: "", stderr: "" },
      `FAIL claude code: not registered; ${SETUP}`,
    ],
    [{ status: "missing" }, "warn claude code: claude is not on PATH; skipped"],
    [{ status: "timeout" }, "warn claude code: claude mcp get did not finish in 15 s"],
  ];
  for (const [answer, line] of others) {
    it(`reports claude mcp get ${answer.status}`, LIMIT, async () => {
      const f = await fixture();
      const host = await fakeHost(f.socketDir, process.pid);
      const failed = answer.status === "failed" ? 1 : 0;
      const result = await runDoctor(f, { run: fakeRun(answer).run });
      assert.deepEqual(result.lines, [
        `ok native manifest: ${f.manifest}`,
        launcherOk(f),
        line,
        `ok socket directory: ${f.socketDir}`,
        hostOk(host, process.pid),
        extensionOk(),
        PERMISSION_OK,
        `7 checks, ${failed} failed`,
      ]);
      assert.equal(result.code, failed);
    });
  }
});

describe("doctor, the socket directory", { skip: UNIX_ONLY }, () => {
  it("fails a missing directory and skips the hosts", LIMIT, async () => {
    const f = await fixture();
    const missing = path.join(root, "no-such-dir");
    const result = await runDoctor(f, { socketDir: missing });
    assert.deepEqual(result.lines, [
      `ok native manifest: ${f.manifest}`,
      launcherOk(f),
      ...claudeLines(f),
      `FAIL socket directory: no host has started yet in ${missing}; is Firefox running with the Foxleash extension?`,
      "4 checks, 1 failed",
    ]);
    assert.equal(result.code, 1);
  });

  it("adds the Flatpak step to a missing directory", LIMIT, async () => {
    const f = await fixture();
    const missing = path.join(root, "no-such-dir-flatpak");
    addFlatpakFirefox(f);
    const result = await runDoctor(f, { socketDir: missing });
    assert.deepEqual(result.lines, [
      `ok native manifest: ${f.manifest}`,
      launcherOk(f),
      ...claudeLines(f),
      `FAIL socket directory: no host has started yet in ${missing}; is Firefox running with the Foxleash extension?`,
      ...flatpakLines(f),
      "4 checks, 1 failed",
    ]);
    assert.equal(result.code, 1);
  });

  it("fails a directory open to others and skips the hosts", LIMIT, async () => {
    const f = await fixture();
    await fakeHost(f.socketDir, process.pid);
    chmodSync(f.socketDir, 0o755);
    const result = await runDoctor(f);
    chmodSync(f.socketDir, 0o700);
    assert.deepEqual(section(result, ["socket directory", "hosts", "extension"]), [
      `FAIL socket directory: ${f.socketDir} is open to other users (mode 0755); remove it and restart Firefox`,
    ]);
    assert.equal(result.lines.at(-1), "4 checks, 1 failed");
  });

  it("leaves the Flatpak step out when the directory is open to others", LIMIT, async () => {
    const f = await fixture();
    addFlatpakFirefox(f);
    await fakeHost(f.socketDir, process.pid);
    chmodSync(f.socketDir, 0o755);
    const result = await runDoctor(f);
    chmodSync(f.socketDir, 0o700);
    assert.deepEqual(result.lines.slice(-2), [
      `FAIL socket directory: ${f.socketDir} is open to other users (mode 0755); remove it and restart Firefox`,
      "4 checks, 1 failed",
    ]);
  });

  it("warns about each skipped candidate first", LIMIT, async () => {
    const f = await fixture();
    await fakeHost(f.socketDir, process.pid);
    const skipped = ["XDG_RUNTIME_DIR is empty", "/run/user/1000 does not exist"];
    const result = await runDoctor(f, { skipped });
    assert.deepEqual(section(result, ["socket directory"]), [
      "warn socket directory: skipped XDG_RUNTIME_DIR is empty",
      "warn socket directory: skipped /run/user/1000 does not exist",
      `ok socket directory: ${f.socketDir}`,
    ]);
    assert.equal(result.code, 0);
  });
});

describe("doctor, a socket directory with a parent", { skip: UNIX_ONLY }, () => {
  it("fails a missing parent as no host yet", LIMIT, async () => {
    const f = await fixture();
    const socketParent = path.join(root, "no-such-parent");
    const socketDir = path.join(socketParent, "run");
    const result = await runDoctor(f, { socketDir, socketParent });
    assert.deepEqual(section(result, ["socket directory", "hosts"]), [
      `FAIL socket directory: no host has started yet in ${socketDir}; is Firefox running with the Foxleash extension?`,
    ]);
  });

  it("fails a parent open to others, naming it", LIMIT, async () => {
    const f = await fixture();
    const socketParent = privateDir();
    const socketDir = path.join(socketParent, "run");
    mkdirSync(socketDir, { mode: 0o700 });
    await fakeHost(socketDir, process.pid);
    chmodSync(socketParent, 0o755);
    const result = await runDoctor(f, { socketDir, socketParent });
    assert.deepEqual(section(result, ["socket directory", "hosts", "extension"]), [
      `FAIL socket directory: ${socketParent} is open to other users (mode 0755); remove it and restart Firefox`,
    ]);
  });

  it("checks the hosts below a private parent", LIMIT, async () => {
    const f = await fixture();
    const socketParent = privateDir();
    const socketDir = path.join(socketParent, "run");
    mkdirSync(socketDir, { mode: 0o700 });
    const host = await fakeHost(socketDir, process.pid);
    const result = await runDoctor(f, { socketDir, socketParent });
    assert.deepEqual(section(result, ["socket directory", "hosts"]), [
      `ok socket directory: ${socketDir}`,
      hostOk(host, process.pid),
    ]);
    assert.equal(result.code, 0);
  });
});

describe("doctor on macOS", { skip: UNIX_ONLY }, () => {
  it("reads the native manifest from the account's Library", LIMIT, async () => {
    const f = await macFixture();
    const host = await fakeHost(f.socketDir, process.pid);
    const result = await runDoctor(f, { system: f.system, socketSource: "Application Support" });
    assert.equal(
      f.manifest,
      path.join(f.home, "Library/Application Support/Mozilla/NativeMessagingHosts/foxleash.json"),
    );
    assert.deepEqual(result.lines, [...allOk(f, host), "7 checks, 0 failed"]);
  });

  it("warns first when HOME is not the account's home folder", LIMIT, async () => {
    const osHome = privateDir();
    const f = await macFixture(osHome);
    await fakeHost(f.socketDir, process.pid);
    const result = await runDoctor(f, { system: f.system, socketSource: "Application Support" });
    assert.deepEqual(result.lines.slice(0, 2), [
      `warn home: HOME is ${f.home}, but your account's home folder is ${osHome}: Firefox reads the native manifest from ${osHome}, and Foxleash keeps its own files in ${f.home}`,
      `ok native manifest: ${path.join(osHome, "Library/Application Support/Mozilla/NativeMessagingHosts/foxleash.json")}`,
    ]);
    assert.equal(result.code, 0);
  });

  it("leaves the Flatpak step out of both no-host failures", LIMIT, async () => {
    const f = await macFixture();
    addFlatpakFirefox(f);
    const missing = path.join(root, "no-such-dir-mac");
    const options = { system: f.system, socketSource: "/tmp" } as const;
    const noDir = await runDoctor(f, { ...options, socketDir: missing });
    assert.deepEqual(noDir.lines.slice(-2), [
      `FAIL socket directory: no host has started yet in ${missing}; is Firefox running with the Foxleash extension?`,
      "4 checks, 1 failed",
    ]);
    const empty = await runDoctor(f, options);
    assert.deepEqual(empty.lines.slice(-2), [noHost(f), "5 checks, 1 failed"]);
  });

  it(
    "warns that a Firefox from the Dock misses XDG_RUNTIME_DIR when no host is there",
    LIMIT,
    async () => {
      const f = await macFixture();
      const missing = path.join(root, "no-such-dir-xdg");
      const options = { system: f.system, socketSource: "XDG_RUNTIME_DIR" } as const;
      const noDir = await runDoctor(f, { ...options, socketDir: missing });
      assert.deepEqual(noDir.lines.slice(-3), [
        `FAIL socket directory: no host has started yet in ${missing}; is Firefox running with the Foxleash extension?`,
        xdgWarning(missing),
        "5 checks, 1 failed",
      ]);
      const empty = await runDoctor(f, options);
      assert.deepEqual(empty.lines.slice(-3), [
        noHost(f),
        xdgWarning(f.socketDir),
        "6 checks, 1 failed",
      ]);
    },
  );

  it("leaves the XDG_RUNTIME_DIR warning out when a host answers", LIMIT, async () => {
    const f = await macFixture();
    const host = await fakeHost(f.socketDir, process.pid);
    const result = await runDoctor(f, { system: f.system, socketSource: "XDG_RUNTIME_DIR" });
    assert.deepEqual(result.lines, [...allOk(f, host), "7 checks, 0 failed"]);
  });

  it("leaves the XDG_RUNTIME_DIR warning out for another socket directory", LIMIT, async () => {
    const f = await macFixture();
    for (const socketSource of ["Application Support", "/tmp"] as const) {
      const result = await runDoctor(f, { system: f.system, socketSource });
      assert.deepEqual(result.lines.slice(-2), [noHost(f), "5 checks, 1 failed"], socketSource);
    }
  });

  it("leaves the XDG_RUNTIME_DIR warning out of a directory open to others", LIMIT, async () => {
    const f = await macFixture();
    chmodSync(f.socketDir, 0o755);
    const result = await runDoctor(f, { system: f.system, socketSource: "XDG_RUNTIME_DIR" });
    chmodSync(f.socketDir, 0o700);
    assert.deepEqual(result.lines.slice(-2), [
      `FAIL socket directory: ${f.socketDir} is open to other users (mode 0755); remove it and restart Firefox`,
      "4 checks, 1 failed",
    ]);
  });
});

describe("doctor, the hosts", { skip: UNIX_ONLY }, () => {
  it("fails a socket directory it cannot list", LIMIT, async () => {
    const f = await fixture();
    chmodSync(f.socketDir, 0o300);
    const result = await runDoctor(f);
    chmodSync(f.socketDir, 0o700);
    assert.deepEqual(section(result, ["socket directory", "hosts"]), [
      `ok socket directory: ${f.socketDir}`,
      `FAIL hosts: The Foxleash socket directory ${f.socketDir} cannot be read: EACCES; remove it, or set XDG_RUNTIME_DIR to a private directory, and try again.`,
    ]);
    assert.equal(result.code, 1);
  });

  it("leaves the Flatpak step out when it cannot list the directory", LIMIT, async () => {
    const f = await fixture();
    addFlatpakFirefox(f);
    chmodSync(f.socketDir, 0o300);
    const result = await runDoctor(f);
    chmodSync(f.socketDir, 0o700);
    assert.ok(
      result.lines.every((line) => !line.includes("Flatpak")),
      result.lines.join("\n"),
    );
    assert.equal(result.code, 1);
  });

  it("fails with only a socket of a dead process", LIMIT, async () => {
    const f = await fixture();
    const stale = await staleSocket(f.socketDir, DEAD_PID);
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["hosts", "extension"]), [
      `warn host ${stale}: stale (no process ${DEAD_PID})`,
      noHost(f),
    ]);
    assert.equal(result.code, 1);
  });

  it("fails with only a socket nothing listens on", LIMIT, async () => {
    const f = await fixture();
    const stale = await staleSocket(f.socketDir, process.pid);
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["hosts", "extension"]), [
      `warn host ${stale}: stale (nothing listening)`,
      noHost(f),
    ]);
    assert.equal(result.code, 1);
  });

  it("fails with an empty directory", LIMIT, async () => {
    const f = await fixture();
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["hosts", "extension"]), [noHost(f)]);
    assert.equal(result.code, 1);
  });

  it("adds the Flatpak step to an empty directory", LIMIT, async () => {
    const f = await fixture();
    addFlatpakFirefox(f);
    const result = await runDoctor(f);
    assert.deepEqual(result.lines.slice(result.lines.indexOf(noHost(f))), [
      noHost(f),
      ...flatpakLines(f),
      "5 checks, 1 failed",
    ]);
    assert.equal(result.code, 1);
  });

  it("leaves the Flatpak step out when a host answers", LIMIT, async () => {
    const f = await fixture();
    addFlatpakFirefox(f);
    const host = await fakeHost(f.socketDir, process.pid);
    const result = await runDoctor(f);
    assert.deepEqual(result.lines, [...allOk(f, host), "7 checks, 0 failed"]);
    assert.equal(result.code, 0);
  });

  it("ignores a file where the Flatpak folder would be", LIMIT, async () => {
    const f = await fixture();
    mkdirSync(path.join(f.home, ".var/app"), { recursive: true });
    writeFileSync(path.join(f.home, FLATPAK_FIREFOX), "");
    const result = await runDoctor(f);
    assert.ok(
      result.lines.every((line) => !line.includes("Flatpak")),
      result.lines.join("\n"),
    );
    assert.equal(result.lines.at(-1), "5 checks, 1 failed");
    assert.equal(result.code, 1);
  });

  it("passes with a stale socket next to an answering host", LIMIT, async () => {
    const f = await fixture();
    const host = await fakeHost(f.socketDir, process.pid);
    age(host.path, 100);
    const stale = await staleSocket(f.socketDir, process.ppid);
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["hosts", "extension"]), [
      `warn host ${stale}: stale (nothing listening)`,
      hostOk(host, process.pid),
      extensionOk(),
      PERMISSION_OK,
    ]);
    assert.equal(result.code, 0);
  });

  it("fails a host that does not answer with a welcome", LIMIT, async () => {
    const f = await fixture();
    const host = await fakeHost(f.socketDir, process.pid, { type: "nope" });
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["hosts", "extension"]), [
      `FAIL host ${host.path}: The Foxleash native host at ${host.path} did not answer with a welcome.`,
      noHost(f),
    ]);
    assert.equal(result.code, 1);
  });

  it("fails a host socket it may not connect to", LIMIT, async () => {
    const f = await fixture();
    const host = await fakeHost(f.socketDir, process.pid);
    chmodSync(host.path, 0);
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["hosts", "extension"]), [
      `FAIL host ${host.path}: EACCES`,
      noHost(f),
    ]);
    assert.equal(result.code, 1);
  });

  it("calls a socket that vanished before the connect stale", LIMIT, async () => {
    const f = await fixture();
    const older = await staleSocket(f.socketDir, process.ppid);
    age(older, 100);
    const newer = path.join(f.socketDir, `${process.pid}.sock`);
    const server = net.createServer((socket) => {
      unlinkSync(older);
      const reader = createFrameReader(FRAME_LIMIT);
      socket.on("error", () => {});
      socket.on("data", (chunk: Buffer) => {
        if (reader.push(chunk).length > 0) {
          socket.write(encodeFrame(JSON.stringify(hostWelcome())));
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(newer, resolve));
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["hosts", "extension"]), [
      `ok host ${newer} (pid ${process.pid}): version ${HOST_VERSION}, protocol ${PROTOCOL_VERSION}`,
      extensionOk(),
      PERMISSION_OK,
      `warn host ${older}: stale (the socket is gone)`,
    ]);
    assert.equal(result.code, 0);
  });

  it("fails a host on another protocol", LIMIT, async () => {
    const f = await fixture();
    const other = PROTOCOL_VERSION + 1;
    const host = await fakeHost(f.socketDir, process.pid, hostWelcome(connected(), other));
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["hosts", "extension"]), [
      hostOk(host, process.pid, other),
      `FAIL host ${host.path}: ${protocolMismatch(
        { part: "mcp", protocol: PROTOCOL_VERSION, version: VERSION },
        { part: "host", protocol: other, version: HOST_VERSION },
      )}`,
      `ok extension: version ${EXTENSION_VERSION}, protocol ${PROTOCOL_VERSION}`,
      `FAIL extension: ${protocolMismatch(
        { part: "extension", protocol: PROTOCOL_VERSION, version: EXTENSION_VERSION },
        { part: "host", protocol: other, version: HOST_VERSION },
      )}`,
      PERMISSION_OK,
    ]);
    assert.equal(result.code, 1);
  });

  it("lists each host's extension under that host", LIMIT, async () => {
    const f = await fixture();
    const older = await fakeHost(
      f.socketDir,
      process.ppid,
      hostWelcome({ connected: true, protocol: PROTOCOL_VERSION, version: "0.8.0" }),
    );
    age(older.path, 100);
    const newer = await fakeHost(f.socketDir, process.pid);
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["hosts", "extension"]), [
      hostOk(newer, process.pid),
      extensionOk(),
      PERMISSION_OK,
      hostOk(older, process.ppid),
      `ok extension: version 0.8.0, protocol ${PROTOCOL_VERSION}`,
      `warn extension: ${versionDifference(
        { part: "extension", protocol: PROTOCOL_VERSION, version: "0.8.0" },
        { part: "host", protocol: PROTOCOL_VERSION, version: HOST_VERSION },
      )}`,
      "warn extension permissions: not reported by this extension version",
    ]);
    assert.equal(result.code, 0);
  });
});

describe("doctor, the extension", { skip: UNIX_ONLY }, () => {
  const notConnected: [string, unknown][] = [
    ["disconnected", { connected: false }],
    ["absent", undefined],
  ];
  for (const [name, extension] of notConnected) {
    it(`fails an extension that is ${name}`, LIMIT, async () => {
      const f = await fixture();
      const welcome = { type: "welcome", protocol: PROTOCOL_VERSION, version: HOST_VERSION };
      const host = await fakeHost(
        f.socketDir,
        process.pid,
        extension === undefined ? welcome : { ...welcome, extension },
      );
      const result = await runDoctor(f);
      assert.deepEqual(section(result, ["hosts", "extension"]), [
        hostOk(host, process.pid),
        `FAIL extension: not connected to the host at ${host.path}; is the Foxleash extension installed and enabled?`,
      ]);
      assert.equal(result.code, 1);
    });
  }

  it("fails an extension on another protocol", LIMIT, async () => {
    const f = await fixture();
    const other = PROTOCOL_VERSION + 1;
    await fakeHost(
      f.socketDir,
      process.pid,
      hostWelcome({ connected: true, protocol: other, version: EXTENSION_VERSION, allUrls: true }),
    );
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["extension"]), [
      `ok extension: version ${EXTENSION_VERSION}, protocol ${other}`,
      `FAIL extension: ${protocolMismatch(
        { part: "extension", protocol: other, version: EXTENSION_VERSION },
        { part: "host", protocol: PROTOCOL_VERSION, version: HOST_VERSION },
      )}`,
      PERMISSION_OK,
    ]);
    assert.equal(result.code, 1);
  });

  it("accepts a newer extension that serves the host's protocol", LIMIT, async () => {
    const f = await fixture();
    const newer = PROTOCOL_VERSION + 1;
    await fakeHost(
      f.socketDir,
      process.pid,
      hostWelcome({
        connected: true,
        protocol: newer,
        version: EXTENSION_VERSION,
        allUrls: true,
        oldestProtocol: PROTOCOL_VERSION,
      }),
    );
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["extension"]), [
      `ok extension: version ${EXTENSION_VERSION}, protocol ${newer}, which works with protocol ${PROTOCOL_VERSION} and later`,
      PERMISSION_OK,
    ]);
    assert.equal(result.code, 0);
  });

  it("fails a newer extension that no longer serves the host's protocol", LIMIT, async () => {
    const f = await fixture();
    const newer = PROTOCOL_VERSION + 2;
    const oldest = PROTOCOL_VERSION + 1;
    await fakeHost(
      f.socketDir,
      process.pid,
      hostWelcome({
        connected: true,
        protocol: newer,
        version: EXTENSION_VERSION,
        allUrls: true,
        oldestProtocol: oldest,
      }),
    );
    const result = await runDoctor(f);
    const window = `version ${EXTENSION_VERSION}, protocol ${newer}, which works with protocol ${oldest} and later`;
    assert.deepEqual(section(result, ["extension"]), [
      `ok extension: ${window}`,
      `FAIL extension: The Foxleash native host (version ${HOST_VERSION}, protocol ${PROTOCOL_VERSION}) is older than the Foxleash extension (${window}): Firefox is still running the old native host, so update Foxleash with \`npx foxleash@latest setup\` if you have not yet and then restart Firefox.`,
      PERMISSION_OK,
    ]);
    assert.equal(result.code, 1);
  });

  it("fails an older extension whatever protocols it serves", LIMIT, async () => {
    const f = await fixture();
    const older = PROTOCOL_VERSION - 1;
    await fakeHost(
      f.socketDir,
      process.pid,
      hostWelcome({
        connected: true,
        protocol: older,
        version: EXTENSION_VERSION,
        allUrls: true,
        oldestProtocol: older,
      }),
    );
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["extension"]), [
      `ok extension: version ${EXTENSION_VERSION}, protocol ${older}`,
      `FAIL extension: The Foxleash extension (version ${EXTENSION_VERSION}, protocol ${older}) is older than the Foxleash native host (version ${HOST_VERSION}, protocol ${PROTOCOL_VERSION}): update the add-on in Firefox (open about:addons and choose Check for Updates), or install it again from ${ADDON_PAGE_URL}.`,
      PERMISSION_OK,
    ]);
    assert.equal(result.code, 1);
  });

  it(
    "warns that an extension of another version on the same protocol is older",
    LIMIT,
    async () => {
      const f = await fixture();
      await fakeHost(
        f.socketDir,
        process.pid,
        hostWelcome({
          connected: true,
          protocol: PROTOCOL_VERSION,
          version: "1.9.0",
          allUrls: true,
        }),
      );
      const result = await runDoctor(f);
      assert.deepEqual(section(result, ["extension"]), [
        `ok extension: version 1.9.0, protocol ${PROTOCOL_VERSION}`,
        `warn extension: The Foxleash extension (version 1.9.0) is older than the Foxleash native host (version ${HOST_VERSION}): update the add-on in Firefox (open about:addons and choose Check for Updates), or install it again from ${ADDON_PAGE_URL}.`,
        PERMISSION_OK,
      ]);
      assert.equal(result.code, 0);
    },
  );

  it("warns that a host older than its extension needs a program update", LIMIT, async () => {
    const f = await fixture();
    await fakeHost(
      f.socketDir,
      process.pid,
      hostWelcome({ connected: true, protocol: PROTOCOL_VERSION, version: "2.1.0", allUrls: true }),
    );
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["extension"]), [
      `ok extension: version 2.1.0, protocol ${PROTOCOL_VERSION}`,
      `warn extension: The Foxleash native host (version ${HOST_VERSION}) is older than the Foxleash extension (version 2.1.0): Firefox is still running the old native host, so update Foxleash with \`npx foxleash@latest setup\` if you have not yet and then restart Firefox.`,
      PERMISSION_OK,
    ]);
    assert.equal(result.code, 0);
  });

  it("fails an extension without access to all websites", LIMIT, async () => {
    const f = await fixture();
    await fakeHost(f.socketDir, process.pid, hostWelcome(connected(false)));
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["extension", "extension permissions"]), [
      extensionOk(),
      'FAIL extension permissions: access to all websites is not granted; open about:addons in Firefox, click Foxleash, then the Permissions tab, and under "Optional" turn on "Access your data for all websites"',
    ]);
    assert.equal(result.code, 1);
  });

  it("warns when the extension does not report its access", LIMIT, async () => {
    const f = await fixture();
    await fakeHost(f.socketDir, process.pid, hostWelcome(connected(null)));
    const result = await runDoctor(f);
    assert.deepEqual(section(result, ["extension", "extension permissions"]), [
      extensionOk(),
      "warn extension permissions: not reported by this extension version",
    ]);
    assert.equal(result.code, 0);
  });
});

describe("doctor, output", { skip: UNIX_ONLY }, () => {
  it("escapes control characters from outside text", LIMIT, async () => {
    const f = await fixture();
    const odd = path.join(f.home, "x\u001b[31m\nred\u009b");
    rewriteManifest(f, { path: odd });
    const claude = fakeRun({
      status: "ok",
      code: 0,
      stdout: "  Command: \u001b[31mnode\u0007\n  Args: x\n",
      stderr: "",
    });
    const result = await runDoctor(f, { run: claude.run });
    const shown = odd
      .replace("\u001b", "\\u001b")
      .replace("\n", "\\u000a")
      .replace("\u009b", "\\u009b");
    assert.deepEqual(section(result, ["launcher", "claude code"]), [
      `FAIL launcher: ${shown} does not exist; ${SETUP}`,
      `warn claude code: registered as \\u001b[31mnode\\u0007 x, expected ${SH} ${f.main} mcp; ${SETUP}`,
    ]);
  });
});

describe("doctor, the newest release", { skip: UNIX_ONLY }, () => {
  it("warns first when it is older than the newest release, and still passes", LIMIT, async () => {
    const f = await fixture();
    const host = await fakeHost(f.socketDir, process.pid);
    const result = await runDoctor(f, latest("1.3.0"));
    assert.deepEqual(result.lines, [
      "warn release: Foxleash 1.2.3 is older than the newest release, 1.3.0. npx runs an older release when your npm configuration has a release-age limit (min-release-age or before) and the newest release is younger than it. To get 1.3.0 now, which skips your limit for Foxleash, run:",
      "  npx --min-release-age=0 foxleash@1.3.0 setup",
      "  npx --min-release-age=0 foxleash@1.3.0 doctor",
      "  With before in your npm configuration, use --before=2099-01-01 in place of --min-release-age=0. With a limit of 14 days or less you can also wait: the release npx gives you works with the current add-on.",
      ...allOk(f, host),
      "8 checks, 0 failed",
    ]);
    assert.equal(result.code, 0);
  });

  const okLines: [string, string, string, string][] = [
    ["the newest", VERSION, VERSION, `ok release: version ${VERSION} is the newest release`],
    [
      "newer",
      VERSION,
      "1.2.0",
      `ok release: version ${VERSION}; the newest release on npm is 1.2.0`,
    ],
    [
      "not comparable",
      "1.3.0-beta",
      "1.2.0",
      "ok release: version 1.3.0-beta; the newest release on npm is 1.2.0",
    ],
  ];
  for (const [name, own, version, line] of okLines) {
    it(`says first when it is ${name}`, LIMIT, async () => {
      const f = await fixture();
      const host = await fakeHost(f.socketDir, process.pid);
      const result = await runDoctor(f, { ...latest(version), version: own });
      assert.deepEqual(result.lines, [line, ...allOk(f, host), "8 checks, 0 failed"]);
      assert.equal(result.code, 0);
    });
  }

  it("carries on when it cannot ask npm, with the same failures", LIMIT, async () => {
    const f = await fixture();
    const without = await runDoctor(f);
    const result = await runDoctor(f, {
      newestRelease: async () => ({ ok: false, reason: "npm view failed" }),
    });
    assert.deepEqual(result.lines, [
      "warn release: could not ask npm for the newest release: npm view failed",
      ...without.lines.slice(0, -1),
      "6 checks, 1 failed",
    ]);
    assert.equal(without.lines.at(-1), "5 checks, 1 failed");
    assert.equal(result.code, without.code);
  });

  const extensionNewest: [string, Partial<DoctorOptions>, string][] = [
    [
      "the extension's version when npm does not answer",
      { newestRelease: async () => ({ ok: false, reason: "npm view failed" }) },
      "2.1.0",
    ],
    ["the host's version, not an extension's above npm's latest", latest("1.3.0"), HOST_VERSION],
  ];
  for (const [name, lookup, newest] of extensionNewest) {
    it(`names ${name} when the host is older than the extension`, LIMIT, async () => {
      const f = await fixture();
      await fakeHost(
        f.socketDir,
        process.pid,
        hostWelcome({
          connected: true,
          protocol: PROTOCOL_VERSION,
          version: "2.1.0",
          allUrls: true,
        }),
      );
      const result = await runDoctor(f, lookup);
      assert.deepEqual(section(result, ["extension"]), [
        `ok extension: version 2.1.0, protocol ${PROTOCOL_VERSION}`,
        `warn extension: The Foxleash native host (version ${HOST_VERSION}) is older than the Foxleash extension (version 2.1.0): Firefox is still running the old native host, so update Foxleash with ${withOverride(newest, "setup", "linux")} if you have not yet and then restart Firefox.`,
        PERMISSION_OK,
      ]);
    });
  }

  it("names npm's latest when that is higher than every part", LIMIT, async () => {
    const f = await fixture();
    await fakeHost(
      f.socketDir,
      process.pid,
      hostWelcome({ connected: true, protocol: PROTOCOL_VERSION, version: "2.1.0", allUrls: true }),
    );
    const result = await runDoctor(f, latest("3.0.0"));
    assert.ok(
      result.lines.includes(
        `warn extension: The Foxleash native host (version ${HOST_VERSION}) is older than the Foxleash extension (version 2.1.0): Firefox is still running the old native host, so update Foxleash with ${withOverride("3.0.0", "setup", "linux")} if you have not yet and then restart Firefox.`,
      ),
      result.lines.join("\n"),
    );
  });

  it("names the newest version in a protocol mismatch", LIMIT, async () => {
    const f = await fixture();
    const newer = PROTOCOL_VERSION + 2;
    const oldest = PROTOCOL_VERSION + 1;
    await fakeHost(
      f.socketDir,
      process.pid,
      hostWelcome({
        connected: true,
        protocol: newer,
        version: EXTENSION_VERSION,
        allUrls: true,
        oldestProtocol: oldest,
      }),
    );
    const result = await runDoctor(f, latest("2.5.0"));
    const window = `version ${EXTENSION_VERSION}, protocol ${newer}, which works with protocol ${oldest} and later`;
    assert.deepEqual(section(result, ["extension"]), [
      `ok extension: ${window}`,
      `FAIL extension: The Foxleash native host (version ${HOST_VERSION}, protocol ${PROTOCOL_VERSION}) is older than the Foxleash extension (${window}): Firefox is still running the old native host, so update Foxleash with ${withOverride("2.5.0", "setup", "linux")} if you have not yet and then restart Firefox.`,
      PERMISSION_OK,
    ]);
  });

  const staleLaunchers: [string, Partial<DoctorOptions>, string][] = [
    ["npm's latest", latest("1.2.5"), "1.2.5"],
    ["its own version", { newestRelease: async () => ({ ok: false, reason: "x" }) }, VERSION],
  ];
  for (const [name, lookup, newest] of staleLaunchers) {
    it(`names ${name} for a stale launcher host`, LIMIT, async () => {
      const older = PROTOCOL_VERSION - 1;
      const f = await fixture(answering({ type: "welcome", protocol: older, version: "1.0.0" }));
      const result = await runDoctor(f, lookup);
      assert.deepEqual(section(result, ["launcher"]), [
        `ok launcher: ${f.launcher} runs host version 1.0.0, protocol ${older}`,
        `FAIL launcher: The Foxleash native host (version 1.0.0, protocol ${older}) is older than the Foxleash MCP server (version ${VERSION}, protocol ${PROTOCOL_VERSION}): Firefox is still running the old native host, so update Foxleash with ${withOverride(newest, "setup", "linux")} if you have not yet and then restart Firefox.`,
      ]);
    });
  }

  const newestSeen: [string, string][] = [
    ["the host's version above npm's latest", "1.3.0"],
    ["npm's latest above the host's version", "2.4.0"],
  ];
  for (const [name, version] of newestSeen) {
    const newest = version === "1.3.0" ? HOST_VERSION : version;

    it(`says it is older than a newer launcher host, naming ${name}`, LIMIT, async () => {
      const other = PROTOCOL_VERSION + 1;
      const f = await fixture(answering(launcherWelcome(other)));
      const result = await runDoctor(f, latest(version));
      const line = `FAIL launcher: this doctor (version ${VERSION}) is older than the installed program (version ${HOST_VERSION}); run ${withOverride(newest, "doctor", "linux")} instead`;
      assert.deepEqual(section(result, ["launcher"]), [
        `ok launcher: ${f.launcher} runs host version ${HOST_VERSION}, protocol ${other}`,
        line,
      ]);
      assert.ok(!line.includes("setup"), line);
    });

    it(`says it is older than a newer running host, naming ${name}`, LIMIT, async () => {
      const f = await fixture();
      const other = PROTOCOL_VERSION + 1;
      const host = await fakeHost(f.socketDir, process.pid, hostWelcome(connected(), other));
      const result = await runDoctor(f, latest(version));
      const line = `FAIL host ${host.path}: this doctor (version ${VERSION}) is older than this host (version ${HOST_VERSION}); run ${withOverride(newest, "doctor", "linux")} instead`;
      assert.deepEqual(section(result, ["hosts"]), [hostOk(host, process.pid, other), line]);
      assert.ok(!line.includes("setup"), line);
    });
  }

  it("keeps the mismatch sentence when this doctor is not older", LIMIT, async () => {
    const other = PROTOCOL_VERSION + 1;
    const f = await fixture(answering({ type: "welcome", protocol: other, version: "1.0.0" }));
    const result = await runDoctor(f, latest("1.2.3"));
    assert.deepEqual(section(result, ["launcher"]), [
      `ok launcher: ${f.launcher} runs host version 1.0.0, protocol ${other}`,
      `FAIL launcher: ${protocolMismatch(
        { part: "host", protocol: other, version: "1.0.0" },
        { part: "mcp", protocol: PROTOCOL_VERSION, version: VERSION },
        withOverride(VERSION, "setup", "linux"),
      )}`,
    ]);
  });

  it("pins a hint to its own version, never npm's latest", LIMIT, async () => {
    const f = await fixture();
    unlinkSync(f.manifest);
    const result = await runDoctor(f, { ...latest("1.5.0"), setupCommand: SETUP_COMMAND });
    assert.deepEqual(section(result, ["native manifest"]), [
      `FAIL native manifest: ${f.manifest} does not exist; run npx foxleash@${VERSION} setup`,
    ]);
  });

  it("pins a hint to the installed program when that is newer", LIMIT, async () => {
    const f = await fixture();
    const result = await runDoctor(f, {
      ...latest("3.0.0"),
      run: fakeRun({ status: "failed", code: 1, stdout: "", stderr: "" }).run,
    });
    assert.deepEqual(
      result.lines.filter((line) => line.includes("claude code")),
      [`FAIL claude code: not registered; run npx foxleash@${HOST_VERSION} setup`],
    );
  });

  it("names a later-listed host's newer version in an earlier host's advice", LIMIT, async () => {
    const f = await fixture();
    const first = await fakeHost(
      f.socketDir,
      process.pid,
      hostWelcome({ connected: true, protocol: PROTOCOL_VERSION, version: "2.1.0", allUrls: true }),
    );
    const later = await fakeHost(f.socketDir, process.ppid, {
      type: "welcome",
      protocol: PROTOCOL_VERSION,
      version: "2.5.0",
      extension: connected(),
    });
    age(later.path, 100);
    const result = await runDoctor(f, latest("1.3.0"));
    const hosts = section(result, ["hosts", "extension"]);
    assert.equal(hosts[0], hostOk(first, process.pid));
    assert.equal(
      hosts[2],
      `warn extension: The Foxleash native host (version ${HOST_VERSION}) is older than the Foxleash extension (version 2.1.0): Firefox is still running the old native host, so update Foxleash with ${withOverride("2.5.0", "setup", "linux")} if you have not yet and then restart Firefox.`,
    );
    assert.equal(
      hosts[4],
      `ok host ${later.path} (pid ${process.ppid}): version 2.5.0, protocol ${PROTOCOL_VERSION}`,
    );
  });
});

describe("doctor, the named-pipe kind", () => {
  it(
    "checks the runtime folder by SID and probes each host with the handshake",
    LIMIT,
    async () => {
      const place = pipePlace();
      const host = await pipeHost(place.dir, process.pid);
      const result = await runPipeDoctor(place);
      assert.deepEqual(section(result, ["runtime folder", "hosts", "extension"]), [
        `ok runtime folder: ${place.dir}`,
        `ok host ${host.hostFile} (pid ${process.pid}): version ${HOST_VERSION}, protocol ${PROTOCOL_VERSION}`,
        extensionOk(),
        PERMISSION_OK,
      ]);
      assert.equal(host.connections, 1);
    },
  );

  it("says no host has started when a level is missing", LIMIT, async () => {
    const parent = path.join(privateDir(), "foxleash");
    const place = { dir: path.join(parent, "hosts"), parent, endpoint };
    const result = await runPipeDoctor(place);
    assert.deepEqual(section(result, ["runtime folder", "hosts"]), [
      `FAIL runtime folder: no host has started yet in ${place.dir}; is Firefox running with the Foxleash extension?`,
    ]);
  });

  it("fails a level that is a link, without reading below it", LIMIT, async () => {
    const base = privateDir();
    const parent = path.join(base, "foxleash");
    symlinkSync(privateDir(), parent, process.platform === "win32" ? "junction" : "dir");
    const result = await runPipeDoctor({ dir: path.join(parent, "hosts"), parent, endpoint });
    assert.deepEqual(section(result, ["runtime folder", "hosts"]), [
      `FAIL runtime folder: ${parent} is a link, not a folder; remove it and restart Firefox`,
    ]);
  });

  it("fails a level other accounts may open, naming them by SID", LIMIT, async () => {
    const place = pipePlace();
    await pipeHost(place.dir, process.pid);
    const result = await runPipeDoctor(place, {
      run: windowsTools(`D:AI(A;OICI;FA;;;${USER_SID})(A;OICIID;0x1301bf;;;AU)(A;;FR;;;WD)`),
    });
    assert.deepEqual(section(result, ["runtime folder", "hosts"]), [
      `FAIL runtime folder: ${place.parent} is open to other accounts (AU, WD); remove it and restart Firefox`,
    ]);
  });

  it("warns when it cannot check who may open the folder, and goes on", LIMIT, async () => {
    const place = pipePlace();
    const host = await pipeHost(place.dir, process.pid);
    const result = await runPipeDoctor(place, { env: {} });
    assert.deepEqual(section(result, ["runtime folder", "hosts"]), [
      `warn runtime folder: could not check who can open ${place.parent}: SystemRoot is not a plain drive path`,
      `warn runtime folder: could not check who can open ${place.dir}: SystemRoot is not a plain drive path`,
      `ok host ${host.hostFile} (pid ${process.pid}): version ${HOST_VERSION}, protocol ${PROTOCOL_VERSION}`,
    ]);
  });

  it(
    "reports stale, unreadable and gone host files, and a host that cannot prove its key",
    LIMIT,
    async () => {
      const place = pipePlace();
      const stale = writeHostFile(
        place.dir,
        DEAD_PID,
        `foxleash-${"a".repeat(32)}`,
        Buffer.alloc(32),
      );
      const gone = writeHostFile(
        place.dir,
        process.ppid,
        `foxleash-${"b".repeat(32)}`,
        Buffer.alloc(32),
      );
      writeFileSync(path.join(place.dir, `${BAD_PID}.json`), "[]");
      const wrong = await pipeHost(place.dir, process.pid, true);
      age(gone, 100);
      const result = await runPipeDoctor(place);
      const lines = section(result, ["hosts"]);
      assert.deepEqual(lines.slice(0, 1), [
        `warn host ${path.join(place.dir, `${BAD_PID}.json`)}: is not a JSON object`,
      ]);
      assert.deepEqual(
        lines.slice(1).sort(),
        [
          `FAIL host ${wrong.hostFile}: The Foxleash native host at ${wrong.path} did not authenticate.`,
          `FAIL hosts: no running host answered in ${place.dir}; is Firefox running with the Foxleash extension?`,
          `warn host ${gone}: stale (the pipe is gone)`,
          `warn host ${stale}: stale (no process ${DEAD_PID})`,
        ].sort(),
      );
      assert.equal(result.code, 1);
    },
  );

  it("fails the hosts check when the folder cannot be listed", {
    ...LIMIT,
    skip: (process.platform === "win32" && "mode bits") || (process.getuid?.() === 0 && "root"),
  }, async () => {
    const place = pipePlace();
    chmodSync(place.dir, 0o300);
    try {
      const result = await runPipeDoctor(place);
      assert.deepEqual(section(result, ["hosts"]), [
        `FAIL hosts: The Foxleash runtime folder ${place.dir} cannot be read: EACCES; remove it and try again.`,
      ]);
    } finally {
      chmodSync(place.dir, 0o700);
    }
  });
});

// These need no /bin/sh launcher and no Unix socket, so they run on Windows too.
describe("doctor, its checks before the hosts, on every system", () => {
  it("names each way a native manifest is wrong", LIMIT, async () => {
    const home = privateDir();
    const { manifest } = installPaths(home, LINUX);
    const cases: [string, string[]][] = [
      ["[]", ["is not a JSON object"]],
      ["{", ["is not a JSON object"]],
      [
        JSON.stringify({ name: "x", type: "x", allowed_extensions: "x", path: "relative" }),
        [
          'has a name other than "foxleash"',
          'has a type other than "stdio"',
          `does not allow the extension ${EXTENSION_ID}`,
          "has no absolute path to the launcher",
        ],
      ],
    ];
    mkdirSync(path.dirname(manifest), { recursive: true });
    for (const [text, failures] of cases) {
      writeFileSync(manifest, text);
      const result = await runPipeDoctor(pipePlace(), { home });
      assert.deepEqual(
        section(result, ["native manifest", "launcher"]),
        failures.map((failure) => `FAIL native manifest: ${manifest} ${failure}; ${SETUP}`),
      );
    }
    rmSync(manifest);
    mkdirSync(manifest);
    assert.deepEqual(section(await runPipeDoctor(pipePlace(), { home }), ["native manifest"]), [
      `FAIL native manifest: ${manifest} is not a regular file; ${SETUP}`,
    ]);
  });

  it("checks that the launcher the manifest names exists", LIMIT, async () => {
    const home = privateDir();
    const { manifest, launcher } = installPaths(home, LINUX);
    mkdirSync(path.dirname(manifest), { recursive: true });
    writeFileSync(manifest, nativeManifest(launcher, "source"));
    const result = await runPipeDoctor(pipePlace(), { home });
    assert.deepEqual(section(result, ["native manifest", "launcher"]), [
      `ok native manifest: ${manifest}`,
      `FAIL launcher: ${launcher} does not exist; ${SETUP}`,
    ]);
  });

  const claudeAnswers: [string, RunResult, string[]][] = [
    [
      "registered",
      claudeOk(SH, "main"),
      ["ok claude code: foxleash is registered", `  Command: ${SH}`, "  Args: main mcp"],
    ],
    [
      "registered to run something else",
      claudeOk("npx", "other"),
      [`warn claude code: registered as npx other mcp, expected ${SH} main mcp; ${SETUP}`],
    ],
    [
      "not registered",
      { status: "failed", code: 1, stdout: "", stderr: "" },
      [`FAIL claude code: not registered; ${SETUP}`],
    ],
    ["missing", { status: "missing" }, ["warn claude code: claude is not on PATH; skipped"]],
    ["slow", { status: "timeout" }, ["warn claude code: claude mcp get did not finish in 15 s"]],
  ];
  for (const [name, answer, lines] of claudeAnswers) {
    it(`reports Claude Code ${name}`, LIMIT, async () => {
      const result = await runPipeDoctor(pipePlace(), { run: windowsTools(undefined, answer) });
      assert.deepEqual(section(result, ["claude code"]), lines);
    });
  }

  it("reports the newest release, older, equal or newer", LIMIT, async () => {
    const lookups: [NewestRelease, string][] = [
      [
        { ok: false, reason: "offline" },
        "warn release: could not ask npm for the newest release: offline",
      ],
      [{ ok: true, version: VERSION }, `ok release: version ${VERSION} is the newest release`],
      [
        { ok: true, version: "1.0.0" },
        `ok release: version ${VERSION}; the newest release on npm is 1.0.0`,
      ],
    ];
    for (const [newest, line] of lookups) {
      const result = await runPipeDoctor(pipePlace(), { newestRelease: async () => newest });
      assert.equal(result.lines[0], line);
    }
    const older = await runPipeDoctor(pipePlace(), newest("9.0.0"));
    assert.match(older.lines[0] ?? "", /^warn release: /);
    assert.match(older.lines[1] ?? "", /^ {2}/);
  });
});

describe("doctor, a socket folder no host has made, on every system", () => {
  it("says no host has started, and how Firefox from Flatpak starts one", LIMIT, async () => {
    const home = privateDir();
    const socketDir = path.join(privateDir(), "missing");
    const before = await runSocketDoctor(home, socketDir, LINUX);
    assert.deepEqual(section(before, ["socket directory", "hosts"]), [
      `FAIL socket directory: no host has started yet in ${socketDir}; is Firefox running with the Foxleash extension?`,
    ]);
    mkdirSync(path.join(home, FLATPAK_FIREFOX), { recursive: true });
    const flatpak = await runSocketDoctor(home, socketDir, LINUX);
    const failed = flatpak.lines.findIndex((line) => line.startsWith("FAIL socket directory"));
    assert.deepEqual(flatpak.lines.slice(failed + 1, failed + 5), [
      `  Firefox from Flatpak is installed (${path.join(home, FLATPAK_FIREFOX)}). It starts the`,
      "  Foxleash host only after one setting: open about:config in that Firefox, set",
      "  widget.use-xdg-desktop-portal.native-messaging to 2, and click Allow when it asks to",
      "  start the WebExtension backend. The README's install section has the steps.",
    ]);
  });

  it("on macOS, says when XDG_RUNTIME_DIR may keep the host elsewhere", LIMIT, async () => {
    const home = privateDir();
    const socketDir = path.join(privateDir(), "missing");
    const result = await runSocketDoctor(home, socketDir, { platform: "darwin", osHome: home });
    assert.deepEqual(section(result, ["socket directory", "XDG_RUNTIME_DIR"]), [
      `FAIL socket directory: no host has started yet in ${socketDir}; is Firefox running with the Foxleash extension?`,
      `warn XDG_RUNTIME_DIR: ${socketDir} comes from XDG_RUNTIME_DIR, and a Firefox started from the Dock does not get a variable set in a shell profile, so its host listens elsewhere; unset XDG_RUNTIME_DIR where your MCP client starts, or set it for Firefox too`,
    ]);
  });
});

describe("doctor, the hosts and extension it reaches over the named-pipe kind", () => {
  it("fails a host on another protocol", LIMIT, async () => {
    const place = pipePlace();
    const other = PROTOCOL_VERSION + 1;
    const host = await pipeHost(place.dir, process.pid, false, {
      type: "welcome",
      protocol: other,
      version: HOST_VERSION,
      extension: connected(),
    });
    const result = await runPipeDoctor(place);
    assert.deepEqual(section(result, ["hosts"]).slice(0, 2), [
      `ok host ${host.hostFile} (pid ${process.pid}): version ${HOST_VERSION}, protocol ${other}`,
      `FAIL host ${host.hostFile}: ${protocolMismatch(
        { part: "mcp", protocol: PROTOCOL_VERSION, version: VERSION },
        { part: "host", protocol: other, version: HOST_VERSION },
      )}`,
    ]);
  });

  it("names a newer doctor when the host is newer than this one", LIMIT, async () => {
    const place = pipePlace();
    const host = await pipeHost(place.dir, process.pid, false, {
      type: "welcome",
      protocol: PROTOCOL_VERSION + 1,
      version: "9.0.0",
      extension: connected(),
    });
    const result = await runPipeDoctor(place, newest("9.0.0"));
    assert.ok(
      result.lines.includes(
        `FAIL host ${host.hostFile}: this doctor (version ${VERSION}) is older than this host (version 9.0.0); run ${withOverride("9.0.0", "doctor", "linux")} instead`,
      ),
      result.lines.join("\n"),
    );
  });

  const extensions: [string, unknown, string[]][] = [
    [
      "not connected",
      { connected: false },
      [
        "FAIL extension: not connected to the host at HOST_FILE; is the Foxleash extension installed and enabled?",
      ],
    ],
    [
      "without access to all websites",
      connected(false),
      [
        extensionOk(),
        `FAIL extension permissions: access to all websites is not granted; ${ALL_WEBSITES_ACCESS_STEPS}`,
      ],
    ],
    [
      "that does not report its access",
      connected(null),
      [extensionOk(), "warn extension permissions: not reported by this extension version"],
    ],
    [
      "on another protocol",
      {
        connected: true,
        protocol: PROTOCOL_VERSION + 1,
        version: EXTENSION_VERSION,
        allUrls: true,
      },
      [
        `ok extension: version ${EXTENSION_VERSION}, protocol ${PROTOCOL_VERSION + 1}`,
        `FAIL extension: ${protocolMismatch(
          { part: "extension", protocol: PROTOCOL_VERSION + 1, version: EXTENSION_VERSION },
          { part: "host", protocol: PROTOCOL_VERSION, version: HOST_VERSION },
        )}`,
        PERMISSION_OK,
      ],
    ],
    [
      "of another version",
      { connected: true, protocol: PROTOCOL_VERSION, version: "1.0.0", allUrls: true },
      [
        `ok extension: version 1.0.0, protocol ${PROTOCOL_VERSION}`,
        `warn extension: ${versionDifference(
          { part: "extension", protocol: PROTOCOL_VERSION, version: "1.0.0" },
          { part: "host", protocol: PROTOCOL_VERSION, version: HOST_VERSION },
        )}`,
        PERMISSION_OK,
      ],
    ],
  ];
  for (const [name, extension, lines] of extensions) {
    it(`reports an extension ${name}`, LIMIT, async () => {
      const place = pipePlace();
      const host = await pipeHost(place.dir, process.pid, false, hostWelcome(extension));
      const result = await runPipeDoctor(place);
      assert.deepEqual(
        section(result, ["extension", "extension permissions"]),
        lines.map((line) => line.replace("HOST_FILE", String(host.hostFile))),
      );
    });
  }
});

describe("doctor on Windows", { skip: OFF_WINDOWS }, () => {
  const HOME = "C:\\root\\home";
  const LOCAL = `${HOME}\\AppData\\Local`;
  const WIN: WindowsSystem = { platform: "win32", osHome: HOME, localAppData: LOCAL };
  const NODE_EXE = "C:\\Program Files\\nodejs\\node.exe";
  const paths = windowsHostPaths(LOCAL);
  const KEY = "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\foxleash";
  const CMD = "C:\\Windows\\System32\\cmd.exe";
  const TASKKILL = "C:\\Windows\\System32\\taskkill.exe";
  const CLAUDE = "C:\\root\\bin\\claude.exe";
  const ENV = { SystemRoot: "C:\\Windows", USERPROFILE: HOME, Path: "C:\\root\\bin", TEMP: "x" };
  const HINT = "run npx.cmd foxleash setup";
  const COMMAND = `"${NODE_EXE}" "%~dp0foxleash.mjs" host`;

  it(
    "reads the registry value, the manifest, the launcher, its folder and Claude Code",
    LIMIT,
    async () => {
      await inWindowsRoot(async () => {
        await setUp();
        const tools = winTools();
        const launcher = winSpawn("welcome");
        const result = await winDoctor({ run: tools.run, spawn: launcher.spawn });
        assert.deepEqual(
          section(result, [
            "native host registry",
            "native manifest",
            "launcher",
            "native host folder",
            "cmd AutoRun",
            "claude code",
          ]),
          [
            `ok native host registry: ${KEY} names ${paths.manifest}`,
            `ok native manifest: ${paths.manifest}`,
            `ok native host folder: ${paths.folder}`,
            `ok launcher: ${paths.launcher} runs host version ${HOST_VERSION}, protocol ${PROTOCOL_VERSION}`,
            "ok claude code: foxleash is registered",
            `  Command: ${NODE_EXE}`,
            `  Args: ${paths.program} mcp`,
          ],
        );
        assert.deepEqual(launcher.calls, [
          {
            command: CMD,
            args: ["/d", "/s", "/c", `""${paths.launcher}""`],
            options: {
              cwd: paths.folder,
              env: { SystemRoot: "C:\\Windows", USERPROFILE: HOME },
              stdio: ["pipe", "pipe", "ignore"],
              windowsVerbatimArguments: true,
              windowsHide: true,
            },
          },
        ]);
        assert.deepEqual(
          tools.calls.filter(([command]) => command === CLAUDE),
          [[CLAUDE, ["mcp", "get", "foxleash"]]],
        );
        assert.deepEqual(tools.icacls.slice(0, 3), [paths.folder, `${LOCAL}\\foxleash`, LOCAL]);
      });
    },
  );

  it("fails a key that names no manifest, and runs nothing it would name", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      for (const [value, names] of [
        [undefined, "names no manifest"],
        ["\\\\srv\\share\\foxleash.json", 'names "\\\\\\\\srv\\\\share\\\\foxleash.json"'],
        ["foxleash.json", 'names "foxleash.json"'],
      ] as const) {
        const launcher = winSpawn("welcome");
        const result = await winDoctor({
          run: winTools({ registry: value }).run,
          spawn: launcher.spawn,
        });
        assert.deepEqual(
          section(result, [
            "native host registry",
            "native manifest",
            "launcher",
            "native host folder",
          ]),
          [`FAIL native manifest: ${KEY} ${names}; ${HINT}`],
        );
        assert.deepEqual(launcher.calls, []);
      }
    });
  });

  it("warns when the key names another manifest, and checks the one it names", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      const other = "C:\\root\\other\\foxleash.json";
      const result = await winDoctor({
        run: winTools({ registry: other }).run,
        spawn: winSpawn("welcome").spawn,
      });
      assert.deepEqual(section(result, ["native host registry", "native manifest"]), [
        `warn native host registry: ${KEY} names ${other}, not ${paths.manifest}; ${HINT}`,
        `FAIL native manifest: ${other} does not exist; ${HINT}`,
      ]);
    });
  });

  it("takes the manifest setup wrote in another letter case as its own", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      const value = paths.manifest.replace("C:\\root", "c:\\ROOT");
      const result = await winDoctor({
        run: winTools({ registry: value }).run,
        spawn: winSpawn("welcome").spawn,
      });
      assert.deepEqual(section(result, ["native host registry"]), [
        `ok native host registry: ${KEY} names ${value}`,
      ]);
    });
  });

  for (const [name, given, resolved] of [
    ["a relative path", "foxleash-host.bat", () => paths.launcher],
    ["a path with forward slashes", "./foxleash-host.bat", () => paths.launcher],
    ["a drive path", "C:\\root\\elsewhere.bat", () => "C:\\root\\elsewhere.bat"],
    ["a program", "C:\\root\\elsewhere.EXE", () => "C:\\root\\elsewhere.EXE"],
    ["a command script", "C:\\root\\elsewhere.cmd", () => "C:\\root\\elsewhere.cmd"],
  ] as const) {
    it(`runs the launcher of ${name}, as Firefox finds it`, LIMIT, async () => {
      await inWindowsRoot(async () => {
        await setUp();
        writeFileSync(resolved(), "");
        rewriteWindowsManifest({ path: given });
        const launcher = winSpawn("welcome");
        await winDoctor({ run: winTools().run, spawn: launcher.spawn });
        assert.equal(launcher.calls[0]?.args[3], `""${resolved()}""`);
      });
    });
  }

  for (const given of [
    "\\\\srv\\share\\foxleash-host.bat",
    "\\foxleash-host.bat",
    "//srv/x.bat",
    7,
    "C:\\root\\notes.txt",
    "foxleash-host.bat.txt",
  ]) {
    it(`runs no launcher for the path ${JSON.stringify(given)}`, LIMIT, async () => {
      await inWindowsRoot(async () => {
        await setUp();
        writeFileSync("C:\\root\\notes.txt", "");
        rewriteWindowsManifest({ path: given });
        const launcher = winSpawn("welcome");
        const result = await winDoctor({ run: winTools().run, spawn: launcher.spawn });
        assert.deepEqual(section(result, ["native manifest", "launcher"]), [
          `FAIL native manifest: ${paths.manifest} has no usable path to the launcher; ${HINT}`,
        ]);
        assert.deepEqual(launcher.calls, []);
      });
    });
  }

  it("runs no launcher whose path cmd.exe would expand", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      writeFileSync("C:\\root\\100%\\x.bat", "");
      rewriteWindowsManifest({ path: "C:\\root\\100%\\x.bat" });
      const launcher = winSpawn("welcome");
      const result = await winDoctor({ run: winTools().run, spawn: launcher.spawn });
      assert.deepEqual(section(result, ["launcher"]), [
        `FAIL launcher: cannot run C:\\root\\100%\\x.bat: its path holds "%"; ${HINT}`,
      ]);
      assert.deepEqual(launcher.calls, []);
    });
  });

  it("reads no registry value and runs nothing without a plain SystemRoot", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      const launcher = winSpawn("welcome");
      const result = await winDoctor({
        run: winTools().run,
        spawn: launcher.spawn,
        env: { USERPROFILE: HOME },
      });
      assert.deepEqual(section(result, ["native manifest", "launcher"]), [
        `FAIL native manifest: ${KEY} names no manifest; ${HINT}`,
      ]);
      assert.deepEqual(launcher.calls, []);
    });
  });

  for (const code of [9009, 3]) {
    it(`names the missing Node.js for cmd.exe's exit code ${code}`, LIMIT, async () => {
      await inWindowsRoot(async () => {
        await setUp();
        const result = await winDoctor({ run: winTools().run, spawn: winSpawn(code).spawn });
        assert.deepEqual(section(result, ["launcher"]), [
          `FAIL launcher: ${paths.launcher} exited with code ${code} before answering, so the shell did not find what it runs: ${COMMAND}; ${HINT}`,
        ]);
      });
    });
  }

  it("gives no cause for sh's exit code 127 on Windows", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      const result = await winDoctor({ run: winTools().run, spawn: winSpawn(127).spawn });
      assert.deepEqual(section(result, ["launcher"]), [
        `FAIL launcher: ${paths.launcher} exited with code 127 before answering; ${HINT}`,
      ]);
    });
  });

  it(
    "ends a launcher that does not answer with taskkill of its tree, then kill",
    LIMIT,
    async () => {
      await inWindowsRoot(async () => {
        await setUp();
        const events: string[] = [];
        const tools = winTools({ events });
        const launcher = winSpawn("silent", events);
        const result = await winDoctor({ run: tools.run, spawn: launcher.spawn, timeouts: SHORT });
        assert.deepEqual(section(result, ["launcher"]), [
          `FAIL launcher: ${paths.launcher} did not answer within 0.3 s; ${HINT}`,
        ]);
        assert.deepEqual(events, ["taskkill /pid 4242 /t /f", "kill"]);
        assert.deepEqual(
          tools.calls.filter(([command]) => command === TASKKILL),
          [[TASKKILL, ["/pid", "4242", "/t", "/f"]]],
        );
      });
    },
  );

  it(
    "runs no taskkill once cmd.exe has exited, whatever still holds its output",
    LIMIT,
    async () => {
      await inWindowsRoot(async () => {
        await setUp();
        const events: string[] = [];
        const tools = winTools({ events });
        const launcher = winSpawn("exited", events);
        const result = await winDoctor({ run: tools.run, spawn: launcher.spawn, timeouts: SHORT });
        assert.deepEqual(section(result, ["launcher"]), [
          `FAIL launcher: ${paths.launcher} did not answer within 0.3 s; ${HINT}`,
        ]);
        assert.deepEqual(events, ["kill"]);
        assert.deepEqual(
          tools.calls.filter(([command]) => command === TASKKILL),
          [],
        );
      });
    },
  );

  it("kills nothing more once taskkill has ended the launcher", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      const events: string[] = [];
      const launcher = winSpawn("silent", events);
      const tools = winTools({ events, onTaskkill: launcher.end });
      const result = await winDoctor({ run: tools.run, spawn: launcher.spawn, timeouts: SHORT });
      assert.deepEqual(section(result, ["launcher"]), [
        `FAIL launcher: ${paths.launcher} did not answer within 0.3 s; ${HINT}`,
      ]);
      // A kill would come after taskkill settles, which can be after doctor ended.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(events, ["taskkill /pid 4242 /t /f"]);
    });
  });

  it("warns when the launcher is not the one setup writes now", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      writeFileSync(
        paths.launcher,
        windowsLauncherScript("D:\\old\\node.exe", paths.program, paths.folder),
      );
      const result = await winDoctor({ run: winTools().run, spawn: winSpawn("welcome").spawn });
      assert.deepEqual(section(result, ["launcher"]).slice(1), [
        `warn launcher: the launcher runs "D:\\old\\node.exe" "%~dp0foxleash.mjs" host; ${HINT} to switch`,
      ]);
    });
  });

  it("names npx.cmd in the update a stale launcher's host needs", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      const result = await winDoctor({ run: winTools().run, spawn: winSpawn("old").spawn });
      assert.ok(
        section(result, ["launcher"])[1]?.includes(
          "update Foxleash with `npx.cmd foxleash@latest setup`",
        ),
        result.lines.join("\n"),
      );
    });
  });

  it("names npx.cmd with the exact version once npm answered", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      const result = await winDoctor({
        run: winTools({ registry: undefined }).run,
        spawn: winSpawn("welcome").spawn,
        ...newest(VERSION),
      });
      assert.deepEqual(section(result, ["native manifest"]), [
        `FAIL native manifest: ${KEY} names no manifest; run npx.cmd foxleash@${VERSION} setup`,
      ]);
    });
  });

  it(
    "fails a native host folder open to another account, and runs no launcher",
    LIMIT,
    async () => {
      await inWindowsRoot(async () => {
        await setUp();
        const dacls = { [`${LOCAL}\\foxleash`]: `${WIN_PRIVATE}(A;OICI;FA;;;BU)` };
        const launcher = winSpawn("welcome");
        const result = await winDoctor({ run: winTools({ dacls }).run, spawn: launcher.spawn });
        assert.deepEqual(section(result, ["native host folder", "launcher"]), [
          `FAIL native host folder: ${LOCAL}\\foxleash is open to other accounts (BU); another account could replace the launcher Firefox runs`,
        ]);
        assert.deepEqual(launcher.calls, []);
      });
    },
  );

  it("checks the folder of a launcher the manifest names elsewhere", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      mkdirSync("C:\\root\\shared");
      writeFileSync("C:\\root\\shared\\x.bat", "");
      rewriteWindowsManifest({ path: "C:\\root\\shared\\x.bat" });
      const dacls = { "C:\\root\\shared": `${WIN_PRIVATE}(A;OICI;FA;;;BU)` };
      const tools = winTools({ dacls });
      const launcher = winSpawn("welcome");
      const result = await winDoctor({ run: tools.run, spawn: launcher.spawn });
      assert.deepEqual(section(result, ["native host folder", "launcher"]), [
        "FAIL native host folder: C:\\root\\shared is open to other accounts (BU); another account could replace the launcher Firefox runs",
      ]);
      assert.deepEqual(launcher.calls, []);
      assert.deepEqual(tools.icacls.slice(0, 5), [
        paths.folder,
        `${LOCAL}\\foxleash`,
        LOCAL,
        `${HOME}\\AppData`,
        "C:\\root\\shared",
      ]);
    });
  });

  it("checks the folders setup checks between the profile and LOCALAPPDATA", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      const dacls = { [`${HOME}\\AppData`]: `${WIN_PRIVATE}(A;;FA;;;BU)` };
      const launcher = winSpawn("welcome");
      const result = await winDoctor({ run: winTools({ dacls }).run, spawn: launcher.spawn });
      assert.deepEqual(section(result, ["native host folder", "launcher"]), [
        `FAIL native host folder: ${HOME}\\AppData is open to other accounts (BU); another account could replace the launcher Firefox runs`,
      ]);
      assert.deepEqual(launcher.calls, []);
    });
  });

  it("warns for a native host folder it cannot check, with no ok line", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      const dacls = { [LOCAL]: "D:(X;;FA;;;BU)" };
      const result = await winDoctor({
        run: winTools({ dacls }).run,
        spawn: winSpawn("welcome").spawn,
      });
      assert.deepEqual(section(result, ["native host folder"]), [
        `warn native host folder: could not check who can open ${LOCAL}: the folder's access list has an entry of type X`,
      ]);
    });
  });

  it("warns for each AutoRun that is set and not blank", LIMIT, async () => {
    await inWindowsRoot(async () => {
      await setUp();
      const long = "x".repeat(201);
      const autoRun = {
        "HKCU\\Software\\Microsoft\\Command Processor": "echo hi",
        "HKLM\\Software\\Microsoft\\Command Processor": long,
      };
      const tools = winTools({ autoRun });
      const result = await winDoctor({ run: tools.run, spawn: winSpawn("welcome").spawn });
      const tail =
        "each time cmd.exe starts, also before the Foxleash launcher, and anything it prints breaks Firefox's connection to the host";
      assert.deepEqual(section(result, ["cmd AutoRun", "claude code"]), [
        `warn cmd AutoRun: HKCU\\Software\\Microsoft\\Command Processor AutoRun runs echo hi ${tail}`,
        `warn cmd AutoRun: HKLM\\Software\\Microsoft\\Command Processor AutoRun runs ${"x".repeat(200)}... ${tail}`,
        "ok claude code: foxleash is registered",
        `  Command: ${NODE_EXE}`,
        `  Args: ${paths.program} mcp`,
      ]);
      const blank = winTools({
        autoRun: {
          "HKCU\\Software\\Microsoft\\Command Processor": "  ",
          "HKLM\\Software\\Microsoft\\Command Processor": "y".repeat(200),
        },
      });
      const blankRun = await winDoctor({ run: blank.run, spawn: winSpawn("welcome").spawn });
      assert.deepEqual(section(blankRun, ["cmd AutoRun"]), [
        `warn cmd AutoRun: HKLM\\Software\\Microsoft\\Command Processor AutoRun runs ${"y".repeat(200)} ${tail}`,
      ]);
      assert.deepEqual(
        blank.calls.filter(([, args]) => args[0] === "query"),
        [
          [
            "C:\\Windows\\System32\\reg.exe",
            ["query", "HKCU\\Software\\Microsoft\\Command Processor", "/v", "AutoRun"],
          ],
          [
            "C:\\Windows\\System32\\reg.exe",
            ["query", "HKLM\\Software\\Microsoft\\Command Processor", "/v", "AutoRun"],
          ],
        ],
      );
    });
  });

  async function setUp(): Promise<void> {
    mkdirSync(HOME);
    mkdirSync(LOCAL);
    mkdirSync("C:\\root\\bin");
    writeFileSync(CLAUDE, "");
    const bundle = path.join(privateDir(), "foxleash.mjs");
    writeFileSync(bundle, "");
    const code = await install({
      ...quiet(),
      home: HOME,
      system: WIN,
      node: NODE_EXE,
      program: { kind: "bundle", file: bundle },
      run: winTools().run,
      env: ENV,
    });
    assert.equal(code, 0);
  }

  function rewriteWindowsManifest(changes: Record<string, unknown>): void {
    const value: unknown = JSON.parse(readFileSync(paths.manifest, "utf8"));
    assert.ok(typeof value === "object" && value !== null);
    writeFileSync(paths.manifest, JSON.stringify({ ...value, ...changes }));
  }

  async function winDoctor(overrides: Partial<PipeDoctorOptions>): Promise<Result> {
    const chunks: string[] = [];
    const out = new Writable({
      write(chunk: unknown, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    const code = await doctor({
      home: HOME,
      system: WIN,
      pipe: { ...resolveHostFilesDir(HOME), endpoint },
      env: ENV,
      version: VERSION,
      node: NODE_EXE,
      main: paths.program,
      setupCommand: "npx.cmd foxleash setup",
      run: winTools().run,
      spawn: () => assert.fail("no launcher to run"),
      out,
      ...overrides,
    });
    const lines = chunks.join("").slice(0, -1).split("\n");
    assertShape(lines, code);
    return { code, lines };
  }

  /** whoami.exe, icacls.exe, reg.exe, taskkill.exe and claude.exe as on a Windows that is set up. */
  function winTools(
    fakes: {
      registry?: string | undefined;
      dacls?: Record<string, string>;
      autoRun?: Record<string, string>;
      events?: string[];
      onTaskkill?: () => void;
    } = {},
  ): { run: Run; calls: [string, readonly string[]][]; icacls: string[] } {
    const calls: [string, readonly string[]][] = [];
    const icacls: string[] = [];
    const registry = "registry" in fakes ? fakes.registry : paths.manifest;
    const failed: RunResult = { status: "failed", code: 1, stdout: "", stderr: "" };
    const run: Run = async (command, args) => {
      if (command === WHOAMI) {
        return { status: "ok", code: 0, stdout: `"pc\\user","${USER_SID}"\r\n`, stderr: "" };
      }
      if (command === "C:\\Windows\\System32\\icacls.exe") {
        const folder = args[0] ?? "";
        icacls.push(folder);
        const dacl = fakes.dacls?.[folder] ?? WIN_PRIVATE;
        writeFileSync(args[2] ?? "", Buffer.from(`${folder}\r\n${dacl}\r\n`, "utf16le"));
        return { status: "ok", code: 0, stdout: "", stderr: "" };
      }
      calls.push([command, args]);
      if (command === TASKKILL) {
        fakes.events?.push(`taskkill ${args.join(" ")}`);
        fakes.onTaskkill?.();
        // taskkill returns once the tree has ended.
        await new Promise((resolve) => setImmediate(resolve));
        return { status: "ok", code: 0, stdout: "", stderr: "" };
      }
      if (command === CLAUDE) {
        return claudeOk(NODE_EXE, paths.program);
      }
      if (args[0] === "export") {
        if (registry === undefined) {
          return failed;
        }
        const text = `Windows Registry Editor Version 5.00\r\n\r\n[${KEY}]\r\n@="${registry.replaceAll("\\", "\\\\")}"\r\n\r\n`;
        writeFileSync(args[2] ?? "", Buffer.from(text, "utf16le"));
        return { status: "ok", code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "query") {
        const value = fakes.autoRun?.[args[1] ?? ""];
        return value === undefined
          ? failed
          : {
              status: "ok",
              code: 0,
              stdout: `\r\n${args[1]}\r\n    AutoRun    REG_SZ    ${value}\r\n\r\n`,
              stderr: "",
            };
      }
      return { status: "ok", code: 0, stdout: "", stderr: "" };
    };
    return { run, calls, icacls };
  }
});

/**
 * A spawn whose child is made here, not started: it answers a welcome (or an old host's), exits
 * with a code at once, or stays silent until killed (`exited`: having exited, as when a grandchild
 * holds its output). Off Windows no real child can exit with 9009.
 */
function winSpawn(
  behaviour: "welcome" | "old" | "silent" | "exited" | number,
  events: string[] = [],
): { spawn: Spawn; calls: Omit<SpawnCall, "child">[]; end: () => void } {
  const calls: Omit<SpawnCall, "child">[] = [];
  let ended: (() => void) | undefined;
  const fake: Spawn = (command, args, options) => {
    calls.push({ command, args, options });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = Object.assign(new ChildProcess(), {
      pid: 4242,
      exitCode: behaviour === "exited" ? 0 : null,
      stdin,
      stdout,
      stderr: null,
      stdio: [stdin, stdout, null, undefined, undefined] satisfies [
        Writable,
        Readable,
        null,
        undefined,
        undefined,
      ],
    });
    const close = (code: number | null, signal: NodeJS.Signals | null): void => {
      setImmediate(() => child.emit("close", code, signal));
    };
    // As taskkill ends the tree: the child closes with code 1.
    ended = () => close(1, null);
    child.kill = (signal?: NodeJS.Signals | number): boolean => {
      events.push("kill");
      close(null, typeof signal === "string" ? signal : "SIGTERM");
      return true;
    };
    if (typeof behaviour === "number") {
      close(behaviour, null);
    } else if (behaviour !== "silent" && behaviour !== "exited") {
      const protocol = behaviour === "old" ? 1 : PROTOCOL_VERSION;
      stdin.once("data", () =>
        stdout.write(encodeFrame(JSON.stringify(launcherWelcome(protocol)))),
      );
      stdin.on("finish", () => close(0, null));
    }
    return child;
  };
  return { spawn: fake, calls, end: () => ended?.() };
}

function newest(version: string): Partial<PipeDoctorOptions> {
  return { newestRelease: async (): Promise<NewestRelease> => ({ ok: true, version }) };
}

function pipePlace(): PipePlace & { parent: string } {
  const parent = path.join(privateDir(), "foxleash");
  const dir = path.join(parent, "hosts");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { dir, parent, endpoint };
}

async function pipeHost(
  dir: string,
  pid: number,
  wrongKey = false,
  welcome = hostWelcome(),
): Promise<FakeHost> {
  const host = await startFakeHost({
    dir,
    pid,
    welcome,
    respond: () => undefined,
    pipe: { endpoint, wrongKey },
  });
  hosts.push(host);
  return host;
}

/** Claude Code registered, whoami.exe printing USER_SID, icacls.exe saving `dacl` for any folder. */
function windowsTools(
  dacl = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`,
  claude = claudeOk(SH, "main"),
): Run {
  return async (command, args) => {
    if (command === WHOAMI) {
      return { status: "ok", code: 0, stdout: `"pc\\user","${USER_SID}"\r\n`, stderr: "" };
    }
    if (command === "claude") {
      return claude;
    }
    writeFileSync(args[2] ?? "", Buffer.from(`hosts\r\n${dacl}\r\n`, "utf16le"));
    return { status: "ok", code: 0, stdout: "", stderr: "" };
  };
}

/** Doctor's socket kind, with nothing behind the manifest: only the folder checks matter. */
async function runSocketDoctor(home: string, socketDir: string, system: System): Promise<Result> {
  const chunks: string[] = [];
  const out = new Writable({
    write(chunk: unknown, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  const code = await doctor({
    home,
    system,
    socketDir,
    socketSource: "XDG_RUNTIME_DIR",
    skipped: [],
    uid: 1000,
    version: VERSION,
    node: SH,
    main: "main",
    setupCommand: "npm run setup",
    run: fakeRun(claudeOk(SH, "main")).run,
    spawn: () => assert.fail("no launcher to run"),
    out,
  });
  const lines = chunks.join("").slice(0, -1).split("\n");
  assertShape(lines, code);
  return { code, lines };
}

async function runPipeDoctor(
  place: PipePlace,
  overrides: Partial<PipeDoctorOptions> = {},
): Promise<Result> {
  const chunks: string[] = [];
  const out = new Writable({
    write(chunk: unknown, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  const home = privateDir();
  const code = await doctor({
    home,
    system: LINUX,
    pipe: place,
    env: WINDOWS_ENV,
    version: VERSION,
    node: SH,
    main: "main",
    setupCommand: "npm run setup",
    run: windowsTools(),
    spawn: () => assert.fail("no launcher to run"),
    out,
    ...overrides,
  });
  const lines = chunks.join("").slice(0, -1).split("\n");
  assertShape(lines, code);
  return { code, lines };
}

async function runDoctor(f: Fixture, overrides: Partial<DoctorOptions> = {}): Promise<Result> {
  const chunks: string[] = [];
  const out = new Writable({
    write(chunk: unknown, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  const before = leftovers();
  const code = await doctor({
    home: f.home,
    system: LINUX,
    socketDir: f.socketDir,
    // So that every Linux test also shows that only macOS warns about it.
    socketSource: "XDG_RUNTIME_DIR",
    skipped: [],
    uid,
    version: VERSION,
    node: SH,
    main: f.main,
    setupCommand: "npm run setup",
    run: fakeRun(claudeOk(SH, f.main)).run,
    spawn,
    out,
    ...overrides,
  });
  assert.deepEqual(leftovers(), before, "the doctor left a timer behind");
  const text = chunks.join("");
  assert.ok(!text.includes("\u001b"), text);
  assert.ok(text.endsWith("\n"), text);
  const lines = text.slice(0, -1).split("\n");
  assertShape(lines, code);
  return { code, lines };
}

function latest(version: string): Partial<DoctorOptions> {
  return { newestRelease: async (): Promise<NewestRelease> => ({ ok: true, version }) };
}

function leftovers(): string[] {
  return process.getActiveResourcesInfo().filter((name) => name === "Timeout");
}

// Every line is a status line, a continuation of the Claude Code line, of a no-host FAIL line or
// of an older-release warning, or the summary. A label holds a colon only before a backslash, as
// a Windows drive path does.
function assertShape(lines: string[], code: number): void {
  const statuses = lines.slice(0, -1);
  let continues = false;
  for (const line of statuses) {
    if (line.startsWith("  ")) {
      assert.ok(continues, line);
      continue;
    }
    assert.match(line, /^(ok|warn|FAIL) (?:[^:]|:\\)+: /);
    continues =
      line === "ok claude code: foxleash is registered" ||
      line.startsWith("warn release: Foxleash ") ||
      line.startsWith("FAIL socket directory: no host has started yet ") ||
      line.startsWith("FAIL hosts: no running host answered ");
  }
  const checks = statuses.filter((line) => !line.startsWith("  "));
  const failed = checks.filter((line) => line.startsWith("FAIL ")).length;
  assert.equal(lines.at(-1), `${checks.length} checks, ${failed} failed`);
  assert.equal(code, failed > 0 ? 1 : 0);
}

function section(result: Result, checks: string[]): string[] {
  return result.lines.filter((line) => {
    const match = /^(?:ok|warn|FAIL) (.+?)(?: \(pid \d+\))?: /.exec(line);
    const check = match?.[1] ?? "";
    const name = check.startsWith("host ") ? "hosts" : check;
    return (
      checks.some((wanted) => name === wanted || name.startsWith(`${wanted} `)) ||
      (checks.includes("claude code") && line.startsWith("  "))
    );
  });
}

async function fixture(script = answering(launcherWelcome())): Promise<Fixture> {
  const home = privateDir();
  const main = path.join(home, "fake-main.sh");
  writeFileSync(main, script);
  await install({ home, node: SH, program: { kind: "source", main }, ...quiet() });
  const { launcher, manifest } = installPaths(home, LINUX);
  return { home, main, manifest, launcher, socketDir: privateDir() };
}

/** Set up as on macOS, with the account's home folder `osHome`: HOME's own by default. */
async function macFixture(osHome?: string): Promise<Fixture & { system: System }> {
  const f = await fixture();
  const system: System = { platform: "darwin", osHome: osHome ?? f.home };
  await install({
    home: f.home,
    node: SH,
    program: { kind: "source", main: f.main },
    ...quiet(),
    system,
  });
  const { launcher, manifest } = installPaths(f.home, system);
  return { ...f, launcher, manifest, system };
}

function quiet(): {
  system: System;
  claude: false;
  extension: ExtensionSource;
  run: Run;
  launch: Launch;
  out: Writable;
  uid: number;
  env: NodeJS.ProcessEnv;
  version: string;
} {
  return {
    system: LINUX,
    claude: false,
    extension: { kind: "none" },
    run: fakeRun({ status: "missing" }).run,
    launch: async () => assert.fail("launch called"),
    out: new Writable({ write: (_chunk, _encoding, callback) => callback() }),
    uid,
    env: {},
    version: VERSION,
  };
}

function privateDir(): string {
  counter += 1;
  const dir = path.join(root, `d${counter}`);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function rewriteManifest(f: Fixture, changes: Record<string, unknown>): void {
  const value: unknown = JSON.parse(readFileSync(f.manifest, "utf8"));
  assert.ok(typeof value === "object" && value !== null);
  writeFileSync(f.manifest, JSON.stringify({ ...value, ...changes }));
}

// The fast fake host program: answers like the real host and keeps what it was sent.
function answering(welcome: unknown): string {
  return `${printfFrame(welcome)}\nexec cat > "$HOME/stdin.bin"\n`;
}

function printfFrame(value: unknown): string {
  return printfBytes(encodeFrame(JSON.stringify(value)));
}

function printfBytes(bytes: Buffer): string {
  const escaped = [...bytes].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("");
  return `printf '${escaped}'`;
}

function launcherWelcome(protocol = PROTOCOL_VERSION): unknown {
  return { type: "welcome", protocol, version: HOST_VERSION };
}

// null leaves allUrls out, as an older extension does.
function connected(allUrls: boolean | null = true): unknown {
  const extension = { connected: true, protocol: PROTOCOL_VERSION, version: EXTENSION_VERSION };
  return allUrls === null ? extension : { ...extension, allUrls };
}

function hostWelcome(extension: unknown = connected(), protocol = PROTOCOL_VERSION): unknown {
  return { type: "welcome", protocol, version: HOST_VERSION, extension };
}

async function fakeHost(dir: string, pid: number, welcome = hostWelcome()): Promise<FakeHost> {
  const host = await startFakeHost({ dir, pid, welcome, respond: () => undefined });
  hosts.push(host);
  return host;
}

function fakeRun(result: RunResult): { run: Run; calls: RunCall[] } {
  const calls: RunCall[] = [];
  return {
    calls,
    run: async (command, args, options) => {
      calls.push({ command, args, options });
      return result;
    },
  };
}

function claudeOk(node: string, main: string): RunResult {
  return {
    status: "ok",
    code: 0,
    stdout: `foxleash:\n  Scope: User config\n  Type: stdio\n  Command: ${node}\n  Args: ${main} mcp\n  Environment:\n`,
    stderr: "",
  };
}

function recordingSpawn(): SpawnRecorder {
  const calls: SpawnCall[] = [];
  return {
    calls,
    spawn: (command, args, options) => {
      // Copied: spawn adds NODE_V8_COVERAGE to the env object it is given when coverage is on.
      const call: SpawnCall = {
        command,
        args,
        options: { ...options, env: { ...options.env } },
        child: undefined,
      };
      calls.push(call);
      call.child = spawn(command, args, options);
      return call.child;
    },
  };
}

function runtimeDir(recorder: SpawnRecorder): string {
  const dir = recorder.calls[0]?.options.env?.XDG_RUNTIME_DIR;
  assert.ok(dir !== undefined, "the launcher was not run");
  return dir;
}

function allOk(f: Fixture, host: FakeHost): string[] {
  return [
    `ok native manifest: ${f.manifest}`,
    launcherOk(f),
    ...claudeLines(f),
    `ok socket directory: ${f.socketDir}`,
    hostOk(host, process.pid),
    extensionOk(),
    PERMISSION_OK,
  ];
}

function launcherOk(f: Fixture): string {
  return `ok launcher: ${f.launcher} runs host version ${HOST_VERSION}, protocol ${PROTOCOL_VERSION}`;
}

function claudeLines(f: Fixture): string[] {
  return ["ok claude code: foxleash is registered", `  Command: ${SH}`, `  Args: ${f.main} mcp`];
}

function hostOk(host: FakeHost, pid: number, protocol = PROTOCOL_VERSION): string {
  return `ok host ${host.path} (pid ${pid}): version ${HOST_VERSION}, protocol ${protocol}`;
}

function extensionOk(): string {
  return `ok extension: version ${EXTENSION_VERSION}, protocol ${PROTOCOL_VERSION}`;
}

function xdgWarning(socketDir: string): string {
  return `warn XDG_RUNTIME_DIR: ${socketDir} comes from XDG_RUNTIME_DIR, and a Firefox started from the Dock does not get a variable set in a shell profile, so its host listens elsewhere; unset XDG_RUNTIME_DIR where your MCP client starts, or set it for Firefox too`;
}

function noHost(f: Fixture): string {
  return `FAIL hosts: no running host answered in ${f.socketDir}; is Firefox running with the Foxleash extension?`;
}

function addFlatpakFirefox(f: Fixture): void {
  mkdirSync(path.join(f.home, FLATPAK_FIREFOX), { recursive: true });
}

function flatpakLines(f: Fixture): string[] {
  return [
    `  Firefox from Flatpak is installed (${path.join(f.home, FLATPAK_FIREFOX)}). It starts the`,
    "  Foxleash host only after one setting: open about:config in that Firefox, set",
    "  widget.use-xdg-desktop-portal.native-messaging to 2, and click Allow when it asks to",
    "  start the WebExtension backend. The README's install section has the steps.",
  ];
}

function age(socketPath: string, seconds: number): void {
  const time = Date.now() / 1000 - seconds;
  utimesSync(socketPath, time, time);
}

async function staleSocket(dir: string, pid: number): Promise<string> {
  const server = net.createServer();
  const temporary = path.join(dir, "binding");
  await new Promise<void>((resolve) => server.listen(temporary, resolve));
  const target = path.join(dir, `${pid}.sock`);
  renameSync(temporary, target);
  await new Promise((resolve) => server.close(resolve));
  return target;
}

function currentUid(): number {
  if (process.platform === "win32") {
    return -1;
  }
  const getuid = process.getuid;
  assert.ok(getuid !== undefined, "process.getuid is unavailable");
  return getuid();
}
