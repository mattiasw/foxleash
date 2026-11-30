# 0109: Dev builds have their own add-on id

**Status:** Accepted, 2026-11-29.

Amended 2026-11-30: the release build warns when it runs as a temporary add-on, since `dist/`
still gets loaded by mistake and nothing told the user.

## Context

A developer or tester tries a build of the checkout by loading it as a temporary add-on, with
about:debugging > This Firefox > Load Temporary Add-on, in a profile where the signed Foxleash is
installed. Until now every build carried the signed add-on's id `foxleash@mattiasw.com`, and the
steps for running the probe in an everyday profile loaded `apps/extension/dist/`.

Removing a temporary add-on that has the installed add-on's id acts as an uninstall of that id.
Observed in Firefox Developer Edition with Remove in about:debugging: the id got a new internal
UUID in `extensions.webextensions.uuids`, the old `moz-extension+++<uuid>` storage folder was
deleted, the new one held 0 keys, and the optional `<all_urls>` permission was revoked. The
installed add-on kept running, but without its recipes, its settings or its access to all
websites. Firefox also removes a temporary add-on when it quits.

## Decision

The build a developer loads next to the installed add-on has an add-on id of its own:
`DEV_EXTENSION_ID`, `foxleash-dev@mattiasw.com`, in `packages/protocol/src/index.ts`. Its name and
toolbar title are Foxleash (dev). `npm run build:dev` (`buildDev` in `apps/extension/build.ts`)
writes it to `apps/extension/dist-dev/`: the same bundles, icons and pages as `dist/`, and the
release manifest with the id, the name and the toolbar title replaced by `devManifest`. The
release build in `dist/` is unchanged.

`nativeManifest` in `apps/server/src/install.ts` admits the dev id only for a setup from a
checkout (`program.kind === "source"`, `npm run setup`). A setup from the npm package
(`npx foxleash setup`) admits only `foxleash@mattiasw.com`, and since it writes the native
manifest whole, it drops a dev id an earlier checkout setup wrote.

Run as a temporary add-on (`management.getSelf()`), the release build warns on its welcome and
settings pages and opens the welcome page once per temporary load, not on its reloads, guarded by
a stored flag it removes when installed normally.

## Alternatives rejected

- Loading `dist/` under the release id: removing it deletes the installed add-on's data, as
  above.
- Asking testers to set `extensions.webextensions.keepStorageOnUninstall` first: a profile-wide
  pref every tester must remember beforehand, which then keeps the storage of every add-on removed
  in that profile.
- Admitting the dev id from the npm package's setup too: the id is not held on AMO, so any add-on
  could be signed under it and reach the host of every user.
- Deciding by `runtime.onInstalled`'s reason: every temporary reload fires "update", and an older
  version loaded over the installed one fires nothing (Firefox 160, `ext-runtime.js`).
- A toolbar badge: per-tab badges fall back to the indicator's global one.

## Consequences

A checkout setup admits an id nobody holds on AMO, which a signed add-on of someone else's could
carry. Only users who ran setup from a checkout are exposed, and a setup from the npm package
removes it again. A checkout setup also makes the launcher, which Firefox runs as the host of
either add-on, and the Claude Code registration run the checkout's code, until a setup from the
npm package points them back.

The dev build has its own storage and permissions: it starts with no recipes, settings or site
approvals, and its access to all websites is its own setting. Every safeguard applies to it as to
the release build, since its permissions, data declarations and content security policy are the
release manifest's.

`devManifest` refuses a manifest whose `browser_specific_settings`, `gecko` or `action` is not an
object, so the dev build never silently drops `strict_min_version`, the data declarations or the
toolbar icon. `doctor` checks only the release id.
