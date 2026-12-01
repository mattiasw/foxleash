import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ADDON_PAGE_URL } from "@foxleash/protocol";
import {
  type CliDeps,
  type CliProcess,
  COMMANDS,
  type CommandOptions,
  setupCommand,
  uninstallCommand,
} from "./cli.ts";
import {
  aboveHomeProblem,
  claudeAddArgs,
  type ExtensionSource,
  install,
  installPaths,
  launcherScript,
  nativeManifest,
  type Program,
  pastedCommand,
  programPath,
  shellQuote,
  uninstall,
} from "./install.ts";
import type { NewestRelease } from "./newest-release.ts";
import type { System, WindowsSystem } from "./platform.ts";
import { type LaunchResult, type RunResult, runCommand } from "./run-command.ts";
import { TEMP_ROOT } from "./testing/temp-root.ts";
import { inWindowsRoot, OFF_WINDOWS } from "./testing/windows-root.ts";
import { windowsHostPaths, windowsLauncherScript } from "./windows-setup.ts";

type Call = [string, string[], { timeoutMs: number }];

const LINUX: System = { platform: "linux" };
// This process as on Linux, so that no test writes the real macOS account's Library.
const LINUX_PROCESS: CliProcess = { platform: "linux", env: process.env, getuid: processUid };
const NODE = "/opt/my node/it's/node";
const MAIN = "/src/fox 'hand'/main.ts";
const QUOTED_NODE = "'/opt/my node/it'\\''s/node'";
const QUOTED_MAIN = "'/src/fox '\\''hand'\\''/main.ts'";
const VERSION = "1.2.3";
// unlink(2) of a folder fails with EISDIR on Linux and EPERM on macOS.
const UNLINK_FOLDER = process.platform === "darwin" ? "EPERM" : "EISDIR";
const REMOVE: Call = ["claude", ["mcp", "remove", "-s", "user", "foxleash"], { timeoutMs: 30000 }];
const ADD: Call = [
  "claude",
  ["mcp", "add", "-s", "user", "foxleash", "--", NODE, MAIN, "mcp"],
  { timeoutMs: 30000 },
];
const OK: RunResult = { status: "ok", code: 0, stdout: "", stderr: "" };
const PAGE: ExtensionSource = { kind: "page" };
const MCP_HEADER = "For another MCP client, register this stdio server:";
const MCP_CONFIG =
  '{"mcpServers":{"foxleash":{"command":"/opt/my node/it\'s/node","args":["/src/fox \'hand\'/main.ts","mcp"]}}}';
const PAGE_LINE = `Install the Foxleash add-on in Firefox from ${ADDON_PAGE_URL}`;
// Setup writes /bin/sh launchers and checks posix modes; Windows setup is tested apart.
const POSIX_SETUP = process.platform === "win32" && "POSIX launchers and modes";
const temps: string[] = [];
const USER_SID = "S-1-5-21-1-2-3-1001";
const PRIVATE_DACL = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER_SID})`;

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("shellQuote", () => {
  for (const s of ["a b", "it's", '"x"', "$(echo no)", "`echo no`", "\\n", "a\nb", "*", "''", ""]) {
    it(`round-trips ${JSON.stringify(s)} through /bin/sh`, {
      timeout: 10_000,
      skip: process.platform === "win32" && "/bin/sh scripts",
    }, async () => {
      const result = await runCommand("/bin/sh", ["-c", `printf '%s' ${shellQuote(s)}`], {
        timeoutMs: 5000,
      });
      assert.deepEqual(result, { status: "ok", code: 0, stdout: s, stderr: "" });
    });
  }

  it("closes and reopens the quotes around a single quote", () => {
    assert.equal(shellQuote("it's"), "'it'\\''s'");
  });
});

describe("install", { skip: POSIX_SETUP }, () => {
  it("writes the launcher and the native manifest under HOME", async () => {
    const home = tempDir();
    const t = setup(home, []);
    assert.equal(await install({ ...t.options, claude: false }), 0);
    assert.equal(
      readFileSync(t.launcher, "utf8"),
      `#!/bin/sh\nexec ${QUOTED_NODE} ${QUOTED_MAIN} host\n`,
    );
    assert.equal(mode(t.launcher), 0o700);
    for (const dir of [
      ".local",
      ".local/share",
      ".local/share/foxleash",
      ".mozilla",
      ".mozilla/native-messaging-hosts",
    ]) {
      assert.equal(mode(join(home, dir)), 0o700, dir);
    }
    const expected = {
      name: "foxleash",
      description: "Foxleash native messaging host",
      path: t.launcher,
      type: "stdio",
      allowed_extensions: ["foxleash@mattiasw.com", "foxleash-dev@mattiasw.com"],
    };
    const text = readFileSync(t.manifest, "utf8");
    assert.deepEqual(JSON.parse(text), expected);
    assert.equal(text, `${JSON.stringify(expected, null, 2)}\n`);
    assert.equal(mode(t.manifest), 0o600);
    assert.deepEqual(installPaths(home, LINUX), {
      launcher: t.launcher,
      manifest: t.manifest,
      program: join(home, ".local", "share", "foxleash", "foxleash.mjs"),
    });
    assert.deepEqual(readdirSync(join(home, ".local", "share", "foxleash")), ["foxleash-host"]);
  });

  it("replaces the Claude Code registration even when the remove fails", async () => {
    const t = setup(tempDir(), [{ status: "failed", code: 1, stdout: "", stderr: "x\n" }, OK]);
    assert.equal(await install(t.options), 0);
    assert.deepEqual(t.calls, [REMOVE, ADD]);
    assert.equal(
      t.output(),
      [
        `wrote ${t.launcher}`,
        `wrote ${t.manifest}`,
        "registered Foxleash with Claude Code",
        MCP_HEADER,
        MCP_CONFIG,
        "Next: npm run doctor",
        "",
      ].join("\n"),
    );
  });

  it("returns 1 without adding when the remove times out", async () => {
    const t = setup(tempDir(), [{ status: "timeout" }]);
    assert.equal(await install(t.options), 1);
    assert.deepEqual(t.calls, [REMOVE]);
    assert.equal(
      t.output(),
      `wrote ${t.launcher}\nwrote ${t.manifest}\nclaude mcp remove did not finish in 30 s\n`,
    );
  });

  it("never runs claude with claude false", async () => {
    const t = setup(tempDir(), []);
    assert.equal(await install({ ...t.options, claude: false }), 0);
    assert.deepEqual(t.calls, []);
    assert.ok(existsSync(t.launcher));
    assert.ok(existsSync(t.manifest));
    assert.equal(
      t.output(),
      [
        `wrote ${t.launcher}`,
        `wrote ${t.manifest}`,
        MCP_HEADER,
        MCP_CONFIG,
        "Next: npm run doctor",
        "",
      ].join("\n"),
    );
  });

  it("prints the command to run when claude is not on PATH", async () => {
    const t = setup(tempDir(), [{ status: "missing" }, { status: "missing" }]);
    assert.equal(await install(t.options), 0);
    assert.deepEqual(t.calls, [REMOVE, ADD]);
    assert.equal(
      t.output(),
      [
        `wrote ${t.launcher}`,
        `wrote ${t.manifest}`,
        "Claude Code (claude) was not found on PATH; to register Foxleash yourself, run:",
        `'claude' 'mcp' 'add' '-s' 'user' 'foxleash' '--' ${QUOTED_NODE} ${QUOTED_MAIN} 'mcp'`,
        MCP_HEADER,
        MCP_CONFIG,
        "Next: npm run doctor",
        "",
      ].join("\n"),
    );
  });

  it("prints the trimmed stderr and returns 1 when the add fails", async () => {
    const t = setup(tempDir(), [OK, { status: "failed", code: 1, stdout: "", stderr: "  boom\n" }]);
    assert.equal(await install(t.options), 1);
    assert.equal(t.output(), `wrote ${t.launcher}\nwrote ${t.manifest}\nclaude mcp add: boom\n`);
  });

  it("prints the exit code when a failed add printed nothing", async () => {
    const t = setup(tempDir(), [OK, { status: "failed", code: 5, stdout: "", stderr: "" }]);
    assert.equal(await install(t.options), 1);
    assert.equal(
      t.output(),
      `wrote ${t.launcher}\nwrote ${t.manifest}\nclaude mcp add: exited with code 5\n`,
    );
  });

  it("returns 1 without the next step when the add times out", async () => {
    const t = setup(tempDir(), [OK, { status: "timeout" }]);
    assert.equal(await install(t.options), 1);
    assert.equal(
      t.output(),
      `wrote ${t.launcher}\nwrote ${t.manifest}\nclaude mcp add did not finish in 30 s\n`,
    );
  });

  it("overwrites an existing install and repairs the file modes", async () => {
    const home = tempDir();
    const t = setup(home, []);
    assert.equal(await install({ ...t.options, claude: false }), 0);
    chmodSync(t.launcher, 0o644);
    chmodSync(t.manifest, 0o664);
    writeFileSync(t.launcher, "junk");
    writeFileSync(t.manifest, "junk");
    const second = setup(home, []);
    const program: Program = { kind: "source", main: "/other/main.ts" };
    const options = { ...second.options, node: "/usr/bin/node", program };
    assert.equal(await install({ ...options, claude: false }), 0);
    assert.equal(mode(t.launcher), 0o700);
    assert.equal(mode(t.manifest), 0o600);
    assert.equal(
      readFileSync(t.launcher, "utf8"),
      "#!/bin/sh\nexec '/usr/bin/node' '/other/main.ts' host\n",
    );
    assert.equal(readFileSync(t.manifest, "utf8"), nativeManifest(t.launcher, "source"));
  });

  it("makes an existing launcher directory private again", async () => {
    const home = tempDir();
    const dir = join(home, ".local", "share", "foxleash");
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o777);
    const t = setup(home, []);
    assert.equal(await install({ ...t.options, claude: false }), 0);
    assert.equal(mode(dir), 0o700);
  });

  it("writes through a launcher directory that is a symlink", async () => {
    const home = tempDir();
    const other = tempDir();
    mkdirSync(join(home, ".local", "share"), { recursive: true });
    const link = join(home, ".local", "share", "foxleash");
    symlinkSync(other, link);
    const t = setup(home, []);
    assert.equal(await install({ ...t.options, claude: false }), 0);
    assert.equal(readFileSync(join(other, "foxleash-host"), "utf8"), launcherScript(NODE, MAIN));
    const out = setup(home, []);
    assert.equal(await uninstall({ ...out.options, claude: false }), 0);
    assert.equal(out.output(), `removed ${t.manifest}\nremoved ${t.launcher}\n`);
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.deepEqual(readdirSync(other), []);
  });
});

