import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, test } from "node:test";
import {
  type EndFirefoxOptions,
  endFirefox,
  firefoxRemains,
  killGroupSync,
  killTreeSync,
  parseWindowsProcesses,
  type WindowsProcess,
  windowsProcesses,
} from "./firefox.ts";

const BINARY = "C:\\Users\\dev\\firefox\\firefox.exe";
const FIREFOX = `"${BINARY}" -contentproc`;
const FOREIGN = "C:\\Windows\\System32\\conhost.exe 0x4";
const CHILD = 10;
const BROWSER = 11;
const CREATED = "2026-12-17T17:30:01.1234560+00:00";
const THREADS = 24;
/** How a message shows the two values `listed` fills in. */
const KNOWN = `creation time ${CREATED}, thread count ${THREADS}`;
const NOT_KNOWN = "creation time not known, thread count not known";

describe("firefoxRemains", () => {
  test("finds a child of a process that has gone", () => {
    assertRemains([listed(12, CHILD)], { left: [12] });
  });

  test("finds a grandchild through its listed parent, the parent first", () => {
    assertRemains([listed(13, 12), listed(12, CHILD)], { left: [12, 13] });
  });

  test("starts at the browser process too, when the launcher has gone", () => {
    assertRemains([listed(12, BROWSER), listed(BROWSER, 99)], { left: [BROWSER, 12] });
  });

  test("goes no further through a foreign process that got a root's pid", () => {
    assertRemains([listed(CHILD, 99, FOREIGN), listed(12, CHILD)], { unverified: [CHILD] });
  });

  test("only reports a child whose command line does not name the binary", () => {
    assertRemains([listed(12, CHILD, FOREIGN), listed(13, CHILD)], {
      left: [13],
      unverified: [12],
    });
  });

  test("only reports a process with an unreadable command line, and finds its child", () => {
    assertRemains([listed(12, CHILD, undefined), listed(13, 12)], { left: [13], unverified: [12] });
  });

  test("leaves out a Firefox of the same binary that another run started", () => {
    assertRemains([listed(20, 19), listed(21, 20)], {});
  });

  test("ends when the parent links form a circle", () => {
    assertRemains([listed(CHILD, 12), listed(12, CHILD)], { left: [CHILD, 12] });
  });

  test("matches the binary in any case of ASCII letters", () => {
    assertRemains([listed(12, CHILD, FIREFOX.toUpperCase())], { left: [12] });
  });
});

