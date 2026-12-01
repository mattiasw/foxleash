// The roles windows-pipes.test.ts runs as a second Windows account, bundled into one file that
// account can run without reading the checkout. Each role prints one JSON line of what it saw.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { Bridge } from "../bridge.ts";
import { runHost } from "../host.ts";
import {
  ensureHostFilesDir,
  newPipeName,
  readHostFiles,
  resolveHostFilesDir,
  writeHostFile,
} from "../host-files.ts";
import { osHomeOf } from "../platform.ts";

const [role = "", ...args] = process.argv.slice(2);
const ROLES: Record<string, (args: string[]) => Promise<unknown>> = {
  "make-host-file": makeHostFile,
  "stale-bridge": staleBridge,
  "home-dir": homeDir,
  "home-dir-child": async () => ({ dir: place().dir }),
  "low-host": lowHost,
};

const run = ROLES[role];
if (run === undefined) {
  report({ error: `no role ${role}` });
  process.exitCode = 2;
} else {
  run(args).then(report, (error: unknown) => {
    report({ error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    process.exitCode = 1;
  });
}

function report(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function place(): { dir: string; parent: string } {
  return resolveHostFilesDir(osHomeOf());
}

/** The runtime folder and a host file in it, made by the real code, left for the other account. */
async function makeHostFile(): Promise<unknown> {
  const where = place();
  ensureHostFilesDir(where);
  const file = writeHostFile(where.dir, process.pid, newPipeName(), randomBytes(32));
  return { ...where, file };
}

/** A host file of a live pid naming `pipe`, then the real Bridge. */
async function staleBridge([pipe = ""]: string[]): Promise<unknown> {
  const where = place();
  ensureHostFilesDir(where);
  const file = writeHostFile(where.dir, process.pid, pipe, randomBytes(32));
  const logs: unknown[] = [];
  const bridge = new Bridge({
    pipe: where,
    version: "0.0.0",
    session: "measurement",
    log: (message, detail) => logs.push({ message, detail }),
  });
  let error = "";
  try {
    await bridge.call("tabs_list", {});
  } catch (caught: unknown) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    bridge.close();
  }
  return { file, error, logs };
}

/** The folder as this process resolves it, and as a child with another environment does. */
async function homeDir(): Promise<unknown> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    USERPROFILE: "C:\\elsewhere",
    LOCALAPPDATA: "C:\\elsewhere\\AppData\\Local",
  };
  delete env.HOMEDRIVE;
  delete env.HOMEPATH;
  const child = await runChild(process.execPath, [process.argv[1] ?? "", "home-dir-child"], env);
  return { dir: place().dir, child };
}

/**
 * A real host in this account's folder, then a low-integrity copy of Node that tries to read
 * its host file and to get an answer on its pipe.
 */
async function lowHost([lowNode = "", lowScript = ""]: string[]): Promise<unknown> {
  const where = place();
  const logs: unknown[] = [];
  const stdin = new PassThrough();
  const host = runHost({
    stdin,
    stdout: new PassThrough(),
    pipe: where,
    pid: process.pid,
    version: "0.0.0",
    log: (message, detail) => logs.push({ message, detail }),
  });
  for (let waited = 0; !existsSync(host.hostFile) && waited < 5000; waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const [entry] = readHostFiles(where).entries;
  const low =
    entry === undefined
      ? { error: "no host file" }
      : await runChild(lowNode, [lowScript, host.hostFile, entry.path], process.env);
  host.close("measured");
  await host.done;
  return { hostFile: host.hostFile, low, logs };
}

/** Runs a child for at most 20 s and returns its last stdout line as JSON, or what went wrong. */
function runChild(command: string, argv: string[], env: NodeJS.ProcessEnv): Promise<unknown> {
  return new Promise((resolve) => {
    const child = spawn(command, argv, { env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ error: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const text = Buffer.concat(out).toString("utf8").trim().split("\n").at(-1) ?? "";
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve({ code, stdout: text, stderr: Buffer.concat(err).toString("utf8") });
      }
    });
  });
}
