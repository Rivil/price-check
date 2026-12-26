# Risk-first draft: 09-captcha-solving

Bias: each way this can break is owned, and tested, by exactly one task.

## Evidence gathered while drafting

- I ran the matching algorithm over upstream's sample images decoded by headless Chromium. It gave upstream's own expected answers: notcorrupted.jpg KRJNBY, corrupted.png UGXGMM, corrupted_1.png BPXHGH, corrupted_2.png KMGMXE, and no answer for the two notsolved JPEGs. Chromium's decoder is therefore good enough for exact matching. `nativeImage` is not proven by this: t-26 proves it on CI.
- Upstream's data is 7,723 strings, 7,719 distinct once decompressed. **4 of them are stored under two letters** (E/F, H/U, H/N, T/Y). Upstream picks whichever file it reads first; here they must count as unreadable.
- As packed bits the shapes take about 750 KB, or about 175 KB compressed.
- `.gitleaks.toml` has no 09 row, so `gitleaks-config.spec` 'every phase allowlisted' should be red on this branch now (not run).
- `browser-fetcher.ts` installs the policy on the partition only on the hidden browser's first load. A solve window opened first after a restart would get a partition with **no policy**.
- `isBotWallRoot` knows only validateCaptcha forms and four phrases. A puzzle page is `parse_failed` today and would never reach the user.
- `src/desktop/assets/**/*` already ships in the package, so data and licence placed there need no packaging change.

## Risk register

| # | What breaks | Owner |
|---|---|---|
| R1 | A look-alike form is typed into or submitted | t-9 |
| R2 | An unknown robot check reads as a parse failure, so nobody is told | t-2 |
| R3 | An ambiguous or damaged letter gives a confident wrong answer | t-10 |
| R4 | Letter data is corrupt, or its licence is missing | t-3 |
| R5 | A check already queued reaches Amazon after the captcha was met | t-5 (turn), t-15 (lane) |
| R6 | Two checks open two waits, or a late result reopens a cleared one | t-11 |
| R7 | A held check is recorded as a failure, or loses its place | t-16 |
| R8 | The notification is lost by a crash or failed send, or sent twice | t-18 |
| R9 | The image request widens what the hidden browser may load | t-6 |
| R10 | The solve window opens on a partition with no policy | t-12 |
| R11 | A hostile image (huge, not a JPEG, redirected) harms main | t-14 |
| R12 | An error page, help page or offline page counts as solved | t-13 |
| R13 | The window closes but the clear was not saved | t-19 |
| R14 | The 24 h try repeats after a crash or clock change, or never comes | t-20 |
| R15 | Upgraded installs show 'blocked' with no captcha waiting | t-11 |
| R16 | An answer or image leaks through a URL in an error message | t-25 |
| R17 | The app page still says 'blocked' after the solve | t-22 |

## Plan

```
Phase 09-captcha-solving — 27 tasks across 7 waves
```

Every task: run `pnpm lint` and `pnpm check` as well as its tests before the commit (r-04). No test contacts a live shop (r-01).

### Wave 1

```
t-1  Allowlist 09 verify output
     files:    .gitleaks.toml
     covers:   (none; unblocks the suite)
     depends:  -
     contract: if the 09 tests.json row is missing, unanchored or misspelt, gitleaks-config.spec 'every phase allowlisted' fails
```
Adds the row after 08's, in the same anchored form.

```
t-2  Detect robot checks of any kind
     files:    src/lib/server/shops/amazon/classify.ts, classify.spec.ts, fixtures/manifest.ts,
               fixtures/synthetic-puzzle.html (new), fixtures/synthetic-captcha-changed.html (new),
               fixtures/synthetic-signin.html (new)   [all under shops/amazon/]
     covers:   c-2, c-8
     depends:  -
     contract: - the puzzle fixture (no validateCaptcha form, none of today's phrases) classifies as blocked; with the new markers removed it is parse_failed and the test fails
               - a priced page whose review text or script URL says 'captcha' keeps its price (#productTitle guard); dropping the guard fails it
               - the plain sign-in fixture is not a robot check: it must not start a wait
```
On pages without #productTitle, also treat captcha markers in form actions, script/iframe/img URLs, ids and titles as a wall. A false positive here would pause every check, so the guard matters as much as the detection. Three small fixtures and their manifest rows count as one unit.