describe("the extension step", { skip: POSIX_SETUP }, () => {
  it("names the add-on's page and launches nothing", async () => {
    const home = tempDir();
    const t = setup(home, [OK, OK]);
    assert.equal(await install({ ...t.options, extension: PAGE }), 0);
    assert.deepEqual(t.calls, [REMOVE, ADD]);
    assert.deepEqual(t.launches, []);
    assert.equal(
      t.output(),
      [
        `wrote ${t.launcher}`,
        `wrote ${t.manifest}`,
        "registered Foxleash with Claude Code",
        MCP_HEADER,
        MCP_CONFIG,
        PAGE_LINE,
        "Next: npm run doctor",
        "",
      ].join("\n"),
    );
    assert.equal(existsSync(join(home, ".cache")), false);
  });

  it("opens a local file as given", async () => {
    const xpi = join(tempDir(), "my foxleash.xpi");
    writeFileSync(xpi, "signed");
    const t = setup(tempDir(), []);
    const extension: ExtensionSource = { kind: "file", path: xpi };
    assert.equal(await install({ ...t.options, claude: false, extension }), 0);
    assert.deepEqual(t.calls, []);
    assert.deepEqual(t.launches, [["firefox", [xpi]]]);
    assert.equal(
      t.output(),
      [
        `wrote ${t.launcher}`,
        `wrote ${t.manifest}`,
        MCP_HEADER,
        MCP_CONFIG,
        `opened ${xpi} in Firefox; confirm the installation there`,
        "Next: npm run doctor",
        "",
      ].join("\n"),
    );
  });

  for (const [name, path] of [
    ["a missing file", (dir: string) => join(dir, "missing.xpi")],
    ["a directory", (dir: string) => dir],
    ["a path through a file", (dir: string) => join(dir, "file.xpi", "x")],
  ] as const) {
    it(`returns 1 for ${name} given as the local file`, async () => {
      const dir = tempDir();
      writeFileSync(join(dir, "file.xpi"), "signed");
      const xpi = path(dir);
      const t = setup(tempDir(), []);
      const extension: ExtensionSource = { kind: "file", path: xpi };
      assert.equal(await install({ ...t.options, claude: false, extension }), 1);
      assert.deepEqual(t.calls, []);
      assert.deepEqual(t.launches, []);
      assert.equal(
        t.output(),
        [
          `wrote ${t.launcher}`,
          `wrote ${t.manifest}`,
          MCP_HEADER,
          MCP_CONFIG,
          `no file at ${xpi}`,
          "",
        ].join("\n"),
      );
      assert.ok(existsSync(t.launcher));
      assert.ok(existsSync(t.manifest));
    });
  }

  it("does nothing for the extension without a source", async () => {
    const home = tempDir();
    const t = setup(home, []);
    assert.equal(await install({ ...t.options, claude: false }), 0);
    assert.deepEqual(t.calls, []);
    assert.deepEqual(t.launches, []);
    assert.equal(
      t.output(),
      [
        `wrote ${t.launcher}`,
        `wrote ${t.manifest}`,
        MCP_HEADER,
        MCP_CONFIG,
        "Next: npm run doctor",
        "",
      ].join("\n"),
    );
  });

  it("prints the file to open and returns 0 when firefox is not on PATH", async () => {
    const xpi = localXpi();
    const t = setup(tempDir(), [], { status: "missing" });
    const extension: ExtensionSource = { kind: "file", path: xpi };
    assert.equal(await install({ ...t.options, claude: false, extension }), 0);
    assert.equal(
      t.output(),
      [
        `wrote ${t.launcher}`,
        `wrote ${t.manifest}`,
        MCP_HEADER,
        MCP_CONFIG,
        `Firefox (firefox) was not found on PATH; open ${xpi} in Firefox to install the extension`,
        "Next: npm run doctor",
        "",
      ].join("\n"),
    );
  });

  it("returns 1 when firefox could not be started", async () => {
    const xpi = localXpi();
    const t = setup(tempDir(), [], { status: "failed", error: "EACCES" });
    const extension: ExtensionSource = { kind: "file", path: xpi };
    assert.equal(await install({ ...t.options, claude: false, extension }), 1);
    assert.equal(
      t.output(),
      [
        `wrote ${t.launcher}`,
        `wrote ${t.manifest}`,
        MCP_HEADER,
        MCP_CONFIG,
        `could not start firefox: EACCES; open ${xpi} in Firefox to install the extension`,
        "",
      ].join("\n"),
    );
  });

  const claudeFailures: [string, RunResult[], Call[]][] = [
    ["the remove times out", [{ status: "timeout" }], [REMOVE]],
    ["the add fails", [OK, { status: "failed", code: 1, stdout: "", stderr: "x" }], [REMOVE, ADD]],
  ];
  for (const [name, results, calls] of claudeFailures) {
    it(`skips the extension and the MCP configuration when ${name}`, async () => {
      const t = setup(tempDir(), results);
      const extension: ExtensionSource = { kind: "file", path: localXpi() };
      assert.equal(await install({ ...t.options, extension }), 1);
      assert.deepEqual(t.calls, calls);
      assert.deepEqual(t.launches, []);
      assert.ok(!t.output().includes(MCP_HEADER), t.output());
    });
  }
});

describe("the MCP configuration", { skip: POSIX_SETUP }, () => {
  const routes: [string, Program, string][] = [
    ["the source", { kind: "source", main: MAIN }, MAIN],
    ["the bundle", { kind: "bundle", file: "" }, ""],
  ];
  for (const [name, given, expectedMain] of routes) {
    for (const [claude, results] of [
      ["without Claude Code", []],
      ["after a registration", [OK, OK]],
      ["when claude is not on PATH", [{ status: "missing" }, { status: "missing" }]],
    ] as const) {
      it(`names node and the program run from ${name} ${claude}`, async () => {
        const home = tempDir();
        const program: Program =
          given.kind === "bundle" ? { kind: "bundle", file: bundleFile("x") } : given;
        const main = expectedMain === "" ? installPaths(home, LINUX).program : expectedMain;
        const t = setup(home, [...results]);
        assert.equal(await install({ ...t.options, claude: results.length > 0, program }), 0);
        const lines = t.output().split("\n");
        const config = lines[lines.indexOf(MCP_HEADER) + 1];
        assert.ok(config !== undefined, t.output());
        assert.deepEqual(JSON.parse(config), {
          mcpServers: { foxleash: { command: NODE, args: [main, "mcp"] } },
        });
      });
    }
  }
});

