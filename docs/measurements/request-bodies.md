# Request bodies

Measurements behind [ADR 0085](../adr/0085-request-bodies-are-read-only-in-session-tabs-within-a-time-allowance.md).

## Shaping and delivering large bodies (2026-11-18)

Measured with Foxleash in Firefox 156.0.1:

- A 16,700,019-byte flat JSON body takes 1.1 to 1.3 s to shape.
- A page with no agent session that sent 100 `text/plain` form POSTs of that body, one every
  100 ms, kept the background busy for 119 s, and the extension process grew from 229 to
  2,348 MiB.
- With one session, and the page in a tab outside it, one `tabs_list` took 42,278 ms during a
  burst of 40 such submits.
- In a recorded tab, one such body sent with `fetch` made `tabs_list` take 1,336 ms.

Measured in Firefox 160.0.1, headless, with a test add-on that runs the same `bodyShape` behind
one non-blocking `onBeforeRequest` listener with `["requestBody"]`. It compared shaping in the
handler (the code before ADR 0085), a queue that holds two bodies and shapes one per zero-delay
timer, and a time allowance, which it ran at 100 ms:

| What was sent | In the handler | Queue of two, one per timer | Time allowance |
|---|---|---|---|
| 3, 6, 12 and 50 small JSON bodies at once (`Promise.all` of `fetch`), five runs each | all shaped | 2 shaped in every run; 1, 4, 10 and 48 left as `other` | all shaped in every run |
| 16,700,015-byte flat JSON bodies, one every 100 ms (one run each) | 8 bodies: a 10 ms timer in the background did not run for 9,281 ms, and a body took up to 1,458 ms | 20 bodies: 5 shaped, 15 `other`; background blocked 6,604 ms of 8,268 ms; five awaited `tabs.query` calls in a row took 2,505 to 5,183 ms (four samples) | 20 bodies: 1 shaped, 19 `other`; blocked 1,692 ms of 8,291 ms, 1,365 ms at most at a time; the same five calls took 4 to 283 ms (four samples) |

With the same test add-on, a listener that reads nothing of a body still costs the background
time for each body Firefox delivers to it:

- A 16,777,216-byte JSON body holding one string: the background's 10 ms timer did not run for 46
  and 61 ms (two runs; 11 to 12 ms when idle). Shaping that body took 51 ms.
- A 1,000,000-byte urlencoded body of 111,112 names: 83 and 71 ms without shaping, 45 ms to shape.

Not measured: whether a page that sends such bodies faster than the background takes them in can
make tool calls wait through the delivery alone.

## A form of many names while a session runs (2026-11-20)

