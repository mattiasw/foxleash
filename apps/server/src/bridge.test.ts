import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, describe, it } from "node:test";
import { PROTOCOL_VERSION } from "@foxleash/protocol";
import { Bridge, BridgeError, connectToHost, HostError } from "./bridge.ts";
import { createFrameReader, encodeFrame, FRAME_LIMIT, NATIVE_MESSAGE_LIMIT } from "./framing.ts";
import { type Endpoint, newPipeName, windowsPipePath, writeHostFile } from "./host-files.ts";
import { AUTH_FRAME_LIMIT, type AuthSecret, proof } from "./pipe-auth.ts";
import {
  type FakeHost,
  type FakeHostOptions,
  startFakeHost,
  testEndpoint,
} from "./testing/fake-host.ts";
import { TEMP_ROOT } from "./testing/temp-root.ts";
import { SERVER_VERSION } from "./version.ts";

interface LogLine {
  message: string;
  detail: unknown;
}

interface Harness {
  bridge: Bridge;
  logs: LogLine[];
}

interface StartOptions {
  handshakeTimeoutMs?: number;
  requestTimeoutMs?: number;
  onLog?: (line: LogLine) => void;
}

interface Peer {
  path: string;
  events: EventEmitter;
  sockets: net.Socket[];
}

type OnFrame = (socket: net.Socket, value: unknown, index: number) => void;

const uid = currentUid();
const root = mkdtempSync(path.join(TEMP_ROOT, "foxleash-test-"));
const UNIX_SOCKETS = process.platform === "win32" && "Unix sockets";
const pipeDir = path.join(root, "p");
mkdirSync(pipeDir);
const endpoint: Endpoint = testEndpoint(pipeDir) ?? windowsPipePath;
// Host files are offered only for live pids.
const LIVE_PIDS = [process.pid, process.ppid] as const;
const DEAD_PID = 2147483647;
// An unreadable host file's pid: never the test process's or its parent's, whose files
// the same tests write.
const BAD_PID = DEAD_PID - 1;
const VERSION = "1.2.3";
const SESSION = "session-1";
// As in production: a stall in the test process must not skip a live host.
const HANDSHAKE_MS = 2_000;
// For the tests about the handshake timer.
const SHORT_HANDSHAKE_MS = 200;
// A stall in the test process must not fail a call the host answers.
const REQUEST_MS = 2_000;
// For the tests about the request timer.
const SHORT_REQUEST_MS = 100;
const LIMIT = { timeout: 3000 };
// The commands the MCP server names run on the machine it runs on.
const NPX = process.platform === "win32" ? "npx.cmd" : "npx";
const NO_HOST = `No Foxleash native host is running: start Firefox with the Foxleash extension installed, and run \`${NPX} foxleash doctor\` (in a Foxleash checkout, \`npm run doctor\`) if it still fails.`;
const TIMEOUT = "The Foxleash native host did not answer in time.";
const CLOSING = "The connection to the Foxleash native host was lost: the MCP server is closing.";
const HOST_CLOSED =
  "The connection to the Foxleash native host was lost: the host closed the connection.";
const UNREADABLE =
  "The connection to the Foxleash native host was lost: the host sent an unreadable message.";
const bridges: Bridge[] = [];
const hosts: FakeHost[] = [];
const servers: net.Server[] = [];
const peerSockets: net.Socket[] = [];
let counter = 0;

after(async () => {
  // A broken bridge can leave a socket open; it must fail the run, not hang it.
  setTimeout(() => process.exit(1), 5000).unref();
  // Hosts first: closing one must not wait for its clients to leave.
  await Promise.all(hosts.map((host) => host.close()));
  for (const bridge of bridges) {
    bridge.close();
  }
  for (const socket of peerSockets) {
    socket.destroy();
  }
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  rmSync(root, { recursive: true, force: true });
});

