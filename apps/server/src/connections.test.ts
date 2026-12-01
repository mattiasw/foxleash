import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";

// docs/amo/listing.md says which network connections Foxleash makes itself: a command or a
// module added here that opens another one changes that sentence too.
describe("the program's source", () => {
  const COMMAND = /\b(?:run|runOnPath|launch)\(\s*"([^"]+)"(?:,\s*\[\s*"([^"]+)")?/g;
  const CONNECTION = /"node:(?:http|https|http2|tls|dgram)"|\bfetch\(|\bWebSocket\(/;

  it("runs no other command than claude, firefox and npm view", async () => {
    const commands = new Set<string>();
    for (const { text } of await sources()) {
      for (const match of text.matchAll(COMMAND)) {
        commands.add(match.slice(1).join(" ").trim());
      }
    }
    assert.deepEqual([...commands].sort(), ["claude", "claude mcp", "firefox", "npm view"]);
  });

  it("opens no network connection of its own", async () => {
    const found = (await sources()).filter(({ text }) => CONNECTION.test(text));
    assert.deepEqual(
      found.map(({ name }) => name),
      [],
    );
  });
});

/** The program's own source files, tests left out. */
async function sources(): Promise<{ name: string; text: string }[]> {
  const dir = import.meta.dirname;
  const found: { name: string; text: string }[] = [];
  for (const name of await readdir(dir, { recursive: true })) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
    found.push({ name, text: await readFile(join(dir, name), "utf8") });
  }
  return found;
}
