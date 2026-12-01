import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { NATIVE_HOST_KEY } from "../apps/server/src/windows-setup.ts";
import {
  type Decision,
  decideRegistration,
  type Registration,
  readRegistration,
  readWindowsRegistration,
  replacedMessage,
} from "./registration-guard.ts";

const MANIFEST =
  "/Users/dev/Library/Application Support/Mozilla/NativeMessagingHosts/foxleash.json";
const OWN_LAUNCHER = "/Users/dev/Library/Application Support/foxleash/foxleash-host";
const WINDOWS_FOLDER = "C:\\Users\\dev\\AppData\\Local\\foxleash\\native host";
const WINDOWS_MANIFEST = `${WINDOWS_FOLDER}\\foxleash.json`;
const WINDOWS_LAUNCHER = `${WINDOWS_FOLDER}\\foxleash-host.bat`;
const TEST_ROOT_FOLDER =
  "C:\\Users\\dev\\AppData\\Local\\Temp\\fh-e2e-AbC123\\R&D^é x\\foxleash\\native host";
const temporaryDirectories: string[] = [];

after(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
});

describe("decideRegistration", () => {
  test("goes ahead without reading the registration on Linux", async () => {
    assert.deepEqual(await decide("linux", {}, unread), {
      go: true,
      replaces: false,
      manifest: undefined,
    });
  });

  test("goes ahead without reading the registration in CI on macOS and Windows", async () => {
    for (const platform of ["darwin", "win32"]) {
      for (const CI of ["true", "TRUE", "True", "1"]) {
        assert.deepEqual(await decide(platform, { CI }, unread), {
          go: true,
          replaces: false,
          manifest: undefined,
        });
      }
    }
  });

  test("refuses on macOS past the computer's own registration for any other CI value", async () => {
    for (const env of [
      {},
      { CI: "" },
      { CI: "false" },
      { CI: "0" },
      { CI: "FALSE" },
      { CI: "no" },
    ]) {
      assertRefused(await decide("darwin", env, () => launcher(OWN_LAUNCHER)), JSON.stringify(env));
    }
  });

  test("refuses on macOS past a manifest that names no readable launcher", async () => {
    assertRefused(await decide("darwin", {}, () => launcher(undefined)));
  });

  test("goes ahead on macOS when no registration exists", async () => {
    assert.deepEqual(await decide("darwin", {}, () => ({ manifest: MANIFEST, found: false })), {
      go: true,
      replaces: false,
      manifest: MANIFEST,
    });
  });

  test("goes ahead on macOS past an earlier run's own registration", async () => {
    const leftover = "/private/var/folders/x1/T/fh-e2e-AbC123/home/.local/foxleash-host";
    assert.deepEqual(await decide("darwin", {}, () => launcher(leftover)), {
      go: true,
      replaces: false,
      manifest: MANIFEST,
    });
  });

  test("counts only folders on the launcher's path as a test root", async () => {
    assertRefused(await decide("darwin", {}, () => launcher("/Users/dev/bin/fh-e2e-host")));
  });

  test("does not split a macOS launcher's path on backslashes", async () => {
    assertRefused(await decide("darwin", {}, () => launcher("/Users/dev/x\\fh-e2e-AbC123\\host")));
  });

  test("replaces the computer's own registration only when asked with 1", async () => {
    const asked = await decide("darwin", { FOXLEASH_E2E_REPLACE_REGISTRATION: "1" }, () =>
      launcher(OWN_LAUNCHER),
    );
    assert.deepEqual(asked, { go: true, replaces: true, manifest: MANIFEST });
    for (const value of ["", "0", "true", "yes"]) {
      assertRefused(
        await decide("darwin", { FOXLEASH_E2E_REPLACE_REGISTRATION: value }, () =>
          launcher(OWN_LAUNCHER),
        ),
        value,
      );
    }
  });

  test("goes ahead on Windows when the key names no manifest", async () => {
    assert.deepEqual(await decide("win32", {}, () => ({ manifest: undefined, found: false })), {
      go: true,
      replaces: false,
      manifest: undefined,
    });
  });

  test("goes ahead on Windows past an earlier run's own registration", async () => {
    const manifest = `${TEST_ROOT_FOLDER}\\foxleash.json`;
    const registration = await readWindowsRegistration(
      async () => manifest,
      (read) => ({ manifest: read, found: true, launcher: "foxleash-host.bat" }),
    );
    assert.deepEqual(await decide("win32", {}, () => registration), {
      go: true,
      replaces: false,
      manifest,
    });
  });

  test("refuses on Windows past the computer's own registration, naming the key", async () => {
    for (const env of [{}, { CI: "false" }, { FOXLEASH_E2E_REPLACE_REGISTRATION: "true" }]) {
      const decision = await decide("win32", env, async () => windowsLauncher(WINDOWS_LAUNCHER));
      assert.equal(decision.go, false);
      if (decision.go) return;
      assert.equal(
        decision.message,
        `The end-to-end tests would replace this computer's Foxleash registration, ${NATIVE_HOST_KEY}, ` +
          `which names ${WINDOWS_MANIFEST} (on Windows Firefox reads the native manifest's path from ` +
          "that registry key, whatever LOCALAPPDATA says). To go ahead, quit Firefox (the suite's " +
          "MCP servers look for hosts in your account's own host folder, where your Firefox's " +
          "Foxleash host would answer), run npm run e2e with FOXLEASH_E2E_REPLACE_REGISTRATION set " +
          "to 1 (in PowerShell: $env:FOXLEASH_E2E_REPLACE_REGISTRATION = 1, then npm run e2e), then " +
          "run npm run setup afterwards to restore it.",
        JSON.stringify(env),
      );
    }
  });

  test("replaces the computer's own registration on Windows when asked with 1", async () => {
    assert.deepEqual(
      await decide("win32", { FOXLEASH_E2E_REPLACE_REGISTRATION: "1" }, () =>
        windowsLauncher(WINDOWS_LAUNCHER),
      ),
      { go: true, replaces: true, manifest: WINDOWS_MANIFEST },
    );
  });

  test("counts only folders on a Windows launcher's path as a test root", async () => {
    const decision = await decide("win32", {}, () =>
      windowsLauncher("C:\\Users\\dev\\bin\\fh-e2e-host.bat"),
    );
    assert.equal(decision.go, false);
  });

  test("finds a test root on a Windows launcher's path written with slashes", async () => {
    assert.deepEqual(
      await decide("win32", {}, () =>
        windowsLauncher("C:/Users/dev/AppData/Local/Temp/fh-e2e-AbC123/x/foxleash-host.bat"),
      ),
      { go: true, replaces: false, manifest: WINDOWS_MANIFEST },
    );
  });
});

