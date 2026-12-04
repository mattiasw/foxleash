# 0007: A session acts only on sites the user approved, and sees other tabs redacted to their site

**Status:** Accepted, 2026-10-19. Amended by [0101](0101-agent-loads-cancel-redirect-hops-to-blocklisted-sites.md), 2026-11-19: a redirect from an approved page
to a site on the blocklist, in a load the agent started, is cancelled before it is sent rather
than accepted with redaction.

Amended 2026-12-01: allowing an http site on the default port also allows its https site, never
the reverse; a load the agent started that ends on another site the session may not act on says
so (`left`) rather than asking.

Amended 2026-12-03: a box on the prompt allows a site for reading only; the background refuses
acts there, the session's own answer decides the mode, and a click on an http site's prompt never
widens or rewrites its https site's grant. Why: a grant could only be in full, so a site the agent
only needs to read gave a fooled agent its clicks, typing and forms too.

Amended 2026-12-04: the settings page switches a stored grant's mode and a session's mode for a
site it holds, widening only on a trusted click. Why: changing a mode meant revoking or
forgetting the site and approving it again.

Amended 2026-12-04: the page `request_sites` opens can also let the agent act on a site it may
only read, for the session only, on a trusted click
([0046](0046-agents-ask-for-a-tasks-sites-on-one-page.md)). Why: a `site_read_only` refusal left
the agent no way to ask.

## Context

Foxleash acts in the user's logged-in Firefox, and a page can carry instructions aimed at the
model ([0002](0002-safeguards-live-in-foxleash-not-the-mcp-client.md)). The first safeguard is
that an agent session acts on a site only after the user approved it in the browser. That needs
a definition of a site, a place to keep the user's answers, a moment at which to ask, and a rule
for what the agent may learn about tabs on sites nobody approved. A tab's URL and title can
carry private data on their own: an OAuth `?code=` on a callback page, a webmail title with the
account address, the path of a local file.

## Decision

