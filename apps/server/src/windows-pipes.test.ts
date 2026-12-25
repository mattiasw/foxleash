import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { build } from "esbuild";
import { newPipeName } from "./host-files.ts";
import { systemToolPath } from "./run-command.ts";

interface Exec {
  code: number | string | null;
  stdout: string;
  stderr: string;
}

interface Account {
  name: string;
  password: string;
}

type Observed = Record<string, unknown>;

// Creates and deletes two local accounts: only CI's Windows leg, an administrator on a throwaway
// machine, sets the variable.
const MEASURE =
  process.platform === "win32" && process.env.FOXLEASH_WINDOWS_USER_MEASUREMENTS === "1";
const SKIP =
  !MEASURE &&
  "measures Windows accounts; runs only on Windows with FOXLEASH_WINDOWS_USER_MEASUREMENTS=1";
const STEP_MS = 60_000;
const NO_HOST =
  "No Foxleash native host is running: start Firefox with the Foxleash extension installed, and run `npx.cmd foxleash doctor` (in a Foxleash checkout, `npm run doctor`) if it still fails.";
const HEX_64 = /^[0-9a-f]{64}$/;

// Node built-ins only: the other account runs it from the shared work folder.
const ROLES = String.raw`import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const [role, ...args] = process.argv.slice(2);
const run = path.join(path.dirname(process.argv[1]), "run");
const pipe = (name) => "\\\\.\\pipe\\" + name;
const print = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const code = (error) => (error && error.code) || String(error);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function untilStop(tag) {
  for (let waited = 0; waited < 60000; waited += 50) {
    if (fs.existsSync(path.join(run, tag + ".stop"))) return;
    await sleep(50);
  }
}

async function listen(name) {
  const server = net.createServer();
  const result = await new Promise((resolve) => {
    server.once("error", (error) => resolve(code(error)));
    server.listen(pipe(name), () => resolve("listening"));
  });
  server.close();
  return result;
}

function frame(value) {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

const roles = {
  async serve([name, tag]) {
    const received = [];
    let connections = 0;
    const server = net.createServer((socket) => {
      connections += 1;
      socket.on("data", (chunk) => received.push(chunk));
      socket.on("error", () => {});
    });
    const listened = await new Promise((resolve) => {
      server.once("error", (error) => resolve(code(error)));
      server.listen(pipe(name), () => resolve("listening"));
    });
    fs.writeFileSync(path.join(run, tag + ".ready"), JSON.stringify({ pid: process.pid, listened }));
    if (listened === "listening") await untilStop(tag);
    server.close();
    const result = { listened, connections, bytes: Buffer.concat(received).toString("hex") };
    fs.writeFileSync(path.join(run, tag + ".json"), JSON.stringify(result));
    return result;
  },
  async "probe-pipe"([name]) {
    const result = {};
    const received = [];
    const socket = net.connect(pipe(name));
    socket.on("data", (chunk) => received.push(chunk));
    result.connect = await new Promise((resolve) => {
      socket.once("connect", () => resolve("connected"));
      socket.once("error", (error) => resolve(code(error)));
    });
    socket.on("error", (error) => { result.later = code(error); });
    if (result.connect === "connected") {
      result.write = await new Promise((resolve) =>
        socket.write(frame({ type: "auth_nonce", nonce: "0".repeat(64) }), (error) =>
          resolve(error ? code(error) : "written"),
        ),
      );
      await sleep(1000);
    }
    result.bytes = Buffer.concat(received).toString("hex");
    socket.destroy();
    result.listen = await listen(name);
    return result;
  },
  async listen([name]) {
    return { listen: await listen(name) };
  },
  async "read-files"([dir, file]) {
    const attempt = (read) => {
      try {
        read();
        return "ok";
      } catch (error) {
        return code(error);
      }
    };
    return {
      readdir: attempt(() => fs.readdirSync(dir)),
      readFile: attempt(() => fs.readFileSync(file)),
    };
  },
  async wait([tag]) {
    fs.writeFileSync(path.join(run, tag + ".ready"), JSON.stringify({ pid: process.pid }));
    await untilStop(tag);
    const result = { pid: process.pid };
    fs.writeFileSync(path.join(run, tag + ".json"), JSON.stringify(result));
    return result;
  },
  async "kill-probe"([pid]) {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((resolve) => child.once("exit", resolve));
    const probe = (target) => {
      try {
        process.kill(target, 0);
        return "alive";
      } catch (error) {
        return code(error);
      }
    };
    return { dead: probe(child.pid), other: probe(Number(pid)) };
  },
};

roles[role](args).then(
  (result) => {
    print(result);
    process.exit(0);
  },
  (error) => {
    print({ error: String((error && error.stack) || error) });
    process.exit(1);
  },
);
`;