```
t-3  Convert the letter shapes, keep licence
     files:    scripts/build-captcha-letters.ts (new), scripts/build-captcha-letters.spec.ts (new),
               src/desktop/assets/captcha-letters.bin (new), src/desktop/assets/captcha-letters.LICENSE.txt (new)
     covers:   c-1
     depends:  -
     contract: - the converter reads Python bytes reprs with \x, \n, \', \" and \\ escapes; one mis-decoded escape fails the inflate or the shape count
               - a shape listed under two letters is left out of the output: the committed file holds 7,715 shapes for 18 letters, and a synthetic two-letter shape is absent
               - the converter fails on a string that is not all 0 and 1, instead of skipping it
               - the licence file holds the MIT text, upstream's copyright line and URL; deleting it fails the spec
```
One-off script that takes the upstream folder as an argument and is never run in the build. Output: packed bits with their lengths, compressed. Upstream strings are matched after decompression, so zlib differences cannot matter.

```
t-4  Add the captcha wait table
     files:    src/lib/server/db/captcha-wait.schema.ts (new), src/lib/server/db/schema.ts,
               drizzle/0014_captcha_wait.sql (new, generated, with its drizzle/meta files), src/lib/server/db/migrate.spec.ts
     covers:   c-4, c-6
     depends:  -
     contract: - a second insert for the same shop is refused by the primary key
               - upgrading a filled 0013 database keeps every existing row unchanged and adds an empty captcha_wait
```
One row per shop: shop (primary key), product id, since, last_try_at, notified_at. No image, answer, token or page text has a column.

```
t-5  Refuse queued turns while held
     files:    src/lib/server/shops/http-client.ts, http-client.spec.ts, types.ts, types.spec.ts   [all under shops/]
     covers:   c-6
     depends:  -
     contract: - a request queued behind another, with the hold set while it waits, never calls fetch and rejects 'held'; checking only at enqueue time fails the test
               - a redirect chain held between hops does not request the next hop
               - a held slot never runs its task, and the next turn still runs
```
request() and slot() take `mayStart`, asked immediately before each send. types.ts gains client error kind 'held', failure reason 'held' (never stored or reported) and stage 'captcha'.

```
t-6  Open the policy for captcha images only
     files:    src/desktop/browser-policy.ts, src/desktop/browser-policy.spec.ts
     covers:   c-1, c-3, c-8
     depends:  -
     contract: - permitOnce(url) lets exactly that URL load once: a second request, another path on the host, or the redirect it answers with is refused
               - an image from an allowed host loads for the registered solve window's webContents id and is refused for the hidden browser's
               - permitOnce refuses any host off the static list, http:, a port and userinfo
               - in the solve window, a sub-frame, pop-up, download, permission or off-Amazon navigation is still refused
```
Also keeps the test-origin rule: with one set, nothing else loads.

```
t-7  Add the captcha bridge
     files:    src/lib/server/captcha-bridge.ts (new), src/lib/server/captcha-bridge.spec.ts (new)
     covers:   c-1, c-3
     depends:  -
     contract: - a second copy of the module reads what the first published (two bundles)
               - with nothing published, read() returns undefined and does not throw
```
What main publishes: `read(imageUrl, {signal})` gives an answer, null or 'stopped'; `open(url)` opens the solve window; `isOpen()`. Globals pattern of browser-bridge.ts, no imports.

```
t-8  Let a notification click run an action
     files:    src/lib/server/notify-bridge.ts, src/desktop/notifier.ts, src/desktop/notifier.spec.ts
     covers:   c-3
     depends:  -
     contract: - a click on a notice with onClick runs it once and does not also navigate the app window
               - onClick that resolves false, throws or rejects falls back to clickPath, so a click is never dead
               - notices without onClick behave as before
```

### Wave 2