describe("endFirefox on Windows", () => {
  test("says nothing and lists nothing when the first kill is enough", async () => {
    const teardown = fakeTeardown({
      kill: () => {
        teardown.close();
        return "status 0";
      },
    });
    await endFirefox(teardown.options);
    assert.deepEqual(teardown.calls, ["kill"]);
    assert.deepEqual(teardown.lines, []);
  });

  test("ends a survivor by its pid and says what it found", async () => {
    const teardown = fakeTeardown({
      hasExited: () => true,
      list: async () => [listed(12, CHILD)],
      killProcess: () => {
        teardown.close();
        return true;
      },
    });
    await endFirefox(teardown.options);
    assert.deepEqual(teardown.calls, ["kill", "list", "end 12", "kill"]);
    assert.deepEqual(teardown.lines, [
      "Firefox had not gone 30 ms after its kill and closed later; child pid 10, browser pid 11; " +
        "after the first kill: the child's exit event had fired, processes left: " +
        `pid 12 (parent 10, ${KNOWN}): ${FIREFOX}; notes: ending pid 12: accepted\n`,
    ]);
  });

  test("waits for a Firefox that only exits slowly", async () => {
    const teardown = fakeTeardown({
      list: async () => {
        setTimeout(() => teardown.close(), 10);
        return [];
      },
    });
    await endFirefox(teardown.options);
    assert.equal(teardown.lines.length, 1);
    assert.match(
      teardown.lines[0] ?? "",
      /the child's exit event had not fired, processes left: none\n$/,
    );
  });

  test("fails with both findings when Firefox does not go", async () => {
    let exited = false;
    const listings = [
      [
        listed(CHILD, 1),
        listed(12, CHILD),
        { ...listed(13, CHILD, FOREIGN), created: undefined, threads: undefined },
      ],
      [listed(14, 12), listed(12, CHILD, undefined)],
    ];
    const teardown = fakeTeardown({
      browserPid: undefined,
      hasExited: () => exited,
      list: async () => {
        // After the first finding's read: an exit during the query is not part of it.
        exited = true;
        return listings.shift() ?? [];
      },
    });
    const error = await failureOf(teardown.options);
    const firstWait = "timed out after 30 ms waiting for Firefox to exit after the group kill";
    assert.equal(
      error.message,
      `${firstWait}; nor had it gone 50 ms after ending what was found left of it; ` +
        "child pid 10, browser pid not known; " +
        "after the first kill: the child's exit event had not fired, processes left: " +
        `pid 10 (parent 1, ${KNOWN}): ${FIREFOX}, pid 12 (parent 10, ${KNOWN}): ${FIREFOX}, ` +
        "not ended by pid since their command line does not name the binary: " +
        `pid 13 (parent 10, ${NOT_KNOWN}): ${FOREIGN}; ` +
        "now: the child's exit event had fired, processes left: " +
        `pid 14 (parent 12, ${KNOWN}): ${FIREFOX}, ` +
        "not ended by pid since their command line does not name the binary: " +
        `pid 12 (parent 10, ${KNOWN}): a command line it cannot read; ` +
        "notes: ending pid 10: accepted; ending pid 12: accepted",
    );
    assert.ok(error.cause instanceof Error);
    assert.equal(error.cause.message, firstWait);
    assert.deepEqual(teardown.lines, []);
  });

  test("ends the browser process by the pid it told, before its children", async () => {
    const teardown = fakeTeardown({
      list: async () => [
        listed(13, BROWSER),
        listed(14, 13),
        listed(12, BROWSER),
        listed(BROWSER, 99),
      ],
    });
    await failureOf(teardown.options);
    assert.deepEqual(
      teardown.calls.filter((call) => call.startsWith("end ")),
      ["end 11", "end 13", "end 12", "end 14"],
    );
  });

  test("kills the tree again only when the child was not ended by its pid", async () => {
    const ended = fakeTeardown({ list: async () => [listed(CHILD, 1)] });
    await failureOf(ended.options);
    assert.deepEqual(ended.calls, ["kill", "list", "end 10", "list"]);

    const unread = fakeTeardown({ list: async () => [listed(CHILD, 1, undefined)] });
    await failureOf(unread.options);
    assert.deepEqual(unread.calls, ["kill", "list", "kill", "list"]);

    const refused = fakeTeardown({
      list: async () => [listed(CHILD, 1)],
      killProcess: () => {
        throw new Error("kill EPERM");
      },
    });
    await failureOf(refused.options);
    assert.deepEqual(refused.calls, ["kill", "list", "end 10", "kill", "list"]);

    const notFound = fakeTeardown({
      list: async () => [listed(CHILD, 1)],
      killProcess: () => false,
    });
    const { message } = await failureOf(notFound.options);
    assert.deepEqual(notFound.calls, ["kill", "list", "end 10", "list"]);
    assert.match(message, /; notes: ending pid 10: ESRCH$/);
  });

  test("says which kills by pid were accepted", async () => {
    const list = async () => [listed(12, CHILD), listed(13, CHILD)];
    const failing = fakeTeardown({ list, killProcess: (pid) => pid !== 12 });
    const { message } = await failureOf(failing.options);
    assert.match(message, /; notes: ending pid 12: ESRCH; ending pid 13: accepted$/);

    const closing = fakeTeardown({
      list,
      killProcess: (pid) => {
        if (pid === 13) closing.close();
        return pid !== 12;
      },
    });
    await endFirefox(closing.options);
    assert.match(
      closing.lines.join(""),
      /; notes: ending pid 12: ESRCH; ending pid 13: accepted\n$/,
    );
  });

  test("kills by pid with SIGKILL and says what came of it", async (t) => {
    const outcomes: { kill: () => true; note: string }[] = [
      { kill: () => true, note: "accepted" },
      { kill: () => throwWithCode("ESRCH"), note: "ESRCH" },
      { kill: () => throwWithCode("EPERM"), note: "kill EPERM" },
    ];
    for (const { kill, note } of outcomes) {
      const teardown = fakeTeardown({ list: async () => [listed(12, CHILD)] });
      const { killProcess: _fake, ...options } = teardown.options;
      // Without the fake, endFirefox ends 12 with process.kill, so that is the fake here.
      const mocked = t.mock.method(process, "kill", kill);
      const { message } = await failureOf(options);
      mocked.mock.restore();
      assert.deepEqual(
        mocked.mock.calls.map((call) => call.arguments),
        [[12, "SIGKILL"]],
      );
      assert.ok(message.endsWith(`; notes: ending pid 12: ${note}`), message);
    }
  });

  test("goes on when the process query fails", async () => {
    const teardown = fakeTeardown({
      list: async () => {
        throw new Error("the query\r\nfailed");
      },
    });
    const error = await failureOf(teardown.options);
    assert.deepEqual(teardown.calls, ["kill", "list", "kill", "list"]);
    assert.match(error.message, /^timed out after 30 ms waiting for Firefox to exit/);
    assert.match(
      error.message,
      /after the first kill: .*, processes left not known: the query failed;/,
    );
    assert.match(error.message, /now: .*, processes left not known: the query failed$/);
  });

  test("ends the next process when one cannot be ended", async () => {
    const teardown = fakeTeardown({
      list: async () => [listed(12, CHILD), listed(13, CHILD)],
      killProcess: (pid) => {
        if (pid === 12) throw new Error("kill EPERM");
        return true;
      },
    });
    const error = await failureOf(teardown.options);
    assert.deepEqual(teardown.calls, ["kill", "list", "end 12", "end 13", "kill", "list"]);
    assert.match(error.message, /; notes: ending pid 12: kill EPERM; ending pid 13: accepted$/);
  });

  test("goes on without a second tree kill when the first cannot run", async () => {
    const teardown = fakeTeardown({
      kill: () => {
        throw new Error("no taskkill");
      },
      list: async () => {
        setTimeout(() => teardown.close(), 10);
        return [];
      },
    });
    await endFirefox(teardown.options);
    assert.deepEqual(teardown.calls, ["kill", "list"]);
    assert.match(teardown.lines.join(""), /; notes: the first kill: no taskkill\n$/);
  });

  test("ends a child still running by its pid when neither the kill nor the query can run", async () => {
    const failing = {
      kill: () => {
        throw new Error("no taskkill");
      },
      list: async () => {
        throw new Error("no powershell");
      },
    };
    const running = fakeTeardown(failing);
    const { message } = await failureOf(running.options);
    assert.deepEqual(running.calls, ["kill", "list", "end 10", "list"]);
    assert.match(
      message,
      /; without a process list, only the child was ended, by its pid; ending pid 10: accepted$/,
    );

    // Its pid can name another process by now.
    const gone = fakeTeardown({ ...failing, hasExited: () => true });
    await failureOf(gone.options);
    assert.deepEqual(gone.calls, ["kill", "list", "list"]);
  });

  test("passes on what each tree kill returned", async () => {
    const returned = ["status 128", "status 1"];
    const failing = fakeTeardown({ kill: () => returned.shift() });
    const error = await failureOf(failing.options);
    assert.match(error.message, /; notes: the first kill: status 128; the second kill: status 1$/);

    const closing = fakeTeardown({
      kill: () => "status 128",
      list: async () => {
        closing.close();
        return [];
      },
    });
    await endFirefox(closing.options);
    assert.match(closing.lines.join(""), /; notes: the first kill: status 128\n$/);
  });

  test("shows all that taskkill printed for a large process tree on one line", async () => {
    const printed = Array.from(
      { length: 40 },
      (_, index) =>
        `SUCCESS: The process with PID ${500 + index} (child process of PID 10) has been terminated.`,
    );
    const teardown = fakeTeardown({ kill: () => `${printed.join("\r\n")}\r\n` });
    const { message } = await failureOf(teardown.options);
    assert.ok(message.includes(`the first kill: ${printed.join(" ")};`), message);
    assert.doesNotMatch(message, /[\r\n]/);
  });

  test("ends nothing once Firefox has gone during the query", async () => {
    const teardown = fakeTeardown({
      list: async () => {
        teardown.close();
        return [listed(12, CHILD)];
      },
    });
    await endFirefox(teardown.options);
    assert.deepEqual(teardown.calls, ["kill", "list"]);
    assert.ok(
      teardown.lines[0]?.includes(`processes left: pid 12 (parent 10, ${KNOWN}): `),
      teardown.lines[0],
    );
  });

  test("never ends a process it could not verify", async () => {
    const teardown = fakeTeardown({
      list: async () => [listed(12, CHILD, FOREIGN), listed(13, CHILD, undefined)],
    });
    const error = await failureOf(teardown.options);
    assert.deepEqual(teardown.calls, ["kill", "list", "kill", "list"]);
    assert.ok(error.message.includes(`pid 12 (parent 10, ${KNOWN}): ${FOREIGN}`));
    assert.ok(
      error.message.includes(`pid 13 (parent 10, ${KNOWN}): a command line it cannot read`),
    );
  });

  test("shows a process whose creation time or thread count is not known", async () => {
    const teardown = fakeTeardown({
      list: async () => [
        { ...listed(12, CHILD), created: undefined, threads: undefined },
        { ...listed(13, CHILD), threads: 0 },
      ],
    });
    const { message } = await failureOf(teardown.options);
    assert.ok(message.includes(`pid 12 (parent 10, ${NOT_KNOWN}): ${FIREFOX}`), message);
    assert.ok(
      message.includes(`pid 13 (parent 10, creation time ${CREATED}, thread count 0): ${FIREFOX}`),
      message,
    );
  });

  test("shows a command line on one line and cuts a long one", async () => {
    const teardown = fakeTeardown({
      list: async () => [listed(12, CHILD, `${BINARY}\r\n${"x".repeat(300)}`)],
    });
    const { message } = await failureOf(teardown.options);
    const shown = `${BINARY} ${"x".repeat(300)}`.slice(0, 200);
    assert.ok(message.includes(`pid 12 (parent 10, ${KNOWN}): ${shown}...;`), message);
    assert.doesNotMatch(message, /[\r\n]/);
  });
});

