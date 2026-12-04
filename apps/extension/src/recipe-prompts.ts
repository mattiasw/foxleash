import {
  JOIN_WAIT_MS,
  MAX_RECIPES,
  PROMPT_PAGE_TITLE,
  type RecipeFields,
  type Result,
  RUN_PAGE_TITLE,
  SAVE_RECIPE_TITLE,
  updateRecipeTitle,
} from "@foxleash/protocol";
import type { BrowserApi, Port, RuntimePort, Tab, Timers } from "./browser-api.ts";
import { recipeNotFound, ToolError } from "./handlers.ts";
import type { QuestionNotices } from "./question-notices.ts";
import { checkRecipe, findRecipe, lookOf, readRecipes, saveRecipe } from "./recipes.ts";
import type { SessionGroups } from "./session-groups.ts";
import { isRecord } from "./settings.ts";
import { hasPlainHost, MAX_SITE_HOST, secureSiteOf } from "./site.ts";
import {
  APPROVAL_WAIT_MS,
  approvalPending,
  FRONT_CHECK_MS,
  type FrontCheck,
  fieldsOf,
  portShowsPage,
  post,
  promptPlace,
  type SiteAccess,
  type SiteState,
  sessionStopped,
} from "./site-access.ts";

/** The extension page that shows a proposed recipe, which only the user's click saves. */
export const PROPOSE_PAGE = "propose.html";
/**
 * The extension page where only the user's click allows a saved recipe's sites, or the sites an
 * agent asked for, for the session.
 */
export const RUN_PAGE = "run.html";

const PORT_NAME = "recipe";
const JOIN_WAIT = `${JOIN_WAIT_MS / 60_000} minutes`;
// Recipe pages and pages asking for sites discarded, refused or closed without an answer that a
// session may have before Foxleash stops opening them.
const RECIPE_PROMPT_BUDGET = 3;
const READ_FAILED = "Firefox could not read the stored recipes. Reload the page to try again.";

export interface RecipePromptsDeps<Handle> {
  browser: Pick<BrowserApi, "runtime" | "tabs" | "windows" | "storage">;
  groups: Pick<
    SessionGroups,
    "createTab" | "ensureGroup" | "closeTab" | "showPromptWindow" | "windowInFront" | "isOwnWindow"
  >;
  access: Pick<
    SiteAccess,
    "openPrompt" | "siteStates" | "allowForSession" | "refuseIfStoppedAsking" | "stopped"
  >;
  timers: Timers<Handle>;
  /** Desktop notifications for questions whose window stayed behind other windows. */
  notices?: Pick<QuestionNotices, "show" | "clear">;
  /**
   * The session's open upload question, which no recipe page opens beside; `question` says what
   * it asks and `place` where it is, as `promptPlace` says it.
   */
  otherPrompt?: (session: string) => { tabId: number; question: string; place: string } | undefined;
}

export interface RecipePrompts {
  /** Opens the propose page in the session's group, selected; resolves with its tab once recorded. */
  propose(session: string, recipe: RecipeFields): Promise<Result<"recipe_propose">>;
  /**
   * Asks the user on the run page to allow the saved recipe's askable sites for the session, or
   * joins the session's run page for the same recipe; resolves at once, without a page, when no
   * site is askable.
   */
  run(session: string, name: string): Promise<Result<"recipe_run">>;
  /**
   * Asks the user on the run page to allow the askable ones of the sites an agent named for the
   * session, or joins the session's run page for the same sites and `readOnly`; resolves at once,
   * without a page, when no site is askable. Each list in the order of `sites`. The page opens
   * the Read only box of each askable site of `readOnly` ticked, and asks nothing about one of
   * them already allowed for reading only.
   */
  request(session: string, sites: string[], readOnly?: string[]): Promise<Result<"sites_request">>;
  /** The session's open recipe page, what it asks, and where it is, as `promptPlace` says it. */
  openPrompt(session: string): { tabId: number; question: string; place: string } | undefined;
  /** Whether a recipe page of any session, a detached propose page included, is open or opening. */
  anyPageOpen(): boolean;
  /**
   * Detaches the session's propose page, which can still save, ends its run page, and forgets the
   * session's budget.
   */
  endSession(session: string): void;
  /** Whether a tab showing `url` may close with a session's group: a recipe page no live prompt shows. */
  isBlankPage(url: string): boolean;
  /**
   * Removes and returns the tab and page URL of the session's newest answered run page that still
   * shows it, as far as Firefox has reported; the caller checks the tab.
   */
  take(session: string): { tabId: number; pageUrl: string } | undefined;
}

type RecipePage<Handle> = ProposePrompt | RunPrompt<Handle>;

interface ProposePrompt extends PageState {
  kind: "propose";
  /** The proposal, normalized by checkRecipe. */
  recipe: RecipeFields;
  /** The title the page was last sent, which it shows. */
  title: string;
}