```
t-9  Recognise the exact captcha form
     files:    src/lib/server/shops/amazon/captcha-form.ts (new), captcha-form.spec.ts (new), wall.ts, wall.spec.ts   [under shops/amazon/]
     covers:   c-1, c-8
     depends:  t-2
     contract: - each single change to synthetic-captcha gives null: POST method, another action path, off-Amazon action, an extra visible or unknown hidden input, a password, textarea, select or iframe, two images, two forms, an image off the static hosts
               - sign-in, puzzle and changed-form fixtures give null from both the captcha and the button-only recogniser
               - the submit URL holds only amzn, amzn-r and field-keywords; an answer that is not 6 capital letters throws a fixed message without the answer
               - the recorded button-only wall is still pressed; with a textarea or select added it is not
```
Returns the image URL and a function building the GET submit URL, or null. Also tightens clickThroughFrom, which today ignores textarea, select and extra forms.

```
t-10 Match captcha letters exactly
     files:    src/desktop/captcha-match.ts (new), src/desktop/captcha-match.spec.ts (new),
               src/desktop/testing/captchas/ (new: grey-pixel copies of upstream's 6 distinct samples, plus the source JPEG for t-26)
     covers:   c-1
     depends:  t-3
     contract: - the sample pixels give KRJNBY, UGXGMM, BPXHGH and KMGMXE; both notsolved samples give null
               - a letter wrapped round the edge (7 boxes) is joined in the right order: UGXGMM fails otherwise
               - one flipped pixel gives null, never another letter
               - blank, all-black, 1-pixel-wide and 5-letter images give null without throwing
               - a missing, truncated or corrupt letters file gives null for every image and one fixed log line, never a failed startup
```
Pure: grey pixels and sizes in, answer or null out. Letters load on first use. Fixture source and licence are noted beside the files.

```
t-11 Own the captcha wait state
     files:    src/lib/server/captcha-wait.ts (new), captcha-wait.spec.ts (new), captcha-hold.ts (new), captcha-hold.spec.ts (new)
     covers:   c-4, c-5, c-6
     depends:  t-4
     contract: - two open() calls in the same tick leave one row, and only the first reports 'opened'
               - held() is true synchronously once open() is called, before the row is written; if the write fails it stays true and is written on the next retry
               - a result carrying the epoch from before a clear() cannot open a new wait
               - clear() deletes the row and, in the same batch, makes every blocked watch due again (reason and last-checked null); a batch that fails leaves both as they were, and still held
               - load() after a restart restores the hold; with no row, it resets old 'blocked' watches (upgrade from 0.2.3)
```
captcha-hold.ts is the synchronous in-memory flag, with no db import, so the shop code and adapter:check CLI can read it. captcha-wait.ts is the only writer. Active only where a captcha bridge is published.

```
t-12 Share one policed shop session
     files:    src/desktop/shop-session.ts (new), shop-session.spec.ts (new), browser-fetcher.ts, browser-fetcher.spec.ts
     covers:   c-3, c-8
     depends:  t-6
     contract: - whichever asks first, hidden browser or solve window, the policy and user agent are on the partition before any load, and are installed once
               - nothing calls fromPartition until the first use, so a normal launch still makes no partition
```
Moves the lazy partition setup out of createBrowserFetcher; the fetcher's behaviour is otherwise unchanged.

```
t-13 Judge when a captcha is solved
     files:    src/lib/server/shops/amazon/solve-page.ts (new), solve-page.spec.ts (new)
     covers:   c-4
     depends:  t-2
     contract: - 'solved' only for the asked-for product's own page, not a wall, with status 2xx or 404
               - a 503 error page, sign-in page, help page and chrome-error page are never 'solved'
               - another amazon.co.uk page reached by submitting the captcha gives 'confirm' (load the product once more); the same page reached by a link gives 'elsewhere'
```
Pure: URL, status, html, whether a captcha was just submitted.

### Wave 3

```
t-14 Read captcha images in main
     files:    src/desktop/captcha-reader.ts (new), src/desktop/captcha-reader.spec.ts (new)
     covers:   c-1, c-7
     depends:  t-7, t-10, t-12
     contract: - a body over the byte cap, a non-JPEG, or a JPEG whose header declares an oversized image is refused before the decoder is called
               - a redirect, a non-200 answer, a decode error and an empty image each give null (a used try), with no URL or bytes in any log line
               - quitting or the time limit gives 'stopped', not null, so quitting never hands a captcha to the user
               - the only request made is the one permitted image URL, on the shop partition
```
Uses the partition session's fetch and an injected nativeImage decoder, converts to Pillow's greyscale, then calls the matcher. The image never leaves main.