describe("the bundle route", { skip: POSIX_SETUP }, () => {
  it("copies the bundle and points the launcher and Claude Code at the copy", async () => {
    const home = tempDir();
    const file = bundleFile("#!/usr/bin/env node\nconsole.log(1);\n");
    const t = setup(home, [OK, OK]);
    assert.equal(await install({ ...t.options, program: { kind: "bundle", file } }), 0);
    const copy = installPaths(home, LINUX).program;
    assert.deepEqual(readFileSync(copy), readFileSync(file));
    assert.equal(mode(copy), 0o600);
    assert.equal(readFileSync(t.launcher, "utf8"), launcherScript(NODE, copy));
    assert.deepEqual(t.calls, [
      REMOVE,
      ["claude", claudeAddArgs(NODE, copy), { timeoutMs: 30000 }],
    ]);
    assert.equal(
      t.output(),
      [
        `wrote ${copy}`,
        `wrote ${t.launcher}`,
        `wrote ${t.manifest}`,
        "registered Foxleash with Claude Code",
        MCP_HEADER,
        JSON.stringify({ mcpServers: { foxleash: { command: NODE, args: [copy, "mcp"] } } }),
        "Next: npx foxleash@1.2.3 doctor",
        "",
      ].join("\n"),
    );
    assert.deepEqual(readdirSync(dirname(copy)).sort(), ["foxleash-host", "foxleash.mjs"]);
  });

  const releases: [string, NewestRelease, string[]][] = [
    [
      "is older than the newest release",
      { ok: true, version: "1.3.0" },
      [
        "Foxleash 1.2.3 is older than the newest release, 1.3.0. npx runs an older release when your npm configuration has a release-age limit (min-release-age or before) and the newest release is younger than it. To get 1.3.0 now, which skips your limit for Foxleash, run:",
        "npx --min-release-age=0 foxleash@1.3.0 setup",
        "With before in your npm configuration, use --before=2099-01-01 in place of --min-release-age=0. With a limit of 14 days or less you can also wait: the release npx gives you works with the current add-on.",
      ],
    ],
    ["is the newest release", { ok: true, version: "1.2.3" }, []],
    ["is newer than the newest release", { ok: true, version: "1.2.2" }, []],
    [
      "cannot ask npm",
      { ok: false, reason: "npm is not on PATH" },
      ["could not ask npm for the newest release: npm is not on PATH"],
    ],
  ];
  for (const [name, newest, lines] of releases) {
    it(`says before its last line when it ${name}`, async () => {
      const home = tempDir();
      const t = setup(home, []);
      const lookups: string[] = [];
      const newestRelease = async (): Promise<NewestRelease> => {
        lookups.push("lookup");
        return newest;
      };
      const program: Program = { kind: "bundle", file: bundleFile("x") };
      assert.equal(
        await install({ ...t.options, claude: false, extension: PAGE, program, newestRelease }),
        0,
      );
      assert.deepEqual(lookups, ["lookup"]);
      assert.ok(
        t
          .output()
          .endsWith([PAGE_LINE, ...lines, "Next: npx foxleash@1.2.3 doctor", ""].join("\n")),
        t.output(),
      );
    });
  }

  it("asks npm nothing when setup fails before its end", async () => {
    const failed = async (): Promise<NewestRelease> => assert.fail("asked npm after a failure");
    const program: Program = { kind: "bundle", file: bundleFile("x") };
    const claude = setup(tempDir(), [OK, { status: "failed", code: 1, stdout: "", stderr: "x" }]);
    assert.equal(await install({ ...claude.options, program, newestRelease: failed }), 1);
    const xpi = setup(tempDir(), []);
    const extension: ExtensionSource = { kind: "file", path: join(tempDir(), "missing.xpi") };
    assert.equal(
      await install({ ...xpi.options, claude: false, extension, program, newestRelease: failed }),
      1,
    );
    assert.ok(!xpi.output().includes("Next:"), xpi.output());
  });

  it("admits only the release add-on id, also over a setup from a checkout", async () => {
    const home = tempDir();
    assert.equal(await install({ ...setup(home, []).options, claude: false }), 0);
    const t = setup(home, []);
    assert.deepEqual(JSON.parse(readFileSync(t.manifest, "utf8")).allowed_extensions, [
      "foxleash@mattiasw.com",
      "foxleash-dev@mattiasw.com",
    ]);
    const program: Program = { kind: "bundle", file: bundleFile("x") };
    assert.equal(await install({ ...t.options, claude: false, program }), 0);
    assert.deepEqual(JSON.parse(readFileSync(t.manifest, "utf8")), {
      name: "foxleash",
      description: "Foxleash native messaging host",
      path: t.launcher,
      type: "stdio",
      allowed_extensions: ["foxleash@mattiasw.com"],
    });
  });

  it("makes the copy 0600 under a umask that removes the owner's write bit", async () => {
    const home = tempDir();
    const program: Program = { kind: "bundle", file: bundleFile("x") };
    // The folders exist first: under this umask, mkdir would make ones no file can go into.
    assert.equal(await install({ ...setup(home, []).options, claude: false }), 0);
    const t = setup(home, []);
    const previous = process.umask(0o277);
    try {
      assert.equal(await install({ ...t.options, claude: false, program }), 0);
    } finally {
      process.umask(previous);
    }
    assert.equal(mode(installPaths(home, LINUX).program), 0o600);
  });

  it("closes the copy it wrote", async () => {
    const home = tempDir();
    const program: Program = { kind: "bundle", file: bundleFile("x") };
    // The first run opens whatever Node opens once, so the second shows only what install leaks.
    assert.equal(await install({ ...setup(home, []).options, claude: false, program }), 0);
    const before = readdirSync("/dev/fd").length;
    assert.equal(await install({ ...setup(home, []).options, claude: false, program }), 0);
    assert.equal(readdirSync("/dev/fd").length, before);
  });

  it("replaces an existing copy", async () => {
    const home = tempDir();
    const first: Program = { kind: "bundle", file: bundleFile("old") };
    const second: Program = { kind: "bundle", file: bundleFile("new") };
    assert.equal(await install({ ...setup(home, []).options, claude: false, program: first }), 0);
    chmodSync(installPaths(home, LINUX).program, 0o644);
    assert.equal(await install({ ...setup(home, []).options, claude: false, program: second }), 0);
    assert.equal(readFileSync(installPaths(home, LINUX).program, "utf8"), "new");
    assert.equal(mode(installPaths(home, LINUX).program), 0o600);
  });

  it("works when run from the installed copy itself", async () => {
    const home = tempDir();
    const first: Program = { kind: "bundle", file: bundleFile("same") };
    assert.equal(await install({ ...setup(home, []).options, claude: false, program: first }), 0);
    const copy = installPaths(home, LINUX).program;
    const self: Program = { kind: "bundle", file: copy };
    assert.equal(await install({ ...setup(home, []).options, claude: false, program: self }), 0);
    assert.equal(readFileSync(copy, "utf8"), "same");
    assert.deepEqual(readdirSync(dirname(copy)).sort(), ["foxleash-host", "foxleash.mjs"]);
  });

  it("replaces a symlink at the copy's name without writing through it", async () => {
    const home = tempDir();
    const target = join(tempDir(), "target");
    writeFileSync(target, "theirs");
    const copy = installPaths(home, LINUX).program;
    mkdirSync(dirname(copy), { recursive: true });
    symlinkSync(target, copy);
    const program: Program = { kind: "bundle", file: bundleFile("ours") };
    assert.equal(await install({ ...setup(home, []).options, claude: false, program }), 0);
    assert.ok(lstatSync(copy).isFile());
    assert.equal(readFileSync(copy, "utf8"), "ours");
    assert.equal(readFileSync(target, "utf8"), "theirs");
  });

  it("fails before the launcher when a directory holds the copy's name", async () => {
    const home = tempDir();
    const copy = installPaths(home, LINUX).program;
    mkdirSync(copy, { recursive: true });
    const t = setup(home, []);
    const program: Program = { kind: "bundle", file: bundleFile("x") };
    await assert.rejects(install({ ...t.options, claude: false, program }), { code: "EISDIR" });
    assert.deepEqual(readdirSync(dirname(copy)), ["foxleash.mjs"]);
    assert.equal(existsSync(t.manifest), false);
    assert.equal(t.output(), "");
  });

  it("copies nothing from the source", async () => {
    const home = tempDir();
    const t = setup(home, []);
    assert.equal(await install({ ...t.options, claude: false }), 0);
    assert.equal(existsSync(installPaths(home, LINUX).program), false);
    assert.equal(programPath({ kind: "source", main: MAIN }, home, LINUX), MAIN);
  });

  it("removes the copy at uninstall", async () => {
    const home = tempDir();
    const program: Program = { kind: "bundle", file: bundleFile("x") };
    assert.equal(await install({ ...setup(home, []).options, claude: false, program }), 0);
    const t = setup(home, []);
    assert.equal(await uninstall({ ...t.options, claude: false }), 0);
    const copy = installPaths(home, LINUX).program;
    assert.equal(t.output(), `removed ${t.manifest}\nremoved ${t.launcher}\nremoved ${copy}\n`);
    assert.equal(existsSync(dirname(copy)), false);
  });
});

describe("a HOME that is not absolute", () => {
  for (const home of ["", "relative/home"]) {
    for (const name of ["install", "install from the bundle", "uninstall"]) {
      it(`makes ${name} refuse ${JSON.stringify(home)}`, async () => {
        const cwd = tempDir();
        const previous = process.cwd();
        const file = bundleFile("x");
        process.chdir(cwd);
        try {
          const t = setup(home, []);
          const program: Program = { kind: "bundle", file };
          const code =
            name === "uninstall"
              ? await uninstall(t.options)
              : await install(name === "install" ? t.options : { ...t.options, program });
          assert.equal(code, 1);
          assert.equal(t.output(), `HOME is not an absolute path: ${JSON.stringify(home)}\n`);
          assert.deepEqual(t.calls, []);
          assert.deepEqual(readdirSync(cwd), []);
        } finally {
          process.chdir(previous);
        }
      });
    }
  }
});

describe("a HOME owned by another user", { skip: POSIX_SETUP }, () => {
  for (const name of ["install", "install from the bundle", "uninstall"]) {
    it(`makes ${name} refuse it`, async () => {
      const home = tempDir();
      const t = setup(home, []);
      const options = { ...t.options, uid: statSync(home).uid + 1 };
      const program: Program = { kind: "bundle", file: bundleFile("x") };
      const code =
        name === "uninstall"
          ? await uninstall(options)
          : await install(name === "install" ? options : { ...options, program });
      assert.equal(code, 1);
      assert.equal(t.output(), `HOME belongs to another user: ${JSON.stringify(home)}\n`);
      assert.deepEqual(t.calls, []);
      assert.deepEqual(readdirSync(home), []);
    });
  }
});

