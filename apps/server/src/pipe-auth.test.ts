import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createFrameReader, encodeFrame } from "./framing.ts";
import { newPipeName, windowsPipePath } from "./host-files.ts";
import {
  AUTH_FRAME_LIMIT,
  type AuthGate,
  type AuthGateOptions,
  type AuthSecret,
  createAuthGate,
  createMcpAuth,
  type McpAuthStep,
  proof,
  proofMatches,
  takeFrame,
} from "./pipe-auth.ts";
import { testEndpoint } from "./testing/fake-host.ts";
import { TEMP_ROOT } from "./testing/temp-root.ts";

interface GateServer {
  path: string;
  gate: AuthGate;
  lines: unknown[][];
  authenticated: { socket: net.Socket; rest: Buffer }[];
  /** The server's side of every connection, in arrival order. */
  admitted: net.Socket[];
}

interface Client {
  socket: net.Socket;
  received: Buffer[];
  closed: Promise<unknown>;
}

const root = mkdtempSync(path.join(TEMP_ROOT, "foxleash-test-"));
const endpoint = testEndpoint(root) ?? windowsPipePath;
const KEY = randomBytes(32);
const PIPE = newPipeName();
const SECRET: AuthSecret = { key: KEY, pipe: PIPE };
const NONCE_C = "0123456789abcdef".repeat(4);
const NONCE_S = "fedcba9876543210".repeat(4);
const HEX_64 = /^[0-9a-f]{64}$/;
const LIMIT = { timeout: 5000 };
const servers: net.Server[] = [];
const clients: net.Socket[] = [];
const gates: AuthGate[] = [];

after(async () => {
  // A broken gate can leave a connection open; it must fail the run, not hang it.
  setTimeout(() => process.exit(1), 5000).unref();
  for (const socket of clients) socket.destroy();
  for (const gate of gates) gate.close();
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  rmSync(root, { recursive: true, force: true });
});

describe("proof", () => {
  it("is HMAC-SHA256 under the key over the role, both nonces and the pipe name", () => {
    for (const role of ["host", "mcp"] as const) {
      const expected = createHmac("sha256", KEY)
        .update(`${role}|${NONCE_C}|${NONCE_S}|${PIPE}`)
        .digest("hex");
      assert.equal(proof(SECRET, role, NONCE_C, NONCE_S), expected);
    }
  });

  it("differs by role, nonce order, pipe name and key", () => {
    const base = proof(SECRET, "host", NONCE_C, NONCE_S);
    assert.notEqual(proof(SECRET, "mcp", NONCE_C, NONCE_S), base);
    assert.notEqual(proof(SECRET, "host", NONCE_S, NONCE_C), base);
    assert.notEqual(proof({ key: KEY, pipe: newPipeName() }, "host", NONCE_C, NONCE_S), base);
    assert.notEqual(proof({ key: randomBytes(32), pipe: PIPE }, "host", NONCE_C, NONCE_S), base);
  });
});

describe("proofMatches", () => {
  const good = proof(SECRET, "mcp", NONCE_C, NONCE_S);

  it("accepts the same proof", () => {
    assert.equal(proofMatches(good, `${good}`), true);
  });

  it("refuses another proof", () => {
    assert.equal(proofMatches(good, proof(SECRET, "host", NONCE_C, NONCE_S)), false);
    const flipped = `${good.slice(0, -1)}${good.endsWith("0") ? "1" : "0"}`;
    assert.equal(proofMatches(good, flipped), false);
  });

  it("refuses a proof that is not 64 lowercase hex digits, the same bytes included", () => {
    for (const given of [good.toUpperCase(), good.slice(2), `${good}00`, `${good.slice(1)}g`, ""]) {
      assert.equal(proofMatches(good, given), false, given);
    }
  });

  it("refuses when the expected value is not 64 lowercase hex digits", () => {
    assert.equal(proofMatches(good.toUpperCase(), good.toUpperCase()), false);
    assert.equal(proofMatches("", ""), false);
  });
});

