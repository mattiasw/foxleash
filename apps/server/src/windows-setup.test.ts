import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { Run } from "./run-command.ts";
import { systemToolPath } from "./run-command.ts";
import { TEMP_ROOT } from "./testing/temp-root.ts";
import { inWindowsRoot, OFF_WINDOWS } from "./testing/windows-root.ts";
import {
  aclProblems,
  cmdPathRefusal,
  foldersBetween,
  NATIVE_HOST_KEY,
  windowsHomeRefusal,
  windowsHostPaths,
  windowsLauncherScript,
} from "./windows-setup.ts";

const NODE = "C:\\Program Files\\nodejs\\node.exe";
const FOLDER = "C:\\Users\\a\\AppData\\Local\\foxleash\\native host";
const BUNDLE = `${FOLDER}\\foxleash.mjs`;
const CHECKOUT = "D:\\src\\foxleash\\apps\\server\\src\\main.ts";
const CHCP = '"%SystemRoot%\\System32\\chcp.com" 65001 >nul';
const SETLOCAL = "setlocal EnableExtensions DisableDelayedExpansion";
const ENV = { SystemRoot: "C:\\Windows" };
const WHOAMI = "C:\\Windows\\System32\\whoami.exe";
const USER_SID = "S-1-5-21-1-2-3-1001";
const PRIVATE = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`;
const WINDOWS_ONLY = process.platform !== "win32" && "cmd.exe runs only on Windows";
const LAUNCHER_LIMIT = { timeout: 60_000 };

describe("windowsHostPaths", () => {
  it("puts the three files in LOCALAPPDATA's foxleash\\native host", () => {
    assert.deepEqual(windowsHostPaths("C:\\Users\\a\\AppData\\Local"), {
      folder: FOLDER,
      launcher: `${FOLDER}\\foxleash-host.bat`,
      manifest: `${FOLDER}\\foxleash.json`,
      program: BUNDLE,
    });
  });

  it("names the HKCU key Firefox reads", () => {
    assert.equal(NATIVE_HOST_KEY, "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\foxleash");
  });
});

describe("windowsLauncherScript", () => {
  it("runs the installed program through %~dp0, in CRLF lines without a byte order mark", () => {
    assert.equal(
      windowsLauncherScript(NODE, BUNDLE, FOLDER),
      `@echo off\r\n${SETLOCAL}\r\n${runLine(NODE, "%~dp0foxleash.mjs")}\r\n`,
    );
  });

  it("names a checkout's main.ts literally", () => {
    assert.equal(
      windowsLauncherScript(NODE, CHECKOUT, FOLDER),
      `@echo off\r\n${SETLOCAL}\r\n${runLine(NODE, CHECKOUT)}\r\n`,
    );
  });

  it("switches to UTF-8 after setlocal when the Node.js path is not ASCII", () => {
    const node = "C:\\Users\\José\\node\\node.exe";
    assert.equal(
      windowsLauncherScript(node, BUNDLE, FOLDER),
      `@echo off\r\n${SETLOCAL}\r\n${CHCP}\r\n${runLine(node, "%~dp0foxleash.mjs")}\r\n`,
    );
  });

  it("switches to UTF-8 when a checkout's main.ts is not ASCII", () => {
    const main = "D:\\källa\\main.ts";
    assert.equal(
      windowsLauncherScript(NODE, main, FOLDER),
      `@echo off\r\n${SETLOCAL}\r\n${CHCP}\r\n${runLine(NODE, main)}\r\n`,
    );
  });

  it("keeps the code page for a folder that is not ASCII, which only %~dp0 names", () => {
    const folder = "C:\\Users\\José\\AppData\\Local\\foxleash\\native host";
    const text = windowsLauncherScript(NODE, `${folder}\\foxleash.mjs`, folder);
    assert.equal(text, `@echo off\r\n${SETLOCAL}\r\n${runLine(NODE, "%~dp0foxleash.mjs")}\r\n`);
  });
});

describe("cmdPathRefusal", () => {
  for (const [char, why] of [
    [
      "%",
      "expands as a variable, even inside quotes, on the command line Firefox starts the launcher with",
    ],
    ["!", "expands as a variable under delayed expansion"],
    ['"', "ends the quoting"],
    ["\n", "ends the line"],
  ]) {
    it(`refuses a path holding ${JSON.stringify(char)} and says why`, () => {
      const node = `C:\\a${char}b\\node.exe`;
      assert.equal(
        cmdPathRefusal([
          { what: "the native host folder", path: FOLDER },
          { what: "Node.js", path: node },
          { what: "the program", path: "C:\\x%y" },
        ]),
        `cannot set up the native host: Node.js ${JSON.stringify(node)} holds ${JSON.stringify(char)}, which cmd.exe ${why}\n`,
      );
    });
  }

  it("accepts &, ^, spaces and letters beyond ASCII", () => {
    assert.equal(
      cmdPathRefusal([
        { what: "the native host folder", path: "C:\\Users\\R&D^é x\\native host" },
        { what: "Node.js", path: NODE },
      ]),
      undefined,
    );
  });
});

describe("foldersBetween", () => {
  it("names each folder below the profile and above the one inside it, from the top", () => {
    assert.deepEqual(foldersBetween("C:\\Users\\a", "C:\\Users\\a\\AppData\\Local"), [
      "C:\\Users\\a\\AppData",
    ]);
    assert.deepEqual(foldersBetween("C:\\Users\\a", "c:\\users\\A\\Shared\\x\\Local"), [
      "C:\\Users\\a\\Shared",
      "C:\\Users\\a\\Shared\\x",
    ]);
  });

  for (const folder of ["C:\\Users\\a\\Local", "C:\\Users\\a", "C:\\Users\\b\\x\\y", "D:\\x\\y"]) {
    it(`names none for ${folder}`, () => {
      assert.deepEqual(foldersBetween("C:\\Users\\a", folder), []);
    });
  }
});

describe("windowsHomeRefusal", () => {
  for (const home of ["", "relative", "\\Users\\a", "\\\\srv\\home", "C:Users"]) {
    it(`refuses the home ${JSON.stringify(home)}`, () => {
      assert.equal(
        windowsHomeRefusal(home),
        `your home folder ${JSON.stringify(home)} is not an absolute drive path\n`,
      );
    });
  }

  it("refuses a home that does not exist, and accepts one that does", {
    skip: OFF_WINDOWS,
  }, async () => {
    await inWindowsRoot(() => {
      assert.equal(
        windowsHomeRefusal("C:\\root\\home"),
        'your home folder "C:\\\\root\\\\home" does not exist\n',
      );
      writeFileSync("C:\\root\\file", "");
      assert.equal(
        windowsHomeRefusal("C:\\root\\file"),
        'your home folder "C:\\\\root\\\\file" does not exist\n',
      );
      mkdirSync("C:\\root\\home");
      assert.equal(windowsHomeRefusal("C:\\root\\home"), undefined);
    });
  });
});

describe("aclProblems", () => {
  it("passes private folders and checks a folder once whatever its case", async () => {
    const tools = aclTools({});
    const problems = await aclProblems(["C:\\a", "C:\\a\\b", "c:\\A"], {
      env: ENV,
      run: tools.run,
    });
    assert.deepEqual(problems, { warnings: [] });
    assert.deepEqual(tools.folders, ["C:\\a", "C:\\a\\b"]);
  });

  it("refuses the first folder open to another account, naming its trustees", async () => {
    const tools = aclTools({ "C:\\a\\b": `${PRIVATE}(A;;FA;;;BU)(A;;FA;;;S-1-5-21-9)` });
    const problems = await aclProblems(["C:\\a", "C:\\a\\b", "C:\\a\\b\\c"], {
      env: ENV,
      run: tools.run,
    });
    assert.deepEqual(problems, {
      refusal:
        "C:\\a\\b is open to other accounts (BU, S-1-5-21-9); Foxleash keeps its launcher and keys only in folders no other account can open\n",
      warnings: [],
    });
    assert.deepEqual(tools.folders, ["C:\\a", "C:\\a\\b"]);
  });

  it("warns for each folder it cannot check and goes on", async () => {
    const tools = aclTools({ "C:\\a": "not an access list", "C:\\a\\c": "D:(X;;FA;;;BU)" });
    const problems = await aclProblems(["C:\\a", "C:\\a\\b", "C:\\a\\c"], {
      env: ENV,
      run: tools.run,
    });
    assert.deepEqual(problems, {
      warnings: [
        "warning: could not check who can open C:\\a: icacls.exe did not give the folder's access list\n",
        "warning: could not check who can open C:\\a\\c: the folder's access list has an entry of type X\n",
      ],
    });
    assert.deepEqual(tools.folders, ["C:\\a", "C:\\a\\b", "C:\\a\\c"]);
  });
});

describe("the launcher, run as Firefox runs it", { skip: WINDOWS_ONLY }, () => {
  const base = WINDOWS_ONLY === false ? mkdtempSync(path.join(TEMP_ROOT, "foxleash-bat-")) : "";
  const folder = path.join(base, "R&D^é", "native host");
  const manifest = path.join(folder, "foxleash.json");
  const nonAsciiNode = path.join(base, "nodé", "node.exe");

  after(() => {
    if (base !== "") rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  it("runs a copy of Node.js under a path beyond ASCII", LAUNCHER_LIMIT, async (t) => {
    prepare();
    const result = await runLauncher(nonAsciiNode);
    assert.deepEqual(result, { code: 0, stdout: '["host"]' });
    t.diagnostic(`a node.exe under ${JSON.stringify(path.dirname(nonAsciiNode))} answered`);
  });

  it(
    "runs Node.js under an ASCII path with the folder through %~dp0",
    LAUNCHER_LIMIT,
    async (t) => {
      prepare();
      const result = await runLauncher(process.execPath);
      assert.deepEqual(result, { code: 0, stdout: '["host"]' });
      t.diagnostic(
        `node.exe at ${JSON.stringify(process.execPath)} answered from a folder with & ^ é`,
      );
    },
  );

  it("runs with only doctor's two variables", LAUNCHER_LIMIT, async (t) => {
    prepare();
    const env = { SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE };
    const result = await runLauncher(nonAsciiNode, env);
    assert.deepEqual(result, { code: 0, stdout: '["host"]' });
    t.diagnostic("the launcher answered with only SystemRoot and USERPROFILE given");
  });

  for (const [name, missing] of [
    ["a missing node.exe in an existing folder", () => path.join(base, "nodé", "gone.exe")],
    ["a node.exe in a missing folder", () => path.join(base, "gone", "node.exe")],
  ] as const) {
    it(`exits with a code doctor reads as not found for ${name}`, LAUNCHER_LIMIT, async (t) => {
      prepare();
      const result = await runLauncher(missing());
      t.diagnostic(`${name} exits with code ${result.code}`);
      assert.ok([3, 9009].includes(result.code), `code ${result.code}`);
      assert.equal(result.stdout, "");
    });
  }

  function prepare(): void {
    mkdirSync(folder, { recursive: true });
    mkdirSync(path.dirname(nonAsciiNode), { recursive: true });
    copyFileSync(process.execPath, nonAsciiNode);
    writeFileSync(
      path.join(folder, "foxleash.mjs"),
      "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
    );
  }

  function runLauncher(
    node: string,
    env?: NodeJS.ProcessEnv,
  ): Promise<{ code: number; stdout: string }> {
    const launcher = path.join(folder, "foxleash-host.bat");
    writeFileSync(launcher, windowsLauncherScript(node, path.join(folder, "foxleash.mjs"), folder));
    const cmd = systemToolPath(process.env, "cmd.exe");
    assert.ok(cmd !== undefined, "SystemRoot is not a plain drive path");
    return new Promise((resolve) => {
      execFile(
        cmd,
        ["/d", "/s", "/c", `""${launcher}" "${manifest}" foxleash@mattiasw.com"`],
        {
          cwd: folder,
          encoding: "utf8",
          windowsVerbatimArguments: true,
          windowsHide: true,
          ...(env === undefined ? {} : { env }),
        },
        (error, stdout) => {
          const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
          resolve({ code, stdout });
        },
      );
    });
  }
});

/** The launcher's command line: exit code 9009 when `node` is missing, else node's own. */
function runLine(node: string, program: string): string {
  return `if not exist "${node}" (exit /b 9009) else "${node}" "${program}" host & exit /b`;
}

/** whoami.exe printing USER_SID, icacls.exe saving the DACL `dacls` names, or a private one. */
function aclTools(dacls: Record<string, string>): { run: Run; folders: string[] } {
  const folders: string[] = [];
  const run: Run = async (command, args) => {
    if (command === WHOAMI) {
      return { status: "ok", code: 0, stdout: `"pc\\user","${USER_SID}"\r\n`, stderr: "" };
    }
    const folder = args[0] ?? "";
    folders.push(folder);
    const dacl = dacls[folder] ?? PRIVATE;
    writeFileSync(args[2] ?? "", Buffer.from(`${folder}\r\n${dacl}\r\n`, "utf16le"));
    return { status: "ok", code: 0, stdout: "", stderr: "" };
  };
  return { run, folders };
}
