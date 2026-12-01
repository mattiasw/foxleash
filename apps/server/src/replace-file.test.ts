import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { replaceFile } from "./replace-file.ts";

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("replaceFile", () => {
  it("writes the bytes under the name and leaves no temporary file", () => {
    const dir = tempDir();
    const file = join(dir, "1234.json");
    writeFileSync(file, "old");
    replaceFile(file, Buffer.from("new"));
    assert.equal(readFileSync(file, "utf8"), "new");
    assert.deepEqual(readdirSync(dir), ["1234.json"]);
  });

  it("creates the file at mode 0600", { skip: process.platform === "win32" && "mode bits" }, () => {
    const file = join(tempDir(), "key.json");
    replaceFile(file, Buffer.from("{}"));
    assert.equal(mode(file), 0o600);
  });

  it("replaces a symlink at the name without following it", {
    skip: process.platform === "win32" && "symlinks need a privilege",
  }, () => {
    const dir = tempDir();
    const target = join(dir, "target");
    writeFileSync(target, "kept");
    const file = join(dir, "link.json");
    symlinkSync(target, file);
    replaceFile(file, Buffer.from("new"));
    assert.equal(readFileSync(target, "utf8"), "kept");
    assert.equal(lstatSync(file).isFile(), true);
    assert.equal(readFileSync(file, "utf8"), "new");
  });

  it("removes its temporary file when the rename fails", () => {
    const dir = tempDir();
    const folder = join(dir, "taken");
    mkdirSync(folder);
    writeFileSync(join(folder, "inside"), "");
    assert.throws(() => replaceFile(folder, Buffer.from("new")));
    assert.deepEqual(readdirSync(dir), ["taken"]);
  });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "foxleash-replace-"));
  temps.push(dir);
  return dir;
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}