// Run by a low-integrity copy of Node.
const LOW_CHILD = String.raw`import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";

const [file, pipePath] = process.argv.slice(2);
const code = (error) => (error && error.code) || String(error);
const result = {};
try {
  fs.readFileSync(file);
  result.read = "ok";
} catch (error) {
  result.read = code(error);
}
const received = [];
const socket = net.connect(pipePath);
socket.on("data", (chunk) => received.push(chunk));
result.connect = await new Promise((resolve) => {
  socket.once("connect", () => resolve("connected"));
  socket.once("error", (error) => resolve(code(error)));
});
socket.on("error", (error) => { result.later = code(error); });
if (result.connect === "connected") {
  const body = Buffer.from(JSON.stringify({ type: "auth_nonce", nonce: randomBytes(32).toString("hex") }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  result.write = await new Promise((resolve) =>
    socket.write(Buffer.concat([header, body]), (error) => resolve(error ? code(error) : "written")),
  );
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
result.answered = received.length > 0;
socket.destroy();
process.stdout.write(JSON.stringify(result) + "\n");
process.exit(0);
`;

// Start-Process -Credential starts the role in the runner's session as the other account; the
// password comes through the environment, never on a command line.
const RUN_AS = String.raw`$ErrorActionPreference = 'Stop'
$password = ConvertTo-SecureString $env:FXM_PASSWORD -AsPlainText -Force
$credential = New-Object System.Management.Automation.PSCredential ('.\' + $env:FXM_USER), $password
$options = @{
  FilePath = $env:FXM_NODE
  ArgumentList = $env:FXM_ARGS
  Credential = $credential
  LoadUserProfile = $true
  WorkingDirectory = $env:FXM_WORK
  RedirectStandardOutput = $env:FXM_OUT
  RedirectStandardError = $env:FXM_ERR
  PassThru = $true
}
if ($env:FXM_WAIT -eq '1') { $options.Wait = $true }
$process = Start-Process @options
Write-Output $process.Id
`;

const CREATE_USER = `$ErrorActionPreference = 'Stop'
$password = ConvertTo-SecureString $env:FXM_PASSWORD -AsPlainText -Force
New-LocalUser -Name $env:FXM_USER -Password $password -AccountNeverExpires -PasswordNeverExpires | Out-Null
Add-LocalGroupMember -SID S-1-5-32-545 -Member $env:FXM_USER
`;

// Reads the ACL from a connected client handle: [System.IO.Directory]::GetAccessControl on the
// pipe's path fails with error 87.
const PIPE_SDDL = `$ErrorActionPreference = 'Stop'
$client = New-Object System.IO.Pipes.NamedPipeClientStream('.', $env:FXM_PIPE, [System.IO.Pipes.PipeDirection]::In)
try {
  $client.Connect(5000)
  $client.GetAccessControl().GetSecurityDescriptorSddlForm('Owner, Group, Access')
} finally {
  $client.Dispose()
}
`;

