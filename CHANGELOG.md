# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- An agent now gets the error code of a refusal or failure, such as `site_read_only` or
  `no_effect`, which the tool descriptions tell it how to handle.

## [0.10.0] - 2026-12-04

### Added

- An activity log page lists what each agent session did, newest first and as it happens: each
  tool call with its tab, that tab's address without its query and whether it was done, refused or
  failed, and when sessions started, stopped and ended and how you answered their questions. It
  does not record what was typed or filled in, though a page can repeat that in the name of an
  element the agent acted on or in its own address, which the log keeps. It stays in Firefox's
  memory until Firefox quits. Open it from the settings page, or from a running session there to
  see only that session; save it as a JSON file or clear it there. The new setting "Keep a log of
  what agent sessions do" turns it off.
- The setting "Ask me in Firefox before the agent uploads files", off by default, makes each
  upload wait for your answer on a page that opens in a new tab of the agent's tab group. It shows
  the site, the agent's tab and each file's name and size, and the files reach the page only after
  you click Upload there. Don't upload, or closing the page, refuses the upload.
- The question whether to allow a site has a box, "Only let the agent read this site: no clicks,
  typing, forms or uploads". With it ticked, the agent can read the site's pages but cannot click,
  type, fill in forms or upload files there. The settings page shows which sites you allowed for
  reading only. The page that asks you to allow a recipe's sites, or the sites a task needs, has a
  Read only box for each site it asks about, and the agent learns which sites you allowed for
  reading only. On the settings page, a button on each allowed site, in the list of sites allowed
  always and under each running session, switches it between reading only and acting. The agent
  can also ask, on the page for a task's sites, to act on a site you allowed for reading only, for
  that session; ticking Read only there keeps it read only. It can also ask for some of the sites
  on that page to start with their Read only box ticked, and you can untick them before you allow.
  The Foxleash button in the toolbar shows RO instead of ON on the agent's tabs on a site it may
  only read.

## [0.9.1] - 2026-12-02

### Fixed

- On Windows, a file Foxleash had to remove, because a page in the agent's tabs saved it from a
  site the agent may not use, could stay in the download folder without being listed when Firefox
  could not delete it at once. Foxleash now tries again 1 and 4 seconds later, and lists a file it
  still could not remove on the page "Downloads Foxleash removed", so you can delete it.

### Security

- `upload_file` refuses a file Foxleash had to remove from the download folder but could not,
  until you delete it or Firefox restarts, instead of only for its first 5 seconds. A Foxleash
  program older than the extension can no longer upload files until you update it.

## [0.9.0] - 2026-12-01

### Added

- A Foxleash build loaded as a temporary add-on under the installed add-on's id, for example from
  about:debugging, now warns on its welcome and settings pages that removing it deletes the
  installed Foxleash's recipes and settings and turns off its access to all websites, and points
  to the dev build to load instead. It opens its welcome page by itself when loaded.
- Foxleash runs on macOS and Windows: `npx foxleash setup` installs the program there
  (`npx.cmd foxleash setup` on Windows). macOS and Windows are less tested than Linux. The add-on's
  welcome and settings pages show the step for Firefox from Flatpak only on Linux.
