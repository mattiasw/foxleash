import { copyFile, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEV_EXTENSION_ID } from "@foxleash/protocol";
import { type BuildOptions, build as bundle } from "esbuild";
import { isRecord } from "./src/page-messages.ts";

const root = import.meta.dirname;
export const dist = join(root, "dist");
export const devDist = join(root, "dist-dev");
const DEV_NAME = "Foxleash (dev)";

export const esbuildOptions: BuildOptions = {
  entryPoints: [
    join(root, "src", "background.ts"),
    join(root, "src", "options.ts"),
    join(root, "src", "approve.ts"),
    join(root, "src", "propose.ts"),
    join(root, "src", "run.ts"),
    join(root, "src", "confirm-upload.ts"),
    join(root, "src", "content.ts"),
    join(root, "src", "welcome.ts"),
    join(root, "src", "removed.ts"),
    join(root, "src", "activity.ts"),
  ],
  outdir: dist,
  entryNames: "[name]",
  bundle: true,
  format: "iife",
  // Mozilla's reviewers read the output.
  minify: false,
  target: "firefox153",
};

/** Writes the extension into `dist/`, starting from an empty folder. */
export async function build(): Promise<void> {
  await prepareDist();
  await bundle(esbuildOptions);
}

/**
 * Writes the extension into `target`, by default `dist-dev/`, under its own add-on id and name,
 * so it can be loaded as a temporary add-on next to the installed one.
 */
export async function buildDev(target = devDist): Promise<void> {
  await prepareDist(target, devManifest);
  await bundle({ ...esbuildOptions, outdir: target });
}

/**
 * Empties `target` and writes everything except the bundles: the manifest, passed through
 * `transform` when given, the icons and the pages.
 */
export async function prepareDist(
  target = dist,
  transform?: (manifest: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  const manifest = await readJsonObject("manifest.json");
  const { version } = await readJsonObject("package.json");
  if (typeof version !== "string") throw new Error("package.json has no version string.");
  const versioned = { ...manifest, version };
  await writeFile(
    join(target, "manifest.json"),
    `${JSON.stringify(transform ? transform(versioned) : versioned, null, 2)}\n`,
  );
  await cp(join(root, "icons"), join(target, "icons"), { recursive: true });
  const pages = (await readdir(join(root, "src"))).filter((file) => /\.(html|css)$/.test(file));
  for (const page of pages) await copyFile(join(root, "src", page), join(target, page));
}

/** The release manifest with the dev build's add-on id, name and toolbar title. */
export function devManifest(manifest: Record<string, unknown>): Record<string, unknown> {
  // The spreads below set the dev id whatever these fields hold; the checks keep a reshaped
  // manifest from yielding a dev build that silently lacks strict_min_version, the data
  // declarations or the toolbar icon.
  const settings = manifest.browser_specific_settings;
  if (!isRecord(settings)) {
    throw new Error("The manifest's browser_specific_settings is not an object.");
  }
  const gecko = settings.gecko;
  if (!isRecord(gecko)) {
    throw new Error("The manifest's browser_specific_settings.gecko is not an object.");
  }
  const action = manifest.action;
  if (!isRecord(action)) throw new Error("The manifest's action is not an object.");
  return {
    ...manifest,
    name: DEV_NAME,
    browser_specific_settings: { ...settings, gecko: { ...gecko, id: DEV_EXTENSION_ID } },
    action: { ...action, default_title: DEV_NAME },
  };
}

export async function readJsonObject(file: string): Promise<Record<string, unknown>> {
  const value: unknown = JSON.parse(await readFile(join(root, file), "utf8"));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${file} is not a JSON object.`);
  }
  return { ...value };
}

if (import.meta.main) {
  if (process.argv.includes("--dev")) await buildDev();
  else await build();
}