describe("Windows: what another account and a low-integrity process reach", {
  skip: SKIP,
  timeout: 600_000,
}, () => {
  const env = process.env;
  const powershell = systemToolPath(env, "WindowsPowerShell\\v1.0\\powershell.exe") ?? "";
  const net = systemToolPath(env, "net.exe") ?? "";
  const icacls = systemToolPath(env, "icacls.exe") ?? "";
  const work = path.join(env.PUBLIC ?? "C:\\Users\\Public", `foxleash-measure-${hex(4)}`);
  const run = path.join(work, "run");
  const node = path.join(work, "node.exe");
  const roles = path.join(work, "roles.mjs");
  const bundle = path.join(work, "a-roles.mjs");
  const redirects = path.join(tmpdir(), `foxleash-measure-${hex(4)}`);
  const a: Account = { name: `fxa${hex(3)}`, password: `Aa1!${hex(8)}` };
  const b: Account = { name: `fxb${hex(3)}`, password: `Aa1!${hex(8)}` };
  const stops: string[] = [];
  let runs = 0;

  before(async () => {
    mkdirSync(run, { recursive: true });
    mkdirSync(redirects, { recursive: true });
    copyFileSync(process.execPath, node);
    writeFileSync(roles, ROLES);
    writeFileSync(path.join(work, "low-child.mjs"), LOW_CHILD);
    await build({
      entryPoints: [path.join(import.meta.dirname, "testing", "windows-roles.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      outfile: bundle,
      logLevel: "silent",
    });
    for (const account of [a, b]) {
      const created = await exec(powershell, psArgs(CREATE_USER), {
        FXM_USER: account.name,
        FXM_PASSWORD: account.password,
      });
      assert.equal(created.code, 0, `creating ${account.name}: ${JSON.stringify(created)}`);
    }
    const grants = await exec(icacls, [
      work,
      "/grant",
      `${a.name}:(OI)(CI)RX`,
      "/grant",
      `${b.name}:(OI)(CI)RX`,
    ]);
    assert.equal(grants.code, 0, JSON.stringify(grants));
    const runGrants = await exec(icacls, [
      run,
      "/grant",
      `${a.name}:(OI)(CI)M`,
      "/grant",
      `${b.name}:(OI)(CI)M`,
    ]);
    assert.equal(runGrants.code, 0, JSON.stringify(runGrants));
  });

  after(async () => {
    for (const tag of stops) {
      writeFileSync(path.join(run, `${tag}.stop`), "");
    }
    await sleep(500);
    for (const account of [a, b]) {
      await exec(net, ["user", account.name, "/delete"]);
    }
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    rmSync(redirects, { recursive: true, force: true });
  });

  it("1: the pipe's ACL keeps another account from writing to it or taking its name", async (t) => {
    const first = newPipeName();
    await startRole(a, [roles, "serve", first, "m1a"], "m1a");
    const sddl = await exec(powershell, psArgs(PIPE_SDDL), { FXM_PIPE: first });
    const probe = await runRole(b, [roles, "probe-pipe", first]);
    const served = await stopRole("m1a");
    const second = newPipeName();
    await startRole(b, [roles, "serve", second, "m1b"], "m1b");
    const taken = await runRole(a, [roles, "listen", second]);
    await stopRole("m1b");
    const observed = { pipeSddl: sddl, probeByB: probe, servedByA: served, listenByA: taken };
    t.diagnostic(JSON.stringify(observed));
    assert.equal(served.bytes, "", `A received B's bytes: ${JSON.stringify(observed)}`);
    assert.equal(probe.bytes, "", `B read from A's pipe: ${JSON.stringify(observed)}`);
    assert.notEqual(probe.listen, "listening", `B took A's pipe name: ${JSON.stringify(observed)}`);
    assert.notEqual(taken.listen, "listening", `A took B's pipe name: ${JSON.stringify(observed)}`);
  });

  it("2: another account can neither list the runtime folder nor read a host file", async (t) => {
    const made = await runRole(a, [bundle, "make-host-file"]);
    const dir = String(made.dir);
    const file = String(made.file);
    const acl = await exec(icacls, [dir]);
    const read = await runRole(b, [roles, "read-files", dir, file]);
    const observed = { made, icacls: acl, readByB: read };
    t.diagnostic(JSON.stringify(observed));
    assert.equal(typeof made.file, "string", JSON.stringify(observed));
    assert.notEqual(read.readdir, "ok", `B listed A's folder: ${JSON.stringify(observed)}`);
    assert.notEqual(read.readFile, "ok", `B read A's host file: ${JSON.stringify(observed)}`);
  });

  it("3: a stale host file naming another account's pipe gets that account only a nonce", async (t) => {
    const name = newPipeName();
    await startRole(b, [roles, "serve", name, "m3b"], "m3b");
    const bridge = await runRole(a, [bundle, "stale-bridge", name]);
    const served = await stopRole("m3b");
    const frames = framesOf(String(served.bytes ?? ""));
    const observed = { bridgeAsA: bridge, servedByB: served, frames };
    t.diagnostic(JSON.stringify(observed));
    assert.equal(bridge.error, NO_HOST, JSON.stringify(observed));
    // Whether A's connect gets through is measurement 1's question; either way only a nonce.
    assert.ok(frames.length <= 1, `B received more than one frame: ${JSON.stringify(observed)}`);
    for (const frame of frames) {
      assert.ok(isRecord(frame), JSON.stringify(observed));
      assert.deepEqual(Object.keys(frame), ["type", "nonce"], JSON.stringify(observed));
      assert.equal(frame.type, "auth_nonce", JSON.stringify(observed));
      assert.match(String(frame.nonce), HEX_64, JSON.stringify(observed));
    }
  });

  it("4: the runtime folder does not depend on the environment", async (t) => {
    const resolved = await runRole(a, [bundle, "home-dir"]);
    const child = isRecord(resolved.child) ? resolved.child : {};
    t.diagnostic(JSON.stringify(resolved));
    assert.equal(child.dir, resolved.dir, JSON.stringify(resolved));
    const profile = path.join(env.SystemDrive ?? "C:", "Users", a.name).toLowerCase();
    assert.ok(String(resolved.dir).toLowerCase().startsWith(profile), JSON.stringify(resolved));
  });

  it("5: process.kill(pid, 0) tells a dead pid from another account's", async (t) => {
    const waiting = await startRole(b, [roles, "wait", "m5b"], "m5b");
    const probed = await runRole(a, [roles, "kill-probe", String(waiting.pid)]);
    await stopRole("m5b");
    const observed = { waitingB: waiting, probedByA: probed };
    t.diagnostic(JSON.stringify(observed));
    assert.equal(probed.dead, "ESRCH", JSON.stringify(observed));
    assert.equal(probed.other, "alive", JSON.stringify(observed));
  });

  it("6: a low-integrity process reads the key but gets no answer on the pipe", async (t) => {
    const low = path.join(work, "node-low.exe");
    copyFileSync(process.execPath, low);
    const label = await exec(icacls, [low, "/setintegritylevel", "low"]);
    assert.equal(label.code, 0, JSON.stringify(label));
    const hosted = await runRole(a, [bundle, "low-host", low, path.join(work, "low-child.mjs")]);
    const result = isRecord(hosted.low) ? hosted.low : {};
    const observed = { label, hostedByA: hosted };
    t.diagnostic(JSON.stringify(observed));
    assert.equal(
      result.read,
      "ok",
      `the low process could not read the key: ${JSON.stringify(observed)}`,
    );
    assert.equal(
      result.answered,
      false,
      `the low process got an answer: ${JSON.stringify(observed)}`,
    );
  });

  /** Runs a role as `account` to its end and returns the JSON line it printed. */
  async function runRole(account: Account, args: string[]): Promise<Observed> {
    const { out, err, result } = await startAs(account, args, true);
    const text = readText(out).trim().split("\n").at(-1) ?? "";
    try {
      const value: unknown = JSON.parse(text);
      assert.ok(isRecord(value));
      return value;
    } catch {
      return { unreadable: text, stderr: readText(err), powershell: result };
    }
  }

  /** Starts a long-running role as `account` and waits for its ready file. */
  async function startRole(account: Account, args: string[], tag: string): Promise<Observed> {
    stops.push(tag);
    const { err, result } = await startAs(account, args, false);
    const file = path.join(run, `${tag}.ready`);
    const ready = await readWritten(file);
    assert.ok(
      ready !== undefined,
      `${tag} never got ready: ${JSON.stringify({ powershell: result, stderr: readText(err), ready: readText(file) })}`,
    );
    return ready;
  }

  /** Tells a role to stop and returns the result it wrote. */
  async function stopRole(tag: string): Promise<Observed> {
    writeFileSync(path.join(run, `${tag}.stop`), "");
    const file = path.join(run, `${tag}.json`);
    const result = await readWritten(file);
    assert.ok(result !== undefined, `${tag} wrote no result: ${JSON.stringify(readText(file))}`);
    return result;
  }

  async function startAs(
    account: Account,
    args: string[],
    wait: boolean,
  ): Promise<{ out: string; err: string; result: Exec }> {
    runs += 1;
    const out = path.join(redirects, `${runs}.out`);
    const err = path.join(redirects, `${runs}.err`);
    const result = await exec(powershell, psArgs(RUN_AS), {
      FXM_USER: account.name,
      FXM_PASSWORD: account.password,
      FXM_NODE: node,
      FXM_ARGS: args.join(" "),
      FXM_WORK: work,
      FXM_OUT: out,
      FXM_ERR: err,
      FXM_WAIT: wait ? "1" : "0",
    });
    assert.equal(result.code, 0, `Start-Process as ${account.name}: ${JSON.stringify(result)}`);
    return { out, err, result };
  }
});

function psArgs(script: string): string[] {
  return ["-NoProfile", "-NonInteractive", "-Command", script];
}

/** Runs a tool with extra environment variables, bounded by STEP_MS. */
function exec(command: string, args: string[], extra: Record<string, string> = {}): Promise<Exec> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { env: { ...process.env, ...extra }, timeout: STEP_MS, encoding: "utf8", windowsHide: true },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : (error.code ?? error.signal ?? "failed");
        resolve({ code, stdout, stderr });
      },
    );
  });
}

