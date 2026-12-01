import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type Run, type RunResult, runCommand, systemToolPath } from "./run-command.ts";
import { cmdUnsafe, type PathContext, runOnPath } from "./run-on-path.ts";
import { TEMP_ROOT } from "./testing/temp-root.ts";
import { inWindowsRoot, OFF_WINDOWS } from "./testing/windows-root.ts";

interface Call {
  command: string;
  args: readonly string[];
  options: { timeoutMs: number; windowsVerbatimArguments?: boolean; env?: NodeJS.ProcessEnv };
}

const OK: RunResult = { status: "ok", code: 0, stdout: "out", stderr: "" };
const ROOT = "C:\\Windows";
const CMD = "C:\\Windows\\System32\\cmd.exe";
const ARGS = ["mcp", "get", "foxleash"];

describe("runOnPath off Windows", () => {
  for (const platform of ["linux", "darwin"] as const) {
    it(`runs the name as given on ${platform}, without a search`, async () => {
      const { run, calls } = recorded();
      const result = await runOnPath("claude", ARGS, {
        platform,
        env: { PATH: "C:\\bin" },
        run,
        timeoutMs: 30_000,
        isFile: () => assert.fail("searched PATH"),
      });
      assert.deepEqual(result, OK);
      assert.deepEqual(calls, [{ command: "claude", args: ARGS, options: { timeoutMs: 30_000 } }]);
    });
  }
});

