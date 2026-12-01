import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type net from "node:net";
import {
  type AuthHostMessage,
  type AuthMcpMessage,
  type AuthMessage,
  type AuthNonceMessage,
  parseAuthMessage,
} from "@foxleash/protocol";
import { createFrameReader, encodeFrame } from "./framing.ts";
import type { Log } from "./log.ts";

/** The key of one host and the pipe name its proofs are bound to. */
export interface AuthSecret {
  key: Buffer;
  pipe: string;
}

export type McpAuthStep =
  | { kind: "more" }
  | { kind: "fail"; reason: string }
  | { kind: "ok"; reply: Buffer; rest: Buffer };

export interface McpAuth {
  /** The `auth_nonce` frame, the only thing sent before the host has proved itself. */
  first: Buffer;
  push(chunk: Buffer): McpAuthStep;
}

export interface AuthGateOptions extends AuthSecret {
  log: Log;
  timeoutMs?: number;
  /** Connections still in the handshake at once; the oldest is dropped for a new one. */
  cap?: number;
  /** Refusals inside one window after the first are logged as one count. */
  windowMs?: number;
}

export interface AuthGate {
  admit(socket: net.Socket, onAuthenticated: (rest: Buffer) => void): void;
  close(): void;
}

type Taken =
  | { kind: "more" }
  | { kind: "refused"; reason: string }
  | { kind: "frame"; value: unknown; rest: Buffer };

interface PendingPeer {
  socket: net.Socket;
  buffer: Buffer;
  mcpNonce: string | undefined;
  hostNonce: string | undefined;
  timer: NodeJS.Timeout;
  onData(chunk: Buffer): void;
  onError(error: NodeJS.ErrnoException): void;
  onClose(): void;
}

/** A frame in the handshake holds at most this many bytes: far more than any of the three. */
export const AUTH_FRAME_LIMIT = 1024;
const HEADER_SIZE = 4;
const NONCE_BYTES = 32;
const HEX_32 = /^[0-9a-f]{64}$/;

/** The MCP side: sends a nonce, checks the host's proof, then proves itself. */
export function createMcpAuth(secret: AuthSecret): McpAuth {
  const mcpNonce = randomBytes(NONCE_BYTES).toString("hex");
  let buffer = Buffer.alloc(0);
  const nonce: AuthNonceMessage = { type: "auth_nonce", nonce: mcpNonce };
  return { first: frameOf(nonce), push };

  function push(chunk: Buffer): McpAuthStep {
    buffer = Buffer.concat([buffer, chunk]);
    const taken = takeFrame(buffer);
    if (taken.kind === "more") {
      return taken;
    }
    if (taken.kind === "refused") {
      return { kind: "fail", reason: taken.reason };
    }
    const message = authMessageOf(taken.value);
    if (message?.type !== "auth_host") {
      return { kind: "fail", reason: "the host did not answer with its proof" };
    }
    const expected = proof(secret, "host", mcpNonce, message.nonce);
    if (!proofMatches(expected, message.proof)) {
      return { kind: "fail", reason: "the host's proof does not match" };
    }
    const reply: AuthMcpMessage = {
      type: "auth_mcp",
      proof: proof(secret, "mcp", mcpNonce, message.nonce),
    };
    return { kind: "ok", reply: frameOf(reply), rest: taken.rest };
  }
}

/**
 * The host side: writes nothing before a valid `auth_nonce`, answers it with its proof, and
 * hands the socket on only after a matching `auth_mcp`. Anything else ends the connection
 * without an answer.
 */