describe("endFirefox on Linux and macOS", () => {
  for (const platform of ["linux", "darwin"]) {
    test(`kills once and fails after the first wait on ${platform}`, async () => {
      const teardown = fakeTeardown({ platform });
      const error = await failureOf(teardown.options);
      assert.equal(
        error.message,
        "timed out after 30 ms waiting for Firefox to exit after the group kill",
      );
      assert.deepEqual(teardown.calls, ["kill"]);
      assert.deepEqual(teardown.lines, []);
    });
  }

  test("fails with the kill's own failure", async () => {
    const teardown = fakeTeardown({
      platform: "linux",
      kill: () => {
        throw new Error("kill EPERM");
      },
    });
    assert.equal((await failureOf(teardown.options)).message, "kill EPERM");
  });
});

describe("parseWindowsProcesses", () => {
  const printed = {
    ProcessId: 12,
    ParentProcessId: CHILD,
    WorkingSetSize: 0,
    CommandLine: FIREFOX,
    ThreadCount: THREADS,
    CreationDate: CREATED,
  };
  const parse = (fields: object) => parseWindowsProcesses(JSON.stringify(fields), "the query");

  test("reads a single process, which PowerShell prints without an array", () => {
    assert.deepEqual(parse(printed), [listed(12, CHILD)]);
  });

  test("takes an unexpected creation time for one that is not known", () => {
    for (const created of ["", null, undefined, { value: "/Date(1)/" }, "/Date(1)/"]) {
      assert.deepEqual(parse({ ...printed, CreationDate: created }), [
        { ...listed(12, CHILD), created: undefined },
      ]);
    }
  });

  test("takes an unexpected thread count for one that is not known, but not 0", () => {
    for (const threads of [null, undefined, "24"]) {
      assert.deepEqual(parse({ ...printed, ThreadCount: threads }), [
        { ...listed(12, CHILD), threads: undefined },
      ]);
    }
    assert.deepEqual(parse({ ...printed, ThreadCount: 0 }), [{ ...listed(12, CHILD), threads: 0 }]);
  });

  test("refuses a process without a pid", () => {
    assert.throws(
      () => parse({ ...printed, ProcessId: undefined }),
      /^Error: the query printed an unexpected process: /,
    );
  });
});

