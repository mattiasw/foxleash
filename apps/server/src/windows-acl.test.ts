import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { ensureHostFilesDir } from "./host-files.ts";
import type { RunResult } from "./run-command.ts";
import { TEMP_ROOT } from "./testing/temp-root.ts";
import {
  type AclCheck,
  checkFolderAcl,
  daclLine,
  decodeSaved,
  judgeDacl,
  parseDacl,
  parseWhoamiSid,
} from "./windows-acl.ts";

type Call = [string, string[], { timeoutMs: number }];

const root = mkdtempSync(path.join(TEMP_ROOT, "foxleash-test-"));
const USER = "S-1-5-21-1004336348-1177238915-682003330-1001";
const ENV = { SystemRoot: "C:\\Windows" };
const WHOAMI = "C:\\Windows\\System32\\whoami.exe";
const ICACLS = "C:\\Windows\\System32\\icacls.exe";
const WHOAMI_OUT = `"desktop-1\\runner","${USER}"\r\n`;
const PRIVATE = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER})`;
const OK: RunResult = { status: "ok", code: 0, stdout: "", stderr: "" };

after(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("parseWhoamiSid", () => {
  it("takes the SID field, never the name", () => {
    assert.equal(parseWhoamiSid(WHOAMI_OUT), USER);
    assert.equal(parseWhoamiSid(`\r\n\r\n"AzureAD\\x","S-1-12-1-1-2-3-4"\r\n`), "S-1-12-1-1-2-3-4");
    assert.equal(parseWhoamiSid(`"S-1-5-18-name","${USER}"`), USER);
  });

  it("takes nothing from output that is not one SID among quoted fields", () => {
    for (const stdout of [
      "",
      "\r\n",
      '"desktop-1\\runner"',
      `desktop-1\\runner,${USER}`,
      `"desktop-1\\runner",${USER}`,
      `"desktop-1\\runner","${USER}" x`,
      `"${USER}","S-1-5-18"`,
      '"desktop-1\\runner","S-1-5"',
      '"desktop-1\\runner","S-1-5-21-x"',
      `"desktop-1\\runner","s-1-5-21-1"`,
    ]) {
      assert.equal(parseWhoamiSid(stdout), undefined, stdout);
    }
  });
});

describe("decodeSaved", () => {
  const text = `hosts\r\n${PRIVATE}\r\n`;

  it("reads UTF-16LE with a byte order mark", () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    assert.equal(decodeSaved(bytes), text);
  });

  it("reads UTF-16LE without one", () => {
    assert.equal(decodeSaved(Buffer.from(text, "utf16le")), text);
  });

  it("reads a file of just a byte order mark, or of one UTF-16 character, as UTF-16LE", () => {
    assert.equal(decodeSaved(Buffer.from([0xff, 0xfe])), "");
    assert.equal(decodeSaved(Buffer.from([0x44, 0x00])), "D");
  });

  it("reads anything else as UTF-8", () => {
    assert.equal(decodeSaved(Buffer.from(text, "utf8")), text);
    assert.equal(decodeSaved(Buffer.from([0xff])), "\ufffd");
    assert.equal(decodeSaved(Buffer.alloc(0)), "");
  });
});

describe("daclLine", () => {
  it("takes the one line that starts with D:", () => {
    assert.equal(daclLine(`hosts\r\n${PRIVATE}\r\n`), PRIVATE);
  });

  it("takes the DACL, not a name line that is a path on drive D:", () => {
    assert.equal(daclLine(`D:\\Users\\a\\hosts\r\n${PRIVATE}\r\n`), PRIVATE);
    assert.equal(daclLine(`D:/Users/a/hosts\r\n${PRIVATE}\r\n`), PRIVATE);
  });

  it("takes nothing when there is none or more than one", () => {
    assert.equal(daclLine("hosts\r\n"), undefined);
    assert.equal(daclLine(`hosts\r\n${PRIVATE}\r\n${PRIVATE}\r\n`), undefined);
    assert.equal(daclLine(` ${PRIVATE}`), undefined);
  });
});

describe("judgeDacl", () => {
  const privateCases: [string, string][] = [
    ["the user, SYSTEM and Administrators", PRIVATE],
    ["the user's SID in another case", `D:(A;;FA;;;${USER.toLowerCase()})`],
    ["SIDs for SYSTEM and Administrators", "D:(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-32-544)"],
    ["the built-in Administrator", "D:(A;OICI;FA;;;LA)"],
    ["CREATOR OWNER", "D:AI(A;OICIIO;GA;;;CO)(A;OICIIO;GA;;;S-1-3-0)"],
    ["an empty list", "D:P"],
    ["deny entries for anyone", "D:(D;;FA;;;WD)(OD;;FA;;;AU)(XD;;FA;;;BU;(x))(A;;FA;;;SY)"],
    ["a SACL after the DACL", `${PRIVATE}S:AI(AU;SA;FA;;;WD)`],
    ["a condition holding a quoted parenthesis", '(XA;;FA;;;SY;(@User.x == ")"))'],
  ];
  for (const [name, dacl] of privateCases) {
    it(`calls private ${name}`, () => {
      const sddl = dacl.startsWith("D:") ? dacl : `D:${dacl}`;
      assert.deepEqual(judgeDacl(sddl, USER), { status: "private" });
    });
  }

  const openCases: [string, string, string[]][] = [
    ["Everyone", "D:(A;;FA;;;SY)(A;;FR;;;WD)", ["WD"]],
    ["Users", "D:(A;OICI;0x1200a9;;;BU)", ["BU"]],
    ["Authenticated Users", "D:(A;OICI;FA;;;AU)", ["AU"]],
    ["Anonymous", "D:(A;;FA;;;AN)", ["AN"]],
    ["OWNER RIGHTS", "D:(A;;FA;;;OW)", ["OW"]],
    ["Guest", "D:(A;;FA;;;LG)", ["LG"]],
    ["another account", "D:(A;;FA;;;S-1-5-21-1-2-3-1002)", ["S-1-5-21-1-2-3-1002"]],
    ["an inherit-only entry", "D:(A;OICIIO;FA;;;WD)", ["WD"]],
    ["an entry with no rights", "D:(A;;;;;WD)", ["WD"]],
    ["object and resource entries", "D:(OA;;FA;guid;;BU)(ZA;;FA;;;AU)", ["BU", "AU"]],
    [
      "a conditional entry with a nested expression",
      "D:(A;;FA;;;SY)(XA;;FA;;;WD;(Member_of {SID(BA)}))",
      ["WD"],
    ],
    ["each trustee once, as SDDL names it", "D:(A;;FA;;;wd)(A;;FR;;;WD)(A;;FA;;;BU)", ["WD", "BU"]],
    ["no access control list", "D:NO_ACCESS_CONTROL", ["everyone (no access control list)"]],
    [
      "no access control list before a SACL",
      "D:NO_ACCESS_CONTROLS:(AU;SA;FA;;;WD)",
      ["everyone (no access control list)"],
    ],
    [
      "no access control list after a flag",
      "D:PNO_ACCESS_CONTROL",
      ["everyone (no access control list)"],
    ],
    [
      "another trustee after an entry type it does not know",
      "D:(AU;SA;FA;;;SY)(A;;FA;;;WD)",
      ["WD"],
    ],
  ];
  for (const [name, sddl, trustees] of openCases) {
    it(`calls open ${name}`, () => {
      assert.deepEqual(judgeDacl(sddl, USER), { status: "open", trustees });
    });
  }

  const unreadable: [string, string][] = [
    ["text that is no DACL", "O:BAG:SY"],
    ["entries under another part", "X:(A;;FA;;;SY)"],
    ["text after the entries", `${PRIVATE}x`],
    ["text after no access control", "D:NO_ACCESS_CONTROLx"],
    ["entries after no access control", "D:NO_ACCESS_CONTROL(A;;FA;;;SY)"],
    ["an entry that is not closed", "D:(A;;FA;;;SY"],
    ["a quote that is not closed", '(XA;;FA;;;SY;(@User.x == ")))'],
    ["an entry with five fields", "D:(A;;FA;;SY)"],
    ["a flag it does not know", "D:PX(A;;FA;;;SY)"],
  ];
  for (const [name, sddl] of unreadable) {
    it(`cannot judge ${name}`, () => {
      assert.deepEqual(judgeDacl(/^[A-Z]:/.test(sddl) ? sddl : `D:${sddl}`, USER), {
        status: "unchecked",
        reason: "the folder's access list could not be read",
      });
    });
  }

  it("cannot judge an entry type that has no place in a DACL", () => {
    assert.deepEqual(judgeDacl("D:(A;;FA;;;SY)(AU;SA;FA;;;WD)", USER), {
      status: "unchecked",
      reason: "the folder's access list has an entry of type AU",
    });
  });

  it("reads the flags in any order", () => {
    assert.deepEqual(parseDacl("D:ARPAI(A;;FA;;;SY)"), {
      kind: "entries",
      entries: [{ type: "A", trustee: "SY" }],
    });
  });
});

describe("checkFolderAcl with Windows' tools faked", () => {
  it("runs whoami.exe and icacls.exe from System32 and reads what icacls saved", async () => {
    const { calls, run } = tools(`hosts\r\n${PRIVATE}\r\n`);
    assert.deepEqual(await checkFolderAcl("C:\\Users\\a\\hosts", { env: ENV, run }), {
      status: "private",
    });
    assert.deepEqual(calls[0], [WHOAMI, ["/user", "/fo", "csv", "/nh"], { timeoutMs: 10_000 }]);
    const [command, args, options] = calls[1] ?? [];
    assert.equal(command, ICACLS);
    assert.equal(args?.[0], "C:\\Users\\a\\hosts");
    assert.equal(args?.[1], "/save");
    assert.equal(args?.length, 3);
    assert.deepEqual(options, { timeoutMs: 10_000 });
    // The file icacls wrote, and its folder, are gone.
    assert.equal(existsSync(path.dirname(args?.[2] ?? "")), false);
  });

  it("names the other trustees", async () => {
    const { run } = tools(`hosts\r\nD:AI(A;OICI;FA;;;${USER})(A;OICIID;0x1301bf;;;AU)\r\n`);
    assert.deepEqual(await checkFolderAcl("C:\\x", { env: ENV, run }), {
      status: "open",
      trustees: ["AU"],
    });
  });

  it("runs nothing without a plain drive path in SystemRoot", async () => {
    const { calls, run } = tools(PRIVATE);
    for (const env of [{}, { SystemRoot: "\\\\srv\\Windows" }]) {
      assert.deepEqual(await checkFolderAcl("C:\\x", { env, run }), {
        status: "unchecked",
        reason: "SystemRoot is not a plain drive path",
      });
    }
    assert.deepEqual(calls, []);
  });

  const noSid: [string, RunResult | Error][] = [
    ["whoami.exe fails", { status: "failed", code: 1, stdout: WHOAMI_OUT, stderr: "" }],
    ["whoami.exe is missing", { status: "missing" }],
    ["whoami.exe times out", { status: "timeout" }],
    ["whoami.exe cannot start", new Error("spawn failed")],
    ["whoami.exe prints no SID", { ...OK, stdout: '"desktop-1\\runner"\r\n' }],
  ];
  for (const [name, result] of noSid) {
    it(`cannot judge when ${name}`, async () => {
      const calls: string[] = [];
      const run = async (command: string): Promise<RunResult> => {
        calls.push(command);
        if (result instanceof Error) throw result;
        return result;
      };
      assert.deepEqual(await checkFolderAcl("C:\\x", { env: ENV, run }), {
        status: "unchecked",
        reason: "whoami.exe did not give your account's SID",
      });
      assert.deepEqual(calls, [WHOAMI]);
    });
  }

  const noDacl: [string, (file: string) => RunResult | Error][] = [
    ["icacls.exe fails", () => ({ status: "failed", code: 2, stdout: "", stderr: "" })],
    ["icacls.exe cannot start", () => new Error("spawn failed")],
    ["icacls.exe writes no file", () => OK],
    [
      "icacls.exe fails after it wrote a file",
      (file) => {
        writeFileSync(file, Buffer.from(`hosts\r\n${PRIVATE}\r\n`, "utf16le"));
        return { status: "failed", code: 5, stdout: "", stderr: "" };
      },
    ],
    [
      "icacls.exe writes no DACL line",
      (file) => {
        writeFileSync(file, Buffer.from("hosts\r\n", "utf16le"));
        return OK;
      },
    ],
  ];
  for (const [name, answer] of noDacl) {
    it(`cannot judge when ${name}`, async () => {
      const run = async (command: string, args: readonly string[]): Promise<RunResult> => {
        if (command === WHOAMI) return { ...OK, stdout: WHOAMI_OUT };
        const result = answer(args[2] ?? "");
        if (result instanceof Error) throw result;
        return result;
      };
      assert.deepEqual(await checkFolderAcl("C:\\x", { env: ENV, run }), {
        status: "unchecked",
        reason: "icacls.exe did not give the folder's access list",
      });
    });
  }

  it("cannot judge when it cannot make a folder for icacls.exe's file", async () => {
    const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
    const missing = path.join(root, "missing");
    Object.assign(process.env, { TMPDIR: missing, TEMP: missing, TMP: missing });
    try {
      const { calls, run } = tools(`hosts\r\n${PRIVATE}\r\n`);
      assert.deepEqual(await checkFolderAcl("C:\\x", { env: ENV, run }), {
        status: "unchecked",
        reason: "icacls.exe did not give the folder's access list",
      });
      assert.deepEqual(
        calls.map(([command]) => command),
        [WHOAMI],
      );
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  });

  it("judges what icacls.exe saved when its folder cannot be removed", {
    skip:
      (process.platform === "win32" && "mode bits") ||
      (process.getuid?.() === 0 && "root removes any file"),
  }, async () => {
    let held = "";
    const { run } = tools(`hosts\r\n${PRIVATE}\r\n`, (file) => {
      held = path.join(path.dirname(file), "held");
      mkdirSync(held);
      writeFileSync(path.join(held, "x"), "");
      chmodSync(held, 0o500);
    });
    try {
      assert.deepEqual(await checkFolderAcl("C:\\x", { env: ENV, run }), { status: "private" });
      assert.equal(existsSync(held), true);
    } finally {
      chmodSync(held, 0o700);
      rmSync(path.dirname(held), { recursive: true, force: true });
    }
  });

  it("cannot judge a DACL line it cannot read whole", async () => {
    const { run } = tools("hosts\r\nD:(A;;FA;;;SY\r\n");
    assert.deepEqual(await checkFolderAcl("C:\\x", { env: ENV, run }), {
      status: "unchecked",
      reason: "the folder's access list could not be read",
    });
  });
});

describe("checkFolderAcl on Windows", () => {
  it("finds a freshly made hosts folder private", {
    skip: process.platform !== "win32" && "runs Windows' own whoami.exe and icacls.exe",
  }, async () => {
    const parent = path.join(root, "foxleash");
    const dir = path.join(parent, "hosts");
    ensureHostFilesDir({ dir, parent });
    const results: AclCheck[] = [];
    for (const level of [parent, dir]) {
      results.push(await checkFolderAcl(level, { env: process.env }));
    }
    assert.deepEqual(
      results,
      [{ status: "private" }, { status: "private" }],
      JSON.stringify(results),
    );
  });
});

/**
 * A whoami.exe that prints USER, and an icacls.exe that saves `saved` as UTF-16LE with a BOM,
 * then runs `onSave` with the file's path.
 */
function tools(
  saved: string,
  onSave: (file: string) => void = () => {},
): {
  calls: Call[];
  run: (
    command: string,
    args: readonly string[],
    options: { timeoutMs: number },
  ) => Promise<RunResult>;
} {
  const calls: Call[] = [];
  return {
    calls,
    async run(command, args, options) {
      calls.push([command, [...args], options]);
      if (command === WHOAMI) {
        return { ...OK, stdout: WHOAMI_OUT };
      }
      const file = args[2] ?? "";
      writeFileSync(
        file,
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(saved, "utf16le")]),
      );
      onSave(file);
      return OK;
    },
  };
}
