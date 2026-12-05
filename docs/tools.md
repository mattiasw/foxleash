# Tools

What each Foxleash tool does, with its limits and timings. The [README](../README.md) has the
overview, and [security.md](security.md) describes the safeguards.

When Firefox refuses or fails a call, the result gives the reason, marked untrusted like page
content, followed by a line `Error code: <code>`, such as `site_read_only`, `no_effect` or
`not_editable`, which the tool descriptions refer to.

## Sites and approval

Before a session opens a page on a site you have not approved, with `tab_open` or `navigate`,
Foxleash asks you in that tab whether to allow it: this session, always, or not at all. The
agent's call waits up to 30 seconds for your answer. When the question's window is not in front
about 2 seconds after Foxleash shows it (for example, your desktop kept it behind another window),
the call returns then, so the agent can tell you where to answer. With the desktop notification
turned on in Foxleash's settings, Foxleash also shows a desktop notification then, naming no site,
if your desktop allows it; clicking it selects the question's tab and brings its window to the
front if your desktop allows it. The question stays open, and the agent's next call about it waits
until you answer, for up to 10 minutes, so the agent continues on its own once you answer; after
10 minutes it returns, and the agent can call again. When you answer while no call of the agent
waits, the question's page says to ask the agent to try again. A call that returns before you
answered names the question's tab by its title, such as "Allow Foxleash on https://example.com?",
and its window (the session's own window or yours), so the agent can tell you where it is. After
you answer, the agent's next try loads the page in the question's tab instead of opening another
tab. An MCP client that stops waiting for a call sooner than 10 minutes gives the agent its own
timeout error, and the question stays open. Foxleash can go on waiting on
that call for up to 30 seconds more; in that time the agent's next call about a site question is
refused, and a call after that waits for the question again. After three refused or closed
prompts, a session stops asking.

The question has a box, "Only let the agent read this site: no clicks, typing, forms or uploads".
With it ticked, either allow button allows the site for reading only: the agent reads pages there
but cannot act in them (see [Acting in a page](#acting-in-a-page)). The page then says, for
example, "Allowed for this session, for reading only." A session's own answer for a site decides
its mode over a site allowed always. For an http site whose question also names its https site,
an https site not allowed yet gets the same mode; one the session allowed for this session only
keeps its mode in the session and is stored by "Always allow" for reading only when you ticked the
box or the session may only read it; and one allowed always keeps its setting.
[Read-only sites](security.md#read-only-sites) describes the mode and its limits.

For a tab on a site you have not approved, the agent sees only the site's address (scheme, host
and port), with no path, query or title. A local file shows only as `file:`.

The tools that read or act in a page work only on a tab showing a site you approved, and never
ask: `read_page`, `get_page_text`, `read_console`, `read_network`, `screenshot`, `click`,
`hover`, `scroll`, `drag`, `type`, `fill_form`, `press_key`, `upload_file`, and `wait_for` when
it waits for text or a selector.

These tools also need Firefox to give Foxleash access to the site. Firefox lists Foxleash's access
to all websites as optional, and you can turn it off. Without access to the site, each of these
tools but `read_network` tells the agent that Firefox has not given Foxleash access to the site
and asks it to have you turn it on: open about:addons in Firefox, click Foxleash, then the
Permissions tab, and under "Optional" turn on "Access your data for all websites". While access
to all websites is off, Firefox hides other sites' answers and requests from Foxleash, so these
refuse with the same steps, even on a site Firefox gave access to: `read_network`; the acting
tools (`click`, `drag`, `type`, `press_key`, `fill_form`, `upload_file`), since an act can load
another site's page or file; and every load Foxleash starts in the agent's tabs, so that it can
stop a file from a site the session may not act on: `tab_open` with a URL, `navigate`, the load
after you answer the question whether to allow a site, and `tab_select` of a tab Firefox unloaded.
The question itself still opens, and `tab_open` without a URL still works. While this access is
off, Foxleash's settings page says so, and so do the question whether to allow a site and the page
where the agent asks for sites or a recipe's sites, above their answers, each with a button that
asks Firefox for it. An update of the add-on never turns this access back on.

## Sessions and tabs

### The tab group

Each agent session's tabs open in an orange tab group titled Foxleash, and Foxleash acts only on
tabs in that group, including tabs you move into it and tabs that a page in the group opens,
also after your own click. When the agent session ends, Foxleash closes its group if the group
holds only blank tabs, so pages you may still be reading stay open. Those tabs no longer show ON
or RO on the toolbar button, unless the same session reconnects. An agent session also ends when
Firefox loses its connection to the Foxleash program, because the program stopped or crashed. An
agent still running then goes on as the same session, with its answers forgotten: Foxleash asks
again for the sites you allowed only for that session, it may ask again about sites you refused,
and it again has three refused or closed prompts before it stops asking. A tool call still
running when the agent session ends stops before its next step in the browser: it sends no more
input or files to the page, opens no tab or window, selects or closes no tab, starts loading no
page, resizes no window, brings no window with a Foxleash prompt to the front and makes none
ask for your attention, takes no screenshot and saves no file. A tab or window it was opening
right then is closed again. A step it took before the session ended, such as a click already sent
or a page that already began loading, is not undone: a tab whose page began loading stays open,
and Foxleash does not select it once the session has ended.

The Foxleash button in the toolbar shows ON on the tabs an agent session can use, RO instead on
such a tab whose site the session may only read, and ! on tabs outside an agent session's group
when the program is too old for the add-on or newer than it; clicking it opens Foxleash's
settings. The button's title names which of the two program states it is, and the settings page
says what to do. While the program is too old, a visible settings or first-run page checks again
at most every 10 seconds, and each check restarts the program Firefox runs, which ends the agent's
connection to it (the program refuses every request anyway). After updating the program, restart
the app the agent runs in.

### A window for each session

The setting "Open each agent session in its own window" is off by default. With it on:

- A session's first tab opens in a new window beside yours that holds the session's group, and
  its later tabs open there too, so the tab selected in your window stays as it is. Firefox may
  bring that window to the front when it opens it.
- A page in it that asks you something (whether to allow a site, to save or run a recipe, or to
  allow the sites a task needs) brings that window to the front if your desktop allows it, so
  the question does not wait unseen behind your window. When your desktop keeps the window
  behind, a call waiting for your answer returns after about 2 seconds, so the agent can tell you
  where the question is (which window, and the title of its tab).
- The blank tab Firefox opens the window with closes once another tab in it is selected, and the
  window closes at once if the session's first tab cannot be opened.
- When the session ends, Foxleash closes that window if it holds only blank tabs and is not your
  last window.
- If you close the window, the agent's next tab opens a new one.

### Agents that share a session

Subagents or parallel agents started from one agent session (for example Claude Code
subagents) share that session's MCP connection, so Foxleash sees them as one session. They
share its tab group and the sites you approved for it, and you are not asked again for a site
already approved.

Foxleash cannot tell them apart, so any of them can act on any tab in the group; each agent
should keep to the tabs it opened, the tabs its own actions opened and the tabs you point it
to, and leave the others alone.

### `tabs_list`, `tab_select`, `tab_close`, `resize_window`

- `tabs_list` lists the tabs in the session's group. A tab's `active` field is Firefox's: it
  marks the active tab of its window, which changes whenever any tab in that window is opened or
  selected.
- For a tab on a site you approved, the agent gets the tab's title cut to 500 characters and its
  address cut to 2,000, each ending with `…` when cut, in every result that shows the tab. The
  address an action's result reports after a page load is cut the same way.
- The agent can switch to (`tab_select`) and close (`tab_close`) only tabs in its own group, and
  never closes the last tab of a window.
- Selecting a tab Firefox unloaded loads its page, so while Foxleash's access to all websites is
  off, `tab_select` refuses such a tab on a web page.
- `resize_window` resizes the whole window that holds the agent's group, your own tabs in it
  included, and first returns a maximized, minimized or full-screen window to its normal state.
  With each session in its own window, that is the session's window, not yours. It returns the
  size Firefox reports once the window has taken its new size, waiting up to a second for that.
  That size can differ from the one asked for, for example on a smaller screen.

While Foxleash is asking you something in a tab of the agent's group (whether to allow a site,
to save or run a recipe, or to allow the sites a task needs), the agent cannot switch to another
tab or resize the window, and a tab it opens with `tab_open` meanwhile is not selected, though
Firefox may still select a tab a page opens, also after the agent's click, or a tab whose page
asks you to sign in with Firefox's sign-in dialog (see `tab_open` and `navigate` below). After
the window changes size, or the warning about Firefox's access to all websites shows or hides
above them, the question's buttons wait a full second again before they answer. While Firefox's
own question for that access, opened by the warning's button, is open, they do not answer.

When a tab's page asks you to confirm leaving it, because the agent closes the tab or loads
another page in it (a new address, a reload, going back or forward), Firefox selects that tab to
ask you, even while Foxleash is asking you something, and a tab you leave for another page
stays selected; `tab_close` tells the agent so, and Firefox closes the tab once you choose to
leave the page.

### `tab_open` and `navigate`

`tab_open` opens a new tab in the session's group, and `navigate` loads an address in a tab,
reloads it, or goes back or forward. `navigate` also takes a path, as `read_page` shows a link
to the page's own site, and loads it on the site the tab shows; `tab_open` needs the whole
address.

- After you answer the page that `start_recipe` or `request_sites` opens, with Allow or Don't
  allow, the agent's next `tab_open` with an address on a site the session may act on loads in
  the answered page's tab instead of a new tab, so the answered page does not stay behind as an
  extra tab. That holds only while the tab still shows the answered page, has loaded it and
  is in the session's group. Each answered page's tab is used at most once, the last answered
  first; with none left, `tab_open` opens a new tab.
- `navigate` to a URL and `tab_open` with a URL return once the page's document is ready, after
  giving its images and other parts at most 0.4 seconds more to load, so the agent can read and
  act in a page that is still loading them. When Foxleash cannot tell that the document is
  ready, they return once the whole page has loaded.
- A tab returned while it still loads has an empty title.
- Going back or forward, or reloading the page the tab already shows, waits until the whole page
  has loaded.
- Before asking about a site you have not approved, `tab_open` and `navigate` refuse an address
  whose host is not a domain name or an IP address, such as one with parentheses or commas, or is
  longer than 253 characters, as `request_sites` does, because the prompt shows the site as it is.
- When the tab's load ends in an answer that is not a web page (a file Firefox would save, or a
  PDF, an image or text it would show) from a site the session may not act on, as after a
  redirect to such a site, Foxleash stops the load and `tab_open` or `navigate` fails at once,
  not after 30 seconds: the error names the site, says that nothing was saved and that the site
  must be approved first, which `tab_open` or `navigate` to that site asks you for, unless the
  site is on the blocklist. That holds for a reload and for going back or forward too, when the
  page that loaded moves on to such an answer by itself before the call returns, and when a page
  of such a site in the tab's top frame builds a file itself that Firefox saves before the call
  returns, which Foxleash then cancels and removes. `tab_open` closes the tab it made, the tab of
  an answered page that `tab_open` used stays open, and a tab `navigate` used keeps its page.
  [Security](security.md#files-a-page-loads-in-the-agents-tabs) has the limits.
- When the tab's load is redirected to a site on the blocklist, Foxleash cancels that redirect
  step before Firefox sends it, and `tab_open` or `navigate` fails at once with `site_blocked`,
  naming only that site. A redirect step Foxleash cannot check is cancelled the same way, and the
  call fails with `redirect_unchecked`. That holds for a reload and for going back or forward too,
  and for a navigation the page starts by itself while the call waits.
  `tab_open` closes the tab it made, unless it showed Foxleash's question about the site in that
  tab, which then stays on the answered question; the tab of an answered page that `tab_open`
  used stays open, and a tab `navigate` used keeps its page. The
  redirect steps of every load in that tab in the 5 minutes after the call returns are cancelled
  the same way, whoever starts the load, with no error, since the call has returned. So a reload
  or step back that the page holds back past the call can return with the page the tab kept, and a
  load that a click or another act starts there is cancelled with nothing about it in the act's
  result. After such a refused redirect step, Firefox can send a later load of that page straight
  to the blocked site. Foxleash cancels that too: for the agent's own reload, back or forward onto
  the page at any later time, and `navigate` fails with `site_blocked`, and for any load of that
  tab in the 5 minutes after the call, or while a load it watched is still under way, whoever
  starts it. It still reaches the site when Foxleash no longer watches the tab, such as the page's
  or your own reload more than 5 minutes later; after Firefox restarts or Foxleash is updated or
  reloaded, when only the agent's own reload is still checked, while the call waits; and in a
  copied or reopened tab. While Foxleash watches the tab, your own load of that exact address in it
  stops with no message and the tab keeps its page: open it in a new tab. A redirect to a site that
  is only not approved still loads, and the tab comes back with only that site's address. Without
  Foxleash's access to all websites, `tab_open` and `navigate` refuse to load
  ([above](#sites-and-approval)).
  [Security](security.md#the-blocklist) has the limits.
- An approval covers one site, by scheme, host and port, with one exception: approving
  `http://example.com` also approves `https://example.com`, as the question says, unless that site
  is blocked, refused in the session or allowed already (allowing always also stores it when it
  was allowed for this session only). Approving `https://example.com` never
  approves `http://example.com`, and `http://example.com:8080` approves no https site. When the
  load of `tab_open` with an address, or of `navigate` with an address or a reload, starts on a
  site the session may act on and a redirect, or the page, takes the tab to another site that it
  may not act on, the result says the load left the approved site and names the address it
  started from and the site it ended on. If the agent needs that site, the result tells it to tell
  you that the page moved to a site that needs your answer, then to reload the tab with
  `navigate`, which asks you about that site and, once you allow it, loads the page the tab ended
  on. The result says none of this when the other site is on the blocklist, is one you declined
  in this session or has a host that is not a plain domain name or IP address, when the session
  asks no more, or for a step back or forward.
- When the page asks you to sign in with Firefox's own sign-in dialog, `tab_open` and `navigate`
  to an address fail about 2 seconds after the page asks, not after 30 seconds, with an error that
  names the tab. The tab stays open with the dialog: Firefox selects it to show the dialog, even
  while Foxleash is asking you something, and shows the page once you sign in or cancel, so the
  agent reads the tab after that. The same holds for a reload when Foxleash loads the page's
  address for it (in a tab Firefox had unloaded, or on a site question you answered). A plain
  reload of the page the tab shows, going back and going forward do not notice the dialog, and
  return the tab as it is when their wait runs out.
  When Firefox signs you in by itself with a login it already holds and the site then takes more
  than 2 seconds to answer, the call can still fail this way although no dialog shows; the page
  then loads in the tab.
- While only private windows are open, `tab_open` of a session that has no tab group yet fails
  until you open a normal window, unless the "Open each agent session in its own window" setting
  is on, because Foxleash does not run in private windows.
  [Security](security.md#private-windows) has the details.

### While a tab is loading another page

A read, an action or a screenshot made while the tab is loading another page, as right after a
click on a link or a form submit, waits up to 10 seconds for that page and then works on it.
When the page has not arrived by then, the agent is told the tab is still loading.

A click or a drag at a point, or a key pressed without an element, is refused and not sent when
the tab was loading another page, or loaded one, before the action could be sent: the point or
the key was chosen for the page before, so the agent reads the new page first.

## Reading a page

### `read_page`

`read_page` returns the page as an accessibility tree: one line per element with its role, name
and state (such as checked, disabled, the value of a field or an editable area, or a link's
address), and the page's visible text, indented by one space per level.

- Each element line carries a short element reference, such as `b12`, that later tools use to
  act on that element; references are valid only for the page they came from.
- A link to the page's own site shows its address as a path starting with `/`, on that site, and
  a link to another site its whole address. `navigate` takes such a path and loads it on the
  site the tab shows, while `tab_open` and `download` need the whole address.
- A file field's line is marked `file field`, so the agent can find it for `upload_file` even
  when the page gives it no label.
- Hidden elements are left out, and frames are noted but not read.
- The agent can read only the interactive elements (`filter: "interactive"`), fewer levels
  (`depth`) or one element and what it contains (`ref`).
- The tree is cut at 50,000 characters, and the agent is told when it was.

With `find`, the agent gets only the lines that contain a text, ignoring case, optionally only
those of one role (`role`), each after the lines of the elements it is in: at most 20, and it is
told how many more match, or how many lines were searched when none did. `find` searches the
whole page, also past the 50,000-character cut, but never the value of a protected field.

`find` searches names, field values, text and link addresses, never role words, state words such
as `frame content not read`, or element references. A `find` that is a role name and matches
nothing says so and points to `role`.

With `role` alone, the agent gets the lines of one role, such as a page's frames (`iframe`),
headings, images (`img`) or links, in the same way: each after the lines of the elements it is in,
at most 20, told how many more there are, or how many lines were searched when none has that role,
across the whole page past the cut.

### `get_page_text`

`get_page_text` returns the text as the page shows it, the main content first (the page's main
element or article, else its largest block of text), then the rest of the page.

- Text hidden with display, visibility or the hidden attribute and the values of form fields are
  left out, and frames are not read.
- The text is cut at 50,000 characters unless the agent asks for more (at most 200,000), and the
  agent is told when it was; it can then read on from where the cut read stopped, without
  reading the start again.

### `screenshot`

`screenshot` takes a PNG of the part of the page a tab shows, also when the tab is in the
background, or with `ref` of one element from `read_page`. For an element screenshot Foxleash
scrolls the page to bring the element into view, then captures its box, cut to the part inside
the window.

A screenshot larger than about 6 MB is too large to return; the agent can then take one of a
single element or save it.

With `saveTo`, Foxleash also saves the PNG as a new file in the folder `foxleash mcp` was
started in, normally the agent's working folder:

- the path must be inside that folder, end in `.png` and be in a folder that exists,
- no folder or file name in it may start with a dot,
- an existing file is never replaced,
- saved files are readable only by you (mode 0600; on Windows they take the folder's permissions),
- on Windows, a device name such as `NUL` or a `:` after the drive is refused (see
  [Saved screenshots](security.md#saved-screenshots)).

Screenshots hide the text of password fields, of one-time code and card number fields that the
page marks as such for autofill, and of text fields that Firefox filled in from your saved
logins, addresses or cards, until you edit them. They also hide the text of every drop-down, and
of a list box's options unless the page styles the options' text itself, so a drop-down that looks
empty may have an option chosen; `read_page` gives that option for a drop-down outside frames (see
[Protected fields](security.md#protected-fields) and [Screenshots](security.md#screenshots)).

Some pages and frames cannot be captured:

- When a frame of the page loads while the screenshot is taken, Foxleash refuses it and the
  agent can try again.
- A page Foxleash cannot get into, such as a PDF shown in Firefox's viewer, cannot be captured,
  and neither can a page with such a PDF in a frame or with a frame that never finishes loading.
- A frame showing a certificate error or a blocked-site warning stops a screenshot.
- A screenshot needs Foxleash's access to all websites, also on a site you gave Foxleash access
  to on its own in Firefox's extensions panel.

These frames do not stop a screenshot:

- a frame showing Firefox's error page for a page that could not be loaded or does not allow
  being shown in a frame,
- a frame of another add-on, such as a password manager's menu: Foxleash hides it and every
  other frame of the same page or frame, which show blank in the screenshot.

### `read_console`

`read_console` returns what a page wrote to its console: its `console.log`, `info`, `warn`,
`error` and `debug` calls, uncaught errors and unhandled promise rejections, oldest first, each
with its level, kind, text and time.

- Foxleash starts recording a page shortly after it starts loading, in a tab of the agent's
  group on a site you approved, so anything the page logs before then is missed. A page that
  loads quickly, such as a small page served from your own computer, can finish loading first,
  so what it logs while it loads, in its `load` event included, can be missed; what it logs once
  recording has started is recorded.
- A page that is already open starts being recorded, with no messages, when you approve its site
  for the agent's session (in a prompt, through a recipe or a request for sites, or in Foxleash's
  settings) or move its tab into the agent's group, without loading it again, so its form keeps
  what you typed. What it logged before then is never returned.
- The result gives `since`, the time from which the page has been recorded, when it is
  recording: earlier messages may be missing.
- Frames are not recorded.
- Loading a new page in the tab starts with no messages.
- Foxleash keeps the newest 300 messages of a page, each cut to 1,000 characters, and counts the
  older ones it let go.
- The agent can ask for messages of a minimum level, those whose text matches a regular
  expression, and at most a number of the newest ones (100 unless it asks for up to 300).
- When you withdraw the approval or the tab leaves the agent's group, what was recorded is gone,
  and nothing the page logs meanwhile is ever returned. Approving the site again or moving the
  tab back starts recording again, with no messages.
- Recording also ends when the agent's session ends, on every site, also one you allowed always:
  pages loaded afterwards in its tabs are not recorded. When the same session reconnects, its tabs
  start being recorded again, with no messages.
- The result says it is not recording, with no messages, when Foxleash could not start its
  recorder in the page (some pages prevent it), or when recording stopped and nothing started it
  again, for example when the tab went to another site without loading a page. A later approval,
  a change in Foxleash's settings or a move into the agent's group tries again; loading the page
  again always does.

### `read_network`

`read_network` returns a page's network requests, oldest first: each request's URL, method,
resource type, start time, duration, status, redirect target, error and whether it came from
the cache.

- While Foxleash's access to all websites is off, `read_network` refuses, because Firefox then
  hides requests from Foxleash. Requests to other sites made while it was off are missing from the
  log, also once it is turned back on, and from the request count in the result of `hover` and
  `scroll` while it is off.
- Each request's request and response headers are included only when the agent asks for them
  (`headers`). Foxleash still records them, so a later read can ask for the headers of requests
  an earlier one left them out of.
- The values of the `Cookie`, `Set-Cookie`, `Authorization` and `Proxy-Authorization` headers,
  and of a request's `Content-Length` header, are replaced with `[redacted]`.
- As a best effort, credential-like values in addresses are replaced with `[redacted]`, the
  parameter name kept: in each request's URL and redirect target, and in the values of its
  `Location`, `Content-Location`, `Referer`, `Refresh` and `Link` headers. That covers the value
  of a query, fragment or `;name=value` path parameter whose name, ignoring case, punctuation and
  trailing digits, is auth, authcode, authorization, code, jwt, logincode, oobcode, otp, pass,
  passcode, pw, pwd, session, sid, sig or ticket, ends in key, signature, sessionid, sessid or
  verifier, or contains token, password, passwd, secret or credential, except `token_type` and
  `token_type_hint`. In a `Link` header, each `<...>` target and each quoted parameter value
  counts on its own. In a form name such as `user[password]` each bracketed part counts, and in a
  name with `/`, `?`, `#` or `;`, such as a hash route's `#/callback?code=`, the part after the
  last of them. A parameter whose value holds such a parameter, as it is or under up to three
  levels of percent-encoding (an encoded redirect address, say), has its whole value replaced; a
  query or fragment part without a name, or whose name holds one, is replaced whole. Every
  JWT-shaped string after the host is replaced too. `pattern` matches the URL as shown, so it
  cannot find a hidden value. Some values that are not credentials are hidden as well, such as a
  `pageToken` cursor, a `code` that is a country code or a support `ticket` number. Not covered:
  - parameters with other names, and a value without a name (such as a key written alone after
    `#`);
  - a credential in the path that is neither a JWT nor a `;name=value` parameter, and the
    user-info part (`user:password@`);
  - a parameter nested under more than three levels of encoding, or inside JSON or another format
    in a value (`state=%7B%22access_token%22%3A...`);
  - a JWT glued to a letter, digit, `_` or `-` before it, which keeps its first segment, or shows
    whole when no later segment starts like a JWT (an encrypted one, say);
  - other headers, such as a custom `X-Api-Key`; response bodies follow their own rule (below);
  - anything after the first 16,384 characters of an address, which is left out;
  - addresses other tools show: tab URLs in `tabs_list`, `tab_open`, `navigate` and `wait_for`
    results, and link addresses in `read_page`.
- With `body`, each request that sent a body includes `requestBody`: its shape, never a value, a
  length or a size. Its `kind` is `form`, `json` or `other`. A form lists each field name once,
  filled by its first value. A JSON object or array lists its keys, at most 4 deep, and of an
  array only its first element, named `[]`. Each field gives its depth, the kind of its value
  (`text` for a form value; `string`, `number`, `boolean`, `null`, `object` or `array` for JSON)
  and, for text, strings, objects and arrays, whether it is `filled`. At most 100 fields are
  listed, the shallowest first, so a large object cannot hide a later key; `truncated` in
  `requestBody` says more were left out.
- A field name or key is shown only when it looks like a field name: an ASCII letter or `_`
  first, then ASCII letters, digits, `_ . : $ [ ] -`, at most 100 characters. Other names, such
  as an email address or a number used as a key, could be values: one `(name withheld)` field
  stands for all of them in an object or form. Of names that differ only in numbers in brackets,
  such as `items[0]` and `items[1]`, the way a form sends an array, only the first is listed,
  since their count could follow a value's length.
- A multipart file field shows as a text field, filled when the file has a name; its size is not
  shown. A body that is not a form although its content type says so, such as JSON or a token
  sent as a form, shows as `other` with no fields, and so does a form of one field that is empty
  or holds only white space. So does a body that Firefox cut because it is over its limit for
  request bodies (16,777,216 bytes by default), or one that is not JSON in strict UTF-8, which
  says whether it is filled. When Firefox gives a file instead of the body's bytes, `other` does
  not say whether it is filled. A body sent as a urlencoded form that Firefox cannot decode as
  one, such as JSON holding a stray `%`, or a form that a page in a legacy encoding sends with a
  letter like `é`, shows as it would with another content type: as `json` with its keys or as
  `other` that says whether it is filled. A form body, or any body sent as a urlencoded form,
  shows as `other` once it is 1,048,576 bytes (1 MiB) or more, since Firefox then gives Foxleash
  none of its fields: a multipart body's `other` says whether it is filled, a urlencoded one's
  does not. A file chosen from the computer may not count toward that size. An empty form body
  also shows as `other` that does not say whether it is filled, since Firefox gives the same for
  it.
- Foxleash reads what a request sent only in the tabs of a running agent session's group. A body
  shows as `other`, with nothing more, when its request was sent right after Foxleash spent a
  quarter of a second or more reading large bodies: it then reads none until as much time has
  passed as the reading took, 10 seconds at most, or longer when the computer's clock was set
  back meanwhile. How long the earlier bodies took decides which are left out, not a body's own
  size.
- A request shows no `requestBody` at all when it was sent before its tab was in such a group, or
  while no agent session was running, since Foxleash then asks Firefox for no body. So do the
  requests of a tab that Firefox sends before Foxleash notices the tab joined the group: normally
  none, at most the tab's next request and any sent with it.
- With `responseBody`, each fetch or XMLHttpRequest request whose response Foxleash captured
  includes `responseBody`: the response's text as it arrived in the page, so the agent can read
  what a form's POST got back without sending it again. Foxleash captures the responses to
  requests whose own URL is on a site you approved for the session and not on the blocklist,
  whether the page or one of its frames made them, and only with a text content type: `text/*`
  (not `text/event-stream`), JSON, XML, JavaScript and form data, also as `+json` and `+xml`
  types.
- A body keeps the first 65,536 bytes of the response, decoded with the charset its
  `Content-Type` names, or as UTF-8 when it names none or one Firefox does not know; bytes that do
  not decode show as U+FFFD. The text is cut to 32,768 characters, and `truncated` in
  `responseBody` says either cut took something.
- The page gets every byte of a response that arrives, in order: a response Foxleash copies from
  passes through it to its end, also past the 65,536 bytes it keeps. A response that fails while
  it arrives, such as one the connection cuts short, reaches the page as complete, without the
  error Firefox would otherwise report; `read_network` shows the request's `error`, such as
  `NS_ERROR_NET_PARTIAL_TRANSFER`, and no `responseBody`.
- As a best effort, the values of `access_token`, `refresh_token` and `id_token` fields (also with
  a prefix such as `oauth_access_token`, in camelCase such as `accessToken`, or with a hyphen) in
  JSON, JavaScript, XML elements and form or query text, and every JWT-shaped string, are replaced
  with `[redacted]`, also when the text ends inside one. Other secrets are not: a field named
  `token` or `apiKey`, a key written with escapes, a value that is not a string, a body encoded
  another way, or a response that repeats what a request sent.
- A request has no `responseBody` when the agent does not ask for it; when it is not a fetch or
  XMLHttpRequest; when its URL is on another site or on the blocklist, also as a redirect's next
  hop; when its site stopped being approved or was blocklisted after it was captured; when its
  response has no `Content-Type`, more than one, a type that is not text, a charset in which ASCII
  bytes can decode to other characters (UTF-16, ISO-2022-JP, Shift_JIS, GBK, gb18030, Big5,
  EUC-KR), or text Foxleash cannot redact reliably; when a service worker answered it; while its
  response is still arriving; when it ended in an error, such as a refused connection or a
  response the connection cut short (a response with an error status, such as 500, keeps its
  body); when it was redirected; when it started
  before recording began, or recording stopped and started again while it arrived; when it
  started in the moment after recording began, before Foxleash could capture; when part of it
  arrived, or the agent reads, just as your approvals or blocklist changed; when 64 responses of
  the page were being captured already; and when its body was dropped to make room.
- Requests made by the page's frames are included.
- Foxleash records a page's requests from when it starts loading in a tab of the agent's group
  on a site you approved, and loading a new page in the tab starts a new list, beginning with that
  page's own request.
- A page that is already open starts being recorded, with no requests, when you approve its site
  for the agent's session (in a prompt, through a recipe or a request for sites, or in Foxleash's
  settings) or move its tab into the agent's group, without loading it again. Requests that
  started before then are never returned, with one exception: when such a request is redirected
  after then, the redirect's next request is listed.
- The result gives `since`, the time from which the page has been recorded, when it is
  recording: requests that started earlier are missing. After a page load, `since` is the time the
  page was committed, and the page's own request, which starts just before it, is listed.
- Foxleash keeps the newest 500 requests of a page, fewer when their headers, body shapes or
  response bodies are long. While response bodies take more than half of the page's 4,000,000
  characters, the oldest bodies are dropped first, keeping their requests.
- The agent can ask for the requests whose URL contains a piece of plain text (`pattern`).
- It can ask for the requests of up to 20 resource types (`types`), such as `main_frame` for the
  page itself, `script`, `stylesheet`, `image`, `font` or `xmlhttprequest` for fetch and
  XMLHttpRequest. A type matches only when it is exactly the one Firefox reports, so a misspelled
  type returns no requests.
- It can ask for only the requests that failed (`failed`): those with status 400 or above, or with
  an error such as a refused connection or a blocked or cancelled request. A redirect has not
  failed, nor has a request with no status or error yet.
- These filters apply together, and before the limit: of the requests that match all of them, the
  newest are returned, 100 unless the agent asks for up to 500. The result says it is truncated
  when matching requests were left out or the page made more requests than Foxleash kept;
  requests a filter leaves out do not count.
- When you withdraw the approval or the tab leaves the agent's group, what was recorded is gone,
  and nothing the page requests meanwhile is ever returned. Approving the site again or moving the
  tab back starts recording again, with no requests.
- Recording also ends when the agent's session ends, on every site, also one you allowed always:
  pages loaded afterwards in its tabs are not recorded. When the same session reconnects, its tabs
  start being recorded again, with no requests.
- The result says it is not recording, with no requests, when recording stopped and nothing
  started it again, for example when the tab went to another site without loading a page. A later
  approval, a change in Foxleash's settings or a move into the agent's group tries again; loading
  the page again always does.

## Acting in a page

On a site you allowed for reading only, `click`, `drag`, `type`, `fill_form` and `upload_file` are
refused with the error code `site_read_only` before anything reaches the page, and so is
`press_key` except for the keys [`press_key`](#press_key) lists. `hover` and `scroll` still work.
The refusal tells the agent to call [`request_sites`](#request_sites) with the site, which asks you
to allow acting on it for the session.

### `click`, `hover`, `scroll`, `drag`

These act on an element from `read_page` (scrolled into view first) or at a point in the tab's
viewport, as in a screenshot. They send the pointer and mouse events a real mouse sends, in
order: a click is pointerdown, mousedown, pointerup, mouseup and click, after the pointer moves
onto the element.

- `scroll` sends a wheel event and then scrolls what that wheel would scroll, or brings an
  element into view.
- `drag` sends HTML drag-and-drop events when the element is draggable, and otherwise moves the
  pointer to the end in steps.
- The events are simulated, so CSS `:hover` styles do not apply and pages that ignore simulated
  input do not react.
- Foxleash refuses an element that another one covers, naming the covering element, and does not
  act inside frames.
- It refuses clicks on links and form buttons that lead to another site or out of the browser,
  such as to an email address: the agent opens a page on another site with `navigate`, which
  asks you first.
- It refuses a click that would send a form with GET while the form would send the value of a
  protected field, since GET puts the form's values in the page's address (see
  [Forms sent with GET](security.md#forms-sent-with-get)). A form whose own script handles the
  submit is not refused.
- Firefox's pop-up blocker stops a link or form button that opens a new tab unless you allow
  pop-ups for the site; a new tab that does open joins the agent's tab group, while a new window
  is out of the agent's reach. Foxleash still stops a file there from a site the session may not
  act on, as in its tabs.

### `type`

`type` types text into a text field or an editable area from `read_page`. Foxleash focuses the
element, adds the text and reads it back.

- A text field gets the text after what it already holds. In a single-line field each newline
  becomes a space, except at the end, where newlines are left out, as Firefox does by default.
- About a tenth of a second after the text went in, a text field must hold what it held followed
  by the text, cut at its maxlength and as the browser stores it (an email field trims the spaces
  around an address, a number field holds `5.` as `5`). When the page changed the text, as a field
  that formats a phone number or one that repeats the text does, `type` fails and the agent reads
  the page before typing again. A change the page makes later than that is not seen.
- An editable area gets it at its caret when the caret is in it, and otherwise at its start, so
  in an email body the text goes above a signature that is already there.
- Text typed in several calls follows on, but once the agent types into another field, the next
  text goes at the start of the area again.
- In an editable area each newline in the text becomes a line break.
- In an email body whose first line is empty above the signature, the text fills that line as
  yours would, so the agent ends it with a newline to keep a blank line before the signature.

Foxleash sends no key events: it inserts the text the way the browser inserts typed text, and
when that changes nothing and the page did not receive it, once more by setting the field's
value the way a page's own scripts do. When an editor cannot be read back, such as the body of a
Google Docs document, the result says the text was sent but not confirmed.

When the agent's tab is not in front (its window is behind another, or another tab is selected),
Firefox sends the page no focus or blur events, so Foxleash sends them itself: as it focuses the
element, as a click moves focus and as Tab moves it. A suggestion list that opens when its field
gets focus then opens as the agent types. Focus the page or Firefox moves during the act gets its
events too: on to the field a wrapper passes it to, into a dialog that opens, and back to the
button after Escape closes a dialog or popover. Typing into an editor frame and back also blurs
the field or editor that focus leaves. A move the page makes later, such as from a timer, gets
them when the agent's next act ends, if Foxleash had already sent that page focus events.

`type` refuses a field that Firefox filled in from your saved logins, addresses or cards, until
you edit it.

### `fill_form`

`fill_form` fills several form fields in one call, each given by its reference from
`read_page`: text fields, selects, checkboxes and radio buttons.

- The text replaces what a field holds and goes in as with `type`, with the same focus and blur
  events.
- A select takes the value or label of an option.
- A checkbox or radio button is clicked when its state differs.
- The result says for each field whether it was filled or why not, and never contains a field's
  value.
- `fill_form` never submits the form.
- It refuses a text field that Firefox filled in from your saved logins, addresses or cards, as
  `type` does.

### `press_key`

`press_key` presses a key, such as `Enter`, `Tab`, `Shift+Tab`, `Escape`, `ArrowDown` or
`Control+a`, on an element from `read_page` or on the focused element. Foxleash sends the key's
events and then does what the browser would do, unless the page cancels the key:

- Enter submits the form or clicks the button or link,
- Tab and Shift+Tab move focus,
- Escape closes an open popover or dialog,
- the arrow keys choose an option in a list.

Other keys reach only the page's own key handlers and do not insert or delete text.

Enter on a link or in a form that leads to another site or out of the browser is refused, as
clicks are. So is Enter that would send a form with GET while the form would send the value of a
protected field. Enter on a link or in a form that opens a new tab meets the pop-up blocker, as
clicks do.

On a site you allowed for reading only, `press_key` sends only PageUp, PageDown, Home, End, the
arrow keys and Escape, without modifiers, and only to an element that is not a field, a drop-down
or an editable area; any other key, or one of these aimed at such an element, is refused with
`site_read_only` before anything is focused. These keys are only sent as key events and scroll
nothing by themselves, so the agent scrolls with `scroll`. A page's own key handlers still react
to them, and Escape still closes an open popover or dialog.

### What an action's result says

After each action (`click`, `hover`, `scroll`, `drag`, `type`, `press_key`, `fill_form` and
`upload_file`), Foxleash waits for the page to settle before it answers:

- for a page the action loads, until that page is ready, up to 10 seconds;
- otherwise until the page has not changed for a tenth of a second and no request it began after
  the action is still open, at most 2 seconds.

When a fetch or XMLHttpRequest the page began after the action has answered, Foxleash also waits
until the page changes or 1.2 seconds have passed since that answer, within the same 2 seconds,
because some pages show an answer only after a short timer, which Firefox runs only after about
a second in a tab that is not selected. So an action whose request changes nothing on the page,
such as an analytics request, takes up to about 1.1 seconds longer. An action on a quiet page
takes about 120 to 150 ms longer than the action itself.

The result then says which element took the action (its role and name, as `read_page` shows
them) and what followed: the tab loaded another page (with its address, shown as `tabs_list`
shows it), is still loading one, the page changed, nothing changed, the page was still changing
at 2 seconds, or the tab closed. It also lists tabs that opened in the agent's group and counts
the requests the page began after the action.

When the action led the tab, a frame in it, a tab it opened or a window opened from the tab to
load something other than a web page from a site the session may not act on, such as a link that
redirects to another site's file, Foxleash stops that load and the result's `refusedFiles` lists
the site. Nothing of the
file was saved, and it loads only once you approved its site, which `tab_open` or `navigate` to
that site asks you for, unless the site is on the blocklist. The list holds what was stopped
during the action and its wait, at most 20 sites; a load stopped later is in no result
([Security](security.md#files-a-page-loads-in-the-agents-tabs)). A download that Foxleash
cancelled because the site's service worker answered the load, or because a page of the site
built the file itself, can be missing from the list: most often a download in a tab the action
opened, which Firefox closes, and sometimes one that began after the action's result was settled.
A file that a page of the site built itself is listed also when the tab had moved on to a page of
another site before the file began. A download that Foxleash cancels only because of a flood is
never listed, since it can be one of your own.

Foxleash watches the elements, attributes and text of the page's own document and its shadow
roots, and its fields' values, not frames, canvas drawing, or CSS animations and transitions, so
the agent reads the page before repeating an action whose result says nothing changed.

### The view of the page

The results of these actions, and of `tab_open`, `navigate` and `wait_for`, end with a view of
the tab's page, so the agent does not read the page again after each step.

- The first time the agent's session gets a page in a tab, the view is the page as `read_page`
  shows it. Past 8,000 characters it keeps the most relevant lines (the element the action aimed
  at and the lines around it, status messages and dialogs, headings and landmarks, fields and
  buttons, then links) and says how many lines it left out, each run of them shown as one
  `… N lines` line, which the agent reads with `read_page` and `ref` or `find`.
- After that, for the same page, the view holds only the lines that changed since the session's
  last view of it, after the lines that contain them, or one line saying nothing changed; a
  `read_page` of the whole page counts as such a view.
- The view is read exactly as `read_page` reads the page, so it shows protected fields as
  protected and works only on a site you approved: a tab that went to another site shows only
  that site's address.
- The argument `view: false` leaves the view out.

## `wait_for`

`wait_for` waits until a page shows some text, until an element matching a CSS selector exists
in it, or until a navigation in a tab finishes: 10 seconds unless the agent asks for up to 30.

- When no navigation is in progress in the tab, one that began and finished since the session's
  last `click`, `hover`, `scroll`, `drag`, `type`, `press_key` or `fill_form` there, or since
  `navigate` there returned, counts at once, unless an earlier `wait_for` already returned for
  it.
- A page that changes its address with its own scripts (`history.pushState` or `replaceState`)
  counts as a navigation.
- Text is matched in the text the page shows, without the values of form fields.
- A selector that contains `[` together with `value` or `ng-reflect` is refused, since it could
  test what a password field holds, which Angular development builds can copy into `ng-reflect`
  attributes.
- Waiting for text or a selector while the tab loads another page, as right after a click or a
  form submit, checks that page once it has arrived.
- Waiting for text or a selector stops at once when Firefox has not given Foxleash access to the
  site.

## `batch`

`batch` runs several tool calls in one call, up to 20, one after the other in order, with
arguments the agent already has: a step cannot use what an earlier step returns.

- It stops at the first step that fails, a `fill_form` with a field that was not filled
  included, and says which steps did not run.
- Since each action waits for the page to settle, a read after it in the same batch sees what
  the action changed.
- Only the last step's result ends with a view of the page, and the batch's own `view: false`
  leaves that out too.
- A batch also stops before a click or a drag at a point, or a key pressed without an element,
  in a tab where an earlier step loaded another page, since that step's point or key was chosen
  before the page was seen.
- Each step is checked exactly as when its tool is called on its own: a step that reads or acts
  in a page on a site you have not approved fails, and a `tab_open` or `navigate` step asks you
  first.

An MCP client that asks you before each tool call asks once for the whole batch, and a rule in
your client that denies or asks for one tool does not cover that tool inside `batch`: deny or
ask for `batch` too to keep it. Foxleash's own checks apply to every step.

## Files

### `upload_file`

`upload_file` uploads files from your computer, given the files and an element from
`read_page`. A file field gets the files as if you had picked them; a button or link that opens
a file picker, such as an Attach files button, is clicked and the page's file field gets them;
any other element gets them dropped on it.

A button or link is an element whose role in `read_page` is `button` or `link`, such as a
`<button>`, an `<a href>` or a `<div role="button">`. Foxleash clicks it as `click` does, with
the same refusals (a link or form that leads to another site, a form that would send a protected
field with GET, an element that is hidden or covered), and no file picker opens: when the page
asks to open one for a file field of the page, with `click()` or `showPicker()`, Foxleash puts the
files into that field instead, with the same checks and the same `input` and `change` events as
for a file field it names, and says it clicked the element and filled the field the page opened.
The page may ask straight away or up to 5 seconds after the click, the time Firefox allows a
page to open a picker after a real click. When it asks for none in that time, the call is refused
after the 5 seconds with a message that says the click happened, so the agent reads the page
rather than clicking again; the click may have opened a menu or a dialog with a button or link to
use (an item whose role is `menuitem` gets a drop, as any other element does). A drop zone with
the role `button` is clicked too, not dropped on. When the page does not let Foxleash take its
file picker, the call is refused without a click. One such upload at a time runs in a page;
a second is refused while the first waits. A click that loads another page ends the call with a
message that says `upload_file` ran.

A drop is sent as a drag from outside the page would be. Foxleash scrolls the element into view
and drops at the centre of its visible part; an element that shows nothing in the viewport, is
covered there by another element, or is a frame is refused, as for a click, before any drag
event. After the drag enters, Foxleash pauses twice, about 20 ms each (about a second each in a
tab that is not shown), so the page can show a drop area over the element, as Gmail's compose
window does; when one appears at the point, the drag moves onto it and the drop lands there. A
drop area that a page shows later than that is missed. The drop is refused when the page does not
take the drag (it does not cancel `dragover`), and also when it takes the drag but not the files
(it does not cancel the `drop`), with a message that says to use a file field or the button that
opens the page's file picker instead. Many pages cancel `dragover` and `drop` on the whole page,
only so that Firefox does not open files dropped anywhere. When Foxleash sees only such a listener
on the window or the document cancel the drop, the files are still dropped, since the page may
have taken them there, but the result says so: read the page to check, and if it did not take
them, use a file field or the button that opens its file picker instead of dropping them again. A
cancel on the window or the document before the drop reaches the element hides whether the element
took the files too, so such a drop is always flagged. A listener on `body`, on the root element of
an app, or on the `html` element once the drop has passed the element counts as the element's: a
cancel there is not flagged.

Foxleash reads files only from the upload folders, never files or folders whose names start with
a dot, files named like keys or files that hold a PEM, OpenSSH, PuTTY, PGP or age private key,
and at most 100 files and 10 MB per upload. [Uploads](security.md#uploads) names the folders and
how to change them. On macOS and Windows it also refuses files in the folder where apps keep their
data, and on Windows network paths outside a network folder you added, device names, alternate
data streams and names ending in a dot or a space (see [Uploads](security.md#uploads)).

A file saved or changed in the last 5 seconds is refused, with a reason that says to try again in
a few seconds. So the agent cannot upload a file that it, the `download` tool or you saved a
moment ago until those seconds have passed, and a `batch` that downloads a file and uploads it in
the same call gets that refusal.

Your desktop's download folder is an upload folder by default, and it is where Firefox saves
files unless you chose another folder in its settings. So that a page cannot get a file from
another site saved there for `upload_file` to hand over, Foxleash stops a load in the agent's tabs
whose answer is a file from a site the session may not act on, and cancels, after the fact, the
download of such a load that the site's service worker answered, and of a file that a page of such
a site in those tabs built itself, removing its file;
[Security](security.md#files-a-page-loads-in-the-agents-tabs) says what that covers and what it
does not.

A file from such a load that Foxleash could not remove is refused while it stays where Firefox
saved it, until you delete it, Firefox restarts or the add-on is updated, whatever path the agent
names it by; [Security](security.md#files-a-page-loads-in-the-agents-tabs) gives the details.

With "Ask me in Firefox before the agent uploads files" turned on in Foxleash's settings (off by
default), each `upload_file` call, also as a step of `batch`, asks you before the files reach the
page; [Security](security.md#the-question-before-each-upload) describes the question.

- The checks above come first, and so does the check that the session may act on the tab's site:
  a tab on a site the session may not use, may only read, or that Firefox keeps Foxleash out of,
  is refused without a question.
- The question opens in a new tab of the session's group. The call waits up to 30 seconds for
  your answer, less when the question's window is not in front about 2 seconds after it showed,
  and then fails with a message that says where the question is and to call `upload_file` again
  with the same arguments. That call waits for the same question, up to 10 minutes.
- A second call for the same tab, element and files with the same bytes waits instead of the
  first, which then fails at once; any other `upload_file` call while the question is open is
  refused with a message that says where the question is.
- Upload hands the files to the page as without the question, but only while the tab still shows
  a page of the site the question named; otherwise the call is refused and nothing is handed
  over. Don't upload refuses the call with a message that says to ask you before trying again.
  Closing the question's tab or the agent's tab, the session ending, or stopping the session
  refuses it too, with nothing handed over.
- An answer you give while no call waits is kept for the next call with the same tab, element and
  files, at most 10 minutes: Upload for the same bytes, Don't upload for any.
- If Firefox cannot read Foxleash's settings, the call is refused and nothing is handed over.

### `download`

`download` saves a file from the web, given its whole URL (with the page's site in front of a
link address that `read_page` shows as a path) and a plain file name such as `receipt.pdf`.
Foxleash fetches the file with all your cookies for the site, as a request from that site's own
page would, saves it in your Firefox download folder and returns its absolute path and size; the
agent can move it from there.

- The file is saved even where Firefox would open it in another application, such as a PDF set
  to open in a PDF viewer.
- The URL, and every address it redirects to, must be on sites you approved that are not on
  the blocklist, and `download` never asks. A redirect to any other site is cancelled before
  Firefox requests it, and the error names only that site: "The link led to `<site>`, which
  Foxleash is not allowed on in this session; nothing was requested there and nothing was
  saved." or, for a blocklisted site, "The link led to `<site>`, which is on Foxleash's
  blocklist; nothing was requested there and nothing was saved." A redirect that leads through
  another site and back to an approved one fails too. Firefox hides requests to a few sites,
  such as addons.mozilla.org, from add-ons, so a redirect to one of them is not cancelled.
- `download` needs Foxleash's access to all websites (open about:addons in Firefox, click
  Foxleash, then the Permissions tab, and under "Optional" turn on "Access your data for all
  websites") and refuses without it, since Firefox would not show it the redirects to sites
  outside that access.
- An `http://` address is fetched over plain http, as the page's own requests to it are, so the
  file and your cookies for the site that are not marked Secure travel unencrypted. Only where
  Firefox itself requires https for the host, as HTTPS-Only Mode does for a host name or a site
  can ask it to, does the request go to `https://`, as the page would; that upgraded request is
  cancelled before Firefox sends it unless you approved that `https://` site too.
- The name must not contain a slash or backslash, control or formatting characters, or start
  with a dot, and Firefox refuses some others, such as names ending in `.desktop`. Firefox adds
  a number when the name is taken, so an existing file is never replaced.
- At most 100 MiB and 50 seconds per file, one download at a time.
- Each download shows in Firefox's downloads panel and history.

Firefox also saves a file when a page or frame in the agent's tabs loads one, as after a click on
a link to a file. A file from a site you approved is saved as before. One from a site the session
may not act on is stopped, so nothing is saved, and the action's result or the failed `tab_open`
or `navigate` says so ([Security](security.md#files-a-page-loads-in-the-agents-tabs)).

## Recipes and site requests

A recipe is a task's steps written down with the sites it uses, kept in Firefox on this
computer. You write, edit and delete recipes in the extension's settings page.

### `propose_recipe`

`propose_recipe` proposes a recipe, giving its name, description, sites and steps. Foxleash
opens a page in the session's tab group that shows them in fields you can edit, and saves the
recipe only when you click Save there; Discard drops it.

- When you have a recipe with that name, the page shows your saved version and the changes to
  its steps.
- The call returns at once naming the page by its tab title ("Save this recipe?" or "Update the
  recipe <name>?") and tab id, and does not tell the agent whether you saved.
- While the page is open, the session cannot open another recipe page or page asking for sites,
  or ask you about a site, and cannot close the page's tab or load another page in it.
- After three recipe pages or pages asking for sites that you discarded, refused or closed,
  Foxleash opens no more in that session.
- A page still open when the session ends stays open and can still save. A page not yet shown
  when the session ends is not shown.
- A site whose host is not a domain name or an IP address, such as one with parentheses or
  commas, or is longer than 253 characters, is refused, as `request_sites` refuses it.

### `list_recipes` and `get_recipe`

`list_recipes` gives each saved recipe's name, description, sites and the time you saved it,
sorted by name, without the steps. `get_recipe` gives one recipe with its steps by its name.

Foxleash hands the agent a recipe as your instructions, outside the untrusted marking it puts on
page content; what the agent reads on pages while following a recipe is still marked untrusted.

### `start_recipe`

Before it opens a recipe's sites, the agent calls `start_recipe` with the recipe's name.
Foxleash opens a page in the session's tab group that lists the recipe's sites and what allowing
does for each, and when you click Allow there, the sites are allowed for that session only,
never always.

- Each site the page asks about has a Read only box. Allow grants each ticked site for reading
  only, where the agent can read pages but not click, type, fill in forms or upload files (see
  [Read-only sites](security.md#read-only-sites)), and the others in full.
- Sites already allowed, also those allowed for reading only, on the blocklist or refused in the
  session are not asked: the blocklist and your earlier answers still win. A site allowed for
  reading only stays so; the page lists it as already allowed for reading only.
- The call waits up to 30 seconds for your answer, or returns after about 2 seconds when the page's
  window is not in front, for example when your desktop kept it behind another window, with a
  desktop notification if you turned it on (see [Sites and approval](#sites-and-approval)); the page
  stays open, and the result names its window and quotes its title, "Allow Foxleash on these sites
  for this session?". The agent's next `start_recipe` with the same name waits up to 10 minutes
  for your answer. It returns the sites now allowed, blocked and refused, and in `readOnly` those
  of the allowed sites the agent may only read; when no site needs asking, because every site is
  allowed in either mode, blocked or refused, it returns at once without a page.
- The page is a recipe page, so the rules under `propose_recipe` apply to it: one recipe page or
  page asking for sites at a time, and none after three discarded, refused or closed without an
  answer.
- Like a site prompt, it no longer opens once the session has stopped asking after three refused
  or closed prompts.
- Allowing an http site of the recipe on the default port also allows its https site, which the
  page names next to it, with the same Read only choice. Other sites outside the recipe are still
  asked one by one.
- After you answer, the agent's next page on a site it may act on opens in the page's tab, so the
  page does not stay behind as an extra tab ([`tab_open`](#tab_open-and-navigate)).
- A saved recipe that lists a site whose host is not a domain name or an IP address, as one saved
  before Foxleash refused such sites can, is refused without a page until you remove the site
  from it on the settings page.

### `request_sites`

Without a recipe, the agent can call `request_sites` at the start of a task with the sites the
task needs, at most 20; each address is reduced to its site. Foxleash opens a page in the
session's tab group that lists those sites and what allowing does for each, with nothing else
from the agent but which Read only boxes start ticked, and when you click Allow there, they are
allowed for that session only, never always.

- Each site the page asks about has a Read only box, as on the `start_recipe` page: Allow grants
  each ticked site for reading only and the others in full.
- In `readOnly` the agent can name the sites of the list it only needs to read. Their Read only
  boxes start ticked, and the page then says that the agent chose which boxes start ticked. You
  can untick them: Allow grants as the boxes are when you click. The hint grants nothing: a site
  it names that is already allowed, in full or for reading only, is not asked about, and a call
  left with nothing to ask returns at once without a page. An entry that names no site of the
  list, a `readOnly` that is not a list of addresses, or more than 20 entries fails the call with
  `invalid_params`.
- Sites already allowed in full, on the blocklist or refused in the session are not asked, and
  when no site needs asking the call returns at once without a page.
- A site you allowed for reading only is asked again, unless the agent named it in `readOnly`:
  the page lists it with what allowing does, and with its Read only box unticked, Allow lets the
  agent act there for that session only, never stored; a ticked box keeps it read only. The https
  site of such an http site is left as it is, unlike an asked http site, whose https site the page
  names and allows with it. A page that asked only about such sites, answered with every one kept
  read only or with Don't allow, fails the call with `sites_refused` and counts toward the three
  pages; a page that also asked about other sites lists the kept ones in `readOnly`. A site that is
  no longer allowed for reading only when you click is left as it is.
- The call waits up to 30 seconds for your answer, or returns after about 2 seconds when the page's
  window is not in front, for example when your desktop kept it behind another window, with a
  desktop notification if you turned it on (see [Sites and approval](#sites-and-approval)); the page
  stays open, and the result names its window and quotes its title, "Allow Foxleash on these sites
  for this session?". The agent's next `request_sites` with the same sites and `readOnly` waits up
  to 10 minutes for your answer. It returns the sites now allowed, blocked and refused, and in
  `readOnly` those of the allowed sites the agent may only read.
- Don't allow, or closing the page, fails the call and refuses nothing: each site not allowed yet
  still asks on its own when the agent opens it, and a site allowed for reading only stays so.
- The same limits as for recipe pages apply: one such page or recipe page at a time, none beside
  a site prompt, none after three discarded, refused or closed without an answer, and none once
  the session has stopped asking.
- Allowing an http site of the list on the default port also allows its https site, which the
  page names next to it, with the same Read only choice, so the agent need not list both. Other
  sites outside the list are still asked one by one.
- After you answer, the agent's next page on a site it may act on opens in the page's tab, so the
  page does not stay behind as an extra tab ([`tab_open`](#tab_open-and-navigate)).

### The `run_recipe` prompt

You can also start a saved recipe from your MCP client with the `run_recipe` prompt: in Claude
Code, `/mcp__foxleash__run_recipe <name>`, where a part of the name that only one recipe has is
enough. It tells the agent to call `start_recipe` and then follow the recipe's steps.