describe("Bridge, finding the host", { skip: UNIX_SOCKETS }, () => {
  it("connects to the newest answering socket", LIMIT, async () => {
    const dir = privateDir();
    const older = await fakeHost({ dir, pid: 11, respond: ok("older") });
    const newer = await fakeHost({ dir, pid: 12, respond: ok("newer") });
    age(older.path, 100);
    const h = start(dir);
    assert.equal(await h.bridge.call("tabs_list", {}), "newer");
    assert.equal(older.connections, 0);
    assert.equal(newer.connections, 1);
    assert.deepEqual(h.logs, [
      {
        message: "connected to the native host",
        detail: { path: newer.path, version: SERVER_VERSION, protocol: PROTOCOL_VERSION },
      },
    ]);
  });

  it("skips a stale socket file", LIMIT, async () => {
    const dir = privateDir();
    const live = await fakeHost({ dir, pid: 21, respond: ok("live") });
    age(live.path, 100);
    const stale = await staleSocket(dir, 22);
    const h = start(dir);
    assert.equal(await h.bridge.call("tabs_list", {}), "live");
    assert.deepEqual(h.logs[0], {
      message: "skipped a socket",
      detail: {
        path: stale,
        error: `Cannot connect to the Foxleash native host at ${stale}: ECONNREFUSED.`,
      },
    });
  });

  it("skips a listener that never answers", LIMIT, async () => {
    const dir = privateDir();
    const live = await fakeHost({ dir, pid: 31, respond: ok("live") });
    age(live.path, 100);
    const silent = await fakeHost({ dir, pid: 32, welcome: null, respond: silence });
    const silentClosed = once(silent.events, "close");
    const h = start(dir, { handshakeTimeoutMs: SHORT_HANDSHAKE_MS });
    assert.equal(await h.bridge.call("tabs_list", {}), "live");
    await silentClosed;
    assert.equal(silent.closes, 1);
    assert.deepEqual(h.logs[0], {
      message: "skipped a socket",
      detail: {
        path: silent.path,
        error: `The Foxleash native host at ${silent.path} did not answer within ${SHORT_HANDSHAKE_MS} ms.`,
      },
    });
  });

  it("skips peers that close early or do not answer with a welcome", LIMIT, async () => {
    const dir = privateDir();
    const reads = await rawPeer(dir, 41, (socket) => socket.end());
    const destroys = await rawPeer(
      dir,
      42,
      () => {},
      (socket) => socket.destroy(),
    );
    const responds = await rawPeer(dir, 43, (socket) =>
      writeFrame(socket, { type: "response", id: "r1", ok: true, result: null }),
    );
    const garbles = await rawPeer(dir, 44, (socket) => socket.write(encodeFrame("{")));
    age(reads.path, 400);
    age(destroys.path, 300);
    age(responds.path, 200);
    age(garbles.path, 100);
    const h = start(dir);
    await rejectsWith(h.bridge.call("tabs_list", {}), NO_HOST);
    assert.deepEqual(h.logs, [
      skipped(garbles.path, "did not answer with a welcome"),
      skipped(responds.path, "did not answer with a welcome"),
      skipped(destroys.path, "closed the connection before answering"),
      skipped(reads.path, "closed the connection before answering"),
    ]);
  });

  it("gives the no-host sentence without a directory", LIMIT, async () => {
    const h = start(path.join(root, "missing"));
    await rejectsWith(h.bridge.call("tabs_list", {}), NO_HOST);
    assert.deepEqual(h.logs, []);
  });

  it("gives the no-host sentence for an empty directory", LIMIT, async () => {
    const h = start(privateDir());
    await rejectsWith(h.bridge.call("tabs_list", {}), NO_HOST);
  });

  it("gives the no-host sentence with only stale sockets", LIMIT, async () => {
    const dir = privateDir();
    await staleSocket(dir, 51);
    await staleSocket(dir, 52);
    const h = start(dir);
    await rejectsWith(h.bridge.call("tabs_list", {}), NO_HOST);
    assert.equal(h.logs.length, 2);
  });

  it("gives the socket-directory sentence for a directory open to others", LIMIT, async () => {
    const dir = privateDir();
    chmodSync(dir, 0o755);
    const h = start(dir);
    await rejectsWith(
      h.bridge.call("tabs_list", {}),
      `The Foxleash socket directory ${dir} is open to other users (mode 0755); remove it, or set XDG_RUNTIME_DIR to a private directory, and try again.`,
    );
  });

  it("retries a failed connect on the next call", LIMIT, async () => {
    const dir = privateDir();
    const h = start(dir);
    await rejectsWith(h.bridge.call("tabs_list", {}), NO_HOST);
    await fakeHost({ dir, pid: 61, respond: ok("later") });
    assert.equal(await h.bridge.call("tabs_list", {}), "later");
  });

  it("shares one connect between concurrent first calls", LIMIT, async () => {
    const dir = privateDir();
    const host = await fakeHost({ dir, pid: 71, respond: ok("both") });
    const h = start(dir);
    assert.deepEqual(
      await Promise.all([h.bridge.call("tabs_list", {}), h.bridge.call("tabs_list", {})]),
      ["both", "both"],
    );
    assert.equal(host.connections, 1);
    assert.deepEqual(
      host.requests.map((request) => field(request, "id")),
      ["r1", "r2"],
    );
  });

  it("reports a protocol mismatch on every call without sending a request", LIMIT, async () => {
    const dir = privateDir();
    const host = await fakeHost({
      dir,
      pid: 81,
      welcome: { type: "welcome", protocol: PROTOCOL_VERSION + 1, version: "9.9.9" },
      respond: ok(null),
    });
    const h = start(dir);
    const sentence =
      `The Foxleash MCP server (version ${VERSION}, protocol ${PROTOCOL_VERSION}) is older than the ` +
      `Foxleash native host (version 9.9.9, protocol ${PROTOCOL_VERSION + 1}): your MCP client is ` +
      `still running the old MCP server, so update Foxleash with \`${NPX} foxleash@latest setup\` ` +
      "if you have not yet and then restart your MCP client.";
    await rejectsWith(h.bridge.call("tabs_list", {}), sentence);
    await rejectsWith(h.bridge.call("tabs_list", {}), sentence);
    assert.equal(host.connections, 1);
    assert.deepEqual(host.requests, []);
  });
});

