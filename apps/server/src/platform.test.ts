import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  applicationSupport,
  homesDiffer,
  runningSystem,
  SUPPORTED_SYSTEMS,
  supportedSystem,
} from "./platform.ts";
import { TEMP_ROOT } from "./testing/temp-root.ts";

const root = mkdtempSync(path.join(TEMP_ROOT, "foxleash-test-"));
const POSIX_PATHS = process.platform === "win32" && "macOS's posix paths and symlinks";

after(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("supportedSystem", () => {
  it("accepts Linux with getuid, without reading the OS home", () => {
    assert.deepEqual(supportedSystem({ platform: "linux", getuid: () => 1000 }, unread), {
      system: { platform: "linux" },
      uid: 1000,
    });
  });

  it("accepts macOS with getuid, with the OS home it reads", () => {
    assert.deepEqual(
      supportedSystem({ platform: "darwin", getuid: () => 501 }, () => "/Users/a"),
      {
        system: { platform: "darwin", osHome: "/Users/a" },
        uid: 501,
      },
    );
  });

  for (const [name, proc] of [
    ["Windows", { platform: "win32" }],
    ["FreeBSD, which has getuid", { platform: "freebsd", getuid: () => 1001 }],
    ["Linux without getuid", { platform: "linux" }],
    ["macOS without getuid", { platform: "darwin" }],
  ] as const) {
    it(`refuses ${name}`, () => {
      assert.equal(supportedSystem(proc, unread), undefined);
    });
  }

  for (const osHome of ["", "Users/a", "./a"]) {
    it(`throws for the macOS OS home ${JSON.stringify(osHome)}`, () => {
      assert.throws(
        () => supportedSystem({ platform: "darwin", getuid: () => 501 }, () => osHome),
        {
          message: `your account's home folder ${JSON.stringify(osHome)} is not an absolute path`,
        },
      );
    });
  }

  it("reads the account's home folder by default on macOS", { skip: POSIX_PATHS }, () => {
    const supported = supportedSystem({ platform: "darwin", getuid: () => 501 });
    assert.deepEqual(supported?.system, { platform: "darwin", osHome: userInfo().homedir });
  });
});

describe("runningSystem", () => {
  it("is this process's system", () => {
    const expected =
      process.platform === "darwin"
        ? { platform: "darwin", osHome: userInfo().homedir }
        : { platform: "linux" };
    assert.deepEqual(runningSystem(), expected);
  });
});

describe("applicationSupport", () => {
  it("is Library/Application Support below the folder", () => {
    assert.equal(applicationSupport("/Users/a"), "/Users/a/Library/Application Support");
  });
});

describe("homesDiffer", () => {
  it("says nothing on Linux", () => {
    assert.equal(homesDiffer("/home/a", { platform: "linux" }), undefined);
  });

  it("says nothing for one folder, also with a trailing slash or through a symlink", {
    skip: POSIX_PATHS,
  }, () => {
    const home = folder("one");
    const link = path.join(root, "one-link");
    symlinkSync(home, link);
    for (const given of [home, `${home}/`, link]) {
      assert.equal(homesDiffer(given, { platform: "darwin", osHome: home }), undefined, given);
    }
  });

  it("says nothing for one missing folder given twice", { skip: POSIX_PATHS }, () => {
    const missing = path.join(root, "missing");
    assert.equal(homesDiffer(`${missing}/`, { platform: "darwin", osHome: missing }), undefined);
  });

  it("names both folders when they differ", () => {
    const home = folder("home");
    const osHome = folder("account");
    assert.equal(
      homesDiffer(home, { platform: "darwin", osHome }),
      `HOME is ${home}, but your account's home folder is ${osHome}: Firefox reads the native manifest from ${osHome}, and Foxleash keeps its own files in ${home}`,
    );
  });
});

describe("SUPPORTED_SYSTEMS", () => {
  it("names the systems Foxleash runs on", () => {
    assert.equal(SUPPORTED_SYSTEMS, "Linux and macOS");
  });
});

function unread(): string {
  throw new Error("the OS home was read");
}

function folder(name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir);
  return dir;
}