test("killTreeSync returns what taskkill printed about a real process", {
  skip: process.platform !== "win32" && "taskkill runs only on Windows",
}, async (t) => {
  // Detached, so that it has no console: its tree is one process, with no console host that could
  // end during the kill.
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 55000)"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  t.after(() => {
    child.kill("SIGKILL");
  });
  await once(child, "spawn");
  assert.ok(child.pid !== undefined);
  const exited = once(child, "exit");
  const returned = killTreeSync(child.pid);
  assert.match(returned, new RegExp(`stdout: [\\s\\S]*\\bPID ${child.pid}\\b`), returned);
  await exited;
});

test("windowsProcesses reads a real process's creation time and thread count", {
  skip: process.platform !== "win32" && "the CIM query runs only on Windows",
}, async () => {
  const found = await windowsProcesses(process.pid);
  assert.deepEqual(
    found.map(({ pid }) => pid),
    [process.pid],
  );
  const { created, threads } = found[0] ?? {};
  assert.ok(!Number.isNaN(Date.parse(created ?? "")), `creation time: ${created}`);
  assert.ok(threads !== undefined && threads >= 1, `thread count: ${threads}`);
});

test("endFirefox ends a real process that outlived its parent", {
  skip: process.platform !== "win32" && "taskkill and the CIM query run only on Windows",
}, async (t) => {
  // Detached, or Windows ends it with its parent. It ends by itself only after the waits and the
  // query below can have run out, and before the test's own timeout.
  const parentScript = `
    const { spawn } = require("node:child_process");
    const survivor = spawn(process.execPath, ["-e", "setTimeout(() => {}, 55000)"], {
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
      windowsHide: true,
    });
    console.log(survivor.pid);
    survivor.unref();
  `;
  const parent = spawn(process.execPath, ["-e", parentScript], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const printed = new Promise<number>((resolve) => {
    let text = "";
    parent.stdout.on("data", (chunk: Buffer) => {
      text += chunk.toString();
      if (text.includes("\n")) resolve(Number(text));
    });
  });
  parent.stderr.resume();
  const exited = once(parent, "exit");
  const closed = once(parent, "close").then(() => {});
  const survivor = await printed;
  let gone = false;
  t.after(() => {
    if (!gone) process.kill(survivor, "SIGKILL");
  });
  // While the parent lives, the first kill would end the survivor with it.
  await exited;

  const lines: string[] = [];
  await endFirefox({
    kill: () => killGroupSync(parent),
    closed,
    hasExited: () => parent.exitCode !== null,
    childPid: parent.pid,
    browserPid: undefined,
    binary: process.execPath,
    list: () => windowsProcesses(),
    warn: (line) => lines.push(line),
    firstWaitMs: 500,
  });
  gone = true;
  assert.equal(lines.length, 1);
  const line = lines[0] ?? "";
  assert.match(
    line,
    new RegExp(
      `pid ${survivor} \\(parent ${parent.pid}, creation time \\d\\S*, thread count [1-9]\\d*\\): `,
    ),
    line,
  );
  assert.ok(line.includes(`ending pid ${survivor}: accepted`), line);
});

function listed(
  pid: number,
  parent: number,
  // Not a default value, which an explicit undefined would also get.
  ...commandLine: [(string | undefined)?]
): WindowsProcess {
  return {
    pid,
    parent,
    workingSetBytes: 0,
    commandLine: commandLine.length === 0 ? FIREFOX : commandLine[0],
    created: CREATED,
    threads: THREADS,
  };
}

/** Fails the way process.kill does. */
function throwWithCode(code: string): never {
  throw Object.assign(new Error(`kill ${code}`), { code });
}

function assertRemains(
  processes: readonly WindowsProcess[],
  { left = [], unverified = [] }: { left?: number[]; unverified?: number[] },
): void {
  const remains = firefoxRemains(processes, [CHILD, BROWSER], BINARY);
  assert.deepEqual(
    {
      left: remains.left.map(({ pid }) => pid),
      unverified: remains.unverified.map(({ pid }) => pid),
    },
    { left, unverified },
  );
}

interface FakeTeardown {
  /** `kill`, `list` and `end <pid>`, in order. */
  calls: string[];
  lines: string[];
  close: () => void;
  options: EndFirefoxOptions;
}

/**
 * Options whose every effect is a fake: a fake pid must never reach the real process.kill, where
 * it could name a process of this machine. Firefox closes only when the test calls `close`.
 */
function fakeTeardown({
  kill = () => undefined,
  list = async () => [],
  killProcess = () => true,
  ...given
}: Partial<Omit<EndFirefoxOptions, "closed" | "warn">>): FakeTeardown {
  const calls: string[] = [];
  const lines: string[] = [];
  const { promise: closed, resolve: close } = Promise.withResolvers<void>();
  return {
    calls,
    lines,
    close,
    options: {
      platform: "win32",
      hasExited: () => false,
      childPid: CHILD,
      browserPid: BROWSER,
      binary: BINARY,
      firstWaitMs: 30,
      secondWaitMs: 50,
      ...given,
      closed,
      kill: () => {
        calls.push("kill");
        return kill();
      },
      list: () => {
        calls.push("list");
        return list();
      },
      killProcess: (pid) => {
        calls.push(`end ${pid}`);
        return killProcess(pid);
      },
      warn: (line) => {
        lines.push(line);
      },
    },
  };
}

async function failureOf(options: EndFirefoxOptions): Promise<Error> {
  try {
    await endFirefox(options);
  } catch (error: unknown) {
    assert.ok(error instanceof Error);
    return error;
  }
  assert.fail("the teardown succeeded");
}