describe("Bridge, the handshake", { skip: UNIX_SOCKETS }, () => {
  it("gives the errno code of a refused connect", LIMIT, async () => {
    const dir = privateDir();
    const stale = await staleSocket(dir, 101);
    const error = await caught(connectToHost(stale, { version: VERSION, log: () => {} }));
    assertBridgeError(
      error,
      `Cannot connect to the Foxleash native host at ${stale}: ECONNREFUSED.`,
    );
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, "ECONNREFUSED");
  });

  it("gives no errno code for a socket error once connected", LIMIT, async () => {
    const dir = privateDir();
    const peerPath = path.join(dir, "103.sock");
    // On Linux, closing with the hello still unread makes the client's next read fail with
    // ECONNRESET; macOS ends the connection plainly, with the same message.
    const server = net.createServer({ pauseOnConnect: true }, (socket) => {
      setTimeout(() => socket.destroy(), 50);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(peerPath, resolve));
    const error = await caught(connectToHost(peerPath, { version: VERSION, log: () => {} }));
    assertBridgeError(
      error,
      `The Foxleash native host at ${peerPath} closed the connection before answering.`,
    );
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, undefined);
  });

  it("gives no errno code for a failure once connected", LIMIT, async () => {
    const dir = privateDir();
    const peer = await rawPeer(dir, 102, (socket) => writeFrame(socket, {}));
    const error = await caught(connectToHost(peer.path, { version: VERSION, log: () => {} }));
    assertBridgeError(
      error,
      `The Foxleash native host at ${peer.path} did not answer with a welcome.`,
    );
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, undefined);
  });

  it("hands over the connection with none of its own listeners or timers", LIMIT, async () => {
    const dir = privateDir();
    const host = await fakeHost({ dir, pid: 97, respond: silence });
    const logs: LogLine[] = [];
    const connection = await connectToHost(host.path, {
      version: VERSION,
      handshakeTimeoutMs: SHORT_HANDSHAKE_MS,
      log: (message, detail) => logs.push({ message, detail }),
    });
    peerSockets.push(connection.socket);
    assert.deepEqual(connection.welcome, welcomeOfHost());
    for (const event of ["connect", "data", "error", "close"]) {
      assert.equal(connection.socket.listenerCount(event), 0, event);
    }
    // Past the handshake timeout, the connection is still open.
    await delay(SHORT_HANDSHAKE_MS + 60);
    assert.equal(connection.socket.destroyed, false);
    assert.equal(host.closes, 0);
    assert.deepEqual(logs, []);
  });

  it("drops further frames that arrive with the welcome", LIMIT, async () => {
    const dir = privateDir();
    await rawPeer(dir, 91, (socket, value, index) => {
      if (index === 0) {
        socket.write(
          Buffer.concat([
            encodeFrame(JSON.stringify(welcome())),
            encodeFrame(JSON.stringify({ type: "response", id: "r1", ok: true, result: "early" })),
            encodeFrame("{}"),
          ]),
        );
      } else {
        writeFrame(socket, { type: "response", id: field(value, "id"), ok: true, result: "late" });
      }
    });
    const h = start(dir);
    assert.equal(await h.bridge.call("tabs_list", {}), "late");
    assert.deepEqual(h.logs.slice(0, 2), [
      { message: "ignored a message before any request", detail: "response" },
      { message: "ignored a message before any request", detail: "invalid type" },
    ]);
  });

  it("skips a peer that sends an unreadable frame with the welcome", LIMIT, async () => {
    const dir = privateDir();
    const older = await fakeHost({ dir, pid: 98, respond: ok("older") });
    age(older.path, 100);
    for (const [pid, bad] of [
      [99, encodeFrame("{")],
      [100, header(FRAME_LIMIT + 1025)],
    ] as const) {
      const peer = await rawPeer(dir, pid, (socket) =>
        socket.write(Buffer.concat([encodeFrame(JSON.stringify(welcome())), bad])),
      );
      age(peer.path, 100 - pid);
    }
    const h = start(dir);
    assert.equal(await h.bridge.call("tabs_list", {}), "older");
    assert.deepEqual(h.logs.slice(0, 2), [
      skipped(path.join(dir, "100.sock"), "sent an unreadable message"),
      skipped(path.join(dir, "99.sock"), "sent an unreadable message"),
    ]);
  });

  it("keeps a partial frame that arrived with the welcome", LIMIT, async () => {
    const dir = privateDir();
    const answer = encodeFrame(
      JSON.stringify({ type: "response", id: "r1", ok: true, result: "split" }),
    );
    const cut = 20;
    await rawPeer(dir, 92, (socket, _value, index) => {
      if (index === 0) {
        socket.write(
          Buffer.concat([encodeFrame(JSON.stringify(welcome())), answer.subarray(0, cut)]),
        );
      } else {
        socket.write(answer.subarray(cut));
      }
    });
    const h = start(dir);
    assert.equal(await h.bridge.call("tabs_list", {}), "split");
  });

  it("waits for a welcome split across chunks", LIMIT, async () => {
    const dir = privateDir();
    const frame = encodeFrame(JSON.stringify(welcome()));
    await rawPeer(dir, 96, (socket, value, index) => {
      if (index === 0) {
        socket.write(frame.subarray(0, 2));
        setTimeout(() => socket.write(frame.subarray(2)), 20);
      } else {
        writeFrame(socket, { type: "response", id: field(value, "id"), ok: true, result: "whole" });
      }
    });
    const h = start(dir);
    assert.equal(await h.bridge.call("tabs_list", {}), "whole");
  });

  it("closes a connect that settles after close()", LIMIT, async () => {
    const dir = privateDir();
    const hello = new EventEmitter();
    const peer = await rawPeer(dir, 93, (socket) => hello.emit("hello", socket));
    const h = start(dir);
    const greeted = once(hello, "hello");
    const call = h.bridge.call("tabs_list", {});
    const [socket] = await greeted;
    assert.ok(socket instanceof net.Socket);
    h.bridge.close();
    const closed = once(peer.events, "close");
    writeFrame(socket, welcome());
    await rejectsWith(call, CLOSING);
    await closed;
  });

  it("stops trying sockets once closed", LIMIT, async () => {
    const dir = privateDir();
    const older = await fakeHost({ dir, pid: 94, respond: ok(null) });
    age(older.path, 100);
    const hello = new EventEmitter();
    await rawPeer(dir, 95, (socket) => hello.emit("hello", socket));
    const h = start(dir);
    const greeted = once(hello, "hello");
    const call = h.bridge.call("tabs_list", {});
    const [socket] = await greeted;
    assert.ok(socket instanceof net.Socket);
    h.bridge.close();
    socket.destroy();
    await rejectsWith(call, CLOSING);
    assert.equal(older.connections, 0);
  });
});

