# 0081: A session's tabs cancel a response that is not a page from a site the session may not act on

**Status:** Accepted, 2026-11-18. Amends "Non-blocking listeners only" of
[0016](0016-read-network-records-live-documents-with-non-blocking-web-request.md) and "it never
blocks or changes a request" of
[0071](0071-read-network-captures-response-bodies-with-a-stream-filter.md) for this one case.

Amended 2026-11-18: a window or tab that a page in a session's tab opens is judged as that
session's, so a file loaded there is no longer saved.

Amended 2026-11-18: the tab groups made for sessions are stored, so the tabs of a session's group
stay judged after a Firefox restart or an update or reload of the add-on.

Amended 2026-11-18: a download from a load whose headers never came, as when the other site's
service worker answers it, is cancelled and its file removed after the fact; since such a file
exists for a moment, `upload_file` refuses a file changed in the last 5 seconds.

Amended 2026-11-19: a Blob file that a page of such a site builds itself in a session's tab or
frame is cancelled and its file removed after the fact; a `data:` file is not.

Amended 2026-11-19: a download a load refused is also reported to a later load of its address,
so a `navigate` or `tab_open` of that address fails at once instead of timing out.

Amended by [0101](0101-agent-loads-cancel-redirect-hops-to-blocklisted-sites.md), 2026-11-19: the
consequence "The request still reaches the other site, with the cookies Firefox sends for it" no
longer holds for a redirect hop to a blocklisted site in a load the agent started, which is
cancelled before it is sent.

Amended 2026-11-20: a window whose opening tab closes at once is judged by the group that tab was
seen in, and a page that saves its own address as a file is named as still saved.

Amended 2026-11-20: the tabs left in an ended session's group also pass files of the sites that
session was allowed for itself, until the background restarts, so such a site's files are no
longer stopped there, nor its Blob files cancelled in every tab.

Amended 2026-11-24: while Firefox withholds Foxleash's access to all websites, Foxleash refuses
the loads it starts in a session's tabs, the acting page tools and read_network.

Amended 2026-11-28: a file with no site, such as a `blob:null` one, is no longer judged, and a Blob
is let through while a tab of the user's own, or of a session that may act on its site, shows that
site: both rules had removed files users built themselves.

Amended 2026-11-28: a Blob file matched by a document that a later top page of another site
replaced is recorded for that tab and its opener, so an act lists it in `refusedFiles`, but no
load wait hears of it: its site is one that tab showed itself. A flood's removal stays in no
result: it can be the user's own download of a site no tab of the session showed. A tab's
refusals drop an older one of a site refused again first, so a repeated site pushes out no other.

Amended 2026-11-28: each download whose file the guard removed, whichever layer matched it, is
named to the user on a Foxleash page, `removed.html` (`removed-files.ts`), with its site, the tab it
was matched with, why, and what the user can do. The page opens in a tab at the end of the window
in front, in no tab group, so no agent sees it; the page has no control. Why: Firefox's download list
only showed the file as cancelled, or as moved or missing. A load stopped before Firefox starts a
download saves no file and is not listed.

Amended 2026-12-01: after removing a complete download's file, `refuse` removes it again twice in
the next 4 seconds unless a later download has its path: on Windows a removed file was seen to come
back, empty, at the download's path, and `upload_file` then accepted it. Why it comes back is not
established; probably Firefox writing the file's Zone.Identifier stream, which it does on Windows
after it reports the download complete.

Amended 2026-12-01: when Firefox refuses to remove a complete download's file, `refuse` tries again
at `REMOVE_AGAIN_MS`, and a file it still could not remove is told to the removal listeners as kept,
so the notice page lists it for the user to delete. Why: on Windows `removeFile` sometimes rejects
with "An unexpected error occurred", and the file then stayed on disk untold. Why Windows refuses
is not measured.

