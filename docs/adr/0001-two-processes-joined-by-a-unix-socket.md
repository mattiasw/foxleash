# 0001: Foxleash runs as two processes joined by a Unix socket, with a protocol version handshake

**Status:** Accepted, 2026-10-17. Its exact protocol check is superseded by [0072](0072-the-extension-serves-the-server-of-the-release-before.md), 2026-11-17.

Amended 2026-11-30: the socket directory on macOS, which has no `/run/user`.

Amended 2026-11-30: the Windows transport, a named pipe with a key in a private folder and a mutual
challenge-response.

Amended 2026-12-01: Foxleash runs on Windows; its setup there is recorded in 0110.

## Context

Foxleash connects an MCP client to a Firefox extension:

```
MCP client --stdio--> foxleash mcp --Unix socket--> foxleash host --native messaging--> Firefox extension
```

Each end starts its own process. The MCP client starts `foxleash mcp` and uses its stdio as
the MCP transport. Firefox starts `foxleash host` through `runtime.connectNative` and uses
its stdio as the native messaging channel. Neither parent can be handed a process the
other one started, so there must be two processes. They are one Node program with two
entry points.

Both stdouts belong to their parent. Anything else written there breaks the channel, so
all logging goes to stderr.

The two parts also ship separately. The extension updates through AMO signing, the server
through `git pull`. A user can therefore run an extension and a server at different
versions.

## Decision

The host listens on a Unix socket in `$XDG_RUNTIME_DIR/foxleash/`. It creates that
directory with mode 0700, and refuses to use it if it belongs to another user or if other
users can open it. This limits connections to the same user.

On macOS it is `$XDG_RUNTIME_DIR/foxleash` when private, else `foxleash/run` in
`Library/Application Support` under the account's home folder (not `HOME`, which a Firefox started
from the Dock may not share), each level made at 0700 and checked, the folders above them
writable by no one else, else `/tmp/foxleash-<uid>`.
`/tmp` comes last: any local user can create `/tmp/foxleash-501` first and so keep the host from
starting, and advice to set `XDG_RUNTIME_DIR` does not reach a Firefox started from the Dock. The
mode bits do not show macOS ACLs; only the owner or root can add one, to the folder or to one
above it that passes it down.

Windows has no Unix sockets for Node, no uids and no mode bits. There the host listens on a named
pipe with a random name and writes the name and a random key to `<pid>.json` in
`AppData\Local\foxleash\hosts` under the profile the system names, each level a folder, not a link
or junction. No environment variable moves that folder: a host and an MCP server started with
different environments must find the same one, and none may point it at a folder other accounts
can open. Before the hello, each side proves it knows the key, the host first: an HMAC-SHA256 over
its role, a nonce from each side and the pipe name. The host writes nothing before a valid nonce,
closes a handshake after 2 s, keeps at most 16 open, and logs a refusal, then at most one count of
refusals a minute. Readers skip host files of pids that no longer run.

The pipe's ACL is not the safeguard: anyone can list pipe names and take one a host left, and Node
gives the pipe the default security descriptor. The key, which only the profile folder holds, is.
At run time the profile's default ACL alone keeps other accounts out of that folder: the host
starts no process to read an ACL each time Firefox starts it, and `foxleash doctor` checks the
folder's ACL by SID.
A low-integrity process of the user can read the key but cannot write to the pipe, so it cannot
reach a running host. The gap left is a host killed before it could remove its file: while any
process holds that pid, by chance or on purpose, readers keep the file, and whoever serves the freed
name with the key it read passes as that host until a newer host answers.
[The measurements](../measurements/windows-pipes.md) back these limits.

Linux and macOS keep the socket without a handshake: a key there would sit behind the same folder
check, and a handshake would cut a running older `foxleash mcp` off from a newer host.

Each Firefox instance starts its own host, with its own socket. The MCP server uses the
most recently started host that answers. `foxleash doctor` lists all of them. When no host
is running, every tool fails with one sentence that tells the user to start Firefox and
run `foxleash doctor`.

The extension opens the native port as soon as its background script runs and keeps it
open, which also keeps its event page alive. When the port drops, the extension
reconnects.

On connect, the extension, the host and the MCP server exchange their protocol version,
`PROTOCOL_VERSION` exported from `packages/protocol/src/index.ts`. A mismatch fails with a
message that names the part to update. The message shapes of the handshake belong to the
protocol package, not to this record.

Several MCP sessions can connect to one host at once. Each session gets its own Firefox
tab group and acts only on the tabs in it.

## Alternatives rejected

- **One process.** Not possible: the MCP client and Firefox each spawn their own child and
  talk to it over its stdio.
- **A localhost TCP or WebSocket port.** Any local user can connect to it, and a web page
  in the browser can reach localhost too. Closing that would need a token. A Unix socket
  in a 0700 directory needs none, because the file system already limits who can connect. On
  Windows a port would also admit the user's low-integrity processes, which the pipe keeps out.
- **A relay through a remote service.** Data from the user's browser would leave the
  machine.
- **No version check.** When the extension and the server drift apart, requests would
  break in ways that are hard to trace. A check on connect turns that into one clear
  message.

## Consequences

The socket path follows Linux and macOS conventions. Windows has a transport of its own, and
its setup is recorded in [0110](0110-windows-setup-registers-a-batch-launcher-in-hkcu.md).

Firefox's native messaging limits cap a message from the host to the extension at 1 MB.
Large payloads in that direction, such as file uploads, are sent in chunks. Messages the
other way are capped at 4 GB, so screenshots go through whole.

Each Firefox instance has its own host, so a user with several instances open has several
sockets.