interface RunPrompt<Handle> extends PageState {
  kind: "run";
  /** The stored recipe's name and description, as found when the page opened; none for a request. */
  recipe: RecipeShown | undefined;
  /** What a parallel call must match to join the page. */
  key: string;
  /** The recipe's or the request's sites. */
  sites: string[];
  /**
   * Each site's state when the page opened, in the sites' order; what the page shows. `also` is
   * the https site that allowing an askable http site also allows; `upgrade` marks a site of
   * `upgrades`; `ticked` marks an askable site the request named in `readOnly`, whose Read only
   * box the page opens ticked.
   */
  states: { site: string; state: SiteState; also?: string; upgrade?: true; ticked?: true }[];
  /**
   * Whether the request named sites to start ticked as Read only, which a call must name again to
   * join.
   */
  hinted: boolean;
  /** The sites the page shows as allowed by its Allow button. */
  askable: string[];
  /**
   * The named sites allowed for reading only that the page asks to allow acting on; always empty
   * on a recipe's page.
   */
  upgrades: string[];
  /** Each http site whose https site the page names, with that site. */
  twins: { site: string; twin: string }[];
  /** The start_recipe or request_sites calls waiting for the answer, each with its own clock. */
  waiters: RunWaiter<Handle>[];
}

interface RecipeShown {
  name: string;
  description: string;
}

/** What a run page asks about: a saved recipe's sites, or a request's. */
interface SitesAsked {
  recipe: RecipeShown | undefined;
  key: string;
  sites: string[];
  /** The sites whose Read only box opens ticked; always empty for a recipe. */
  readOnly: readonly string[];
}

interface RunWaiter<Handle> {
  resolve(result: Result<"recipe_run">): void;
  reject(error: ToolError): void;
  timer: Handle;
  front: FrontCheck<Handle> | undefined;
  /** Whether the request joined a page another request opened. */
  join: boolean;
}

interface PageState {
  session: string;
  tabId: number;
  /** The window Firefox last reported the tab in; undefined once it left it. */
  windowId: number | undefined;
  pageUrl: string;
  /** The tab has shown the page, so leaving it closes the prompt. */
  committed: boolean;
  /** The connected page; messages count only from this port. */
  port: Port | undefined;
  /** A page ever connected, so the user could have seen the proposal. */
  seen: boolean;
  /** A save is being handled. */
  answering: boolean;
  /** Its session ended; it counts toward no budget. Only a propose page detaches. */
  detached: boolean;
}

interface Shown {
  name: string;
  savedAt: string | null;
}

interface AnsweredPage {
  tabId: number;
  pageUrl: string;
}