```
t-15 Solve captchas inside the check
     files:    src/lib/server/shops/amazon/adapter.ts, adapter.spec.ts, src/lib/server/shops/index.ts
     covers:   c-1, c-6, c-8
     depends:  t-5, t-7, t-9, t-11
     contract: - right answer first time: the price is an ordinary success, with one submit
               - at most two images: wrong+right succeeds; wrong+wrong, unreadable+wrong and unreadable+unreadable end blocked at 'captcha' with 2, 1 and 0 submits
               - an unknown robot check ends blocked at 'captcha' with 0 images read and 0 submits; a sign-in page is an ordinary failure that starts no wait
               - alternating captcha and button-only walls end within a fixed number of loads
               - a second check waiting for the browser makes no load once the first has met a captcha: the hold is set before the lane is released
               - a held check returns 'held' whichever step it had reached, short-link lookup included
               - probe mode makes no plain request and reads no captcha
```
Extends checkInBrowser. The image read is a client.slot turn, so it keeps the queue and gap. Submitting is a page load of the form's GET URL with a referer, as the button press is today. checkUrl reads the hold and bridge itself on every call, so no caller can forget the gate.

```
t-16 Record, hold and release checks
     files:    src/lib/server/checks.ts, src/lib/server/checks.spec.ts
     covers:   c-5, c-6
     depends:  t-5, t-11
     contract: - checkNow and checkDue while held make no claim and no check call; checkNow answers 'captcha_waiting', even inside the 15-minute cooldown
               - a check that comes back 'held' writes no failure row, alert or report, and leaves the watch due with its claim cleared
               - a blocked result that settles after a clear is treated as held, so the watch never shows 'blocked' with nothing waiting
               - a blocked result outside Electron (stage 'wall') is recorded exactly as today
```

```
t-17 Save watches added while waiting
     files:    src/lib/server/watches.ts, src/lib/server/watches.spec.ts
     covers:   c-6
     depends:  t-5, t-11
     contract: - an add while held stores the watch with its target, no check, no history row and no last-checked time
               - an add whose own check meets the captcha, or is held part-way, is kept too and left due
               - a duplicate added while held is still refused as already watched
               - a short link added while held makes no request and asks for the full product link
```

```
t-18 Send one captcha notification
     files:    src/lib/server/alerts/captcha-notice.ts (new), captcha-notice.spec.ts (new), alerts.ts, alerts.spec.ts   [under alerts/]
     covers:   c-2, c-3
     depends:  t-8, t-11
     contract: - three watches meeting the same wait, and two sends racing, show one notification
               - Desktop on with failed checks off still sends; Desktop off sends nothing and leaves the wait unnotified
               - a refused send, or a crash before notified_at is saved, is tried again later; a delivered one never is, also after a restart
               - with failed checks on, the desktop does not also get 'Check failed' for the captcha, while ntfy and email still do
               - the text is fixed: no product, URL or page content
               - a click opens the solve window for the wait's product; if nothing waits any more, it opens the app
```

```
t-19 Build the solve window
     files:    src/desktop/solve-window.ts (new), src/desktop/solve-window.spec.ts (new)
     covers:   c-3, c-4
     depends:  t-6, t-12, t-13
     contract: - a second open() focuses the live window and makes no second one; after a close it loads the page afresh
               - a URL the policy refuses opens no window
               - 'solved' awaits the clear, then closes; if the clear rejects, the window stays open and says so by a fixed message
               - a solve reported twice clears once; a page that settles after the user closed the window clears nothing
               - a failed load or a crashed page shows a fixed message and closes, never a blank window
               - no error text, title or URL from the page is logged
```
Normal visible window on the shop partition, sandboxed, with a fixed title. 'confirm' reloads the product at most once per submission.

### Wave 4

```
t-20 Try once every 24 hours
     files:    src/lib/server/scheduler.ts, src/lib/server/scheduler.spec.ts
     covers:   c-6
     depends:  t-11, t-15, t-16, t-18
     contract: - while held, a pass checks nothing; at 24 h it makes exactly one browser check; a resume, a queued pass and a restart do not add another
               - the try is stamped before the request, so a crash during it does not repeat it
               - a last try in the future (clock moved back) is reset to now, so the wait never exceeds 24 h more
               - a page from Amazon, unavailable or not found included, clears the wait and queues a pass; a robot check, parse failure or network failure keeps it waiting with no notification, failure row or report
               - no try while the solve window is open
               - a captcha met mid-pass stops the rest of that pass
```
Each pass also retries an unsent notification.

