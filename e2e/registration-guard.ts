// Loaded by `node --test --test-global-setup` for the end-to-end suite. On macOS Firefox reads the
// native manifest from the account's home folder whatever HOME says, and on Windows it reads the
// manifest's path from HKCU whatever LOCALAPPDATA says, so the suite's install replaces the
// computer's own Foxleash registration there; outside CI this refuses to start unless that is
// asked for.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { installPaths } from "../apps/server/src/install.ts";
import { runningSystem } from "../apps/server/src/platform.ts";
import { readRegistryDefault } from "../apps/server/src/registry.ts";
import { NATIVE_HOST_KEY } from "../apps/server/src/windows-setup.ts";
import { isRecord } from "./firefox.ts";
import { TEMP_ROOT_PREFIX } from "./harness.ts";

/** What the installed native manifest says. */
export type Registration =
  /** No manifest: nothing to replace. Windows has no manifest path when the key names none. */
  | { manifest: string | undefined; found: false }
  /**
   * A manifest, and the launcher it names; undefined when it cannot be read, is not JSON or names
   * no launcher, which counts as the developer's own.
   */
  | { manifest: string; found: true; launcher: string | undefined };

export type Decision =
  | { go: true; replaces: boolean; manifest: string | undefined }
  | { go: false; message: string };

export interface DecisionInput {
  platform: string;
  env: NodeJS.ProcessEnv;
  /** Read only when the guard applies: on macOS and Windows outside CI. */
  registration: () => Registration | Promise<Registration>;
}

let replaced: string | undefined;

export async function globalSetup(): Promise<void> {
  const decision = await decideRegistration({
    platform: process.platform,
    env: process.env,
    registration: () =>
      process.platform === "win32"
        ? readWindowsRegistration(() => readRegistryDefault(NATIVE_HOST_KEY, { env: process.env }))
        : readRegistration(installPaths(homedir(), runningSystem()).manifest),
  });
  if (!decision.go) throw new Error(decision.message);
  replaced = decision.replaces ? decision.manifest : undefined;
}

export function globalTeardown(): void {
  if (replaced === undefined) return;
  process.stderr.write(replacedMessage(process.platform, replaced));
}

/** What the teardown prints after the suite replaced the registration at `manifest`. */
export function replacedMessage(platform: string, manifest: string): string {
  const registration =
    platform === "win32" ? `${NATIVE_HOST_KEY}, which named ${manifest}` : manifest;
  return (
    `The end-to-end tests replaced this computer's Foxleash registration (${registration}). ` +
    "Run npm run setup again to restore it.\n"
  );
}

/**
 * Whether the suite may run: on Linux, and in CI, always; on macOS and Windows otherwise only
 * when no registration exists, when it is an earlier run's own (its launcher lies in a test
 * root), or when FOXLEASH_E2E_REPLACE_REGISTRATION is 1.
 */
export async function decideRegistration({
  platform,
  env,
  registration,
}: DecisionInput): Promise<Decision> {
  if ((platform !== "darwin" && platform !== "win32") || inCi(env.CI)) {
    return { go: true, replaces: false, manifest: undefined };
  }
  const found = await registration();
  if (!found.found || (found.launcher !== undefined && inTestRoot(found.launcher, platform))) {
    return { go: true, replaces: false, manifest: found.manifest };
  }
  if (env.FOXLEASH_E2E_REPLACE_REGISTRATION === "1") {
    return { go: true, replaces: true, manifest: found.manifest };
  }
  if (platform === "win32") {
    return {
      go: false,
      message:
        `The end-to-end tests would replace this computer's Foxleash registration, ${NATIVE_HOST_KEY}, ` +
        `which names ${found.manifest} (on Windows Firefox reads the native manifest's path from ` +
        "that registry key, whatever LOCALAPPDATA says). To go ahead, quit Firefox (the suite's " +
        "MCP servers look for hosts in your account's own host folder, where your Firefox's " +
        "Foxleash host would answer), run npm run e2e with FOXLEASH_E2E_REPLACE_REGISTRATION set " +
        "to 1 (in PowerShell: $env:FOXLEASH_E2E_REPLACE_REGISTRATION = 1, then npm run e2e), then " +
        "run npm run setup afterwards to restore it.",
    };
  }
  return {
    go: false,
    message:
      `The end-to-end tests would replace this computer's Foxleash registration, ${found.manifest} ` +
      "(on macOS Firefox reads the native manifest from the account's home folder, whatever HOME " +
      "says). To go ahead, run FOXLEASH_E2E_REPLACE_REGISTRATION=1 npm run e2e, then run npm run " +
      "setup afterwards to restore it.",
  };
}

/** `CI` is `true` (in any case) or `1`; any other value keeps the guard on. */
function inCi(value: string | undefined): boolean {
  return value?.toLowerCase() === "true" || value === "1";
}

/** Whether a folder on the launcher's path is a test file's temp root. */
function inTestRoot(launcher: string, platform: string): boolean {
  const folders = launcher.split(platform === "win32" ? /[\\/]/ : "/").slice(0, -1);
  return folders.some((name) => name.startsWith(TEMP_ROOT_PREFIX));
}

/**
 * The registration on Windows: the manifest the key's default value names, with the launcher
 * resolved against the manifest's folder, since setup writes it relative there. No value means
 * no registration; `readRegistryDefault` cannot tell an absent key from a failed read, so a failed
 * read lets the suite go ahead too.
 */
export async function readWindowsRegistration(
  readDefault: () => Promise<string | undefined>,
  readManifest: (manifest: string) => Registration = readRegistration,
): Promise<Registration> {
  const manifest = await readDefault();
  if (manifest === undefined) return { manifest: undefined, found: false };
  const found = readManifest(manifest);
  if (!found.found || found.launcher === undefined || path.win32.isAbsolute(found.launcher)) {
    return found;
  }
  return {
    ...found,
    launcher: path.win32.join(path.win32.dirname(manifest), found.launcher),
  };
}

export function readRegistration(manifest: string): Registration {
  let text: string;
  try {
    text = readFileSync(manifest, "utf8");
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { manifest, found: false };
    }
    return { manifest, found: true, launcher: undefined };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { manifest, found: true, launcher: undefined };
  }
  const launcher = isRecord(parsed) ? parsed.path : undefined;
  return { manifest, found: true, launcher: typeof launcher === "string" ? launcher : undefined };
}