- Foxleash can show a desktop notification when its question about sites (whether to allow a
  site, a recipe's sites or the sites an agent asks for) stays in a window behind other windows.
  Turn it on in Foxleash's settings, where Firefox asks you to confirm. The notification names no
  site, and clicking it brings the question to the front.

### Changed

- When the launcher stops at once because the shell cannot start the program it runs (exit code
  126), `foxleash doctor` now names that program, as it already did when the shell could not find
  it (exit code 127).
- The page asking you to allow a recipe's sites or the sites an agent asked for no longer stays
  behind as an extra tab once you answer it: the agent's next page opens in its tab.
- When the agent's call returned before you answered a question in Firefox, the agent's next call
  about it now waits for your answer for up to 10 minutes, so after you answer, the agent
  continues on its own without being told.
- Allowing a site's http address on the standard port now also allows its https address, the
  secure version of the same site, with the same answer, so a page that moves from http to https
  no longer asks again. The question names both addresses, and an answer to always allow stores
  both, each revoked on its own in the settings. Allowing an https address still never allows its
  http address.

### Fixed

- When a page the agent opens on a site you allowed redirects to a site you have not allowed, the
  agent is now told that the page moved to a site that needs your answer, instead of only seeing
  that site's address.

## [0.8.0] - 2026-11-30

### Added

- When Foxleash cancels a download and removes its file because of a page in an agent's tabs, it
  opens a page that names the file, its site, the agent's tab and why, and says what you can do to
  get the file. The agent does not see this page.
- `npm run build:dev` builds Foxleash (dev) under its own add-on id, which a setup from a checkout
  lets reach the native host, so removing a build loaded as a temporary add-on next to the
  installed Foxleash no longer deletes the installed add-on's recipes, settings and all-websites
  permission.

### Changed

- An action's result now also names, in `refusedFiles`, the site of a file a page built itself
  that Foxleash removed because the tab showed that site in the last minute, also when the tab has
  since moved on to another site.

### Fixed

- An action's `refusedFiles` no longer leaves out a site when many files of another site were
  stopped after it.
- `type` no longer reports a text field as typed when the page changed what was typed, such as
  by repeating it: the call fails and says to read the page. Newlines typed into a single-line
  field now always become spaces, except at the end, where they are left out, as Firefox does by
  default.
- A file a page builds itself, such as with an export button, is no longer removed from your
  download folder while an agent's tab shows that site, as long as a tab of your own shows it too.
  Nor is a file built by a page with no origin of its own, such as a sandboxed frame or a page
  opened from a file on your computer.
- Under an npm release-age limit, `npx foxleash setup` and `npx foxleash doctor` no longer run an
  older release without a word: they say when a newer release exists and print the command that
  gets it, and the commands doctor and setup print name an exact version.

## [0.7.0] - 2026-11-26

### Added

- `upload_file` with a button or link that opens a file picker, such as Gmail's Attach files,
  clicks it and gives the files to the page, instead of a file picker that never opens.
- While Firefox's optional "Access your data for all websites" is off for Foxleash, the settings
  page says so, with a button that asks Firefox to turn it on, and the steps to turn it on in the
  add-ons manager. So do the question whether to allow a site and the page where the agent asks
  you to allow the sites of a task or a recipe, above their answer buttons.

### Changed

- The add-on is installed from its page on Firefox Add-ons, and Firefox keeps it up to date.
- The npm package is built and published by GitHub Actions, with npm provenance that links each
  version to the commit and the workflow that built it.
- When the agent's call returns before you answered a question, the agent can now tell you which
  window the question is in and the title of its tab, instead of a tab number Firefox does not
  show. After you answer a site question late, the agent's next try loads the page in the
  question's tab instead of opening another one.
- After a release that changes how the add-on and the program talk, the add-on keeps working with
  the program of the newest release npm has served for 14 days and every release after it, so an
  npm release-age limit of up to 14 days no longer leaves the add-on refusing the program. The
  README says what to run when npx says "No versions available for foxleash".
- A `foxleash probe` report no longer names the browser: the add-on no longer sends Firefox's user
  agent string to the Foxleash program.

### Fixed

- `upload_file` now drops files where a page shows a drop area once a drag starts, as Gmail's
  compose window does, so they reach it, and a drop the page does not take is reported as refused
  instead of as dropped.
- `upload_file` no longer reports a drop as plainly taken when only the page as a whole cancelled
  it, as many pages do so Firefox does not open dropped files: the result says so, and to check the
  page.
- When Firefox's optional "Access your data for all websites" is off for Foxleash, the tools that
  read or act in a page, all but `read_network`, now say that Firefox withholds the site's access
  and how to turn it on, instead of saying Foxleash could not get into the page, and `wait_for`
  stops at once instead of waiting out its timeout.
- Suggestion lists that open when their field gets focus, such as the trip search on sl.se, now
  open when the agent types while its tab is not in front.
- While the agent's tab is not in front, pages now also notice focus that moves into a dialog
  that opens, back to the button after Escape closes a dialog or popover, on to the field inside
  an element that passes focus on, and into or out of an editor frame.

### Security

- `read_network` now hides, as a best effort, credential-like values in request addresses,
  redirect targets and address headers (such as a session token a web app puts in `?authtoken=`,
  an `access_token` in a redirect, or a JWT), showing the parameter name with `[redacted]`.
- While Firefox's optional "Access your data for all websites" is off for Foxleash, the agent can
  no longer open or load pages in its tabs or click, drag, type, press keys, fill forms or upload
  files in them, and `read_network` says it cannot see the requests instead of listing none. Firefox then hides other sites' answers from Foxleash, so
  a page could get a file from a site you have not approved saved into your download folder.

## [0.6.0] - 2026-11-21

### Added

- On a desktop that can start WebExtension backends, such as Ubuntu's, Firefox from Flatpak can
  start the Foxleash program after one `about:config` setting, and the README, the first-run and
  settings pages and `npm run doctor` say how. Firefox from Snap works there too: your desktop
  asks once whether Firefox may start the program.
- Foxleash is free software under the GNU General Public License, version 3 or later.
  `SECURITY.md` says how to report a vulnerability privately, `CONTRIBUTING.md` how to
  contribute and `CODE_OF_CONDUCT.md` what is expected of everyone taking part.
- Install the Foxleash program with `npx foxleash setup`, without cloning the repository. On a
  Node.js older than 24, setup and every other foxleash command stop and say which version they
  need, instead of installing a program that cannot start.
- Setup prints the command for MCP clients other than Claude Code to register.
- `doctor`, the program's log and the add-on's log say when the program and the add-on differ in
  version, and which one to update.

### Changed

- The settings page says that the built-in blocklist is short and names mostly sites in the
  United States, the Nordic countries and the United Kingdom: a site that is not on it is not
  blocked until you add it.
- A `batch` that reads a page with `read_page` and `role` alone right after a `read_page` with
  `find` on the same tab now reads the page once for both, as it already did with the role
  first, so it answers faster.
- Foxleash no longer runs in Firefox's private windows, even when its Run in Private Windows
  setting was Allow, and updating turns that setting off. Before, an agent could open its tabs
  there, a site allowed always from a private window stayed allowed after the window closed, and
  its downloads showed in the normal windows' download list. A site allowed always from a private
  window before the update stays allowed: revoke it on the settings page if you do not want that.
- `upload_file` refuses a file saved or changed in the last 5 seconds, saying to try again in a
  few seconds. A file the agent or the `download` tool saved a moment ago, also in the same
  `batch`, can be uploaded once those seconds have passed.
- Setup run with `npx foxleash setup` installs the program into `~/.local/share/foxleash/`, so
  it keeps working when npm clears its cache.
- Setup no longer downloads the add-on and no longer needs the GitHub CLI: it names the add-on's
  page on Firefox Add-ons. `--xpi <path>` still opens a signed `.xpi` you have.
- The command that updates the program is now `npx foxleash@latest setup`.
- The `install` command is now called `setup`; `install` still works.
- `doctor` says when the launcher cannot find the Node.js it runs, for example after Node.js was
  removed or upgraded.
- When the add-on needs an update, the settings and first-run pages say to check for updates in
  `about:addons` and link to the add-on's page, instead of naming a command.
- In a tab being recorded, a fetch or XMLHttpRequest response from an approved site that fails
  while it arrives, such as one the connection cuts short, reaches the page as complete, without
  the error Firefox would otherwise report; in 0.5.0 that held only for small text responses.
  `read_network` shows the request's error.

### Removed

- Support for Firefox 142 to 152, which Mozilla no longer updates. Foxleash now requires
  Firefox 153 or later, the current Firefox ESR. On Firefox 142 to 151 screenshots did not
  work. Firefox 142 to 152 cannot install this or a later version of the add-on and keeps
  Foxleash 0.5.0: update Firefox before you update Foxleash.

### Fixed

- The browser now says that a Foxleash program of version 0.4.0 or 0.4.1 is too old for the
  add-on, instead of showing it as connected while it refuses every tool call.
- In a tab being recorded, a page's fetch and XMLHttpRequest requests could get a large response
  with parts out of order or missing. Every response now reaches the page in order, with every
  byte that arrives.
- The Foxleash button no longer shows ON on the tabs of an agent session that has ended. An agent
  session whose Foxleash program stopped or crashed without ending it no longer shows ON on its
  tabs or stays listed as running in the settings.
- A page that sets a very long title or address no longer makes `tabs_list` fail while its tab
  is open, or `tab_open` report a failure for a tab it opened. Foxleash now cuts a tab's title to
  500 characters and its address to 2,000, each ending with `…` when cut.
- Pages loaded in the tabs of an agent session that has ended are no longer recorded, also on
  sites you allowed always, and a tool call still running when its session ended no longer acts
  in the browser: no clicks, typing, uploads or form submits, no new tab or window, no selected
  tab, no page loaded, no download saved, no window resized or tab closed, and no window with a
  Foxleash prompt brought to the front or asking for your attention.
- The add-on listing and the docs said that a download's request carries your cookies as
  following the link would. They now say that it carries all your cookies for the site, as a
  request from that site's own page would, and that when an address the agent opens or
  downloads answers with a redirect to another site, Firefox sends that site all your cookies
  for it, including those that a link from another site would not carry.
- A long recipe name without spaces no longer runs off the page where you update a recipe, the
  page that runs one, or the settings page, in its recipe editor heading and its status lines.
- On the settings page, a click is no longer lost when a list on the page changes while the mouse
  button is down, such as when an agent session ends or a recipe is saved in another tab.
- `tab_open` and `navigate` to an address now answer about 2 seconds after the page asks you to
  sign in with Firefox's own sign-in dialog, instead of failing after 30 seconds, when `tab_open`
  also closed the tab; the tab now stays open with the dialog. The add-on listing and the docs now
  say that Firefox itself may select a tab to show such a dialog, or to ask whether you want to
  leave a page, while Foxleash is asking you something, and that a page may select a tab it opens.
- `download` now works on approved `http://` sites that are not on this computer, such as a
  development server on your network, a router or an intranet tool. Firefox sent its request to
  `https://` instead, which is another site, so the download failed and nothing was saved.
- A page that sends very large requests no longer keeps Foxleash busy for minutes, with the
  agent's tool calls waiting behind them, and a page in a tab outside the agent's tab group can no
  longer make Firefox's add-on process, which all add-ons share, grow by gigabytes while an agent
  session runs. Foxleash now asks Firefox for what requests send only in an agent's tabs while its
  session runs. There it reads it only while it has time to spare, and `read_network` shows
  `other` for the rest.
- `resize_window` could report the window's size from before the resize, seen on Wayland when
  making a large window smaller. It now waits up to a second for the window to take its new size
  and reports that.
- `read_network` showed a urlencoded form body of 1 MiB or more as a form with no fields, as if
  the form had sent nothing. It now shows it as `other`, since Firefox gives Foxleash none of its
  fields. An empty form body now shows as `other` too.
- When Foxleash asks you something in a Firefox window that is not in front, for example because
  your desktop kept it behind your other windows, the agent now hears so after about 2 seconds
  instead of 30 and can tell you where to answer.
- On a desktop whose download folder is not `~/Downloads`, such as one in another language,
  `upload_file` now reads from that download folder, where Firefox saves downloads, instead of
  from `~/Downloads`, so a file the `download` tool saved can be uploaded.
- `navigate` or `tab_open` could wait 30 seconds and fail as a timeout, instead of failing at
  once, when the address was answered with a file by the service worker of a site the agent may
  not act on and another tab had loaded the same address a moment before. Nothing was saved
  either way.
- `read_network` no longer gives a response's body before the response has ended, nor the part
  of a response that failed while it arrived, such as one the connection cut short; such a
  request has its error and no body.

### Security

- `upload_file` now refuses a PGP secret key that gpg exported without armour, as
  `gpg --export-secret-keys` writes it by default, and files named like a PGP secret keyring
  (`secring.gpg`). Once the add-on has updated, it refuses uploads from an older Foxleash
  program, whose check misses such keys, until you update the program.
- The input probe, which `foxleash probe` and any other program that talks to Foxleash's native
  host directly can run, no longer types into a text field Firefox filled in from your saved
  logins, addresses or cards. Typing there ended the field's protection, so the agent could read
  its value.
- The prompt that asks whether to allow a site now wraps a long site onto more lines, so the whole
  site it asks about is visible, and `tab_open` and `navigate` refuse, before asking, an address
  whose host is not a domain name or an IP address, such as one with parentheses or commas, or is
  longer than 253 characters.
- `propose_recipe` and the recipe editor on the settings page now refuse a site whose host is not
  a domain name or an IP address, such as one with parentheses or commas, as `request_sites`
  does, and `start_recipe` refuses a saved recipe that lists such a site, without opening a page,
  until you remove the site from it on the settings page.
- A click or Enter by the agent no longer sends a form with GET that holds a password or another
  field whose value Foxleash hides, such as a sign-in form without a script that Firefox filled
  in: GET puts the form's values in the page's address, which the agent sees. Foxleash now
  refuses the action, and the agent asks you to send the form.
- A page on a site you approved can no longer get Firefox to save a file from a site you have not
  approved or have blocked into your download folder, from where `upload_file` could hand it to
  that page. In the tabs of an agent's tab group, and in a window or tab opened from them by a
  page or by you, until it closes, Foxleash now stops a page or frame load whose answer comes
  from such a site and is anything other than a web page; the agent's action says that the file
  was stopped, and `tab_open` and `navigate` fail at once saying that the site must be approved
  first. The tabs left in the group when its session ends stay covered, judged by the sites you
  allowed always and those you had allowed only for that session, and after Firefox restarts or
  Foxleash is updated, by the sites you allowed always alone. When such a site's own service
  worker gives the answer, Foxleash cancels the download and removes its file right after Firefox
  starts it, and `upload_file` refuses a file saved in the last 5 seconds meanwhile. That also cancels a download
  of your own of exactly the address of such a load begun in the agent's tabs in the 10 minutes
  before, and, while a page there keeps more than 200 loads waiting, every download from a site
  that session may not act on. Still saved are a download Firefox saves under another address than the load's, one
  whose load the worker held for more than 10 minutes, and a file Foxleash could not remove. The
  request still reaches that site. When a page of such a site in the agent's tabs builds a file
  itself as a Blob, Foxleash cancels that download and removes its file after the fact too, which
  can also cancel a Blob file of your own from a site that the agent's tabs show, or showed in the
  last minute. An answer of such a worker that Firefox shows rather than saves, such as a PDF, is
  still shown, and still saved are a `data:` file that a page of such a site builds itself, such a
  page itself when it saves its own address as a file, and a file that loads in the moment after
  Firefox starts or Foxleash is updated, in a window opened from such a tab before that, or in a
  group made by an earlier version of Foxleash.
- The buttons of a question Foxleash asks you (whether to allow a site, to save or run a recipe,
  or to allow the sites a task needs) now wait a full second again after its window changes size,
  so a click aimed at where a button was cannot answer another button that moved there, and an
  agent can no longer resize the window while Foxleash is asking you something for it.
- Screenshots now hide the text of every drop-down, so they no longer show the option Firefox
  shows in one, such as a country or a card's expiry month, while you highlight a saved address or
  card in Firefox's menu. The agent still gets a drop-down's option when it reads the page as
  text, except in frames.
- `download` now cancels a redirect to a site the session may not act on, or one on the
  blocklist, before Firefox requests it, so that site gets no request and none of your cookies; a
  download whose redirects pass through such a site, also on the way back to an approved one, now
  fails. `download` also refuses while Foxleash lacks access to all websites.
- When the agent opens, reloads, or goes back or forward to an address that answers with a
  redirect to a site on the blocklist, Foxleash now stops that redirect before Firefox sends it, so
  the blocked site gets no request and none of your cookies, and the agent's call fails saying the
  site is on the blocklist. Such a redirect in any load of that tab in the 5 minutes after the
  call is stopped too, whoever starts the load. When Firefox then sends a later load of that page
  straight to the blocked site, Foxleash stops that too: when the agent reloads the tab or goes
  back or forward onto the page, with the call failing the same way, and in those 5 minutes
  whoever starts the load. A redirect to a site you have only not approved still loads, as before.

## [0.5.0] - 2026-11-17

### Added

- `read_network` can return only the requests of given resource types, such as scripts or fetch
  requests (`types`), and only the requests that failed, with status 400 or above or an error
  such as a refused connection (`failed`).
- `read_network` can show what each request sent as field names, the kind of each value and
  whether each is filled, never the values (`body`), for example to check that a form's field was
  in a POST.
- `read_network` can return the text of the responses to a page's fetch and XMLHttpRequest
  requests (`responseBody`), captured as they arrived, so the agent can read what a form's POST
  got back without sending it again. Only from sites you approved that are not on the blocklist,
  text only, capped, with sign-in tokens redacted as a best effort. The extension now asks Firefox
  for the `webRequestBlocking` and `webRequestFilterResponse` permissions; it passes every byte of
  a response on to the page unchanged and never blocks or changes a request.
- `read_page` can return the lines of one role without a text to find (`role` alone), such as a
  page's frames, headings or images, with how many there are. A `find` that is a role name and
  matches nothing now says that `find` does not search role words and points to `role`.
- When you install the extension, Firefox opens a Foxleash page that shows the command that
  installs the Foxleash program and whether the program is connected, and updates by itself once
  it is. The settings page shows the same in a new first section.
- The settings page lists each running agent session, numbered in the order it started, with a
  Stop this session button. After your click Foxleash refuses every tool call of that session,
  also on sites you allowed always, asks you nothing more for it and closes the question it had
  open. Its tabs stay open.
- The browser says when the Foxleash program on your computer is too old for the add-on, or
  newer than it, and what to do: on the settings page and the first-run page, and with ! on the
  Foxleash button in the toolbar.

### Changed

- The README is shorter. What each tool does in detail moved to `docs/tools.md`, the safeguards
  in full to `docs/security.md`, and the Claude Code settings that make browser tasks faster to
  `docs/claude-code.md`.
- `read_network` leaves out request and response headers unless the agent asks for them
  (`headers`), so a read is much shorter.
- `read_console` and `read_network` record a page that was already open from the moment you
  approve its site or move its tab into the agent's group, without loading it again, so a form
  keeps what you typed. Both say from when they have recorded the page (`since`). Before, such a
  page was recorded only once it loaded again.
- The agent is told that screenshots show protected fields, such as those Firefox filled in from
  your saved addresses, without their text, so it no longer takes a filled field that looks empty
  in a screenshot for an empty one.
- An extension update no longer stops Foxleash until you update the program too: the extension
  keeps working with the program of the release before. This holds for programs from this version
  on; with 0.4.1 and older, both parts still need the same version.

### Security

- `read_network` no longer shows the `Content-Length` of a request, which gave the exact length of
  what a form sent, such as a saved password Firefox filled in.

## [0.4.1] - 2026-11-16

### Changed

- With "Open each agent session in its own window" on, a page asking you something (whether to
  allow a site, to save or run a recipe, or to allow the sites a task needs) brings the
  session's window to the front if your desktop allows it, instead of waiting unnoticed behind
  yours.

### Fixed

- After you choose to stay on a page that asked whether to leave it, the agent can close the last
  other tab in that window again. Before, Foxleash refused that close as closing the window's last
  tab until the page you kept was closed.

### Security

- A key press meant for another window no longer answers a Foxleash prompt. A prompt starts
  with keyboard focus on its question, so Shift+Tab then Enter typed for another window does
  nothing there. Enter or Space answers only on a button you reached with Tab, after the buttons
  respond, from the question or a field above the buttons, and typing into a prompt keeps its
  buttons from responding until you stop for a second. A refused key press moves focus back to
  the question and says how to answer with the keyboard.
- Keys taken by Firefox's menu bar after you press Alt alone no longer count toward a Foxleash
  prompt's one-second pause: after a lone Alt, the prompt's buttons respond again a second after
  the prompt next sees a key or a click.
- Keys typed into a Firefox menu opened with F10, Shift+F10, the Menu key, a right-click or Alt
  with a letter no longer count toward a Foxleash prompt's one-second pause either: the prompt's
  buttons respond a second after the prompt next sees a key or a click.
- While Foxleash asks you something in a tab of an agent's group, the agent can no longer switch
  that window to another of its tabs, and tabs Foxleash opens for it meanwhile stay in the
  background, so the question stays in view.
- `upload_file` refuses a file that holds a PEM, OpenSSH, PuTTY, PGP or age private key,
  whatever its name, such as an SSH key named `deploy`, a service account key `.json` or a
  kubeconfig, and refuses KeePass databases (`*.kdbx`), Kerberos credential caches (`krb5cc*`)
  and keytabs (`*.keytab`) by name.
- A tool call that was still running when its agent session ended no longer opens a prompt
  asking whether to allow a site. Before, allowing such a prompt once also allowed the site,
  without asking, for the agent's next session from the same MCP server.

## [0.4.0] - 2026-11-14

### Added

- The README describes Claude Code settings that can make browser tasks faster: allowing
  Foxleash's tools without a prompt, a lower effort level and fast mode.
- `read_page` can return only the lines that contain a text (`find`), optionally only those of
  one role (`role`), each after the lines of the elements it is in, and says how many more
  match. The agent finds an element on a large page without reading the whole tree, also past
  the point where a full read is cut.
- A setting on the settings page, "Open each agent session in its own window", off by default.
  With it on, an agent session's tabs open in a new window of their own instead of changing the
  tab selected in your window, and Foxleash closes that window when the session ends if it
  holds only blank tabs and is not your last window.
- An agent can ask you on one page for all the sites a task needs (`request_sites`): the page
  lists each site and what allowing does for it, and one click on Allow allows them for the
  agent's session, never always, instead of a prompt for each site as the agent opens it.
- Actions (`click`, `hover`, `scroll`, `drag`, `type`, `press_key`, `fill_form` and
  `upload_file`) wait for the page to settle and then say what happened: which element took the
  action, and whether the tab loaded another page (with its address), the page changed, nothing
  changed, the page kept changing, the tab closed, or tabs opened. A change the page shows up to
  1.2 seconds after a fetch or XMLHttpRequest it sent answers, such as a cart count shown after a
  short delay, is waited for too. A read right after an action, also in the same `batch`, sees
  the page the action left, and the agent needs fewer reads.
- The results of actions, `tab_open`, `navigate` and `wait_for` end with a view of the page, so
  the agent does not read the page after each step: the page itself the first time the agent
  gets it, cut to its most relevant lines on a large page with a note on how to read the rest,
  then only the lines that changed, or a line saying nothing changed. `view: false` leaves it
  out, and a `batch` gives one view, after its last step.

### Changed

- Foxhand is now named Foxleash, because another Firefox add-on is named Foxhand. Everything
  that carried the name changed with it: the extension and its add-on id, the native host, the
  MCP server name (`foxleash`), the `FOXLEASH_UPLOAD_DIRS` variable and the install paths. An
  installation of 0.3.0 or earlier is not updated in place: run `npm run teardown` before you
  update the checkout, remove the Foxhand extension in Firefox, then run `npm run setup`.
  Approved sites, blocklist edits and recipes stay with the old extension and have to be
  entered again.
- `read_page` trees are shorter, so they cost fewer tokens: element references are short, such
  as `b12`, a link to the page's own site shows its address as a path starting with `/`, and
  each level is indented by one space. `navigate` takes such a path and loads it on the site the
  tab shows; `tab_open` and `download` ask for the whole address.
- Agents are told at the start how to finish a browser task in fewer steps: put the steps they
  can already spell out into one `batch` call, read each page once, and, in clients that load
  tools on demand, load all the tools a task needs at once. Browser tasks take fewer model
  requests.
- A click or a drag at a point, or `press_key` without an element, is refused and not sent when
  the tab was loading another page, or loaded one, before it could be sent, since its point or
  key was chosen for the page before. A `batch` stops before such a step in a tab an earlier
  step loaded another page in.
- `navigate` to a URL and `tab_open` with a URL answer once the page can be read, instead of
  after every image and script has loaded, so pages open faster. The tab they return has an
  empty title when the page is still loading.
- `navigate` back or forward to a page Firefox kept in memory now answers in a fraction of a
  second instead of about a second later.
- After `navigate` goes back or forward to a page Firefox loads again, Foxleash now loads the
  page's address again instead of reloading it without the browser's cache, so a form in one of
  its frames is not sent again however late Firefox reports it (except for an address with a
  #fragment, which is still reloaded). The page may now come from the browser's cache.
- After `navigate` goes back or forward to a page Firefox loads again that holds a frame a form
  sent with POST, Foxleash now also loads the page's address again, so values typed or filled into
  that frame no longer come back and the frame shows its first page (except for an address with a
  #fragment).
- After `navigate` goes back or forward to a page Firefox loads again, Foxleash now also loads the
  page's address again when the page sends a form with POST after it arrived or does not finish
  loading within 30 seconds (except for an address with a #fragment).
- `read_page` is faster on large pages: on a page such as a long Wikipedia article, a
  `read_page` with `find` takes about half the time it did.
- Several `read_page` finds on one tab in a `batch` read the page once, so such a batch answers
  about as fast as one find.

### Fixed

- `tab_open` of a URL that Firefox downloads now reports an error, as `navigate` does, instead
  of returning a tab with no page, also when the URL has a fragment. `navigate` now also reports
  it for such a URL loaded into a tab Firefox unloaded to save memory.
- In Claude Code, large page reads (`read_page` of a long page, `get_page_text`, and `batch`
  results holding them) now reach the agent as the page, not as a file the agent has to search.
- A read or a wait right after a click or a form submit that loads another page now returns the
  new page, instead of the previous one or an error saying the tab shows another kind of page.
- An action after which its tab shows another site now says the action ran and to read the page
  before repeating it, instead of asking to try again.
- `type` and `fill_form` no longer take about a second per text field in a tab that is not the
  active tab of its window, and `fill_form` there no longer stops after four text fields.
- `wait_for` with `navigation` true, called right after a click on a link, no longer waits its
  whole timeout and fails when the new page has already loaded.
- `wait_for` with `navigation` true no longer counts the end of a load that `navigate` answered
  during after going back or forward, as it already did not for `navigate`'s other loads.
- After `navigate` goes back or forward to a page Firefox loads again, it now waits for
  Foxleash's load of the page's address to arrive, up to 20 seconds after that load starts,
  instead of answering when Firefox reports a stopped load as finished.
- When you answer a site prompt after the agent stopped waiting for it, the agent now repeats
  its request to open the page, or opens the page in a new tab if you closed the prompt's tab,
  instead of trying to reload the closed tab and failing.

## [0.3.0] - 2026-11-06

### Added

- `get_page_text` can continue a long page where a cut read stopped, instead of reading it
  again from the start.

### Changed

- The built-in blocklist in the settings is in alphabetical order.
- Agents are told that subagents and parallel agents sharing a session share its tab group and
  the sites you approved, and that a tab's `active` field is the active tab of its window.

### Fixed

- `navigate` no longer returns the previous page when the tab is slow to start loading the new
  one, and `tab_open` no longer returns a tab before its page loaded: both wait for the page, and
  report an error when no page loads within 30 seconds, as for a URL that Firefox downloads.

## [0.2.0] - 2026-10-31

### Added

- A Recipes section on the settings page, where you write, edit and delete recipes: a task's
  steps written down with the sites it uses. A deleted recipe can be restored with Undo.
- Agents can propose a recipe: Foxleash opens it on a page in the session's tab group, where you
  read it, edit it, and save or discard it. The page shows all of the recipe, its name and
  description included, with no scrolling inside the fields. Proposing the name of a saved
  recipe shows the saved version and the changes to its steps.
- Agents can read the recipes you saved: the list of their names, descriptions and sites, and
  one recipe with its steps. Foxleash gives the agent a recipe as your instructions, while page
  content stays marked as untrusted.
- Agents can ask you to allow a saved recipe's sites for their session in one click, on a
  Foxleash page that lists the sites. Nothing is allowed always this way, and sites on your
  blocklist or that you refused in the session stay so.
- A `run_recipe` prompt starts a saved recipe from your agent: in Claude Code,
  `/mcp__foxleash__run_recipe <name>`.

### Removed

- Support for Firefox 140 and 141, including Firefox ESR 140, which Mozilla no longer
  updates. Foxleash now requires Firefox 142 or later.

### Fixed

- `type` into an editable area whose caret sits just before its first line, as in a Gmail reply
  typed right after opening it, now writes on that line instead of above it, so no extra empty
  line is left above the signature.
- A Forget click on the settings page is no longer lost when it is the click that brings Firefox
  back into focus after an agent opened or closed a tab.

## [0.1.1] - 2026-10-27

### Changed

- The agent is told that each newline in the text it types into an editable area, such as an
  email body, starts a new line, and to end an email's text with a newline, so a blank line
  stays between the text and the signature.
- The agent is told that a drag's drop being accepted does not show that the page changed, and
  to read the page afterwards to check.

### Fixed

- A tab in which Foxleash asked you to approve a site no longer gets a Forward button that
  leads to a blank page after Firefox unloads it to save memory and you select it again.
- `read_page` shows the text in an editable area, such as an email's message body, as its
  value, as it does for a text field, also when the agent reads only the interactive elements.
- `screenshot` works on pages where another add-on, such as a password manager, shows a frame
  of its own, for example its menu in a login field. That frame and the other frames of the
  same page or frame show blank in the screenshot.
- `drag` moves items in sortable lists built with libraries such as SortableJS. Before, such a
  list stayed as it was although `drag` reported a drop.

## [0.1.0] - 2026-10-25

### Added

- The Firefox extension opens and navigates tabs for your agent, keeping each session's tabs
  in its own orange "Foxleash" tab group.
- When an agent session ends, its Foxleash tab group closes if it holds only blank tabs;
  groups with pages stay open.
- Firefox can now start the Foxleash native host, which relays your agent's requests to the
  extension.
- An MCP server gives your agent the `tabs_list`, `tab_open` and `navigate` tools, so it can
  list, open and navigate the tabs in its Foxleash tab group in your Firefox. `navigate`
  reloads a page without the browser's cache, also after going back or forward to a page that
  Firefox loads again instead of keeping it in memory, unless a form sent it with POST or its
  site is not approved, so Firefox puts back no value it filled in from your saved logins,
  addresses or cards, and the page's fields lose what was typed into them.
- `npm run setup` installs the signed Foxleash extension in Firefox (you confirm once),
  connects Firefox to Foxleash and registers Foxleash with Claude Code; `npm run teardown`
  removes the native host and the registration.
- `npm run doctor` checks your setup, the Foxleash host of every running Firefox and the
  extension, and says what to do about each problem it finds.
- Tabs on sites you have not approved show your agent only the site's address, not the
  page's path, query or title, and tabs showing a local file only that they are local files.
- The extension's settings page lists the sites you allowed always and lets you revoke each
  one.
- Financial and health sites on a built-in blocklist are refused before Foxleash opens or
  reloads them, even if you approved the site, and a tab showing one shows your agent only
  the site's address.
- Before your agent opens a page on a site you have not approved, Foxleash asks you in that
  tab: for this session, always, or not at all. Only your click can allow it.
- The Foxleash toolbar button shows ON on the tabs your agent session can use; clicking it
  opens the settings.
- The settings page lets you edit the blocklist, and see and forget what you allowed or
  refused for each running agent session, and the prompts you closed without an answer.
- `npm run probe -- <url>...` opens each page in its own Foxleash tab group after you allow
  the site, and writes a JSON and a Markdown report of which synthetic clicks, typing and key
  presses work there.
- Tool results put page content between a start line and an end line that carry the same
  random id, so text in a page cannot pass for the end of it.
- Your agent can read a page's structure with the `read_page` tool: its elements with their
  roles, names and states, its visible text, and a reference to each element, with file fields
  marked so your agent can find them for `upload_file` even without a label, but never with
  the name of a file chosen in one. The values of password fields, of one-time code and card
  number fields that the page marks as such for autofill, and of text fields that Firefox
  filled in from your saved logins, addresses or cards, until you edit them, are never read
  out, only whether they are filled. A password field the page turns into another kind of
  field stays protected once your agent has read the page, taken a screenshot of it or acted
  in it while it was a password field.
- Your agent can read a page's text with the `get_page_text` tool: the main content first,
  then the rest of the page, on sites you approved.
- Your agent can take a PNG screenshot with the `screenshot` tool: of what a tab shows, also
  in the background, or of one element, on sites you approved, with the text of password
  fields, of one-time code and card number fields that the page marks as such for autofill,
  and of text fields that Firefox filled in from your saved logins, addresses or cards, until
  you edit them, hidden. With `saveTo` it also saves the screenshot as a new file in its working
  folder, never over an existing file.
- Your agent can upload files from your computer with the `upload_file` tool, into a page's
  file field or dropped on the page, on sites you approved. It reads only from the upload
  folders (its working folder and `~/Downloads` unless you set `FOXLEASH_UPLOAD_DIRS`), never
  dotfiles or files named like keys, and at most 10 MB per upload.
- Your agent can click, hover, scroll and drag in a page with the `click`, `hover`, `scroll`
  and `drag` tools, on an element from `read_page` or at a point, on sites you approved.
  Clicks on links and form buttons that lead to another site, or out of the browser such as to
  an email address, are refused; your agent opens a page on another site with `navigate`,
  which asks you first. A link or form button that opens a new tab, clicked or pressed with
  Enter, opens nothing while Firefox's pop-up blocker stops it, as it does unless you allow
  pop-ups for the site; a new tab that a page in the agent's Foxleash tab group opens, also
  after your own click, joins that group.
- Your agent can read a page's console messages, uncaught errors and unhandled promise
  rejections with the `read_console` tool, filtered by level and pattern, only from pages
  that loaded on sites you approved.
- Your agent can read a tab's network requests with the `read_network` tool (URLs, methods,
  status, timing and headers, filtered by URL text), with the Cookie, Set-Cookie,
  Authorization and Proxy-Authorization values hidden and no bodies, only from pages that
  loaded on sites you approved.
- Your agent can wait for text, an element or a navigation in a page (`wait_for`), switch
  between and close the tabs in its Foxleash tab group (`tab_select`, `tab_close`), and resize
  the window that holds the group (`resize_window`).
- Your agent can type into text fields and editable areas with `type`, and press keys with
  `press_key`, which submits forms with Enter, moves focus with Tab, closes popovers and
  dialogs with Escape and picks options in a list with the arrow keys, on sites you approved.
  Enter on a link or in a form that leads to another site or out of the browser is refused, as
  clicks are. `type` refuses a field that Firefox filled in from your saved logins, addresses
  or cards, until you edit it. It adds text after what a text field holds, and in an editable
  area at the caret the page put there, or else at its start, so an email signature stays
  below what your agent writes.
- Your agent can fill in several form fields in one call with `fill_form`: text fields,
  selects, checkboxes and radio buttons, with a result for each field. It never submits the
  form.
- Your agent can run several tool calls in one call with `batch`, up to 20, in order: it
  stops at the first step that fails and returns each step's result, and every step is
  checked as when its tool is called on its own. A rule in your MCP client that denies or asks
  for one tool does not cover that tool inside `batch`: set it for `batch` too.
- Your agent can save the file at a link into your Firefox download folder with the `download`
  tool, under a plain file name it chooses and never over an existing file, also where Firefox
  would open the file in another application. The link, and the address the file comes from
  after any redirects, must be on sites you approved; the request carries your cookies for the
  site, and files are limited to 100 MiB.

### Fixed

- Tabs your agent opens on a page of a site you approved no longer come back blank, or with a
  Forward button that leads to a blank page, when Firefox unloads them to save memory and you
  select them again.
- Closing a tab whose page asks you to confirm leaving it no longer holds up your agent's other
  tab closes and session ends until you answer. The agent learns within seconds that the page is
  waiting for you, and no longer hears that the tab closed when you choose to stay on the page.
- Your Firefox window, or Firefox itself, no longer closes when your agent closes a tab while a
  tab it is opening in the same window fails to open.
