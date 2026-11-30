import path from "node:path";

// Win32 opens a device, not a file, for these names in any folder and with any extension.
const DEVICE_STEMS = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "CONIN$",
  "CONOUT$",
  ...["COM", "LPT"].flatMap((port) => [..."0123456789¹²³"].map((digit) => `${port}${digit}`)),
]);

/** Starts with `\\?\`, `\\.\` or `\??\` (with `/` read as `\`): Win32 passes these on unchecked. */
export function isDevicePath(given: string): boolean {
  const slashed = given.replaceAll("/", "\\");
  return ["\\\\?\\", "\\\\.\\", "\\??\\"].some((prefix) => slashed.startsWith(prefix));
}

/** A network path, `\\host\share\...` (with `/` read as `\`), that is not a device path. */
export function isUncPath(given: string): boolean {
  return given.replaceAll("/", "\\").startsWith("\\\\") && !isDevicePath(given);
}

/** A `:` after the root names an alternate data stream; the drive's own colon is in the root. */
export function hasStream(given: string): boolean {
  return given.slice(path.win32.parse(given).root.length).includes(":");
}

/** A folder or file name that Win32 would shorten by dropping its final dots and spaces. */
export function hasTrailingDotOrSpace(given: string): boolean {
  return partsBelowRoot(given).some((part) => part.endsWith(".") || part.endsWith(" "));
}

/** A part whose stem, up to its first dot and without trailing spaces, is a device name. */
export function hasDeviceName(given: string): boolean {
  return partsBelowRoot(given).some((part) =>
    DEVICE_STEMS.has((part.split(".")[0] ?? "").replace(/ +$/, "").toUpperCase()),
  );
}

function partsBelowRoot(given: string): string[] {
  return given
    .slice(path.win32.parse(given).root.length)
    .split(/[\\/]/)
    .filter((part) => part !== "");
}