describe("Bridge, requests", { skip: UNIX_SOCKETS }, () => {
  it("sends the hello and the request and resolves the result", LIMIT, async () => {
    const dir = privateDir();
    const host = await fakeHost({ dir, pid: 101, respond: ok({ tab: { id: 5 } }) });
    const h = start(dir);
    assert.deepEqual(await h.bridge.call("tab_open", { url: "https://example.com/" }), {
      tab: { id: 5 },
    });
    assert.deepEqual(host.hellos, [
      { type: "hello", role: "mcp", protocol: PROTOCOL_VERSION, version: VERSION },
    ]);
    assert.deepEqual(host.requests, [
      {
        type: "request",
        id: "r1",
        session: SESSION,
        method: "tab_open",
        params: { url: "https://example.com/" },
      },
    ]);
  });

  it("rejects with the extension's error code and message", LIMIT, async () => {
    const dir = privateDir();
    await fakeHost({
      dir,
      pid: 102,
      respond: (request) => ({
        type: "response",
        id: field(request, "id"),
        ok: false,
        error: { code: "not_in_group", message: "Tab 9 is not in this session's tab group." },
      }),
    });
    const h = start(dir);
    const error = await caught(h.bridge.call("navigate", { tabId: 9, action: "reload" }));
    assert.ok(error instanceof HostError);
    assert.equal(error.name, "HostError");
    assert.equal(error.code, "not_in_group");
    assert.equal(error.message, "Tab 9 is not in this session's tab group.");
    assert.equal(error.data, undefined);
  });

  it("rejects with the extension's join mark", LIMIT, async () => {
    const dir = privateDir();
    await fakeHost({
      dir,
      pid: 102,
      respond: (request) => ({
        type: "response",
        id: field(request, "id"),
        ok: false,
        error: { code: "approval_timeout", message: "Still asking.", data: { join: true } },
      }),
    });
    const h = start(dir);
    const error = await caught(h.bridge.call("navigate", { tabId: 9, url: "https://a.test/" }));
    assert.ok(error instanceof HostError);
    assert.equal(error.code, "approval_timeout");
    assert.deepEqual(error.data, { join: true });
  });

  it("ignores a response with an unknown id and times out", LIMIT, async () => {
    const dir = privateDir();
    const host = await fakeHost({
      dir,
      pid: 103,
      respond: () => ({ type: "response", id: "nope", ok: true, result: null }),
    });
    const h = start(dir, { requestTimeoutMs: SHORT_REQUEST_MS });
    await rejectsWith(h.bridge.call("tabs_list", {}), TIMEOUT);
    // The timer can fire before the host's answer arrives.
    await until(() => h.logs.length === 2);
    host.send({ type: "response", id: "r1", ok: true, result: null });
    await until(() => h.logs.length === 3);
    assert.deepEqual(h.logs.slice(1), [
      { message: "ignored a response with an unknown id", detail: "nope" },
      { message: "ignored a response with an unknown id", detail: "r1" },
    ]);
  });

  it("ignores a second response to the same id", LIMIT, async () => {
    const dir = privateDir();
    const host = await fakeHost({ dir, pid: 112, respond: ok("once") });
    const h = start(dir);
    assert.equal(await h.bridge.call("tabs_list", {}), "once");
    host.send({ type: "response", id: "r1", ok: true, result: "twice" });
    await until(() => h.logs.length === 2);
    assert.deepEqual(h.logs[1], { message: "ignored a response with an unknown id", detail: "r1" });
  });

  it("ignores malformed and wrong-direction messages", LIMIT, async () => {
    const dir = privateDir();
    const host: FakeHost = await fakeHost({
      dir,
      pid: 104,
      respond: (request) => {
        host.send({});
        host.send({ type: "hello", role: "extension", protocol: 1, version: "1.0.0" });
        host.send({ type: "welcome", protocol: 1, version: "1.0.0" });
        host.send({ type: "request", id: "x", session: "s", method: "tabs_list", params: {} });
        return { type: "response", id: field(request, "id"), ok: true, result: "fine" };
      },
    });
    const h = start(dir);
    assert.equal(await h.bridge.call("tabs_list", {}), "fine");
    assert.deepEqual(h.logs.slice(1), [
      { message: "ignored a malformed message from the native host", detail: "invalid type" },
      { message: "ignored a message", detail: "hello" },
      { message: "ignored a message", detail: "welcome" },
      { message: "ignored a message", detail: "request" },
    ]);
  });

  it("drops the connection on an unreadable frame", LIMIT, async () => {
    const dir = privateDir();
    await rawPeer(dir, 105, (socket, _value, index) => {
      socket.write(index === 0 ? encodeFrame(JSON.stringify(welcome())) : encodeFrame("{"));
    });
    const h = start(dir);
    await rejectsWith(h.bridge.call("tabs_list", {}), UNREADABLE);
    assert.deepEqual(h.logs.slice(1), [
      { message: "bad frame from the native host", detail: "invalid JSON" },
      { message: "lost the native host", detail: "the host sent an unreadable message" },
    ]);
  });

  it("refuses a frame over its limit", LIMIT, async () => {
    const dir = privateDir();
    await rawPeer(dir, 106, (socket, _value, index) => {
      socket.write(
        index === 0 ? encodeFrame(JSON.stringify(welcome())) : header(FRAME_LIMIT + 1025),
      );
    });
    const h = start(dir);
    await rejectsWith(h.bridge.call("tabs_list", {}), UNREADABLE);
    assert.deepEqual(h.logs[1], {
      message: "bad frame from the native host",
      detail: `frame of ${FRAME_LIMIT + 1025} bytes exceeds the limit of ${FRAME_LIMIT + 1024}`,
    });
  });

  it("accepts a frame at its limit", LIMIT, async () => {
    const dir = privateDir();
    await rawPeer(dir, 107, (socket, _value, index) => {
      if (index === 0) {
        socket.write(encodeFrame(JSON.stringify(welcome())));
      } else {
        // The header arrives before the end: a refused one fails the call as unreadable.
        socket.end(header(FRAME_LIMIT + 1024));
      }
    });
    const h = start(dir);
    await rejectsWith(h.bridge.call("tabs_list", {}), HOST_CLOSED);
  });

  it("refuses a call on a connection destroyed before its close event", LIMIT, async () => {
    const dir = privateDir();
    await rawPeer(dir, 108, (socket, _value, index) => {
      socket.write(index === 0 ? encodeFrame(JSON.stringify(welcome())) : encodeFrame("{"));
    });
    const second = Promise.withResolvers<unknown>();
    const h = start(dir, {
      onLog: (line) => {
        if (line.message === "bad frame from the native host") {
          second.resolve(caught(h.bridge.call("tabs_list", {})));
        }
      },
    });
    const first = caught(h.bridge.call("tabs_list", {}));
    assertBridgeError(await second.promise, UNREADABLE);
    // Refused at once, not failed later by the close event.
    assert.equal(
      h.logs.some((line) => line.message === "lost the native host"),
      false,
    );
    assertBridgeError(await first, UNREADABLE);
  });

  it("reports a socket error as the reason the connection was lost", LIMIT, async () => {
    const dir = privateDir();
    const peer = await rawPeer(dir, 111, (socket, value, index) => {
      writeFrame(socket, index === 0 ? welcome() : ok("first")(value));
    });
    const h = start(dir);
    assert.equal(await h.bridge.call("tabs_list", {}), "first");
    const [socket] = peer.sockets;
    assert.ok(socket !== undefined);
    // The host has read everything: a close with unread data is a reset on Linux but a plain end
    // on macOS, while a write to a closed peer fails with EPIPE on both.
    socket.destroy();
    await rejectsWith(
      h.bridge.call("tabs_list", {}),
      "The connection to the Foxleash native host was lost: the socket failed with EPIPE.",
    );
  });

  it("refuses a request over 1 MB without writing it", LIMIT, async () => {
    const dir = privateDir();
    const host = await fakeHost({ dir, pid: 110, respond: ok("sent") });
    const h = start(dir);
    const overhead = Buffer.byteLength(
      JSON.stringify({
        type: "request",
        id: "r1",
        session: SESSION,
        method: "tab_open",
        params: { url: "" },
      }),
    );
    const url = "a".repeat(NATIVE_MESSAGE_LIMIT - overhead);
    assert.equal(await h.bridge.call("tab_open", { url }), "sent");
    await rejectsWith(
      h.bridge.call("tab_open", { url: `${url}a` }),
      `The request is ${NATIVE_MESSAGE_LIMIT + 1} bytes; Firefox accepts at most 1 MB per message.`,
    );
    assert.equal(host.requests.length, 1);
  });
});

