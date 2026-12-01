import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import net from "node:net";
import type { Readable, Writable } from "node:stream";
import {
  type ExtensionStatus,
  type HelloMessage,
  type PartInfo,
  PROTOCOL_VERSION,
  parseMessage,
  protocolMismatch,
  type RequestMessage,
  type ResponseMessage,
  type SessionEndMessage,
  updateCommandFor,
  versionDifference,
  type WelcomeMessage,
} from "@foxleash/protocol";
import {
  createFrameReader,
  encodeFrame,
  FRAME_LIMIT,
  type FrameReader,
  NATIVE_MESSAGE_LIMIT,
} from "./framing.ts";
import {
  ensureHostFilesDir,
  hostFileNames,
  hostFilePath,
  newPipeName,
  type PipePlace,
  resolveHostFilesDir,
  windowsPipePath,
  writeHostFile,
} from "./host-files.ts";
import { createLog, type Log } from "./log.ts";
import { type AuthGate, createAuthGate } from "./pipe-auth.ts";
import { SUPPORTED_SYSTEMS, supportedSystem } from "./platform.ts";
import {
  ensureSocketDir,
  isAlive,
  listSockets,
  resolveSocketDir,
  socketPath as socketPathIn,
} from "./socket-dir.ts";
import { SERVER_VERSION } from "./version.ts";

export type HostSignal = "SIGTERM" | "SIGINT" | "SIGHUP";

export interface HostProcess {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  pid: number;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  getuid?: () => number;
  on(event: HostSignal | "exit", listener: () => void): unknown;
  off(event: HostSignal | "exit", listener: () => void): unknown;
  exit(code: number): void;
}

interface HostBaseOptions {
  stdin: Readable;
  stdout: Writable;
  pid: number;
  version: string;
  log: Log;
  requestTimeoutMs?: number;
}

/** A Unix socket in a private folder, checked by owner and mode. */
export interface SocketHostOptions extends HostBaseOptions {
  socketDir: string;
  /** A folder above `socketDir` that the host makes first, as privately. */
  socketParent?: string | undefined;
  uid: number;
  pipe?: undefined;
}

/** A named pipe whose name and key only a host file in the user's runtime folder holds. */
export interface PipeHostOptions extends HostBaseOptions {
  pipe: PipePlace;
  socketDir?: undefined;
  socketParent?: undefined;
  uid?: undefined;
}

export type HostOptions = SocketHostOptions | PipeHostOptions;

export interface Host {
  socketPath: string;
  close(reason: string): void;
  done: Promise<number>;
}

export interface PipeHost {
  /** The `<pid>.json` file that names the pipe and holds its key while the host runs. */
  hostFile: string;
  close(reason: string): void;
  done: Promise<number>;
}

type ExtensionState =
  | { greeted: false }
  | {
      greeted: true;
      protocol: number;
      version: string;
      allUrls?: boolean;
      oldestProtocol?: number;
    };

interface Conn {
  socket: net.Socket;
  label: string;
  greeted: boolean;
  session: string | null;
  mismatch: string | null;
  reader: FrameReader;
  // Original id -> host id.
  inFlight: Map<string, string>;
  badFrames: number;
}

interface Pending {
  conn: Conn;
  id: string;
  timer: NodeJS.Timeout;
}

// A request over 1 MB can never be forwarded; the allowance covers the id swap, so anything the
// host could still refuse with message_too_large is parsed and answered.
const SOCKET_FRAME_LIMIT = NATIVE_MESSAGE_LIMIT + 64 * 1024;
const SIGNALS: readonly HostSignal[] = ["SIGTERM", "SIGINT", "SIGHUP"];
const FORCE_CLOSE_MS = 1000;
const STDIN_CLOSED = "Firefox closed the native messaging port";
const PIPE_ATTEMPTS = 5;
// What to run on the machine this runs on, which the update advice names.
const UPDATE = `\`${updateCommandFor(process.platform)}\``;

