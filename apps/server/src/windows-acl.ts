import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Run, runCommand, systemToolPath } from "./run-command.ts";

/**
 * Who may open a folder, by SID: `private` when every allow entry is the user, SYSTEM or
 * Administrators, `open` with the other trustees as SDDL names them, `unchecked` with why.
 */
export type AclCheck =
  | { status: "private" }
  | { status: "open"; trustees: string[] }
  | { status: "unchecked"; reason: string };

type Dacl = { kind: "null" } | { kind: "entries"; entries: AceFields[] };

interface AceFields {
  type: string;
  trustee: string;
}

const TOOL_TIMEOUT_MS = 10_000;
const SID = /^S-1-[0-9]+(-[0-9]+)+$/;
const ALLOW_TYPES = new Set(["A", "OA", "XA", "ZA"]);
const DENY_TYPES = new Set(["D", "OD", "XD"]);
// SYSTEM, Administrators, the built-in Administrator (RID 500, always in Administrators) and
// CREATOR OWNER, which a new child replaces with its creator: making one needs another entry,
// which is judged on its own. Names are never compared: Windows translates them.
const TRUSTED = new Set(["SY", "S-1-5-18", "BA", "S-1-5-32-544", "LA", "CO", "S-1-3-0"]);
const NULL_DACL = "NO_ACCESS_CONTROL";
// A null DACL may carry the other flags too, as in `D:PNO_ACCESS_CONTROL`.
const DACL_FLAGS = ["P", "AI", "AR", NULL_DACL];

/** Reads the user's SID with whoami.exe and the folder's DACL with icacls.exe, by SID only. */
export async function checkFolderAcl(
  dir: string,
  ctx: { env: NodeJS.ProcessEnv; run?: Run },
): Promise<AclCheck> {
  const whoami = systemToolPath(ctx.env, "whoami.exe");
  const icacls = systemToolPath(ctx.env, "icacls.exe");
  if (whoami === undefined || icacls === undefined) {
    return unchecked("SystemRoot is not a plain drive path");
  }
  const run = ctx.run ?? runCommand;
  const who = await run(whoami, ["/user", "/fo", "csv", "/nh"], {
    timeoutMs: TOOL_TIMEOUT_MS,
  }).catch(() => undefined);
  const sid = who?.status === "ok" ? parseWhoamiSid(who.stdout) : undefined;
  if (sid === undefined) {
    return unchecked("whoami.exe did not give your account's SID");
  }
  const sddl = await saveDacl(icacls, dir, run);
  if (sddl === undefined) {
    return unchecked("icacls.exe did not give the folder's access list");
  }
  return judgeDacl(sddl, sid);
}

function unchecked(reason: string): AclCheck {
  return { status: "unchecked", reason };
}

/** The one SID among the quoted fields of whoami's first line, or undefined. */
export function parseWhoamiSid(stdout: string): string | undefined {
  const line = stdout.split(/\r?\n/).find((text) => text.trim() !== "");
  if (line === undefined) {
    return undefined;
  }
  const quoted = line.trim().match(/"[^"]*"/g) ?? [];
  // Every character must belong to a quoted field or a separating comma.
  if (quoted.join(",") !== line.trim()) {
    return undefined;
  }
  const sids = quoted.map((field) => field.slice(1, -1)).filter((field) => SID.test(field));
  return sids.length === 1 ? sids[0] : undefined;
}

/** The DACL line icacls.exe saves for `dir`, or undefined. */
async function saveDacl(icacls: string, dir: string, run: Run): Promise<string | undefined> {
  let temp: string;
  try {
    temp = mkdtempSync(join(tmpdir(), "foxleash-acl-"));
  } catch {
    return undefined;
  }
  try {
    const file = join(temp, "acl");
    const result = await run(icacls, [dir, "/save", file], { timeoutMs: TOOL_TIMEOUT_MS }).catch(
      () => undefined,
    );
    if (result?.status !== "ok") {
      return undefined;
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(file);
    } catch {
      return undefined;
    }
    return daclLine(decodeSaved(bytes));
  } finally {
    removeTemp(temp);
  }
}