describe("uninstall", { skip: POSIX_SETUP }, () => {
  const outcomes: [RunResult, string][] = [
    [OK, "removed the Claude Code registration"],
    [{ status: "missing" }, "claude is not on PATH; registration not touched"],
    [
      {
        status: "failed",
        code: 1,
        stdout: "",
        stderr: '  No MCP server named "foxleash" in user scope\n',
      },
      'claude mcp remove: No MCP server named "foxleash" in user scope',
    ],
    [{ status: "timeout" }, "claude mcp remove did not finish in 30 s; registration unknown"],
  ];
  for (const [result, line] of outcomes) {
    it(`removes the files and reports a ${result.status} remove`, async () => {
      const home = tempDir();
      await install({ ...setup(home, []).options, claude: false });
      const t = setup(home, [result]);
      assert.equal(await uninstall(t.options), 0);
      assert.deepEqual(t.calls, [REMOVE]);
      assert.equal(t.output(), `${line}\nremoved ${t.manifest}\nremoved ${t.launcher}\n`);
      assert.equal(existsSync(t.manifest), false);
      assert.equal(existsSync(t.launcher), false);
      assert.equal(existsSync(join(home, ".local", "share", "foxleash")), false);
      assert.ok(statSync(join(home, ".mozilla", "native-messaging-hosts")).isDirectory());
    });
  }

  it("prints the exit code when a failed remove printed nothing", async () => {
    const t = setup(tempDir(), [{ status: "failed", code: 4, stdout: "", stderr: "" }]);
    assert.equal(await uninstall(t.options), 0);
    assert.equal(
      t.output(),
      "claude mcp remove: exited with code 4\nthe native host was not installed\n",
    );
  });

  it("never runs claude with claude false", async () => {
    const home = tempDir();
    await install({ ...setup(home, []).options, claude: false });
    const t = setup(home, []);
    assert.equal(await uninstall({ ...t.options, claude: false }), 0);
    assert.deepEqual(t.calls, []);
    assert.equal(t.output(), `removed ${t.manifest}\nremoved ${t.launcher}\n`);
    assert.equal(existsSync(t.manifest), false);
    assert.equal(existsSync(t.launcher), false);
  });

  it("says so when nothing was installed", async () => {
    const t = setup(tempDir(), []);
    assert.equal(await uninstall({ ...t.options, claude: false }), 0);
    assert.equal(t.output(), "the native host was not installed\n");
  });

  it("keeps the launcher directory when it holds another file", async () => {
    const home = tempDir();
    await install({ ...setup(home, []).options, claude: false });
    const t = setup(home, []);
    const kept = join(home, ".local", "share", "foxleash", "other");
    writeFileSync(kept, "mine");
    assert.equal(await uninstall({ ...t.options, claude: false }), 0);
    assert.equal(existsSync(t.launcher), false);
    assert.equal(readFileSync(kept, "utf8"), "mine");
  });

  it("removes a dangling symlink at the launcher path", async () => {
    const home = tempDir();
    const t = setup(home, []);
    mkdirSync(join(home, ".local", "share", "foxleash"), { recursive: true });
    symlinkSync(join(home, "missing"), t.launcher);
    assert.equal(await uninstall({ ...t.options, claude: false }), 0);
    assert.equal(t.output(), `removed ${t.launcher}\n`);
    assert.throws(() => lstatSync(t.launcher), { code: "ENOENT" });
  });

  it("rethrows an error other than a missing file", async () => {
    const home = tempDir();
    const t = setup(home, []);
    mkdirSync(t.manifest, { recursive: true });
    await assert.rejects(uninstall({ ...t.options, claude: false }), { code: UNLINK_FOLDER });
  });

  it("rethrows an error other than a missing or non-empty directory", async () => {
    const home = tempDir();
    const t = setup(home, []);
    mkdirSync(join(home, ".local", "share", "foxleash"), { recursive: true });
    chmodSync(join(home, ".local", "share"), 0o500);
    try {
      await assert.rejects(uninstall({ ...t.options, claude: false }), { code: "EACCES" });
    } finally {
      chmodSync(join(home, ".local", "share"), 0o700);
    }
  });
});

describe("on macOS", { skip: POSIX_SETUP }, () => {
  it("puts the manifest under the account's home and Foxleash's files under HOME", () => {
    const own = "/Users/b/Library/Application Support/foxleash";
    for (const osHome of ["/Users/b", "/Users/a"]) {
      assert.deepEqual(installPaths("/Users/b", { platform: "darwin", osHome }), {
        launcher: `${own}/foxleash-host`,
        manifest: `${osHome}/Library/Application Support/Mozilla/NativeMessagingHosts/foxleash.json`,
        program: `${own}/foxleash.mjs`,
      });
    }
  });

  it("writes there with one home folder, and says nothing about homes", async () => {
    const home = tempDir();
    const t = macSetup(home, home);
    assert.equal(await install(t.options), 0);
    assert.equal(readFileSync(t.launcher, "utf8"), launcherScript(NODE, MAIN));
    assert.deepEqual(JSON.parse(readFileSync(t.manifest, "utf8")).path, t.launcher);
    assert.equal(mode(dirname(t.launcher)), 0o700);
    assert.equal(mode(t.manifest), 0o600);
    assert.equal(
      t.output(),
      [
        `wrote ${t.launcher}`,
        `wrote ${t.manifest}`,
        MCP_HEADER,
        MCP_CONFIG,
        "Next: npm run doctor",
        "",
      ].join("\n"),
    );
  });

  it("names both folders when HOME is not the account's home folder", async () => {
    const home = tempDir();
    const osHome = tempDir();
    const t = macSetup(home, osHome);
    assert.equal(await install(t.options), 0);
    assert.ok(t.manifest.startsWith(`${osHome}/Library/`));
    assert.ok(t.launcher.startsWith(`${home}/Library/`));
    assert.ok(existsSync(t.manifest) && existsSync(t.launcher));
    assert.equal(
      t.output(),
      [
        `wrote ${t.launcher}`,
        `wrote ${t.manifest}`,
        `HOME is ${home}, but your account's home folder is ${osHome}: Firefox reads the native manifest from ${osHome}, and Foxleash keeps its own files in ${home}`,
        MCP_HEADER,
        MCP_CONFIG,
        "Next: npm run doctor",
        "",
      ].join("\n"),
    );
  });

  it("accepts a HOME and Library that others can read but not write", async () => {
    const home = tempDir();
    mkdirSync(join(home, "Library"), { mode: 0o755 });
    chmodSync(join(home, "Library"), 0o755);
    chmodSync(home, 0o755);
    const t = macSetup(home, tempDir());
    assert.equal(await install(t.options), 0);
    assert.ok(existsSync(t.launcher));
  });

  it("names the launcher by its real path when HOME is a symlink", async () => {
    const osHome = tempDir();
    const shared = tempDir();
    chmodSync(shared, 0o777);
    const home = join(shared, "home");
    symlinkSync(osHome, home);
    const own = join(osHome, "Library", "Application Support", "foxleash");
    assert.deepEqual(installPaths(home, { platform: "darwin", osHome }), {
      launcher: join(own, "foxleash-host"),
      manifest: join(
        osHome,
        "Library/Application Support/Mozilla/NativeMessagingHosts/foxleash.json",
      ),
      program: join(own, "foxleash.mjs"),
    });
    const t = macSetup(home, osHome);
    assert.equal(await install(t.options), 0);
    assert.equal(JSON.parse(readFileSync(t.manifest, "utf8")).path, join(own, "foxleash-host"));
    assert.ok(existsSync(join(own, "foxleash-host")));
  });

  it("refuses a folder above HOME that others can write", async () => {
    const shared = tempDir();
    chmodSync(shared, 0o757);
    const home = join(shared, "home");
    mkdirSync(home, { mode: 0o700 });
    const osHome = tempDir();
    const t = macSetup(home, osHome);
    assert.equal(await install(t.options), 1);
    assert.equal(
      t.output(),
      `${shared} can be written by other users (mode 0757), and every Firefox of this account would run the launcher below it\n`,
    );
    assert.equal(existsSync(join(home, "Library")), false);
    assert.deepEqual(readdirSync(osHome), []);
  });

  it("accepts a folder above HOME that everyone can write when it is sticky", async () => {
    const shared = tempDir();
    chmodSync(shared, 0o1777);
    const home = join(shared, "home");
    mkdirSync(home, { mode: 0o700 });
    const t = macSetup(home, tempDir());
    assert.equal(await install(t.options), 0);
    assert.ok(existsSync(t.launcher));
  });

  it("trusts a folder above HOME only when it is root's or yours", () => {
    const uid = processUid();
    assert.equal(aboveHomeProblem({ uid: 0, mode: 0o40755 }, uid), undefined);
    assert.equal(aboveHomeProblem({ uid, mode: 0o40700 }, uid), undefined);
    assert.equal(
      aboveHomeProblem({ uid: uid + 1, mode: 0o40755 }, uid),
      `belongs to uid ${uid + 1}, not you (uid ${uid}) or root`,
    );
  });

  for (const [name, level, prepare, reason] of [
    [
      "HOME writable by others",
      "",
      (path: string) => chmodSync(path, 0o777),
      "can be written by other users (mode 0777)",
    ],
    [
      "a Library writable by others",
      "Library",
      (path: string) => {
        mkdirSync(path);
        chmodSync(path, 0o777);
      },
      "can be written by other users (mode 0777)",
    ],
    [
      "an Application Support writable by its group",
      "Library/Application Support",
      (path: string) => {
        mkdirSync(path, { recursive: true });
        chmodSync(path, 0o775);
      },
      "can be written by other users (mode 0775)",
    ],
    [
      "a foxleash folder writable by others",
      "Library/Application Support/foxleash",
      (path: string) => {
        mkdirSync(path, { recursive: true });
        chmodSync(path, 0o702);
      },
      "can be written by other users (mode 0702)",
    ],
    [
      "an Application Support that is a symlink",
      "Library/Application Support",
      (path: string) => {
        mkdirSync(dirname(path), { recursive: true });
        symlinkSync(tempDir(), path);
      },
      "is not a directory",
    ],
  ] as const) {
    it(`refuses ${name} when HOME is not the account's home folder`, async () => {
      const home = tempDir();
      const osHome = tempDir();
      const folder = level === "" ? home : join(home, level);
      prepare(folder);
      const t = macSetup(home, osHome);
      assert.equal(await install({ ...t.options, claude: true }), 1);
      assert.equal(
        t.output(),
        `${folder} ${reason}, and every Firefox of this account would run the launcher below it\n`,
      );
      assert.deepEqual(t.calls, []);
      assert.equal(existsSync(t.launcher), false);
      assert.deepEqual(readdirSync(osHome), []);
    });
  }

  it("checks no folder below HOME when HOME is the account's home folder", async () => {
    const home = tempDir();
    mkdirSync(join(home, "Library"));
    chmodSync(join(home, "Library"), 0o777);
    const t = macSetup(home, home);
    assert.equal(await install(t.options), 0);
  });

  it("prints how to install a local .xpi instead of starting Firefox", async () => {
    const xpi = localXpi();
    const home = tempDir();
    const t = macSetup(home, home);
    const extension: ExtensionSource = { kind: "file", path: xpi };
    assert.equal(await install({ ...t.options, extension }), 0);
    assert.deepEqual(t.launches, []);
    assert.ok(
      t
        .output()
        .endsWith(`Open ${xpi} in Firefox to install the extension\nNext: npm run doctor\n`),
      t.output(),
    );
  });

  it("still refuses a missing .xpi", async () => {
    const xpi = join(tempDir(), "missing.xpi");
    const home = tempDir();
    const t = macSetup(home, home);
    assert.equal(await install({ ...t.options, extension: { kind: "file", path: xpi } }), 1);
    assert.deepEqual(t.launches, []);
    assert.ok(t.output().endsWith(`no file at ${xpi}\n`), t.output());
  });

  for (const homes of ["one home folder", "two home folders"]) {
    it(`removes the files and the empty runtime folders at uninstall, with ${homes}`, async () => {
      const home = tempDir();
      const osHome = homes === "one home folder" ? home : tempDir();
      const program: Program = { kind: "bundle", file: bundleFile("x") };
      const t = macSetup(home, osHome);
      assert.equal(await install({ ...t.options, program }), 0);
      const support = join(osHome, "Library", "Application Support");
      mkdirSync(join(support, "foxleash", "run"), { recursive: true, mode: 0o700 });
      const u = macSetup(home, osHome);
      assert.equal(await uninstall(u.options), 0);
      const copy = join(dirname(t.launcher), "foxleash.mjs");
      assert.equal(u.output(), `removed ${t.manifest}\nremoved ${t.launcher}\nremoved ${copy}\n`);
      assert.equal(existsSync(join(support, "foxleash")), false);
      assert.equal(existsSync(dirname(t.launcher)), false);
      assert.ok(existsSync(dirname(t.manifest)));
    });
  }

  it("keeps a runtime folder that still holds a socket", async () => {
    const home = tempDir();
    const osHome = tempDir();
    const t = macSetup(home, osHome);
    assert.equal(await install(t.options), 0);
    const run = join(osHome, "Library", "Application Support", "foxleash", "run");
    mkdirSync(run, { recursive: true, mode: 0o700 });
    writeFileSync(join(run, "123.sock"), "");
    assert.equal(await uninstall(macSetup(home, osHome).options), 0);
    assert.ok(existsSync(join(run, "123.sock")));
    assert.equal(existsSync(t.launcher), false);
    assert.equal(existsSync(dirname(t.launcher)), false);
  });
});