export async function hostCommand(proc: HostProcess, readOsHome?: () => string): Promise<number> {
  let stderrBroken = false;
  // A closed stderr (Firefox gone) must not turn the next log line into an uncaught EPIPE.
  proc.stderr.on("error", () => {
    stderrBroken = true;
  });
  const write = createLog("foxleash host:", proc.stderr);
  const log: Log = (message, detail) => {
    if (!stderrBroken) {
      write(message, detail);
    }
  };
  const supported = supportedSystem(proc, readOsHome);
  if (supported === undefined) {
    log(`The Foxleash native host runs on ${SUPPORTED_SYSTEMS}.`);
    proc.exit(1);
    return 1;
  }
  const base = {
    stdin: proc.stdin,
    stdout: proc.stdout,
    pid: proc.pid,
    version: SERVER_VERSION,
    log,
  };
  let host: Host | PipeHost;
  if (supported.uid === undefined) {
    host = runHost({ ...base, pipe: resolveHostFilesDir(supported.system.osHome) });
  } else {
    const { dir, parent, skipped } = resolveSocketDir(proc.env, supported.uid, supported.system);
    for (const reason of skipped) {
      log("skipped socket directory", reason);
    }
    host = runHost({ ...base, socketDir: dir, socketParent: parent, uid: supported.uid });
  }
  const onSignal = (): void => host.close("signal");
  // runHost's close removes them only on a clean close.
  const onExit = (): void => {
    try {
      unlinkSync("hostFile" in host ? host.hostFile : host.socketPath);
    } catch {
      // Best effort: the file may already be gone.
    }
  };
  for (const signal of SIGNALS) {
    proc.on(signal, onSignal);
  }
  proc.on("exit", onExit);
  const code = await host.done;
  for (const signal of SIGNALS) {
    proc.off(signal, onSignal);
  }
  proc.off("exit", onExit);
  proc.exit(code);
  return code;
}

