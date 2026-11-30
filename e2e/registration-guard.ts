// Loaded by `node --test --test-global-setup` for the end-to-end suite. On macOS Firefox reads the
// native manifest from the account's home folder whatever HOME says, so the suite's install
// replaces the computer's own Foxleash registration there; outside CI this refuses to start
// unless that is asked for.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { installPaths } from "../apps/server/src/install.ts";
import { runningSystem } from "../apps/server/src/platform.ts";
import { isRecord } from "./firefox.ts";
import { TEMP_ROOT_PREFIX } from "./harness.ts";

/** What the installed native manifest says. */
export type Registration =
  /** No manifest: nothing to replace. */
  | { manifest: string; found: false }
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
  /** Read only when the guard applies: on macOS outside CI. */
  registration: () => Registration;
}

let replaced: string | undefined;

export function globalSetup(): void {
  const decision = decideRegistration({
    platform: process.platform,
    env: process.env,
    registration: () => readRegistration(installPaths(homedir(), runningSystem()).manifest),
  });
  if (!decision.go) throw new Error(decision.message);
  replaced = decision.replaces ? decision.manifest : undefined;
}

export function globalTeardown(): void {
  if (replaced === undefined) return;
  process.stderr.write(
    `The end-to-end tests replaced this computer's Foxleash registration (${replaced}). ` +
      "Run npm run setup again to restore it.\n",
  );
}

/**
 * Whether the suite may run: anywhere but macOS, and in CI, always; on macOS otherwise only when
 * no registration exists, when it is an earlier run's own (its launcher lies in a test root), or
 * when FOXLEASH_E2E_REPLACE_REGISTRATION is 1.
 */
export function decideRegistration({ platform, env, registration }: DecisionInput): Decision {
  if (platform !== "darwin" || inCi(env.CI)) {
    return { go: true, replaces: false, manifest: undefined };
  }
  const found = registration();
  if (!found.found || (found.launcher !== undefined && inTestRoot(found.launcher))) {
    return { go: true, replaces: false, manifest: found.manifest };
  }
  if (env.FOXLEASH_E2E_REPLACE_REGISTRATION === "1") {
    return { go: true, replaces: true, manifest: found.manifest };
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
function inTestRoot(launcher: string): boolean {
  const folders = launcher.split("/").slice(0, -1);
  return folders.some((name) => name.startsWith(TEMP_ROOT_PREFIX));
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
