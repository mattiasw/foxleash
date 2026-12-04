# 0104: The manifest declares three data categories

**Status:** Accepted, 2026-11-21.

Amended 2026-11-21: the release check reads categories only from the listing's list of declared
data, and also fails when that list names a category the manifest does not declare: that drift
between the listing and the manifest used to pass.

Amended 2026-11-26: the input probe no longer sends the browser's user agent string to the
program, which printed it in the probe report. Mozilla's page puts "Device and browser info" under
`technicalAndInteraction`, which none of the three declared categories covers, and a test in
`apps/extension/lint.test.ts` now fails when the extension's source reads such details.

Amended 2026-11-30: records why what the connection and the tools need to work adds no category,
and that a result can name the site of a user's own download. The listing's data section now says
both, and the test covers every `navigator` and `screen` property, the pixel ratio, the interface
language and the time zone.

Amended 2026-11-30: the welcome and settings pages read the operating system with
`runtime.getPlatformInfo`, to show the step for Firefox from Flatpak only on Linux. It is used on
the page and sent nowhere, so it is no data transmission; the test allows exactly that read.

Amended 2026-12-01: the last rejected alternative also names where a waiting question is, a
stopped session, Firefox's sign-in dialog and a download's path, and the listing's data section
now says the first three. It rested on a policy sentence that governs add-ons without Firefox's
built-in consent; it now rests on the consent page's own sentence. The quote about updates
follows the page's current wording.

Amended 2026-12-02: the last rejected alternative also names the paths of the downloads Foxleash
refused and could not remove, which the extension sends the program when the agent uploads files
so that the program refuses them, and the listing's data section says so.

Amended 2026-12-02: the alternative of declaring `websiteActivity` also covers the path of a
user's own download among those paths, and the last one says that an agent connected to the native
host itself can read them. The listing's data section said the program passes them to no agent,
which holds for its tools only.

Amended 2026-12-02: the last rejected alternative also names a question closed without an answer
and a page's question whether to leave it when the agent closes its tab, which the agent learned of
all along, and the listing's data section now says both.

Amended 2026-12-04: the last rejected alternative also names whether the user allowed a site for
reading only and the user's answer to the question before an upload. The listing's data section
said the first and now says the second, and a test in `apps/extension/lint.test.ts` fails when
the extension's source gains an error code that tells of another answer.

## Context

Mozilla's Extension Workshop page "Firefox built-in consent for data collection and
transmission" says that "data collection information is presented to the user in the installation
prompt", and that "When an extension is updated, Firefox only shows the required data permissions
added". A required category added after the add-on is listed reaches every existing user as a new
prompt, so the set has to be right before the listing goes up.

When the agent asks for it, the extension sends this to the local program, which passes it to the
agent: page text and structure, form fields, screenshots, console messages, the network requests a
page makes (URLs, methods, resource types, status, timing, errors, headers, and the field names and
value kinds of what a request sent, never the values) and the text of responses; the URLs and
titles of the agent's tabs on approved sites, the site address of its other tabs, and where
navigations end. Much of this can carry sign-in details. The listing's Data collection and
handling section says the same in brief.

The page defines the categories this way:

- `websiteContent`: "Covers anything visible on a website", such as text, images, videos and
  links, and "anything embedded, such as cookies, audio, page headers, and request and response
  information".
- `browsingActivity`: "Information about the websites users visit, such as specific URLs,
  domains, or categories of pages users view."
- `authenticationInfo`: "Examples: passwords, usernames, personal identification numbers (PINs),
  security questions, and registration information for extensions that offer account-based
  services."
- `personalCommunications`: "Examples: emails, text or chat messages, social media posts, and
  data from phone calls and conference calls."
- `personallyIdentifyingInfo`: "Examples: contact information such as name and address, email,
  and phone number, as well as other identifying data such as ID numbers, voice or video
  recordings, age, demographic information, or biometric data."

## Decision

The `data_collection_permissions` key of `apps/extension/manifest.json` declares three required
categories, `websiteContent`, `browsingActivity` and `authenticationInfo`, and no optional one.
The list after "The extension declares these kinds of data to Firefox:" in
`docs/amo/listing.md` names the same three.

