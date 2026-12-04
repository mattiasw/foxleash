import { createActSettle } from "./act-settle.ts";
import { createActivityLog } from "./activity-log.ts";
import type { BrowserApi, Timers } from "./browser-api.ts";
import { createConnection } from "./connection.ts";
import { createConsoleRecording } from "./console-recording.ts";
import { createDownloads } from "./downloads.ts";
import { createFileGuard } from "./file-guard.ts";
import { watchInstall } from "./first-run.ts";
import { createHandlers } from "./handlers.ts";
import { createIndicator } from "./indicator.ts";
import { createLoadHops } from "./load-hops.ts";
import { createNetworkLog } from "./network-log.ts";
import { createPageScripts } from "./page-scripts.ts";
import { createPageViews } from "./page-view.ts";
import { probePage } from "./probe-page.ts";
import { createQuestionNotices } from "./question-notices.ts";
import { createRecipePrompts, type RecipePrompts } from "./recipe-prompts.ts";
import { createRemovedFiles } from "./removed-files.ts";
import { answerAs } from "./served-protocols.ts";
import { createSessionGroups } from "./session-groups.ts";
import { onSettingsChanged } from "./settings.ts";
import { createSiteAccess } from "./site-access.ts";
import { createTabNavigations } from "./tab-navigations.ts";
import { createUploadQuestions, type UploadQuestions } from "./upload-questions.ts";
import { createUploads } from "./uploads.ts";

declare const browser: BrowserApi;

// Wrapped: Firefox's setTimeout throws when called on anything but the window.
const timers: Timers<ReturnType<typeof setTimeout>> = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (handle) => clearTimeout(handle),
};

const groups = createSessionGroups(
  browser,
  (tabId) => indicator.refresh(tabId),
  (url) => recipes.isBlankPage(url) || uploadQuestions.isBlankPage(url),
);
const indicator = createIndicator({
  browser,
  groups,
  stopped: (session) => access.stopped(session),
  running: (session) => access.running(session),
  readOnly: (session, url) => access.view(session).then((view) => view.readOnly(url)),
});
const notices = createQuestionNotices({ browser });
const access = createSiteAccess({
  browser,
  groups,
  sessions: new Map(),
  timers,
  otherPrompt: (session) => recipes.openPrompt(session) ?? uploadQuestions.openPrompt(session),
  notices,
});
const recipes: RecipePrompts = createRecipePrompts({
  browser,
  groups,
  access,
  timers,
  notices,
  otherPrompt: (session) => uploadQuestions.openPrompt(session),
});
const uploadQuestions: UploadQuestions = createUploadQuestions({
  browser,
  groups,
  access,
  timers,
  notices,
  otherPrompt: (session) => recipes.openPrompt(session),
});
access.onStop((session) => {
  recipes.endSession(session);
  uploadQuestions.endSession(session);
  void indicator.refreshSession(session);
});
access.onRunningChange((session) => void indicator.refreshSession(session));
access.onGrant((session) => void indicator.refreshSession(session));
access.onWithdraw((session) => void indicator.refreshSession(session));
access.onModeChange((session) => void indicator.refreshSession(session));
// A stored grant decides for any session.
onSettingsChanged(browser, () => void indicator.refreshAll());
const activity = createActivityLog({ browser, access, groups, timers, now: () => Date.now() });
const recordings = createConsoleRecording({
  browser,
  groups,
  access,
  timers,
  now: () => Date.now(),
});
const network = createNetworkLog({ browser, groups, access, now: () => Date.now() });
const files = createFileGuard({ browser, groups, access, timers, now: () => Date.now() });
createRemovedFiles({
  browser,
  files,
  access,
  recipes: { anyPageOpen: () => recipes.anyPageOpen() || uploadQuestions.anyPageOpen() },
  now: () => Date.now(),
});
const hops = createLoadHops({ browser, access, timers });
const views = createPageViews({ browser, groups, access });
const navigations = createTabNavigations({ browser, timers });
const pages = createPageScripts({ browser, groups, access, timers, navigations });
const settle = createActSettle({
  browser,
  groups,
  access,
  timers,
  navigations,
  network,
  files,
  pages,
  now: () => Date.now(),
});
const uploads = createUploads(timers);
// Wrapped for the same reason as the timers.
const downloads = createDownloads({
  browser,
  access,
  timers,
  fetch: (url, init) => fetch(url, init),
  objectUrls: {
    create: (blob) => URL.createObjectURL(blob),
    revoke: (url) => URL.revokeObjectURL(url),
  },
});
const handleRequest = createHandlers({
  browser,
  groups,
  timers,
  access,
  probe: probePage,
  pages,
  navigations,
  uploads,
  recordings,
  network,
  files,
  hops,
  downloads,
  recipes,
  uploadQuestions,
  settle,
  views,
  now: () => Date.now(),
});
const logged = activity.wrap(handleRequest);
const connection = createConnection({
  browser,
  handleRequest: (request, protocol) => answerAs(protocol, request, logged),
  endSession: (session) => {
    access.endSession(session);
    uploads.endSession(session);
    views.endSession(session);
    recipes.endSession(session);
    uploadQuestions.endSession(session);
    return groups.endSession(session);
  },
  timers,
  onStateChange: (state) => void indicator.showProgram(state),
});

connection.start();
// Firefox starts an event page at browser launch only when it listens for one of these.
browser.runtime.onStartup.addListener(() => connection.start());
browser.runtime.onInstalled.addListener(() => connection.start());
watchInstall({ browser });
