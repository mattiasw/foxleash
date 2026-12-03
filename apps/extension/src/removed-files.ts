import type { BrowserApi, MessageSender, Tab } from "./browser-api.ts";
import type { FileGuard, Removal, RemovalCause } from "./file-guard.ts";
import { warn } from "./log.ts";
import type { RecipePrompts } from "./recipe-prompts.ts";
import { HIDDEN_IN_LINE, MISPLACED } from "./recipes.ts";
import { redactedUrl } from "./site.ts";
import { fieldsOf, type SiteAccess } from "./site-access.ts";

/** The page that names the downloads the file guard removed. */
export const REMOVED_PAGE = "removed.html";
/** The most removals kept, newest first; the oldest removed file goes first. */
export const MAX_REMOVALS = 50;
/** The most code points of a file's name or a tab's title shown. */
export const MAX_NAME_CHARS = 200;
/** The code points a cut name or title keeps from its end, where a file's type is named. */
export const KEPT_END_CHARS = 20;
/** How long after Foxleash selected the notice tab it selects it again at the earliest. */
export const SELECT_INTERVAL_MS = 60_000;

export interface RemovedFilesDeps {
  browser: Pick<BrowserApi, "tabs" | "runtime">;
  files: Pick<FileGuard, "onRemoved">;
  /** Its open site prompts, which a select must not hide; `blocklisted` rejects when unreadable. */
  access: Pick<SiteAccess, "anyPromptOpen" | "blocklisted">;
  /** Its open recipe pages, which a select must not hide. */
  recipes: Pick<RecipePrompts, "anyPageOpen">;
  now: () => number;
}

/** A removed download as the page receives it. */
export interface RemovedRow {
  id: number;
  at: number;
  /** The file's name, cleaned and cut; empty when Firefox gave none. */
  file: string;
  site: string;
  cause: RemovalCause;
  tied: boolean;
  /** The site is on the blocklist, or the blocklist could not be read. */
  blocked: boolean;
  /** Foxleash could not remove the file: it is still on disk. */
  kept: boolean;
  /** The matched tab as it was when the removal came; its title cleaned and cut. */
  tab: { title: string; site: string } | { gone: true };
}

/** The tab Foxleash opened or found on the page. */
interface Held {
  id: number;
  /** Its page committed: before that, Firefox reports it on about:blank. */
  committed: boolean;
}

// One pass over the original text: MISPLACED looks behind at what precedes each match.
const HIDDEN = new RegExp(`${HIDDEN_IN_LINE.source}|${MISPLACED.source}`, "gu");

/**
 * Keeps the newest removals the file guard reports and shows them on the notice page, in a tab at
 * the end of the window Firefox has in front, in no tab group, so no agent sees it. Foxleash
 * selects that tab only while no question is open, and at most once per SELECT_INTERVAL_MS.
 */