describe("replacedMessage", () => {
  test("names the manifest on macOS", () => {
    assert.equal(
      replacedMessage("darwin", MANIFEST),
      `The end-to-end tests replaced this computer's Foxleash registration (${MANIFEST}). ` +
        "Run npm run setup again to restore it.\n",
    );
  });

  test("names the registry key and the manifest it named on Windows", () => {
    assert.equal(
      replacedMessage("win32", WINDOWS_MANIFEST),
      `The end-to-end tests replaced this computer's Foxleash registration (${NATIVE_HOST_KEY}, ` +
        `which named ${WINDOWS_MANIFEST}). Run npm run setup again to restore it.\n`,
    );
  });
});

describe("readWindowsRegistration", () => {
  test("reports no registration, and reads no manifest, when the key names none", async () => {
    assert.deepEqual(
      await readWindowsRegistration(
        async () => undefined,
        () => {
          throw new Error("a manifest was read");
        },
      ),
      { manifest: undefined, found: false },
    );
  });

  test("reports no registration when the manifest the key names no longer exists", async () => {
    const manifest = join(temporaryDirectory(), "foxleash.json");
    assert.deepEqual(await readWindowsRegistration(async () => manifest), {
      manifest,
      found: false,
    });
  });

  test("resolves a relative launcher against the manifest's folder", async () => {
    const read: string[] = [];
    assert.deepEqual(
      await readWindowsRegistration(
        async () => WINDOWS_MANIFEST,
        (manifest) => {
          read.push(manifest);
          return { manifest, found: true, launcher: "foxleash-host.bat" };
        },
      ),
      { manifest: WINDOWS_MANIFEST, found: true, launcher: WINDOWS_LAUNCHER },
    );
    assert.deepEqual(read, [WINDOWS_MANIFEST]);
  });

  test("keeps an absolute launcher as it is", async () => {
    const elsewhere = "D:\\tools\\foxleash-host.bat";
    assert.deepEqual(
      await readWindowsRegistration(
        async () => WINDOWS_MANIFEST,
        (manifest) => ({ manifest, found: true, launcher: elsewhere }),
      ),
      { manifest: WINDOWS_MANIFEST, found: true, launcher: elsewhere },
    );
  });

  test("keeps a manifest that names no readable launcher", async () => {
    assert.deepEqual(
      await readWindowsRegistration(
        async () => WINDOWS_MANIFEST,
        (manifest) => ({ manifest, found: true, launcher: undefined }),
      ),
      { manifest: WINDOWS_MANIFEST, found: true, launcher: undefined },
    );
  });

  test("reads the manifest file itself by default", async () => {
    const manifest = manifestWith(JSON.stringify({ name: "foxleash", path: "foxleash-host.bat" }));
    const registration = await readWindowsRegistration(async () => manifest);
    assert.equal(registration.found, true);
    if (!registration.found) return;
    assert.equal(registration.manifest, manifest);
    // The test runs on Linux too, where the manifest's folder is no Windows path.
    assert.ok(
      registration.launcher?.endsWith("\\foxleash-host.bat"),
      String(registration.launcher),
    );
  });
});