`personalCommunications` and `personallyIdentifyingInfo` are not declared. Foxleash reaches a
person's mail, messages or contact details only through what a page shows or loads: an email in a
webmail page, a name on a profile page, the network response a page's script received them in.
`websiteContent` covers both: what is visible on a website, and the request and response
information embedded in it.

`authenticationInfo` is declared although `websiteContent` and `browsingActivity` cover the pages,
addresses and requests that carry sign-in data, because that data lets whoever holds it act as the
user, and Foxleash cannot keep all of it from the agent. It redacts the Cookie, Set-Cookie,
Authorization and Proxy-Authorization headers
([0016](0016-read-network-records-live-documents-with-non-blocking-web-request.md)) and withholds
the values of password fields ([0010](0010-page-tools-withhold-credential-field-values.md)), but
tokens and account details still reach the agent in addresses, other headers, request field names,
response text and console messages.

## Alternatives rejected

- Declaring `personalCommunications` and `personallyIdentifyingInfo` "to be safe", or likewise
  `healthInfo` and `financialAndPaymentInfo`. Any page can show any kind of data, so the same
  reasoning would add every category, and the declaration would say nothing.
- Declaring `websiteActivity` or `searchTerms`. Foxleash sends no record of the user's own
  scrolling, clicks or typing: the clicks and typing in its results are the agent's. The file
  guard cannot tell a user's own download from a page's, so an action's result can list, by its
  site, a file the user saved from a site that an agent's tab shows
  ([0081](0081-session-tabs-cancel-files-from-sites-the-session-may-not-act-on.md)); that site is
  `browsingActivity`. When Firefox would not remove such a file, its path is among those the
  program gets to refuse uploads with: where a file that Foxleash refused lies, not a record of
  what the user did, and a download of the user's own is among them only as a false positive of
  the guard. A search the user made reaches the agent only as a tab's address or what its page
  shows, which `browsingActivity` and `websiteContent` cover.
- Declaring `none`. Foxleash does send website content, browsing activity and data that can carry
  sign-in details to the local program.
- Making a category optional. Nothing Foxleash sends is optional per category, and its tools need
  all three.
- Declaring `technicalAndInteraction` for the probe's user agent line. The page says the category
  "cannot be required", so it would add a choice to Firefox's install prompt, and code that asks
  for it, for one line of a diagnostic report. The `User-Agent` header among a page's network
  requests is request information, which `websiteContent` covers.
- Declaring `technicalAndInteraction` for what the connection and the tools need to work: the
  extension's version, protocol numbers and whether it may access all websites, sent at each
  connect; the user's answers about sites, whether a site is allowed for reading only and whether
  it is on the blocklist, in the results and errors of the calls that asked; the user's answer to
  the question before an upload, in the result or error of that upload; where a question that
  waits for the user is and whether its
  window is in front; that such a question closed without an answer; that the user stopped the
  session; that a page waits for Firefox's sign-in dialog; that a page asked the user to confirm
  leaving it when `tab_close` closed its tab, and that the user chose to stay; the window's size
  after `resize_window`; a downloaded file's path; the paths of the
  downloads Foxleash refused and could not remove, sent to the program when the agent uploads
  files and used only to refuse them (no tool shows them; an agent connected to the native host
  itself can ask for them); and when a recipe was saved. The page says of this category that
  "This data permission must be optional", so it
  cannot mean data a function does not work without. Mozilla's Add-on Policies say as much for
  add-ons without Firefox's built-in consent (6.2.2.3): "The add-on functionality must not be
  restricted if the user declines transmission of this data". The sites in those answers are
  `browsingActivity`.

## Consequences

A feature that sends data that none of the three declared categories covers, as Mozilla defines
them above, needs a new category, which existing users see at the update. That is a decision and
a listing change, never a routine edit. [0035](0035-recipes-saved-and-run-only-by-a-user-click.md)
records the decision that recipes add no category.

The release check guards the declaration in `bin/check-release.ts`. `checkListingDrift` fails when
the manifest's `data_collection_permissions` changed since the last release tag but the listing's
Summary, Description, Permissions and Data collection and handling sections did not.
`checkPermissionsExplained` fails when a declared category is not named as `(name)` in the list
after "The extension declares these kinds of data to Firefox:", and when that list names, as
`(key)`, one of Mozilla's categories that the manifest does not declare. If Mozilla changes a
definition above so that `websiteContent` no longer covers what a page shows or loads, this
decision is revisited.
