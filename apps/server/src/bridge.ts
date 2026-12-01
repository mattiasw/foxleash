import net from "node:net";
import {
  type MethodName,
  npxCommand,
  type Params,
  PROTOCOL_VERSION,
  parseMessage,
  protocolMismatch,
  type ResponseErrorData,
  updateCommandFor,
  type WelcomeMessage,
} from "@foxleash/protocol";
import {
  createFrameReader,
  encodeFrame,
  FRAME_LIMIT,
  type FrameEvent,
  type FrameReader,
  NATIVE_MESSAGE_LIMIT,
} from "./framing.ts";
import { HostFilesError, type PipePlace, readHostFiles } from "./host-files.ts";
import type { Log } from "./log.ts";
import { type AuthSecret, createMcpAuth } from "./pipe-auth.ts";
import type { System } from "./platform.ts";
import { isAlive, listSockets, resolveSocketDir, SocketDirError } from "./socket-dir.ts";

export class BridgeError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
  }
}

export class HostError extends Error {
  readonly code: string;
  readonly data: ResponseErrorData | undefined;

  constructor(code: string, message: string, data?: ResponseErrorData | undefined) {
    super(message);
    this.name = "HostError";
    this.code = code;
    this.data = data;
  }
}

export interface HostConnection {
  socket: net.Socket;
  welcome: WelcomeMessage;
  reader: FrameReader;
}

export interface ConnectOptions {
  version: string;
  handshakeTimeoutMs?: number | undefined;
  log: Log;
  /** The host's key and pipe name: a mutual challenge-response comes before the hello. */
  auth?: AuthSecret | undefined;
}

interface BridgeBaseOptions {
  version: string;
  session: string;
  log: Log;
  handshakeTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface SocketBridgeOptions extends BridgeBaseOptions {
  socketDir: string;
  /** A folder above `socketDir` that must be private too. */
  socketParent?: string | undefined;
  uid: number;
  pipe?: undefined;
}

export interface PipeBridgeOptions extends BridgeBaseOptions {
  pipe: PipePlace;
  socketDir?: undefined;
  socketParent?: undefined;
  uid?: undefined;
}

export type BridgeOptions = SocketBridgeOptions | PipeBridgeOptions;

/** How the MCP server and the probe reach hosts: the user's uid, or the pipe kind's folder. */
export type HostPlace = { uid: number; pipe?: undefined } | { pipe: PipePlace; uid?: undefined };

/** A host to try: where to connect, what the log names, and the key for the pipe kind. */
interface Target {
  path: string;
  file: string;
  kind: "socket" | "host file";
  auth: AuthSecret | undefined;
}

interface Connection {
  socket: net.Socket;
  reader: FrameReader;
  mismatch: string | null;
  lostReason: string | null;
}

interface Pending {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const NO_HOST = `No Foxleash native host is running: start Firefox with the Foxleash extension installed, and run \`${npxCommand(process.platform, "foxleash doctor")}\` (in a Foxleash checkout, \`npm run doctor\`) if it still fails.`;
const UPDATE = `\`${updateCommandFor(process.platform)}\``;
const TIMEOUT = "The Foxleash native host did not answer in time.";
const CLOSING = "the MCP server is closing";
const HOST_CLOSED = "the host closed the connection";
const UNREADABLE = "the host sent an unreadable message";
// The host's frames are bounded by Firefox's own 64 MiB cap; the allowance covers the id swap.
const READER_LIMIT = FRAME_LIMIT + 1024;

export class Bridge {
  readonly #place: BridgeOptions;
  readonly #version: string;
  readonly #session: string;
  readonly #log: Log;
  readonly #connectOptions: ConnectOptions;
  readonly #requestTimeoutMs: number;
  readonly #pending = new Map<string, Pending>();
  #closed = false;
  #connection: Connection | null = null;
  #connecting: Promise<Connection> | null = null;
  #counter = 0;

  constructor(options: BridgeOptions) {
    this.#place = options;
    this.#version = options.version;
    this.#session = options.session;
    this.#log = options.log;
    this.#connectOptions = {
      version: options.version,
      log: options.log,
      handshakeTimeoutMs: options.handshakeTimeoutMs,
    };
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 70_000;
  }