export function createRecipePrompts<Handle>({
  browser,
  groups,
  access,
  timers,
  notices,
  otherPrompt,
}: RecipePromptsDeps<Handle>): RecipePrompts {
  // Maps throughout: session ids and recipe names may be "__proto__".
  const open = new Map<string, RecipePage<Handle>>();
  // By page URL: propose pages whose session ended.
  const detached = new Map<string, ProposePrompt>();
  // By session: pages discarded, refused or closed without an answer.
  const budget = new Map<string, number>();
  // By session: how often it ended, so an opening that awaited across an end records no page.
  const generations = new Map<string, number>();
  // By session: the tabs of answered run pages, newest last.
  const answered = new Map<string, AnsweredPage[]>();

  browser.runtime.onConnect.addListener(connect);
  browser.tabs.onRemoved.addListener((tabId) => {
    for (const prompt of promptsIn(tabId)) drop(prompt);
    forgetAnswered(tabId, () => true);
  });
  browser.tabs.onDetached.addListener((tabId) => {
    for (const prompt of promptsIn(tabId)) prompt.windowId = undefined;
  });
  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    const { url } = changeInfo;
    if (url !== undefined) forgetAnswered(tabId, (page) => url !== page.pageUrl);
    for (const prompt of promptsIn(tabId)) {
      if (changeInfo.url !== undefined && changeInfo.url !== prompt.pageUrl) {
        // Before the page commits, a URL can be a late event of the page it replaces.
        if (prompt.committed) drop(prompt);
      } else if (
        changeInfo.url === prompt.pageUrl ||
        (changeInfo.status === "complete" && tab.url === prompt.pageUrl)
      ) {
        prompt.committed = true;
      }
    }
  });

  return { propose, run, request, openPrompt, anyPageOpen, endSession, isBlankPage, take };

  async function propose(session: string, recipe: RecipeFields): Promise<Result<"recipe_propose">> {
    const generation = generationOf(session);
    refuseOpening(session);
    const pageUrl = `${browser.runtime.getURL(PROPOSE_PAGE)}?id=${crypto.randomUUID()}`;
    // Unloaded, the page cannot connect before its prompt is recorded.
    const tab = await groups.createTab(
      session,
      { url: pageUrl, active: false, discarded: true },
      () => refuseIfEnded(session, generation),
    );
    // No await from here until the prompt is recorded, so parallel requests see one prompt.
    try {
      refuseIfEnded(session, generation);
      refuseOpening(session);
    } catch (error) {
      await closeNewTab(tab.id);
      throw error;
    }
    const prompt: ProposePrompt = {
      kind: "propose",
      session,
      recipe,
      title: PROMPT_PAGE_TITLE,
      tabId: tab.id,
      windowId: tab.windowId,
      pageUrl,
      committed: false,
      port: undefined,
      seen: false,
      answering: false,
      detached: false,
    };
    open.set(session, prompt);
    let shown: Tab;
    try {
      await groups.ensureGroup(session, tab);
      // A page the user selected early may have been answered or left meanwhile; what the
      // tab shows now is the user's.
      if (!isLive(prompt)) return { tabId: tab.id };
      // The user stopped the session meanwhile: a page they never saw does not open.
      if (access.stopped(session)) throw sessionStopped();
      // The session ended meanwhile: a page the user opened early stays as it is and can still
      // save, and one they never saw does not open.
      if (prompt.committed && generationOf(session) !== generation) return { tabId: tab.id };
      refuseIfEnded(session, generation);
      // Loaded rather than only selected: a page the user selected before the prompt was
      // recorded loads again and connects.
      shown = await browser.tabs.update(tab.id, { url: pageUrl, active: true, loadReplace: true });
      prompt.windowId = shown.windowId;
    } catch (error) {
      if (isLive(prompt)) {
        abandon(prompt);
        await closeNewTab(tab.id);
      }
      throw error;
    }
    // Stopped while the page started loading: it shows that the request ended.
    if (access.stopped(session)) {
      if (isLive(prompt)) abandon(prompt);
      throw sessionStopped();
    }
    await groups.showPromptWindow(
      session,
      shown.windowId,
      () => !access.stopped(session) && generationOf(session) === generation,
    );
    return { tabId: tab.id };
  }

  async function run(session: string, name: string): Promise<Result<"recipe_run">> {
    const generation = generationOf(session);
    const recipe = await findRecipe(browser, name);
    if (recipe === undefined) throw recipeNotFound(name);
    const notPlain = recipe.sites.find((site) => !hasPlainHost(site));
    if (notPlain !== undefined) throw siteNotAsked(recipe.name, notPlain);
    return askForSites(session, generation, {
      recipe: { name: recipe.name, description: recipe.description },
      key: `recipe:${recipe.name}`,
      sites: recipe.sites,
      readOnly: [],
    });
  }

  async function request(
    session: string,
    sites: string[],
    readOnly: string[] = [],
  ): Promise<Result<"sites_request">> {
    const hinted = [...new Set(readOnly)].sort();
    // A site never contains a space or a "|", so a hinted key never equals an unhinted one.
    const key = `sites:${[...sites].sort().join(" ")}`;
    const answer = await askForSites(session, generationOf(session), {
      recipe: undefined,
      key: hinted.length === 0 ? key : `${key}|read-only:${hinted.join(" ")}`,
      sites,
      readOnly: hinted,
    });
    return inOrder(answer, sites);
  }

  async function askForSites(
    session: string,
    generation: number,
    { recipe, key, sites, readOnly }: SitesAsked,
  ): Promise<Result<"recipe_run">> {
    const named = new Set(sites);
    const twinOf = new Map<string, string>();
    for (const site of named) {
      const twin = secureSiteOf(site);
      // A site the caller named is listed on its own, not as another site's https site.
      if (twin !== undefined && !named.has(twin)) twinOf.set(site, twin);
    }
    const read = await access.siteStates(session, [...sites, ...twinOf.values()]);
    // Results and the page's list keep to the named sites.
    const states = new Map([...read].filter(([site]) => named.has(site)));
    const askable = sites.filter((site) => states.get(site) === "askable");
    const hinted = new Set(readOnly);
    // A recipe whose sites are all allowed, some for reading only, still starts at once; so does
    // a request whose read-only sites it named in readOnly.
    const upgrades =
      recipe === undefined
        ? sites.filter((site) => states.get(site) === "read_only" && !hinted.has(site))
        : [];
    if (askable.length === 0 && upgrades.length === 0) return resultOf(states, false);
    const twins = [...twinOf]
      .filter(([site, twin]) => states.get(site) === "askable" && read.get(twin) === "askable")
      .map(([site, twin]) => ({ site, twin }));
    const joined = pageToJoin(session, key);
    if (joined !== undefined) return join(joined, generation);
    const pageUrl = `${browser.runtime.getURL(RUN_PAGE)}?id=${crypto.randomUUID()}`;
    // Unloaded, the page cannot connect before its prompt is recorded.
    const tab = await groups.createTab(
      session,
      { url: pageUrl, active: false, discarded: true },
      () => refuseIfEnded(session, generation),
    );
    // No await from here until the prompt is recorded or joined, so parallel requests of one
    // recipe or one set of sites end with one page.
    let again: RunPrompt<Handle> | undefined;
    try {
      refuseIfEnded(session, generation);
      again = pageToJoin(session, key);
    } catch (error) {
      await closeNewTab(tab.id);
      throw error;
    }
    if (again !== undefined) {
      const answer = join(again, generation);
      // The page can be answered while the tab closes; the caller gets the rejection after.
      answer.catch(() => {});
      await closeNewTab(tab.id);
      return answer;
    }
    const prompt: RunPrompt<Handle> = {
      kind: "run",
      session,
      recipe,
      key,
      sites,
      states: [...states].map(([site, state]) => {
        const also = twins.find((entry) => entry.site === site)?.twin;
        if (upgrades.includes(site)) return { site, state, upgrade: true };
        const shown = also === undefined ? { site, state } : { site, state, also };
        return state === "askable" && hinted.has(site) ? { ...shown, ticked: true } : shown;
      }),
      hinted: hinted.size > 0,
      askable,
      upgrades,
      twins,
      waiters: [],
      tabId: tab.id,
      windowId: tab.windowId,
      pageUrl,
      committed: false,
      port: undefined,
      seen: false,
      answering: false,
      detached: false,
    };
    open.set(session, prompt);
    const { answer, waiter } = wait(prompt, false);
    let shown: Tab;
    try {
      await groups.ensureGroup(session, tab);
      // Answered, closed or ended meanwhile: the waiters, this one too, are settled.
      if (!isLive(prompt)) return answer;
      shown = await browser.tabs.update(tab.id, { url: pageUrl, active: true, loadReplace: true });
      prompt.windowId = shown.windowId;
    } catch (error) {
      if (!isLive(prompt)) return answer;
      abandon(prompt);
      await closeNewTab(tab.id);
      throw error;
    }
    // Stopped while the page loaded: no window comes to the front for it.
    if (access.stopped(session)) return answer;
    const wanted = () => !access.stopped(session) && generationOf(session) === generation;
    await groups.showPromptWindow(session, shown.windowId, wanted);
    if (wanted() && isLive(prompt) && prompt.waiters.includes(waiter) && !prompt.answering) {
      armFront(prompt, waiter, shown.windowId);
    }
    return answer;
  }

  function generationOf(session: string): number {
    return generations.get(session) ?? 0;
  }

  function refuseIfEnded(session: string, generation: number): void {
    if (generationOf(session) !== generation) {
      throw new ToolError("recipe_prompt_closed", "The session ended before the page opened.");
    }
  }

  function refuseOpening(session: string): void {
    refuseBesideSitePrompt(session);
    const page = open.get(session);
    if (page !== undefined) throw recipePromptOpen(page, placeOf(page));
    refuseOverBudget(session);
  }

  /** The session's run page asking what `key` names, or undefined when a new one may open. */
  function pageToJoin(session: string, key: string): RunPrompt<Handle> | undefined {
    refuseBesideSitePrompt(session);
    const page = open.get(session);
    if (page !== undefined) {
      if (page.kind === "run" && page.key === key) return page;
      throw recipePromptOpen(page, placeOf(page));
    }
    refuseOverBudget(session);
    // It asks about sites, so it opens no more once the session's site prompts stopped asking.
    access.refuseIfStoppedAsking(session);
    return undefined;
  }

  function refuseBesideSitePrompt(session: string): void {
    const site = access.openPrompt(session);
    if (site !== undefined) throw approvalPending(site.place, `whether to allow ${site.site}`);
    const page = otherPrompt?.(session);
    if (page !== undefined) throw approvalPending(page.place, page.question);
  }

  /** Where the page is now, with no await: results are built right before a load. */
  function placeOf(page: RecipePage<Handle>): string {
    return promptPlace(
      page.tabId,
      page.kind === "run" ? RUN_PAGE_TITLE : page.title,
      page.windowId === undefined ? undefined : groups.isOwnWindow(page.session, page.windowId),
    );
  }

  function refuseOverBudget(session: string): void {
    if ((budget.get(session) ?? 0) >= RECIPE_PROMPT_BUDGET) {
      throw new ToolError(
        "recipe_prompt_refused",
        "Foxleash opens no more recipe pages or pages asking for sites in this session after three that were discarded, refused or closed without an answer. Start a new session to be asked again.",
      );
    }
  }

  /** Waits on an open run page, drawing attention to its window. */
  async function join(
    prompt: RunPrompt<Handle>,
    generation: number,
  ): Promise<Result<"recipe_run">> {
    const { answer } = wait(prompt, true);
    // Only attention: activating the tab would move the page's buttons under the cursor.
    try {
      const tab = await browser.tabs.get(prompt.tabId);
      if (generationOf(prompt.session) === generation) {
        await browser.windows.update(tab.windowId, { drawAttention: true });
      }
    } catch {}
    return answer;
  }

  function wait(
    prompt: RunPrompt<Handle>,
    join: boolean,
  ): {
    answer: Promise<Result<"recipe_run">>;
    waiter: RunWaiter<Handle>;
  } {
    const { promise, resolve, reject } = Promise.withResolvers<Result<"recipe_run">>();
    // A caller that stopped listening must not leave an unhandled rejection behind.
    promise.catch(() => {});
    const waiter: RunWaiter<Handle> = {
      resolve,
      reject,
      timer: timers.setTimeout(() => timeOut(prompt, waiter), APPROVAL_WAIT_MS),
      front: undefined,
      join,
    };
    prompt.waiters.push(waiter);
    return { answer: promise, waiter };
  }

  function armFront(prompt: RunPrompt<Handle>, waiter: RunWaiter<Handle>, windowId: number): void {
    waiter.front = {
      windowId,
      timer: timers.setTimeout(() => frontDue(prompt, waiter), FRONT_CHECK_MS),
    };
  }

  function frontDue(prompt: RunPrompt<Handle>, waiter: RunWaiter<Handle>): void {
    if (!prompt.waiters.includes(waiter) || waiter.front === undefined) return;
    waiter.front.timer = undefined;
    // A page that has not connected yet runs the check from `connect`.
    if (prompt.seen) void checkFront(prompt, waiter);
  }

  async function checkFront(prompt: RunPrompt<Handle>, waiter: RunWaiter<Handle>): Promise<void> {
    const front = waiter.front;
    if (front === undefined) return;
    waiter.front = undefined;
    const inFront = await groups.windowInFront(front.windowId);
    const index = prompt.waiters.indexOf(waiter);
    if (inFront || !isLive(prompt) || prompt.answering || index === -1) return;
    prompt.waiters.splice(index, 1);
    timers.clearTimeout(waiter.timer);
    waiter.reject(
      new ToolError(
        "approval_timeout",
        prompt.recipe === undefined
          ? `Foxleash is asking the user to allow the sites ${placeOf(prompt)}, but that tab's Firefox window is not in front, so the user may not have seen the question. ${askAgain(prompt)}`
          : `Foxleash is asking the user to allow the recipe's sites ${placeOf(prompt)}, but that tab's Firefox window is not in front, so the user may not have seen the question. ${askAgain(prompt)}`,
      ),
    );
    notices?.show({ tabId: prompt.tabId, open: () => isLive(prompt) });
  }

  function timeOut(prompt: RunPrompt<Handle>, waiter: RunWaiter<Handle>): void {
    const index = prompt.waiters.indexOf(waiter);
    if (index === -1) return;
    // The page never showed, perhaps because the user left the tab before it loaded.
    if (!prompt.seen) {
      forget(prompt);
      rejectWaiters(prompt, recipePageClosed(prompt));
    } else {
      prompt.waiters.splice(index, 1);
      stopFront(waiter);
      waiter.reject(
        new ToolError(
          "approval_timeout",
          prompt.recipe === undefined
            ? `Foxleash is still asking the user to allow the sites ${placeOf(prompt)}. ${askAgain(prompt)}`
            : `Foxleash is still asking the user to allow the recipe's sites ${placeOf(prompt)}. ${askAgain(prompt)}`,
          // The MCP server repeats a join on a question still open until the user answers.
          waiter.join ? { join: true } : undefined,
        ),
      );
    }
  }

  /** The instruction after a run page's wait ended unanswered: the same call joins the page. */
  function askAgain(prompt: RunPrompt<Handle>): string {
    const same = prompt.hinted ? "the same sites and readOnly" : "the same sites";
    const call =
      prompt.recipe === undefined
        ? `call request_sites with ${same} again`
        : "call start_recipe with the same name again";
    return `Write the user one line saying where the question is and to answer it there. Then, in the same turn, ${call}: that call waits up to ${JOIN_WAIT} for the answer. Do not end your turn to wait for the user.`;
  }

  /** Takes every waiter off the prompt, stops its clock and settles it. */
  function settleWaiters(
    prompt: RunPrompt<Handle>,
    settle: (waiter: RunWaiter<Handle>) => void,
  ): void {
    for (const waiter of prompt.waiters.splice(0)) {
      timers.clearTimeout(waiter.timer);
      stopFront(waiter);
      settle(waiter);
    }
  }

  function stopFront(waiter: RunWaiter<Handle>): void {
    if (waiter.front?.timer !== undefined) timers.clearTimeout(waiter.front.timer);
    waiter.front = undefined;
  }

  function rejectWaiters(prompt: RunPrompt<Handle>, error: ToolError): void {
    settleWaiters(prompt, (waiter) => waiter.reject(error));
  }

  /** Never rejects; leaves a window's last tab. */
  async function closeNewTab(tabId: number): Promise<void> {
    const closed = await groups.closeTab(tabId, () => {}).catch(() => undefined);
    if (closed) await closed.removed.catch(() => {});
  }

  /** Forgets a live prompt that failed to open, without charging the budget. */
  function abandon(prompt: RecipePage<Handle>): void {
    forget(prompt);
    if (prompt.kind === "run") rejectWaiters(prompt, recipePageClosed(prompt));
    postTo(prompt, { type: "ended" });
  }

  function openPrompt(
    session: string,
  ): { tabId: number; question: string; place: string } | undefined {
    const prompt = open.get(session);
    if (prompt === undefined) return undefined;
    return { tabId: prompt.tabId, question: questionOf(prompt), place: placeOf(prompt) };
  }

  function anyPageOpen(): boolean {
    return open.size > 0 || detached.size > 0;
  }

  function endSession(session: string): void {
    generations.set(session, generationOf(session) + 1);
    budget.delete(session);
    answered.delete(session);
    const prompt = open.get(session);
    if (prompt === undefined) return;
    open.delete(session);
    if (prompt.kind === "run") {
      notices?.clear(prompt.tabId);
      rejectWaiters(prompt, recipePageClosed(prompt));
      postTo(prompt, { type: "ended" });
      return;
    }
    prompt.detached = true;
    detached.set(prompt.pageUrl, prompt);
  }

  function isBlankPage(url: string): boolean {
    return (
      (url.startsWith(browser.runtime.getURL(PROPOSE_PAGE)) ||
        url.startsWith(browser.runtime.getURL(RUN_PAGE))) &&
      !prompts().some((prompt) => prompt.pageUrl === url)
    );
  }

  function take(session: string): AnsweredPage | undefined {
    const pages = answered.get(session);
    const page = pages?.pop();
    if (pages?.length === 0) answered.delete(session);
    return page;
  }

  function connect(port: RuntimePort): void {
    if (port.name !== PORT_NAME) return;
    const prompt = prompts().find((candidate) =>
      portShowsPage(port, browser.runtime.id, PORT_NAME, candidate.pageUrl, candidate.tabId),
    );
    if (prompt === undefined) {
      post(port, { type: "ended" });
      try {
        port.disconnect();
      } catch {}
      return;
    }
    prompt.port = port;
    prompt.seen = true;
    // A page that connects has just loaded: it carries its static title until it gets a proposal.
    if (prompt.kind === "propose") prompt.title = PROMPT_PAGE_TITLE;
    if (prompt.kind === "run") {
      for (const waiter of [...prompt.waiters]) {
        if (waiter.front !== undefined && waiter.front.timer === undefined) {
          void checkFront(prompt, waiter);
        }
      }
    }
    prompt.committed = true;
    port.onMessage.addListener((message) => receive(prompt, port, message));
    port.onDisconnect.addListener(() => {
      if (prompt.port === port) prompt.port = undefined;
    });
  }

  function receive(prompt: RecipePage<Handle>, port: Port, message: unknown): void {
    if (prompt.port !== port || !isLive(prompt)) return;
    const fields = fieldsOf(message);
    if (prompt.kind === "run") {
      if (fields?.type === "ready") {
        post(
          port,
          prompt.recipe === undefined
            ? { type: "sites", sites: prompt.states }
            : {
                type: "run",
                name: prompt.recipe.name,
                description: prompt.recipe.description,
                sites: prompt.states,
              },
        );
      } else if (fields?.type === "answer" && fields.answer === "allow") {
        const ticked = tickedOf(fields.readOnly, [...prompt.askable, ...prompt.upgrades]);
        if (ticked === undefined) return;
        if (onlyUpgrades(prompt) && prompt.upgrades.every((site) => ticked.has(site))) {
          refuse(prompt, true);
        } else {
          void allow(prompt, ticked);
        }
      } else if (fields?.type === "answer" && fields.answer === "no") {
        refuse(prompt, onlyUpgrades(prompt));
      }
    } else if (fields?.type === "ready") {
      void showProposal(prompt, port);
    } else if (fields?.type === "answer" && fields.answer === "save") {
      const given = fieldsOf(fields.fields);
      const shown = shownOf(fields.shown);
      // The page only ever echoes the name it was sent.
      if (given !== undefined && shown?.name === prompt.recipe.name) {
        void save(prompt, given, shown);
      }
    } else if (fields?.type === "answer" && fields.answer === "discard") {
      discard(prompt);
    }
  }

  async function showProposal(prompt: ProposePrompt, port: Port): Promise<void> {
    const recipes = await readRecipes(browser).catch(() => undefined);
    if (!isLive(prompt) || prompt.port !== port) return;
    if (recipes === undefined) {
      // Without the stored version, an update would show as a new recipe.
      post(port, { type: "problems", problems: [{ text: READ_FAILED }] });
      return;
    }
    const look = lookOf(prompt.recipe.name);
    const current =
      recipes.find(({ name }) => name === prompt.recipe.name) ??
      recipes.find(({ name }) => lookOf(name) === look);
    // A stored name that looks the same is the recipe this proposal updates: saving under the
    // proposed name would be refused as taken.
    if (current !== undefined) prompt.recipe = { ...prompt.recipe, name: current.name };
    prompt.title = current === undefined ? SAVE_RECIPE_TITLE : updateRecipeTitle(current.name);
    post(
      port,
      current === undefined
        ? { type: "propose", fields: prompt.recipe }
        : { type: "propose", fields: prompt.recipe, current },
    );
  }

  async function save(
    prompt: ProposePrompt,
    given: Record<string, unknown>,
    shown: Shown,
  ): Promise<void> {
    if (prompt.answering) return;
    prompt.answering = true;
    const checked = checkRecipe({
      name: given.name,
      description: given.description,
      sites: given.sites,
      steps: given.steps,
    });
    if (!checked.ok) {
      prompt.answering = false;
      postTo(prompt, { type: "problems", problems: checked.problems });
      return;
    }
    let result: Awaited<ReturnType<typeof saveRecipe>>;
    try {
      // Never replaceShown: a renamed proposal is a new recipe, and the shown one stays.
      result = await saveRecipe(browser, checked.recipe, { shown });
    } catch {
      prompt.answering = false;
      if (isLive(prompt)) {
        postTo(prompt, {
          type: "problems",
          problems: [{ text: "Firefox could not save the recipe. Try again." }],
        });
      }
      return;
    }
    // Dropped while saving: what was stored stays, as it was the user's click.
    if (!isLive(prompt)) return;
    if (result.ok) {
      forget(prompt);
      postTo(prompt, { type: "done", answer: "saved" });
      return;
    }
    prompt.answering = false;
    if (result.reason === "exists") {
      const taken = result.current?.name ?? checked.recipe.name;
      postTo(prompt, {
        type: "problems",
        problems: [{ field: "name", text: `A recipe named ${taken} exists.` }],
      });
    } else if (result.reason === "changed") {
      // The page shows the stored version it was sent, and retitles itself for it.
      prompt.title =
        result.current === undefined ? SAVE_RECIPE_TITLE : updateRecipeTitle(result.current.name);
      postTo(
        prompt,
        result.current === undefined
          ? { type: "changed" }
          : { type: "changed", current: result.current },
      );
    } else {
      postTo(prompt, {
        type: "problems",
        problems: [
          {
            text: `Foxleash keeps at most ${MAX_RECIPES} recipes. Delete one in Foxleash's settings first.`,
          },
        ],
      });
    }
  }

  async function allow(prompt: RunPrompt<Handle>, ticked: ReadonlySet<string>): Promise<void> {
    if (prompt.answering) return;
    prompt.answering = true;
    // The answer is in time even when reading the settings is slow.
    for (const waiter of prompt.waiters) {
      timers.clearTimeout(waiter.timer);
      stopFront(waiter);
    }
    // A twin gets its http site's choice, as the page says. A ticked upgrade is kept, not granted.
    const readOnly = new Set([
      ...prompt.askable.filter((site) => ticked.has(site)),
      ...prompt.twins.filter(({ site }) => ticked.has(site)).map(({ twin }) => twin),
    ]);
    const upgrade = new Set(prompt.upgrades.filter((site) => !ticked.has(site)));
    let before: Map<string, SiteState>;
    let granted: string[];
    try {
      // Every read comes before the grant, so a grant is never followed by a failure report.
      before = await access.siteStates(prompt.session, prompt.sites);
      // A twin follows its http site, as the page says: not granted once that site is not askable,
      // unless it is a ticked one that a stored grant now allows, which allowForSession narrows.
      const shownTwins = prompt.twins
        .filter(
          ({ site }) =>
            before.get(site) === "askable" ||
            (readOnly.has(site) && before.get(site) === "allowed"),
        )
        .map(({ twin }) => twin);
      granted = await access.allowForSession(
        prompt.session,
        [...prompt.askable, ...shownTwins, ...upgrade],
        () => isLive(prompt),
        { readOnly, upgrade },
      );
    } catch {
      if (!isLive(prompt)) return;
      // Not charged: the user did answer.
      forget(prompt);
      rejectWaiters(
        prompt,
        new ToolError(
          "recipe_prompt_closed",
          prompt.recipe === undefined
            ? `Firefox could not read Foxleash's settings, so the sites were not allowed. Call request_sites with ${prompt.hinted ? "the same sites and readOnly" : "the same sites"} again.`
            : "Firefox could not read Foxleash's settings, so the recipe's sites were not allowed. Call start_recipe with the same name again.",
        ),
      );
      postTo(prompt, { type: "ended" });
      return;
    }
    // Closed or ended meanwhile: its waiters are settled, and a grant made stays, as it was the
    // user's click.
    if (!isLive(prompt)) return;
    forget(prompt);
    const late = prompt.waiters.length === 0;
    const states = new Map(before);
    for (const site of granted) {
      if (before.has(site)) states.set(site, readOnly.has(site) ? "read_only" : "allowed");
    }
    const result = resultOf(states, true);
    settleWaiters(prompt, (waiter) => waiter.resolve(result));
    remember(prompt);
    postTo(prompt, { type: "done", answer: "allow", late });
  }

  /**
   * The sites are not refused in the session: each not allowed yet still asks on its own later, and
   * one allowed for reading only stays so. `kept` when a page that asked only upgrades kept them.
   */
  function refuse(prompt: RunPrompt<Handle>, kept: boolean): void {
    if (prompt.answering) return;
    forget(prompt);
    charge(prompt);
    const late = prompt.waiters.length === 0;
    rejectWaiters(prompt, refusalOf(prompt, kept));
    remember(prompt);
    postTo(prompt, { type: "done", answer: kept ? "kept" : "no", late });
  }

  /** Records an answered run page, before any waiting call resumes, for the next tab_open. */
  function remember(prompt: RunPrompt<Handle>): void {
    const pages = answered.get(prompt.session) ?? [];
    pages.push({ tabId: prompt.tabId, pageUrl: prompt.pageUrl });
    answered.set(prompt.session, pages);
  }

  function discard(prompt: ProposePrompt): void {
    if (prompt.answering) return;
    forget(prompt);
    charge(prompt);
    postTo(prompt, { type: "done", answer: "discarded" });
  }

  /** Closes a page left without an answer; it counts once the user could have seen it. */
  function drop(prompt: RecipePage<Handle>): void {
    if (!isLive(prompt)) return;
    forget(prompt);
    if (prompt.seen && !prompt.answering) charge(prompt);
    if (prompt.kind === "run") rejectWaiters(prompt, recipePageClosed(prompt));
    postTo(prompt, { type: "ended" });
  }

  function postTo(prompt: RecipePage<Handle>, message: unknown): void {
    if (prompt.port !== undefined) post(prompt.port, message);
  }

  function prompts(): RecipePage<Handle>[] {
    return [...open.values(), ...detached.values()];
  }

  function promptsIn(tabId: number): RecipePage<Handle>[] {
    return prompts().filter((prompt) => prompt.tabId === tabId);
  }

  function isLive(prompt: RecipePage<Handle>): boolean {
    return prompt.detached
      ? detached.get(prompt.pageUrl) === prompt
      : open.get(prompt.session) === prompt;
  }

  function forget(prompt: RecipePage<Handle>): void {
    if (prompt.detached) detached.delete(prompt.pageUrl);
    else open.delete(prompt.session);
    notices?.clear(prompt.tabId);
  }

  function charge(prompt: RecipePage<Handle>): void {
    if (prompt.detached) return;
    budget.set(prompt.session, (budget.get(prompt.session) ?? 0) + 1);
  }

  /** Forgets the answered run pages in `tabId` that `gone` says the tab no longer shows. */
  function forgetAnswered(tabId: number, gone: (page: AnsweredPage) => boolean): void {
    for (const [session, pages] of answered) {
      const kept = pages.filter((page) => page.tabId !== tabId || !gone(page));
      if (kept.length === 0) answered.delete(session);
      else answered.set(session, kept);
    }
  }
}

