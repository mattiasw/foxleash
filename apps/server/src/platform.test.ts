import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  applicationSupport,
  asciiLower,
  homesDiffer,
  localAppDataOf,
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
    assert.deepEqual(supportedSystem({ platform: "linux", env: {}, getuid: () => 1000 }, unread), {
      system: { platform: "linux" },
      uid: 1000,
    });
  });

  it("accepts macOS with getuid, with the OS home it reads", () => {
    assert.deepEqual(
      supportedSystem({ platform: "darwin", env: {}, getuid: () => 501 }, () => "/Users/a"),
      {
        system: { platform: "darwin", osHome: "/Users/a" },
        uid: 501,
      },
    );
  });

  for (const [name, proc] of [
    ["AIX", { platform: "aix", env: {} }],
    ["FreeBSD, which has getuid", { platform: "freebsd", env: {}, getuid: () => 1001 }],
    ["Linux without getuid", { platform: "linux", env: {} }],
    ["macOS without getuid", { platform: "darwin", env: {} }],
  ] as const) {
    it(`refuses ${name}`, () => {
      assert.equal(supportedSystem(proc, unread), undefined);
    });
  }

  for (const osHome of ["", "Users/a", "./a"]) {
    it(`throws for the macOS OS home ${JSON.stringify(osHome)}`, () => {
      assert.throws(
        () => supportedSystem({ platform: "darwin", env: {}, getuid: () => 501 }, () => osHome),
        {
          message: `your account's home folder ${JSON.stringify(osHome)} is not an absolute path`,
        },
      );
    });
  }

  it("reads the account's home folder by default on macOS", { skip: POSIX_PATHS }, () => {
    const supported = supportedSystem({ platform: "darwin", env: {}, getuid: () => 501 });
    assert.deepEqual(supported?.system, { platform: "darwin", osHome: userInfo().homedir });
  });
});

describe("runningSystem", () => {
  it("is this process's system", () => {
    const osHome = userInfo().homedir;
    const expected =
      process.platform === "darwin"
        ? { platform: "darwin", osHome }
        : process.platform === "win32"
          ? { platform: "win32", osHome, localAppData: localAppDataOf(process.env, osHome) }
          : { platform: "linux" };
    assert.deepEqual(runningSystem(), expected);
  });
});

describe("supportedSystem on Windows", () => {
  const LOCAL = "C:\\Users\\a\\AppData\\Local";

  it("accepts Windows without getuid, with the OS home it reads and no uid", () => {
    const env = { LOCALAPPDATA: "C:\\Users\\a\\Local Data" };
    assert.deepEqual(
      supportedSystem({ platform: "win32", env }, () => "C:\\Users\\a"),
      { system: { platform: "win32", osHome: "C:\\Users\\a", localAppData: env.LOCALAPPDATA } },
    );
  });

  for (const osHome of ["", "Users\\a", "\\Users\\a", "\\\\srv\\home\\a", "C:Users"]) {
    it(`throws for the Windows OS home ${JSON.stringify(osHome)}`, () => {
      assert.throws(() => supportedSystem({ platform: "win32", env: {} }, () => osHome), {
        message: `your account's home folder ${JSON.stringify(osHome)} is not an absolute path`,
      });
    });
  }

  it("keeps a LOCALAPPDATA inside the OS home, in any letter case", () => {
    for (const value of [LOCAL, "c:\\users\\A\\AppData\\Local", "C:\\Users\\a\\x"]) {
      assert.equal(localAppDataOf({ LOCALAPPDATA: value }, "C:\\Users\\a"), value);
    }
  });

  for (const [name, value] of [
    ["unset", undefined],
    ["empty", ""],
    ["relative", "AppData\\Local"],
    ["rooted without a drive", "\\Users\\a\\AppData\\Local"],
    ["forward-slashed", "C:/Users/a/AppData/Local"],
    ["holding ..", "C:\\Users\\a\\..\\b\\AppData\\Local"],
    ["with a doubled separator", "C:\\Users\\a\\\\AppData\\Local"],
    ["outside the OS home", "D:\\shared\\Local"],
    ["a sibling sharing its prefix", "C:\\Users\\ab\\AppData\\Local"],
    ["the OS home itself", "C:\\Users\\a"],
    ["the OS home with a Kelvin sign for its k", "C:\\Users\\\u212A\\AppData\\Local"],
  ] as const) {
    it(`falls back to the OS home's AppData\\Local for a LOCALAPPDATA ${name}`, () => {
      const osHome = name.includes("Kelvin") ? "C:\\Users\\k" : "C:\\Users\\a";
      const env = value === undefined ? {} : { LOCALAPPDATA: value };
      assert.equal(localAppDataOf(env, osHome), `${osHome}\\AppData\\Local`);
    });
  }
});

describe("asciiLower", () => {
  it("lower-cases ASCII letters and nothing else", () => {
    assert.equal(asciiLower("C:\\USERS\\\u212A\u00C9z"), "c:\\users\\\u212A\u00C9z");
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
    assert.equal(SUPPORTED_SYSTEMS, "Linux, macOS and Windows");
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