```
t-21 Say why a watch is waiting
     files:    src/lib/watch-view.ts, src/lib/watch-view.spec.ts
     covers:   c-5
     depends:  t-16
     contract: - while a captcha waits, a due watch says checks are paused, not 'overdue'
               - a watch reset by a clear shows its price as last known and is never 'at or below target' until it is checked
               - without a waiting captcha, no desktop watch gets the blocked label; outside the desktop it reads as today
```

### Wave 5

```
t-22 Show the Solve captcha button
     files:    src/lib/components/SolveCaptcha.svelte (new), SolveCaptcha.svelte.spec.ts (new),
               src/routes/+page.server.ts, src/routes/+page.svelte, src/routes/watches/[id]/+page.server.ts, src/routes/watches/[id]/+page.svelte,
               e2e/action-endpoints.ts, and the two page.server.spec.ts files
     covers:   c-5, c-6
     depends:  t-7, t-16, t-17, t-18, t-21
     contract: - with a wait, both pages show one button; without one, or outside the desktop app, neither does
               - Check now while waiting shows the message and the button, not a cooldown or a failure
               - the solve action calls open() once with the server's own product URL; nothing posted can change that URL
               - open() returning false shows a message, and a stale button with nothing waiting refreshes the page
               - while the button shows, the page refreshes itself, so it goes away after a solve without a click; polling stops once it has
               - action-endpoints.spec fails if the new action is not listed for the cross-site test
```
Over the 5-file guide, but it is one component mounted on two pages; splitting it would leave an untested half.

```
t-23 Wire the wait into the server
     files:    src/hooks.server.ts, src/hooks.server.spec.ts, src/lib/server/runtime-bridge.ts, src/lib/server/runtime-bridge.spec.ts
     covers:   c-2, c-4
     depends:  t-11, t-18, t-20
     contract: - the wait is loaded before the scheduler's first pass: a restart with a wait makes no request
               - a wait left unnotified by a crash is notified at startup, also with the scheduler disabled
               - captchaCleared() clears first, then requests a pass; if a pass is running, one follow-up is queued
               - a wait that fails to load is logged by error type, and startup goes on
```

### Wave 6

```
t-24 Wire the reader and window into main
     files:    src/desktop/main.ts, main.spec.ts, server.ts, server.spec.ts, lifecycle.ts   [under src/desktop/]
     covers:   c-3, c-4
     depends:  t-14, t-19, t-23
     contract: - the captcha bridge is published before the handler import
               - quitting stops the image read and closes the solve window before the scheduler; an open() after quit starts does nothing
               - a launch with no captcha creates no partition and no second window
               - under the e2e origin the solve URL is moved to that origin, and a packaged app ignores the variable
```

```
t-25 Prove nothing from a captcha leaks
     files:    src/lib/server/captcha-leak.spec.ts (new), src/lib/server/shops/http-client.ts, src/lib/server/shops/registry.ts
     covers:   c-7
     depends:  t-14, t-15, t-18, t-23
     contract: - sentinel answer, image URL, token and page text go through solved, failed, timed-out, crashed and thrown runs; none appears in console output, database rows, report events, the diagnostics text or notifications
               - an error thrown with the submit URL in its message is recorded without it (crashed() copies raw text today, and http-client quotes an invalid URL)
               - a report for an unsolved captcha has kind blocked and stage 'captcha' and no new key path
               - a solved one leaves one fixed log line and no report
```

```
t-27 Prove the server flow end to end
     files:    src/lib/server/captcha-flow.spec.ts (new)
     covers:   c-1, c-2, c-4, c-5, c-6
     depends:  t-20, t-22, t-23
     contract: - three due watches, unsolvable captcha: one notification, one blocked watch, and no request after the captcha is met
               - Check now, an add, a resume and a scheduler pass all run at once while held: the request record stays empty
               - after captchaCleared(), every waiting watch and the added one is checked in the next pass and none is blocked
               - open() is never called unless a click or the Solve action asked for it
               - a solved captcha run gives a price row identical in shape to a plain check's
```
Real database, scheduler, adapter and client over fake fetch and fake bridges.