/** Whether the run page asks only to allow acting on sites allowed for reading only. */
function onlyUpgrades(prompt: RunPrompt<unknown>): boolean {
  return prompt.askable.length === 0 && prompt.upgrades.length > 0;
}

function refusalOf(prompt: RunPrompt<unknown>, kept: boolean): ToolError {
  if (prompt.recipe !== undefined) {
    return new ToolError(
      "recipe_refused",
      "The user did not allow the recipe's sites in this session.",
    );
  }
  if (kept) {
    return new ToolError(
      "sites_refused",
      "The user kept these sites read only in this session. Do not ask again unless the user asks.",
    );
  }
  return new ToolError(
    "sites_refused",
    prompt.upgrades.length === 0
      ? "The user did not allow these sites in this session. Each still asks on its own when opened."
      : "The user did not allow these sites in this session. Each site not allowed yet still asks on its own when opened, and a site allowed for reading only stays so.",
  );
}

function recipePromptOpen(page: RecipePage<unknown>, place: string): ToolError {
  return new ToolError(
    "recipe_prompt_open",
    `Foxleash is still asking the user ${questionOf(page)} ${place}. Try again after the user has answered there.`,
  );
}

function questionOf(page: RecipePage<unknown>): string {
  if (page.kind === "propose") return "whether to save a recipe";
  return page.recipe === undefined
    ? "whether to allow the sites the agent asked for"
    : "whether to allow the recipe's sites";
}

