# 0046: An agent can ask for a task's sites on one page, granted for the session by one click

**Status:** Accepted, 2026-11-13.

Amended 2026-11-30: the agent's next `tab_open` after the user answers the run page loads in that
page's tab, so an answered page no longer stays behind as an extra tab.

Amended 2026-12-01: an http site on the default port that the page lists also allows its https
site, which the page names beside it ([0007](0007-per-site-approval-and-tab-redaction.md)); the
click grants at most the listed sites and those https sites.

Amended 2026-12-03: each asked site has a Read only box, so the click can grant a site for
reading only; the result lists those sites in `readOnly`.

Amended 2026-12-04: the page also asks about a named site allowed for reading only, and an
unticked box there lets the agent act on it for the session only, never stored, so the agent has
a way to ask after a `site_read_only` refusal.

Amended 2026-12-04: `readOnly` names sites whose box starts ticked, and the intro then says so; a
named site already allowed is not asked, so the hint only narrows. An extension without this
change ignores `readOnly` without a word and asks as it did, so only the user's click on the page
it shows grants, and the protocol version stays.

## Context

[0007](0007-per-site-approval-and-tab-redaction.md) asks the user once per site, in the tab
that is about to load it, and [0035](0035-recipes-saved-and-run-only-by-a-user-click.md)
added one exception: the sites of a recipe the user saved are granted for a session by one
click on an extension page. A task without a recipe that spans several sites still interrupts
the user once per site: each `tab_open` on a new site waits up to 30 s for its own prompt, and
a missed prompt costs the agent another round trip.

Letting the agent name the sites moves the approval boundary: the list now comes from the
agent, which a page it read may have fooled, not from a recipe the user saved. A fooled agent
could ask for many sites at once, or keep asking, hoping for a click without reading.

## Decision

- `request_sites` (method `sites_request`) takes a list of addresses. The extension reduces
  each to its site exactly as a recipe's sites are reduced (`siteOfEntry` in
  `apps/extension/src/recipes.ts`), collapses duplicates in the agent's order, and refuses with
  `invalid_params`, before any page opens or any setting is read, a list with an entry that is
  not an http or https address, has a user name or a wildcard, or a host over 253 characters,
  or a host that is neither an IP address nor dot-separated labels of 1 to 63 letters, digits,
  hyphens or underscores (the page shows each host as it is, and punctuation would let the
  agent write sentences there), and a list of more than `MAX_RECIPE_SITES` (20) distinct sites. It never trusts the MCP
  server's schema for these bounds (`sitesRequest` in `apps/extension/src/handlers.ts`).
- The request reuses the recipe run page (`run.html`, `apps/extension/src/recipe-prompts.ts`):
  one page in the session's tab group lists each site in full with its state and a fixed intro
  from Foxleash, and a Read only box beside each site it asks about; nothing else from the agent
  reaches the page but which boxes start ticked: those of the asked sites the call's `readOnly`
  names, which must be sites of the list.
- Only a trusted click on the page's armed Allow button grants anything: the page sends its
  answer only on an `isTrusted` click after the buttons armed, and the extension takes it only
  from the port `portShowsPage` ties to the page's URL and tab. Allow grants the askable sites
  for this session only, never always; `allowForSession` reads the states again after the click,
  so the blocklist and the session's refusals still win. Each ticked site, and the https site
  of a ticked http site, is granted for reading only
  ([0007](0007-per-site-approval-and-tab-redaction.md)); the answer's `readOnly` list must name
  only sites the page offered a box for, or the whole answer is ignored, so it can only keep a
  site from a grant the page offered. Sites already allowed in full, blocked or refused in the
  session are not asked. A named site allowed for reading only that `readOnly` does not name is
  an upgrade row with a box: left unticked, Allow grants it in full for the session only, only
  when the fresh read still finds it read only, and never stores it; its https site is not
  touched. Otherwise the page only narrows a mode: a ticked site that a stored grant allows in
  full by the time of the click is held for reading only in the session, as a session's own
  answer decides the mode. When no site is askable or an upgrade the call returns at once without
  a page. The result lists in `readOnly` the allowed sites the session may only read.
- Don't allow fails the call (`sites_refused`) and refuses no site: each not allowed yet still
  asks on its own when opened, as for a recipe, and a site allowed for reading only stays so. A
  page that asked only upgrades, answered with all of them kept or with Don't allow, fails the
  same way and counts toward the budget. Closing the page fails it (`recipe_prompt_closed`).
- A request page shares every limit of the recipe pages: one page at a time per session, across
  propose, run and request pages; none beside an open site prompt; none once the session's site
  prompts stopped asking; and one budget of three pages discarded, refused or closed without an
  answer. Two calls for the same set of sites and of `readOnly` sites share one page and one
  click, so no call answers through a page that asks other than it did; a recipe and a
  request never join each other's page.
- After Allow or Don't allow, the session's next `tab_open` on a site it may act on loads in the
  answered page's tab while that tab still shows the page, loaded, in the session's group, as
  [0030](0030-approval-prompt-tab-created-unloaded-on-the-prompt.md) does for the site prompt.

## Alternatives rejected

- **An "always" option on the page.** One click on a list an agent wrote would widen the stored
  grants for every later session, the reason 0035 has none for recipes.
- **Free text from the agent explaining why it needs the sites.** A fooled agent would write
  whatever makes the user click; the page shows only the sites and Foxleash's own words.
- **A separate budget or page kind for requests.** A fooled agent could alternate between
  recipe pages and request pages to be asked six times instead of three, and a second page kind
  would duplicate the run page's handling of trusted clicks, closing and session ends.
- **`request_sites` taking an address to open after Allow.** A schema change that `start_recipe`
  would need too.
- **Closing the page on Allow.** The user's view would jump to another tab, and in a session's own
  window ([0044](0044-each-agent-session-in-its-own-window.md)) it can be the window's last tab.

## Consequences

- A user who clicks Allow without reading grants up to 20 sites the agent named for the rest of
  the session, as a user who allows each site's prompt without reading does one at a time, and,
  since an upgrade's box starts unticked, lets the agent act on each named site allowed for
  reading only. The page shows every site in full, and grants end with the session.
- A host's labels can still spell words; the page's intro says that only the addresses, and
  which boxes start ticked when `readOnly` ticked one, come from the agent.
- Don't allow refuses nothing, so a fooled agent can still open each site not allowed yet and get
  its own prompt, and a site allowed for reading only stays so; after three refused or closed
  request pages the session gets no more pages.
- Sites outside the list still ask one by one, except the https site of a listed http site on
  the default port, which the page names; nothing in the site prompts changes.