describe("runOnPath on Windows", () => {
  it("runs a .exe on PATH by its absolute path", async () => {
    const { run, calls } = recorded();
    const result = await runOnPath("claude", ARGS, windows(run, ["C:\\bin\\claude.exe"]));
    assert.deepEqual(result, OK);
    assert.deepEqual(calls, [
      { command: "C:\\bin\\claude.exe", args: ARGS, options: { timeoutMs: 15_000 } },
    ]);
  });

  it("runs a .cmd through cmd.exe with one verbatim, quoted line", async () => {
    const { run, calls } = recorded();
    const args = ["mcp", "add", "--", "C:\\Program Files\\nodejs\\node.exe", "R&D ^x", ""];
    await runOnPath("claude", args, windows(run, ["C:\\bin\\claude.cmd"]));
    assert.deepEqual(calls, [
      {
        command: CMD,
        args: [
          "/d",
          "/s",
          "/c",
          '""C:\\bin\\claude.cmd" "mcp" "add" "--" "C:\\Program Files\\nodejs\\node.exe" "R&D ^x" """',
        ],
        options: {
          timeoutMs: 15_000,
          windowsVerbatimArguments: true,
          env: { SystemRoot: ROOT, Path: "C:\\bin", NoDefaultCurrentDirectoryInExePath: "1" },
        },
      },
    ]);
  });

  it("gives a .cmd only the PATH entries it searched, under one name", async () => {
    const { run, calls } = recorded();
    await runOnPath("claude", ARGS, {
      platform: "win32",
      env: { SystemRoot: ROOT, PATH: ".;C:\\bin;bin;\\\\srv\\x;C:\\100%;C:\\b", Other: "y" },
      run,
      timeoutMs: 15_000,
      isFile: (file) => file === "C:\\bin\\claude.cmd",
    });
    assert.deepEqual(calls[0]?.options.env, {
      SystemRoot: ROOT,
      Other: "y",
      Path: "C:\\bin;C:\\b",
      NoDefaultCurrentDirectoryInExePath: "1",
    });
  });

  it("takes the .exe before the .cmd in one entry", async () => {
    const { run, calls } = recorded();
    await runOnPath("claude", ARGS, windows(run, ["C:\\bin\\claude.cmd", "C:\\bin\\claude.exe"]));
    assert.equal(calls[0]?.command, "C:\\bin\\claude.exe");
  });

  it("takes an earlier entry's .cmd before a later entry's .exe", async () => {
    const { run, calls } = recorded();
    const ctx = windows(run, ["C:\\a\\claude.cmd", "C:\\b\\claude.exe"], "C:\\a;C:\\b");
    await runOnPath("claude", ARGS, ctx);
    assert.equal(calls[0]?.command, CMD);
    assert.equal(calls[0]?.args[3], '""C:\\a\\claude.cmd" "mcp" "get" "foxleash""');
  });

  for (const key of ["Path", "PATH", "path"]) {
    it(`reads PATH under the name ${key}`, async () => {
      const { run, calls } = recorded();
      const ctx: PathContext = {
        ...windows(run, ["C:\\bin\\claude.exe"]),
        env: { SystemRoot: ROOT, [key]: "C:\\bin" },
      };
      await runOnPath("claude", ARGS, ctx);
      assert.equal(calls[0]?.command, "C:\\bin\\claude.exe");
    });
  }

  for (const [name, entry] of [
    ["a relative entry", "bin"],
    ["a UNC entry", "\\\\srv\\share\\bin"],
    ["a rooted entry without a drive", "\\bin"],
    ["an entry holding %", "C:\\%x%\\bin"],
    ["an entry holding a quote", '"C:\\bin"'],
    ["an empty entry", ""],
  ]) {
    it(`skips ${name}`, async () => {
      const looked: string[] = [];
      const { run, calls } = recorded();
      const result = await runOnPath("claude", ARGS, {
        platform: "win32",
        env: { SystemRoot: ROOT, Path: `${entry};C:\\later` },
        run,
        timeoutMs: 15_000,
        isFile: (file) => {
          looked.push(file);
          return file !== "C:\\later\\claude.exe" && file !== "C:\\later\\claude.cmd";
        },
      });
      assert.deepEqual(result, { status: "missing" });
      assert.deepEqual(looked, ["C:\\later\\claude.exe", "C:\\later\\claude.cmd"]);
      assert.deepEqual(calls, []);
    });
  }

  for (const [name, arg] of [
    ["%", "50%"],
    ["!", "hi!"],
    ['"', 'a"b'],
    ["a line break", "a\nb"],
    ["a trailing backslash", "C:\\folder\\"],
  ] as const) {
    it(`runs no .cmd for an argument holding ${name}`, async () => {
      const { run, calls } = recorded();
      const result = await runOnPath("claude", ["mcp", arg], windows(run, ["C:\\bin\\claude.cmd"]));
      assert.deepEqual(result, { status: "missing" });
      assert.deepEqual(calls, []);
    });
  }

  it("runs a .exe with any argument: no shell reads it", async () => {
    const { run, calls } = recorded();
    await runOnPath("claude", ["50%", 'a"b'], windows(run, ["C:\\bin\\claude.exe"]));
    assert.deepEqual(calls[0]?.args, ["50%", 'a"b']);
  });

  it("runs no .cmd without a plain drive path in SystemRoot", async () => {
    const { run, calls } = recorded();
    const ctx: PathContext = {
      ...windows(run, ["C:\\bin\\claude.cmd"]),
      env: { Path: "C:\\bin" },
    };
    assert.deepEqual(await runOnPath("claude", ARGS, ctx), { status: "missing" });
    assert.deepEqual(calls, []);
  });

  it("gives missing when nothing is found, and without PATH", async () => {
    const { run, calls } = recorded();
    assert.deepEqual(await runOnPath("claude", ARGS, windows(run, [])), { status: "missing" });
    const ctx: PathContext = {
      ...windows(run, ["C:\\bin\\claude.exe"]),
      env: { SystemRoot: ROOT },
    };
    assert.deepEqual(await runOnPath("claude", ARGS, ctx), { status: "missing" });
    assert.deepEqual(calls, []);
  });

  it("finds npm as npm.cmd", async () => {
    const { run, calls } = recorded();
    await runOnPath("npm", ["view"], windows(run, ["C:\\nodejs\\npm.cmd"], "C:\\nodejs"));
    assert.equal(calls[0]?.args[3], '""C:\\nodejs\\npm.cmd" "view""');
  });

  it("checks for a regular file on disk by default", { skip: OFF_WINDOWS }, async () => {
    await inWindowsRoot(async () => {
      mkdirSync("C:\\bin\\claude.exe");
      writeFileSync("C:\\bin\\claude.cmd", "");
      const { run, calls } = recorded();
      const result = await runOnPath("claude", ARGS, {
        platform: "win32",
        env: { SystemRoot: ROOT, Path: "C:\\bin" },
        run,
        timeoutMs: 15_000,
      });
      assert.deepEqual(result, OK);
      assert.equal(calls[0]?.args[3], '""C:\\bin\\claude.cmd" "mcp" "get" "foxleash""');
    });
  });

  it("goes on past an entry it cannot even look in", { skip: OFF_WINDOWS }, async () => {
    await inWindowsRoot(async () => {
      writeFileSync("C:\\bin\\claude.exe", "");
      const { run, calls } = recorded();
      // Over 255 bytes in one name: stat fails with ENAMETOOLONG, not ENOENT.
      const long = `C:\\${"a".repeat(300)}`;
      await runOnPath("claude", ARGS, {
        platform: "win32",
        env: { SystemRoot: ROOT, Path: `${long};C:\\bin` },
        run,
        timeoutMs: 15_000,
      });
      assert.deepEqual(
        calls.map((call) => call.command),
        ["C:\\bin\\claude.exe"],
      );
    });
  });
});