**A site is the origin of an http or https URL**, as the WHATWG URL parser gives it (scheme,
lowercase punycoded host, and the port only when it is not the scheme's default), with one
trailing dot of the host stripped, so `https://example.com./` and `https://example.com` are one
site. The scheme is part of the site, so approving `https://intranet.example` does not approve
`http://intranet.example`. Every other scheme (`file:`, `about:`, `moz-extension:`, `data:`,
`blob:`) has no site and can never be approved. `siteOf` in `apps/extension/src/site.ts`
computes it; a host that still ends in a dot after stripping one has no site.

**Allowing an http site on the default port also allows its https site** (`secureSiteOf`), with
the same answer, when the page named it and it is askable at the click. Otherwise opening
`http://www.wikipedia.org` asked again once the load reached https, and for an HSTS site, whose
http address Firefox never loads ([0101](0101-agent-loads-cancel-redirect-hops-to-blocklisted-sites.md),
M5), an http approval did nothing. The cost: anyone on the network can change an http page, so
an agent it fools can then act on the https site, with its secure cookies, unasked. The question
names both sites. Checks still compare whole sites. The https site gets the answer's mode only
when it is askable; one the session holds and that is not stored is stored in the stricter of the
answer's mode and the session's, and a stored one is not written at all, so an agent opening the
http address cannot get the https grant widened or rewritten by the click it provokes.

**Approvals are stored one key per site.** An "always" answer is the `storage.local` key
`site:<site>` holding `{ "grantedAt": "<ISO 8601>" }`, with `"readOnly": true` added for a site
allowed for reading only, written in one `storage.local.set` (one key,
or two with the https site) and removed one key at a time. A key that is not `site:` followed by
exactly what `siteOf` gives back, or whose value is not an object with an own string
`grantedAt`, is ignored and logged as a warning, never honoured. The settings page (`options.html`,
in the add-ons manager) lists these sites, each with a Revoke button and a button that switches
its mode: it reads that one key and writes it back with the same `grantedAt`, never creating one.
A revoke between that read and write, in this or another settings tab, is written back;
`storage.local` has no compare-and-set, and both are the user's clicks. Approvals for one session
only live in the background's memory, keyed by the MCP session id. The settings page switches a
session's mode with a `mode` message the background takes only from that page, which changes only
a site the session holds and never allows one. Widening (Allow acting) acts only on a trusted
click.

**Who may write a grant.** `storage.local` is writable from every extension context, including
content scripts the extension injects into web pages. So, next to the per-frame rule below:
scripts Foxleash injects into web pages never read or write `storage`; grants are written only
by the extension's own pages and its background. Nothing in the extension is test-only, and no
native-messaging method writes settings; the end-to-end tests seed settings through the
settings page ([0008](0008-e2e-tests-act-in-extension-pages-through-bidi-and-marionette.md)).

**Tabs on unapproved sites are redacted.** Every tab that `tabs_list`, `tab_open` and
`navigate` return carries its URL and title only while its current URL is on a site approved
for the session (stored, or for this session). Any other tab shows its site as the URL and an
empty title; `about:blank` shows `about:blank`, any other page that is not a website only its
scheme (a local file shows `file:`), and a URL that cannot be parsed shows nothing. A tab that
is still loading shows no title, since Firefox can report the new URL before the new title.
When the settings cannot be read, the call fails instead of returning unredacted tabs.

**The gate runs before the request.** `tab_open` with a URL, `navigate` with a URL and
`navigate` `reload` check the target site before anything is sent, so a fooled agent cannot
leak data in an address on a site nobody approved before the user is asked.

**The prompt is an extension page loaded into the tab**, which web content cannot cover or
click. It is answered only by a trusted click (`event.isTrusted`) on a button that is armed: a
short delay after the page is visible and focused, so a click meant for the replaced page cannot
land on it. Nothing arriving over native messaging can answer it. It offers three answers:
"Allow this session" grants the site to this MCP session only; "Always allow" stores the grant
until the user revokes it; "Don't allow" fails the request and is remembered for the session.

**A grant can be read-only.** A box above the answers, unticked by default, makes either allow
answer read-only; ticking or clearing it restarts the arming delay. On such a site the background
refuses click, drag, type, fill_form, upload_file and press_key but for a few reading keys
(`site_read_only`), before anything is sent; frames need no rule, since no act reaches another
site's document. The session's own answer decides the mode over a stored grant, and the latest
click on the site's own prompt, on the page that allows a recipe's or a task's sites
([0046](0046-agents-ask-for-a-tasks-sites-on-one-page.md)), or on its mode button on the settings
page, sets it. A plain load
still sends requests with the user's cookies, the agent still reads the whole site, and a page's
scripts still react to hover, scroll and those keys. A build before this one reads a stored
read-only grant as full; that is accepted, since an add-on is never downgraded.

**Each session has a prompt budget**: at most one open prompt, and no more prompts once three
were refused or closed without an answer, so a fooled agent cannot loop on prompts with a new
host each time.

**The per-frame rule.** Every later tool that reads or acts in page content checks the URL of
each frame it touches against the same view of approved and blocked sites, not only the tab's
top-level URL.

Until the prompt exists, nothing is gated: the agent can open any web address, a tab on a site
without a stored grant is only redacted, and a site can be approved only by a stored grant.
The release check refuses a release whose listed safeguards are not built, so the add-on
cannot ship claiming a prompt it does not have.

## Alternatives rejected

- **The registrable domain (eTLD+1) as the site.** It needs the public suffix list: a package,
  or about 250 KB of bundled MPL-licensed data with a refresh routine that Mozilla's reviewers
  would read too. Origins need no data and give narrower grants: approving
  `https://mail.example.com` does not approve `https://pay.example.com`. The cost is more
  prompts on sites that span hosts.
- **Allowing https also allows http.** Anyone on the network can change an http page, so it
  would open a new way in for injected instructions.
- **Asking after the page loaded.** The request, and any data the agent put in its address,
  would already have reached the site.
- **Showing the approval prompt by itself for the site a load the agent started ends on.** Mostly
  that is a sign-in bounce: the prompt would cover the form the user fills in and ask them to
  approve the identity provider for the agent, which 0101 rejects. The page, not the agent,
  would choose what the user is asked, right after an approval. The request has already reached
  the site, so the prompt protects nothing; asking at the hop brings back the first problem.
- **An overlay injected into the page as the prompt.** The page could hide, cover or click it.
- **Returning full URLs and titles for every tab in the group.** Tabs the user moved into the
  group, or that a page or the user navigated elsewhere, would show the agent private URLs and
  titles of sites nobody approved.

## Consequences

Two paths cannot be gated before the request, so the add-on listing must disclose both once
the gate ships.
`navigate` `back` and `forward` can land on an unapproved site already in the tab's history;
the result is redacted. A page on an approved site can redirect to an unapproved one before any
prompt, an open redirect that carries data the agent put in the approved URL included; the
result is redacted, but the data has left.

Sites that span several hosts ask once per host.

A slow answer followed by a slow load can together exceed the host's 60 s request timeout
(`apps/server/src/host.ts`). The answer is recorded either way, so the agent's retry succeeds.