describe("the paths and files setup writes, as text", () => {
  it("puts Linux's launcher, program and manifest under HOME", () => {
    assert.deepEqual(installPaths("/home/a", LINUX), {
      launcher: "/home/a/.local/share/foxleash/foxleash-host",
      manifest: "/home/a/.mozilla/native-messaging-hosts/foxleash.json",
      program: "/home/a/.local/share/foxleash/foxleash.mjs",
    });
  });

  it("puts macOS's manifest under the account's home and the rest under HOME", () => {
    const missing = "/nonexistent/foxleash-home";
    assert.deepEqual(installPaths(missing, { platform: "darwin", osHome: "/Users/a" }), {
      launcher: `${missing}/Library/Application Support/foxleash/foxleash-host`,
      manifest: "/Users/a/Library/Application Support/Mozilla/NativeMessagingHosts/foxleash.json",
      program: `${missing}/Library/Application Support/foxleash/foxleash.mjs`,
    });
  });

  it("runs the checkout's main.ts, or the installed copy of the bundle", () => {
    assert.equal(programPath({ kind: "source", main: MAIN }, "/home/a", LINUX), MAIN);
    assert.equal(
      programPath({ kind: "bundle", file: "/x/foxleash.mjs" }, "/home/a", LINUX),
      "/home/a/.local/share/foxleash/foxleash.mjs",
    );
  });

  it("writes a launcher that quotes both paths", () => {
    assert.equal(
      launcherScript(NODE, MAIN),
      `#!/bin/sh\nexec ${QUOTED_NODE} ${QUOTED_MAIN} host\n`,
    );
  });

  it("admits the development build only from a checkout", () => {
    const source: unknown = JSON.parse(nativeManifest("/l", "source"));
    const bundle: unknown = JSON.parse(nativeManifest("/l", "bundle"));
    assert.deepEqual(source, {
      name: "foxleash",
      description: "Foxleash native messaging host",
      path: "/l",
      type: "stdio",
      allowed_extensions: ["foxleash@mattiasw.com", "foxleash-dev@mattiasw.com"],
    });
    assert.deepEqual(bundle, {
      name: "foxleash",
      description: "Foxleash native messaging host",
      path: "/l",
      type: "stdio",
      allowed_extensions: ["foxleash@mattiasw.com"],
    });
  });

  it("trusts a folder above HOME only when root's or the user's and not open, unless sticky", () => {
    assert.equal(aboveHomeProblem({ uid: 0, mode: 0o40755 }, 501), undefined);
    assert.equal(aboveHomeProblem({ uid: 501, mode: 0o40700 }, 501), undefined);
    assert.equal(aboveHomeProblem({ uid: 0, mode: 0o41777 }, 501), undefined);
    assert.equal(
      aboveHomeProblem({ uid: 502, mode: 0o40755 }, 501),
      "belongs to uid 502, not you (uid 501) or root",
    );
    assert.equal(
      aboveHomeProblem({ uid: 0, mode: 0o40777 }, 501),
      "can be written by other users (mode 0777)",
    );
    assert.equal(
      aboveHomeProblem({ uid: 0, mode: 0o40775 }, 501),
      "can be written by other users (mode 0775)",
    );
  });
});

describe("setup and uninstall of the bundle, on every system", () => {
  it("copies the bundle, writes the launcher and manifest, and removes them again", async () => {
    const home = tempDir();
    // As the system reports HOME's owner: setup refuses a HOME of another account.
    const owner = statSync(home).uid;
    const file = bundleFile("#!/usr/bin/env node\nconsole.log(1);\n");
    const t = setup(home, [OK, OK]);
    const code = await install({
      ...t.options,
      uid: owner,
      program: { kind: "bundle", file },
      extension: PAGE,
      newestRelease: async () => ({ ok: false, reason: "npm is not on PATH" }),
    });
    assert.equal(code, 0, t.output());
    const copy = installPaths(home, LINUX).program;
    assert.deepEqual(readFileSync(copy), readFileSync(file));
    assert.equal(readFileSync(t.launcher, "utf8"), launcherScript(NODE, copy));
    assert.equal(readFileSync(t.manifest, "utf8"), nativeManifest(t.launcher, "bundle"));
    assert.equal(
      t.output(),
      [
        `wrote ${copy}`,
        `wrote ${t.launcher}`,
        `wrote ${t.manifest}`,
        "registered Foxleash with Claude Code",
        MCP_HEADER,
        JSON.stringify({ mcpServers: { foxleash: { command: NODE, args: [copy, "mcp"] } } }),
        PAGE_LINE,
        "could not ask npm for the newest release: npm is not on PATH",
        "Next: npx foxleash@1.2.3 doctor",
        "",
      ].join("\n"),
    );

    const removal = setup(home, [{ status: "failed", code: 1, stdout: "", stderr: "no server" }]);
    assert.equal(await uninstall({ ...removal.options, uid: owner }), 0);
    assert.equal(
      removal.output(),
      [
        "claude mcp remove: no server",
        `removed ${t.manifest}`,
        `removed ${t.launcher}`,
        `removed ${copy}`,
        "",
      ].join("\n"),
    );
    assert.equal(existsSync(dirname(t.launcher)), false);
  });

  it("names a local extension file that is not there", async () => {
    const home = tempDir();
    const t = setup(home, []);
    const missing = join(home, "missing.xpi");
    const code = await install({
      ...t.options,
      uid: statSync(home).uid,
      claude: false,
      extension: { kind: "file", path: missing },
    });
    assert.equal(code, 1);
    assert.ok(t.output().includes(missing), t.output());
  });
});