function recipePageClosed(prompt: RunPrompt<unknown>): ToolError {
  return new ToolError(
    "recipe_prompt_closed",
    prompt.recipe === undefined
      ? `The page asking about the agent's sites in tab ${prompt.tabId} closed without an answer.`
      : `The recipe page in tab ${prompt.tabId} closed without an answer.`,
  );
}

function siteNotAsked(name: string, site: string): ToolError {
  return new ToolError(
    "invalid_url",
    `The recipe ${JSON.stringify(name)} lists ${JSON.stringify(site)}, whose host is not a domain name of at most ${MAX_SITE_HOST} characters or an IP address, so Foxleash does not ask about it; the user can remove it from the recipe in Foxleash's settings.`,
  );
}

/** request_sites's result: each list put in the order the caller named the sites. */
function inOrder(result: Result<"sites_request">, sites: string[]): Result<"sites_request"> {
  return {
    asked: result.asked,
    allowed: sites.filter((site) => result.allowed.includes(site)),
    blocked: sites.filter((site) => result.blocked.includes(site)),
    refused: sites.filter((site) => result.refused.includes(site)),
    readOnly: sites.filter((site) => result.readOnly.includes(site)),
  };
}

/**
 * start_recipe's and request_sites's result: the sites of each state but askable, in their order;
 * a site allowed for reading only is in `allowed` and `readOnly`.
 */
