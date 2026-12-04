/** A request from the background to the content script in a tab's top frame. */
export interface PageRequest {
  kind: typeof PAGE_REQUEST_KIND;
  type: string;
  /** The site the background checked, as `siteOf` returns it. */
  site: string;
  /**
   * A tag no document has had: a document takes the tag of the first tagged request it gets and
   * keeps it, as the first part of every element reference it hands out. Null for a request that
   * hands out no refs.
   */
  tag: string | null;
  /** Whether the session may only read the site, as the background read it right before sending. */
  readOnly: boolean;
  params: Record<string, unknown>;
}

/** What a page handler learns about its request beside the params. */
export interface PageRequestFacts {
  readOnly: boolean;
  /** The request's site, which the content script checked is its document's. */
  site: string;
}

/** The content script's reply, with the site of the document that answered. */
export type PageReply =
  | { ok: true; site: string; result: unknown }
  | { ok: false; site: string; code: string; message: string };

/** The content script's requests by type; a handler may return a promise. */
export type PageHandlers = Record<
  string,
  (params: Record<string, unknown>, request: PageRequestFacts) => unknown
>;

export const PAGE_REQUEST_KIND = "foxleash-page";

/** The most letters a document's tag has. */
export const MAX_TAG_LETTERS = 7;

const PAGE_TAG = new RegExp(`^[a-z]{1,${MAX_TAG_LETTERS}}$`);

/** Whether the value has the shape of a document's tag. */
export function isPageTag(value: unknown): value is string {
  return typeof value === "string" && PAGE_TAG.test(value);
}

/** The codes the background passes through from a content script's error reply. */
export const PAGE_ERROR_CODES: readonly string[] = [
  "invalid_params",
  "invalid_ref",
  "stale_ref",
  "ref_not_found",
  "page_changed",
  "invalid_target",
  "element_covered",
  "element_not_visible",
  "no_element_at_point",
  "in_frame",
  "cross_site_navigation",
  "protected_get_form",
  "not_editable",
  "no_effect",
  "site_read_only",
];

/** The background's cap on the length of a reply as JSON. */
export const MAX_PAGE_REPLY_CHARS = 2_000_000;

/** The background's cap on the length of a page's error message. */
export const MAX_ERROR_MESSAGE = 500;

/** A failure a page handler reports: `code` is one of `PAGE_ERROR_CODES`, `message` one plain sentence. */
export class PageError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** The value of an own property, else undefined: nothing is read through the prototype. */
export function ownField(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

/**
 * The content script's answer to a message: undefined, synchronously, for anything that is not
 * a Foxleash page request, so Firefox sends no reply; else a reply promise that never rejects.
 * `adopt` gets the tag of every tagged request that can be read, before anything else is checked.
 * `before` runs right before every handler, so memory the handlers share sees the page before the
 * handler changes it; a throw from it fails the request.
 */
export function handlePageMessage(
  message: unknown,
  ctx: {
    site: string | undefined;
    handlers: PageHandlers;
    adopt: (tag: string) => void;
    before: () => void;
  },
): Promise<PageReply> | undefined {
  if (!isRecord(message) || ownField(message, "kind") !== PAGE_REQUEST_KIND) return undefined;
  const site = ctx.site ?? "";
  const type = ownField(message, "type");
  const requestSite = ownField(message, "site");
  const params = ownField(message, "params");
  const tag = ownField(message, "tag");
  const readOnly = ownField(message, "readOnly");
  if (
    typeof type !== "string" ||
    typeof requestSite !== "string" ||
    !isRecord(params) ||
    (tag !== null && !isPageTag(tag)) ||
    typeof readOnly !== "boolean"
  ) {
    return Promise.resolve(
      failure(site, "invalid_params", "Foxleash's page script got a request it cannot read."),
    );
  }
  if (tag !== null) ctx.adopt(tag);
  if (ctx.site !== requestSite) {
    return Promise.resolve(
      failure(
        site,
        "page_changed",
        "The page changed while Foxleash was working in it; try again.",
      ),
    );
  }
  const handler = Object.hasOwn(ctx.handlers, type) ? ctx.handlers[type] : undefined;
  if (handler === undefined) {
    return Promise.resolve(
      failure(site, "invalid_params", "Foxleash's page script has no request of that type."),
    );
  }
  return run((given) => handler(given, { readOnly, site }), params, site, ctx.before);
}

/** The refusal of an act on a site the user allowed for reading only; `tool` names the act. */
export function readOnlyRefusal(site: string, tool: string): string {
  const keys =
    tool === "press_key"
      ? " On such a site press_key sends only PageUp, PageDown, Home, End, the arrow keys and Escape, without modifiers, and only to an element that is not a field, a drop-down or an editable area. To scroll, use scroll."
      : "";
  return `The user allowed Foxleash on ${site} for reading only, so ${tool} was refused and nothing was done in the page.${keys} To act there, call request_sites with this site: it asks the user to allow acting on it.`;
}

/**
 * Cuts text to at most `max` UTF-16 units without splitting a surrogate pair. `total` is the
 * original length, for the caller's truncation note.
 */
export function capText(
  text: string,
  max: number,
): { text: string; truncated: boolean; total: number } {
  const total = text.length;
  if (total <= max) return { text, truncated: false, total };
  let cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return { text: cut, truncated: true, total };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failure(site: string, code: string, message: string): PageReply {
  return { ok: false, site, code, message };
}

async function run(
  handler: (params: Record<string, unknown>) => unknown,
  params: Record<string, unknown>,
  site: string,
  before: () => void,
): Promise<PageReply> {
  try {
    before();
    const result: unknown = await handler(params);
    return { ok: true, site, result };
  } catch (error: unknown) {
    if (error instanceof PageError) return failure(site, error.code, error.message);
    return failure(site, "page_error", "The request failed in the page.");
  }
}