describe("setup and uninstall on Windows", { skip: OFF_WINDOWS }, () => {
  const HOME = "C:\\root\\home";
  const LOCAL = "C:\\root\\home\\AppData\\Local";
  const WINDOWS: WindowsSystem = { platform: "win32", osHome: HOME, localAppData: LOCAL };
  const NODE_EXE = "C:\\Program Files\\nodejs\\node.exe";
  const paths = windowsHostPaths(LOCAL);
  const OWN = "C:\\root\\home\\AppData\\Local\\foxleash";
  const HOSTS = `${OWN}\\hosts`;
  const KEY = "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\foxleash";
  const REG = "C:\\Windows\\System32\\reg.exe";
  const CLAUDE = "C:\\root\\bin\\claude.exe";

  it("writes the program, the launcher and the manifest before the registry value", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      writeFileSync(CLAUDE, "");
      const file = bundleFile("bundle");
      const xpi = localXpi();
      const t = windowsSetup({
        reg: (args) => {
          // The value names a manifest whose launcher and program are already there.
          assert.deepEqual(
            [paths.program, paths.launcher, paths.manifest].map((name) => existsSync(name)),
            [true, true, true],
            args.join(" "),
          );
          return OK;
        },
      });
      const program: Program = { kind: "bundle", file };
      const code = await install({
        ...t.options,
        program,
        claude: true,
        extension: { kind: "file", path: xpi },
      });
      assert.equal(code, 0, t.output());
      assert.equal(readFileSync(paths.program, "utf8"), "bundle");
      assert.equal(
        readFileSync(paths.launcher, "utf8"),
        windowsLauncherScript(NODE_EXE, paths.program, paths.folder),
      );
      assert.equal(
        readFileSync(paths.manifest, "utf8"),
        nativeManifest("foxleash-host.bat", "bundle"),
      );
      assert.deepEqual(
        t.calls.filter(([command]) => command === REG),
        [
          [
            REG,
            ["add", KEY, "/ve", "/t", "REG_SZ", "/d", paths.manifest, "/f"],
            { timeoutMs: 5000 },
          ],
        ],
      );
      assert.deepEqual(
        t.calls.filter(([command]) => command === CLAUDE),
        [
          [CLAUDE, REMOVE[1], { timeoutMs: 30000 }],
          [CLAUDE, claudeAddArgs(NODE_EXE, paths.program), { timeoutMs: 30000 }],
        ],
      );
      assert.equal(
        t.output(),
        [
          `wrote ${paths.program}`,
          `wrote ${paths.launcher}`,
          `wrote ${paths.manifest}`,
          `registered ${paths.manifest} in ${KEY}`,
          "registered Foxleash with Claude Code",
          MCP_HEADER,
          JSON.stringify({
            mcpServers: { foxleash: { command: NODE_EXE, args: [paths.program, "mcp"] } },
          }),
          `Open ${xpi} in Firefox to install the extension`,
          "Next: npx.cmd foxleash@1.2.3 doctor",
          "",
        ].join("\n"),
      );
      assert.deepEqual(t.launches, []);
    });
  });

  it("checks LOCALAPPDATA, the folders above it in the profile, its two levels and the runtime folder's, each once", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      const t = windowsSetup();
      assert.equal(await install(t.options), 0, t.output());
      assert.deepEqual(t.icacls, [`${HOME}\\AppData`, LOCAL, OWN, paths.folder, HOSTS]);
      assert.equal(statSync(HOSTS).isDirectory(), true);
    });
  });

  it("refuses a folder between the profile and LOCALAPPDATA open to another account", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      const t = windowsSetup({ dacls: { [`${HOME}\\AppData`]: `${PRIVATE_DACL}(A;;FA;;;BU)` } });
      assert.equal(await install(t.options), 1);
      assert.equal(
        t.output(),
        `${HOME}\\AppData is open to other accounts (BU); Foxleash keeps its launcher and keys only in folders no other account can open\n`,
      );
      assert.equal(existsSync(paths.launcher), false);
    });
  });

  it("rewrites the launcher only when its text changes", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      assert.equal(await install(windowsSetup().options), 0);
      const old = new Date(2020, 0, 1);
      utimesSync(paths.launcher, old, old);
      const again = windowsSetup();
      assert.equal(await install(again.options), 0, again.output());
      assert.ok(again.output().includes(`${paths.launcher} is up to date\n`), again.output());
      assert.equal(statSync(paths.launcher).mtimeMs, old.getTime());
      const other = windowsSetup();
      assert.equal(await install({ ...other.options, node: "D:\\node\\node.exe" }), 0);
      assert.ok(other.output().includes(`wrote ${paths.launcher}\n`), other.output());
      assert.notEqual(statSync(paths.launcher).mtimeMs, old.getTime());
      assert.equal(
        readFileSync(paths.launcher, "utf8"),
        windowsLauncherScript("D:\\node\\node.exe", MAIN, paths.folder),
      );
    });
  });

  it("refuses a Node.js path holding %, before anything else", async () => {
    await inWindowsRoot(async () => {
      const t = windowsSetup();
      assert.equal(await install({ ...t.options, node: "C:\\100%\\node.exe" }), 1);
      assert.equal(
        t.output(),
        'cannot set up the native host: Node.js "C:\\\\100%\\\\node.exe" holds "%", which cmd.exe expands as a variable, even inside quotes, on the command line Firefox starts the launcher with\n',
      );
      assert.deepEqual(readdirSync("."), []);
      assert.deepEqual(t.calls, []);
    });
  });

  it("refuses a checkout's main.ts holding %, which the launcher names literally", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      const t = windowsSetup();
      const main = "C:\\src\\100%\\main.ts";
      assert.equal(await install({ ...t.options, program: { kind: "source", main } }), 1);
      assert.equal(
        t.output(),
        `cannot set up the native host: the program ${JSON.stringify(main)} holds "%", which cmd.exe expands as a variable, even inside quotes, on the command line Firefox starts the launcher with\n`,
      );
    });
  });

  it("refuses a LOCALAPPDATA it cannot even look at", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      // Over 255 bytes in one name: stat fails with ENAMETOOLONG, not ENOENT.
      const local = `C:\\root\\${"a".repeat(300)}`;
      const t = windowsSetup();
      const system: WindowsSystem = { ...WINDOWS, localAppData: local };
      assert.equal(await install({ ...t.options, system }), 1);
      assert.equal(t.output(), `cannot set up the native host: ${local} does not exist\n`);
    });
  });

  it("refuses a folder it cannot create", {
    skip: process.getuid?.() === 0 && "root creates folders in a read-only folder",
  }, async () => {
    await inWindowsRoot(async () => {
      makeHome();
      const t = windowsSetup();
      chmodSync(".", 0o500);
      try {
        assert.equal(await install(t.options), 1);
      } finally {
        chmodSync(".", 0o700);
      }
      assert.equal(t.output(), `cannot set up the native host: ${OWN} cannot be created: EACCES\n`);
    });
  });

  it("stops when it cannot copy the program, before the launcher", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      mkdirSync(OWN);
      mkdirSync(paths.folder);
      mkdirSync(paths.program);
      const t = windowsSetup();
      const program: Program = { kind: "bundle", file: bundleFile("x") };
      assert.equal(await install({ ...t.options, program }), 1);
      assert.equal(
        t.output(),
        `could not write ${paths.program}: EISDIR; quit Firefox and run setup again\n`,
      );
      assert.equal(existsSync(paths.launcher), false);
    });
  });

  it("refuses a home folder that does not exist", async () => {
    await inWindowsRoot(async () => {
      const t = windowsSetup();
      assert.equal(await install(t.options), 1);
      assert.equal(t.output(), 'your home folder "C:\\\\root\\\\home" does not exist\n');
      assert.deepEqual(readdirSync("."), []);
    });
  });

  it("refuses a LOCALAPPDATA that does not exist", async () => {
    await inWindowsRoot(async () => {
      mkdirSync(HOME);
      const t = windowsSetup();
      assert.equal(await install(t.options), 1);
      assert.equal(t.output(), `cannot set up the native host: ${LOCAL} does not exist\n`);
      assert.deepEqual(readdirSync("."), [HOME]);
    });
  });

  it("refuses a link where it makes a folder", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      mkdirSync("elsewhere");
      symlinkSync("elsewhere", OWN);
      const t = windowsSetup();
      assert.equal(await install(t.options), 1);
      assert.equal(t.output(), `cannot set up the native host: ${OWN} is a link, not a folder\n`);
      assert.deepEqual(t.calls, []);
    });
  });

  it("refuses a folder open to another account, naming it, and writes no file", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      const t = windowsSetup({ dacls: { [OWN]: `${PRIVATE_DACL}(A;OICI;FA;;;BU)` } });
      assert.equal(await install(t.options), 1);
      assert.equal(
        t.output(),
        `${OWN} is open to other accounts (BU); Foxleash keeps its launcher and keys only in folders no other account can open\n`,
      );
      assert.equal(existsSync(paths.launcher) || existsSync(paths.manifest), false);
      assert.equal(
        t.calls.some(([command]) => command === REG),
        false,
      );
    });
  });

  it("warns for a folder it cannot check and goes on", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      const t = windowsSetup({ dacls: { [LOCAL]: "D:(X;;FA;;;BU)" } });
      assert.equal(await install(t.options), 0, t.output());
      assert.ok(
        t
          .output()
          .startsWith(
            `warning: could not check who can open ${LOCAL}: the folder's access list has an entry of type X\nwrote ${paths.launcher}\n`,
          ),
        t.output(),
      );
    });
  });

  it("refuses a runtime folder that is a link", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      mkdirSync(OWN);
      mkdirSync(paths.folder);
      mkdirSync("elsewhere");
      symlinkSync("elsewhere", HOSTS);
      const t = windowsSetup();
      assert.equal(await install(t.options), 1);
      assert.equal(
        t.output(),
        `The Foxleash runtime folder ${HOSTS} is a link, not a folder; remove it and try again.\n`,
      );
    });
  });

  it("stops at a file it cannot write, and writes no registry value", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      mkdirSync(paths.manifest);
      const t = windowsSetup();
      assert.equal(await install(t.options), 1);
      assert.ok(
        t
          .output()
          .endsWith(
            `could not write ${paths.manifest}: EISDIR; quit Firefox and run setup again\n`,
          ),
        t.output(),
      );
      assert.equal(
        t.calls.some(([command]) => command === REG),
        false,
      );
    });
  });

  it("stops when reg.exe cannot write the value", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      const t = windowsSetup({
        reg: () => ({ status: "failed", code: 1, stdout: "", stderr: "denied" }),
      });
      assert.equal(await install(t.options), 1);
      assert.ok(t.output().endsWith(`could not write ${KEY}: denied\n`), t.output());
    });
  });

  it("gives the Claude Code command to paste in double quotes", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      const t = windowsSetup();
      assert.equal(await install({ ...t.options, claude: true }), 0);
      assert.ok(
        t
          .output()
          .includes(
            `to register Foxleash yourself, run:\nclaude "mcp" "add" "-s" "user" "foxleash" "--" "${NODE_EXE}" "${MAIN}" "mcp"\n`,
          ),
        t.output(),
      );
    });
  });

  it("runs a claude.cmd through cmd.exe", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      writeFileSync("C:\\root\\bin\\claude.cmd", "");
      const t = windowsSetup();
      assert.equal(await install({ ...t.options, claude: true }), 0);
      const cmd = t.calls.filter(([command]) => command === "C:\\Windows\\System32\\cmd.exe");
      assert.deepEqual(
        cmd.map(([, args]) => args[3]),
        [
          '""C:\\root\\bin\\claude.cmd" "mcp" "remove" "-s" "user" "foxleash""',
          `""C:\\root\\bin\\claude.cmd" "mcp" "add" "-s" "user" "foxleash" "--" "${NODE_EXE}" "${MAIN}" "mcp""`,
        ],
      );
    });
  });

  it("uninstalls: the registry value, the files, then the empty folders", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      writeFileSync(CLAUDE, "");
      assert.equal(
        await install({
          ...windowsSetup().options,
          program: { kind: "bundle", file: bundleFile("x") },
        }),
        0,
      );
      const t = windowsSetup();
      assert.equal(await uninstall({ ...t.options, claude: true }), 0, t.output());
      assert.equal(
        t.output(),
        [
          "removed the Claude Code registration",
          `removed ${KEY}`,
          `removed ${paths.manifest}`,
          `removed ${paths.launcher}`,
          `removed ${paths.program}`,
          "",
        ].join("\n"),
      );
      assert.deepEqual(
        t.calls.map(([command, args]) => [command, args[0]]),
        [
          [CLAUDE, "mcp"],
          [REG, "delete"],
        ],
      );
      assert.deepEqual(readdirSync(".").sort(), [HOME, LOCAL, "C:\\root\\bin", CLAUDE].sort());
    });
  });

  it("takes a key already gone as no error and says nothing was installed", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      const failed: RunResult = { status: "failed", code: 1, stdout: "", stderr: "not found" };
      const t = windowsSetup({ reg: () => failed });
      assert.equal(await uninstall(t.options), 0);
      assert.equal(t.output(), "the native host was not installed\n");
      assert.deepEqual(
        t.calls.map(([, args]) => args.slice(0, 2)),
        [
          ["delete", KEY],
          ["query", KEY],
        ],
      );
    });
  });

  it("removes files whose registry value is already gone, and says so only for them", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      assert.equal(await install(windowsSetup().options), 0);
      const failed: RunResult = { status: "failed", code: 1, stdout: "", stderr: "not found" };
      const t = windowsSetup({ reg: () => failed });
      assert.equal(await uninstall(t.options), 0);
      assert.equal(t.output(), `removed ${paths.manifest}\nremoved ${paths.launcher}\n`);
    });
  });

  it("reports a registry value it cannot remove and exits 1", async () => {
    await inWindowsRoot(async () => {
      makeHome();
      const t = windowsSetup({
        reg: (args) =>
          args[0] === "delete" ? { status: "failed", code: 1, stdout: "", stderr: "denied" } : OK,
      });
      assert.equal(await uninstall(t.options), 1);
      assert.equal(t.output(), `could not remove ${KEY}: denied\n`);
    });
  });

  it("reports each file it cannot remove, still does the rest, and exits 1", {
    skip: process.getuid?.() === 0 && "root removes files from a read-only folder",
  }, async () => {
    await inWindowsRoot(async () => {
      makeHome();
      assert.equal(await install(windowsSetup().options), 0);
      const t = windowsSetup();
      chmodSync(".", 0o500);
      try {
        assert.equal(await uninstall(t.options), 1);
      } finally {
        chmodSync(".", 0o700);
      }
      const quit = "EACCES; quit Firefox and run uninstall again";
      assert.equal(
        t.output(),
        [
          `removed ${KEY}`,
          `could not remove ${paths.manifest}: ${quit}`,
          `could not remove ${paths.launcher}: ${quit}`,
          `could not remove ${HOSTS}: ${quit}`,
          `could not remove ${paths.folder}: ${quit}`,
          `could not remove ${OWN}: ${quit}`,
          `could not remove ${OWN}: ${quit}`,
          "",
        ].join("\n"),
      );
    });
  });

  function makeHome(): void {
    mkdirSync(HOME);
    mkdirSync(LOCAL);
    mkdirSync("C:\\root\\bin");
  }

  function windowsSetup(
    fakes: { dacls?: Record<string, string>; reg?: (args: readonly string[]) => RunResult } = {},
  ) {
    const calls: Call[] = [];
    const icacls: string[] = [];
    const launches: [string, string[]][] = [];
    const chunks: string[] = [];
    const run = async (
      command: string,
      args: readonly string[],
      options: { timeoutMs: number; windowsVerbatimArguments?: boolean },
    ): Promise<RunResult> => {
      if (command === "C:\\Windows\\System32\\whoami.exe") {
        return { status: "ok", code: 0, stdout: `"pc\\user","${USER_SID}"\r\n`, stderr: "" };
      }
      if (command === "C:\\Windows\\System32\\icacls.exe") {
        const folder = args[0] ?? "";
        icacls.push(folder);
        const dacl = fakes.dacls?.[folder] ?? PRIVATE_DACL;
        writeFileSync(args[2] ?? "", Buffer.from(`${folder}\r\n${dacl}\r\n`, "utf16le"));
        return OK;
      }
      calls.push([command, [...args], options]);
      return command === REG ? (fakes.reg?.(args) ?? OK) : OK;
    };
    return {
      calls,
      icacls,
      launches,
      output: () => chunks.join(""),
      options: {
        home: HOME,
        system: WINDOWS,
        node: NODE_EXE,
        program: { kind: "source", main: MAIN } as Program,
        claude: false,
        extension: { kind: "none" } as ExtensionSource,
        run,
        launch: async (command: string, args: readonly string[]): Promise<LaunchResult> => {
          launches.push([command, [...args]]);
          return { status: "ok" };
        },
        out: collector(chunks),
        env: { SystemRoot: "C:\\Windows", Path: "C:\\root\\bin" },
        version: VERSION,
      },
    };
  }
});

