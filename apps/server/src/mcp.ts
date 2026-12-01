import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type { Readable, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Bridge, bridgePlace, type HostPlace } from "./bridge.ts";
import { resolveHostFilesDir } from "./host-files.ts";
import { instructions } from "./instructions.ts";
import { createLog, type Log } from "./log.ts";
import { type Platform, SUPPORTED_SYSTEMS, type System, supportedSystem } from "./platform.ts";
import { registerPrompts } from "./prompts.ts";
import { registerTools, startingFolder, type ToolBridge, type UploadContext } from "./tools.ts";
import { uploadFolders } from "./upload-policy.ts";
import { SERVER_VERSION } from "./version.ts";

export interface McpProcess {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  cwd(): string;
  getuid?: () => number;
}

interface McpBaseOptions {
  stdin: Readable;
  stdout: Writable;
  env: NodeJS.ProcessEnv;
  system: System;
  log: Log;
  /** The folder the process started in, undefined when it was removed before then. */
  cwd: string | undefined;
  home: string;
}

export type McpOptions = McpBaseOptions & HostPlace;

export async function mcpCommand(proc: McpProcess, readOsHome?: () => string): Promise<number> {
  let stderrBroken = false;
  // A client that closed our stderr must not turn the next log line into an uncaught EPIPE.
  proc.stderr.on("error", () => {
    stderrBroken = true;
  });
  const write = createLog("foxleash mcp:", proc.stderr);
  const log: Log = (message, detail) => {
    if (!stderrBroken) {
      write(message, detail);
    }
  };
  const supported = supportedSystem(proc, readOsHome);
  if (supported === undefined) {
    log(`The Foxleash MCP server runs on ${SUPPORTED_SYSTEMS}.`);
    return 1;
  }
  return runMcp({
    stdin: proc.stdin,
    stdout: proc.stdout,
    env: proc.env,
    system: supported.system,
    ...(supported.uid === undefined
      ? { pipe: resolveHostFilesDir(supported.system.osHome) }
      : { uid: supported.uid }),
    log,
    cwd: startingFolder(() => proc.cwd()),
    home: homedir(),
  });
}

export async function runMcp(options: McpOptions): Promise<number> {
  const { stdin, stdout, env, system, log, cwd, home } = options;
  const bridge = new Bridge({
    ...bridgePlace(env, system, options),
    version: SERVER_VERSION,
    session: randomUUID(),
    log,
  });
  const { promise: done, resolve } = Promise.withResolvers<number>();
  let closing = false;
  let server: McpServer | undefined;

  // Before the upload folders are read, which can wait for the registry on Windows.
  stdin.on("end", onEnd);
  stdin.on("close", onEnd);
  stdin.on("error", (error: NodeJS.ErrnoException) => {
    // The transport drops its own error listener when it closes.
    log("cannot read from the MCP client", error.code);
    void shutdown();
  });
  stdout.on("error", (error: NodeJS.ErrnoException) => {
    log("cannot write to the MCP client", error.code);
    void shutdown();
  });
  const { folders, notes } = await uploadFolders({ env, cwd, home });
  for (const note of notes) log("upload folder skipped", note);
  if (closing) return done;
  server = createMcpServer({
    bridge,
    version: SERVER_VERSION,
    platform: system.platform,
    upload: { folders, cwd, home, log },
  });
  // Also fires when the transport closes itself, e.g. on a line over its 10 MiB buffer.
  server.server.onclose = onEnd;
  server.server.onerror = (error) => log("MCP transport error", error.message);
  await server.connect(new StdioServerTransport(stdin, stdout));
  return done;

  function onEnd(): void {
    void shutdown();
  }

  async function shutdown(): Promise<void> {
    // server.close() fires onclose again.
    if (closing) {
      return;
    }
    closing = true;
    try {
      await server?.close();
    } finally {
      bridge.close();
      resolve(0);
    }
  }
}

export function createMcpServer(options: {
  bridge: ToolBridge;
  version: string;
  platform: Platform;
  upload: UploadContext;
  saveFolder?: string;
}): McpServer {
  const server = new McpServer(
    { name: "foxleash", version: options.version },
    { instructions: instructions(options.platform) },
  );
  registerTools(server, options.bridge, options.upload, options.saveFolder);
  registerPrompts(server, options.bridge);
  return server;
}
