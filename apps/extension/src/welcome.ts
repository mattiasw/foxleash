import type { BrowserApi, Timers } from "./browser-api.ts";
import { element } from "./page-ui.ts";
import { watchProgram } from "./program-status.ts";
import { showTemporaryRelease } from "./temporary-release.ts";

declare const browser: {
  runtime: Pick<BrowserApi["runtime"], "sendMessage" | "getPlatformInfo">;
  management: Pick<BrowserApi["management"], "getSelf">;
};

// Wrapped: Firefox's setTimeout throws when called on anything but the window.
const timers: Timers<ReturnType<typeof setTimeout>> = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (handle) => clearTimeout(handle),
};

watchProgram({
  elements: {
    status: element("program-status", "welcome page"),
    setup: element("program-setup", "welcome page"),
    command: element("program-command", "welcome page"),
    requirement: element("program-requirement", "welcome page"),
    update: element("program-update", "welcome page"),
    updateCommand: element("program-update-command", "welcome page"),
    addonUpdate: element("program-addon-update", "welcome page"),
    addonUpdateCommand: element("program-addon-update-command", "welcome page"),
    flatpak: element("program-flatpak", "welcome page"),
  },
  browser,
  page: document,
  timers,
});
void showTemporaryRelease({
  elements: {
    warning: element("temporary-release", "welcome page"),
    steps: element("temporary-release-steps", "welcome page"),
  },
  browser,
});