describe("setup and uninstall in real Windows folders", {
  skip: process.platform !== "win32" && "real drive paths only on Windows",
}, () => {
  it("writes the files and the value, and removes them, keeping a folder that holds a file", async () => {
    const base = mkdtempSync(join(TEMP_ROOT, "foxleash-win-"));
    temps.push(base);
    const osHome = join(base, "home");
    const local = join(osHome, "AppData", "Local");
    mkdirSync(local, { recursive: true });
    const system: WindowsSystem = { platform: "win32", osHome, localAppData: local };
    const paths = windowsHostPaths(local);
    const registry: string[][] = [];
    const run = async (command: string, args: readonly string[]): Promise<RunResult> => {
      if (command.endsWith("whoami.exe")) {
        return { status: "ok", code: 0, stdout: `"pc\\user","${USER_SID}"\r\n`, stderr: "" };
      }
      if (command.endsWith("icacls.exe")) {
        writeFileSync(args[2] ?? "", Buffer.from(`${args[0]}\r\n${PRIVATE_DACL}\r\n`, "utf16le"));
        return OK;
      }
      registry.push([...args]);
      return OK;
    };
    const chunks: string[] = [];
    const options = {
      home: osHome,
      system,
      node: process.execPath,
      program: { kind: "bundle", file: bundleFile("x") } as Program,
      claude: false,
      extension: { kind: "none" } as ExtensionSource,
      run,
      launch: async (): Promise<LaunchResult> => assert.fail("launch called"),
      out: collector(chunks),
      env: { SystemRoot: "C:\\Windows" },
      version: VERSION,
    };
    assert.equal(await install(options), 0, chunks.join(""));
    for (const file of [paths.program, paths.launcher, paths.manifest]) {
      assert.equal(statSync(file).isFile(), true, file);
    }
    writeFileSync(join(paths.folder, "kept.txt"), "");
    assert.equal(await uninstall(options), 0, chunks.join(""));
    assert.deepEqual(readdirSync(paths.folder), ["kept.txt"]);
    assert.equal(existsSync(join(osHome, "AppData", "Local", "foxleash", "hosts")), false);
    assert.deepEqual(
      registry.map((args) => args[0]),
      ["add", "delete"],
    );
  });
});

describe("pastedCommand", () => {
  it("quotes for a POSIX shell off Windows", () => {
    assert.equal(pastedCommand(["claude", "a b", "it's"], "linux"), "'claude' 'a b' 'it'\\''s'");
  });

  it("leaves the program bare and puts each argument in double quotes on Windows", () => {
    assert.equal(
      pastedCommand(["claude", "mcp", "C:\\a b\\node.exe"], "win32"),
      'claude "mcp" "C:\\a b\\node.exe"',
    );
  });
});

describe("claudeAddArgs", () => {
  it("passes the node and main paths after --", () => {
    assert.deepEqual(claudeAddArgs(NODE, MAIN), ADD[1]);
  });
});

