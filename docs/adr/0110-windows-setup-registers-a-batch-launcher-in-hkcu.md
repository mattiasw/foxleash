# 0110: Windows setup registers a batch launcher in HKCU, from a private folder in LOCALAPPDATA

**Status:** Accepted, 2026-12-01.

Amended 2026-12-01: the launcher line exits 9009 itself when node.exe is missing, since cmd.exe
exits 0 there.

## Context

Firefox on Windows finds a native host through the default value of
`HKCU\Software\Mozilla\NativeMessagingHosts\foxleash`, which names the manifest. It runs a `.bat`
as `cmd.exe /s/c "..."`, quoting an argument only when it holds whitespace, and appends the
manifest's path and the extension's id. cmd.exe expands `%` even inside quotes, `!` under delayed
expansion, reads a running batch file again by offset for each line, decodes each line in the
console's code page, and runs an AutoRun command first unless started with `/d`. Node.js refuses
to spawn a `.bat` without a shell, and its own PATH search finds no `.cmd`, so it never finds
npm's `npm.cmd` or `claude.cmd`.

## Decision

Setup (`writeWindowsHost` in `apps/server/src/install.ts`, helpers in `windows-setup.ts`) writes
three files into `<LOCALAPPDATA>\foxleash\native host`: `foxleash-host.bat`, `foxleash.json` and,
from the npm package, `foxleash.mjs`. LOCALAPPDATA counts only as a normalized drive path inside
the account's profile, else `<profile>\AppData\Local` (`localAppDataOf` in `platform.ts`): Local,
since a roaming profile would carry a machine's Node.js path elsewhere; inside the profile, since
an account that may rename a folder above it could swap the launcher's folder. The space in
`native host` makes Firefox quote the paths it passes, so a profile path holding `&` or `^` stays
whole.

The manifest's `path` is the relative `foxleash-host.bat`, which Firefox resolves against the
manifest's folder. The launcher is CRLF, without a byte order mark:
`@echo off`, `setlocal EnableExtensions DisableDelayedExpansion`, a `chcp 65001` line by
absolute path only when the Node.js path or a checkout's `main.ts` is not ASCII, then
`if not exist "<node.exe>" (exit /b 9009) else "<node.exe>" "%~dp0foxleash.mjs" host & exit /b`,
which ends the batch before cmd.exe reads the file again and keeps node's exit code. Setup
refuses a folder, Node.js or program path holding `%`, `!`, `"` or a control character, creates
each level without following a link, checks the folders between the profile and LOCALAPPDATA,
LOCALAPPDATA, both levels and the runtime folder by SID (refusing an open one, warning for one it
cannot read), writes the program, the launcher (by rename, only when its text changed) and the
manifest, then sets the value with `reg.exe add`. Uninstall goes the other way and reports a file
or folder Windows will not remove while Firefox runs one.

Doctor reads the value with `reg.exe export`, whose file is UTF-16LE (piped output is in the OEM
code page), and checks the manifest it names. It then checks by SID the folders setup checks and
the launcher's folder, and only when none is open runs a drive-path `.bat`, `.cmd` or `.exe`
launcher through `cmd.exe /d /s /c ""<launcher>""` in the launcher's folder with `SystemRoot` and
`USERPROFILE` alone, ending a host that does not exit with `taskkill /t /f`. It also checks
AutoRun. `claude` and `npm` are searched on PATH's drive-path entries, `.exe` before `.cmd`, and a
`.cmd` runs through `cmd.exe /d /s /c` with every argument quoted, those PATH entries alone and
`NoDefaultCurrentDirectoryInExePath` set, so npm's shim never starts a `node` from the current
folder. Commands shown on Windows use `npx.cmd`, since PowerShell's default execution policy
refuses `npx.ps1`.

## Alternatives rejected

- An absolute manifest path: it would name the profile in a file for no gain.
- A folder name without a space: Firefox would leave the paths unquoted.
- `%*` in the launcher: it would pass Firefox's two arguments on.
- A launcher line without `& exit /b`: a launcher replaced while a host runs would run its tail.
- A compiled launcher: a binary to build, sign and review for one line of work.
- A variable that moves the runtime folder for doctor's run: no variable may move the key.
- Roaming AppData, or a LOCALAPPDATA outside the profile: see above.
- `shell: true` for `.cmd` files, or Node.js's own search, which tries the current folder first.
- `reg query` to read the value back: it garbles a path outside the code page.

## Consequences

Paths holding `%`, `!` or `"` cannot be set up. The chcp line and the launcher's exit code 9009
for a missing Node.js are checked by the Windows test in `windows-setup.test.ts`, which reports
what it measured. Doctor's launcher host writes its host file in the real runtime folder while
it runs. AutoRun is only warned about. An entry under HKLM, which Firefox reads when HKCU has
none, is not touched.