/**
 * The object a role writes to `file`, or undefined after STEP_MS. The file exists before its text
 * does, so text that does not parse yet is read again.
 */
async function readWritten(file: string): Promise<Observed | undefined> {
  for (let waited = 0; waited < STEP_MS; waited += 100) {
    try {
      const value: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (isRecord(value)) {
        return value;
      }
    } catch {
      // Not there yet, or not whole yet: the caller reports what the file holds at the end.
    }
    await sleep(100);
  }
  return undefined;
}

function readText(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error: unknown) {
    return `cannot read ${file}: ${String(error)}`;
  }
}

/** The frames in a run of bytes, as JSON values; a frame that does not parse is its text. */
function framesOf(hexBytes: string): unknown[] {
  const bytes = Buffer.from(hexBytes, "hex");
  const frames: unknown[] = [];
  let offset = 0;
  while (offset + 4 <= bytes.length) {
    const length = bytes.readUInt32LE(offset);
    const body = bytes.subarray(offset + 4, offset + 4 + length).toString("utf8");
    try {
      frames.push(JSON.parse(body));
    } catch {
      frames.push(body);
    }
    offset += 4 + length;
  }
  if (offset < bytes.length) {
    frames.push(`trailing bytes: ${bytes.subarray(offset).toString("hex")}`);
  }
  return frames;
}

function hex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