describe("Bridge, losing and closing the connection", { skip: UNIX_SOCKETS }, () => {
  it("rejects a pending call when the host drops it, and reconnects", LIMIT, async () => {
    const dir = privateDir();
    let answering = false;
    const host = await fakeHost({
      dir,
      pid: 121,
      respond: (request) => (answering ? ok("again")(request) : undefined),
    });
    const h = start(dir);
    const requested = once(host.events, "request");
    const call = h.bridge.call("tabs_list", {});
    await requested;
    host.dropAll();
    await rejectsWith(call, HOST_CLOSED);
    assert.deepEqual(h.logs[1], {
      message: "lost the native host",
      detail: "the host closed the connection",
    });
    answering = true;
    assert.equal(await h.bridge.call("tabs_list", {}), "again");
    host.send({ type: "response", id: "r1", ok: true, result: null });
    await until(() => h.logs.length === 4);
    assert.deepEqual(h.logs[3], { message: "ignored a response with an unknown id", detail: "r1" });
    assert.equal(host.connections, 2);
    assert.equal(host.hellos.length, 2);
    assert.deepEqual(
      host.requests.map((request) => [field(request, "id"), field(request, "session")]),
      [
        ["r1", SESSION],
        ["r2", SESSION],
      ],
    );
  });

  it("rejects a pending call on close() and closes the socket quietly", LIMIT, async () => {
    const dir = privateDir();
    const host = await fakeHost({ dir, pid: 122, respond: silence });
    const h = start(dir);
    const requested = once(host.events, "request");
    const call = h.bridge.call("tabs_list", {});
    await requested;
    const closed = once(host.events, "close");
    h.bridge.close();
    // A write to the closed peer fails on the fake host's side without breaking it.
    host.send({ type: "response", id: "r1", ok: true, result: null });
    await rejectsWith(call, CLOSING);
    await closed;
    h.bridge.close();
    // Nothing to wait for: the bridge's own close event comes later and must log nothing.
    await delay(50);
    assert.deepEqual(
      h.logs.map((line) => line.message),
      ["connected to the native host"],
    );
  });

  it("sends nothing for a call made just before close()", LIMIT, async () => {
    const dir = privateDir();
    const host = await fakeHost({ dir, pid: 123, respond: ok("first") });
    const h = start(dir);
    assert.equal(await h.bridge.call("tabs_list", {}), "first");
    const call = h.bridge.call("tabs_list", {});
    h.bridge.close();
    await rejectsWith(call, CLOSING);
    assert.equal(host.requests.length, 1);
  });

  it("rejects a call after close() without reading the directory", LIMIT, async () => {
    const dir = privateDir();
    chmodSync(dir, 0o755);
    const h = start(dir);
    h.bridge.close();
    await rejectsWith(h.bridge.call("tabs_list", {}), CLOSING);
  });
});

