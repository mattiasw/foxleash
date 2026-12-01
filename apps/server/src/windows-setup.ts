import { statSync } from "node:fs";
import path from "node:path";
import { NATIVE_HOST_NAME } from "@foxleash/protocol";
import { DRIVE_PATH } from "./host-files.ts";
import type { Run } from "./run-command.ts";
import { cmdUnsafe } from "./run-on-path.ts";
import { isInside } from "./save-file.ts";
import { checkFolderAcl } from "./windows-acl.ts";

export interface WindowsHostPaths {
  folder: string;
  launcher: string;
  manifest: string;
  program: string;
}

export interface AclProblems {
  /** Why setup must stop: a folder another account can open. */
  refusal?: string;
  warnings: string[];
}

/** Where Firefox looks for the native host on Windows; only the account writes HKCU. */
export const NATIVE_HOST_KEY = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`;

const LAUNCHER = "foxleash-host.bat";
const PROGRAM = "foxleash.mjs";
const NON_ASCII = /\P{ASCII}/u;
const WHY: Record<string, string> = {
  "%": "expands as a variable, even inside quotes, on the command line Firefox starts the launcher with",
  "!": "expands as a variable under delayed expansion",
  '"': "ends the quoting",
};

/**
 * The native host's files, in `<LOCALAPPDATA>\foxleash\native host`. Firefox runs a `.bat` as
 * `cmd.exe /s/c "..."` and quotes an argument only when it holds whitespace: the space makes it
 * quote the launcher's and the manifest's paths, so a profile path holding `&` or `^` stays whole.
 */
export function windowsHostPaths(localAppData: string): WindowsHostPaths {
  const folder = path.win32.join(localAppData, "foxleash", "native host");
  return {
    folder,
    launcher: path.win32.join(folder, LAUNCHER),
    manifest: path.win32.join(folder, `${NATIVE_HOST_NAME}.json`),
    program: path.win32.join(folder, PROGRAM),
  };
}

/**
 * The `.bat` Firefox runs: CRLF, no byte order mark. The installed program is named through
 * `%~dp0`, so the profile path is not in the file; a checkout's `main` is named literally.
 */
export function windowsLauncherScript(node: string, main: string, folder: string): string {
  const program = main === path.win32.join(folder, PROGRAM) ? `%~dp0${PROGRAM}` : main;
  const literal = program === main ? [node, main] : [node];
  return [
    "@echo off",
    // Extensions on, whatever the registry says: %~dp0 and setlocal's own arguments need them.
    "setlocal EnableExtensions DisableDelayedExpansion",
    // cmd.exe decodes each batch line in the console's code page; chcp by its absolute path,
    // since cmd.exe searches the launcher's folder first.
    ...(literal.some((part) => NON_ASCII.test(part))
      ? ['"%SystemRoot%\\System32\\chcp.com" 65001 >nul']
      : []),
    // One line with exit /b: cmd.exe reads a running batch file again by offset for each line,
    // and setup may replace it while a host runs. Never %*: Firefox appends the manifest's path
    // and the extension's id. cmd.exe exits 0 after `& exit /b` when it cannot find node.exe,
    // so the line exits 9009 itself, which doctor reads as not found.
    `if not exist "${node}" (exit /b 9009) else "${node}" "${program}" host & exit /b`,
    "",
  ].join("\r\n");
}

/** Setup's refusal for the first path that cmd.exe would read as more than text, if any. */
export function cmdPathRefusal(
  entries: readonly { what: string; path: string }[],
): string | undefined {
  for (const { what, path: given } of entries) {
    const char = cmdUnsafe(given);
    if (char !== undefined) {
      const why = WHY[char] ?? "ends the line";
      return `cannot set up the native host: ${what} ${JSON.stringify(given)} holds ${JSON.stringify(char)}, which cmd.exe ${why}\n`;
    }
  }
  return undefined;
}

/**
 * The folders strictly between `osHome` and `folder` inside it, from the top down: an account that
 * may delete children of one could rename the folder below it away. The profile itself is the
 * account's own, which only administrators can rename.
 */
export function foldersBetween(osHome: string, folder: string): string[] {
  const relative = path.win32.relative(osHome, folder);
  if (relative === "" || !isInside(relative, path.win32)) {
    return [];
  }
  const levels: string[] = [];
  let level = osHome;
  for (const name of relative.split("\\").slice(0, -1)) {
    level = path.win32.join(level, name);
    levels.push(level);
  }
  return levels;
}

/** Why setup cannot use `home` on Windows; no owner check, as the folder ACLs cover that. */
export function windowsHomeRefusal(home: string): string | undefined {
  if (!DRIVE_PATH.test(home)) {
    return `your home folder ${JSON.stringify(home)} is not an absolute drive path\n`;
  }
  if (statSync(home, { throwIfNoEntry: false })?.isDirectory() !== true) {
    return `your home folder ${JSON.stringify(home)} does not exist\n`;
  }
  return undefined;
}

/**
 * Checks who may open each folder, by SID, once each whatever the letter case, in order: stops
 * at the first one open to another account, and warns for each it could not check.
 */
export async function aclProblems(
  folders: readonly string[],
  ctx: { env: NodeJS.ProcessEnv; run: Run },
): Promise<AclProblems> {
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const folder of folders) {
    // ASCII letters only: NTFS does not fold every letter toUpperCase does.
    const key = folder.replace(/[a-z]/g, (letter) => letter.toUpperCase());
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const acl = await checkFolderAcl(folder, ctx);
    if (acl.status === "open") {
      return {
        refusal: `${folder} is open to other accounts (${acl.trustees.join(", ")}); Foxleash keeps its launcher and keys only in folders no other account can open\n`,
        warnings,
      };
    }
    if (acl.status === "unchecked") {
      warnings.push(`warning: could not check who can open ${folder}: ${acl.reason}\n`);
    }
  }
  return { warnings };
}
