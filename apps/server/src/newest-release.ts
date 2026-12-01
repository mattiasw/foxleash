import { compareVersions, npxCommand } from "@foxleash/protocol";
import type { Run, RunResult } from "./run-command.ts";
import { type PathContext, runOnPath } from "./run-on-path.ts";

export type NewestRelease = { ok: true; version: string } | { ok: false; reason: string };

const NPM_TIMEOUT_MS = 15_000;
const VERSION_LIMIT = 64;

/**
 * Asks npm for the version its `latest` tag names, which no release-age limit holds back. On
 * Windows npm is `npm.cmd`, which only the PATH search finds.
 */
export async function newestRelease(
  run: Run,
  system: Pick<PathContext, "platform" | "env" | "isFile">,
): Promise<NewestRelease> {
  let result: RunResult;
  try {
    // Without --fetch-retries=0 npm retries an unreachable registry for over a minute.
    result = await runOnPath(
      "npm",
      ["view", "foxleash", "dist-tags", "--json", "--fetch-retries=0"],
      {
        ...system,
        run,
        timeoutMs: NPM_TIMEOUT_MS,
      },
    );
  } catch {
    // spawn throws for some errors (ELOOP for one), and the lookup must never end setup or doctor.
    return { ok: false, reason: "npm could not be started" };
  }
  switch (result.status) {
    case "missing":
      return { ok: false, reason: "npm is not on PATH" };
    case "timeout":
      return { ok: false, reason: `npm view did not finish in ${NPM_TIMEOUT_MS / 1000} s` };
    case "failed":
      return { ok: false, reason: "npm view failed" };
    case "ok": {
      const latest = latestOf(parseJson(result.stdout));
      return latest === undefined
        ? { ok: false, reason: "npm's answer names no release version" }
        : { ok: true, version: latest };
    }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Printed to a terminal: only dot-separated ASCII digits pass, so no escape code or line break.
function latestOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const latest: unknown = Object.getOwnPropertyDescriptor(value, "latest")?.value;
  if (typeof latest !== "string" || latest.length > VERSION_LIMIT || !isNumeric(latest)) {
    return undefined;
  }
  return latest;
}

/**
 * The command that runs this exact version of Foxleash, which npx never swaps for an older one,
 * as run on `os` (`npx.cmd` on Windows).
 */
export function pinnedCommand(version: string, subcommand: string, os: NodeJS.Platform): string {
  return npxCommand(os, `foxleash@${version} ${subcommand}`);
}

/** `pinnedCommand` with npm's min-release-age limit switched off for this one run. */
export function overrideCommand(version: string, subcommand: string, os: NodeJS.Platform): string {
  return npxCommand(os, `--min-release-age=0 foxleash@${version} ${subcommand}`);
}

/**
 * The pinned command and both override forms, in backticks: on npm 11.10 to 11.14
 * --min-release-age=0 fails against a `before` setting, and npm before 11.10 ignores it.
 */
export function withOverride(version: string, subcommand: string, os: NodeJS.Platform): string {
  return (
    `\`${pinnedCommand(version, subcommand, os)}\` (to skip an npm release-age limit: ` +
    `\`${overrideCommand(version, subcommand, os)}\`, or with \`before\` set, ` +
    `\`${npxCommand(os, `--before=2099-01-01 foxleash@${version} ${subcommand}`)}\`)`
  );
}

/** The lines that say this program is older than the newest release, one string per line. */
export function olderRelease(
  own: string,
  newest: string,
  subcommands: readonly string[],
  os: NodeJS.Platform,
): string[] {
  return [
    `Foxleash ${own} is older than the newest release, ${newest}. npx runs an older release when your npm configuration has a release-age limit (min-release-age or before) and the newest release is younger than it. To get ${newest} now, which skips your limit for Foxleash, run:`,
    ...subcommands.map((subcommand) => overrideCommand(newest, subcommand, os)),
    "With before in your npm configuration, use --before=2099-01-01 in place of --min-release-age=0. With a limit of 14 days or less you can also wait: the release npx gives you works with the current add-on.",
  ];
}

/**
 * The highest dot-separated digits version among `first` and `others`; `first` when none of them
 * is digits and dots, or when none is higher.
 */
export function newestOf(first: string, others: readonly string[]): string {
  let newest = first;
  for (const candidate of others) {
    if (isNumeric(candidate) && (!isNumeric(newest) || compareVersions(candidate, newest) === 1)) {
      newest = candidate;
    }
  }
  return newest;
}

function isNumeric(version: string): boolean {
  return compareVersions(version, version) !== undefined;
}