export function createAuthGate(options: AuthGateOptions): AuthGate {
  const { log } = options;
  const timeoutMs = options.timeoutMs ?? 2_000;
  const cap = options.cap ?? 16;
  const windowMs = options.windowMs ?? 60_000;
  // In arrival order, so the first entry is the oldest.
  const pending = new Map<net.Socket, PendingPeer>();
  let windowTimer: NodeJS.Timeout | undefined;
  let refusedInWindow = 0;
  let closed = false;

  return { admit, close };

  function admit(socket: net.Socket, onAuthenticated: (rest: Buffer) => void): void {
    if (closed) {
      socket.destroy();
      return;
    }
    // Dropping the oldest, not the newest: holding the cap with idle connections then needs
    // more new connections than a local handshake takes milliseconds. One that has sent its
    // nonce goes last, so a peer that cannot write cannot push out a handshake under way.
    const dropped = pending.size >= cap ? oldestToDrop() : undefined;
    if (dropped !== undefined) {
      refuse(dropped, "too many connections in the handshake");
    }
    const peer: PendingPeer = {
      socket,
      buffer: Buffer.alloc(0),
      mcpNonce: undefined,
      hostNonce: undefined,
      timer: setTimeout(() => refuse(peer, `no handshake within ${timeoutMs} ms`), timeoutMs),
      onData: (chunk) => onData(peer, chunk, onAuthenticated),
      onError: (error) => refuse(peer, `socket error ${error.code ?? "UNKNOWN"}`),
      onClose: () => refuse(peer, "closed during the handshake"),
    };
    peer.timer.unref();
    pending.set(socket, peer);
    socket.on("data", peer.onData);
    socket.on("error", peer.onError);
    socket.on("close", peer.onClose);
  }

  function oldestToDrop(): PendingPeer | undefined {
    let oldest: PendingPeer | undefined;
    for (const peer of pending.values()) {
      if (peer.mcpNonce === undefined) {
        return peer;
      }
      oldest ??= peer;
    }
    return oldest;
  }

  function onData(peer: PendingPeer, chunk: Buffer, onAuthenticated: (rest: Buffer) => void): void {
    peer.buffer = Buffer.concat([peer.buffer, chunk]);
    for (;;) {
      const taken = takeFrame(peer.buffer);
      if (taken.kind === "more") {
        return;
      }
      if (taken.kind === "refused") {
        refuse(peer, taken.reason);
        return;
      }
      peer.buffer = taken.rest;
      const message = authMessageOf(taken.value);
      if (peer.mcpNonce === undefined || peer.hostNonce === undefined) {
        if (message?.type !== "auth_nonce") {
          refuse(peer, "did not start with a nonce");
          return;
        }
        answerNonce(peer, message.nonce);
        continue;
      }
      if (message?.type !== "auth_mcp") {
        refuse(peer, "did not answer with its proof");
        return;
      }
      if (!proofMatches(proof(options, "mcp", peer.mcpNonce, peer.hostNonce), message.proof)) {
        refuse(peer, "the proof does not match");
        return;
      }
      release(peer);
      onAuthenticated(taken.rest);
      return;
    }
  }

  function answerNonce(peer: PendingPeer, mcpNonce: string): void {
    const hostNonce = randomBytes(NONCE_BYTES).toString("hex");
    peer.mcpNonce = mcpNonce;
    peer.hostNonce = hostNonce;
    const answer: AuthHostMessage = {
      type: "auth_host",
      nonce: hostNonce,
      proof: proof(options, "host", mcpNonce, hostNonce),
    };
    peer.socket.write(frameOf(answer));
  }

  function refuse(peer: PendingPeer, reason: string): void {
    drop(peer);
    if (windowTimer === undefined) {
      log(`refused a connection: ${reason}`);
      windowTimer = setTimeout(endWindow, windowMs).unref();
    } else {
      refusedInWindow += 1;
    }
  }

  function endWindow(): void {
    windowTimer = undefined;
    if (refusedInWindow > 0) {
      log("refused more connections", { count: refusedInWindow });
    }
    refusedInWindow = 0;
  }

  /** Takes the peer out of the gate: no timer, no listener of the gate's stays. */
  function release(peer: PendingPeer): void {
    clearTimeout(peer.timer);
    pending.delete(peer.socket);
    peer.socket.off("data", peer.onData);
    peer.socket.off("error", peer.onError);
    peer.socket.off("close", peer.onClose);
  }

  function drop(peer: PendingPeer): void {
    release(peer);
    // A late EPIPE on the auth_host answer must not be an uncaught error.
    peer.socket.on("error", ignore);
    peer.socket.destroy();
  }

  function close(): void {
    closed = true;
    if (pending.size > 0) {
      log("closed connections still in the handshake", { count: pending.size });
    }
    for (const peer of [...pending.values()]) {
      drop(peer);
    }
    clearTimeout(windowTimer);
    endWindow();
  }
}

/**
 * Takes one frame off the front of `buffer`. A length over AUTH_FRAME_LIMIT is refused from its
 * header alone, so a peer cannot make the reader wait for, or buffer, a large body.
 */
export function takeFrame(buffer: Buffer): Taken {
  if (buffer.length < HEADER_SIZE) {
    return { kind: "more" };
  }
  const length = buffer.readUInt32LE(0);
  if (length > AUTH_FRAME_LIMIT) {
    return {
      kind: "refused",
      reason: `frame of ${length} bytes exceeds the limit of ${AUTH_FRAME_LIMIT}`,
    };
  }
  const end = HEADER_SIZE + length;
  if (buffer.length < end) {
    return { kind: "more" };
  }
  const [event] = createFrameReader(AUTH_FRAME_LIMIT).push(buffer.subarray(0, end));
  if (event === undefined || !event.ok) {
    return { kind: "refused", reason: "invalid JSON" };
  }
  return { kind: "frame", value: event.value, rest: buffer.subarray(end) };
}

function authMessageOf(value: unknown): AuthMessage | undefined {
  const parsed = parseAuthMessage(value);
  return parsed.ok ? parsed.message : undefined;
}

/**
 * HMAC-SHA256 under the host's key over the role, both nonces and the pipe name. The roles
 * differ, so a proof cannot be sent back as the other side's; `|` occurs in neither a
 * validated nonce nor a validated pipe name, so the parts cannot be shifted.
 */
export function proof(
  secret: AuthSecret,
  role: "host" | "mcp",
  mcpNonce: string,
  hostNonce: string,
): string {
  return createHmac("sha256", secret.key)
    .update(`${role}|${mcpNonce}|${hostNonce}|${secret.pipe}`, "utf8")
    .digest("hex");
}

/** In constant time, after both are checked to be 64 lowercase hex digits. */
export function proofMatches(expected: string, given: string): boolean {
  if (!HEX_32.test(expected) || !HEX_32.test(given)) {
    return false;
  }
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(given, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function frameOf(message: AuthMessage): Buffer {
  return encodeFrame(JSON.stringify(message));
}

function ignore(): void {}
