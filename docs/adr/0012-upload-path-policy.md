# 0012: Uploads read only allowed folders, checked on the open descriptor, and travel in chunks

**Status:** Accepted, 2026-10-20. Its consequence that a key with a plain name is read is superseded by [0060](0060-uploads-refuse-files-that-hold-a-private-key.md), 2026-11-14. Its default folder `~/Downloads` is superseded by [0095](0095-uploads-default-to-the-desktop-download-folder.md), 2026-11-19.

Amended 2026-11-30: the deciding check on macOS and Windows, which have no `/proc`; Windows path
forms refused by string; the folder list split on the system's delimiter; the folder where
macOS and Windows apps keep their data treated like a dot folder.

## Context

The `upload_file` tool hands local files to a page: into a file field, or dropped on an
element. Page content can steer the agent to name any path, so ADR 0002 (invariant 3) has
uploads read only from allowed folders and never dotfiles or key files. That leaves open which
folders are allowed, what counts as a dotfile, and where and when the check runs.

The process that reads the file is `foxleash mcp`, started by the MCP client in its working
folder. Many clients start it in the home folder, which would allow everything below it.
Credentials often sit under a dot folder with a plain file name (`~/.aws/credentials`,
`~/.mozilla/firefox/<profile>/logins.json`). Between a check on a path and the read, a symlink
can be swapped, and opening a FIFO without `O_NONBLOCK` blocks until a writer appears; opening
a device can have side effects (a serial device resets many boards).

Firefox caps a message from the native host to the extension at 1 MB, and the bridge and the
host refuse a larger request. The host relays requests unchanged (ADR 0001).

## Decision