describe("Bridge, the named-pipe kind", () => {
  it("connects to the newest host file whose host proves itself", LIMIT, async () => {
    const dir = privateDir();
    const older = await fakeHost(pipeHost(dir, LIVE_PIDS[0], ok("older")));
    const newer = await fakeHost(pipeHost(dir, LIVE_PIDS[1], ok("newer")));
    age(String(older.hostFile), 100);
    const h = startPipe(dir);
    assert.equal(await h.bridge.call("tabs_list", {}), "newer");
    assert.equal(older.connections, 0);
    assert.equal(newer.connections, 1);
    assert.equal(newer.hellos.length, 1);
    assert.deepEqual(h.logs, [
      {
        message: "connected to the native host",
        detail: { path: newer.hostFile, version: SERVER_VERSION, protocol: PROTOCOL_VERSION },
      },
    ]);
  });

  it("skips a host that cannot prove its key, having sent it only a nonce", LIMIT, async () => {
    const dir = privateDir();
    const live = await fakeHost(pipeHost(dir, LIVE_PIDS[0], ok("live")));
    age(String(live.hostFile), 100);
    const wrong = await fakeHost({
      ...pipeHost(dir, LIVE_PIDS[1], ok("wrong")),
      pipe: { endpoint, wrongKey: true },
    });
    const h = startPipe(dir);
    assert.equal(await h.bridge.call("tabs_list", {}), "live");
    assert.equal(wrong.connections, 0);
    // The bridge closed after the host's answer: it never sent its own proof.
    await until(() => wrong.refusals.length > 0);
    assert.deepEqual(wrong.refusals, [["refused a connection: closed during the handshake"]]);
    assert.deepEqual(h.logs[0], {
      message: "skipped a host file",
      detail: {
        path: wrong.hostFile,
        error: `The Foxleash native host at ${wrong.path} did not authenticate.`,
      },
    });
  });

  it("skips host files that cannot be read and those of dead processes", LIMIT, async () => {
    const dir = privateDir();
    const live = await fakeHost(pipeHost(dir, LIVE_PIDS[0], ok("live")));
    age(String(live.hostFile), 100);
    writeFileSync(path.join(dir, `${BAD_PID}.json`), "{");
    // A pipe someone serves, named by the newest host file, whose pid no process holds.
    const squatter = await rawPipePeer(dir, DEAD_PID, () => {});
    const stale = path.join(dir, `${DEAD_PID}.json`);
    const h = startPipe(dir);
    assert.equal(await h.bridge.call("tabs_list", {}), "live");
    assert.equal(live.connections, 1);
    assert.equal(squatter.connections(), 0);
    assert.deepEqual(h.logs.slice(0, 2), [
      {
        message: "skipped a host file",
        detail: { path: path.join(dir, `${BAD_PID}.json`), error: "is not JSON" },
      },
      { message: "skipped a host file", detail: { path: stale, error: `no process ${DEAD_PID}` } },
    ]);
  });

  it("finds no host in an empty or missing folder", LIMIT, async () => {
    await rejectsWith(startPipe(privateDir()).bridge.call("tabs_list", {}), NO_HOST);
    await rejectsWith(startPipe(path.join(root, "missing")).bridge.call("tabs_list", {}), NO_HOST);
  });

  it("refuses a runtime folder that is a link", LIMIT, async () => {
    const dir = path.join(root, `link-${counter}`);
    symlinkSync(privateDir(), dir, process.platform === "win32" ? "junction" : "dir");
    await rejectsWith(
      startPipe(dir).bridge.call("tabs_list", {}),
      `The Foxleash runtime folder ${dir} is a link, not a folder; remove it and try again.`,
    );
  });

  it("sends only its nonce until the host has proved itself", LIMIT, async () => {
    const dir = privateDir();
    const frames: unknown[] = [];
    const peer = await rawPipePeer(dir, LIVE_PIDS[0], (socket, value) => {
      frames.push(value);
      if (frames.length === 1) {
        socket.end();
      }
    });
    await rejectsWith(startPipe(dir).bridge.call("tabs_list", {}), NO_HOST);
    assert.equal(frames.length, 1);
    assert.equal(field(frames[0], "type"), "auth_nonce");
    assert.match(String(field(frames[0], "nonce")), /^[0-9a-f]{64}$/);
    assert.equal(peer.connections(), 1);
  });

  it("gives up on a host that answers the nonce with something else", LIMIT, async () => {
    const dir = privateDir();
    const peer = await rawPipePeer(dir, LIVE_PIDS[0], (socket) => writeFrame(socket, welcome()));
    const error = await caught(
      connectToHost(peer.path, { version: VERSION, log: () => {}, auth: peer.secret }),
    );
    assertBridgeError(error, `The Foxleash native host at ${peer.path} did not authenticate.`);
  });

  it("gives up on an oversize answer from its header alone", LIMIT, async () => {
    const dir = privateDir();
    const peer = await rawPipePeer(dir, LIVE_PIDS[0], (socket) =>
      socket.write(header(AUTH_FRAME_LIMIT + 1)),
    );
    const error = await caught(
      connectToHost(peer.path, { version: VERSION, log: () => {}, auth: peer.secret }),
    );
    assertBridgeError(error, `The Foxleash native host at ${peer.path} did not authenticate.`);
  });

  it("times the handshake and the welcome with one timer", LIMIT, async () => {
    const dir = privateDir();
    const peer = await rawPipePeer(dir, LIVE_PIDS[0], () => {});
    const error = await caught(
      connectToHost(peer.path, {
        version: VERSION,
        log: () => {},
        auth: peer.secret,
        handshakeTimeoutMs: SHORT_HANDSHAKE_MS,
      }),
    );
    assertBridgeError(
      error,
      `The Foxleash native host at ${peer.path} did not answer within ${SHORT_HANDSHAKE_MS} ms.`,
    );
  });

  it("reads a welcome that arrives in the same write as the host's proof", LIMIT, async () => {
    const dir = privateDir();
    const hostNonce = "ab".repeat(32);
    let secret: AuthSecret = { key: Buffer.alloc(0), pipe: "" };
    const peer = await rawPipePeer(dir, LIVE_PIDS[0], (socket, value) => {
      if (field(value, "type") !== "auth_nonce") {
        return;
      }
      const answer = {
        type: "auth_host",
        nonce: hostNonce,
        proof: proof(secret, "host", String(field(value, "nonce")), hostNonce),
      };
      socket.write(
        Buffer.concat([
          encodeFrame(JSON.stringify(answer)),
          encodeFrame(JSON.stringify(welcome())),
        ]),
      );
    });
    secret = peer.secret;
    const connection = await connectToHost(peer.path, {
      version: VERSION,
      log: () => {},
      auth: peer.secret,
    });
    assert.deepEqual(connection.welcome, welcome());
    connection.socket.destroy();
  });
});

