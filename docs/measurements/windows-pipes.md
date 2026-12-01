# Windows named pipes

Measurements behind the Windows part of
[ADR 0001](../adr/0001-two-processes-joined-by-a-unix-socket.md), which relies on 1, 3 and 6.

All six are taken by `apps/server/src/windows-pipes.test.ts` in CI's `unit (windows-latest)` job,
on the Node.js version `.nvmrc` pins (24). The test runs only on Windows with
`FOXLEASH_WINDOWS_USER_MEASUREMENTS=1`, which only that job sets: it creates two standard local
accounts, A and B, runs small role scripts as each with PowerShell's `Start-Process -Credential`,
and deletes them afterwards. A's roles are the real Foxleash code, bundled into one file; B's use
Node's built-ins only.

The results below are the ones the test asserts on the Windows runner. Every run prints what it
observed as a test diagnostic, and a failing assertion names the observed value, so a change in
Windows or Node shows up as a failing CI run with the new values. Values marked "recorded" are
printed in every run and not asserted.

## 1. Another account and the pipe

A serves a fresh `foxleash-<hex>` pipe with a plain `net.createServer`. B connects to it, writes
an `auth_nonce` frame, reads for a second, then tries to listen on the same name. Then B serves a
fresh name and A tries to listen on it.

Asserted: A receives none of B's bytes, B reads nothing, B's listen on A's name fails, and A's
listen on B's name fails.

Recorded: whether B's connect succeeds (libuv falls back to opening the pipe for reading only,
which the pipe's default ACL may or may not allow), the exact listen error codes, and the pipe's
ACL as SDDL. The runner reads the ACL by connecting to A's pipe with
`System.IO.Pipes.NamedPipeClientStream` (direction `In`) and calling
`GetAccessControl().GetSecurityDescriptorSddlForm('Owner, Group, Access')` on that connection,
which writes nothing and is one of the connections A's server counts. Reading it by path with
`[System.IO.Directory]::GetAccessControl('\\.\pipe\<name>')` opens the pipe but fails with
"Method failed with unexpected error code 87" (CI run 46552044731).

## 2. Another account and the runtime folder

A makes the runtime folder and a host file with the real `ensureHostFilesDir` and `writeHostFile`.
B tries `readdirSync` of the folder and `readFileSync` of the file.

Asserted: both fail for B.

Recorded: `icacls` of the folder, as the runner (an administrator) reads it.

## 3. A host file naming another account's pipe

B serves a fresh pipe and records every byte it receives. A writes a host file for its own, live
pid that names B's pipe with a random key, then runs the real `Bridge`.

Asserted: the bridge ends with the sentence that no host is running, and B received at most one
frame, an `auth_nonce` with a nonce of 64 hex digits and no other field. Whether A's connect
reaches B at all is measurement 1's question; either way, B learns nothing but a random nonce.

## 4. The folder does not follow the environment

A resolves the runtime folder with `resolveHostFilesDir(osHomeOf())`, then starts a
child with `USERPROFILE` and `LOCALAPPDATA` pointing elsewhere and `HOMEDRIVE` and `HOMEPATH`
removed, which resolves it again.

Asserted: both give the same folder, below A's profile. That a host Firefox starts finds the same
folder is checked once a Windows end-to-end run exists.

## 5. Telling a dead pid from another account's

A runs `process.kill(pid, 0)` on a child that has exited, and on a process of B.

Asserted: `ESRCH` for the dead child, and no error for B's process. A reader skips a host file
only on `ESRCH`, so it skips the file of a pid that no longer runs and keeps one whose process
belongs to someone else.

## 6. A low-integrity process of the same account

A copy of `node.exe` gets a low mandatory label (`icacls <copy> /setintegritylevel low`). A starts
a real host (`runHost`, the named-pipe kind) in its runtime folder, then starts that copy, which
reads the host file, connects to the pipe, writes an `auth_nonce` frame and waits two seconds for
an answer.

Asserted: the low-integrity process reads the host file, and gets no answer from the host: Windows'
default no-write-up policy keeps it from writing to the pipe of a medium-integrity process.

Recorded: whether its connect succeeds, and its write's error.
