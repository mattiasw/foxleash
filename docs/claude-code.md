# Faster tasks in Claude Code

In a timed test, most of a browser task's time went to model requests, not to Foxleash. These
Claude Code settings can shorten it; how much depends on the task.

## Allow Foxleash's tools

Claude Code asks for permission before each Foxleash call unless `"mcp__foxleash"` is listed
under `permissions.allow` in your Claude Code settings (see the
[permissions documentation](https://code.claude.com/docs/en/permissions)). Foxleash does not set
these rules, so you add them yourself.

- Foxleash's own approval still applies: a session still asks in Firefox before it opens a site
  you have not approved.
- Uploads from the upload folders then happen without a prompt; to keep one, also list
  `"mcp__foxleash__upload_file"` and `"mcp__foxleash__batch"` under `permissions.ask`, or turn
  on "Ask me in Firefox before the agent uploads files" in Foxleash's settings, which asks you in
  Firefox before each upload, also inside `batch`.
- A rule that denies or asks for one tool does not cover that tool inside `batch`, which can
  run every Foxleash tool: deny or ask for `batch` too to keep it.

## A question that waits for you

When a Foxleash question in Firefox is not answered within 30 seconds, or its window is not in
front, the agent's call returns so the agent can tell you where the question is. Its next call
about the question waits up to 10 minutes for your answer, so once you answer, the agent continues
on its own.

Claude Code's [MCP documentation](https://code.claude.com/docs/en/mcp) says:

- Stdio servers, such as Foxleash, have no per-request timer, and a call that sends no response
  and no progress notification for the idle window is ended; for stdio servers the idle window
  defaults to 30 minutes.
- An MCP tool call in the main conversation that is still running after two minutes moves to a
  background task instead of blocking the session. Claude receives the task ID at once and keeps
  working, and the result arrives as a task notification when the call settles.
- The `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS` environment variable sets that threshold in
  milliseconds; `0` turns automatic backgrounding off.

## A lower effort level

In a timed shopping task on a local test page (search, pick a product, fill a checkout form),
`claude --effort low` finished in 22.7 s with Opus 5.5, against 26.9 and 27.0 s without it (a
third run took 38.7 s, 21.9 s of it in tool calls), and in 24.3 s with Sonnet 5.5, against 27.8
and 29.3 s. Each low effort figure is one run.

## Fast mode

Anthropic documents up to 2.5 times the output speed at twice the per-token price, for the
models that offer it (see the
[fast mode documentation](https://code.claude.com/docs/en/fast-mode)). On a subscription plan it
is paid from usage credits, not from the plan's included usage. It was not measured with
Foxleash.

## The model

In the same test every model tried took 1.2 to 2.2 s per model request, and the smallest model
was not the fastest.
