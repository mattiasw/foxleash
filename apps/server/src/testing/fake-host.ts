import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";
import path from "node:path";
import { PROTOCOL_VERSION } from "@foxleash/protocol";
import { createFrameReader, encodeFrame, FRAME_LIMIT } from "../framing.ts";
import {
  type Endpoint,
  hostFilePath,
  newPipeName,
  windowsPipePath,
  writeHostFile,
} from "../host-files.ts";
import { createAuthGate } from "../pipe-auth.ts";
import { SERVER_VERSION } from "../version.ts";

export interface FakeHostOptions {
  /** An existing private directory, e.g. from mkdtempSync("/tmp/foxleash-test-"). */
  dir: string;
  pid: number;
  /** The frame answering a hello; null never answers. */
  welcome?: unknown;
  /** The frame answering a request; undefined stays silent. */
  respond: (request: unknown) => unknown;
  /**
   * Serve the named-pipe transport instead: listen on a fresh pipe name, write `<pid>.json`
   * with its key into `dir`, and run the host side of the handshake before the hello. With
   * `wrongKey`, the handshake proves with a key other than the file's.
   */
  pipe?: { endpoint?: Endpoint | undefined; wrongKey?: boolean };
}

export interface FakeHost {
  /** The socket or pipe path it listens on. */
  readonly path: string;
  /** The pipe kind's host file, else undefined. */
  readonly hostFile: string | undefined;
  /** What the pipe kind's handshake gate logged: one line per refusal burst. */
  readonly refusals: unknown[][];
  /** Emits "request" and "close". */
  readonly events: EventEmitter;
  readonly hellos: unknown[];
  readonly requests: unknown[];
  connections: number;
  closes: number;
  send(value: unknown): void;
  dropAll(): void;
  close(): Promise<void>;
}

export async function startFakeHost(options: FakeHostOptions): Promise<FakeHost> {
  const welcome =
    options.welcome === undefined
      ? { type: "welcome", protocol: PROTOCOL_VERSION, version: SERVER_VERSION }
      : options.welcome;
  const sockets = new Set<net.Socket>();
  const server = net.createServer(onConnection);
  const name = newPipeName();
  const refusals: unknown[][] = [];
  const key = randomBytes(32);
  const gate =
    options.pipe === undefined
      ? undefined
      : createAuthGate({
          key: options.pipe.wrongKey === true ? randomBytes(32) : key,
          pipe: name,
          log: (...line) => refusals.push(line),
        });
  const host: FakeHost = {
    path:
      options.pipe === undefined
        ? path.join(options.dir, `${options.pid}.sock`)
        : (options.pipe.endpoint ?? windowsPipePath)(name),
    hostFile: options.pipe === undefined ? undefined : hostFilePath(options.dir, options.pid),
    refusals,
    events: new EventEmitter(),
    hellos: [],
    requests: [],
    connections: 0,
    closes: 0,
    send(value) {
      for (const socket of sockets) {
        write(socket, value);
      }
    },
    dropAll() {
      for (const socket of sockets) {
        socket.destroy();
      }
    },
    async close() {
      host.dropAll();
      gate?.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  await new Promise<void>((resolve) => server.listen(host.path, resolve));
  if (options.pipe !== undefined) {
    writeHostFile(options.dir, options.pid, name, key);
  }
  return host;

  function onConnection(socket: net.Socket): void {
    if (gate === undefined) {
      serve(socket, Buffer.alloc(0));
    } else {
      sockets.add(socket);
      gate.admit(socket, (rest) => serve(socket, rest));
    }
  }

  function serve(socket: net.Socket, rest: Buffer): void {
    const reader = createFrameReader(FRAME_LIMIT);
    let greeted = false;
    sockets.add(socket);
    host.connections += 1;
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      host.closes += 1;
      host.events.emit("close");
    });
    socket.on("data", onData);
    if (rest.length > 0) {
      onData(rest);
    }

    function onData(chunk: Buffer): void {
      for (const event of reader.push(chunk)) {
        assert.ok(event.ok, "the bridge sent a bad frame");
        if (greeted) {
          onRequest(socket, event.value);
        } else {
          greeted = true;
          onHello(socket, event.value);
        }
      }
    }
  }

  function onHello(socket: net.Socket, value: unknown): void {
    host.hellos.push(value);
    if (welcome !== null) {
      write(socket, welcome);
    }
  }

  function onRequest(socket: net.Socket, value: unknown): void {
    host.requests.push(value);
    host.events.emit("request", value);
    const reply = options.respond(value);
    if (reply !== undefined) {
      write(socket, reply);
    }
  }
}

/**
 * The endpoint the pipe kind's tests use: Windows' own pipes there, elsewhere a Unix socket per
 * pipe name in `dir`, so the host-file flow and the handshake run for real on every system.
 */
export function testEndpoint(dir: string): Endpoint | undefined {
  if (process.platform === "win32") {
    return undefined;
  }
  return (name) => path.join(dir, `${name}.sock`);
}

function write(socket: net.Socket, value: unknown): void {
  socket.write(encodeFrame(JSON.stringify(value)));
}