describe("takeFrame", () => {
  it("waits for a whole header and a whole body", () => {
    const frame = encodeFrame('{"a":1}');
    for (let end = 0; end < frame.length; end += 1) {
      assert.deepEqual(takeFrame(frame.subarray(0, end)), { kind: "more" }, `${end} bytes`);
    }
  });

  it("takes one frame and returns the bytes after it", () => {
    const rest = encodeFrame('{"b":2}');
    const taken = takeFrame(Buffer.concat([encodeFrame('{"a":1}'), rest]));
    assert.equal(taken.kind, "frame");
    assert.ok(taken.kind === "frame");
    assert.deepEqual(taken.value, { a: 1 });
    assert.deepEqual(taken.rest, rest);
  });

  it("refuses a length over the limit from the header alone", () => {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(AUTH_FRAME_LIMIT + 1);
    assert.deepEqual(takeFrame(header), {
      kind: "refused",
      reason: "frame of 1025 bytes exceeds the limit of 1024",
    });
    header.writeUInt32LE(0xffffffff);
    assert.equal(takeFrame(header).kind, "refused");
  });

  it("takes a frame of exactly the limit", () => {
    const json = JSON.stringify("x".repeat(AUTH_FRAME_LIMIT - 2));
    assert.equal(Buffer.byteLength(json), AUTH_FRAME_LIMIT);
    assert.equal(AUTH_FRAME_LIMIT, 1024);
    const taken = takeFrame(encodeFrame(json));
    assert.equal(taken.kind, "frame");
  });

  it("refuses a frame that is not JSON, an empty one included", () => {
    assert.deepEqual(takeFrame(encodeFrame("{")), { kind: "refused", reason: "invalid JSON" });
    assert.deepEqual(takeFrame(Buffer.alloc(4)), { kind: "refused", reason: "invalid JSON" });
  });
});

describe("createMcpAuth", () => {
  it("sends a fresh nonce first", () => {
    const first = nonceOf(createMcpAuth(SECRET).first);
    const second = nonceOf(createMcpAuth(SECRET).first);
    assert.match(first, HEX_64);
    assert.notEqual(first, second);
  });

  it("checks the host's proof, then proves itself with the same nonces", () => {
    const auth = createMcpAuth(SECRET);
    const nonce = nonceOf(auth.first);
    const step = auth.push(hostAnswer(SECRET, nonce));
    assert.equal(step.kind, "ok");
    assert.ok(step.kind === "ok");
    assert.deepEqual(frameValue(step.reply), {
      type: "auth_mcp",
      proof: proof(SECRET, "mcp", nonce, NONCE_S),
    });
    assert.equal(step.rest.length, 0);
  });

  it("reads the host's answer split at every byte, and keeps what follows it", () => {
    const after = encodeFrame('{"type":"welcome"}');
    for (let cut = 1; cut < 140; cut += 1) {
      const auth = createMcpAuth(SECRET);
      const bytes = Buffer.concat([hostAnswer(SECRET, nonceOf(auth.first)), after]);
      const steps = [auth.push(bytes.subarray(0, cut)), auth.push(bytes.subarray(cut))];
      const last = steps.at(-1);
      assert.equal(last?.kind, "ok", `cut at ${cut}`);
      assert.ok(last?.kind === "ok");
      const answerLength = bytes.length - after.length;
      if (cut < answerLength) {
        assert.deepEqual(steps[0], { kind: "more" }, `cut at ${cut}`);
        assert.deepEqual(last.rest, after, `cut at ${cut}`);
      }
    }
  });

  it("fails on a proof made with another key or for another pipe", () => {
    for (const secret of [
      { key: randomBytes(32), pipe: PIPE },
      { key: KEY, pipe: newPipeName() },
    ]) {
      const auth = createMcpAuth(SECRET);
      assert.deepEqual(auth.push(hostAnswer(secret, nonceOf(auth.first))), {
        kind: "fail",
        reason: "the host's proof does not match",
      });
    }
  });

  it("fails on a proof for another nonce", () => {
    const auth = createMcpAuth(SECRET);
    assert.deepEqual(auth.push(hostAnswer(SECRET, NONCE_C)), {
      kind: "fail",
      reason: "the host's proof does not match",
    });
  });

  it("fails on any other message, a malformed one or an oversize one", () => {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(AUTH_FRAME_LIMIT + 1);
    const cases: [Buffer, McpAuthStep][] = [
      [frame({ type: "welcome", protocol: 1, version: "1.0.0" }), notProof()],
      [frame({ type: "auth_host", nonce: NONCE_S }), notProof()],
      [frame({ type: "auth_nonce", nonce: NONCE_S }), notProof()],
      [encodeFrame("{"), { kind: "fail", reason: "invalid JSON" }],
      [header, { kind: "fail", reason: "frame of 1025 bytes exceeds the limit of 1024" }],
    ];
    for (const [bytes, expected] of cases) {
      assert.deepEqual(createMcpAuth(SECRET).push(bytes), expected);
    }
  });
});