describe("readRegistration", () => {
  test("reports no registration when the manifest does not exist", () => {
    const manifest = join(temporaryDirectory(), "foxleash.json");
    assert.deepEqual(readRegistration(manifest), { manifest, found: false });
  });

  test("reads the launcher the manifest names", () => {
    const manifest = manifestWith(JSON.stringify({ name: "foxleash", path: "/x/foxleash-host" }));
    assert.deepEqual(readRegistration(manifest), {
      manifest,
      found: true,
      launcher: "/x/foxleash-host",
    });
  });

  test("counts a manifest it cannot read a launcher from as found, with no launcher", () => {
    for (const text of ["not json", "[]", "{}", '{"path": 7}']) {
      const manifest = manifestWith(text);
      assert.deepEqual(
        readRegistration(manifest),
        { manifest, found: true, launcher: undefined },
        text,
      );
    }
    const folder = join(temporaryDirectory(), "foxleash.json");
    mkdirSync(folder);
    assert.deepEqual(readRegistration(folder), {
      manifest: folder,
      found: true,
      launcher: undefined,
    });
  });
});

function decide(
  platform: string,
  env: NodeJS.ProcessEnv,
  registration: () => Registration | Promise<Registration>,
): Promise<Decision> {
  return decideRegistration({ platform, env, registration });
}

function unread(): Registration {
  throw new Error("the registration was read");
}

function launcher(path: string | undefined): Registration {
  return { manifest: MANIFEST, found: true, launcher: path };
}

function windowsLauncher(path: string): Registration {
  return { manifest: WINDOWS_MANIFEST, found: true, launcher: path };
}

function assertRefused(decision: Decision, label = ""): void {
  assert.equal(decision.go, false, label);
  if (decision.go) return;
  assert.ok(decision.message.includes(MANIFEST), label);
  assert.ok(decision.message.includes("FOXLEASH_E2E_REPLACE_REGISTRATION=1"), label);
}

function manifestWith(text: string): string {
  const manifest = join(temporaryDirectory(), "foxleash.json");
  writeFileSync(manifest, text);
  return manifest;
}

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "registration-guard-"));
  temporaryDirectories.push(directory);
  return directory;
}
