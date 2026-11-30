import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  newestOf,
  newestRelease,
  olderRelease,
  overrideCommand,
  pinnedCommand,
  withOverride,
} from "./newest-release.ts";
import type { Run, RunResult } from "./run-command.ts";

interface RunCall {
  command: string;
  args: readonly string[];
  options: { timeoutMs: number };
}

const NO_VERSION = { ok: false, reason: "npm's answer names no release version" };

describe("newestRelease", () => {
  it("asks npm view for the dist-tags, without retries, within 15 s", async () => {
    const fake = fakeRun(answer('{"latest":"0.7.0","next":"0.8.0"}'));
    assert.deepEqual(await newestRelease(fake.run), { ok: true, version: "0.7.0" });
    assert.deepEqual(fake.calls, [
      {
        command: "npm",
        args: ["view", "foxleash", "dist-tags", "--json", "--fetch-retries=0"],
        options: { timeoutMs: 15_000 },
      },
    ]);
  });

  const failures: [string, RunResult, string][] = [
    ["npm missing", { status: "missing" }, "npm is not on PATH"],
    ["a timeout", { status: "timeout" }, "npm view did not finish in 15 s"],
    [
      "a failed run, whatever its output",
      { status: "failed", code: 1, stdout: '{"latest":"0.7.0"}', stderr: "npm error" },
      "npm view failed",
    ],
  ];
  for (const [name, result, reason] of failures) {
    it(`reports ${name}`, async () => {
      assert.deepEqual(await newestRelease(fakeRun(result).run), { ok: false, reason });
    });
  }

  it("reports an npm that cannot be started, never rejecting", async () => {
    const run: Run = async () => {
      throw Object.assign(new Error("spawn ELOOP"), { code: "ELOOP" });
    };
    assert.deepEqual(await newestRelease(run), {
      ok: false,
      reason: "npm could not be started",
    });
  });

  const unreadable: [string, string][] = [
    ["text that is not JSON", "not json"],
    ["an array", '["0.7.0"]'],
    ["null", "null"],
    ["a string", '"0.7.0"'],
    ["an object without latest", '{"next":"0.8.0"}'],
    ["a number for latest", '{"latest":7}'],
    ["a prerelease", '{"latest":"0.0.0-stage"}'],
    ["a line break", '{"latest":"1\\n"}'],
    ["a control character", '{"latest":"1.\\u001b[31m2"}'],
    ["digits other than ASCII", '{"latest":"\\u0661.\\uff11"}'],
    ["an empty part", '{"latest":"1..2"}'],
    ["65 characters", JSON.stringify({ latest: "1".repeat(65) })],
  ];
  for (const [name, stdout] of unreadable) {
    it(`refuses ${name}`, async () => {
      assert.deepEqual(await newestRelease(fakeRun(answer(stdout)).run), NO_VERSION);
    });
  }

  it("accepts 64 characters", async () => {
    const latest = "1".repeat(64);
    assert.deepEqual(await newestRelease(fakeRun(answer(JSON.stringify({ latest }))).run), {
      ok: true,
      version: latest,
    });
  });

  it("reads only an own latest, never an inherited one", async () => {
    try {
      Object.defineProperty(Object.prototype, "latest", {
        value: "9.9.9",
        configurable: true,
        writable: true,
      });
      assert.deepEqual(await newestRelease(fakeRun(answer("{}")).run), NO_VERSION);
    } finally {
      Reflect.deleteProperty(Object.prototype, "latest");
    }
  });
});

describe("the commands", () => {
  it("pins the version", () => {
    assert.equal(pinnedCommand("0.7.0", "setup"), "npx foxleash@0.7.0 setup");
  });

  it("puts the override right after npx", () => {
    assert.equal(
      overrideCommand("0.7.0", "doctor"),
      "npx --min-release-age=0 foxleash@0.7.0 doctor",
    );
  });

  it("names the pinned command and both overrides in one fragment", () => {
    assert.equal(
      withOverride("0.7.0", "setup"),
      "`npx foxleash@0.7.0 setup` (to skip an npm release-age limit: " +
        "`npx --min-release-age=0 foxleash@0.7.0 setup`, or with `before` set, " +
        "`npx --before=2099-01-01 foxleash@0.7.0 setup`)",
    );
  });

  it("says that the program is older, why, and how to get the newest", () => {
    assert.deepEqual(olderRelease("0.6.0", "0.7.0", ["setup", "doctor"]), [
      "Foxleash 0.6.0 is older than the newest release, 0.7.0. npx runs an older release when your npm configuration has a release-age limit (min-release-age or before) and the newest release is younger than it. To get 0.7.0 now, which skips your limit for Foxleash, run:",
      "npx --min-release-age=0 foxleash@0.7.0 setup",
      "npx --min-release-age=0 foxleash@0.7.0 doctor",
      "With before in your npm configuration, use --before=2099-01-01 in place of --min-release-age=0. With a limit of 14 days or less you can also wait: the release npx gives you works with the current add-on.",
    ]);
  });

  it("writes no em or en dash", () => {
    const texts = [
      pinnedCommand("1", "s"),
      overrideCommand("1", "s"),
      withOverride("1", "s"),
      ...olderRelease("1", "2", ["s"]),
    ];
    for (const text of texts) {
      assert.doesNotMatch(text, /[\u2013\u2014]/);
    }
  });
});

describe("newestOf", () => {
  it("keeps the first when nothing is higher", () => {
    assert.equal(newestOf("1.2.3", ["1.2.3", "1.2", "0.9.9"]), "1.2.3");
    assert.equal(newestOf("1.2.3", []), "1.2.3");
  });

  it("takes the highest", () => {
    assert.equal(newestOf("1.2.3", ["1.3.0", "2.0.0", "1.10.0"]), "2.0.0");
  });

  it("ignores a version that is not digits and dots", () => {
    assert.equal(newestOf("1.2.3", ["9.0.0-beta", "1.2.4"]), "1.2.4");
    assert.equal(newestOf("1.2.3", ["9.0.0-beta"]), "1.2.3");
  });

  it("lets a digits-and-dots version replace a first that is not", () => {
    assert.equal(newestOf("0.8.0-beta.1", ["0.7.0", "0.8.0"]), "0.8.0");
  });

  it("keeps a first that is not digits and dots when nothing compares", () => {
    assert.equal(newestOf("0.8.0-beta.1", ["x", "1.0-rc"]), "0.8.0-beta.1");
  });
});

function answer(stdout: string): RunResult {
  return { status: "ok", code: 0, stdout, stderr: "" };
}

function fakeRun(result: RunResult): { run: Run; calls: RunCall[] } {
  const calls: RunCall[] = [];
  return {
    calls,
    run: async (command, args, options) => {
      calls.push({ command, args, options });
      return result;
    },
  };
}