describe("createAuthGate over a real connection", () => {
  it("hands on the socket and the hello sent with the proof", LIMIT, async () => {
    const server = await gateServer({ timeoutMs: 200 });
    const client = await connect(server.path);
    const auth = createMcpAuth(SECRET);
    client.socket.write(auth.first);
    const answer = await nextData(client);
    const step = auth.push(answer);
    assert.ok(step.kind === "ok", JSON.stringify(step));
    const hello = encodeFrame('{"type":"hello"}');
    client.socket.write(Buffer.concat([step.reply, hello]));
    await until(() => server.authenticated.length === 1);
    assert.deepEqual(server.authenticated[0]?.rest, hello);
    // Past the handshake's deadline, and an error the gate no longer listens for.
    await sleep(300);
    server.admitted[0]?.emit("error", Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    assert.equal(client.socket.destroyed, false);
    assert.deepEqual(server.lines, []);
  });

  it("answers the nonce with a fresh host nonce and its proof", LIMIT, async () => {
    const server = await gateServer();
    const client = await connect(server.path);
    client.socket.write(frame({ type: "auth_nonce", nonce: NONCE_C }));
    const answer = frameValue(await nextData(client));
    assert.ok(isRecord(answer));
    assert.equal(answer.type, "auth_host");
    assert.equal(typeof answer.nonce, "string");
    assert.match(String(answer.nonce), HEX_64);
    assert.equal(answer.proof, proof(SECRET, "host", NONCE_C, String(answer.nonce)));
  });

  it("takes the handshake split into single bytes", LIMIT, async () => {
    const server = await gateServer();
    const client = await connect(server.path);
    const auth = createMcpAuth(SECRET);
    for (const byte of auth.first) {
      client.socket.write(Buffer.from([byte]));
      await sleep(1);
    }
    const step = auth.push(await nextData(client));
    assert.ok(step.kind === "ok");
    for (const byte of step.reply) {
      client.socket.write(Buffer.from([byte]));
    }
    await until(() => server.authenticated.length === 1);
    assert.equal(server.authenticated[0]?.rest.length, 0);
  });

  const refused: [string, (client: Client) => Buffer, string][] = [
    [
      "a hello before the handshake",
      () => frame({ type: "hello", role: "mcp", protocol: 1, version: "1.0.0" }),
      "did not start with a nonce",
    ],
    [
      "the MCP server's proof first",
      () => frame({ type: "auth_mcp", proof: NONCE_C }),
      "did not start with a nonce",
    ],
    [
      "a nonce with an extra field",
      () => frame({ type: "auth_nonce", nonce: NONCE_C, pipe: PIPE }),
      "did not start with a nonce",
    ],
    ["a frame that is not JSON", () => encodeFrame("{nonce"), "invalid JSON"],
    [
      "an oversize frame header",
      () => Buffer.from([0x01, 0x04, 0x00, 0x00]),
      "frame of 1025 bytes exceeds the limit of 1024",
    ],
  ];
  for (const [name, bytes, reason] of refused) {
    it(`drops ${name} without writing anything`, LIMIT, async () => {
      const server = await gateServer();
      const client = await connect(server.path);
      client.socket.write(bytes(client));
      await client.closed;
      assert.deepEqual(client.received, []);
      assert.deepEqual(server.lines, [[`refused a connection: ${reason}`]]);
      assert.deepEqual(server.authenticated, []);
    });
  }

  it("drops a wrong proof from the MCP side without another word", LIMIT, async () => {
    const server = await gateServer();
    const client = await connect(server.path);
    const auth = createMcpAuth(SECRET);
    client.socket.write(auth.first);
    const answer = await nextData(client);
    assert.equal(auth.push(answer).kind, "ok");
    client.socket.write(frame({ type: "auth_mcp", proof: NONCE_C }));
    client.socket.write(encodeFrame('{"type":"hello"}'));
    // Windows reports the hello written after the drop as a failed write.
    await client.closed.catch((error: unknown) => {
      assert.ok(error instanceof Error && "code" in error, String(error));
      assert.match(String(error.code), /^(EPIPE|ECONNRESET)$/);
    });
    // Nothing came after the host's own answer.
    assert.deepEqual(client.received, []);
    assert.deepEqual(server.lines, [["refused a connection: the proof does not match"]]);
    assert.deepEqual(server.authenticated, []);
  });

  it("drops a connection whose socket fails during the handshake", LIMIT, async () => {
    const server = await gateServer();
    const client = await connect(server.path);
    await until(() => server.admitted.length === 1);
    const socket = server.admitted[0];
    socket?.emit("error", Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    await client.closed;
    assert.deepEqual(server.lines, [["refused a connection: socket error ECONNRESET"]]);
    // An error that arrives after the drop must not be an uncaught one.
    assert.doesNotThrow(() => socket?.emit("error", new Error("late")));
  });

  it("drops a second nonce in place of the proof", LIMIT, async () => {
    const server = await gateServer();
    const client = await connect(server.path);
    const nonce = frame({ type: "auth_nonce", nonce: NONCE_C });
    client.socket.write(Buffer.concat([nonce, nonce]));
    await client.closed;
    assert.deepEqual(server.lines, [["refused a connection: did not answer with its proof"]]);
  });

  it("drops a proof made with another key", LIMIT, async () => {
    const server = await gateServer();
    const client = await connect(server.path);
    client.socket.write(frame({ type: "auth_nonce", nonce: NONCE_C }));
    const answer = frameValue(await nextData(client));
    assert.ok(isRecord(answer));
    const other = { key: randomBytes(32), pipe: PIPE };
    client.socket.write(
      frame({ type: "auth_mcp", proof: proof(other, "mcp", NONCE_C, String(answer.nonce)) }),
    );
    await client.closed;
    assert.deepEqual(server.lines, [["refused a connection: the proof does not match"]]);
  });

  it("closes a connection that sends nothing at its deadline", LIMIT, async () => {
    const server = await gateServer({ timeoutMs: 100 });
    const client = await connect(server.path);
    const start = Date.now();
    await client.closed;
    assert.ok(Date.now() - start >= 90, `closed after ${Date.now() - start} ms`);
    assert.deepEqual(client.received, []);
    assert.deepEqual(server.lines, [["refused a connection: no handshake within 100 ms"]]);
  });

  it("closes a connection that stops after its nonce at the same deadline", LIMIT, async () => {
    const server = await gateServer({ timeoutMs: 100 });
    const client = await connect(server.path);
    client.socket.write(frame({ type: "auth_nonce", nonce: NONCE_C }));
    await client.closed;
    assert.equal(client.received.length > 0, true);
    assert.deepEqual(server.lines, [["refused a connection: no handshake within 100 ms"]]);
  });

  it("gives a connection 2 s by default", { timeout: 6000 }, async () => {
    const server = await gateServer();
    const client = await connect(server.path);
    await sleep(1500);
    assert.equal(client.socket.destroyed, false);
    await client.closed;
    assert.deepEqual(server.lines, [["refused a connection: no handshake within 2000 ms"]]);
  });

  it(
    "keeps 16 connections in the handshake and drops the oldest for a new one",
    LIMIT,
    async () => {
      const server = await gateServer();
      const idle: Client[] = [];
      for (let index = 0; index < 16; index += 1) {
        idle.push(await connect(server.path));
      }
      await sleep(50);
      assert.equal(
        idle.some((client) => client.socket.destroyed),
        false,
      );
      idle.push(await connect(server.path));
      await idle[0]?.closed;
      await sleep(50);
      assert.deepEqual(
        idle.map((client) => client.socket.destroyed),
        [true, ...Array(16).fill(false)],
      );
      assert.deepEqual(server.lines, [
        ["refused a connection: too many connections in the handshake"],
      ]);
    },
  );

  it("drops a silent connection before one whose handshake is under way", LIMIT, async () => {
    const server = await gateServer();
    const client = await connect(server.path);
    const auth = createMcpAuth(SECRET);
    client.socket.write(auth.first);
    const answer = await nextData(client);
    const idle: Client[] = [];
    for (let index = 0; index < 16; index += 1) {
      idle.push(await connect(server.path));
    }
    await idle[0]?.closed;
    await sleep(50);
    assert.equal(client.socket.destroyed, false);
    assert.deepEqual(
      idle.map((peer) => peer.socket.destroyed),
      [true, ...Array(15).fill(false)],
    );
    const step = auth.push(answer);
    assert.ok(step.kind === "ok");
    client.socket.write(step.reply);
    await until(() => server.authenticated.length === 1);
  });

  it("drops the oldest when every connection has sent its nonce", LIMIT, async () => {
    const server = await gateServer();
    const started: Client[] = [];
    for (let index = 0; index < 16; index += 1) {
      const client = await connect(server.path);
      client.socket.write(createMcpAuth(SECRET).first);
      await nextData(client);
      started.push(client);
    }
    started.push(await connect(server.path));
    await started[0]?.closed;
    await sleep(50);
    assert.deepEqual(
      started.map((client) => client.socket.destroyed),
      [true, ...Array(16).fill(false)],
    );
  });

  it("lets the user's MCP server in past 16 idle connections", LIMIT, async () => {
    const server = await gateServer();
    for (let index = 0; index < 16; index += 1) {
      await connect(server.path);
    }
    const client = await connect(server.path);
    const auth = createMcpAuth(SECRET);
    client.socket.write(auth.first);
    const step = auth.push(await nextData(client));
    assert.ok(step.kind === "ok");
    client.socket.write(step.reply);
    await until(() => server.authenticated.length === 1);
  });

  it("logs the first refusal, then one count when the window ends", LIMIT, async () => {
    const server = await gateServer({ windowMs: 300 });
    for (let index = 0; index < 4; index += 1) {
      const client = await connect(server.path);
      client.socket.write(encodeFrame("{"));
      await client.closed;
    }
    assert.deepEqual(server.lines, [["refused a connection: invalid JSON"]]);
    await until(() => server.lines.length === 2);
    assert.deepEqual(server.lines[1], ["refused more connections", { count: 3 }]);
    const late = await connect(server.path);
    late.socket.write(frame({ type: "auth_mcp", proof: NONCE_C }));
    await late.closed;
    assert.deepEqual(server.lines[2], ["refused a connection: did not start with a nonce"]);
    for (let index = 0; index < 2; index += 1) {
      const client = await connect(server.path);
      client.socket.end();
      await client.closed;
    }
    await until(() => server.lines.length === 4);
    assert.deepEqual(server.lines[3], ["refused more connections", { count: 2 }]);
  });

  it("logs no count line for a window with one refusal", LIMIT, async () => {
    const server = await gateServer({ windowMs: 100 });
    const client = await connect(server.path);
    client.socket.end();
    await client.closed;
    await sleep(250);
    assert.deepEqual(server.lines, [["refused a connection: closed during the handshake"]]);
  });

  it("keeps counting for a minute by default", LIMIT, async () => {
    const server = await gateServer();
    for (let index = 0; index < 3; index += 1) {
      const client = await connect(server.path);
      client.socket.end();
      await client.closed;
    }
    await sleep(100);
    assert.equal(server.lines.length, 1);
    server.gate.close();
    assert.deepEqual(server.lines[1], ["refused more connections", { count: 2 }]);
  });

  it("drops the connections still in the handshake when it closes", LIMIT, async () => {
    const server = await gateServer();
    const first = await connect(server.path);
    const second = await connect(server.path);
    await sleep(50);
    server.gate.close();
    await Promise.all([first.closed, second.closed]);
    assert.deepEqual(server.lines, [["closed connections still in the handshake", { count: 2 }]]);
    const late = await connect(server.path);
    const started = performance.now();
    await late.closed;
    assert.ok(performance.now() - started < 1000, "a connection after close was kept");
    assert.deepEqual(late.received, []);
    await sleep(50);
    assert.equal(server.lines.length, 1);
  });

  it("logs nothing when it closes with no connection waiting", () => {
    const lines: unknown[][] = [];
    createAuthGate({ ...SECRET, log: (...line) => lines.push(line) }).close();
    assert.deepEqual(lines, []);
  });
});

async function gateServer(options: Partial<AuthGateOptions> = {}): Promise<GateServer> {
  const lines: unknown[][] = [];
  const authenticated: GateServer["authenticated"] = [];
  const admitted: net.Socket[] = [];
  const gate = createAuthGate({ ...SECRET, log: (...line) => lines.push(line), ...options });
  gates.push(gate);
  const server = net.createServer((socket) => {
    admitted.push(socket);
    gate.admit(socket, (rest) => {
      socket.on("error", () => {});
      authenticated.push({ socket, rest });
    });
  });
  servers.push(server);
  const where = endpoint(newPipeName());
  server.listen(where);
  await once(server, "listening");
  return { path: where, gate, lines, authenticated, admitted };
}

async function connect(where: string): Promise<Client> {
  const socket = net.connect(where);
  clients.push(socket);
  const received: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => received.push(chunk));
  socket.on("error", () => {});
  const closed = once(socket, "close");
  await once(socket, "connect");
  return { socket, received, closed };
}

async function nextData(client: Client): Promise<Buffer> {
  await until(() => client.received.length > 0);
  return Buffer.concat(client.received.splice(0));
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 2000;
  while (!condition()) {
    assert.ok(performance.now() < deadline, "condition not met in time");
    await sleep(5);
  }
}

function hostAnswer(secret: AuthSecret, mcpNonce: string): Buffer {
  return frame({
    type: "auth_host",
    nonce: NONCE_S,
    proof: proof(secret, "host", mcpNonce, NONCE_S),
  });
}

function notProof(): McpAuthStep {
  return { kind: "fail", reason: "the host did not answer with its proof" };
}

function frame(value: unknown): Buffer {
  return encodeFrame(JSON.stringify(value));
}

function frameValue(bytes: Buffer): unknown {
  const events = createFrameReader(AUTH_FRAME_LIMIT).push(bytes);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.ok(event?.ok);
  return event.value;
}

function nonceOf(first: Buffer): string {
  const value = frameValue(first);
  assert.ok(isRecord(value));
  assert.equal(value.type, "auth_nonce");
  assert.deepEqual(Object.keys(value), ["type", "nonce"]);
  return String(value.nonce);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
