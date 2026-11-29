import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { buildDev, devManifest, esbuildOptions, prepareDist, readJsonObject } from "./build.ts";

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("devManifest", () => {
  it("replaces only the add-on id, the name and the toolbar title", async () => {
    const manifest = await readJsonObject("manifest.json");
    const expected = structuredClone(manifest);
    expected.name = "Foxleash (dev)";
    const settings = expected.browser_specific_settings as { gecko: { id: string } };
    settings.gecko.id = "foxleash-dev@mattiasw.com";
    const action = expected.action as { default_title: string };
    action.default_title = "Foxleash (dev)";

    const dev = devManifest(manifest);

    assert.deepEqual(dev, expected);
    assert.deepEqual(Object.keys(dev), Object.keys(manifest));
    assert.equal(
      (dev.browser_specific_settings as { gecko: { id: string } }).gecko.id,
      "foxleash-dev@mattiasw.com",
    );
    assert.equal(dev.name, "Foxleash (dev)");
    assert.equal((dev.action as { default_title: string }).default_title, "Foxleash (dev)");
  });

  it("leaves its input unchanged", async () => {
    const manifest = await readJsonObject("manifest.json");
    const before = structuredClone(manifest);
    devManifest(manifest);
    assert.deepEqual(manifest, before);
  });

  for (const [label, value] of [
    ["missing", undefined],
    ["null", null],
    ["an array", []],
    ["a string", "gecko"],
  ] as const) {
    it(`refuses a browser_specific_settings that is ${label}`, async () => {
      const manifest = await readJsonObject("manifest.json");
      assert.throws(
        () => devManifest({ ...manifest, browser_specific_settings: value }),
        /browser_specific_settings is not an object/,
      );
    });

    it(`refuses a gecko that is ${label}`, async () => {
      const manifest = await readJsonObject("manifest.json");
      assert.throws(
        () => devManifest({ ...manifest, browser_specific_settings: { gecko: value } }),
        /browser_specific_settings\.gecko is not an object/,
      );
    });
  }

  for (const [label, value] of [
    ["missing", undefined],
    ["null", null],
    ["an array", []],
  ] as const) {
    it(`refuses an action that is ${label}`, async () => {
      const manifest = await readJsonObject("manifest.json");
      assert.throws(
        () => devManifest({ ...manifest, action: value }),
        /The manifest's action is not an object/,
      );
    });
  }
});

describe("buildDev", () => {
  it("writes the bundles, the dev manifest, the icons and the pages into a new folder", async () => {
    const manifest = await readJsonObject("manifest.json");
    const { version } = await readJsonObject("package.json");
    const pages = sourcePages();
    const bundles = (esbuildOptions.entryPoints as string[]).map(
      (entry) => `${basename(entry, ".ts")}.js`,
    );
    const target = join(tempDir(), "out", "dist-dev");

    await buildDev(target);

    assert.ok(bundles.length > 0);
    for (const file of bundles) assert.ok(existsSync(join(target, file)), file);
    assert.ok(existsSync(join(target, "icons", "foxleash.svg")));
    for (const page of pages) assert.ok(existsSync(join(target, page)), page);
    const written = readManifest(target) as {
      browser_specific_settings: { gecko: { id: string } };
    };
    assert.deepEqual(written, devManifest({ ...manifest, version }));
    assert.equal(written.browser_specific_settings.gecko.id, "foxleash-dev@mattiasw.com");
  });
});

describe("prepareDist", () => {
  it("empties the target and writes the release manifest, the icons and the pages", async () => {
    const manifest = await readJsonObject("manifest.json");
    const { version } = await readJsonObject("package.json");
    const pages = sourcePages();
    const target = tempDir();
    writeFileSync(join(target, "stale.js"), "old");

    await prepareDist(target);

    assert.ok(!existsSync(join(target, "stale.js")));
    assert.ok(existsSync(join(target, "icons", "foxleash.svg")));
    for (const page of pages) assert.ok(existsSync(join(target, page)), page);
    assert.equal(
      readFileSync(join(target, "manifest.json"), "utf8"),
      `${JSON.stringify({ ...manifest, version }, null, 2)}\n`,
    );
    const written = readManifest(target) as {
      browser_specific_settings: { gecko: { id: string } };
    };
    assert.equal(written.browser_specific_settings.gecko.id, "foxleash@mattiasw.com");
  });
});

function sourcePages(): string[] {
  const pages = readdirSync(join(import.meta.dirname, "src")).filter((file) =>
    /\.(html|css)$/.test(file),
  );
  assert.ok(pages.length > 0);
  return pages;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "foxleash-build-"));
  temps.push(dir);
  return dir;
}

function readManifest(folder: string): unknown {
  return JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"));
}