  async call<M extends MethodName>(method: M, params: Params<M>): Promise<unknown> {
    if (this.#closed) {
      throw lost(CLOSING);
    }
    const connection = await this.#connected();
    if (this.#closed) {
      throw lost(CLOSING);
    }
    // Destroyed a tick before its close event: never write to it.
    if (connection.socket.destroyed) {
      throw lost(reasonOf(connection));
    }
    if (connection.mismatch !== null) {
      throw new BridgeError(connection.mismatch);
    }
    this.#counter += 1;
    const id = `r${this.#counter}`;
    const json = JSON.stringify({ type: "request", id, session: this.#session, method, params });
    const bytes = Buffer.byteLength(json);
    if (bytes > NATIVE_MESSAGE_LIMIT) {
      throw new BridgeError(
        `The request is ${bytes} bytes; Firefox accepts at most 1 MB per message.`,
      );
    }
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      this.#pending.delete(id);
      reject(new BridgeError(TIMEOUT));
    }, this.#requestTimeoutMs).unref();
    this.#pending.set(id, { resolve, reject, timer });
    connection.socket.write(encodeFrame(json));
    return promise;
  }

  close(): void {
    this.#closed = true;
    this.#rejectAll(CLOSING);
    const connection = this.#connection;
    this.#connection = null;
    connection?.socket.destroy();
  }

  #connected(): Promise<Connection> {
    if (this.#connection !== null) {
      return Promise.resolve(this.#connection);
    }
    if (this.#connecting === null) {
      this.#connecting = this.#connect().finally(() => {
        this.#connecting = null;
      });
    }
    return this.#connecting;
  }

  async #connect(): Promise<Connection> {
    for (const target of this.#list()) {
      const host = await this.#tryConnect(target);
      // A connect that settles after close() never becomes the connection.
      if (this.#closed) {
        host?.socket.destroy();
        throw lost(CLOSING);
      }
      if (host !== null) {
        return this.#adopt(target, host);
      }
    }
    throw new BridgeError(NO_HOST);
  }

  #list(): Target[] {
    try {
      const place = this.#place;
      return place.pipe === undefined ? this.#sockets(place) : this.#hostFiles(place.pipe);
    } catch (error: unknown) {
      if (error instanceof SocketDirError || error instanceof HostFilesError) {
        throw new BridgeError(error.message);
      }
      throw error;
    }
  }

  #sockets({ socketDir, socketParent, uid }: SocketBridgeOptions): Target[] {
    return listSockets(socketDir, uid, socketParent).map((entry) => ({
      path: entry.path,
      file: entry.path,
      kind: "socket",
      auth: undefined,
    }));
  }

  #hostFiles(place: PipePlace): Target[] {
    const { entries, bad } = readHostFiles(place);
    for (const { file, reason } of bad) {
      this.#log("skipped a host file", { path: file, error: reason });
    }
    const targets: Target[] = [];
    for (const entry of entries) {
      // A hard-killed host leaves its file; whoever takes its freed pipe name is not offered.
      if (!isAlive(entry.pid)) {
        this.#log("skipped a host file", { path: entry.file, error: `no process ${entry.pid}` });
        continue;
      }
      const auth = { key: entry.key, pipe: entry.pipe };
      targets.push({ path: entry.path, file: entry.file, kind: "host file", auth });
    }
    return targets;
  }

  async #tryConnect(target: Target): Promise<HostConnection | null> {
    try {
      return await connectToHost(target.path, { ...this.#connectOptions, auth: target.auth });
    } catch (error: unknown) {
      this.#log(`skipped a ${target.kind}`, { path: target.file, error: errorMessage(error) });
      return null;
    }
  }

  #adopt(target: Target, host: HostConnection): Connection {
    const { socket, welcome, reader } = host;
    const connection: Connection = {
      socket,
      reader,
      mismatch: protocolMismatch(
        { part: "mcp", protocol: PROTOCOL_VERSION, version: this.#version },
        { part: "host", protocol: welcome.protocol, version: welcome.version },
        UPDATE,
      ),
      lostReason: null,
    };
    socket.on("data", (chunk: Buffer) => this.#onData(connection, chunk));
    socket.on("error", (error: NodeJS.ErrnoException) => {
      connection.lostReason ??= `the socket failed with ${codeOf(error)}`;
    });
    socket.on("close", () => this.#onClose(connection));
    this.#connection = connection;
    this.#log("connected to the native host", {
      path: target.file,
      version: welcome.version,
      protocol: welcome.protocol,
    });
    return connection;
  }

  #onData(connection: Connection, chunk: Buffer): void {
    for (const event of connection.reader.push(chunk)) {
      if (!event.ok) {
        this.#log("bad frame from the native host", event.error);
        connection.lostReason = UNREADABLE;
        connection.socket.destroy();
        return;
      }
      this.#onMessage(event.value);
    }
  }

  #onMessage(value: unknown): void {
    const parsed = parseMessage(value);
    if (!parsed.ok) {
      this.#log("ignored a malformed message from the native host", parsed.error);
      return;
    }
    const message = parsed.message;
    if (message.type !== "response") {
      this.#log("ignored a message", message.type);
      return;
    }
    const entry = this.#pending.get(message.id);
    if (entry === undefined) {
      this.#log("ignored a response with an unknown id", message.id);
      return;
    }
    this.#pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok) {
      entry.resolve(message.result);
    } else {
      entry.reject(new HostError(message.error.code, message.error.message, message.error.data));
    }
  }

  #onClose(connection: Connection): void {
    // close() has already let go of it and rejected what was pending.
    if (connection !== this.#connection) {
      return;
    }
    this.#connection = null;
    const reason = reasonOf(connection);
    this.#rejectAll(reason);
    this.#log("lost the native host", reason);
  }

  #rejectAll(reason: string): void {
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(lost(reason));
    }
    this.#pending.clear();
  }
}