export function createRemovedFiles({
  browser,
  files,
  access,
  recipes,
  now,
}: RemovedFilesDeps): void {
  const pageUrl = browser.runtime.getURL(REMOVED_PAGE);
  // Newest first.
  const rows: RemovedRow[] = [];
  // Removals since the background started.
  let total = 0;
  let held: Held | undefined;
  let lastSelect = Number.NEGATIVE_INFINITY;
  // One step after another, so two removals in one turn open one tab.
  let chain: Promise<void> = Promise.resolve();

  files.onRemoved((removal) => {
    chain = chain
      .then(() => step(removal))
      .catch((error: unknown) => warn({ event: "removed_files_failed", error: String(error) }));
  });
  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (held?.id !== tabId) return;
    if (changeInfo.url === pageUrl || (changeInfo.status === "complete" && tab.url === pageUrl)) {
      held.committed = true;
    }
  });
  browser.runtime.onMessage.addListener(answer);

  async function step(removal: Removal): Promise<void> {
    const [tab, blocked] = await Promise.all([
      browser.tabs.get(removal.tabId).then(
        (matched): RemovedRow["tab"] => ({
          title: cleaned(matched.title ?? ""),
          site: redactedUrl(matched.url),
        }),
        (): RemovedRow["tab"] => ({ gone: true }),
      ),
      // No advice that may not work.
      access.blocklisted(removal.site).catch(() => true),
    ]);
    const { id, at, site, cause, tied, kept } = removal;
    const file = cleaned(nameOf(removal.file));
    rows.unshift({ id, at, file, site, cause, tied, blocked, kept, tab });
    total += 1;
    if (rows.length > MAX_REMOVALS) {
      // The oldest removed one; a file still on disk, which the user has to act on, only when
      // every row is one (-1: the last).
      rows.splice(
        rows.findLastIndex((row) => !row.kept),
        1,
      );
    }
    await ensureTab();
  }

  async function ensureTab(): Promise<void> {
    const tab = (await heldTab()) ?? (await foundTab());
    if (tab !== undefined) {
      // No await between the rule's read and the call (ADR 0057).
      if (!tab.active && maySelect()) {
        lastSelect = now();
        await browser.tabs.update(tab.id, { active: true });
      }
      return;
    }
    const active = maySelect();
    if (active) lastSelect = now();
    // Past the end: without an index, Firefox can put the tab into the selected tab's group.
    const created = await browser.tabs.create({
      url: pageUrl,
      active,
      index: Number.MAX_SAFE_INTEGER,
    });
    if (!ungrouped(created)) {
      await browser.tabs.remove([created.id]).catch(() => undefined);
      throw new Error("removed_page_grouped");
    }
    held = { id: created.id, committed: false };
  }

  /** The held tab while it still shows the page, in no group; forgotten otherwise. */
  async function heldTab(): Promise<Tab | undefined> {
    const kept = held;
    if (kept === undefined) return undefined;
    const tab = await browser.tabs.get(kept.id).catch(() => undefined);
    if (tab !== undefined && ungrouped(tab)) {
      if (tab.url === pageUrl || (tab.url === "about:blank" && !kept.committed)) return tab;
    }
    held = undefined;
    return undefined;
  }

  /** An open notice tab in no group, as after a restart of the background. */
  async function foundTab(): Promise<Tab | undefined> {
    const tab = (await browser.tabs.query({})).find(
      (each) => each.url === pageUrl && ungrouped(each),
    );
    if (tab !== undefined) held = { id: tab.id, committed: true };
    return tab;
  }

  function maySelect(): boolean {
    const asking = access.anyPromptOpen() || recipes.anyPageOpen();
    return !asking && now() - lastSelect >= SELECT_INTERVAL_MS;
  }

  /** Not async: a listener that returns a promise replies, and only the notice page gets one. */
  function answer(message: unknown, sender: MessageSender): Promise<unknown> | undefined {
    if (
      sender.id !== browser.runtime.id ||
      sender.url !== pageUrl ||
      fieldsOf(message)?.type !== "removed_files"
    ) {
      return undefined;
    }
    return Promise.resolve({ removals: [...rows], total });
  }
}

/** The part of a path after its last slash or backslash. */
function nameOf(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

/**
 * Untrusted text with every character that hides or reorders text replaced; past MAX_NAME_CHARS
 * code points, cut in the middle to … so that its last KEPT_END_CHARS stay.
 */
export function cleaned(text: string): string {
  // A page sets its title: only the units of the code points kept, and one more on each side for
  // HIDDEN's look-around, are read. A code point takes at most two units.
  const headUnits = 2 * (MAX_NAME_CHARS - KEPT_END_CHARS) + 2;
  const tailUnits = 2 * KEPT_END_CHARS + 2;
  const read =
    text.length > headUnits + tailUnits
      ? `${text.slice(0, headUnits)}${text.slice(-tailUnits)}`
      : text;
  const points = Array.from(read.replace(HIDDEN, "�"));
  if (points.length <= MAX_NAME_CHARS) return points.join("");
  const start = points.slice(0, MAX_NAME_CHARS - KEPT_END_CHARS).join("");
  return `${start}…${points.slice(-KEPT_END_CHARS).join("")}`;
}

function ungrouped(tab: Tab): boolean {
  return tab.groupId === undefined || tab.groupId === -1;
}