describe("Bridge, requests over the named-pipe kind", () => {
  it("resolves a result and rejects with the extension's error", LIMIT, async () => {
    const dir = privateDir();
    await fakeHost(
      pipeHost(dir, LIVE_PIDS[0], (request) =>
        field(request, "method") === "tabs_list"
          ? { type: "response", id: field(request, "id"), ok: true, result: { tabs: [] } }
          : {
              type: "response",
              id: field(request, "id"),
              ok: false,
              error: { code: "no_tab", message: "No such tab." },
            },
      ),
    );
    const h = startPipe(dir);
    assert.deepEqual(await h.bridge.call("tabs_list", {}), { tabs: [] });
    const error = await caught(h.bridge.call("tab_close", { tabId: 1 }));
    assert.ok(error instanceof HostError);
    assert.equal(error.code, "no_tab");
    assert.equal(error.message, "No such tab.");
  });

  it("refuses a request over 1 MB before it sends it", LIMIT, async () => {
    const dir = privateDir();
    const host = await fakeHost(pipeHost(dir, LIVE_PIDS[0], ok("x")));
    const h = startPipe(dir);
    const error = await caught(
      h.bridge.call("navigate", {
        tabId: 1,
        url: `https://a.example/${"a".repeat(NATIVE_MESSAGE_LIMIT)}`,
      }),
    );
    assert.ok(error instanceof BridgeError);
    assert.match(
      error.message,
      /^The request is \d+ bytes; Firefox accepts at most 1 MB per message\.$/,
    );
    assert.deepEqual(host.requests, []);
  });

  it(
    "times out a request the host leaves unanswered, and ignores what it cannot use",
    LIMIT,
    async () => {
      const dir = privateDir();
      const host = await fakeHost(pipeHost(dir, LIVE_PIDS[0], silence));
      const h = startPipe(dir, SHORT_REQUEST_MS);
      const pending = h.bridge.call("tabs_list", {});
      await until(() => host.requests.length === 1);
      host.send(welcomeOfHost());
      host.send({ type: "response", id: "r99", ok: true, result: null });
      host.send({ type: "response" });
      await rejectsWith(pending, TIMEOUT);
      assert.deepEqual(
        h.logs.slice(1).map((line) => line.message),
        [
          "ignored a message",
          "ignored a response with an unknown id",
          "ignored a malformed message from the native host",
        ],
      );
    },
  );

  it("rejects what is pending when the host goes away, then finds it again", LIMIT, async () => {
    const dir = privateDir();
    const host = await fakeHost(pipeHost(dir, LIVE_PIDS[0], silence));
    const h = startPipe(dir);
    const pending = h.bridge.call("tabs_list", {});
    await until(() => host.requests.length === 1);
    host.dropAll();
    await rejectsWith(pending, HOST_CLOSED);
    assert.equal(h.logs.at(-1)?.message, "lost the native host");
    const again = h.bridge.call("tabs_list", {});
    await until(() => host.requests.length === 2);
    host.send({ type: "response", id: field(host.requests[1], "id"), ok: true, result: "again" });
    assert.equal(await again, "again");
    assert.equal(host.connections, 2);
  });

  it("rejects what is pending, and every later call, once closed", LIMIT, async () => {
    const dir = privateDir();
    const host = await fakeHost(pipeHost(dir, LIVE_PIDS[0], silence));
    const h = startPipe(dir);
    const pending = h.bridge.call("tabs_list", {});
    await until(() => host.requests.length === 1);
    h.bridge.close();
    await rejectsWith(pending, CLOSING);
    await rejectsWith(h.bridge.call("tabs_list", {}), CLOSING);
  });
});