### Wave 7

```
t-26 Prove it in the real app, document it
     files:    e2e/desktop/captcha.e2e.ts (new), e2e/desktop/seed-child.ts, src/desktop/testing/shop-server.ts, README.md, scripts/readme.spec.ts
     covers:   c-1, c-3, c-4, c-8
     depends:  t-22, t-24
     contract: - Electron's own decoder reads the sample JPEG as KRJNBY through the bridge: a decoder difference fails here
               - with a seeded wait, no window opens by itself; the Solve button and the recorded notification's click each open one, showing the image
               - typing the answer closes the window, deletes the wait and makes the blocked watch due
               - after a relaunch with a wait still stored, the window opens on a fresh page
               - navigation off the shop origin, pop-ups and image requests from the hidden browser are refused in the request record
               - readme.spec fails if the README still says the app never solves a captcha, or drops the amazoncaptcha credit
```
PR CI only: it opens windows, so it never runs on the developer's Mac. Scheduler stays off and no server check runs, because the server's plain fetch would go to the live shop. The rechecks are t-27's.

## Coverage

| Criterion | Tasks |
|---|---|
| c-1 | t-3, t-6, t-7, t-9, t-10, t-14, t-15, t-26, t-27 |
| c-2 | t-2, t-18, t-23, t-27 |
| c-3 | t-6, t-7, t-8, t-12, t-18, t-19, t-24, t-26 |
| c-4 | t-4, t-11, t-13, t-19, t-23, t-24, t-26, t-27 |
| c-5 | t-11, t-16, t-21, t-22, t-27 |
| c-6 | t-4, t-5, t-11, t-15, t-16, t-17, t-20, t-22, t-27 |
| c-7 | t-14, t-25 |
| c-8 | t-2, t-6, t-9, t-12, t-15, t-26 |

All 8 covered. Locked decisions: ignored_captcha in t-20, captcha_solver in t-3 and t-10, solve_tries in t-15, captcha_notice_switch in t-18.

## Judgment calls

- **Where the hold is enforced:** at the moment each request is sent, inside the client queue, plus before the claim. Rejected checking only in the callers, because a check already queued would still reach Amazon.
- **Where the image is read:** in main, returning only the answer. Rejected decoding in the page (cross-origin images taint a canvas) and matching in the server bundle (image bytes would cross into it for no gain).
- **How the image is fetched:** a one-time permit for one exact URL. Rejected allowing images in the hidden browser, which would undo phase 08's rule.
- **Ambiguous letters:** dropped, so the image counts as unreadable. Rejected upstream's first-match, because a wrong submit costs more than a skipped one.
- **Exact matching only:** rejected nearest-match scoring, which would turn unreadable images into wrong answers.
- **What 'solved' means:** the product page itself was reached. Rejected "no longer a wall", because an offline page or the captcha page's own help link would clear the wait.
- **What reaches the user:** any robot check left at the end of the browser phase, a returning button-only wall included. Rejected waiting only on image captchas, which would leave 'blocked' showing with no button.
- **Clearing a wait:** makes watches due and requests a pass. Rejected a separate recheck list, which a crash could lose.
- **The 24-hour try does not solve captchas:** it only looks whether Amazon has dropped it. Rejected two more solve tries a day, since the captcha is already handed over. The spec does not settle this; confirm it.
- **Short links added during a wait are refused** with a request for the full link, since naming the product needs a request. This is narrower than c-6's "a watch added meanwhile is saved"; confirm it.
- **Failed-check alerts:** the desktop skips its own for a captcha so the user gets one notification; other channels keep theirs. Rejected silencing all of them.
- **Notification delivery:** a crash at the wrong moment may repeat it once but never lose it, as price alerts already do. Rejected marking it before sending.
- **Past 'blocked' rows in a watch's history stay:** c-5 is read as the watch's current state. Rejected rewriting history.
- **Puzzle pages may not work in the solve window** if they need hosts off the existing list or sub-frames. I kept the list, because c-3 limits the window to amazon.co.uk pages; the 24-hour try still covers that user.