Amended 2026-12-02: `upload_file` refuses a download the guard is still trying to remove or could
not remove, matched by file identity in the program from paths the extension supplies; before, such
a file was refused only for its first 5 seconds.

## Context

A page on a site the session is approved for (A) could make Firefox save, into the download
folder, a file served by a site the session may not act on (B: not approved for the session, or
on the blocklist), requested with the user's cookies for B: by a click on a link that redirects
there, a `navigate`, or A's own script
([three ways measured](../measurements/file-guard.md#three-ways-a-page-got-a-file-of-another-site-saved-before-the-guard-2026-11-18)).
The download folder is an upload folder by default, so `upload_file` then handed that file to A's
page.
The click check and the gate of `navigate` and `tab_open` read only the first address, and a
response Firefox saves commits no document, so the redaction of a tab on another site never runs.
No listener of the extension blocked a request: ADR 0016 allowed non-blocking listeners only, and
the one blocking listener of ADR 0071 returns at once.

A check of response headers misses the same file by other routes: a window a page opens has no
group and no `openerTabId`; the background forgets its groups at a restart, an update or a
reload; B's service worker answers a load with no `onHeadersReceived`; and B's page can build the
file itself, with no request. The [file guard measurements](../measurements/file-guard.md) cover
each, and the cases the fixes brought. What users are told is in
[Files a page loads in the agent's tabs](../security.md#files-a-page-loads-in-the-agents-tabs).

## Decision

`createFileGuard` in `apps/extension/src/file-guard.ts`, called at the top level of
`background.ts`.

**Listeners.** At the top level it adds only tab listeners (`tabs.onCreated`, `tabs.onUpdated`,
`tabs.onRemoved`, `tabs.onDetached`) and site access ones (`onRunningChange`, `onWithdraw`).
`listen()` adds the rest once, never removed: at the first `access.onRunningChange`, or when a tab
whose group `rememberedSessionOf` answers is seen in a tab event or in the start-up
`tabs.query({})` (`listenForOpenTabs`). They are a blocking `webRequest.onHeadersReceived`
(`onHeaders`, with `{ urls: ["<all_urls>"], types: ["main_frame", "sub_frame"] }` and
`["blocking", "responseHeaders"]`), `webNavigation.onCreatedNavigationTarget` (`tie`) and,
non-blocking, `webRequest.onBeforeRequest` (`onHop`), `onCompleted` and `onErrorOccurred`
(`onEnded`), `webNavigation.onCommitted` (`onCommitted`), `onHistoryStateUpdated`
(`onHistoryState`) and `downloads.onCreated` (`onDownload`).

**Whose a tab is.** `sessionOfTab` asks the session of the tab's group (`groups.sessionOf`); then
the tab's tie, or when that found none its source's judgement now; then
`groups.rememberedSessionOf(tab.groupId)`. `tie` stores in `opened`, synchronously, the new tab's
source and the promise of its tie: the source's judgement (`tieOf`), with as opener the tab in a
session's group its chain began in. When the source cannot be read or is no session's,
`tieOfGone` takes, in order, the session of the source's group as read at the event, the
source's own tie and the session remembered for that group. The group comes from `tabGroups`
(each open tab's group, -1 for none, from `tabs.onCreated`, `tabs.onUpdated` as
`changeInfo.groupId ?? tab.groupId ?? -1`, -1 at `tabs.onDetached`, and the start-up query for
tabs not seen yet) or, for a closed tab, `goneTabs` (every tab closed in the last `HOP_GRACE_MS`,
2,000 ms, and the last `MAX_GONE_TABS`, 200). `opened` has no cap and loses a tab at
`tabs.onRemoved`.

**Remembered groups.** `addToGroup` in `session-groups.ts` keeps each group it creates in
`createdGroups` and appends it to the list under `SESSION_GROUPS_KEY` (`"sessionGroups"`,
`settings.ts`) in `storage.local`; `ensureGroup` resolves once that append is done, and `forget`
removes nothing from either. A failed read skips the write; a stored value of another shape counts
as empty. Past `MAX_REMEMBERED_GROUPS` (200) the oldest groups with no tab in one `tabs.query({})`
are dropped, none when it fails. `rememberedSessionOf` answers from memory, else from the stored
list; `sessionOf`, `isSessionGroup` and `groupOf`, which decide the agent's reach, never see a
remembered group.

**What a session allows.** `allows`, used by every layer, reads the site view anew
(`access.view`) and passes what it allows, or a site in the session's `endedSites` entry that the
view does not block. A view that throws, as for a stopped session, refuses. `endedSites` holds in
memory, per ended session, the sites it was allowed for itself: `keepEnded` adds them on
`onWithdraw` with the `WithdrawCause` `"end"` and drops one on `"forget"` or `"stop"`, `dropEnded`
drops a session that runs again, and past `MAX_REMEMBERED_GROUPS` ended sessions the oldest goes.

**Header layer.** `onHeaders` answers `undefined` at once for a request of no tab (`tabId` below
0, as the `download` tool's are), an address that is not `http:` or `https:`, status 204, 205 or
304 (`NO_CONTENT`; Firefox reports a cached answer in an event of its own), 301, 302, 303, 307 or
308 with a `Location` (`REDIRECTS`; 300 and other 3xx are judged), and a page (`isPage`): no
`Content-Disposition` or one of the type `inline` (RFC 6266 section 4.2 treats an unknown type as
`attachment`), and one `Content-Type`, with no comma, of a type in `PAGE_TYPES` (`text/html`,
`application/xhtml+xml`). `tokenOf` strips only spaces and tabs and lowercases only A to Z, so a
token Firefox reads as something else does not pass. Anything else is a file: `judge` looks the
tab up (`judgedSession`: `tabs.get`, then `sessionOfTab`), cancels when that fails, passes a tab
of no session or an address `allows` passes, and otherwise records a refusal and answers
`{ cancel: true }`.

**Load layer.** `onHop` keeps each `http(s)` page or frame load (a hop) until its headers come,
`HOP_AGE_MS` (600,000 ms), or `HOP_GRACE_MS` after its tab closed or was found no session's; an
end or a commit leaves it `HOP_GRACE_MS` more. Past `MAX_TAB_HOPS` (200) a tab keeps no more and
gets a flood mark until `HOP_AGE_MS` after the last. `onDownload` matches a download Foxleash did
not start (`byExtensionId` is not `browser.runtime.id`) from an `http(s)` address with the hops
of its address begun by its start, newest first: a hop of a session that does not allow it, or
of a tab that could not be looked up, refuses it; else a flood mark of such a session does. With no
refusal the newest allowed hop is used up; a hop that refused is not. A download that matched
nothing waits `HOP_GRACE_MS`.

**Built-file layer.** The navigation listeners keep, per tab, the site of each `http(s)` or
`blob:` document its frames showed, for `DOCUMENT_AGE_MS` (60,000 ms), at most `MAX_TAB_SITES`
(200), past which a document flood mark is set and nothing evicted. `judgeBuilt` takes any other
download: a Blob's site is its origin's, any other file's its referrer's, which Firefox does not
give. A file with no site, a `data:` one or a `blob:null/` one from a page with no origin of its
own, is not judged. It is matched with a kept document of its site, a frame of it shown now
(`byFrames`), or a document flood mark, in a tab whose session does not allow the site or cannot be
looked up. A match is let through (`mayHaveBuilt`) when a tab of the user's own, or a judged tab
whose session allows the site, kept a document of it or lists a frame of it in `getAllFrames`; a
tab whose lookup failed, whose frames cannot be read or that Firefox discarded counts for nothing.
The file cannot be told from one that tab built, so this weakens the layer on purpose. What stays:
the site's page must build and save the file by itself, since the agent cannot act on that site; a
file its server sends is stopped by the header and load layers; and a window a session's page
opens is tied and judged before its first request
([measured](../measurements/file-guard.md#when-firefox-reports-a-window-that-a-page-opens-2026-11-18)),
so a window such a page opens is not a tab of the user's own, with the exceptions that
Consequences lists for ties.

**Refusing a download.** `refuse` calls `downloads.cancel`, `downloads.search` and, for a
complete item, `downloads.removeFile`; a file not gone is logged (`file_guard_download_kept`).
Once it is gone, a match by a hop, a kept document or a shown frame is recorded for its tab and
frame; one by a document that a later top page of another site replaced before the file began is
recorded with `recordOnly`; a flood mark's is not. A download a hop refused stays in
`refusedDownloads` for `HOP_GRACE_MS`, and `tell` records it for each load of its address begun
before it and heard after it whose own verdict refuses, once per tab and frame. Right after the
first `removeFile`, `refuse` sets a timer for 1 and 4 seconds later (`REMOVE_AGAIN_MS`), both inside
`upload_file`'s 5 second window for new files. Each attempt then searches the path and stops when
the item left the list or is not complete, or when a download Firefox began later has that path and
can have a file there (its file is judged on its own). When the first removal was rejected, other
than with Firefox's "file doesn't exist", these attempts are retries, one after another, each logged
(`file_guard_remove_failed`, `file_guard_removed_late`): one that removes the file, or finds it
absent, records the refusal as of the first removal and tells only the `onRefused` listeners there
then, since a load's wait begun later is not for the load that saved the file. `settled()` waits for
the retries, so an act waits up to about 4 seconds longer, within its deadline. A file still not removed, or whose item left the list or
stopped being complete, is told to the removal listeners as kept, never recorded and never told to
the agent; a later download at the path ends the retries with nothing told. From the first
rejected removal, and from a follow-up removal that fails, the guard holds the file's path, by
download id, until an attempt removes it or finds it absent; `unremovedFiles` drops a held path
that a later download at exactly that path (letter case too) owns, keeping it when that search
fails. It holds at most `MAX_UNREMOVED_FILES` (50); forgetting one, oldest first, sets `overflow`
until the background restarts. Once the file is gone,
the attempts left remove it again if it came back (`file_guard_file_returned`), and nothing more is
recorded or told. A later download an attempt cannot see, one in a private window where Foxleash may
not run or one removed from the download list meanwhile, does not stop it, so its file at that path
is removed, as is the file of one that begins between an attempt's search and its removal; a file
that comes back after the last attempt stays.

**Results.** `refused` records the site (`redactedUrl`) for the tab and its tie's opener, each step
in an `attempt` of its own so nothing turns a cancel into a pass, and tells `onRefused` listeners
the tab's id, never the opener's, so a window's refusal never fails its opener's load wait. With
`recordOnly` it tells no listener: the replaced document's frame can be frame 0 of the page that
replaced it, whose load wait must not fail. A tab keeps its newest `MAX_REFUSALS` (20) until it
closes, an older refusal of a site it refused again going first, for at most `MAX_REFUSAL_TABS`
(100) tabs.
`waitForLoad` (`wait-for-load.ts`) fails at once with `file_refused` on a refusal in its tab's top
frame, also after its page committed; `handlers.ts` passes the guard to every load wait, and
`tab_open` removes its tab. `act-settle.ts` awaits `settled()` and lists `refusedFiles` (`ActAfter`)
from `refusedSince`.

**Without access to all websites.** Firefox then shows the listeners no request to a site outside
the add-on's grants
([measured](../measurements/file-guard.md#loads-while-firefox-withholds-access-to-all-websites-2026-11-24)).
So while `mayReachAllSites` (`all-sites.ts`) answers no, `handlers.ts` refuses `tab_open` of a
web address, `navigate`, the load after a site prompt's answer and `tab_select` of a tab Firefox
unloaded; `page-scripts.ts` refuses the acting page tools, also on a site Firefox gave
access to, since an act can load another site's file; `read_network` refuses. The site prompt
still opens.

**Uploads.** `readOpened` in `apps/server/src/upload-policy.ts` refuses a file whose newest of
`mtimeMs` (unless ahead of the clock), `ctimeMs` and `birthtimeMs` is under `FRESH_FILE_MS` (5,000
ms) old. Before reading any file, `upload_file` asks the extension for the held paths
(`unremoved_files`, protocol 8; the extension refuses uploads from a program of 7), refuses every
upload on a failed or malformed answer, on `overflow`, or when `stat` of a path fails other than
with `ENOENT` or `ENOTDIR`, and `readOpened` refuses a descriptor whose `dev` and `ino` match a held
file, before the freshness check, whatever path names it. The refusal tells the agent that the file
it named is such a download, never its site; it can be a file of the user's own that the guard
removed in a flood. The paths are never logged nor put in a result.

## Alternatives rejected

- **A listener at the top level.** Firefox wakes a suspended background for such a listener and
  holds the request meanwhile, 34 to 280 ms in 0071's M13; a browser where no agent session has
  run would pay that, and an update or reload still leaves a moment before it exists.
- **Adding the listener only after the background's start, so Firefox never records it.** It
  lengthens the time after each start in which nothing is judged.
- **Removing the listener when no session runs, judging only running sessions, or ending a
  group's guard when its session ends.** The group and its pages stay, and a page that tries again
  on a timer would get its file saved.
- **Following redirects in the click check.** It misses a script's navigation, and needs a request.
- **Cancelling and erasing through `downloads.onCreated` as the only layer.** No tab id, and by
  then the request was made and the file has started.
- **`upload_file` refusing files Firefox's download records trace to such a site.** The program
  would ask the extension, and an agent reading files with its own tools is not covered. Still
  rejected for files in general; taken for the files the guard holds, which nothing else covers.
- **The extension matching held paths against the upload's path text.** It cannot resolve links
  or letter case, so a symlinked folder, another letter case on macOS or Windows, or a Windows
  short name would get past it; the program compares file identities instead.
- **`upload_file` refusing every file that appeared in the download folder during a session.** It
  stops uploads of files the user just downloaded.
- **A list of the types Firefox shows.** It depends on the user's settings, and such a tab reaches
  the agent as its site only either way.
- **Judging a 304 by its own headers.** It cancels revalidated pages.
- **`object` among the types.** It saved nothing in eight shapes, and cancelling would blank
  embedded PDFs and SVGs.
- **A load wait that ignores a refusal once its page committed.** A page moving on to such a file
  by itself would answer as if nothing happened.
- **`openerTabId` for a window.** The window's tab never had one.
- **Holding a young tab's file for a late tie.** The event never came late, and it delays the
  user's files.
- **Making tied windows or remembered groups the agent's to reach.** ADR 0027 keeps the agent to
  its current group.
- **Stopping non-page answers in every tab while a session runs.** It stops the user's downloads.
- **Tying only windows a page opened.** The event does not say who opened it.
- **A cap on ties, or a closed tab's group kept for `HOP_GRACE_MS` only.** Dropping one stops
  guarding its tab, and how late Firefox reports a `noopener` window is not measured.
- **Failing closed when the opener is gone.** It stops the user's download pop-ups.
- **The network log's map of tab groups.** It would change the network log (ADR 0085), and it
  forgets a tab at `tabs.onRemoved`, before a late tie reads it.
- **`sessions.setTabValue`, or a group's title and colour.** The first needs a new permission and
  misses tabs moved in later; the user can make an orange group named Foxleash.
- **`storage.session`, or the ended sites in storage.** Firefox clears the first at a restart; the
  second outlives the browser session "Allow this session" meant.
- **A `Content-Security-Policy: sandbox` header.** It changes responses, and a worker's has none.
- **Cancelling the worker's own fetch.** It covers only a passed-on fetch and blocks every fetch.
- **Matching downloads by site and time alone outside a flood.** It cancels the user's downloads
  while an agent's tab shows the site.
- **Narrowing a flood mark by referrer.** The page chooses whether to send one.
- **Dropping the oldest hop at the cap.** The page pushes its real load out.
- **A blocking `onBeforeRequest` for a flooding tab.** A third blocking listener on every load.
- **Ending a hop on `webNavigation.onCompleted`.** It fires also for a load that became a download.
- **Matching built files by referrer address.** Firefox gives them none.
- **Documents per address.** A search-as-you-type page would set the flood mark.
- **Judging a site-less file against every site.** The rule until 2026-11-28: any frame of
  another site in a group tab, which most pages have, removed every such file in every tab.
- **Reading each frame's origin with a script, to find a sandboxed one.** A script in tabs the
  agent cannot reach, and a frame removed after its save cannot be read.
- **Matching by the tab that started the download.** Firefox names none.
- **Exempting only a tab with the site at the top.** The user's file can come from a frame.
- **Refusing every site-less file, `data:` included.** It cancels the approved page's own exports.
- **A time bound on a frame shown now.** A page saving later would pass.
- **Leaving ended sessions' tabs out of the built-file layer.** They could build any site's Blob.
- **Telling an end from `access.running(session)`.** A `forget` on an idle session would look like
  one and keep a site the user withdrew.
- **Specs waiting `HOP_GRACE_MS`, or telling every matching load.** The first hides a case agents
  meet; the second adds refusals to other tabs' results.
- **Holding the cancel for the download's own load.** Firefox writes the file meanwhile.
- **Marking a late load before its verdict.** A concurrent path skips, and nothing is recorded.
- **Keeping a page load until its commit, for a self-saved address.** A page can wait longer.
- **A desktop notification for each removed file.** The `notifications` permission, which changes
  the listing, as for questions in [0057](0057-an-open-question-stays-in-view-and-is-answered-only-by-input-made-for-it.md).

## Consequences

- The request still reaches the other site, with the cookies Firefox sends for it, except a
  redirect hop to a blocklisted site in the loads that
  [ADR 0101](0101-agent-loads-cancel-redirect-hops-to-blocklisted-sites.md) covers.
- A PDF, an image, text or another non-HTML page from such a site is no longer shown in the group's
  tabs; one a worker gives creates no download and is still shown.
- A stopped session's tabs cancel every such file, also from approved sites. After a restart,
  update or reload, ties and the stopped state are gone: windows opened before are not judged, and
  a stopped session is judged by the sites allowed always.
- An ended session's tabs pass files of its own sites until the background restarts, then of the
  sites allowed always only; the oldest of over 200 ended sessions falls back early, also with its
  tab open. Its sites are no longer on the settings page, and a Forget on one opened before the end
  drops nothing; the blocklist, closing the tab or moving it out ends it.
- Tabs outside every group, not tied and not remembered, are not guarded by the header layer.
  Moving a tab out of the group ends its guard unless tied.
- A tied window stays out of the agent's reach, and is guarded until it closes. A window the user
  opens from a session's tab is tied too, possibly not for its first load: the user's own
  downloads there from sites the session may not act on are stopped until it closes, and a refusal
  there during an act in the opener is in that act's `refusedFiles`. One from a tab dragged out
  of the group during the lookup is tied to the group it left. Not tied: a window that no tab's
  page opens, one from a tab whose group was never seen, and one reported over 2 seconds after its
  source closed, past 200 other closes. The tab that opened a tab later moved into the group can
  still navigate `window.opener`; that tab of the user's own is not guarded, and once sent to a
  site it lets that site's Blob files through.
- A cancelled pop-up tab stays open, blank.
- A refusal outside an act's or a load's wait is in no result, and an act can miss a download
  refusal: in a tab Firefox closed, or one after the act settled. A load flood's, a document
  flood's and a kept file's are never listed: a flood's can be the user's own download from any
  tab, of a site no tab of the session showed, and a page can switch a flood on. A load heard
  before the download is told only when it refused itself; a late load whose verdict came after
  another's refusal still times out; a load that became a page can get `file_refused`.
- The second and built-file layers act after the fact: the file exists for a moment, readable by a
  program that watches the folder, the agent's own tools, or an older Foxleash's `upload_file`.
  `upload_file` refuses once a file written in the last 5 seconds, so a `batch` that downloads and
  uploads meets that. A file the guard could not remove is refused only while held: in memory, so
  a Firefox restart, an add-on update or reload, or a restart of the event page after a dropped
  native port forgets it; past 50 held, every upload is refused until a restart; a file the user
  moved or renamed is no longer refused; a file put at a held path by other means than a Firefox
  download is refused until a restart. The cancelled download stays in Firefox's list. A built file's refusal also
  reads the frames of each tab of the user's own, so it comes later the more tabs are open.
- False positives: a user's download of an address a session tab began loading in the last
  `HOP_AGE_MS` from a site it may not act on, unanswered; during a load flood, every download from
  such sites, any tab; a user's Blob file from a site a group tab shows or showed in the last 60
  seconds, built in a tab that closed, or left the site, as it saved the file, over 2 seconds after
  that page's last event; during a document flood, every Blob file from such sites that no tab of
  the user's own, or of a session allowed them, shows.
- Still saved: a `data:` file; a `blob:null` file; a page that saves its own address, which the
  header layer passes as a page; a download at no hop's address, as from a worker's built
  redirect; a worker answering after `HOP_AGE_MS`; a file removed after over 5 seconds; a file
  saved over 60 seconds after its page's last address change from a frame or window gone right
  then; a Blob that a page of the site builds in a session's tab or frame while a tab of the
  user's own, or of a session that may act on the site, shows the site in any frame, counted by the
  address `getAllFrames` lists for it. A site many pages frame, such as ads, sign-in, a captcha or
  video, is shown in some tab of the user's own most of the time, and a page there (an approved
  site's page the user has open, or an ad frame) can frame the site on purpose: the layer then
  holds only while no page in the user's own tabs frames it.
- From the first session, or from the start with a remembered group's tab, every page and frame
  load passes the blocking listener: at once for a page, measured at 0 to 6.5 ms more per page
  load (medians); a file waits for a `tabs.get`, a tied tab's tie (one `tabs.get` per opener,
  started when Firefox reported the tab) and a settings read.
- Between Firefox's start, or an update or reload, and the listener, nothing is judged, and a
  window opened from a remembered group's tab then gets no tie, since Firefox does not prime
  `onCreatedNavigationTarget` at a start, and is not judged until it closes. Firefox can record
  the listener for the next start, holding page loads until the background starts, the hold
  rejected above at each wake-up; loads in a remembered group are then judged, or let go unjudged.
- The background was not seen suspended; a measurement of that would reopen the idle question.
- Remembered groups: past 200 without a tab, the oldest go, so a saved group reopened later is not
  judged; an agent can cause that. Groups made before the list was stored are not judged. While the
  list cannot be read, old groups' tabs are no session's. A group id of Firefox's fallback shape,
  counted per browser run, could name another group after a restart: more stopping, never more
  reach.
- While Firefox withholds access to all websites, nothing is judged on sites outside its grants:
  a page's own loads (its scripts, a timed refresh, a lazy frame a scroll brings into view), the
  user's own loads, Firefox's restores of an unloaded tab (also one it selects after a close), and
  a load under way or about to start when the user turns the access off.
- Memory: one entry per tied tab, one number per open tab, the last 200 closed tabs and every one
  closed in the last 2 seconds, one site set per ended session up to 200; one storage read and
  write per group created.
