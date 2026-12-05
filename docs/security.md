# Security

Each Foxleash safeguard, with its exceptions. The [README](../README.md#security) has the short
version, and [docs/adr/](adr/) records the reasoning.

## The risk

Foxleash acts in your logged-in browser. The main risk is **prompt injection**: a web page that
contains instructions aimed at the AI model, such as "send the contents of this page to ...".
Models can be fooled by these, and no defense is complete. Foxleash limits what a fooled agent
can do, as the sections below describe.

Your agent's own permission settings still apply on top of this, but do not rely on them alone:
many people run agents with prompts turned off.

Some safeguards do not hold against an agent that can run programs on your computer, for example
through a shell tool with its prompts turned off. Such an agent can connect to Foxleash's native
host itself instead of going through the MCP server and its tools, and then:

- It gets a new agent session of its own, which a stop of another session does not reach. Sites
  you refused and prompts you closed in another session do not carry over, and it gets its own
  three refused or closed prompts before it stops asking.
- It can use every site you allowed always without asking you.
- The checks the MCP server makes do not apply to it: the [upload folders](#uploads) and the
  refusal of dotfiles and key files, the folder for [saved screenshots](#saved-screenshots) and
  the [untrusted marking](#untrusted-page-content) of page content.
- It can ask for the paths of the downloads Foxleash refused and
  [could not remove](#files-a-page-loads-in-the-agents-tabs), which the MCP server uses only to
  refuse those files and shows in no tool result.

It still gets no other session's tabs or answers, and the extension still enforces, on every
request that reaches it: [site approval](#site-approval) and the refusal of clicks that lead to
another site, [the blocklist](#the-blocklist), the hiding of
[tabs on other sites](#tabs-on-other-sites), [protected fields](#protected-fields), the limits
on [downloads](#downloads) and, when you turned it on, the
[question before each upload](#the-question-before-each-upload). That holds for what reaches Firefox through Foxleash, not for what
such an agent does outside it: it can also change Foxleash's settings and files and your Firefox
profile, or press keys on your desktop, which can answer a Foxleash prompt as your own key
presses would.

Revoking the sites you allowed always and stopping its running sessions, both on the settings
page, makes such an agent ask you again before it opens a site. Disabling the Foxleash add-on in
Firefox's add-ons manager cuts it off from Foxleash while the add-on stays disabled. If you rely
on stopping a session or on the upload rules, keep your agent's own prompts on for running
programs.

Avoid using Foxleash on sites where a mistake is costly (banking, health records, admin panels
with destructive actions), and stay nearby while it works.

## Your account only

The program runs as two parts: `foxleash mcp`, which your MCP client starts, and `foxleash host`,
which Firefox starts. The program's two parts accept connections only from your own account:

- On Linux and macOS the host listens on a Unix socket in a private folder. The host, and every
  part that connects to it, first checks that the folder belongs to your account and that no other
  user may open it.
- On Windows the host listens on a named pipe with a random name, and keeps that name and a random
  key in a file in a folder of your account's profile, where other accounts cannot read it. Before
  anything else passes, each part proves to the other that it knows the key.

Another program running under your own account can still connect, as [The risk](#the-risk)
describes.

## Site approval

Foxleash acts on a site only after you approved that site in the browser, and asks before it
opens a page there. The approval can only come from your click, not from the agent.

The prompt shows the whole site it asks about, on more lines when it is long, and it asks only
about a site whose host is a domain name of at most 253 characters or an IP address, so
punctuation in a host cannot make the question name another site.

Allowing an http site on the default port, such as `http://example.com`, also allows the https
site of the same host, `https://example.com`, with the same answer and the same mode (see
[Read-only sites](#read-only-sites)), never the reverse, and only when that https site is not
blocked, refused in the session or allowed already; "Always" also stores it when it was allowed
for this session only, for reading only when you ticked the box or the session may only read it,
and leaves the session's own answer for it as it was. An https site you allowed always keeps its
stored setting: a click on the http site's question never widens or rewrites it. The prompt names
both sites. "Always" stores two sites, which the settings page lists and you revoke each on its
own. The cost: anyone on the network between you and the site can change an http page, so after
you allow an http address, an agent fooled by such a page can also act on the https site, with
your login there, without asking you again.

Content a page on an approved site embeds from other sites, blocklisted ones included, can show
up in what the agent reads, for example in a screenshot. This can include a page on your own
network, shown in a frame.

Foxleash refuses clicks on links and form buttons that lead to another site or out of the
browser, such as to an email address, and Enter pressed on such a link or in such a form; the
agent opens a page on another site with `navigate`, which asks first.

These checks cover where the tab goes, not what a page on an approved site loads or sends. They
make it harder for a fooled agent to send what it read to another site by putting it in an
address, but they do not stop it: redirect addresses, and pages that load an address they are
given, are common on large sites. Ways that still reach a site you have not approved without
asking include:

- going back or forward in a tab's history,
- a page on an approved site that redirects or, with its own scripts, sends the tab to another
  site, for example after a click,
- a page on an approved site that loads an address on another site that the agent gave it, for
  example one typed into a search field, while the tab stays on the approved site, such as by
  showing that address as an image; the other site gets the address with whatever the agent put
  in it, and no page script is needed.

In the first two, the agent then sees only that site's address, and when that site answers with
anything other than a web page, such as a file Firefox would save, Foxleash stops the load in the
agent's tabs, so nothing of it is saved or shown (see
[Files a page loads in the agent's tabs](#files-a-page-loads-in-the-agents-tabs)). When an address
the agent opens answers with a redirect to another site, Firefox sends that site all your cookies
for it, including those that a link from another site would not carry; Foxleash cancels such a
redirect step to a site on the blocklist before it is sent (see [The blocklist](#the-blocklist)).
A page's own
scripts can also open an email address. Whatever the agent puts in an address, types or submits in
a page goes to that site, and to wherever that page sends it, as it would if you did it yourself.

## Read-only sites

The question whether to allow a site has a box, "Only let the agent read this site: no clicks,
typing, forms or uploads". With it ticked, "Allow this session" and "Always allow" allow the site
for reading only. The page that asks you to allow a recipe's sites, or the sites an agent asks for,
has a Read only box for each site it asks about: Allow grants each ticked site for reading only,
for the session only. The recipe's page does not ask about a site already allowed, in either mode.
The page `request_sites` opens can also ask you to let the agent act on a site allowed for reading
only: that is granted only by your click on Allow there with the site's box unticked, for that
session, and never stored, so a site you allowed always for reading only stays so for other
sessions; the https site of such an http site is left as it is. It does not ask that about a site
the agent named in `readOnly`. There the agent can only ask for less: its `readOnly` starts the
Read only boxes of the sites it names ticked, the page then says that the agent chose which boxes
start ticked, and your click, with the boxes as you leave them, decides; a site it names that is
already allowed, in either mode, is not asked about. Otherwise either page only narrows a site's
mode: a ticked site that you allowed always, in full, while the page was open is allowed for
reading only in that session, and an unticked one you allowed always for reading only while the
page was open stays so.

The Foxleash button in the toolbar shows RO instead of ON on a session's tabs on a site that
session may only read.

On a site the session may only read, Foxleash refuses these with the error code `site_read_only`,
before anything reaches the page:

- `click`, `drag`, `type`, `fill_form` and `upload_file`,
- `press_key`, except PageUp, PageDown, Home, End, the arrow keys and Escape, without modifiers,
  aimed at an element that is not a field, a drop-down or an editable area.

Those keys are only sent as key events and scroll nothing by themselves; the agent scrolls with
`scroll`. The same holds for each step of `batch`. The agent can still use the tab tools,
`navigate`, `read_page`, `get_page_text`, `screenshot`, `scroll`, `hover`, `wait_for`,
`read_console`, `read_network` and `download` there. The extension enforces the mode, not the MCP
client. Frames need no rule of their own, since no act reaches a document of another site.

A session's own answer for a site decides its mode, and a site you allowed always decides it for
sessions without an answer of their own. The settings page lists a site allowed always for reading
only as "read only", and a session's answer as "allowed for reading only this session". There, each
row of an allowed site has a button that switches its mode: Make read only, or Allow acting on a
site allowed for reading only. A session's row switches the mode for that session; the row of a
site allowed always switches it for sessions without an answer of their own, and only changes a
grant that is still stored when it reads it: a Revoke clicked while a switch is being saved, in
this or another settings tab, can be undone by it, and the site then stays listed. An http site and
its https site are switched on their own rows, in both lists. Allow acting takes a real click: a
click made by a script does nothing.

The limits:

- A plain page load can change something on some sites, such as an unsubscribe link, a sign-in
  link sent by email or a logout address, and `navigate`, `tab_open` and `download` still send
  requests with your cookies for the site.
- The agent still reads everything on the site, so a fooled agent can carry what it read to
  another approved site, or into an address it opens.
- A page's own scripts react to hover, scroll, focus and those keys as they choose. `press_key`
  does not look at ARIA roles, so a page's key listeners on a custom slider, list box, combo box,
  radio group or form-associated custom element can change its value on an arrow key; a ref to a
  label, or to a shadow host that passes focus on, can move focus into a field before the key; and
  Escape can close a dialog or popover.
- Content the page embeds from other sites is read as before.

## The agent's tab group

Each agent session works in its own orange tab group titled Foxleash, and Foxleash acts only on
tabs in that group, including tabs you move into it and tabs that a page in the group opens, also
after your own click. Foxleash's checks on file loads reach further, to windows that a page in
the group opens and, in some cases, to a download of your own in any tab (see
[Files a page loads in the agent's tabs](#files-a-page-loads-in-the-agents-tabs)).

## Tabs on other sites

Tabs on sites you have not approved show the agent only the site's address, with no path, query
or title, and a local file only as `file:`. The sites you allowed always are listed in the
extension's settings page in the add-ons manager, each with a Revoke button.

## Private windows

Foxleash does not run in Firefox's private windows: its manifest declares `"incognito":
"not_allowed"`, and Firefox enforces it. The add-ons manager shows it as "Not Allowed in Private
Windows", with no switch to change that. So tabs in private windows never reach the agent,
Foxleash shows no question and makes no tab group there, reads and acts in nothing there, and
takes no answer, recipe grant or download from them. Its toolbar button does not show in private
windows.

- With a private window in front, the agent's tabs and Foxleash's questions open in a normal
  window.
- With only private windows open, the agent cannot open a tab until you open a normal window,
  unless the "Open each agent session in its own window" setting is on, which opens one.
- With Firefox set to "Never remember history", or to "Always use private browsing mode" in its
  custom history settings, every window is a private window, so Foxleash does not work at all.
  The own-window setting does not help: the window it opens is private too, Foxleash can neither
  use it nor close it, and each time the agent tries to open a tab one more such window with a
  blank tab stays open. Close them yourself.

When Foxleash was allowed in private windows, a site you allowed always from a private window
stayed allowed after the window closed, a file the agent downloaded from a private window showed
in the normal windows' download list and was requested with the normal windows' cookies, and an
agent session could move its tabs and questions into the private window. Firefox keeps a private
window apart from the normal ones and forgets it when it closes; Foxleash did not.

If you chose Allow for private windows in an earlier version, Firefox removes that permission
when the add-on starts as the new version, without asking, and an enterprise policy cannot grant
it. A Foxleash tab group open in a private window at the update stays open, untouched: its agent
session ended when the extension restarted, and Foxleash no longer sees, reads, acts in or closes
its tabs. Close them yourself. A site you allowed always from a private window before the update
stays in the list of sites allowed always, now for normal windows: Foxleash never recorded which
window an answer came from. Revoke such a site on the settings page if you do not want that.

## The blocklist

A built-in list of common financial and health sites is blocked by default. The list is short
and names mostly sites in the United States, the Nordic countries and the United Kingdom. It
cannot name every such site: a site that is not on it, such as a regional care provider, is not
blocked until you add it. You can edit the list in the extension's settings page, one domain
per line; a domain blocks itself and its subdomains. While your saved list differs from the
built-in one, Foxleash keeps it as it is: sites that a later version adds to the built-in list
are not added to yours. The settings page's "Fill in the built-in list" button fills in the
current built-in list for you to save. Foxleash checks the blocklist before it opens or reloads
a page and before each redirect step of a load the agent started, and shows the agent a tab on a
blocked site only as the site's address.

A load the agent started is one of `navigate` to an address, a reload, back or forward, and
`tab_open`, also after you approved its site. When a redirect step of such a load leads to a
blocked site, even one you approved, Foxleash cancels it before Firefox sends it, so that site
gets no request and none of your cookies, and the call fails with `site_blocked`, naming only the
site. After Foxleash refused such a redirect step in a tab, Firefox can send a later load of that
page straight to the blocked site. That load is cancelled the same way when the agent reloads the
tab or goes back or forward onto the page, at any later time, and the call fails with
`site_blocked`; so is any load of that tab in the 5 minutes after the agent's call, or while a load
it watched is still under way, whoever starts it. While the agent's reload waits, a reload whose
first request goes to a blocked site other than the page's is cancelled too. A redirect step to
an `http://` or `https://` address that Foxleash cannot check is cancelled the same way, and the
call fails with `redirect_unchecked`: a step whose host Foxleash cannot read as a site, and every
such step while Foxleash cannot read its settings. This also covers a redirect that a site's
service worker builds and Firefox's own upgrade of an address to `https://`. While the call waits,
the redirect steps of a navigation the page starts by itself in that tab are checked the same way.
Its limits:

- A redirect step that comes after the call returned is still cancelled when it belongs to a load
  that was under way then, however late it comes. For 5 minutes after the call returns, the
  redirect steps of every load in that tab are checked the same way, whoever starts it, such as a
  reload the page held back past the call. A load still under way at the end of those 5 minutes is
  checked until it ends, and a load started later is not, for example a reload that waits behind a
  leave-page question you answer later.
- That later load of the page straight to the blocked site still reaches it when Foxleash no
  longer watches the tab, such as the page's or your own reload more than 5 minutes after the
  agent's last call in that tab, also one a click by the agent starts then; after Firefox restarts
  or Foxleash is updated or reloaded, when only the agent's own reload is still checked, while its
  call waits; and in a copy of the tab or a closed tab you reopen.
- When you stop the session while the call still waits, every redirect step to an `http://` or
  `https://` address of a load in that tab is cancelled from then until the call returns, and so
  is, while the agent's reload waits, every load's first request to such an address on another
  site than the page's. The call fails with `session_stopped`. After the call returns, these loads
  are still checked, against the blocklist only, and nothing else about them is stopped.
- A call can return before its step's redirect is cancelled, with the page the tab kept, when the
  page's own navigations ended the wait first.
- A load you start yourself in that tab in those 5 minutes also stops at a redirect step to a
  blocked site, with no message, and the tab keeps its page. While the agent's reload of that tab
  waits, so does a load whose first address is a blocked site other than the page's, and while
  Foxleash watches the tab so does your own load of the exact address of a redirect step it
  refused there. Open the site in a new tab instead. A page that makes Foxleash refuse more than
  100 different redirect steps in one tab makes it check the first request of every load in that
  tab, while it watches the tab, until you close it: each such load waits for Foxleash to read its
  settings, and your own load of any blocked site there stops the same way.
- Without Foxleash's access to all websites in Firefox's add-on settings, Firefox shows Foxleash
  no request to a site outside the ones it may reach, so Foxleash refuses the loads the agent
  starts ([Files a page loads in the agent's tabs](#files-a-page-loads-in-the-agents-tabs)), and
  a redirect step in a load Foxleash did not start is not cancelled.
- Firefox hides requests to a few sites, such as addons.mozilla.org, from add-ons, so a redirect
  step to one of them is not cancelled.
- A redirect step to a site that is only not approved still loads; the agent then sees only that
  site's address.

Content a page on an approved site embeds from a blocked site can still show up in what the agent
reads, and the ways that still reach a site you have not approved without asking can also reach
a blocked site, even one you approved, except a redirect step of a load the agent started,
described above (see [Site approval](#site-approval)).

An entry is a domain or an IPv4 address; an IPv6 address cannot be entered. An IPv4 entry also
covers the same address written as an IPv4-mapped IPv6 address, such as `[::ffff:192.168.1.1]`,
but no other IPv6 form of it, such as the NAT64 address `[64:ff9b::c0a8:101]`. Any other site
with an IPv6 address in place of a domain, such as `http://[2001:db8::1]`, cannot be blocked.

Foxleash tells the agent when it refuses a site because it is on the blocklist, without asking
you, and `start_recipe` and `request_sites` return which of the sites they name are blocked, so
an agent can find out which sites are on your list.

## Uploads

File uploads only read from allowed folders: the agent's working folder and your desktop's
download folder by default.

- On Linux, the download folder is the one `XDG_DOWNLOAD_DIR` names in
  `~/.config/user-dirs.dirs`, or in `$XDG_CONFIG_HOME/user-dirs.dirs` when `XDG_CONFIG_HOME` is
  set to an absolute folder in the environment your MCP client starts `foxleash mcp` with, read
  when `foxleash mcp` starts. When that file names none, it is `~/Downloads`.
- On macOS, the download folder is `~/Downloads`.
- On Windows, the download folder is the Downloads folder as Windows keeps it for you, read when
  `foxleash mcp` starts, or `Downloads` in your home folder when it cannot be read or is not a
  plain folder path. A network path (`\\server\share`) is an upload folder only when you add it
  with `FOXLEASH_UPLOAD_DIRS`.
- The working folder or the download folder is not an upload folder when it is your home folder
  or contains it, lies in a folder whose name starts with a dot, or lies in the folder where your
  apps keep their data (`~/Library` on macOS, `AppData` in your home folder on Windows). A download
  folder left out this way is not replaced by `~/Downloads`. On macOS that folder also holds iCloud
  Drive and cloud folders such as Dropbox (`~/Library/Mobile Documents`, `~/Library/CloudStorage`):
  to upload from one, add it with `FOXLEASH_UPLOAD_DIRS`.
- A download folder you chose in Firefox's settings is not an upload folder unless you add it
  with `FOXLEASH_UPLOAD_DIRS`.
- To choose the folders yourself, set `FOXLEASH_UPLOAD_DIRS` to absolute folders separated by
  `:`, or by `;` on Windows (a leading `~/`, or `~\` on Windows, stands for your home folder),
  in the environment your MCP client starts `foxleash mcp` with: for Claude Code,
  `claude mcp add -e FOXLEASH_UPLOAD_DIRS=~/uploads ...` or the `env` of the server's entry. It
  replaces the defaults.

These are refused in any folder:

- files and folders whose names start with a dot below an upload folder,
- on macOS and Windows, files in the folder where your apps keep their data below an upload
  folder, unless the upload folder lies in it,
- files named like keys (`id_*`, `*.pem`, `*.key`, `*.kdbx`, `secring.gpg` and similar),
- files that hold a PEM, OpenSSH, PuTTY, PGP or age private key, such as an SSH key named
  `deploy`, a service account key `.json` or a PGP key that `gpg --export-secret-keys` wrote
  without armour.

Keys in other forms, such as a WireGuard configuration, a binary DER key, a binary PGP key that
is cut short, sits inside an archive or follows other data, or a binary PGP key in base64, are not
recognised.

On Windows, these paths are refused before Foxleash looks at the disk, and the last three rules
also apply to the name the file has on disk:

- network paths (`\\server\share\...`) outside a network folder you added with
  `FOXLEASH_UPLOAD_DIRS`,
- paths starting with `\\?\`, `\\.\` or `\??\`,
- a `:` after the drive, which names an alternate data stream of a file,
- a folder or file name ending in a dot or a space,
- device names such as `CON`, `NUL`, `COM1` or `LPT1`, also with an extension (`NUL.txt`).

On Linux, Foxleash checks the path of the file it opened, as the system reports it. On macOS and
Windows it opens the real path it checked (on macOS without following a link at its end) and
refuses the file unless it is the file at that path (the same device and file number) and the
path still leads there. A program of your own that swaps files at that moment can still get past
this.

An upload takes at most 100 files and 10 MB.

A file saved or changed in the last 5 seconds is refused too, by the newest of its modified,
changed and created times: Foxleash may still be removing a file that a page got saved from a
site the session may not act on (see
[Files a page loads in the agent's tabs](#files-a-page-loads-in-the-agents-tabs)). So a file the
agent, the `download` tool or you saved less than 5 seconds ago is refused once, with a reason
that says to try again in a few seconds, and a `batch` that downloads a file and uploads it in one
call meets that refusal. A modified time ahead of the clock, as an unpacked archive can have,
does not count.

A file that a page got saved from a site the session may not act on and that Foxleash could not
remove is refused too, whatever path the agent names it by, while Foxleash tries again to remove
it and, once it gave up, until you delete it. Foxleash keeps these files in memory only, so this
ends when Firefox restarts, with the limits described under
[Files a page loads in the agent's tabs](#files-a-page-loads-in-the-agents-tabs).

Once the extension has updated, it refuses uploads from an older Foxleash program, whose checks
miss some keys or do not ask for the files Foxleash could not remove, until you update the
program.

When the agent names a button or link, `upload_file` clicks it and gives the files to the file
field whose picker the page asks to open. For that, a small script of Foxleash's own runs in the
page itself, as the page's own scripts do. It is put there only for an `upload_file` call in the
tab the call names, only after the same checks as every page tool, only in the top page and only
on the approved site. Foxleash arms it right before the click, and it stays armed until the call
ends, 10 seconds at most. It fills only a file field of that page, at most one per call, with
that call's files, which still come only from the upload folders, and keeps none: Foxleash checks
the field and sets the files outside the page's reach. The page can see the script, and can arm
it, stop it or make it catch another of its own file fields, which changes nothing beyond that
same page, which gets the call's files either way. While it is armed, a click of your own on the
page's upload control opens no picker either: the agent's files go into that field.

An agent that can run programs on your computer can upload a file without these checks (see
[The risk](#the-risk)).

### The question before each upload

The setting "Ask me in Firefox before the agent uploads files", on Foxleash's settings page, is
off by default. When it is on, each `upload_file` call, also as a step of `batch`, asks you
first:

- The rules above still apply first: the MCP server refuses a file they do not allow before any
  byte is sent, and the extension refuses a tab on a site the session may not act on, or may only
  read, without asking you.
- The question opens in a new tab of the agent's tab group, never in the agent's own tab, which
  may hold a form you filled in. It shows the site of the agent's tab, that tab's title as the
  page sets it, with characters that hide or reorder text replaced, and each file's name and size,
  with the buttons Upload and Don't upload, which respond a moment after the window is focused.
- Only your click on that page answers it: nothing the agent sends, no web page and no other
  extension can. With the question before each upload turned on, the files reach the page only
  after your click on Upload, and only while the agent's tab still shows a page of the site the
  question named.
- The files' bytes stay in the extension until you answer. Don't upload, closing the question's
  tab, closing the agent's tab, the session ending and stopping the session each refuse the
  upload and drop the bytes.
- The agent's call waits for your answer as it does for a site prompt, and calls again when its
  wait ends. An answer you give while no call waits is kept for the agent's next call with the
  same tab, element and files, at most 10 minutes: Upload only for the same bytes, Don't upload
  for any.
- While the question is open, the agent cannot select another tab, close or load a page in the
  question's tab, or resize the window, and no other question of the session opens beside it.

Foxleash sets no limit on how often an agent asks again after you clicked Don't upload; you can
stop the session on the settings page.

## Recipes and site requests

- A recipe is saved only by your click on Foxleash's page in Firefox, after you read it: nothing
  the agent sends can save one. Later agent sessions read a saved recipe as your instructions,
  so read it before you save it.
- Allowing a recipe's sites takes your click too, grants them for the session only, never
  always, and sites on your blocklist or that you refused in the session stay so. A ticked Read
  only box grants its site for reading only. For an http site on the default port, the page also
  names the https site that allowing it also allows, with the same Read only choice.
- Allowing the sites an agent asks for takes your click too, on a page that shows only those
  sites, at most 20, and for an http site on the default port the https site that allowing it
  also allows, with the same Read only choice. It grants them for the session only, never
  always, a ticked Read only box grants its site for reading only, and sites on your blocklist or
  that you refused in the session stay so. The page can also list a site you allowed for reading
  only: with its box unticked, your click lets the agent act there for that session only, never
  stored, and a ticked box keeps it read only. The agent can ask for some boxes to start ticked,
  which only asks for less: your click grants as the boxes are when you click.
- The pages that allow a recipe's sites or the sites an agent asks for show only sites whose host
  is a domain name of at most 253 characters or an IP address, as the site prompt does: Foxleash
  does not save a recipe with another site, `request_sites` refuses one, and a recipe saved
  earlier with such a site is not run until you remove the site from it.

## Questions stay in front of you

While Foxleash is asking you something in a tab of the session's group (whether to allow a site,
to save or run a recipe, to allow the sites a task needs, or to upload files), the agent cannot
select another tab:
`tab_select` of any other tab is refused, and a tab `tab_open` opens is not selected. The agent
cannot close the question's tab either, or load another page in it before you answer, and cannot
resize the window: `resize_window` is refused, also after you moved the question's tab out of the
session's group.

If you turn on the desktop notification on Foxleash's settings page, Foxleash shows one desktop
notification for a question about sites (whether to allow a site, a recipe's sites or the sites an
agent asks for) or about an upload whose window is still not in front about 2 seconds after the
question showed, if your desktop allows it; the question whether to save a recipe gets none. Turning it on asks Firefox
for the optional `notifications` permission, which Firefox asks you to confirm; the setting is that
permission, which you can also switch in the add-ons manager, and no update asks for it. The
notification names no site and shows nothing from the agent or the page: notification
centres keep their history outside Firefox, and some mirror it to a phone. Clicking it selects the
question's tab and brings the window that holds it to the front if your desktop allows it, only
while the question is still open, and answers nothing. While the setting is on, Foxleash removes
the notification when the question is answered or closed.

Foxleash's page that names the downloads it removed (see
[Files a page loads in the agent's tabs](#files-a-page-loads-in-the-agents-tabs)) is selected when
it opens, or when another download is removed while it is open but not selected, only while no
question of any agent session is open, and at most once a minute. Otherwise it opens, or stays,
unselected. Selecting it in a window that an agent's tab group is in makes that group's tab
unselected, which `tabs_list` shows.

Firefox and pages can still select a tab, and Foxleash does not stop them:

- Firefox selects a tab to ask whether you want to leave its page, when the agent closes the tab
  or loads another page in it (an address, a reload, going back or forward), and when a click by
  the agent or the page itself starts such a load.
- Firefox selects a tab to show its sign-in dialog when the page it loads asks you to sign in.
  `tab_open` or `navigate` then fails about 2 seconds after the page asked, and the tab stays open
  with the dialog.
- A page may open a tab or select one it opened, also after the agent's click.
- After the agent closes a tab you had selected, Firefox selects another.
- Firefox may open its downloads panel when `download` saves a file.
- Other agent sessions select their own tabs, their own questions included, and may resize a
  window they share with the question.
- Only after you moved the question's tab out of the session's group: Firefox may bring the
  session's own window to the front when Foxleash opens it.

So a key you meant for the question can go to Firefox's dialog instead. A sign-in dialog may hold
a login Firefox saved for the site that asked, so Enter could send it to that site; text you are
typing into a recipe page can land in the dialog's fields; and Enter in a leave dialog can leave
the page or close it. Such a tab stays open until you answer its dialog or close it. Foxleash's
question still cannot be answered by mistake: its buttons stop answering as soon as its tab is
hidden or Firefox's window loses focus, and answer again only after its tab has been shown, with
the window focused, for a full second. They also stop answering when the window changes size,
whoever resized it, when the warning about Firefox's access to all websites shows or hides above
them, or when you tick or clear the box that allows a site for reading only, and answer again a
full second after. While Firefox's own question for that access,
opened by the warning's button, is open, they do not answer, and they answer again a full second
after it closes.

These rules were measured on Linux. The automated tests run them on Linux, macOS and Windows, in a
Firefox that puts no window on screen, so they cannot show Firefox's menus or how a desktop moves
focus between windows. How Firefox's menu bar on macOS and Windows interacts with the question
pages is not measured, and no screen reader (VoiceOver, Narrator, NVDA or Orca) was measured on any
system. [The measurements](measurements/prompts.md#macos-and-windows-2026-12-01) list what is not
measured on macOS and Windows.

## Stopping an agent session

The settings page lists each running agent session, numbered in the order it started, with a
**Stop this session** button. After your click, Foxleash refuses every tool call of that session,
also on sites you allowed always, and asks you nothing more for it: it opens no site question, no
recipe page and no site-request page. Only your click on the settings page stops a session;
nothing the agent sends can stop one or undo a stop. Other sessions work as before.

What the stop does at once:

- The session's open site question closes, and the call waiting on it fails. A recipe run or site
  request page it had open ends, and so does its question before an upload, whose waiting call
  fails. A page where it proposed a recipe stays, so you can still save
  what you read; one that was still opening at your click does not show the recipe.
- The session's answers are forgotten, and what Foxleash recorded of its tabs (console messages,
  network requests, the views of pages it read) is dropped.
- Its tabs stay open in their group, and the toolbar button shows neither ON nor RO on them; its
  title says the session was stopped.

Exceptions:

- A call already under way when you click may still finish what it was doing, such as a click or
  typing already sent to the page, a page load, a file being saved, closing or selecting a tab or
  resizing the window, but it returns only the refusal. A `batch` under way returns what its
  earlier steps read before your click, with the refusal for the rest.
- The stop is kept in memory. A Firefox restart, or an update or reload of the extension, forgets
  it, as it forgets the session answers; a session that connects again afterwards has what a new
  session has, such as the sites you allowed always.
- A new agent session is not stopped. An agent that can run programs on your computer can start
  one itself, which can use every site you allowed always. Revoking those sites makes its new
  sessions ask you again, and disabling the Foxleash add-on cuts it off while the add-on stays
  disabled (see [The risk](#the-risk)).
- Closing the session's tab group does not stop the session: the next tab it opens makes a new
  group.
- A session also ends when Firefox loses its connection to the Foxleash program, because the
  program stopped or crashed. An agent still running then goes on as the same session, still
  stopped if you stopped it. Its answers are forgotten: it is asked again for the sites you
  allowed only for that session, may ask again about sites you refused, and again has three refused
  or closed prompts before it stops asking.

## The activity log

The activity log is a page of the extension, linked from the settings page and from each running
session there, that lists what each agent session did, newest first. It is a record for you, not
a safeguard: it restricts nothing an agent can do.

What an entry holds: the time, the session's number as the settings page shows it, and what
happened. For a tool call, that is the tool, the tab, the tab's address reduced to its site and
path, whether the call was done, refused (with a fixed sentence saying why) or failed (with its
error code), and a short description such as `typed 12 characters into textbox "Search"` or
`filled 3 fields`. Also listed are the start and end of each session, your Stop this session,
and your answers to its site questions: allowed for this session, allowed always, refused, or
closed without an answer.

What an entry never holds: what was typed, the values filled into a form, page text other than
the name of an element the agent acted on, file contents or file names, the text or selector a
wait looks for, the text or role a page search looks for, a download's file name, a recipe's name,
an error's message, or the session's id. An address keeps no user name, password, query or
fragment, at most 500 characters of it are kept, and it is recorded only for a tab in the
session's own tab group. Some sites put a token in the path itself, such as in a link that resets
a password, and the log keeps that path. For an address that is not a web page, only its scheme is
kept, such as `file:`.

An element is named by its role and its name as the page gives them, so a page that repeats in an
element's name what was typed or filled in elsewhere, or the name of a file uploaded, such as on a
button that removes the file, can put it there. The entry for typing drops
the element's name when the name holds the typed text, or 8 of its characters in a row, ignoring
case, spacing and punctuation, and when the name comes from the element's own text; an entry for
an upload names no element at all, since a drop area can show the names of the files dropped on
it.

Where it lives: in Firefox's session storage, which stays in memory, at most the newest 2,000
entries. It is gone when Firefox quits or Foxleash is updated or reloaded. An agent that makes many
calls pushes older entries out. The log never goes to the agent or to the Foxleash program: no tool
reads it or clears it.

What you can do with it: **Save as JSON** writes the entries the page shows to a file, as Firefox
saves a download: into your download folder, or where you choose when Firefox asks. **Clear**
deletes every entry, after you confirm. The setting "Keep a log of what agent
sessions do" on the settings page is on by default; turning it off stops the log and clears it.

## Untrusted page content

Tool results mark page content as untrusted, and the agent is told not to follow instructions
found in pages. An agent that can run programs on your computer can get page content without
this marking (see [The risk](#the-risk)).

An error message from Firefox is marked untrusted too. Its error code is given outside the marking
only when it is a lowercase word of at most 64 letters and underscores, starting with a letter.

## Protected fields

Text results never return the values of these fields, only whether they are filled:

- password fields,
- one-time code and card number fields that the page marks as such for autofill,
- text fields that Firefox filled in from your saved logins, addresses or cards, until you edit
  them.

Firefox fills saved passwords into login pages when they load, and a page you approved could
otherwise hand yours to the agent. A field that is none of these still shows its value. In text
results, a drop-down that Firefox filled in from your saved addresses or cards, such as a card's
expiry month or a country, also shows the option Firefox chose; screenshots hide it, as they hide
the text of every drop-down (see [Screenshots](#screenshots)). The text of a network response that
`read_network` returns, and a file that `download` saves, can still contain a protected field's
value when the site sends it back (see [Response bodies](#response-bodies) and
[Downloads](#downloads)).

### Forms sent with GET

A form sent with GET puts the values of its fields in the address of the page it opens. The agent
would get that address in the action's result, in `tabs_list` and in `read_network` (which hides,
as a best effort, the values of fields named like credentials; see
[Request addresses](#request-addresses)), and it stays in the tab's history and the site's logs.
So when a `click`, Enter with `press_key`, or the click `upload_file` makes on a button or link
would send a form with GET while the form would send
the value of a protected field, Foxleash cancels the submission and refuses the action, naming the
field, and the agent asks you to send the form. A form without a `method` attribute is sent with
GET, and a submit button's `formmethod` counts. A
protected field counts when the form sends it: when it has a name and a value and is not
disabled. A custom form element that holds a protected field with a value, in its own shadow tree
or among the elements it contains, counts too, named or not, since its script decides what the
form sends. A form whose own script cancels the browser's submission, as most sign-in pages do,
works as before, and so do forms sent with POST.

This does not cover:

- a form you send yourself with GET: the page's address then holds its values, protected ones
  included, and `tabs_list`, `read_network` and the result of the agent's next action show it
  (`read_network` hides, as a best effort, the values of fields named like credentials);
- a form the page's own scripts send after the agent's click or Enter: with the form's `submit()`,
  also from the button's own click handler or from a link whose address runs a script
  (`javascript:`), later, such as from a timer, or by handling the submission and putting the
  values in the page's address or in the address of a request the script makes, which
  `read_network` shows, apart from the values of fields named like credentials, as a best effort;
- a page's script that stops the browser's submit event before it reaches Foxleash, that adds
  values to the form when it is sent, or that adds a listener, a form or a shadow root while the
  action runs.

These depend on the site's own code, and Foxleash cannot tell such a script from one that handles
a sign-in properly without also refusing forms that scripts handle.

### A password field that the page changes

In `read_page`, a password field that the page turns into another kind of field stays protected
only if the agent read the page, took a screenshot of it or acted in it while it was still a
password field, and a text field that the page puts in its place shows its value.

So a page's Show password control that puts a text field in the password field's place shows the
password, also one Firefox filled in, in the result of the agent's click on that control and in
later reads and screenshots of the page.

### Reloading and going back or forward

When the agent reloads a page, Foxleash loads it without the browser's cache, so Firefox puts
back no field value.

After the agent goes back or forward to a page that Firefox loads again instead of keeping it in
memory, Foxleash loads the page's address again, which may come from the browser's cache and
also puts back no field value, so the page's fields lose what was typed into them. This does not
hold for:

- a page that a form sent with POST,
- a page that takes more than 30 seconds to arrive,
- a page on a site the agent may not act on.

For a page whose address has a fragment (a part after `#`), which the page can give itself, it
also does not hold when the page holds a frame a form sent with POST, when it or a frame in it
sends a form with POST before Foxleash loads it again, or when it does not finish loading within
30 seconds.

It does not hold either in the other cases of going back or forward that the next section lists.

### When a field Firefox filled in shows its value again

A text field Firefox filled in shows its value again once Firefox no longer highlights it as
filled in:

- after you edit it;
- after the page's own scripts report a change to it or go back or forward;
- after the page reloads itself, with its own scripts or without them, such as with a
  `<meta http-equiv="refresh">` tag;
- after you duplicate its tab, in the new tab;
- after you reopen its tab after closing it;
- after the agent goes back or forward and the page delays that by more than a second;
- after the agent goes back or forward to:
  - a page that a form sent with POST,
  - a page that takes more than 30 seconds to arrive,
  - a page whose script stops Foxleash's load of its address,
  - a page whose server takes more than 20 seconds to answer Foxleash's load of its address,
    until it answers,
  - a page whose server answers Foxleash's load of its address with no page, such as a 204 No
    Content answer,
  - a page whose address has a fragment (a part after `#`), which the page can give itself, and
    that holds a frame a form sent with POST, sends a form with POST itself or from a frame
    before Foxleash loads it again, or does not finish loading within 30 seconds,
  - a page on a site you had not approved and then approve;
- in a frame, after the agent goes back or forward and only that frame changes;
- after a tab that was unloaded, by you or by Firefox to save memory, is loaded again;
- after Firefox restores your windows and tabs when it starts again.

Possibly also:

- after you reopen a window you closed;
- after the agent goes back or forward and Firefox delays telling Foxleash about the page's
  request by more than a second, or the computer's clock is set back meanwhile;
- after the agent goes back or forward to a page that starts another load after it arrived, if
  Firefox tells Foxleash about that load before the page's arrival or within the same
  millisecond, or from a page that starts another load while the agent leaves it;
- after the agent goes back or forward to a page whose server answers Foxleash's load of its
  address with a download;
- to another tool call that reads the page while the agent goes back or forward to it.

### Screenshots

Screenshots hide the text of protected fields, also in frames from other sites, with a style
sheet Foxleash adds to each frame, and Foxleash takes no screenshot when a frame does not take
it, such as a PDF in a frame. There are two exceptions:

- a frame showing Firefox's error page for a page that could not be loaded or does not allow
  being shown in a frame,
- a frame of another add-on, such as a password manager's menu, which Foxleash hides together
  with every other frame of the same page or frame, so none of their content is in the
  screenshot.

A screenshot also hides the text of every drop-down, so it shows no drop-down's option, whether
Firefox filled it in or not. Firefox shows the option of a saved address or card in a drop-down
while you highlight that entry in its menu without choosing it, and a screenshot never shows it.
Text results give a drop-down's option outside frames, also one Firefox filled in (see
[Protected fields](#protected-fields)), and never a previewed one. The options of a list box, a
drop-down shown as a list, are hidden too, unless the page styles the options' text itself. See
[ADR 0100](adr/0100-screenshots-hide-the-text-of-every-drop-down.md).

When the page turns a password field into another kind of field after the agent read the page,
took a screenshot of it or acted in it while it was a password field, a screenshot hides the
text of every input element in the page, input buttons included, outside its frames.

In a frame, a password field that the frame turns into another kind of field shows its text in
screenshots, also when the agent read the page, took a screenshot of it or acted in it while it was
a password field.

A screenshot shows the highlight of text selected in a protected field, so it shows how long that
text is, though not the text.

### Request bodies

`read_network` never returns a value from a request body, nor a value's length or the count of
its parts, for any field: a body carries what protected fields hold, and a login form's POST
carries the saved password Firefox filled in. It returns only the names of the fields, the kind
of each value and whether each is filled, as `protected filled` says a field is filled. No length
or size range is shown either, because an agent that can add text to a field and send the form
again could read a value's exact length off any edge of a range. The value of a request's
`Content-Length` header is redacted, so a body's length does not show either.

Exceptions and limits:

- Names that do not look like field names are withheld, but a value used as a name or key still
  shows when it looks like one: a plain word, or a token, UUID or JWT that starts with a letter or
  `_` and is at most 100 characters long. So does a piece of a value in a body that a page builds
  by joining text without escaping it (`pass=p&ss=w0rd` shows a field `ss`).
- A form name is listed once, and of names that differ only in numbers in brackets (`a[0]`,
  `a[1]`) only the first, but the number of other distinct plain names, and which of them are
  empty, show: a code typed into one box per digit, each box with a name of its own, shows its
  length.
- A form sent with GET puts its values in the URL, which `read_network` shows, apart from the
  values of fields named like credentials, as a best effort (see
  [Forms sent with GET](#forms-sent-with-get) and [Request addresses](#request-addresses)).
- A JSON body that Firefox cuts at its limit for request bodies (16,777,216 bytes by default)
  turns from `json` to `other`. An agent that can make the page send about 16 MiB in another
  field of the same body can find the body's exact length from where it turns.
- A form body, or any body sent as a urlencoded form, turns to `other` once it is 1,048,576
  bytes (1 MiB) or more, because Firefox then gives Foxleash none of its fields: a form from
  `form` with its fields, and a body Firefox cannot read as a form, such as JSON holding a stray
  `%`, from `json` with its keys or from `other` that says whether it is filled. An agent that
  can make the page send about 1 MiB in another field of the same body, with 2 to 7 `type` calls
  in one `batch` depending on how the form is encoded, or with a file it uploads into the same
  form, can find the body's exact length from where it turns (ADR 0090).
- Below that size, a body sent as a urlencoded form shows as `form` only when Firefox can decode
  all of it. When a value holds a stray `%`, or a letter like `é` that a page in a legacy encoding
  such as windows-1252 sends, Firefox gives its bytes instead: the body shows as `other` that says
  whether it is filled, or, when it is JSON, as `json` with its keys instead of `other`. So the
  shape shows whether a value, a protected one included, holds such a character.
- Requests of frames from other sites show the shapes of their bodies too.
- Foxleash asks Firefox for request bodies only for the tabs in the group of an agent session
  that runs and that you have not stopped, by one listener per such tab, so Firefox builds and
  delivers no body for any other tab, and a request of another tab is recorded with no body.
  When Foxleash misses that a tab joined or left the group, it catches up when it handles the
  tab's next request: what that costs is the bodies of the requests Firefox sends for the tab
  before then, which show no body in a tab that joined and are never read in a tab that left.
  Foxleash reads a body only when its request comes from a tab in the group of such a session.
- In those tabs Foxleash stops reading bodies once reading them has taken 250 ms that have not
  passed again since, so that a page sending very large bodies cannot keep it busy: the bodies
  that arrive until then show as `other`, for 10 seconds at most after a body was read, or longer
  when the computer's clock was set back meanwhile. This is not a size limit of Foxleash's own:
  the time the earlier bodies took decides what is left out, never a body's own size, and the
  time is shared by all sessions (ADR 0085).
- A page in an agent's tab, including a frame from any site or a page on a site the session may
  not act on, can still make Firefox deliver bodies faster than Foxleash takes them in, and
  Firefox's add-on process, which all add-ons share, holds them meanwhile. A page in an agent's
  tab that kept posting a 1,000,000-byte form of 111,112 fields grew that process by about 60 to
  90 MiB a second for as long as it sent, in headless Firefox 160.0.1 (ADR 0085).
- A response body can repeat what a request sent (see [Response bodies](#response-bodies)).

### Request addresses

Web apps put credentials in addresses: a session token in the query string, an OAuth access token
in the fragment of a redirect target, a signature in a signed download link. As a best effort,
`read_network` replaces such values with `[redacted]` and keeps the parameter name:

- It applies to each request's URL and redirect target, and to the values of its `Location`,
  `Content-Location`, `Referer`, `Refresh` and `Link` headers (in `Link`, each `<...>` target and
  each quoted parameter value, such as an `anchor` or `imagesrcset` address, on its own).
- A query, fragment or `;name=value` path parameter has its value replaced when its name, after
  percent-decoding and ignoring case, punctuation and trailing digits, is auth, authcode,
  authorization, code, jwt, logincode, oobcode, otp, pass, passcode, pw, pwd, session, sid, sig
  or ticket, ends in key, signature, sessionid, sessid or verifier, or contains token, password,
  passwd, secret or credential. OAuth's `token_type` and `token_type_hint`, whose values are never secret, are
  kept. In a form name such as `user[password]` each bracketed part counts on its own, and in a
  name with `/`, `?`, `#` or `;`, such as the hash route `#/callback?code=`, the part after the
  last of them.
- A parameter whose value holds such a parameter with a value, as it is or under up to three
  levels of percent-encoding, has its whole value replaced: an encoded redirect address, or an
  analytics request carrying the page's address. A query or fragment part without a name, or
  whose name holds such a parameter, is replaced whole.
- Every JWT-shaped string after the host is replaced, whatever its parameter is called, also in
  the path.
- The scheme, user-info, host and port of a request's URL and redirect target stay as they are,
  so the site Foxleash decides on is the same.
- Foxleash redacts when it records the request, before it cuts the address to its length limit,
  so the full value is never kept, and `pattern` matches the address as shown: it cannot find a
  hidden value one character at a time.
- Foxleash reads the first 16,384 characters of an address and leaves out the rest, so that a page
  sending very long addresses cannot keep it busy. The kept part is cut to 2,000 characters for a
  URL and 1,000 for a header value anyway.

Some values that are not credentials are hidden too, such as a `pageToken` cursor, a `code` that
is a country code or a support `ticket` number.

Exceptions and limits:

- A parameter with another name shows its value, and so does a value without a name, such as a
  key written alone after `#`.
- A credential in the path that is neither a JWT nor a `;name=value` parameter shows, and so does
  the user-info part (`user:password@`).
- A parameter nested under more than three levels of percent-encoding, or inside JSON or another
  format in a value (`state=%7B%22access_token%22%3A...`), shows.
- A JWT right after a letter, digit, `_` or `-` keeps its first segment, which is not secret, or
  shows whole when no later segment starts like a JWT, as in an encrypted one.
- Other headers, such as a custom `X-Api-Key`, show their values. Response bodies have their own
  rule (see [Response bodies](#response-bodies)).
- Other tools show addresses as they are: tab URLs in the results of `tabs_list`, `tab_open`,
  `navigate` and `wait_for`, and link addresses in `read_page`.

### Response bodies

With `responseBody`, `read_network` returns the text of the responses to a page's fetch and
XMLHttpRequest requests, as they arrived (ADR 0071):

- Only responses to requests whose own URL is on a site the session may act on: approved and not
  on the blocklist. This is stricter than the request list, which includes the requests of frames
  from other sites, blocklisted ones included. Foxleash checks it when the request starts and
  again before it keeps the body, against a copy of your approvals and blocklist that it forgets
  at once whenever they change; without a current copy it captures nothing and gives no body.
  When a site stops being approved or is blocklisted, Foxleash forgets the bodies it kept from it.
- Only fetch and XMLHttpRequest, never page loads, scripts, images or other resources, and only
  text content types.
- At most 65,536 bytes are copied of each response, and the text is cut to 32,768 characters. At
  most 64 responses of a page are copied at once, and bodies count toward the page's 4,000,000
  characters.
- As a best effort, the values of access, refresh and ID token fields and JWT-shaped strings are
  replaced with `[redacted]` before the text is cut, also when the text ends inside one. A
  response whose charset can decode ASCII bytes to other characters (UTF-16, ISO-2022-JP,
  Shift_JIS, GBK, gb18030, Big5, EUC-KR) is not kept, since it could hide a token from the
  redaction.
- Foxleash writes each chunk of the response on to the page, in the order it arrives, before it
  copies anything, and never changes one. At the copy limit, for a type it does not keep, and on
  any fault, redirect, error or end of recording, it stops copying and keeps passing the rest of
  the response on until it ends, also when that happens before the response starts. A response
  that fails while it arrives, such as one the connection cuts short, reaches the page as a
  complete response with the bytes that arrived and without the error Firefox would otherwise
  report, because Firefox gives an add-on's stream filter no way to pass that failure on;
  `read_network` gives that request its error and no body. When Foxleash's background
  stops in the middle of a response, the page still gets all of it.
- Nothing from before recording began, and nothing from a gap: a response still arriving when
  recording stops is never kept.
- Firefox lets an add-on read a response only for a request one of its blocking listeners saw. So
  while a tab of the agent's group is being recorded, Foxleash keeps one blocking listener for
  that tab's fetch and XMLHttpRequest requests, which returns at once. Those requests wait for
  Foxleash's background to answer it: a fraction of a millisecond on average when it is running,
  tens to hundreds of milliseconds when Firefox had suspended it. That listener holds no other
  tab. From the first agent session on, a second blocking listener sees the answers to page and
  frame loads in every tab, and answers at once unless the answer is a file (see
  [Files a page loads in the agent's tabs](#files-a-page-loads-in-the-agents-tabs)). A third
  exists only while a download runs: it sees the requests that belong to no tab, answers at once
  for every one but the redirect steps of the download's own request, and cancels a step to a site
  the session may not act on (see [Downloads](#downloads)). After a download that timed out while
  its request was under way, it stays for up to 5 minutes, cancelling only that request's steps. A
  fourth exists for a tab while a call waits for a load the agent started there, until 5 minutes
  after the last such call returns, and for a load under way then until it ends: it sees that
  tab's page loads, answers at once for a load's first address, and holds each redirect step until
  Foxleash has read its settings, cancelling the steps that [The blocklist](#the-blocklist) says
  it cancels.

Exceptions and limits:

- A response can repeat what a request sent, protected values included, such as a save that
  echoes a form Firefox filled in, or a page fragment with a value the server put into a field.
- A frame from another site that fetches from an approved site has that response captured,
  because the rule is the request's own URL.
- A response the page itself cannot read, such as a `no-cors` fetch or one that fails its CORS
  check, is captured when its URL is on an approved site.
- The redaction misses other names (`token`, `session`, `apiKey`), keys written with escapes or
  inside a JSON string that holds JSON (unless the value is a JWT), a token value that is not a
  string, an XML element with attributes, and a body encoded another way, such as base64.
- `download` saves the whole answer of an address on an approved site, with no redaction (see
  [Downloads](#downloads)).

## Saved screenshots

Saved screenshots go only into the agent's working folder, as new files, and never over an
existing file. On Windows, a name that is a device such as `NUL` or `CON`, or a path with an
alternate data stream (a `:` after the drive), is refused. An agent that can run programs on
your computer can get a screenshot without this rule (see [The risk](#the-risk)).

## Downloads

Downloads request and save only from sites you approved that are not on the blocklist: Foxleash
checks the address before the request, every address a redirect leads to before Firefox requests
it, and the final address again before it reads and before it saves anything. The request
carries all your cookies for the site, as a request from that site's own page would. An `http://`
address is requested over plain http, so the file and your cookies for the site that are not
marked Secure travel unencrypted. Downloads go only into your Firefox download folder, under a
plain file name, never over an existing file. The file's content reaches the agent only when it
reads the file with its own tools, outside Foxleash's untrusted marking.

`download` can save the successful answer of any address on an approved site, not only a file a
page links to. Foxleash hides and redacts nothing in it, so the file can hold a value the server
put in a protected field, and sign-in tokens that `read_network` would redact.

A redirect step to a site you have not approved, one on the blocklist, or an address that is not
http(s) is cancelled before Firefox sends it, so that site gets no request and none of your
cookies, and nothing is saved. So a download whose redirects pass through another site fails, also
when they lead back to an approved site, such as a sign-in that bounces through another site. An
upgrade Firefox makes itself, in HTTPS-Only Mode or for a site that asked for https only (HSTS), is
such a step too: it is cancelled unless you approved the `https://` site as well. A step to an
`http://` address on an approved site goes over plain http, also on the way from one `https://`
address to another.

Firefox hides requests to some sites from add-ons: its restricted domains, such as
addons.mozilla.org, accounts.firefox.com and support.mozilla.org, and any site Mozilla
quarantines. Foxleash does not see a redirect step to one of them, so it cannot cancel it and
Firefox sends that request; the file is not saved when such a step is the last one.

`download` refuses while Foxleash lacks access to all websites in Firefox's add-on settings
(about:addons, Foxleash, the Permissions tab, "Access your data for all websites" under
"Optional"): Firefox would then not show it the redirect steps to sites outside that access.

### Files a page loads in the agent's tabs

Firefox also saves a file without the `download` tool: when a page or a frame loads an address
whose answer is a file. A page on a site you approved could use that to get a file from a site you
have not approved, or that is on the blocklist, saved into your download folder, which is an
upload folder by default: with a link that redirects there, or with its own scripts.

So in the tabs of an agent's tab group, and in a window or tab that a page in them opens,
Foxleash stops a page or frame load whose answer comes from a site that session may not act on
(not approved, or on the blocklist) and is anything other than a web page: a file Firefox would
save, or a PDF, an image, plain text or another document that it would show. Nothing of it is
saved or shown, and the tab keeps the page it had (ADR 0081). A window that a page in the agent's
tabs opens, or that a page in such a window opens, is covered like those tabs until it closes,
though the agent cannot reach it.

Firefox shows Foxleash the loads of a site only while it gives Foxleash access to that site. So
while Foxleash's access to all websites is off in Firefox's add-on settings, Foxleash refuses
every load it would start in the agent's tabs: `tab_open` with a URL, `navigate`, the load after
you answer the question whether to allow a site, and `tab_select` of a tab Firefox unloaded,
whose page selecting it would load. It also refuses the acting tools (`click`, `drag`, `type`,
`press_key`, `fill_form`, `upload_file`), also on a site Firefox gave access to, since an act can
load another site's page or file, and `read_network`, which would see no request to another
site. Each refusal tells the agent how you turn the access on. The question whether to allow a
site still opens, and `tab_open` without a URL still works.

What the agent learns:

- The result of an action (`click`, `type`, `press_key` and the others) lists the site in
  `refusedFiles` when the load was stopped during the action or its wait, in the tab, in a tab
  the action opened, or in a window opened from the tab, by its page or by you.
- `tab_open`, and `navigate` with a URL, a reload or a step back or forward that Foxleash loads
  again, fail at once when the tab's own load is stopped, saying that a file from that site was
  stopped and that the site must be approved first. So does a call whose page loaded and then
  moved on to such a file by itself before the call returned. `tab_open` then closes the tab it
  made.
- A load stopped at any other time, such as one a page starts on a timer after the call
  returned, is in no result.
- A download cancelled because of a load in the tab is reported the same way, by its site alone,
  once its file is gone, but can be missing from the result: most often a download in a tab the
  action opened, which Firefox closes, and sometimes one that began after the action's result was
  settled. A download cancelled only because of a flood (see below) is in no result, since it can
  be one of your own from any tab, of a site the agent's tabs never showed, and would tell the
  agent where you downloaded it; nor is one whose file Foxleash could not remove.
- A file that a page built itself (see below), cancelled because of a frame, is reported the same
  way for that frame's tab, by its site alone; one from the tab's top frame also fails `tab_open`
  or `navigate` when it comes before the call returns. One matched by a page the tab showed before
  a page of another site replaced it is reported the same way, but fails no call.

When such a site's own service worker answers the load, there is no answer from the network to
stop, and Firefox starts saving the file. For that case Foxleash keeps each page and frame load of
every tab whose answer has not come, and when Firefox starts a download that Foxleash did not
start, at the address of such a load in a tab it covers, begun before the download, on a site that
session may not act on, Foxleash cancels the download and removes its file. This is
after the fact: the request reached that site, and the file exists for a moment, measured at about
15 to 50 ms for one load and at most about half a second while a page loads the file 33 times a
second. `upload_file` refuses a file saved or changed in the last 5 seconds, so it does not hand
such a file over in that moment; a program other than Foxleash that reads the download folder in a
loop can read it. The download stays in Firefox's downloads panel, cancelled.

When a page of such a site, in those tabs or a frame there, builds a file itself, as a Blob, and
Firefox saves it, there is no load to stop either. Foxleash keeps, for each tab, the sites of the
pages its frames showed in the last 60 seconds, and cancels such a download and removes its file
after the fact, as for a worker's answer, when the file comes from a site that session may not act
on, a tab of the group shows a page of that site in any frame, or showed one in the last 60
seconds, no tab of your own shows a page of it in any frame or showed one in the last 2 seconds,
and no tab of a session that may act on that site shows one or showed one in the last 60 seconds.
Foxleash cannot tell which tab built the file, so while such a tab shows the site, the file is
saved. A page with no origin of its own, such as one in a sandboxed frame or one opened from a
file on your computer, gives its file no site, and Foxleash does not judge it. The file exists for
a moment, measured at about 10 to 85 ms while a page saves 33 files a second, and up to about 2.4
seconds in Firefox ESR with thousands of earlier downloads in its list; `upload_file` refuses it
meanwhile. These times were measured with few tabs open: before it cancels such a file, Foxleash
reads the frames of each of your own tabs, so it takes longer with many tabs open.

When Foxleash cancels a download and removes its file after the fact, as described above, it
names the file on a page of its own, "Downloads Foxleash removed", in a tab at the end of the
Firefox window in front, in no tab group: the file's name, its site, the agent's tab it matched the
file with (that tab's title and site, or that the tab is closed), why, and what you can do to get
the file. A name or title longer than 200 characters is cut in the middle, so that its end, where
a file's type is named, stays. The page has no buttons and allows nothing. It also lists a file
Foxleash could not remove, marked as not removed, so that you can delete it from your download
folder; until you do, `upload_file` refuses it, within the limits below. It lists 50 such
downloads, kept in memory only: the files Foxleash could not remove, and
the newest of the others. Restarting Firefox empties the list. The agent does not see the page: it is in no agent's tab group, so `tabs_list`, the page tools
and screenshots do not reach it, and no tool result names a removed file. Not listed is a load
Foxleash stops before Firefox starts a download, which saves no file and leaves nothing in Firefox's
download list.

What counts as a web page: an answer with one `Content-Type` header of `text/html` or
`application/xhtml+xml`, and no `Content-Disposition` header or one of the type `inline`.
Everything else counts as a file, also where the headers are repeated or cannot be read as one
type. Two kinds of answer are let through whatever their headers say: a redirect that Firefox
follows (status 301, 302, 303, 307 or 308 with a `Location` header), since the answer it leads to
is judged in its turn, and an answer with status 204, 205 or 304, of which Firefox loads and
saves nothing. After a 304, Firefox takes the answer from its cache, and that one is judged.

Exceptions and limits:

- The request still reaches that site, with the cookies Firefox sends for it. Only its answer is
  stopped.
- Still saved is a `data:` file that a page of such a site builds itself, since Firefox tells
  Foxleash nothing about where it came from; a file that a page with no origin of its own builds,
  such as a sandboxed frame; a page of such a site that saves its own address as a file, for
  example with a download link to itself, since its answer is a web page; and a file such a page
  builds more than 60 seconds after its last change of address, in a frame or window that is
  removed, closed or sent to another page right then.
- Still saved is a Blob file that a page of such a site builds in the agent's tabs while a tab of
  your own, or of a session that may act on that site, shows or showed a page of that site in any
  frame, as described above. A page open in one of your own tabs can show that site in a frame by
  chance, as many pages do with ads, sign-in, a captcha or video, or on purpose, such as an
  approved site's page you have open: the file is then saved. A tab of your own that opened a tab
  later moved into an agent's group can be sent to that site by that tab, with the same effect. An
  answer that such a site's service worker gives and that Firefox shows rather than saves, such as
  a PDF, an image or text, is still shown: it starts no download.
- A download whose address is not that of a load of the tab is not cancelled, such as one that a
  service worker answers with a redirect it builds. Neither is one whose load the worker held for
  more than 10 minutes before answering. When Firefox refuses to remove a file, Foxleash tries
  again 1 and 4 seconds later; a file it still could not remove is logged and listed on the page
  "Downloads Foxleash removed", for you to delete. `upload_file` refuses such a file while
  Foxleash tries again to remove it and, once it gave up, until you delete it, whatever path the
  agent names it by; a file you move or rename is no longer refused, and a file Firefox later
  downloads to exactly that path is judged on its own. Foxleash keeps these files in memory
  only, like the list on that page: restarting Firefox, or an update or reload of the add-on,
  forgets them (Firefox updates the add-on as soon as an update is available), and so can a
  restart of Foxleash's background after its connection to the Foxleash program dropped. It
  keeps up to 50; past that, `upload_file` refuses every upload until Foxleash forgets them in
  one of these ways. A file whose removal started more than 5 seconds after its last write and
  succeeded at once, which is possible while a page saves files many times a second and
  Firefox's download list holds thousands of entries, is refused by `upload_file` only for its
  first 5 seconds.
- A download of your own is cancelled and its file removed when a tab of an agent's group began a
  load of exactly that address in the 10 minutes before, on a site that session may not act on,
  that got no answer from the network and showed no page: one still waiting, or one whose own
  download Foxleash already cancelled. Foxleash cannot tell which load a download came from, so
  such a load keeps refusing its address. A page can cause that for each address it loads so.
- A page in the agent's tabs that keeps more than 200 loads under way without an answer makes
  Foxleash cancel and remove every download that Foxleash did not start, in any tab, from every
  site that session may not act on, until 10 minutes after the last load over those 200, or 2
  seconds after its tab closed. Such a download is in no result.
- A Blob file of your own from a site is cancelled and removed while a tab of an agent's group
  shows a page of that site in any frame, for example a widget of that site embedded in the
  approved page, or showed one in the last 60 seconds, when the tab you built it in closed, or left
  that site, as it saved the file, more than 2 seconds after that page last loaded or changed its
  address. Such a file is then also listed, by its site, in the result of an action in that agent
  tab, or in the tab that opened it when it is a window.
- A page in the agent's tabs that shows pages of more than 200 sites within 60 seconds makes
  Foxleash cancel and remove every Blob file from every site that session may not act on, in any
  tab, unless a tab of your own, or of a session that may act on that site, shows a page of it,
  until 60 seconds after the last one over those 200, or 2 seconds after its tab closed. Such
  a file is in no result.
- A window that a page in those tabs opens is covered also when the tab that opened it closes at
  once, as a page may do with its own tab while the tab has shown only that page: Foxleash keeps
  the group of the last 200 tabs that closed, and of every tab that closed in the last 2 seconds.
  Not covered are a window opened from a tab whose group Foxleash never saw, which can happen only
  in the moment as it starts, or when it could not read the open tabs then, and a window that no
  tab's page opens, such as one a service worker opens when you click its notification.
- A window or tab you open from one of those tabs yourself, such as with Open Link in New Window,
  is covered too until it closes, so a file from a site the session may not act on is stopped
  there as well. Possibly not the first address it loads: Foxleash may hear of such a window only
  after that load began.
- Other tabs outside every agent's tab group are not covered: files load in them as before.
- While Foxleash's access to all websites is off, nothing is stopped on a site outside the ones
  Firefox gives it access to: what an open page loads by itself (its scripts, a timed refresh, a
  frame a scroll brings into view), your own loads, Firefox's restore of a tab it unloaded (after
  a restart, when you select it, or when Firefox selects it after another tab closes, also after
  the agent's `tab_close`), and a load already under way, or about to start, when you turned the
  access off. `hover` and `scroll` stay allowed: what they can set off, the page could set off by
  itself, while a click or Enter can follow a link or send a form with no script at all. Requests
  made in that time are missing from `read_network`'s log, also once the access is back.
- A page or frame from such a site that is not HTML, such as a PDF or an image opened as a page,
  is no longer shown in the group's tabs. Images and other parts that a page embeds are not
  affected, and neither is a PDF or another document in an `<object>` or `<embed>` element.
- In the tabs of a session you stopped, every load whose answer is not a web page is stopped,
  also from sites you approved.
- When a session ended, the tabs left in its group stay covered, judged by the sites you allow
  always and those you had allowed only for that session when it ended, until Firefox restarts or
  the extension is updated or reloaded. Foxleash keeps that for the last 200 sessions
  that ended with a site allowed only for them; an older one's tabs are judged by the sites you
  allowed always, also while its tab is still open. Moving a tab out of the group ends its
  coverage, unless another tab of the group opened it.
- A new tab or window that a page opened for such a file stays open, blank.
- Foxleash remembers in its storage the tab groups it made for agent sessions, up to 200, so after
  a Firefox restart, or an update or reload of the extension, the tabs left in such a group stay
  covered, judged by the sites you allowed always. So a file from a site you allowed
  only for that session no longer loads in those tabs, and a Blob file that site's page builds
  there is cancelled, unless a tab of your own, or of a session that may act on that site, shows
  it too. Limits:
  - In the moment after Firefox starts or the extension is updated or reloaded, before Foxleash
    has read that list, nothing is covered.
  - Windows opened from those tabs before the restart, update or reload are no longer covered, and
    the tabs of a session you stopped are judged by the sites you allowed always, as if you had
    not stopped it.
  - Once the list holds more than 200 groups, Foxleash forgets the oldest of those that have no
    tab, such as one you saved and closed, until 200 remain; such a group is not covered when you
    open it again. An agent can make that happen by opening and closing tabs. A group that still
    has a tab is never forgotten.
  - Groups made by a version of Foxleash before this one are not covered.
  - While Foxleash cannot read its storage, the tabs of a group from before are not covered.
- From the first agent session on, and also from the moment Foxleash sees a tab of a remembered
  group, after Firefox's start or an update or reload of the extension, Foxleash's blocking
  listener sees the answer to every page and frame load in every tab, until Firefox quits or the
  extension is updated or reloaded. It answers at once for a web page and for the
  two kinds of answer it lets through. For any other answer it first looks up the tab and the tabs
  that opened it, one after the other, and for a tab it covers reads your settings, before the
  answer goes on or is stopped. Measured, it adds a few milliseconds or less to a page load.
  When Foxleash adds this listener while it is still starting, Firefox can note it for Foxleash's
  next start; measured, it did so once, in Firefox 160 after a restart, and in none of the other
  cases tried. With that note, at the next start, such as Firefox's, page and frame loads in every
  tab wait until Foxleash has started, which it does when Firefox starts anyway; how long they
  wait, and whether the very first loads after Firefox starts wait too, was not measured. If
  Foxleash adds the listener again while starting, it checks the loads that waited in the tabs of
  a remembered group, though not in a window opened from them before then; if not, they go on
  unchecked and Firefox drops the note.
