# Text inserted into a text field

Measurements behind [ADR 0017](../adr/0017-text-input-and-keys-without-key-event-defaults.md)'s
read-back of a text field.

## execCommand insertText and the value setter by field type (2026-11-28)

Firefox 160.0.1, headless, on Linux, through WebDriver BiDi `script.evaluate` in a `data:` page,
with Firefox's default settings: for each row a new field was appended, focused, its caret put at
the end where `setSelectionRange` works, `execCommand("insertText")` run, and the value read 50 ms
later. "Setter keeps" is a detached field of the same type given the value before plus the text
with line breaks deleted through the value setter. The `input` event's `data` was the text as
given, raw line breaks included.

| Field | Before | Text | Value after insertText | Setter keeps |
|---|---|---|---|---|
| text | `x` | `a\nb` | `xa b` | `xab` |
| text | `x` | `a\r\nb` | `xa b` | `xab` |
| text | `x` | `\na` | `x a` | `xa` |
| text | `x` | `x\n` | `xx` | `xx` |
| text | empty | `\n` | empty (no `input` event) | empty |
| password, search | empty | `a\nb` | `a b` | `ab` |
| textarea | empty | `a\r\nb`, `a\rb` | `a\nb` | `a\nb` |
| email | empty | ` x@y.z`, `x@y.z ` | `x@y.z` | `x@y.z` |
| email multiple | empty | ` a@b.c, d@e.f` | `a@b.c,d@e.f` | `a@b.c,d@e.f` |
| url | empty | ` https://a.b/ ` | ` https://a.b/ ` | `https://a.b/` |
| number | empty | `10.00`, `1e3`, `-3`, `.5`, `007` | as typed | as typed |
| number | empty | `5.` | `5` | empty |
| number | empty | `+5`, `1,5`, `x` | empty | empty |
| text, maxlength 3 | `a` | `b` + U+1F600 | `ab` | (not cut) |
| text, maxlength 2 | `a` | U+1F600 + `b` | `a` (no `input` event) | (not cut) |
| text, maxlength 5 | `ab` | `cdefgh` | `abcde` | (not cut) |
| tel | empty | `+46 70` | `+46 70` | `+46 70` |
