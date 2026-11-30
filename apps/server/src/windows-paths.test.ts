import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  hasDeviceName,
  hasStream,
  hasTrailingDotOrSpace,
  isDevicePath,
  isUncPath,
} from "./windows-paths.ts";

/** Each path with what `check` says of it, so a failure names every miss at once. */
function judged(check: (given: string) => boolean, paths: readonly string[]): string[] {
  return paths.map((given) => `${given}: ${check(given)}`);
}

function expect(
  check: (given: string) => boolean,
  matching: readonly string[],
  other: readonly string[],
): void {
  assert.deepEqual(judged(check, [...matching, ...other]), [
    ...matching.map((given) => `${given}: true`),
    ...other.map((given) => `${given}: false`),
  ]);
}

describe("hasDeviceName", () => {
  it("finds a device name as the stem of the last part or of a folder, in any case", () => {
    const names = [
      "NUL",
      "nul",
      "Nul.txt",
      "con .png",
      "COM0",
      "com1",
      "LPT9",
      "COM¹",
      "LPT³.x",
      "CONIN$",
      "conout$.txt",
      "PRN",
      "aux.tar.gz",
      "COM²",
    ];
    expect(
      hasDeviceName,
      [...names.map((name) => `C:\\up\\${name}`), ...names.map((name) => `C:\\${name}\\x.txt`)],
      ["C:\\up\\CONSOLE.png", "C:\\up\\NULL.txt", "C:\\up\\COM10", "C:\\up\\LPT", "C:\\up\\xNUL"],
    );
    expect(hasDeviceName, [], ["C:\\up\\CON_x", "C:\\up\\COM⁴", "C:\\", "\\\\h\\s\\x.txt"]);
  });
});

describe("hasStream", () => {
  it("finds a colon after the root, not the drive's own", () => {
    expect(
      hasStream,
      ["C:\\a\\x.pem::$DATA", "C:\\a.txt:s", "\\\\h\\s\\x:y", "C:\\a:b\\x.txt"],
      ["C:\\x", "C:\\", "\\\\h\\s\\x", "C:"],
    );
  });
});

describe("hasTrailingDotOrSpace", () => {
  it("finds a part ending in a dot or a space below the root", () => {
    expect(
      hasTrailingDotOrSpace,
      ["C:\\a\\server.pem ", "C:\\a\\dir.\\x", "C:\\a\\...", "C:/a/dir /x"],
      ["C:\\a\\x.txt", "C:\\a\\.env", "C:\\", "C:\\a\\"],
    );
  });
});

describe("isDevicePath", () => {
  it("finds \\\\?\\, \\\\.\\ and \\??\\ with either separator", () => {
    expect(
      isDevicePath,
      [
        "\\\\?\\C:\\x",
        "//?/C:/x",
        "\\\\.\\C:",
        "//./NUL",
        "\\\\?\\UNC\\h\\s",
        "\\??\\C:\\x",
        "/??/C:/x",
        "\\/?\\C:\\x",
      ],
      ["\\\\h\\s\\x", "C:\\x", "\\x", "C:\\??\\x"],
    );
  });
});

describe("isUncPath", () => {
  it("finds a network path with either separator, but not a device path", () => {
    expect(
      isUncPath,
      ["\\\\h\\s\\x", "//h/s/x", "\\/h\\s"],
      ["\\\\?\\UNC\\h\\s\\x", "\\\\.\\C:", "C:\\x", "\\x"],
    );
  });
});