// A file icacls.exe still holds after its timeout must not turn the check into a crash.
function removeTemp(temp: string): void {
  try {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
}

/** icacls.exe writes UTF-16LE, with or without a byte order mark; anything else is read as UTF-8. */
export function decodeSaved(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.subarray(2).toString("utf16le");
  }
  if (bytes.length >= 2 && bytes[1] === 0) {
    return bytes.toString("utf16le");
  }
  return bytes.toString("utf8");
}

/**
 * The single line that starts with `D:`: icacls.exe writes the folder's name, then its DACL. A
 * name line that is a path on drive D: is not one.
 */
export function daclLine(text: string): string | undefined {
  const lines = text.split(/\r?\n/).filter((line) => /^D:(?![\\/])/.test(line));
  return lines.length === 1 ? lines[0] : undefined;
}

/** Judges a DACL in SDDL; anything this parser does not read whole is `unchecked`. */
export function judgeDacl(sddl: string, userSid: string): AclCheck {
  const dacl = parseDacl(sddl);
  if (dacl === undefined) {
    return unchecked("the folder's access list could not be read");
  }
  if (dacl.kind === "null") {
    return { status: "open", trustees: ["everyone (no access control list)"] };
  }
  const trustees: string[] = [];
  let unknown: string | undefined;
  for (const entry of dacl.entries) {
    if (DENY_TYPES.has(entry.type)) {
      continue;
    }
    if (!ALLOW_TYPES.has(entry.type)) {
      unknown ??= entry.type;
      continue;
    }
    const trustee = entry.trustee.toUpperCase();
    // Inherit-only entries count too: they reach the files made in the folder.
    if (trustee !== userSid.toUpperCase() && !TRUSTED.has(trustee) && !trustees.includes(trustee)) {
      trustees.push(trustee);
    }
  }
  // An entry of an unknown type does not hide the other trustees already named.
  if (trustees.length > 0) {
    return { status: "open", trustees };
  }
  return unknown === undefined
    ? { status: "private" }
    : unchecked(`the folder's access list has an entry of type ${unknown}`);
}

/**
 * The DACL part of an SDDL string, read strictly in order: `D:`, its flags, then entries one
 * after another up to an `S:` part or the end. A lenient scan for parenthesized groups would
 * skip a conditional entry's nested expression, and the entry with it.
 */
export function parseDacl(sddl: string): Dacl | undefined {
  if (!sddl.startsWith("D:")) {
    return undefined;
  }
  let at = 2;
  let nullDacl = false;
  for (;;) {
    const flag = DACL_FLAGS.find((name) => sddl.startsWith(name, at));
    if (flag === undefined) {
      break;
    }
    nullDacl ||= flag === NULL_DACL;
    at += flag.length;
  }
  if (nullDacl) {
    return atEnd(sddl, at) ? { kind: "null" } : undefined;
  }
  const entries: AceFields[] = [];
  while (sddl[at] === "(") {
    const end = closingParen(sddl, at);
    if (end === undefined) {
      return undefined;
    }
    const entry = aceFields(sddl.slice(at + 1, end));
    if (entry === undefined) {
      return undefined;
    }
    entries.push(entry);
    at = end + 1;
  }
  return atEnd(sddl, at) ? { kind: "entries", entries } : undefined;
}

function atEnd(sddl: string, at: number): boolean {
  return at === sddl.length || sddl.startsWith("S:", at);
}

/** The index of the `)` that closes the `(` at `start`, skipping quoted strings, or undefined. */
function closingParen(sddl: string, start: number): number | undefined {
  let depth = 0;
  for (let at = start; at < sddl.length; at += 1) {
    const char = sddl[at];
    if (char === '"') {
      const close = sddl.indexOf('"', at + 1);
      if (close === -1) {
        return undefined;
      }
      at = close;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        return at;
      }
    }
  }
  return undefined;
}

/** `type;flags;rights;object guid;inherited object guid;sid[;condition]`. */
function aceFields(inner: string): AceFields | undefined {
  const fields = inner.split(";");
  if (fields.length < 6) {
    return undefined;
  }
  const [type = "", , , , , trustee = ""] = fields;
  return { type, trustee };
}