describe("the setup and uninstall commands", { skip: POSIX_SETUP }, () => {
  it("setup and uninstall under $HOME", async () => {
    const home = tempDir();
    const previous = saveEnv();
    process.env.HOME = home;
    process.env.PATH = tempDir();
    try {
      const out: string[] = [];
      const deps: CliDeps = {
        stdout: collector(out),
        stderr: collector(out),
        commands: COMMANDS,
        nodeVersion: process.versions.node,
      };
      const launcher = join(home, ".local", "share", "foxleash", "foxleash-host");
      const manifest = join(home, ".mozilla", "native-messaging-hosts", "foxleash.json");
      assert.equal(
        await setupCommand({ noClaude: true, noExtension: true }, deps, LINUX_PROCESS),
        0,
      );
      const main = fileURLToPath(new URL("./main.ts", import.meta.url));
      assert.equal(readFileSync(launcher, "utf8"), launcherScript(process.execPath, main));
      assert.equal(await uninstallCommand({ noClaude: true }, deps, LINUX_PROCESS), 0);
      assert.equal(existsSync(launcher), false);
      assert.equal(existsSync(manifest), false);
      assert.equal(
        out.join(""),
        [
          `wrote ${launcher}`,
          `wrote ${manifest}`,
          MCP_HEADER,
          JSON.stringify({
            mcpServers: { foxleash: { command: process.execPath, args: [main, "mcp"] } },
          }),
          "Next: npm run doctor",
          `removed ${manifest}`,
          `removed ${launcher}`,
          "",
        ].join("\n"),
      );
    } finally {
      restoreEnv(previous);
    }
  });

  it("resolves a relative --xpi against INIT_CWD under npm run setup", async () => {
    const previous = saveEnv();
    const initCwd = tempDir();
    process.env.HOME = tempDir();
    process.env.PATH = tempDir();
    process.env.INIT_CWD = initCwd;
    process.env.npm_lifecycle_event = "setup";
    try {
      const { code, output } = await runInstallCommand({ noClaude: true, xpi: "missing.xpi" });
      assert.equal(code, 1);
      assert.ok(output.endsWith(`no file at ${join(initCwd, "missing.xpi")}\n`), output);
    } finally {
      restoreEnv(previous);
    }
  });

  it("resolves a relative --xpi against the working directory outside npm run setup", async () => {
    const previous = saveEnv();
    // process.cwd() returns the resolved path, and macOS's temporary folder is under a link
    // (/var to /private/var).
    const cwd = realpathSync(tempDir());
    process.env.HOME = tempDir();
    process.env.PATH = tempDir();
    process.env.INIT_CWD = tempDir();
    delete process.env.npm_lifecycle_event;
    process.chdir(cwd);
    try {
      const { code, output } = await runInstallCommand({ noClaude: true, xpi: "missing.xpi" });
      assert.equal(code, 1);
      assert.ok(output.endsWith(`no file at ${join(cwd, "missing.xpi")}\n`), output);
    } finally {
      restoreEnv(previous);
    }
  });

  it("resolves a relative --xpi against the working directory without INIT_CWD", async () => {
    const previous = saveEnv();
    // process.cwd() returns the resolved path, and macOS's temporary folder is under a link
    // (/var to /private/var).
    const cwd = realpathSync(tempDir());
    process.env.HOME = tempDir();
    process.env.PATH = tempDir();
    delete process.env.INIT_CWD;
    process.env.npm_lifecycle_event = "setup";
    process.chdir(cwd);
    try {
      const { code, output } = await runInstallCommand({ noClaude: true, xpi: "missing.xpi" });
      assert.equal(code, 1);
      assert.ok(output.endsWith(`no file at ${join(cwd, "missing.xpi")}\n`), output);
    } finally {
      restoreEnv(previous);
    }
  });

  it("names the add-on's page by default and runs neither gh nor firefox", async () => {
    const previous = saveEnv();
    const home = tempDir();
    const bin = tempDir();
    for (const name of ["gh", "firefox"]) {
      writeFileSync(join(bin, name), `#!/bin/sh\n: > "$HOME/${name}-ran"\n`, { mode: 0o755 });
    }
    process.env.HOME = home;
    process.env.PATH = bin;
    try {
      const { code, output } = await runInstallCommand({ noClaude: true });
      assert.equal(code, 0);
      assert.ok(output.endsWith(`${PAGE_LINE}\nNext: npm run doctor\n`), output);
      await sleep(200);
      assert.equal(existsSync(join(home, "gh-ran")), false);
      assert.equal(existsSync(join(home, "firefox-ran")), false);
    } finally {
      restoreEnv(previous);
    }
  });

  it("starts firefox with the absolute path of an existing --xpi", {
    timeout: 10_000,
  }, async () => {
    const previous = saveEnv();
    const home = tempDir();
    const initCwd = tempDir();
    const bin = tempDir();
    const xpi = join(initCwd, "foxleash.xpi");
    writeFileSync(xpi, "signed");
    writeFileSync(
      join(bin, "firefox"),
      '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$HOME/firefox-args.tmp"\n/bin/mv "$HOME/firefox-args.tmp" "$HOME/firefox-args"\n',
      { mode: 0o755 },
    );
    process.env.HOME = home;
    process.env.PATH = bin;
    process.env.INIT_CWD = initCwd;
    process.env.npm_lifecycle_event = "setup";
    try {
      const { code, output } = await runInstallCommand({ noClaude: true, xpi: "foxleash.xpi" });
      assert.equal(code, 0);
      assert.ok(
        output.endsWith(
          `opened ${xpi} in Firefox; confirm the installation there\nNext: npm run doctor\n`,
        ),
        output,
      );
      const args = join(home, "firefox-args");
      for (let i = 0; i < 250 && !existsSync(args); i += 1) {
        await sleep(20);
      }
      assert.equal(readFileSync(args, "utf8"), `${xpi}\n`);
    } finally {
      restoreEnv(previous);
    }
  });
});

async function runInstallCommand(
  options: CommandOptions,
): Promise<{ code: number; output: string }> {
  const out: string[] = [];
  const deps: CliDeps = {
    stdout: collector(out),
    stderr: collector(out),
    commands: COMMANDS,
    nodeVersion: process.versions.node,
  };
  const code = await setupCommand(options, deps, LINUX_PROCESS);
  return { code, output: out.join("") };
}

interface SavedEnv {
  cwd: string;
  values: Record<"HOME" | "PATH" | "INIT_CWD" | "npm_lifecycle_event", string | undefined>;
}

function saveEnv(): SavedEnv {
  const { HOME, PATH, INIT_CWD, npm_lifecycle_event } = process.env;
  return { cwd: process.cwd(), values: { HOME, PATH, INIT_CWD, npm_lifecycle_event } };
}

function restoreEnv(saved: SavedEnv): void {
  process.chdir(saved.cwd);
  for (const [name, value] of Object.entries(saved.values)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}

function processUid(): number {
  const uid = process.getuid?.();
  assert.ok(uid !== undefined, "process.getuid is unavailable");
  return uid;
}

function tempDir(): string {
  // Real, as setup names Foxleash's folder on macOS: tmpdir() there is below a symlink.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "foxleash-install-")));
  temps.push(dir);
  return dir;
}

type Scripted = RunResult | ((args: readonly string[]) => RunResult);

function setup(home: string, results: Scripted[], launchResult: LaunchResult = { status: "ok" }) {
  const calls: Call[] = [];
  const launches: [string, string[]][] = [];
  const chunks: string[] = [];
  const queue = [...results];
  let running = false;
  async function run(
    command: string,
    args: readonly string[],
    options: { timeoutMs: number },
  ): Promise<RunResult> {
    calls.push([command, [...args], options]);
    if (running) {
      throw new Error(`call before the previous one finished: ${command} ${args.join(" ")}`);
    }
    const scripted = queue.shift();
    if (scripted === undefined) {
      throw new Error(`unscripted call: ${command} ${args.join(" ")}`);
    }
    running = true;
    await new Promise((resolve) => setImmediate(resolve));
    running = false;
    return typeof scripted === "function" ? scripted(args) : scripted;
  }
  async function launch(command: string, args: readonly string[]): Promise<LaunchResult> {
    launches.push([command, [...args]]);
    return launchResult;
  }
  const extension: ExtensionSource = { kind: "none" };
  const program: Program = { kind: "source", main: MAIN };
  return {
    calls,
    launches,
    // The system is Linux, whose paths setup joins with "/" on any host.
    launcher: posix.join(home, ".local", "share", "foxleash", "foxleash-host"),
    manifest: posix.join(home, ".mozilla", "native-messaging-hosts", "foxleash.json"),
    output: () => chunks.join(""),
    options: {
      home,
      system: LINUX,
      node: NODE,
      program,
      claude: true,
      extension,
      run,
      launch,
      out: collector(chunks),
      env: {},
      version: VERSION,
    },
  };
}

/** setup with claude false and no extension, as on macOS with the account's home `osHome`. */
function macSetup(home: string, osHome: string) {
  const system: System = { platform: "darwin", osHome };
  const t = setup(home, []);
  const { launcher, manifest } = installPaths(home, system);
  return { ...t, launcher, manifest, options: { ...t.options, system, claude: false } };
}

function localXpi(): string {
  const xpi = join(tempDir(), "foxleash.xpi");
  writeFileSync(xpi, "signed");
  return xpi;
}

function bundleFile(text: string): string {
  const file = join(tempDir(), "foxleash.mjs");
  writeFileSync(file, text);
  return file;
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

function collector(chunks: string[]): Writable {
  return new Writable({
    write(chunk: unknown, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
}