describe("runOnPath against cmd.exe", {
  skip: process.platform !== "win32" && "cmd.exe runs only on Windows",
}, () => {
  it("runs no program a .cmd names bare from the current folder", {
    timeout: 30_000,
  }, async (t) => {
    const base = mkdtempSync(join(TEMP_ROOT, "foxleash-path-"));
    const bin = join(base, "bin");
    const here = join(base, "here");
    mkdirSync(bin);
    mkdirSync(here);
    // As npm's shim starts a bare "node" when none sits beside it.
    writeFileSync(join(bin, "fxtool.cmd"), '@"fxchild"\r\n');
    writeFileSync(join(here, "fxchild.bat"), "@echo planted\r\n");
    // With "." on PATH as well, which cmd.exe searches whatever NoDefaultCurrentDirectoryInExePath.
    const env = {
      SystemRoot: process.env.SystemRoot,
      PATHEXT: process.env.PATHEXT,
      Path: `${bin};.`,
    };
    const cmd = systemToolPath(env, "cmd.exe");
    assert.ok(cmd !== undefined, "SystemRoot is not a plain drive path");
    const previous = process.cwd();
    process.chdir(here);
    try {
      const plain = await runCommand(cmd, ["/d", "/s", "/c", `""${join(bin, "fxtool.cmd")}""`], {
        timeoutMs: 15_000,
        windowsVerbatimArguments: true,
        env,
      });
      assert.equal(plain.status === "ok" ? plain.stdout.trim() : plain.status, "planted");
      const result = await runOnPath("fxtool", [], {
        platform: "win32",
        env,
        run: runCommand,
        timeoutMs: 15_000,
      });
      t.diagnostic(`a bare name in a .cmd run through runOnPath gave ${JSON.stringify(result)}`);
      assert.equal(result.status, "failed");
      assert.equal(result.status === "failed" ? result.stdout : "", "");
    } finally {
      process.chdir(previous);
      rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe("cmdUnsafe", () => {
  it("names the first character cmd.exe reads as more than text", () => {
    assert.equal(cmdUnsafe("C:\\a%b!c"), "%");
    assert.equal(cmdUnsafe("a!b"), "!");
    assert.equal(cmdUnsafe('a"b'), '"');
    assert.equal(cmdUnsafe("a\u0000b"), "\u0000");
    assert.equal(cmdUnsafe("a\tb"), "\t");
    assert.equal(cmdUnsafe("a\u007fb"), "\u007f");
  });

  it("passes what cmd.exe keeps as text inside quotes", () => {
    assert.equal(cmdUnsafe("C:\\Users\\R&D ^ (x) é <>|"), undefined);
  });
});

function windows(run: Run, files: readonly string[], path = "C:\\bin"): PathContext {
  return {
    platform: "win32",
    env: { SystemRoot: ROOT, Path: path },
    run,
    timeoutMs: 15_000,
    isFile: (file) => files.includes(file),
  };
}

function recorded(result: RunResult = OK): { run: Run; calls: Call[] } {
  const calls: Call[] = [];
  const run: Run = (command, args, options) => {
    calls.push({ command, args, options });
    return Promise.resolve(result);
  };
  return { run, calls };
}