function resultOf(states: Map<string, SiteState>, asked: boolean): Result<"recipe_run"> {
  const result: Result<"recipe_run"> = {
    asked,
    allowed: [],
    blocked: [],
    refused: [],
    readOnly: [],
  };
  for (const [site, state] of states) {
    if (state === "read_only") {
      result.allowed.push(site);
      result.readOnly.push(site);
    } else if (state === "allowed") result.allowed.push(site);
    else if (state === "blocked") result.blocked.push(site);
    else if (state === "refused") result.refused.push(site);
  }
  return result;
}

/**
 * The sites an Allow answer ticks Read only for, or undefined unless it is a list naming only rows
 * the page offered a box for.
 */
function tickedOf(value: unknown, askable: readonly string[]): Set<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: unknown[] = value;
  const ticked = new Set<string>();
  // By index: a hole reads as undefined and is refused, where `every` would skip it.
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (typeof entry !== "string" || !askable.includes(entry)) return undefined;
    ticked.add(entry);
  }
  return ticked;
}

/** The token a page echoes: the name it was sent and the savedAt of the version it shows. */
function shownOf(value: unknown): Shown | undefined {
  if (!isRecord(value)) return undefined;
  const { name, savedAt } = value;
  if (typeof name !== "string" || (savedAt !== null && typeof savedAt !== "string")) {
    return undefined;
  }
  return { name, savedAt };
}
