# Foxleash

Let an AI agent on your computer, such as Claude Code, use your own Firefox for you.

The agent opens tabs and, on the sites you approve, reads pages, clicks, types, fills in
forms, takes screenshots and reads the console and network activity, in your normal Firefox
profile with your logins. Foxleash contains no AI model and does nothing on its own: its
Firefox extension works together with the Foxleash program, which you install separately
and which needs Node.js 24 or later, and with an AI agent, all on the same computer. It
works with any MCP client.

![Claude Code asks to use openstreetmap.org, one click in Firefox allows it, and the agent fills in OpenStreetMap's directions form and reads off the walking route](docs/demo.gif)

A real Claude Code session at its real speed, with pauses added for reading: the agent asks for a
site, one click in Firefox allows it, and the agent fills in a form and reads the result. The bar
above Firefox names the tools it calls.

**Status:** early releases (0.x): the tool names agents use may still change between versions.
Linux, macOS and Windows. macOS and Windows are less tested than Linux. If something does not
work there, please [open an issue](https://github.com/mattiasw/foxleash/issues); help with testing is welcome.

## How it differs

Many browser tools for agents start a browser of their own and drive it with browser automation.
Mozilla's [Firefox MCP](https://github.com/mozilla/firefox-mcp) and Microsoft's [Playwright
MCP](https://github.com/microsoft/playwright-mcp) work this way, and Mozilla's README advises
never to run it against your regular profile, because the agent can reach whatever that browser
can. Both have a tool that runs JavaScript in pages. Playwright MCP can also connect to your own
Chrome or Edge through an extension, and Anthropic's [Claude in
Chrome](https://code.claude.com/docs/en/chrome) works in your own Chrome, for Claude's own apps
on a paid plan.

Foxleash is built for your everyday Firefox, with your logins, and works with any MCP client:

- The agent acts on a site only after you allow it in Firefox. Nothing the agent sends can allow
  a site.
- No tool runs JavaScript that the agent writes, and Firefox is not put under remote control.
- Tabs on sites you have not allowed reach the agent as the site's address only, and a list of
  common financial and health sites is blocked by default.
- It is free software, and nothing leaves your computer except what your agent sends to its model
  provider.

## How it works

Foxleash has three parts:

- a **Firefox extension** that carries out the actions,
- a **native host** that Firefox starts and that the extension talks to,
- an **MCP server** that your AI agent starts and that talks to the native host.

Nothing leaves your computer except what your agent sends to its model provider: the page
content and browsing activity the agent asks for go from the extension to the local MCP
server, and from there to the agent.

## Requirements

- Linux, macOS or Windows
- Firefox 153 or later. On Linux, installed from Mozilla's package or tarball, as the Snap, or
  as the Flatpak from Flathub. The Snap and the Flatpak need a desktop that can start
  WebExtension backends, such as Ubuntu's, and the Flatpak needs
  [one setting first](#firefox-from-snap-or-flatpak).
- Node.js 24 or later
- An MCP client. The setup command registers Foxleash with Claude Code if it is installed.

## Install

```sh
npx foxleash setup
```

On Windows, type `npx.cmd` wherever this README says `npx` (`npx.cmd foxleash setup`):
PowerShell's default policy refuses `npx.ps1` ("running scripts is disabled on this system"), and
`npx.cmd` works in PowerShell and in Command Prompt.

If npx says `No versions available for foxleash`, see
[With an npm release-age limit](#with-an-npm-release-age-limit).

`npx foxleash setup` does four things:

1. It copies the Foxleash program to `~/.local/share/foxleash/` (on macOS
   `~/Library/Application Support/foxleash/`, on Windows `%LOCALAPPDATA%\foxleash\native host\`),
   where it stays when npm clears its cache.
2. It writes a small launcher script next to it and registers that with Firefox as the native
   host (`~/.mozilla/native-messaging-hosts/foxleash.json`, on macOS
   `~/Library/Application Support/Mozilla/NativeMessagingHosts/foxleash.json`; on Windows the
   manifest lies next to the program, and the registry key
   `HKCU\Software\Mozilla\NativeMessagingHosts\foxleash` names it).
3. It registers the MCP server with Claude Code (`claude mcp add -s user foxleash`).
4. It names the add-on's page on Firefox Add-ons, where you install the extension.

| Option | What it does |
|---|---|
| `npx foxleash setup --no-claude` | Skips step 3. |
| `npx foxleash setup --xpi <path>` | Opens a signed `.xpi` you already have in Firefox instead of step 4. |
| `npx foxleash setup --no-extension` | Skips step 4. |

When `claude` is not on your PATH, setup prints the command to run yourself; when `firefox` is
not, it prints the file to open in Firefox. For another MCP client, setup prints the stdio server
to register: the absolute path of `node` and of `~/.local/share/foxleash/foxleash.mjs` (on macOS
`~/Library/Application Support/foxleash/foxleash.mjs`, on Windows
`%LOCALAPPDATA%\foxleash\native host\foxleash.mjs`), then `mcp`. Use the absolute paths
setup prints, not `~`: MCP clients start the server without a shell, so nothing expands it.

Once the extension is installed, Firefox opens a Foxleash page that shows whether the program on
this computer is connected; the settings page shows the same. Both pages also say when the program
is too old for the add-on, or newer than it, and what to do.

Then check that every part is connected:

```sh
npx foxleash doctor
```

It lists the Foxleash host of every running Firefox and whether the extension has access to
all websites. Firefox lists that access as optional, but Foxleash needs it to open, read and act in
pages: it is the switch "Access your data for all websites" on Foxleash's Permissions tab in
about:addons.

- **Update:** `npx foxleash@latest setup`, then restart Firefox and your MCP client. Setup and
  doctor say when npx gave them an older release than the newest and print the command that gets
  it. With an npm release-age limit, see
  [With an npm release-age limit](#with-an-npm-release-age-limit).
- **Remove:** `npx foxleash uninstall`, then remove the extension in Firefox.

### With an npm release-age limit

With a release-age limit (`min-release-age` or `before` in your npm configuration), npx takes the
newest Foxleash release older than the limit, and fails with `No versions available for foxleash`
when there is none. To take the latest release anyway, override your setting right after `npx` in
a Foxleash command: `npx --min-release-age=0 foxleash@latest setup` for `min-release-age`, or
`npx --before=2099-01-01 foxleash@latest setup` for `before`. Use the one that matches your
setting: an npm older than 11.15 refuses or ignores the other.

Setup and doctor run from npm ask npm for the newest release and, when npx gave them an older
one, say so and print the override command for it. The commands they print name an exact
version, such as `npx foxleash@0.7.0 doctor`: when that version is younger than your limit, npx
fails with `No matching version found for foxleash@0.7.0` instead of running an older release,
and the same override right after `npx` runs it.

This is safe because the foxleash package has no dependencies, so only Foxleash skips your limit.
`min-release-age-exclude` in `.npmrc` does not help, because npx ignores it. With a
`min-release-age` of 14 days or less you can also wait: the release npx gives you always works
with the current add-on.

### From a checkout

```sh
git clone https://github.com/mattiasw/foxleash.git
cd foxleash
npm ci
npm run setup
```

This runs the program from the checkout instead of a copy, with the same options
(`npm run setup -- --no-claude`). Check with `npm run doctor`, update with
`git pull && npm ci && npm run setup`, and remove with `npm run teardown`.

To try changes to the add-on next to the installed one, run `npm run build:dev` and load
`apps/extension/dist-dev/manifest.json`, which shows as Foxleash (dev). Never load
`apps/extension/dist/`: that build has the installed add-on's id, and removing it deletes that
add-on's recipes and settings. See
[Loading a build next to the installed add-on](docs/development.md#loading-a-build-next-to-the-installed-add-on).

### Firefox from Snap or Flatpak

Both builds ask your desktop to start the Foxleash program for them. Ubuntu adds this to its
desktop portal; on a system without it, neither build can start the program.

If Firefox does not offer to add Foxleash from a `.xpi` you gave setup, copy the file to your
Downloads folder, open `about:addons` in Firefox, click the gear button, choose "Install Add-on
From File" and pick the file.

**Snap:** while the add-on installs, your desktop asks once "Allow Firefox to start WebExtension
backend?". Click Allow.

**Flatpak:** `npx foxleash setup` is still needed, because your desktop reads the file it
writes. Then give Firefox one setting:

1. In the Flatpak Firefox, type `about:config` in the address bar and press Enter.
2. If Firefox shows "Proceed with Caution", click "Accept the Risk and Continue".
3. In the search box at the top, type `widget.use-xdg-desktop-portal.native-messaging`. If two
   settings show, use the one whose name ends in `native-messaging`, not
   `native-messaging-proxy`.
4. Click the pencil button at the end of its row, replace `0` with `2`, and press Enter.
5. Your desktop asks "Allow Mozilla Firefox to start WebExtension backend?". Click Allow. "Don't
   allow" is selected, so pressing Enter refuses.
6. The Foxleash page shows the program as connected by itself, and `npx foxleash doctor` passes.

The Flatpak Firefox keeps its own settings folder, so it does not see the file setup writes. With
this setting it asks your desktop to start the program outside the Flatpak, and the value 2 makes
it do that only when it runs in Flatpak or Snap.

## Use

Ask your agent to do something in the browser, for example:

> Open the issue list of my project on GitHub and summarize the ones labeled bug.

### Approving sites

Before the agent opens a page on a site you have not approved, Foxleash asks you in that tab
whether to allow it: this session, always, or not at all. The agent's call waits up to 30
seconds for your answer. When it returns first, so the agent can tell you where the question is,
the agent's next call waits up to 10 minutes, and the agent continues on its own once you answer.
After three refused or closed prompts, a session stops asking. Allowing a site's http address on
the standard port also allows its https address, the secure version of the same site, and the
question says so.

Tick "Only let the agent read this site: no clicks, typing, forms or uploads" on the question to
allow a site for reading only: the agent can read its pages but not click, type, fill in forms or
upload files there. See [Read-only sites](docs/security.md#read-only-sites).

At the start of a task, the agent can also ask you on one page to allow the sites the task
needs, for that session only; each site the page asks about has a Read only box. The agent can
also ask there to act, for that session, on a site you allowed for reading only. After three
such pages or recipe pages that you discarded, refused or closed, Foxleash opens no more in that
session.

While Firefox withholds Foxleash's access to all websites, these pages, and the one that asks you
to allow a recipe's sites, say so above their answers, with a button that asks Firefox for it.

### The agent's tabs

Each agent session's tabs open in an orange tab group titled Foxleash, and Foxleash acts only on
tabs in that group, including tabs you move into it and tabs that a page in the group opens.
When the session ends, Foxleash closes its group if the group holds only blank tabs, so pages
you may still be reading stay open. Subagents started from one agent session share its tab
group and the sites you approved for it.

The Foxleash button in the toolbar shows ON on the tabs an agent session can use, RO instead on
such a tab whose site the session may only read, and ! on tabs outside an agent session's group
when the program is too old for the add-on or newer than it; clicking it opens Foxleash's
settings.

### Settings

The extension's settings page, in the Firefox add-ons manager, has:

- the state of the Foxleash program on this computer: connected, not found, with the command
  that installs it, or too old for the add-on or newer than it, with what to do,
- a warning while Firefox withholds Foxleash's access to all websites, with a button that asks
  Firefox for it,
- the sites you allowed always, each with a Revoke button and a button that switches it between
  read only and acting, and marked "read only" when you allowed it for reading only,
- each running agent session, numbered in the order it started, with a Stop this session
  button, and the sites you allowed (for reading only, when you ticked the box) or refused for it
  and the prompts you closed without an answer, each with a Forget button, which makes Foxleash
  ask again (Foxleash keeps these answers only in memory until the session ends), each allowed
  site also with a button that switches it between read only and acting for that session, and a
  link to that session's activity,
- the blocklist, one domain per line,
- your recipes, which you write, edit and delete there,
- the setting "Open each agent session in its own window", off by default. When it is on, a
  session's tabs open in a new window beside yours, so the tab selected in your window stays as
  it is,
- the setting "Show a desktop notification when a question's window stays behind other windows",
  off until you turn it on, when Firefox asks you to confirm. The notification names no site,
- the setting "Ask me in Firefox before the agent uploads files", off by default. When it is on,
  each upload waits until you click Upload on a page in a new tab of the agent's tab group,
  which shows the site, the agent's tab and each file's name and size,
- a link to the activity log, a page that lists what each agent session did, newest first:
  each tool call with its tab and that tab's address without its query, whether it was done,
  refused or failed, and your answers to its questions. It does not record what was typed or
  filled in, though a page can repeat that in the name of an element the agent acted on or in
  its own address, which the log keeps. It stays in Firefox's memory until Firefox quits, and
  you can save it as a file or clear it,
- the setting "Keep a log of what agent sessions do", on by default. Turning it off stops the
  activity log and clears it.

### Recipes

A recipe is a task's steps written down with the sites it uses, kept in Firefox on this
computer. You write one in the settings page, or the agent proposes one, which you read, edit
and save in Firefox. Later agent sessions read a saved recipe as your instructions, so read it
before you save it.

An agent can read your saved recipes and ask you to allow a recipe's sites for its session in
one click. To start a saved recipe from Claude Code, run `/mcp__foxleash__run_recipe <name>`; a
part of the name that only one recipe has is enough.

### What the agent can do

| Tools | What the agent does with them |
|---|---|
| `tabs_list`, `tab_open`, `tab_select`, `tab_close`, `navigate`, `resize_window` | Lists, opens, selects and closes the tabs in its group, loads and reloads pages in them, goes back and forward, and resizes the window. |
| `read_page`, `get_page_text` | Reads a page as a tree of its elements, each with a reference the other tools act on, or as text. |
| `screenshot` | Takes a PNG of what a tab shows or of one element, and can save it in the agent's working folder. |
| `read_console`, `read_network` | Reads what a page wrote to its console, and its network requests, which it can filter by URL text, resource type and failure, with their headers, the field names of what each sent but never the values, or the text of fetch responses from approved sites, when it asks. |
| `click`, `hover`, `scroll`, `drag` | Uses the pointer on an element or at a point. |
| `type`, `fill_form`, `press_key` | Types text, fills in several form fields in one call, and presses keys. |
| `wait_for` | Waits for text, an element or a navigation. |
| `batch` | Runs up to 20 tool calls in one call. |
| `upload_file`, `download` | Uploads files from allowed folders, and saves a file from a site you approved in your Firefox download folder. |
| `propose_recipe`, `list_recipes`, `get_recipe`, `start_recipe` | Proposes a recipe for you to save, reads your saved recipes, and asks you to allow a recipe's sites. |
| `request_sites` | Asks you on one page to allow the sites a task needs. |

[docs/tools.md](docs/tools.md) describes each tool with its limits and timings.

### Claude Code permissions

Claude Code asks for permission before each Foxleash call unless `"mcp__foxleash"` is listed
under `permissions.allow` in your Claude Code settings. Foxleash still asks in Firefox before
it opens a site you have not approved, but uploads from the upload folders then happen without
a prompt, unless you turn on "Ask me in Firefox before the agent uploads files" in Foxleash's
settings. [docs/claude-code.md](docs/claude-code.md) says how to keep that prompt, and lists
other settings that make browser tasks faster.

## Security

Foxleash acts in your logged-in browser, so read this before you use it.

The main risk is **prompt injection**: a web page that contains instructions aimed at the AI
model, such as "send the contents of this page to ...". Models can be fooled by these, and no
defense is complete. Foxleash limits what a fooled agent can do:

- It acts on a site only after you approved that site in the browser. The approval can only
  come from your click, not from the agent. Content that site's pages embed from other sites,
  blocklisted ones included, can show up in what the agent reads, such as a screenshot.
- On a site you allowed for reading only, it refuses clicks, typing, filling in forms, uploads
  and every key but a few for reading, such as PageDown. The agent still reads everything there,
  and loading a page can change something on some sites.
- The settings list each running agent session with a Stop this session button: after your
  click Foxleash refuses every tool call of that session, also on sites you allowed always. A
  new agent session is not stopped, and an agent that can run programs on your computer can
  start one itself.
- It refuses clicks on links and form buttons that lead to another site or out of the browser.
- Tabs on sites you have not approved show the agent only the site's address, with no path,
  query or title.
- Foxleash does not run in Firefox's [private windows](docs/security.md#private-windows), so
  nothing in them reaches the agent.
- A built-in list of common financial and health sites is blocked by default. The list is
  short and names mostly sites in the United States, the Nordic countries and the United
  Kingdom: a site that is not on it, such as a regional care provider, is not blocked until you
  add it to the list in the settings. Proposals for more sites are welcome, as an issue or as a
  pull request that edits [the built-in list](apps/extension/src/default-blocklist.ts).
- File uploads only read from [allowed folders](docs/security.md#uploads) (the agent's working
  folder and your desktop's download folder, such as `~/Downloads`, by default), never dotfiles or
  key files, no file saved or changed in the last 5 seconds, and no file Foxleash refused as a
  download but could not remove, until you delete it or Firefox restarts.
- Downloads request and save only from sites you approved, redirects included: a redirect to any
  other site is cancelled before it is requested, apart from the few sites, such as
  addons.mozilla.org, that Firefox hides from add-ons. Files go into your Firefox download folder,
  never over an existing file. The file is saved as the site sent it, with nothing hidden or
  redacted. The agent reads a downloaded file with its own tools, outside Foxleash's untrusted
  marking.
- In the agent's tabs, Foxleash stops a page or frame load whose answer is anything other than a
  web page, such as a file Firefox would save, and comes from a site you have not approved or
  that is on the blocklist, so a page on an approved site cannot get such a file saved into
  your download folder. When that site's service worker answers, or a page of that site builds a
  file itself as a Blob while no tab of your own shows that site, Foxleash cancels the download
  and removes its file right after Firefox starts it, but does not stop an answer Firefox shows
  instead, such as a PDF. A Foxleash page in a tab of its own then names each such file, its site,
  the agent's tab and why, and what you can do to get the file. This has
  [limits](docs/security.md#files-a-page-loads-in-the-agents-tabs).
- A recipe is saved, and a recipe's or a task's sites are allowed, only by your click on a
  Foxleash page in Firefox. Sites allowed this way are allowed for the session only.
- Text results and screenshots hide the values of password fields, of one-time code and card
  number fields that the page marks as such for autofill, and of text fields that Firefox
  filled in from your saved logins, addresses or cards, until you edit them, and a click or
  Enter by the agent that would send them in a page's address, with a form sent with GET, is
  refused. This has [exceptions](docs/security.md#protected-fields).
- Tool results mark page content as untrusted, and the agent is told not to follow
  instructions found in pages.

Ways that still reach a site you have not approved without asking include: going back or forward in
a tab's history; a page on an approved site that redirects or, with its own scripts, sends the tab
to another site; and a page on an approved site that loads an address on another site that the agent
gave it, for example as an image. In the first two, the agent then sees only that site's address,
and Foxleash stops the load when that site answers with anything other than a web page; the request
still reaches that site. When an address the agent opens answers with a redirect to another site,
Firefox sends that site all your cookies for it, including those that a link from another site
would not carry, unless that site is on the blocklist: Foxleash then cancels that step before it
is sent.
Asking before opening a site you have not approved and refusing clicks that lead to another site
cover where the tab goes: they make it harder to send what the agent read to another site, not
impossible.

[docs/security.md](docs/security.md) describes each safeguard in full, with its exceptions.

Your agent's own permission settings still apply on top of this, but do not rely on them
alone: many people run agents with prompts turned off.

An agent that can run programs on your computer, for example through a shell tool with its
prompts turned off, can also connect to Foxleash's native host itself. It then gets a new
session that can use every site you allowed always, and the upload rules, the saved screenshots
folder and the untrusted marking do not apply to it. Site approval, the blocklist, the hiding of
other sites' tabs, protected fields, the click refusals and the download rules still hold for
what it sends through Foxleash; [docs/security.md](docs/security.md#the-risk) says where they
end and how to cut such an agent off.

Avoid using Foxleash on sites where a mistake is costly (banking, health records, admin
panels with destructive actions), and stay nearby while it works.

## Limits

Firefox gives extensions no way to produce real user input, so all clicks and keystrokes
are simulated. Some things therefore do not work:

- actions that need a real user gesture: opening pop-up windows and new tabs (unless you
  allow pop-ups for the site), writing to the clipboard, entering fullscreen, opening a file
  picker (when the agent names a button that would open one, `upload_file` clicks it and gives
  the files to the page instead),
- sites that ignore simulated events.

The agent is told about these limits and asks you to take such steps yourself.

Foxleash does not run in Firefox's private windows (the add-ons manager shows it as not allowed
there): the agent's tabs open in normal windows, and with Firefox set to never remember history
every window is private, so Foxleash does not work. See
[docs/security.md](docs/security.md#private-windows) for the details.

On Windows, the Foxleash program and the agent must run in Windows itself, not in WSL: a
program in WSL cannot reach the native host's connection. Windows on ARM and Firefox from the
Microsoft Store may work but are untested.

## The name

The agent works in your Firefox on a leash that you hold. A leash is also an old collective
noun for foxes: a leash of foxes.

## More documentation

- [docs/tools.md](docs/tools.md): each tool, with its limits and timings
- [docs/security.md](docs/security.md): each safeguard in full, with its exceptions
- [docs/claude-code.md](docs/claude-code.md): Claude Code settings that make browser tasks
  faster
- [docs/development.md](docs/development.md): building, testing and running a development copy
- [AGENTS.md](AGENTS.md): the project's conventions
- [docs/adr/](docs/adr/): architecture decisions
- [CONTRIBUTING.md](CONTRIBUTING.md): how to contribute
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md): what is expected of everyone taking part
- [SECURITY.md](SECURITY.md): how to report a vulnerability privately

## License

Foxleash is free software under the GNU General Public License, version 3 or later
(GPL-3.0-or-later). See [LICENSE](LICENSE).