Taken before the per-tab listeners, while one `<all_urls>` listener asked for bodies whenever a
session ran. A page held a `<form method=post>` of 111,112 hidden inputs `k<n>=v`: 1,000,000
bytes urlencoded, under the 1,048,576 bytes up to which Firefox parses a form's fields, so Firefox
parsed every name. It submitted the form every 50 ms to a local address that answered 204, 100,
300 or 600 times. Firefox ran headless. The resident plus swapped memory of Firefox's extension
process (and of the page's process for the run with no add-on) was sampled from before the burst
until the processes went quiet, and a stop killed Firefox once its processes together passed a
memory limit, for one process or for all of them together.

| Firefox | Where the page was | Submits | Extension process | Notes |
|---|---|---|---|---|
| 160.0.1 | a tab outside the session | 100 | 221 to 662 MiB | 95 POSTs reached the server; `tabs_list` took 809 ms at worst |
| 160.0.1 | any tab, Foxleash installed, no session | 100 | 143 to 143 MiB | 100 POSTs |
| 156.0.1 | a tab outside the session | 600 | 207 to 3,160 MiB, linear | stopped when one process passed 3,072 MiB, 45 s after the burst began |
| 160.0.1 | a tab outside the session | 600 | 230 to 3,158 MiB | stopped after 40 s; `tabs_list` took 1,464 ms at worst |
| 156.0.1 | the session's own tab | 300 | 270 to 2,369 MiB | stopped at 4,096 MiB in all after 25 s |
| 156.0.1 | one session running; which tab was not recorded | 100 | 200 to 1,286 MiB | grew on for 13 s after the last submit; still 1,283 MiB 6 s after the processes went quiet |
| 156.0.1 | no add-on installed | 300 | none | only the page's own process grew, 239 to 1,108 MiB |
| 156.0.1 | any tab, Foxleash installed, no session | 100 | 140 to 141 MiB | |

Not measured: whether the memory is freed later than 6 s after the processes went quiet, growth
past 3 GiB, other rates, `fetch` instead of form submits, and Firefox 153.7.0esr.

## This change on Firefox 160.0.1 (2026-11-20)

Taken with the end-to-end tests in `e2e/network-burst.test.ts`, in headless Firefox 160.0.1, for
four builds of the extension: the one before the per-tab listeners ("before"), the per-tab
listeners with a rest that removed every body listener for up to 10 s once a body arrived 1,000 ms
late ("rest at 1 s"), the same with that limit at 250 ms ("rest at 250 ms"), and the final one
("this change"). The rest is not part of the change (see ADR 0085); the per-tab listeners are the
same in both rest builds and in the final one.

The page's form held 111,112 hidden inputs `k0` to `k111111` with the value `v`: 1,000,009 bytes
urlencoded. The page submitted it to a fixture route that answers 204, asked for one submit every
50 ms; it managed about six a second. The tests found Firefox's extension process with
`ChromeUtils.requestProcInfo()` and sampled its resident plus swapped memory (`VmRSS` plus
`VmSwap`) every 250 ms, from just before the first submit until 10 s after the last, or until the
test's wait ended. Growth is the peak minus the first sample. A guard killed Firefox once its
processes together passed 6,144 MiB.

The form, from a tab outside the session, while a session ran. These runs took 100 submits, in the
first version of the test:

| Build | Extension process | Growth | By second (MiB) |
|---|---|---|---|
| before | 399 to 1,108 MiB | 709 MiB, over the test's bound of 150 | 0s 399, 4s 454, 8s 630, 12s 763, 16s 1,095, 17s to 25s 1,060 |
| rest at 1 s | 344 to 346 MiB | 2 MiB | between 329 and 346 for 27 s |
| rest at 250 ms | 343 to 344 MiB | 1 MiB | the page's 100 submits took over the test's 20 s wait |

The test now sends 50 submits, which took the page about 8 s in both runs below. "This change"
ran it in the whole end-to-end suite, 536 tests, all passing, one of them a todo. "Before" ran it
alone, with the test as it is now, and failed it: "the extension's process grew by 383 MiB, over
150 MiB".

| Build | Extension process | Growth | By second (MiB) |
|---|---|---|---|
| before | 151 to 534 MiB | 383 MiB, over the test's bound of 150 | 0s 151, 2s 289, 4s 366, 6s 416, 8s 518, 9s to 17s 505 to 508 |
| this change | 346 to 347 MiB | 1 MiB | 0s 346, 3s 347, 9s 345, 10s to 17s 329 |

The same form from a session's own tab, 200 submits:

| Build | Extension process | Growth | By second (MiB) |
|---|---|---|---|
| before | 1,058 to 3,028 MiB in 22 s | 1,970 MiB, about 90 MiB a second | then the guard killed Firefox |
| rest at 1 s | 330 to 1,968 MiB in 25 s | 1,638 MiB, still rising when the wait ended | 0s 330, 6s 360, 8s 589, 12s 981, 16s 1,285, 20s 1,559, 24s 1,949 |
| rest at 250 ms | 339 to 1,471 MiB in 25 s | 1,132 MiB, still rising when the wait ended | 9s 378, 12s 651, 16s 999, 20s 1,221, 24s 1,390 |

So a page in a session tab that keeps posting such a form grows the extension process by about 60
to 90 MiB a second for as long as it sends, with or without the rest; the figures of the session's
own tab in the earlier section (270 to 2,369 MiB for 300 submits on Firefox 156.0.1) agree.

Twenty `fetch` POSTs of 6,000,000 bytes of JSON, one every 100 ms, from a session's tab:

| Build | Shaped | `other` | No body | Growth |
|---|---|---|---|---|
| before | 3 | 17 | 0 | 208 MiB |
| rest at 1 s | 3 | 17 | 0 | 238 MiB (152 to 390 MiB); `tabs_list` took 470 ms at worst |
| rest at 250 ms | 2 | 0 | 18 | 190 MiB |

With the rest at 1 s, the other tests in `e2e/network-burst.test.ts` and `e2e/network.test.ts`
passed, among them 20 small bodies sent at once that all kept their shapes, and 57 `tabs_list`
calls during large form posts from a tab outside the session, the slowest 31 ms.

Not measured: the final build's growth with the many-names form from a session's tab, where it
delivers bodies as the rest builds do between rests; why the deliveries outrun the background; and
Firefox 153.7.0esr and 156.0.1 with the per-tab listeners.

## A slow machine and the fetch burst's tool calls (2026-12-02)

The fetch test of `e2e/network-burst.test.ts` sends twenty `fetch` POSTs of 6,000,000 bytes of
JSON, one every 100 ms, from a session's tab, and calls `tabs_list` meanwhile. It asserted each
call against a fixed 3,000 ms, and failed that once on a macOS runner in CI.

From the job logs of mattiasw/foxleash, Firefox 160.0.1 ("release") and 153.7.0esr ("ESR"). The
slowest call is the test's `slowest of N tabs_list calls` line; growth is the extension process's,
as the test samples it; the peak is that of Firefox's processes together, resident, as `ps` gives
it on macOS, which does not count memory the compressor holds.

| Job | Run | Runner | Firefox | Fetch test | Slowest `tabs_list` | Read / unread | Extension process growth | Firefox's processes, peak |
|---|---|---|---|---|---|---|---|---|
| 143506766580 | 46891592801, attempt 2 | macOS | release | failed: `tabs_list took 3481 ms, over 3000 ms` | 3,481 ms, the third call | not reached | 233 MiB | 3,425 MiB |
| 143331923926 | 46841665250, attempt 2 | macOS | release | passed | 1,678 ms of 5 | 1 / 19 | 132 MiB | 3,380 MiB |
| 143517374267 | 46891592801, attempt 3 | macOS | release | passed | 1,696 ms of 4 | 1 / 19 | 129 MiB | 3,213 MiB |
| 143506768560 | 46891592801, attempt 2 | Linux | release | passed | 401 ms of 11 | 5 / 15 | 215 MiB | 2,685 MiB |
| 143506839062 | 46891592801, attempt 2 | Linux | ESR | passed | 428 ms of 10 | 4 / 16 | 213 MiB | 2,674 MiB |
| 143506769193 | 46891592801, attempt 2 | Windows | release | passed | 471 ms of 9 | 3 / 17 | not sampled on Windows | 1,832 MiB |

In the failing job two calls answered before the one that took 3,481 ms: its line read
`slowest of 2 tabs_list calls`, which counts the calls that passed. GitHub's notice on that run
said its macOS arm64 runners were capacity-constrained. The form burst from a tab outside the
session, in the same jobs, held a call 42 to 81 ms at worst on macOS.

So one body held a call about 1.7 s on macOS against about 0.4 s elsewhere, and the failing call
took about two of those. Either it waited for two readings, which ADR 0085 says cannot happen, or
one reading on a starved runner took that long.

To tell these apart on Linux, a variant of the fetch test, with the same extension build and the
same end-to-end harness, opened the burst page in a session tab and built the JSON. It sent one
lone body while it called `tabs_list` back to back, 20 ms apart, and recorded the slowest call
("alone"). It waited until what that reading owed was paid off, then sent the same twenty-body
burst as the test, timed each `tabs_list` call on the wall clock (`Date.now()`, the clock of
Firefox's request `timeStamp`), and read each request's `startTime` and body kind with
`read_network`. To bring a body's cost near macOS's, some runs sent bodies of 16,000,000 bytes
(under Firefox's 16 MiB cut, so they are still parsed) and some ran the whole test, Firefox
included, on one or two of the machine's 16 CPUs with `taskset`. Headless Firefox; a run is one
Firefox start.

| Body bytes (sent) | CPUs | Firefox | Runs | Slowest call, one body alone (ms) | Slowest call during the burst (ms) | Burst / alone | Bodies read of 20 | Calls that waited for two readings |
|---|---|---|---|---|---|---|---|---|
| 6,000,017 | 16 | 160.0.1 | 6 | 358 to 417 | 296 to 403 | 0.83 to 1.05 | 4 | 0 |
| 6,000,017 | 1 | 160.0.1 | 3 | 351 to 397 | 874 to 1,073 | 2.43 to 2.70 | 2 | 0 |
| 16,000,017 | 16 | 160.0.1 | 6 | 1,196 to 1,404 | 1,445 to 1,725 | 1.10 to 1.34 | 1 | 0 |
| 16,000,017 | 16 | 153.7.0esr | 2 | 1,222 to 1,273 | 1,499 to 1,666 | 1.23 to 1.31 | 1 and 2 | 0 |
| 16,000,017 | 2 | 160.0.1 | 5 | 1,337 to 1,497 | 1,957 to 2,506 | 1.37 to 1.87 | 1 | 0 |
| 16,000,017 | 1 | 160.0.1 | 5 | 1,593 to 1,925 | 4,447 to 4,552 | 2.32 to 2.79 | 1 | 0 |

Each run of 16,000,017-byte bodies, alone / during the burst, in ms: on one CPU 1,762 / 4,527,
1,642 / 4,552, 1,593 / 4,447, 1,925 / 4,463 and 1,642 / 4,479; on two CPUs 1,424 / 1,957,
1,467 / 2,410, 1,347 / 2,344, 1,497 / 2,333 and 1,337 / 2,506.

No call waited for two readings: the slowest call during each burst overlapped the reading of one
body. With one CPU, where one body alone held a call 1.6 to 1.9 s, about as long as on macOS, a
call during the burst took 4,447 to 4,552 ms with one body read, over 3,000 ms: the page and Firefox
handling the other bodies on the same CPUs held it 2.3 to 2.8 times as long as one body alone in
these runs. Only the calls were timed, not the readings.

So the test now times calls while one body alone is read, from a tab of its own, before the burst,
and bounds each call during the burst by the slowest of them. It fails when one body alone holds a
call over 3,000 ms: such a machine is too slow to judge the burst.

The test itself, with the bound at three times one body alone plus the 250 ms allowance, was then
run ten times on Linux with headless Firefox 160.0.1, bodies of 16,000,000 bytes and the memory
guard's limit at 12,288 MiB for these runs only, and the whole test run on one CPU or on two with
`taskset`, or on all 16. All ten passed:

| CPUs | One body alone (ms) | Slowest call during the burst (ms) | Burst / alone | Bound at three times (ms) | Bodies read of 20 |
|---|---|---|---|---|---|
| 1 | 1,573 | 4,554 | 2.90 | 4,970 | 1 |
| 1 | 1,679 | 4,534 | 2.70 | 5,287 | 1 |
| 1 | 1,534 | 4,421 | 2.88 | 4,852 | 1 |
| 1 | 1,493 | 4,551 | 3.05 | 4,729 | 1 |
| 1 | 1,624 | 4,576 | 2.82 | 5,122 | 1 |
| 2 | 1,221 | 2,408 | 1.97 | 3,913 | 1 |
| 2 | 1,333 | 2,362 | 1.77 | 4,251 | 1 |
| 2 | 1,294 | 2,254 | 1.74 | 4,134 | 1 |
| 16 | 1,283 | 1,516 | 1.18 | 4,098 | 1 |
| 16 | 1,295 | 1,346 | 1.04 | 4,134 | 2 |

In the run that read two bodies, the second was sent 1,774 ms after the first, after the slowest
call had ended at 1,381 ms. The full end-to-end suite, with the test's own 6,000,017-byte bodies
on all 16 CPUs, passed on both versions: on 160.0.1 one body alone held a call 381 ms and the
burst's slowest call took 374 ms, on 153.7.0esr 426 and 384 ms, four bodies read in each, and the
bound was 3,000 ms in both.

With one CPU a call during the burst was held up to 3.05 times as long as by one body alone, over
three: that run passed only by the 250 ms allowance, with 178 ms to spare. So the test bounds each
call during the burst by the larger of 3,000 ms and four times one body alone plus the 250 ms
allowance, which would have left at least 1,671 ms in these runs. On a machine where one body alone
holds a call at most 687 ms, as with the test's own 6,000,017-byte bodies above, the bound stays
3,000 ms; since one body alone may hold a call at most 3,000 ms, the bound is never over 12,250 ms,
under a call's own 30 s timeout.

A body sent soon after a reading can be read when it reaches the background late. In the three
6,000,017-byte runs on one CPU, the second body read was sent 121, 219 and 58 ms after the call
that waited for the first reading ended (that call took 772, 874 and 1,073 ms), and in the ESR run
with two bodies read, 129 ms after (1,499 ms). ADR 0085 counts the time up to when a body reaches
the background, not when Firefox sent it.

Not measured: one body alone on CI's macOS runners, and whether the failing macOS run read two
bodies. The test now prints both: the slowest call while one body alone is read, and when each read
body was sent and when the burst's slowest call ran.

## The fetch burst on CI's macOS runners (2026-12-03)

The previous section left one body alone on CI's macOS runners unmeasured. The fetch test now
prints it, and the two macOS jobs below are the first to run the test with the bound taken from it.

From the job logs of mattiasw/foxleash, read with the GitHub API. Both jobs are `e2e (release, 2/3,
macOS)` on the runner image `macos-26-arm64` (image release 20261123.0526), with Firefox 160.0.1
and the test's bodies of 6,000,017 bytes. The extension and the test are those of 324659f: 558e5a4
is a child of 324659f that changes only the versions of `@biomejs/biome`, `lint-staged` and
`@types/node`. Growth and the peak are taken as in the previous section; the bound is the one the
test printed.

| Job | Run | Commit | One body alone (ms) | Bound (ms) | Slowest call during the burst (ms) | Burst / alone | Bodies read of 20, sent at (ms) | Extension process growth | Firefox's processes, peak |
|---|---|---|---|---|---|---|---|---|---|
| 143865794794 | 46990579015 | 324659f | 1,357, of 37 calls | 5,678 | 2,962, of 5 | 2.18 | 1, at 0 | 140 MiB | 3,357 MiB |
| 144008906829 | 47035010902 | 558e5a4 | 349, of 44 calls | 3,000 | 555, of 9 | 1.59 | 2, at 0 and 1,012 | 105 MiB | 3,199 MiB |

Counted from when the first body was sent, the slowest call during the burst ran from 359 to
3,321 ms in the first job and from 121 to 676 ms in the second. The first job carries no
annotation. The second carries GitHub's notice "Due to capacity constraints, jobs targeting macOS
arm64 runners may experience longer queue times."

One more macOS run of the test with its fixed 3,000 ms bound, job 143786258633 (run 46971212655,
commit a5ad6f5), passed it with the slowest of 8 calls at 1,119 ms, 1 body read and 19 unread, the
extension process's growth at 221 MiB and Firefox's processes peaking at 3,166 MiB. That job failed
on another test.

- On the same image, Firefox and code, one body alone held a call 349 ms in one job and 1,357 ms
  in the other, 3.9 times as long, and the burst's slowest call took 555 and 2,962 ms. A macOS
  runner's speed can differ that much between jobs. The 1,678 and 1,696 ms of the passing runs in
  the previous section, each with one body read, lie between those two burst figures.
- Burst / alone was 1.59 and 2.18: inside the 1.04 to 3.05 the test gave on Linux with
  16,000,000-byte bodies on 16, 2 and 1 CPUs (the previous section's last table), and under the
  test's factor of four. The slow job had 2,716 ms to spare. The bound stays as it is.
- No call waited for two readings. The slow job read one body. In the fast job the second body was
  sent at 1,012 ms, after the slowest call had ended at 676 ms.
- The capacity notice came with the fast job, not the slow one, so in these two jobs it does not
  mark the slow runner.

Not measured: why one body alone held a call about four times as long on one macOS runner as on
another, and whether the failing macOS run of 2026-12-02 read two bodies (its job predates the
lines that would tell).