- **Folders** (`uploadFolders` in `apps/server/src/upload-policy.ts`, computed once when
  `foxleash mcp` starts). By default the folder `foxleash mcp` was started in and `~/Downloads`.
  A default whose real path is the home folder or one of its ancestors (`/`, `/home`), or
  that has a component starting with a dot, is left out with a note on stderr, so a symlinked
  `~/Downloads -> ~` or a client started in `~/.config` does not open the home folder or a dot
  folder. On macOS and Windows a default in the app-data folder (`~/Library`, `<home>\AppData`)
  is left out the same way, and on Windows a default network path (`\\host\share`) is left out
  before anything resolves it. Real paths come from the native `realpath`.
  `FOXLEASH_UPLOAD_DIRS`, absolute folders separated by the system's path delimiter (`:`, `;` on
  Windows, where only drive paths and `\\host\share` paths count as absolute) with a leading `~/`
  (or `~\`) expanded, replaces the defaults; an explicit home folder or dot folder is allowed
  there, and when no entry is usable no upload is possible. No tool parameter or message changes
  the folders.
- **Names**. A file is refused when any name below the folder that holds it starts with a dot
  (`.env*` included), or when its name is key-shaped: `id_*`, or with `.pem`, `.key`, `.p12`,
  `.pfx`, `.ppk`, `.jks` or `.keystore` as any of its extensions, also before a trailing `~`
  (`server.pem.bak`, `tls.key~`), in any case. Both the requested name and the
  real name are checked, so a link named `id_rsa` and a link `notes.txt` to `server.pem` are
  refused. A file passes when any folder holds it this way, so an explicit `~/.config/app`
  inside an explicit `~` still serves its own files. On macOS and Windows the app-data folder
  counts as a dot folder, and a name is also key-shaped when its upper-cased form is (APFS and
  NTFS fold `ſ` and `ı`, which lower-casing keeps).
- **Windows path forms**, refused by string before any file-system call, since resolving a
  network path makes Windows contact the host, and the other forms open something other than the
  named file or defeat the name rules: a network path outside a configured network folder;
  `\\?\`, `\\.\` and `\??\` paths; a `:` after the root (a stream); a part ending in a dot or
  a space; a part whose stem is a device name (`CON`, `NUL`, `COM1`, `LPT¹`, `CONIN$`). The stream,
  trailing and device rules run again on the real path before it is opened, since an 8.3 alias
  or a link can lead to such a name.
- **The check before the open** (`readAllowedFile`). The requested path is resolved with
  `realpath` and `stat` and refused, without opening it, when it lies outside every folder,
  fails the name rules or is not a regular file. A path that cannot be resolved is judged by
  the real path of its longest leading part that exists, followed by the rest: it reads as
  outside unless that lies in a folder, so no answer tells which paths outside the folders
  exist, also through a link inside a folder to a folder outside it.
- **The deciding check, on the descriptor**. On Linux the file is opened with
  `O_RDONLY | O_NOCTTY | O_NONBLOCK`, and its real path is read from `/proc/self/fd/<fd>`; the
  folder and name rules run again on that path. On macOS and Windows the checked real path is
  opened, with `O_NOFOLLOW` where defined; `fstat` of the descriptor and `lstat` of the path must
  agree on device and inode, and `realpath` of the path must still give it; then the folder and
  name rules run on it. A failure there refuses the file as changed. `fstat` on the descriptor
  must show a regular file with a link count above 0 (on Linux a file deleted after the open
  shows its path with ` (deleted)` appended, which the name rules cannot judge) and a size that
  fits what is left of 10 MB for the call. Exactly that many bytes are read; a short or long
  read refuses the file as changed. All paths are read before any byte is sent: one refusal ends
  the call.
- **Chunks**. The MCP server sends the bytes of all files, concatenated, as `upload_chunk`
  requests of at most 512 KiB under a random upload id, then `upload_file` with the names,
  types and sizes. The extension's background (`apps/extension/src/uploads.ts`) stages chunks
  per session and upload id, only in order, at most 10 MB per session across its uploads,
  drops an upload 60 s after its last chunk and all of a session's at its end, and takes the
  bytes out before it validates anything else of `upload_file`.
- **In the page** (`apps/extension/src/page-upload.ts`). The files and their `DataTransfer`
  are built in the page's realm, through `window.wrappedJSObject` and `cloneInto`, because
  Firefox hides from the page the items a content script added. A file field gets the files
  through that `DataTransfer` and `input` and `change` events. Any other element gets `dragenter` and
  `dragover`, and `drop` only when the page canceled `dragover`, as in a real drag.

## Alternatives rejected

- **`realpath`, then open, as the deciding check.** A symlink swapped between the two would
  change what is read. `realpath` and `stat` still run first, but only so Foxleash does not
  open what it would refuse; the descriptor decides.
- **`/proc/self/fd` on every system.** macOS and Windows have none.
- **`realpath`, then open, alone on macOS and Windows.** The device and inode agreement ties the
  descriptor to the checked path; without it a file swapped in at the path would be read.
- **`O_PATH` with a check before the read.** Node does not expose it, and its value differs
  between architectures.
- **Chunking in the native host.** The host relays requests unchanged and would have to
  understand methods.
- **Always dispatching `drop`.** A page that did not cancel `dragover` would get a drop no
  real drag delivers.

## Consequences

- A path swapped between the check before the open and the open is opened before the
  descriptor check refuses it. Only a local process can race this.
- On macOS and Windows a program of the user's own that swaps a folder in the path for a link
  and back between the open and the checks can get past them. macOS's `O_NOFOLLOW_ANY` would
  close that, but Node does not expose it and it is not measured through libuv.
- On Windows a mapped network drive the agent names, or a link inside an upload folder to a
  network path, is resolved, which contacts that host, and a working folder on a mapped drive is
  a default; all need the user's own setup. An `AppData` moved out of the home folder is not
  covered by the app-data rule.
- On Windows, as `path.win32` does, folder names are compared after lower-casing, which also
  makes the Kelvin sign `K` a `k` and `İ` an `i̇`, names NTFS keeps apart. A folder spelled so
  next to an upload folder counts as inside it; it must exist already, which nothing an agent
  does through Foxleash can bring about. A network path's host and share are compared with only
  ASCII letters folded, since there the name picks the host Windows contacts.
- On macOS iCloud Drive and cloud folders such as Dropbox lie in `~/Library`
  (`Mobile Documents`, `CloudStorage`), so they serve uploads only when added with
  `FOXLEASH_UPLOAD_DIRS`.
- Not measured: whether native `realpath` returns the on-disk spelling on APFS (a unit test on
  the macOS leg checks case) and expands 8.3 names on NTFS, whether NTFS folds `ſ` and `ı`,
  whether resolving a network path signs in to the host, whether Node prefixes `open` and
  `realpath` with `\\?\`, and whether macOS `realpath` turns `/System/Volumes/Data/Users/...`
  into `/Users/...` (if not, a working folder given that way is not compared with the home folder
  and `~/Library`).
- Hard links and bind mounts inside an allowed folder count as inside it.
- A page's `dragover` listener sees the files of a drop it then declines.
- Building the files calls the page's own `File`, `DataTransfer` and `items.add`, which the page
  can replace; they get only page-realm copies of the bytes, names and types the page receives
  anyway, so a page that replaces them spoils only its own upload. They are built only after a
  file field's checks pass, so a refused file field gets nothing.
- A default folder that later becomes a link to home is not checked again; the home rule runs
  at startup.
- A key with a plain name and no key extension, such as `deploy` holding a private key, is
  read.
- This refines ADR 0002 invariant 3 and does not supersede it.