function pipeHost(
  dir: string,
  pid: number,
  respond: (request: unknown) => unknown,
): FakeHostOptions {
  return { dir, pid, respond, pipe: { endpoint } };
}

function startPipe(dir: string, requestTimeoutMs = REQUEST_MS): Harness {
  const logs: LogLine[] = [];
  const bridge = new Bridge({
    pipe: { dir, endpoint },
    version: VERSION,
    session: SESSION,
    log: (message, detail) => logs.push({ message, detail }),
    handshakeTimeoutMs: HANDSHAKE_MS,
    requestTimeoutMs,
  });
  bridges.push(bridge);
  return { bridge, logs };
}

/** A pipe server with a host file and key that answers frames as `onFrame` says, no handshake. */
async function rawPipePeer(
  dir: string,
  pid: number,
  onFrame: (socket: net.Socket, value: unknown) => void,
): Promise<{ path: string; secret: { key: Buffer; pipe: string }; connections(): number }> {
  const name = newPipeName();
  const key = randomBytes(32);
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    const reader = createFrameReader(FRAME_LIMIT);
    peerSockets.push(socket);
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      for (const event of reader.push(chunk)) {
        assert.ok(event.ok);
        onFrame(socket, event.value);
      }
    });
  });
  servers.push(server);
  const where = endpoint(name);
  await new Promise<void>((resolve) => server.listen(where, resolve));
  writeHostFile(dir, pid, name, key);
  return { path: where, secret: { key, pipe: name }, connections: () => connections };
}

function start(socketDir: string, options: StartOptions = {}): Harness {
  const logs: LogLine[] = [];
  const bridge = new Bridge({
    socketDir,
    uid,
    version: VERSION,
    session: SESSION,
    log: (message, detail) => {
      const line = { message, detail };
      logs.push(line);
      options.onLog?.(line);
    },
    handshakeTimeoutMs: options.handshakeTimeoutMs ?? HANDSHAKE_MS,
    requestTimeoutMs: options.requestTimeoutMs ?? REQUEST_MS,
  });
  bridges.push(bridge);
  return { bridge, logs };
}

function privateDir(): string {
  counter += 1;
  const dir = path.join(root, `d${counter}`);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function fakeHost(options: FakeHostOptions): Promise<FakeHost> {
  const host = await startFakeHost(options);
  hosts.push(host);
  return host;
}

function ok(result: unknown): (request: unknown) => unknown {
  return (request) => ({ type: "response", id: field(request, "id"), ok: true, result });
}

function silence(): undefined {
  return undefined;
}

function field(value: unknown, key: string): unknown {
  assert.ok(typeof value === "object" && value !== null);
  return Object.hasOwn(value, key) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

// As the real host sends it, with the extension's status.
function welcome(): Record<string, unknown> {
  return {
    type: "welcome",
    protocol: PROTOCOL_VERSION,
    version: SERVER_VERSION,
    extension: { connected: false },
  };
}

function welcomeOfHost(): Record<string, unknown> {
  return { type: "welcome", protocol: PROTOCOL_VERSION, version: SERVER_VERSION };
}

function writeFrame(socket: net.Socket, value: unknown): void {
  socket.write(encodeFrame(JSON.stringify(value)));
}

function header(length: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(length, 0);
  return bytes;
}

function skipped(socketPath: string, ending: string): LogLine {
  return {
    message: "skipped a socket",
    detail: { path: socketPath, error: `The Foxleash native host at ${socketPath} ${ending}.` },
  };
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

async function rawPeer(
  dir: string,
  pid: number,
  onFrame: OnFrame,
  onConnection: (socket: net.Socket) => void = () => {},
): Promise<Peer> {
  const events = new EventEmitter();
  const sockets: net.Socket[] = [];
  const server = net.createServer((socket) => {
    const reader = createFrameReader(FRAME_LIMIT);
    let index = 0;
    sockets.push(socket);
    peerSockets.push(socket);
    socket.on("error", () => {});
    socket.on("close", () => events.emit("close"));
    socket.on("data", (chunk: Buffer) => {
      for (const event of reader.push(chunk)) {
        assert.ok(event.ok);
        onFrame(socket, event.value, index);
        index += 1;
      }
    });
    onConnection(socket);
  });
  servers.push(server);
  const peerPath = path.join(dir, `${pid}.sock`);
  await new Promise<void>((resolve) => server.listen(peerPath, resolve));
  return { path: peerPath, events, sockets };
}

async function rejectsWith(promise: Promise<unknown>, message: string): Promise<void> {
  assertBridgeError(await caught(promise), message);
}

function assertBridgeError(error: unknown, message: string): void {
  assert.ok(error instanceof BridgeError, `not a BridgeError: ${String(error)}`);
  assert.equal(error.name, "BridgeError");
  assert.equal(error.message, message);
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  assert.fail("the call did not reject");
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 1000;
  while (!condition()) {
    assert.ok(performance.now() < deadline, "condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function currentUid(): number {
  if (process.platform === "win32") {
    return -1;
  }
  const getuid = process.getuid;
  assert.ok(getuid !== undefined, "process.getuid is unavailable");
  return getuid();
}