export function runHost(options: SocketHostOptions): Host;
export function runHost(options: PipeHostOptions): PipeHost;
export function runHost(options: HostOptions): Host | PipeHost;
export function runHost(options: HostOptions): Host | PipeHost {
  const { stdin, stdout, pid, version, log } = options;
  const requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
  let path = options.pipe === undefined ? socketPathIn(options.socketDir, pid) : "";
  const { promise: done, resolve: settle } = Promise.withResolvers<number>();
  const server = net.createServer();
  const stdinReader = createFrameReader(FRAME_LIMIT);
  const pending = new Map<string, Pending>();
  const sessions = new Map<string, Conn>();
  const connections = new Set<Conn>();
  let extension: ExtensionState = { greeted: false };
  let extensionMismatch: string | null = null;
  let requestCounter = 0;
  let connCounter = 0;
  // True once this host created the socket file; only then may it remove that path.
  let bound = false;
  let closed = false;
  // The pipe kind's: set once the host file is written, and the gate every connection passes.
  let hostFile: string | undefined;
  let gate: AuthGate | undefined;

  if (options.pipe === undefined) {
    start(options);
    return { socketPath: path, close, done };
  }
  startPipe(options.pipe);
  return { hostFile: hostFilePath(options.pipe.dir, pid), close, done };

  function start({ socketDir, socketParent, uid }: SocketHostOptions): void {
    try {
      if (socketParent !== undefined) {
        ensureSocketDir(socketParent, uid);
      }
      ensureSocketDir(socketDir, uid);
      sweep(socketDir, socketParent, uid);
    } catch (error: unknown) {
      log("cannot start", errorMessage(error));
      settle(1);
      return;
    }
    server.on("connection", onConnection);
    server.on("error", onServerError);
    server.on("listening", onListening);
    const previous = process.umask(0o177);
    try {
      // A Unix socket binds synchronously in here; a bind error arrives as an error event.
      server.listen(path);
    } finally {
      process.umask(previous);
    }
    bound = server.listening;
  }

  function sweep(socketDir: string, socketParent: string | undefined, uid: number): void {
    for (const entry of listSockets(socketDir, uid, socketParent)) {
      if (!isAlive(entry.pid)) {
        removeFile(entry.path, "cannot remove stale socket");
      }
    }
    removeFile(path, "cannot remove stale socket");
  }

  function removeFile(target: string, message: string): void {
    try {
      unlinkSync(target);
    } catch (error: unknown) {
      const code = errorCode(error);
      if (code !== "ENOENT") {
        log(message, { path: target, code });
      }
    }
  }

  function onServerError(error: unknown): void {
    if (!bound) {
      log(`cannot listen on ${path}: ${errorCode(error)}`);
      settle(1);
      return;
    }
    log("socket server error", errorCode(error));
  }

  function onListening(): void {
    log(`listening on ${path}`);
    attachStdin();
  }

  function startPipe(place: PipePlace): void {
    const endpoint = place.endpoint ?? windowsPipePath;
    const key = randomBytes(32);
    let name = "";
    let attempts = 0;
    try {
      ensureHostFilesDir(place);
      for (const entry of hostFileNames(place.dir)) {
        if (entry.pid === pid || !isAlive(entry.pid)) {
          removeFile(entry.file, "cannot remove a stale host file");
        }
      }
    } catch (error: unknown) {
      log("cannot start", errorMessage(error));
      settle(1);
      return;
    }
    server.on("connection", onPipeConnection);
    server.on("error", onPipeServerError);
    server.on("listening", onPipeListening);
    listen();

    function listen(): void {
      attempts += 1;
      name = newPipeName();
      path = endpoint(name);
      server.listen(path);
      bound = server.listening;
    }

    function onPipeServerError(error: unknown): void {
      if (bound) {
        log("socket server error", errorCode(error));
        return;
      }
      const code = errorCode(error);
      if (code !== "EADDRINUSE") {
        log(`cannot listen on ${path}: ${code}`);
      } else if (attempts < PIPE_ATTEMPTS) {
        // Pipe names are global on the machine: another process may hold this one.
        listen();
        return;
      } else {
        log(`cannot listen on a Foxleash pipe: ${PIPE_ATTEMPTS} names were taken`);
      }
      settle(1);
    }

    function onPipeListening(): void {
      try {
        hostFile = writeHostFile(place.dir, pid, name, key);
      } catch (error: unknown) {
        log("cannot start", errorMessage(error));
        closed = true;
        server.close(() => settle(1));
        return;
      }
      gate = createAuthGate({ key, pipe: name, log });
      log(`listening on ${path}`);
      attachStdin();
    }

    function onPipeConnection(socket: net.Socket): void {
      // Unauthenticated peers get no log line each: the gate logs refusals per burst.
      gate?.admit(socket, (rest) => onConnection(socket, rest));
    }
  }

  function attachStdin(): void {
    stdin.on("data", onStdinData);
    stdin.on("end", onStdinEnd);
    stdin.on("error", onStdinError);
    stdout.on("error", onStdoutError);
  }

  function onStdinData(chunk: Buffer): void {
    let first: string | undefined;
    let count = 0;
    for (const event of stdinReader.push(chunk)) {
      if (event.ok) {
        handleNative(event.value);
      } else {
        first ??= event.error;
        count += 1;
      }
    }
    if (first !== undefined) {
      log("bad frame from Firefox", { error: first, more: count - 1 });
    }
  }

  function handleNative(value: unknown): void {
    const parsed = parseMessage(value);
    if (!parsed.ok) {
      log("ignored a malformed message from Firefox", parsed.error);
      return;
    }
    const message = parsed.message;
    if (message.type === "hello") {
      onExtensionHello(message);
    } else if (message.type === "response") {
      onResponse(message);
    } else {
      log("ignored a message from Firefox in the wrong direction", message.type);
    }
  }

  function onExtensionHello(hello: HelloMessage): void {
    if (hello.role !== "extension") {
      log("ignored a hello from Firefox with another role", hello.role);
      return;
    }
    if (extension.greeted) {
      if (hello.allUrls === undefined) {
        log("ignored a repeated hello from the extension");
        return;
      }
      extension.allUrls = hello.allUrls;
      log("permission status updated", { allUrls: hello.allUrls });
      return;
    }
    const oldest =
      hello.oldestProtocol === undefined ? {} : { oldestProtocol: hello.oldestProtocol };
    extension = {
      greeted: true,
      protocol: hello.protocol,
      version: hello.version,
      ...(hello.allUrls === undefined ? {} : { allUrls: hello.allUrls }),
      ...oldest,
    };
    const welcome: WelcomeMessage = { type: "welcome", protocol: PROTOCOL_VERSION, version };
    stdout.write(encodeFrame(JSON.stringify(welcome)));
    const hostPart: PartInfo = { part: "host", protocol: PROTOCOL_VERSION, version };
    const extensionPart: PartInfo = {
      part: "extension",
      protocol: hello.protocol,
      version: hello.version,
      ...(hello.oldestProtocol === undefined ? {} : { oldest: hello.oldestProtocol }),
    };
    extensionMismatch = protocolMismatch(hostPart, extensionPart, UPDATE);
    log("extension connected", { version: hello.version, protocol: hello.protocol, ...oldest });
    if (extensionMismatch !== null) {
      log("protocol mismatch with the extension", extensionMismatch);
    }
    const difference = versionDifference(hostPart, extensionPart, UPDATE);
    if (difference !== null) {
      log("version difference with the extension", difference);
    }
  }

  function onResponse(response: ResponseMessage): void {
    const entry = pending.get(response.id);
    if (entry === undefined) {
      log("ignored a response with an unknown id", response.id);
      return;
    }
    const reply: ResponseMessage = response.ok
      ? { type: "response", id: entry.id, ok: true, result: response.result }
      : { type: "response", id: entry.id, ok: false, error: response.error };
    let json: string;
    try {
      json = JSON.stringify(reply);
    } catch (error: unknown) {
      // The entry stays, so the call ends with the timeout error.
      log("cannot serialize the extension's response", errorMessage(error));
      return;
    }
    endPending(response.id, entry);
    sendJson(entry.conn, json);
  }

  function endPending(hostId: string, entry: Pending): void {
    clearTimeout(entry.timer);
    pending.delete(hostId);
    entry.conn.inFlight.delete(entry.id);
  }

  function onStdinEnd(): void {
    close(STDIN_CLOSED);
  }

  function onStdinError(error: unknown): void {
    log("cannot read from Firefox", errorCode(error));
    close(STDIN_CLOSED);
  }

  function onStdoutError(error: unknown): void {
    log("cannot write to Firefox", errorCode(error));
    close(STDIN_CLOSED);
  }

  function onConnection(socket: net.Socket, rest?: Buffer): void {
    connCounter += 1;
    const conn: Conn = {
      socket,
      label: `c${connCounter}`,
      greeted: false,
      session: null,
      mismatch: null,
      reader: createFrameReader(SOCKET_FRAME_LIMIT),
      inFlight: new Map(),
      badFrames: 0,
    };
    connections.add(conn);
    log(`${conn.label} connected`);
    socket.on("data", (chunk: Buffer) => onSocketData(conn, chunk));
    socket.on("error", (error: unknown) => log(`${conn.label} socket error`, errorCode(error)));
    socket.on("close", () => onSocketClose(conn));
    if (rest !== undefined) {
      onSocketData(conn, rest);
    }
  }

  function onSocketData(conn: Conn, chunk: Buffer): void {
    if (closed) {
      return;
    }
    for (const event of conn.reader.push(chunk)) {
      if (event.ok) {
        handleSocketMessage(conn, event.value);
        if (conn.socket.destroyed) {
          return;
        }
      } else {
        badSocketFrame(conn, event.error);
      }
    }
  }

  function handleSocketMessage(conn: Conn, value: unknown): void {
    const parsed = parseMessage(value);
    if (!conn.greeted) {
      if (parsed.ok && parsed.message.type === "hello") {
        greetPeer(conn, parsed.message);
      } else {
        drop(conn, "did not start with a hello");
      }
      return;
    }
    if (!parsed.ok) {
      if (parsed.id === undefined) {
        drop(conn, "sent a malformed message", parsed.error);
      } else {
        sendError(conn, parsed.id, "invalid_request", parsed.error);
      }
      return;
    }
    const message = parsed.message;
    if (message.type === "request") {
      relayRequest(conn, message);
    } else {
      drop(conn, "sent a message in the wrong direction", message.type);
    }
  }

  function greetPeer(conn: Conn, hello: HelloMessage): void {
    if (hello.role !== "mcp") {
      drop(conn, "claimed a role other than mcp", hello.role);
      return;
    }
    conn.greeted = true;
    conn.mismatch = protocolMismatch(
      { part: "mcp", protocol: hello.protocol, version: hello.version },
      { part: "host", protocol: PROTOCOL_VERSION, version },
      UPDATE,
    );
    log(`${conn.label} greeted`, { version: hello.version, protocol: hello.protocol });
    send(conn, {
      type: "welcome",
      protocol: PROTOCOL_VERSION,
      version,
      extension: extensionStatus(),
    });
  }

  function drop(conn: Conn, reason: string, detail?: unknown): void {
    log(`dropped ${conn.label}: ${reason}`, detail);
    conn.socket.destroy();
  }

  function extensionStatus(): ExtensionStatus {
    if (!extension.greeted) {
      return { connected: false };
    }
    const { protocol, allUrls, oldestProtocol } = extension;
    return {
      connected: true,
      protocol,
      version: extension.version,
      ...(allUrls === undefined ? {} : { allUrls }),
      ...(oldestProtocol === undefined ? {} : { oldestProtocol }),
    };
  }

  function relayRequest(conn: Conn, request: RequestMessage): void {
    const { id, session } = request;
    if (conn.session !== null && conn.session !== session) {
      sendError(conn, id, "session_mismatch", "This connection is bound to another session.");
      return;
    }
    if (conn.session === null) {
      if (sessions.has(session)) {
        sendError(conn, id, "session_in_use", "This session belongs to another connection.");
        return;
      }
      conn.session = session;
      sessions.set(session, conn);
    }
    if (conn.mismatch !== null) {
      sendError(conn, id, "protocol_mismatch", conn.mismatch);
      return;
    }
    if (!extension.greeted) {
      sendError(
        conn,
        id,
        "extension_disconnected",
        "The Foxleash extension has not connected to the native host yet.",
      );
      return;
    }
    if (extensionMismatch !== null) {
      sendError(conn, id, "protocol_mismatch", extensionMismatch);
      return;
    }
    if (conn.inFlight.has(id)) {
      sendError(conn, id, "duplicate_id", "A request with this id is still pending.");
      return;
    }
    requestCounter += 1;
    const hostId = `h${requestCounter.toString(36)}`;
    const forwarded: RequestMessage = {
      type: "request",
      id: hostId,
      session,
      method: request.method,
      params: request.params,
    };
    let json: string;
    try {
      json = JSON.stringify(forwarded);
    } catch {
      sendError(conn, id, "invalid_request", "invalid params");
      return;
    }
    const bytes = Buffer.byteLength(json);
    if (bytes > NATIVE_MESSAGE_LIMIT) {
      sendError(
        conn,
        id,
        "message_too_large",
        `The request is ${bytes} bytes; Firefox accepts at most 1 MB per message.`,
      );
      return;
    }
    const entry: Pending = {
      conn,
      id,
      timer: setTimeout(() => onTimeout(hostId, entry), requestTimeoutMs).unref(),
    };
    pending.set(hostId, entry);
    conn.inFlight.set(id, hostId);
    stdout.write(encodeFrame(json));
  }

  // Every path that ends an entry clears its timer, so the entry is still pending here.
  function onTimeout(hostId: string, entry: Pending): void {
    endPending(hostId, entry);
    sendError(
      entry.conn,
      entry.id,
      "timeout",
      `The extension did not answer within ${Math.round(requestTimeoutMs / 1000)} s.`,
    );
  }

  function sendError(conn: Conn, id: string, code: string, message: string): void {
    send(conn, { type: "response", id, ok: false, error: { code, message } });
  }

  function send(conn: Conn, message: WelcomeMessage | ResponseMessage): void {
    sendJson(conn, JSON.stringify(message));
  }

  function sendJson(conn: Conn, json: string): void {
    if (conn.socket.destroyed || !conn.socket.writable) {
      return;
    }
    conn.socket.write(encodeFrame(json));
  }

  function badSocketFrame(conn: Conn, error: string): void {
    conn.badFrames += 1;
    if (conn.badFrames === 1) {
      log(`bad frame from ${conn.label}`, error);
    }
  }

  function onSocketClose(conn: Conn): void {
    connections.delete(conn);
    for (const hostId of conn.inFlight.values()) {
      const entry = pending.get(hostId);
      if (entry !== undefined) {
        endPending(hostId, entry);
      }
    }
    if (conn.session !== null && sessions.get(conn.session) === conn) {
      sessions.delete(conn.session);
      sendSessionEnd(conn.label, conn.session);
    }
    if (conn.badFrames > 1) {
      log(`${conn.label} sent more bad frames`, { count: conn.badFrames - 1 });
    }
    log(`${conn.label} disconnected`);
  }

  function sendSessionEnd(label: string, session: string): void {
    if (closed || !extension.greeted || extensionMismatch !== null) {
      return;
    }
    const message: SessionEndMessage = { type: "session_end", session };
    stdout.write(encodeFrame(JSON.stringify(message)));
    log(`${label} session ended`);
  }

  function close(reason: string): void {
    // Before a bind there is nothing to close, and a failed start settles done by itself.
    if (closed || !bound) {
      return;
    }
    closed = true;
    for (const [hostId, entry] of pending) {
      endPending(hostId, entry);
      sendError(
        entry.conn,
        entry.id,
        "extension_disconnected",
        "Firefox closed the connection to the Foxleash native host.",
      );
    }
    for (const conn of connections) {
      conn.socket.end();
    }
    // Unref'ed: a half-open peer must not keep the process alive or block server.close().
    setTimeout(() => {
      for (const conn of connections) {
        conn.socket.destroy();
      }
    }, FORCE_CLOSE_MS).unref();
    gate?.close();
    server.close(() => settle(0));
    if (options.pipe === undefined) {
      // libuv has already unlinked a bound socket in server.close(); this does not rely on that.
      removeFile(path, "cannot remove the socket");
    } else if (hostFile !== undefined) {
      removeFile(hostFile, "cannot remove the host file");
    }
    stdin.off("data", onStdinData);
    stdin.off("end", onStdinEnd);
    stdin.off("error", onStdinError);
    stdin.destroy();
    log(`closing: ${reason}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
