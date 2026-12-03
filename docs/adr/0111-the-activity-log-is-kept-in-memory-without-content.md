# 0111: The activity log is kept in memory and holds no content of a call

**Status:** Accepted, 2026-12-03.

## Context

Foxleash acts in the user's logged-in Firefox, and the user had no way to see afterwards what an
agent session did there. An activity page answers that, but a log of an agent's calls is close to
a browsing history, and the calls carry what the agent typed, filled in, uploaded and searched
for. A log is useful only if keeping it costs the user nothing they did not agree to keep.

## Decision

The background records every tool call of every session, and the session events around them, in
`apps/extension/src/activity-log.ts`: one wrapper, `wrap`, around the request handler that
`background.ts` hands to the connection, and listeners on `SiteAccess` for starts, ends, stops and
the answers to site questions (`onAnswer`). The entries live in memory and in
`browser.storage.session` under the key `activity`, at most the newest 2,000. The Activity page
(`activity.html`, `activity.ts`, with the DOM-free part in `activity-rows.ts`) reads that storage
directly and shows the entries newest first; only that page may clear them.

An entry holds the time, the session's number as the settings page shows it, the tool, the tab,
the tab's address reduced to its site and path and only for a tab of the session's group, the
outcome with its error code and, for a refusal, a fixed sentence, and a description built from
counts, fixed choices and the acted element's role and name. It never holds a parameter's text, a
`ToolError`'s message or the session's id. The setting `activityLog` in `storage.local` turns the
log off; only off is stored, and turning it off clears the log.

## Alternatives rejected

- **`storage.local`, so the log survives a restart.** It would keep a record of the sites the
  agent visited and what it did there on disk, beyond what the user chose to keep.
  `storage.session` survives the background being
  suspended, which is when the log is most likely needed, and is gone when Firefox quits or the
  add-on is reloaded or updated.
- **Logging the parameters, perhaps redacted.** The parameters of `type` and `fill_form` are what
  the user's accounts hold: passwords, messages, card numbers. Redacting by pattern misses what the
  pattern does not know. Building each description from counts ("typed 12 characters", "filled 3
  fields") and from the acted element's role and name stores nothing the call carried. A `Record`
  over every method name makes a new tool fail the type check until it has a description.
- **Recording inside each handler.** Every handler would have to remember to record, on every
  return and throw, and a missed path would be silent. One wrapper sees every call once, after it
  settled, and returns the handler's own promise, so a result, an error and its timing stay as
  they were.

## Consequences

- The log is lost when Firefox quits. A user who wants to keep it saves it as a JSON file.
- Session numbers start again at 1 when the background restarts, so two sessions in the log can
  share a number. The view filtered to one session shows that number's entries from its newest
  start on.
- The log is a record for the user, not a safeguard. An agent that makes many calls pushes older
  entries out of the 2,000, and nothing in the log restricts what an agent can do.
- An element's name is page text. A page can repeat in an element's name what was typed or filled
  in elsewhere, and an entry for a click on that element then shows it. The entry for `type` drops
  a name that holds any stretch of 8 characters of the typed text (all of a shorter text),
  ignoring case, spacing and punctuation, and a name that comes from the element's own content;
  an upload names no element. A setting that cannot be read counts as off. Remembering typed
  text to check later entries against it was rejected, as it would keep that text in memory.