/** The Bridge options that say where hosts are: the socket folder resolved for `uid`, or `pipe`. */
export function bridgePlace(
  env: NodeJS.ProcessEnv,
  system: System,
  place: HostPlace,
):
  | Pick<SocketBridgeOptions, "socketDir" | "socketParent" | "uid">
  | Pick<PipeBridgeOptions, "pipe"> {
  if (place.pipe !== undefined) {
    return { pipe: place.pipe };
  }
  const socket = resolveSocketDir(env, place.uid, system);
  return { socketDir: socket.dir, socketParent: socket.parent, uid: place.uid };
}

// The socket comes back flowing and with no error listener: attach yours before any await.
export function connectToHost(
  socketPath: string,
  options: ConnectOptions,
): Promise<HostConnection> {
  const { version, log } = options;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 2_000;
  const auth = options.auth === undefined ? undefined : createMcpAuth(options.auth);
  let authenticated = false;
  const { promise, resolve, reject } = Promise.withResolvers<HostConnection>();
  const reader = createFrameReader(READER_LIMIT);
  const socket = net.connect(socketPath);
  let connected = false;
  const timer = setTimeout(() => {
    fail(
      `The Foxleash native host at ${socketPath} did not answer within ${handshakeTimeoutMs} ms.`,
    );
  }, handshakeTimeoutMs).unref();
  socket.once("connect", onConnect);
  socket.on("data", onData);
  socket.on("error", onError);
  socket.on("close", onClose);
  const hello = encodeFrame(
    JSON.stringify({ type: "hello", role: "mcp", protocol: PROTOCOL_VERSION, version }),
  );
  // Queued until the connection is up. With a key, only the nonce goes before the host's proof.
  socket.write(auth === undefined ? hello : auth.first);
  return promise;

  function onConnect(): void {
    connected = true;
  }

  function onData(chunk: Buffer): void {
    if (auth === undefined || authenticated) {
      onWelcomeData(chunk);
      return;
    }
    const step = auth.push(chunk);
    if (step.kind === "more") {
      return;
    }
    if (step.kind === "fail") {
      fail(`The Foxleash native host at ${socketPath} did not authenticate.`);
      return;
    }
    authenticated = true;
    socket.write(step.reply);
    socket.write(hello);
    onWelcomeData(step.rest);
  }

  function onWelcomeData(chunk: Buffer): void {
    const [first, ...rest] = reader.push(chunk);
    if (first === undefined) {
      return;
    }
    const welcome = welcomeOf(first);
    if (welcome === null) {
      fail(`The Foxleash native host at ${socketPath} did not answer with a welcome.`);
      return;
    }
    // Nothing was requested yet, so nothing may follow the welcome.
    for (const event of rest) {
      // As after the handshake, a frame that cannot be read ends the connection.
      if (!event.ok) {
        fail(`The Foxleash native host at ${socketPath} sent an unreadable message.`);
        return;
      }
      log("ignored a message before any request", summary(event.value));
    }
    clearTimeout(timer);
    socket.off("data", onData);
    socket.off("error", onError);
    socket.off("close", onClose);
    resolve({ socket, welcome, reader });
  }

  function onError(error: NodeJS.ErrnoException): void {
    // After connect, an error is the peer going away (EPIPE, ECONNRESET on the queued hello).
    const code = connected ? undefined : codeOf(error);
    fail(
      connected
        ? closedEarly(socketPath)
        : `Cannot connect to the Foxleash native host at ${socketPath}: ${code}.`,
      code,
    );
  }

  function onClose(): void {
    fail(closedEarly(socketPath));
  }

  // Settling twice is harmless: a promise settles once, and destroy() is idempotent.
  function fail(message: string, code?: string): void {
    clearTimeout(timer);
    socket.destroy();
    reject(new BridgeError(message, code));
  }
}

function welcomeOf(event: FrameEvent): WelcomeMessage | null {
  if (!event.ok) {
    return null;
  }
  const parsed = parseMessage(event.value);
  return parsed.ok && parsed.message.type === "welcome" ? parsed.message : null;
}

function summary(value: unknown): string {
  const parsed = parseMessage(value);
  return parsed.ok ? parsed.message.type : parsed.error;
}

function closedEarly(socketPath: string): string {
  return `The Foxleash native host at ${socketPath} closed the connection before answering.`;
}

function lost(reason: string): BridgeError {
  return new BridgeError(`The connection to the Foxleash native host was lost: ${reason}.`);
}

function reasonOf(connection: Connection): string {
  return connection.lostReason ?? HOST_CLOSED;
}

function codeOf(error: NodeJS.ErrnoException): string {
  return error.code ?? "UNKNOWN";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
