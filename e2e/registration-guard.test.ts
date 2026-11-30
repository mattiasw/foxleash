import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  type Decision,
  decideRegistration,
  type Registration,
  readRegistration,
} from "./registration-guard.ts";

const MANIFEST =
  "/Users/dev/Library/Application Support/Mozilla/NativeMessagingHosts/foxleash.json";
const OWN_LAUNCHER = "/Users/dev/Library/Application Support/foxleash/foxleash-host";
const temporaryDirectories: string[] = [];

after(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
});

describe("decideRegistration", () => {
  test("goes ahead without reading the registration anywhere but macOS", () => {
    for (const platform of ["linux", "win32"]) {
      assert.deepEqual(decide(platform, {}, unread), {
        go: true,
        replaces: false,
        manifest: undefined,
      });
    }
  });

  test("goes ahead without reading the registration in CI on macOS", () => {
    for (const CI of ["true", "TRUE", "True", "1"]) {
      assert.deepEqual(decide("darwin", { CI }, unread), {
        go: true,
        replaces: false,
        manifest: undefined,
      });
    }
  });

  test("refuses on macOS past the computer's own registration for any other CI value", () => {
    for (const env of [
      {},
      { CI: "" },
      { CI: "false" },
      { CI: "0" },
      { CI: "FALSE" },
      { CI: "no" },
    ]) {
      assertRefused(
        decide("darwin", env, () => launcher(OWN_LAUNCHER)),
        JSON.stringify(env),
      );
    }
  });

  test("refuses on macOS past a manifest that names no readable launcher", () => {
    assertRefused(decide("darwin", {}, () => launcher(undefined)));
  });

  test("goes ahead on macOS when no registration exists", () => {
    assert.deepEqual(
      decide("darwin", {}, () => ({ manifest: MANIFEST, found: false })),
      {
        go: true,
        replaces: false,
        manifest: MANIFEST,
      },
    );
  });

  test("goes ahead on macOS past an earlier run's own registration", () => {
    const leftover = "/private/var/folders/x1/T/fh-e2e-AbC123/home/.local/foxleash-host";
    assert.deepEqual(
      decide("darwin", {}, () => launcher(leftover)),
      {
        go: true,
        replaces: false,
        manifest: MANIFEST,
      },
    );
  });

  test("counts only folders on the launcher's path as a test root", () => {
    assertRefused(decide("darwin", {}, () => launcher("/Users/dev/bin/fh-e2e-host")));
  });

  test("replaces the computer's own registration only when asked with 1", () => {
    const asked = decide("darwin", { FOXLEASH_E2E_REPLACE_REGISTRATION: "1" }, () =>
      launcher(OWN_LAUNCHER),
    );
    assert.deepEqual(asked, { go: true, replaces: true, manifest: MANIFEST });
    for (const value of ["", "0", "true", "yes"]) {
      assertRefused(
        decide("darwin", { FOXLEASH_E2E_REPLACE_REGISTRATION: value }, () =>
          launcher(OWN_LAUNCHER),
        ),
        value,
      );
    }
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
  registration: () => Registration,
): Decision {
  return decideRegistration({ platform, env, registration });
}

function unread(): Registration {
  throw new Error("the registration was read");
}

function launcher(path: string | undefined): Registration {
  return { manifest: MANIFEST, found: true, launcher: path };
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
