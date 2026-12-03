# 0112: An optional question in Firefox comes before each upload

**Status:** Accepted, 2026-12-03.

## Context

`upload_file` hands files from the upload folders ([0012](0012-upload-path-policy.md)) to a page on
a site the session may act on, without a question. A user who lets the MCP client run Foxleash's
tools without asking has no point at which to see which files leave.

## Decision

The setting `confirmUploads` (`settings.ts`), off by default and stored only as `true`, makes each
`upload_file` call, also in `batch`, wait for the user's click. `uploadFile` (`handlers.ts`) reads
the key at each call; a failed read refuses the call. Off, nothing changes.

- **Order.** The staged bytes are taken and the parameter and size checks run first. A call that
  opens a question must then be on a tab the session may act on, not read only, with access to all
  websites. The act's settle counts from the call's start.
- **The page.** `createUploadQuestions` (`upload-questions.ts`) opens `confirm-upload.html` in a
  new tab of the session's group, as the run page opens. It shows the site, the agent's tab title
  and each file's name and size as text, with characters that hide or reorder text replaced. Its
  buttons arm through `armButtons`
  ([0057](0057-an-open-question-stays-in-view-and-is-answered-only-by-input-made-for-it.md)). An
  answer counts only from the port `portShowsPage` accepts that the question was posted to.
- **Waits.** A call waits `APPROVAL_WAIT_MS`, less when the window is not in front; a joining
  call's timeout carries `{ join: true }`, which the MCP server repeats up to `JOIN_WAIT_MS`.
- **Join.** A call joins when its tab, element and files equal the question's and either its bytes
  equal those the question opened with, or it has none and carries the upload id the question
  holds, as the server's repeat does. One call waits at a time: a newer one ends the older with
  `approval_pending`, as any other call is refused. The question keeps its own bytes, so a file
  changed since cannot slip in.
- **Late answers.** An answer given while no call waits is kept for the next matching call, at most
  `JOIN_WAIT_MS`: Upload for the same bytes or held id, Don't upload by tab, element and files.
- **Hand-over.** `pages.request`'s `onSend` gets the site its message carries and refuses, unsent,
  any other than the site the question named.
- **One question at a time.** No site prompt or recipe page opens beside it, it opens beside
  neither, and the guards that keep a question's tab in view cover it.

## Alternatives rejected

- **The agent's tab.** Loading the question there loses a filled-in form.
- **A dialog in the page.** The page can read, cover or click it.
- **A desktop notification.** It cannot show the files, and a click on it must answer nothing.
- **The MCP client's prompt.** It can be switched off, and it is not Foxleash's safeguard.
- **One long wait.** The host's 60 s request timeout ends it.
- **A question budget, as the run page has.** The user can stop the session instead.

## Consequences

- Nothing limits how often an agent asks again after Don't upload; stopping the session ends it.
- An answer late in the 30 s wait followed by a slow page request can pass the host's 60 s request
  timeout, as navigate after a site prompt can; the act after a click takes under a second.
- A kept Upload can be taken for up to 10 minutes, bounded to the same tab, element, file names,
  types and sizes, bytes and site.
- An older MCP server does not repeat the call: it fails after 30 seconds and the agent's next
  call joins.
