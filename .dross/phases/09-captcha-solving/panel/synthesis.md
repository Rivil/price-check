# Synthesis: 09-captcha-solving

Merged from three independent drafts: risk (27 tasks, 7 waves), mvp (12 tasks, 5 waves), verification (25 tasks, 6 waves).

Facts settled from the repo or the upstream data, not by vote:

- Upstream data: 18 letters, 7,723 strings, 7,719 distinct, 4 filed under two letters (E/F, H/U, H/N, T/Y), so 7,715 usable shapes of 176 to 1,287 bits. Recounted by script; the three drafts' figures agree.
- `checkUrl` (`src/lib/server/shops/index.ts`) builds its deps field by field, so a new check mode is dropped unless that file changes. Verification's adapter task misses it; risk and mvp list it.
- `addWatch` has no after-failure hook. Verification sends the notice only from the re-check path, so an add that is first to meet the captcha would notify nobody. mvp's and risk's rule, "opening the wait sends the notice", is used instead.
- `crashed()` (`src/lib/server/shops/registry.ts`) copies raw error text into a stored message, as risk says.
- `src/desktop/assets/**/*` already ships in the package, so a licence placed there needs no packaging change (risk). Verification's `scripts/package-desktop.ts` edit is not needed.
- `captcha_wait` can't come from the watches: `watch.product_id` is NOT NULL and unique, which is also why a short link can't be stored unresolved.
- `CHECK_INTERVAL_HOURS` may be up to 168, so the 24-hour try can't rely on a watch being due.
- `no-direct-fetch.spec` bans `playwright` under `shops/`, but skips `*.spec.ts`: a sample spec there may launch headless Chromium. CI's test job installs Chromium already.
- Electron documents `toBitmap()`'s pixel format as platform-dependent, so the byte order has to be proven on all three systems in CI.

## Scores

Scale 1 (weak) to 5 (strong).

| Dimension | Draft | Score | Why |
|---|---|---|---|
| Criteria coverage | risk | 5 | All 8, and every failure mode has one named owner; shares the c-6 short-link gap |
| Criteria coverage | mvp | 4 | All 8, same c-6 gap; an unsent notice is never retried; leaves open whether the daily try may solve |
| Criteria coverage | verification | 4 | All 8, same c-6 gap; an add that meets the captcha first sends no notice |
| Test-contract specificity | risk | 4 | Concrete and adversarial, but few name the spec or test that fails |
| Test-contract specificity | mvp | 4 | Names spec and test; some contracts bundle several failures |
| Test-contract specificity | verification | 5 | One failure per contract, named test, boundary values (24 h - 1 ms, 256 kB, 5000x5000) |
| Granularity | risk | 2 | 27 tasks; bridge, form, reader and window each split to one or two files |
| Granularity | mvp | 3 | Fewest tasks, but t-11 spans 11 files over three layers and t-9 and t-7 have 6 each |
| Granularity | verification | 3 | Sensible seams; an allowlist task, a PR task and a two-file main task are too small |
| Wave correctness | risk | 3 | Dependencies hold, but 7 waves; t-26 is listed after t-27 |
| Wave correctness | mvp | 4 | Five waves, no file clash; t-10 in wave 3 could not use the pages |
| Wave correctness | verification | 3 | Sound order, but a whole wave waits on a one-line allowlist edit; t-20 re-edits t-15's scheduler |

Skeleton: **verification**. Its contracts can be used almost as written, its single lane around whole checks closes the queued-check race in one place, and "blocked and no wait means due" can't be lost in a crash. mvp supplied the merges, risk the missing failure modes.

## Merged plan

Standing rules for every task: no live shop request (r-01); fixtures scrubbed and gitleaks-clean (r-02); no private infrastructure detail (r-03); `pnpm lint` and `pnpm check` observed green before the commit (r-04). Anything that opens an app window is evidence from PR CI only. Headless Chromium inside vitest opens no window and may run locally.

```
Phase 09-captcha-solving — 21 tasks across 5 waves

Wave 1
  t-1  Allowlist 09 and open the draft PR            [risk+verification; mvp folds the row into its matcher]
       files:      .gitleaks.toml
       covers:     (none; makes the other results observable)
       depends_on: -
       desc:       Add the anchored 09-captcha-solving/tests.json row after the 08 row. Commit, push, open a
                   DRAFT PR into milestone/v0.2, since ci.yml runs only on PRs into main and milestone/**.
                   Run this first: the unit suite is red on this branch until the row lands.
       contract:   - if the row is missing, unanchored or misspelt, gitleaks-config.spec 'every phase
                     allowlisted' fails (red before this task, green after)
                   - if the PR targets anything but milestone/v0.2, `gh pr checks` lists nothing and the task
                     is not done
                   - observed: every ci.yml job green on this commit, as the baseline for t-21

  t-2  Pack the letter shapes, keep the licence      [verification+risk]
       files:      scripts/pack-captcha-letters.ts (new), scripts/pack-captcha-letters.spec.ts (new),
                   src/lib/server/shops/amazon/captcha/letters.json (new, generated),
                   src/desktop/assets/captcha-letters.LICENSE.txt (new)
       covers:     c-1
       depends_on: -
       desc:       One-off script: takes the upstream training_data folder as an argument, parses each Python
                   bytes repr with a strict parser (never eval), inflates it, and writes per letter one
                   compressed base64 blob of (bit length, packed bits). A string filed under two letters is
                   dropped. Never run by the build. The licence sits in src/desktop/assets because that folder
                   already ships in the package.
       contract:   - if a \n, \r, \t, \\, \', \" or \xNN escape is decoded wrongly, 'bytes repr' fails (a table,
                     plus a repr delimited by double quotes)
                   - if an entry that does not inflate, or is not all 0 and 1, is skipped silently, 'refuses bad
                     data' fails: the script must exit non-zero and write nothing
                   - if a string filed under two letters survives under either, 'ambiguous shapes are dropped' fails
                   - if letters.json does not hold exactly 18 letters and 7,715 shapes of 176 to 1,287 bits,
                     'committed data' fails
                   - if the licence file lacks the MIT text, upstream's copyright line or its URL, 'licence kept' fails
                   - if the blobs trip gitleaks, the PR's gitleaks job fails

  t-3  Recognise exactly two robot-check forms       [verification, detection from risk]
       files:      src/lib/server/shops/amazon/wall.ts, wall.spec.ts, classify.ts, classify.spec.ts,
                   fixtures/manifest.ts, fixtures/synthetic-puzzle.html (new), fixtures/synthetic-sign-in.html (new),
                   fixtures/synthetic-captcha-changed.html (new)   [all under src/lib/server/shops/amazon/]
       covers:     c-1, c-2, c-8
       depends_on: -
       desc:       robotCheck(root) returns none, button {url}, characters {imageUrl, answerUrl(text)} or other.
                   characters needs: the page's only form, method GET, action exactly /errors/validateCaptcha or
                   /errors_page/validateCaptcha on www.amazon.co.uk; hidden amzn and amzn-r plus one text input
                   field-keywords and nothing else; one https image on a listed Amazon image host under /captcha/.
                   The button-only rule gets the same strictness (today it ignores select, textarea and other
                   forms). On a page without #productTitle, captcha markers in form actions, script, iframe and
                   image URLs, ids and titles also count as a robot check. Size exception: two sources, one
                   layer; the rest are fixtures.
       contract:   - if synthetic-captcha is not 'characters' with its own image URL, wall.spec 'the known captcha' fails
                   - if any one change to that form still gives 'characters' (POST, another action path or host, a
                     second form, a second text input, a password, file, checkbox, select, textarea or iframe, an
                     unknown hidden name, field-keywords renamed, no image, two images, an image on another host
                     or outside /captcha/, a button with name or formaction), 'changed form' fails, one row per change
                   - if a select, textarea or formaction added to recorded-captcha-continue still gives a press URL,
                     or the unchanged recording gives none, 'button-only stays button-only' fails
                   - if synthetic-puzzle (no validateCaptcha form, none of today's phrases) or
                     synthetic-captcha-changed is not 'other' and classified blocked, classify.spec fails
                   - if synthetic-sign-in is 'button' or 'characters', or counts as a robot check, 'a sign-in page
                     is no captcha' fails
                   - if a priced page whose review text or script URL says 'captcha' loses its price, or a recorded
                     product fixture stops being 'none', classify.spec and fixtures.spec fail (a false positive
                     here would pause every check)
                   - if answerUrl accepts anything but six letters A-Z, drops amzn or amzn-r, or throws a message
                     containing the answer, 'answer URL' fails

  t-4  Add the captcha_wait table                    [all three]
       files:      src/lib/server/db/captcha-wait.schema.ts (new), src/lib/server/db/captcha-wait.schema.spec.ts (new),
                   src/lib/server/db/schema.ts, src/lib/server/db/migrate.spec.ts, drizzle/0014_captcha_wait.sql
                   (generated by drizzle-kit, with drizzle/meta/0014_snapshot.json and drizzle/meta/_journal.json)
       covers:     c-4, c-6
       depends_on: -
       desc:       One row per shop: shop (primary key), page_url (the product page, never the captcha URL),
                   started_at, last_try_at, notified_at (null until the notice was shown). The row's existence is
                   the wait. No column for an image, answer, token or page text.
       contract:   - if a second row for one shop can be inserted, 'one wait per shop' fails
                   - if upgrading a filled 0013 database changes any existing row, or starts with a wait,
                     migrate.spec 'upgrade 0013->0014' fails
                   - if the snapshot does not match the schema, 'schema matches snapshot' fails

  t-5  Record met and solved captchas in diagnostics [verification t-5+t-19]
       files:      src/lib/server/shops/types.ts, types.spec.ts, src/lib/server/report-bridge.ts,
                   src/desktop/reporter.ts, src/desktop/reporter.spec.ts, src/desktop/report-event.spec.ts,
                   src/desktop/report-log.spec.ts
       covers:     c-7
       depends_on: -
       desc:       ADAPTER_STAGES gains 'captcha' (handed to the user) and 'captcha_solved' (diagnostics only).
                   CheckResult and SettledCheck gain optional captcha: 'solved'. CheckDeps gains optional
                   mode: 'probe'. The reporter adds a blocked / captcha_solved entry to the diagnostics and never
                   sends it. No new report field, so the consent text stays true. Three small source edits.
       contract:   - if ADAPTER_STAGES is not the old nine followed by these two, types.spec 'stages' fails
                   - if a blocked check at 'captcha' builds an event without its stage tag, or with a key path
                     outside REPORT_KEYS, report-event.spec fails
                   - if either stage is lost on the diagnostics round trip, report-log.spec fails
                   - if a solved check adds no diagnostics entry, or one with a key outside REPORT_KEYS, 'solved is
                     recorded' fails
                   - if it reaches client.send with consent given, uses up a daily report or marks a failure
                     streak, 'solved is never sent' fails

  t-6  Extend the browser and notify bridges         [verification+mvp]
       files:      src/lib/server/browser-bridge.ts, browser-bridge.spec.ts, src/lib/server/notify-bridge.ts,
                   src/desktop/notifier.ts, src/desktop/notifier.spec.ts
       covers:     c-1, c-3
       depends_on: -
       desc:       BrowserBridge gains three optional members: readImage(url, {referer, signal}) -> {width, height,
                   bgra} or a refusal; openSolveWindow(url, judge) -> whether it opened, where judge(page) answers
                   'keep', 'reload' or 'cleared'; solveWindowOpen(). A notice's clickPath may resolve to null: the
                   click was handled, so the app window is not opened.
       contract:   - if a clickPath resolving to null calls the click handler, notifier.spec 'null opens nothing' fails
                   - if a clickPath that rejects stops opening '/', the existing fallback spec fails
                   - if clickPath runs before a click, 'only on click' fails
                   - if a second copy of browser-bridge.ts can't read what the first published, or the file gains any
                     import, browser-bridge.spec fails

  t-7  Let one image and one window through the policy   [verification+risk]
       files:      src/desktop/browser-policy.ts, src/desktop/browser-policy.spec.ts
       covers:     c-1, c-3, c-8
       depends_on: -
       desc:       Two narrow openings, all else as before. grantImage(url) allows exactly one request for exactly
                   that URL (https, listed Amazon image host, /captcha/ path) until released, whatever resource
                   type Electron gives it. trustWindow(webContentsId) lets only that window load images from the
                   page and static hosts. Page navigation rules are the same for both windows.
       contract:   - if the hidden window can load any image without a grant, 'no media' fails
                   - if a grant admits another path, query, host, a second request or the redirect it answers with, or
                     still works after release, 'one image exactly' fails
                   - if grantImage accepts http, a port, a userinfo URL, an unlisted host or a path outside /captcha/,
                     'grant refused' fails
                   - if a trusted window may load an image from any other host, a font, media, a sub-frame, a pop-up,
                     a download, a permission or a main frame off amazon.co.uk, the 'solve window' table fails
                   - if a request with no or another webContentsId gets the solve window's rights, 'rights belong to
                     one window' fails
                   - if any Amazon host is allowed while a test origin is set, 'a test origin replaces Amazon' fails (r-01)

  t-8  Show blocked only while a captcha waits       [verification+risk]
       files:      src/lib/watch-view.ts, src/lib/watch-view.spec.ts, src/lib/watch-history.ts,
                   src/lib/watch-history.spec.ts
       covers:     c-5, c-6
       depends_on: -
       desc:       toWatchView, checkStatus and timeline take an optional {desktop, captchaWaiting}; without it they
                   read as today, so existing callers still compile. In the desktop app with no wait, a stored
                   'blocked' reads as waiting for its next check. While a captcha waits, a due watch says checks are
                   paused, not overdue. The desktop timeline says 'Amazon asked for a captcha'.
       contract:   - for the table desktop x waiting x reason (every FailureReason and null): if a desktop row without
                     a wait contains 'blocked' in any returned string, or a blocked row with a wait does not say it,
                     'blocked iff waiting' fails
                   - if a held, long-due watch reads 'overdue', 'paused, not overdue' fails
                   - if a desktop timeline row contains 'Blocked', watch-history.spec fails
                   - if a stored price is shown as current or at target for a blocked watch whose wait has ended,
                     'the price is still the last known one' fails
                   - if the non-desktop text changes, the existing specs fail

Wave 2
  t-9  Match a captcha image to its letters          [verification+risk+mvp]
       files:      src/lib/server/shops/amazon/captcha/solve.ts (new), solve.spec.ts (new), samples.spec.ts (new),
                   samples/ (new: notcorrupted.jpg, corrupted.png, corrupted_1.png, corrupted_2.png, notsolved.jpg,
                   metadata stripped, source noted beside them)   [under src/lib/server/shops/amazon/captcha/]
       covers:     c-1
       depends_on: t-2
       desc:       Pure solveCaptcha({width, height, bgra}) -> six letters or null: Pillow's greyscale formula, black
                   at <= 1, split by columns, join a letter wrapped round the edge (7 boxes), trim white, look the
                   bits up exactly in letters.json (inflated on first use). samples.spec decodes the real files in
                   headless Chromium with no page load.
       contract:   - if notcorrupted.jpg, corrupted.png, corrupted_1.png or corrupted_2.png does not read KRJNBY,
                     UGXGMM, BPXHGH and KMGMXE, samples.spec fails naming the file
                   - if notsolved.jpg gives letters instead of null, 'never guesses' fails
                   - if one flipped pixel gives another letter or a partial answer, 'all six or nothing' fails
                   - if grey 1 is not ink or grey 2 is, 'threshold' fails; if BGRA is read as RGBA, 'grey from
                     bitmap' fails (one red, one blue pixel)
                   - if a letter split across the edges, or two touching letters, are not read from a drawn image,
                     'wrapped' and 'touching' fail
                   - if a blank, all-black, 1x1 or 5000x5000 image, or a buffer of the wrong length, throws or takes
                     over 1 s, 'hostile images' fails
                   - if damaged letter data throws instead of making every image unreadable, 'damaged data' fails
                   - if importing the module inflates the data, 'lazy' fails; if plain node can't import it
                     (adapter:check runs under type stripping, so JSON needs an import attribute), 'loads in the CLI' fails
                   - if package.json gains a dependency, 'no new package' fails

  t-10 Read the captcha image in main                [verification+risk]
       files:      src/desktop/shop-session.ts (new), src/desktop/shop-session.spec.ts (new),
                   src/desktop/browser-fetcher.ts, src/desktop/browser-fetcher.spec.ts
       covers:     c-1, c-3, c-7
       depends_on: t-6, t-7
       desc:       Move partition set-up (policy, user agent, languages) and the size-checked page read into
                   shop-session.ts, made once and shared with t-12. readImage: grant the URL, one session.fetch on
                   the shop partition with redirect 'error', 256 kB cap, check the JPEG header's size, decode with
                   an injected nativeImage, return the bitmap, release the grant in a finally. Nothing is written to
                   disk or logged.
       contract:   - if the partition is created twice, before the first use, or used before the policy and user agent
                     are on it, whichever of the hidden browser and solve window asks first, 'one shop session' fails
                   - if readImage requests anything but the one URL, or follows a redirect, 'one request' fails
                   - if the grant outlives a success, a rejection or an abort, 'grant released' fails
                   - if a body over 256 kB, a non-JPEG, a header declaring an oversized image, a non-200 answer or an
                     empty decode gives pixels, 'refuses' fails; for the first three the decoder must not be called
                   - if quitting gives anything but 'stopped', 'stopped is not unreadable' fails
                   - if error text or a log line contains the URL or bytes, 'no URL in errors' fails
                   - if a load and a readImage overlap, 'one page at a time' fails
                   - if any phase 08 fetcher spec changes result, the move was not neutral

  t-11 Keep the captcha wait and gate checks         [verification, notice and late-result rules from mvp+risk]
       files:      src/lib/server/captcha/wait.ts (new), src/lib/server/captcha/wait.spec.ts (new)
       covers:     c-2, c-4, c-6
       depends_on: t-4, t-6
       desc:       In the desktop app gate.run(shop, fn) takes one lane for whole checks, reads the wait row and
                   returns {held} without calling fn while one exists. A blocked result creates the row before the
                   lane is released, then calls one registered wait listener (not awaited), whichever path ran the
                   check. Also readWait, clearWait (idempotent), claimProbe(now) (one conditional UPDATE: last_try_at,
                   or started_at before any try, is 24 h old), markNotified. Without a browser bridge the gate calls
                   fn straight away and never writes a row.
       contract:   - if two checks start together, the first is blocked and the second's fn is called at all, 'a queued
                     check does not reach Amazon' fails, also under a delayed insert
                   - if the insert fails and the next check is let through, 'an unsaved wait still holds' fails: the
                     hold stays in memory and the insert is retried
                   - if fn throwing leaves the lane held, 'a crash does not wedge the lane' fails
                   - if the listener runs other than once per wait, or not for a check run by an add, 'one opening' fails
                   - if a second blocked result changes started_at, page_url or notified_at, 'one waiting captcha' fails
                   - if a try still running when the wait is cleared comes back blocked and opens a new wait, 'a late
                     result opens nothing' fails
                   - if claimProbe succeeds at 24 h - 1 ms, fails at 24 h, or succeeds twice for two parallel calls,
                     'one try per 24 hours' fails
                   - if last_try_at lies in the future and no try is ever due, 'clock set back' fails (reset to now)
                   - if the wait is gone after reopening the database, 'survives a restart' fails
                   - if a row is written with no bridge published, 'desktop only' fails

Wave 3
  t-12 Build the solve window and wire main          [verification t-12+t-22, merged as in mvp t-8]
       files:      src/desktop/solve-window.ts (new), src/desktop/solve-window.spec.ts (new), src/desktop/main.ts,
                   src/desktop/main.spec.ts
       covers:     c-3, c-4
       depends_on: t-10
       desc:       A visible, sandboxed window on the shop partition, no preload, fixed title. An open window is
                   focused, not reloaded. After each main-frame load it reads the page and asks judge: keep, reload
                   or cleared (close). Closing it by hand changes nothing. A failed first load closes it and answers
                   false. main.ts builds one shop session, the fetcher and this window, publishes all bridge calls,
                   and quit stops both windows. Under the unpackaged test origin only, openSolveWindow maps
                   www.amazon.co.uk to that origin and back for judge; load and readImage are not mapped.
       contract:   - if a BrowserWindow is constructed before openSolveWindow(), 'never by itself' fails
                   - if two calls make two windows, or the second reloads the page under the user's typing, 'one window' fails
                   - if opening after a close does not call loadURL again, 'a fresh page each time' fails
                   - if a URL the policy refuses opens a window, 'refused URL' fails
                   - if webPreferences lack sandbox, contextIsolation or the shop partition, or have a preload or
                     nodeIntegration, 'locked webPreferences' fails
                   - if the policy is not installed and the window not trusted before loadURL, 'policy first' fails
                   - if executeJavaScript, sendInputEvent or insertText is called on it apart from the page read, 'the
                     app never types here' fails
                   - if 'cleared' leaves the window open, or 'keep' or a throwing judge closes it, 'closes when solved' fails
                   - if a judge answer arriving after the user closed the window throws or acts on a newer window,
                     'late answer' fails
                   - if 'reload' loads more than once per user submit, 'no reload loop' fails
                   - if a failed first load or a crashed page leaves a blank window, or logs the page's URL, title or
                     error text, 'load failed' fails
                   - if launch creates the partition or either window, main.spec 'made only when needed' fails
                   - if quit leaves the solve window alive, or an open after quit starts makes one, 'stops the browser' fails
                   - if a packaged launch, or one without the seam, maps any URL, 'no mapping in a real launch' fails
                   - if readImage or openSolveWindow passes the seam's gate before the app's origin is known, the
                     existing gate spec, extended to both, fails

  t-13 Solve the captcha inside the check            [verification+risk]
       files:      src/lib/server/shops/amazon/adapter.ts, src/lib/server/shops/amazon/adapter.spec.ts,
                   src/lib/server/shops/index.ts
       covers:     c-1, c-7, c-8
       depends_on: t-3, t-5, t-6, t-9
       desc:       In the browser phase: characters -> readImage -> solveCaptcha -> load answerUrl with the page as
                   referer, each a turn in the client's queue. At most two images per check. An unreadable image uses
                   a try, submits nothing and reloads the product page for a new one. Still walled, or 'other':
                   blocked at 'captcha'. mode 'probe' makes no plain fetch and never reads an image. A solved check
                   carries captcha: 'solved'. index.ts passes the mode on. A throw in this phase becomes a fixed
                   message, because the registry's crash handler copies raw error text.
       contract:   - if a solved captcha followed by the product page is not a normal success with the fixture's price
                     and one submit, 'solved' fails
                   - if a third image is read or a third answer submitted, or wrong+wrong, unreadable+wrong,
                     wrong+unreadable and unreadable+unreadable end other than blocked at 'captcha' with 2, 1, 1 and 0
                     submits, 'two tries' fails
                   - if an unreadable image leads to any validateCaptcha load, 'nothing is submitted' fails
                   - if synthetic-sign-in, synthetic-puzzle or synthetic-captcha-changed causes any load or image read
                     after the first page, 'never submits another form' fails
                   - if a sign-in page is reported as blocked rather than as today's landing failure, the same table fails
                   - if alternating captcha and button-only walls do not end within a fixed number of loads, 'no wall
                     loop' fails
                   - if a bridge without readImage throws instead of handing over, 'no image reader' fails
                   - if a refused or timed-out image read is not one used try, or a stop by quitting is reported as
                     blocked, 'image read ended' fails
                   - if mode 'probe' calls client.request, reads an image or submits an answer, or checkUrl drops the
                     mode, 'the 24-hour try only looks' fails
                   - if a request goes to any host but amazon.co.uk and the image's own, 'sent nowhere else' fails
                   - if an error thrown with the submit URL in its message reaches the result, 'keeps the answer to
                     itself' fails

  t-14 Run every re-check through the gate           [verification+risk]
       files:      src/lib/server/checks.ts, src/lib/server/checks.spec.ts, src/lib/server/scheduler.ts,
                   src/lib/server/scheduler.spec.ts
       covers:     c-4, c-5, c-6, c-7
       depends_on: t-5, t-11
       desc:       checkDue and checkNow claim, check and record inside gate.run. Check now while held returns kind
                   'captcha' and claims nothing. In the desktop app a watch whose last result is blocked is due as
                   soon as no wait exists, unless its check is running; no marker is needed and a crash loses
                   nothing. While waiting, a pass checks nothing, or makes the one 24-hour try in mode 'probe' on the
                   wait's own watch, else the oldest-checked one, due or not. A try that proves the page opened
                   (success, unavailable, variant_required, not_found) is recorded as a normal check, clears the wait
                   and asks for a follow-up pass; any other ending keeps the wait and records nothing. The scheduler
                   takes injected hooks: solveWindowOpen (skip the try) and retryNotice (called each pass while a
                   wait exists). The solved flag is passed to the report bridge.
       contract:   - if a held Check now changes last_checked_at or check_started_at, or answers with the 15-minute
                     cooldown, 'held takes no claim' fails
                   - if, while waiting, a pass over five due watches calls check() at all before 24 h, or other than
                     once at 24 h, 'paused' fails (fake clock, two passes at 24 h, one restart)
                   - if no watch is due at 24 h (168-hour interval) and no try is made, 'a try needs no due watch' fails
                   - if a captcha met by the first of five due watches lets check() run for the second, 'the pass stops' fails
                   - if after clearWait one pass does not check every blocked and never-checked watch, last checked a
                     minute ago, 'straight away' fails; this includes 'blocked' rows left by 0.2.3
                   - if a blocked watch whose check is running is claimed twice, 'one claim' fails
                   - if a try ending fetch_failed or parse_failed clears the wait, 'an offline try proves nothing' fails
                   - if a try that keeps the wait writes a failure row, sends an alert or a report, or changes the
                     notified time, 'a quiet try' fails
                   - if the try is not stamped before its request, 'a crash does not repeat the try' fails
                   - if the try runs while solveWindowOpen() is true, 'not under the user's hands' fails
                   - if a blocked watch is due again at once outside the desktop app, 'dev server keeps the interval' fails

  t-15 Save a watch added while waiting              [verification+risk]
       files:      src/lib/server/watches.ts, src/lib/server/watches.spec.ts
       covers:     c-6
       depends_on: t-5, t-11
       desc:       addWatch runs its check through the gate. Held with a named product: insert with its target, no
                   last check and no history row. Held with a short link: refuse with FULL_LINK_WHILE_WAITING, because
                   naming the product needs a request to Amazon (see D-1).
       contract:   - if an add while waiting calls check(), or is not stored with its target, 'saved unchecked' fails
                   - if the stored row has a last check, a failure reason or a history row, 'saved unchecked' fails
                   - if dueWatches does not list it first once the wait clears, 'first in the next pass' fails
                   - if a full-link add whose own check meets the captcha is refused, or opens no wait, 'the add meets
                     it first' fails
                   - if a full-link add that queued behind the check that met the captcha is lost, 'held part-way' fails
                   - if a short link is resolved while held, or refused without that message, 'short link' fails
                     (counting client at zero)
                   - if a duplicate added while waiting is stored twice, the existing duplicate spec, run while held, fails
                   - if an add that solved its captcha is not reported as solved, 'add records solved' fails

  t-16 Open the window and judge its pages           [verification+risk]
       files:      src/lib/server/captcha/solve-window.ts (new), src/lib/server/captcha/solve-window.spec.ts (new)
       covers:     c-3, c-4
       depends_on: t-3, t-6, t-11
       desc:       openSolveWindow(db) reads the wait: none -> '/'; else bridge.openSolveWindow(page_url, judge) and
                   null, or '/' if it did not open. judge: any robot check -> keep; the requested product's own page
                   with status 2xx or 404 -> clear the wait, ask the runtime for a pass, then cleared; any other page
                   -> reload once, then keep.
       contract:   - if judge answers 'cleared' for synthetic-captcha, -puzzle, -captcha-changed,
                     recorded-captcha-continue or synthetic-sign-in, 'not solved yet' fails
                   - if the product page on first load (Amazon dropped the captcha), or a 404 on the product's own URL,
                     is not 'cleared', 'counts as solved' fails
                   - if a help page, the home page, a 503 or a browser error page clears the wait, 'another page is no
                     proof' fails
                   - if requestPass runs before the row is deleted, or not exactly once for a page reported twice,
                     'order' fails
                   - if the delete fails and the window is told 'cleared', 'not cleared, not closed' fails
                   - if opening with no wait constructs a window, 'stale notification' fails
                   - if a page that times out the parse guard throws out of judge, 'unreadable page' fails

  t-17 Send one captcha notification                 [risk+mvp, contracts from verification]
       files:      src/lib/server/alerts/captcha-notice.ts (new), src/lib/server/alerts/captcha-notice.spec.ts (new),
                   src/lib/server/alerts/alerts.ts, src/lib/server/alerts/alerts.spec.ts
       covers:     c-2, c-3
       depends_on: t-6, t-11
       desc:       sendCaptchaNotice(db, notifier, openCaptcha): fixed text, sent when the Desktop channel's row is
                   enabled whatever its two boxes say. An in-process guard stops two sends racing; notified_at is
                   saved once the OS accepted it. Not shown or not saved: the next pass tries again. The click calls
                   the injected openCaptcha. alertAfterFailure leaves out the desktop channel for a blocked result
                   while a wait exists; other channels are unchanged.
       contract:   - if five blocked checks on one wait, two at the same time, show more than one notice, 'one
                     notification' fails
                   - if a Desktop row with failed checks off gets no notice, 'whatever the box says' fails
                   - if a disabled Desktop row gets one, or is marked notified, 'Desktop off is silent' fails
                   - if a refused send is not tried again on the next pass, or a delivered one is, also after a
                     restart, 'sent once, not lost' fails
                   - if a Desktop row with failed checks on also gets a check-failed notice, or ntfy, Resend or SMTP set
                     for failed checks stops getting its own, 'no second desktop notice' fails
                   - if a second captcha after a cleared one sends nothing, 'a new captcha is news' fails
                   - if openCaptcha is called before the click, or the click opens the app while the window opened,
                     'opens on click only' fails
                   - if the text does not say Amazon needs the user to solve a captcha, or holds a product, URL or page
                     content, 'fixed text' fails

Wave 4
  t-18 Wire the server's startup                     [verification+risk]
       files:      src/hooks.server.ts, src/hooks.server.spec.ts
       covers:     c-2, c-3, c-6
       depends_on: t-14, t-16, t-17
       desc:       When a browser bridge is published: register sendCaptchaNotice as the wait listener with
                   openCaptcha = openSolveWindow(db), pass solveWindowOpen and retryNotice to the scheduler, and send
                   a notice still owed from the last run. The scheduler's check passes the mode to checkUrl.
       contract:   - if a launch with an already-notified wait shows a notice, 'no repeat' fails
                   - if a launch with an un-notified wait shows none, also with the scheduler off, 'a lost notice is
                     sent' fails
                   - if a launch with a wait opens a window or makes a request, 'never by itself' fails
                   - if the listener is registered after the scheduler's first pass, that pass's captcha shows no notice
                     and 'listener first' fails
                   - if the scheduler's check drops the 'probe' mode, 'mode reaches checkUrl' fails
                   - if any of this runs without a bridge, 'desktop only' fails
                   - if a failure while sending the owed notice stops startup, or logs more than the error type, fails

  t-19 Put Solve captcha on both pages               [verification+risk]
       files:      src/lib/components/CaptchaNotice.svelte (new), CaptchaNotice.svelte.spec.ts (new),
                   src/routes/+page.server.ts, src/routes/+page.svelte, src/routes/page.server.spec.ts,
                   src/routes/watches/[id]/+page.server.ts, src/routes/watches/[id]/+page.svelte,
                   src/routes/watches/[id]/page.server.spec.ts, e2e/action-endpoints.ts
       covers:     c-3, c-5, c-6
       depends_on: t-8, t-14, t-15, t-16
       desc:       Both loads pass the wait state to the view and show the notice only in the desktop app while a
                   captcha waits. Its button posts ?/solve. Check now, when held, says Amazon is waiting for a
                   captcha. While shown, the notice reloads page data on window focus and every 15 s, so it goes away
                   once solved. Size exception: one component on two thin pages; splitting leaves an untested half.
       contract:   - if load returns captchaWaiting true with no bridge or no row, page.server.spec fails
                   - if a held Check now is not a 409 with the captcha message, or the page then shows no Solve captcha
                     button, 'Check now while waiting' fails
                   - if ?/solve opens anything but the server's own stored page, whatever is posted, 'nothing posted
                     decides the URL' fails
                   - if ?/solve with no wait throws or opens a window, 'stale button' fails
                   - if ?/solve shows no message when the window did not open, 'could not open' fails
                   - if ?/solve is missing from ACTION_ENDPOINTS on either route, action-endpoints.spec 'every declared
                     action is listed' fails
                   - if the notice does not reload on focus, or its timer outlives the component,
                     CaptchaNotice.svelte.spec fails (fake timers)
                   - if a held add does not say the product is saved and will be checked later, 'held add' fails

Wave 5
  t-20 Prove the whole flow and document it          [all three; docs from verification+risk+mvp]
       files:      src/lib/server/captcha-flow.spec.ts (new), README.md, scripts/readme.spec.ts, ARCHITECTURE.md
       covers:     c-1, c-2, c-4, c-5, c-6, c-7, c-8
       depends_on: t-12, t-13, t-18, t-19
       desc:       Real adapter, matcher, queue, gate, scheduler, temp database and page loads; fake fetch, bridge,
                   notifier and clock. README: replace the line saying the app never types anything or solves a
                   captcha, say what the user will see, credit amazoncaptcha. ARCHITECTURE: the captcha section.
       contract:   - story 'solved': a sample's pixels lead to a stored price shaped like a plain check's, no wait and no
                     notice; if any differs, it fails
                   - story 'handed over': three due watches, two started together, an unreadable captcha; if there is
                     not exactly one notice and one wait, or watches two and three reach the bridge, it fails
                   - story 'the add meets it first': if an add that opens the wait shows no notice, it fails
                   - story 'held': Check now, an add, a resume and a pass at once; if any request is made, it fails
                   - story 'restart': database reopened, module state reset; if the wait is gone, or a Check now or an
                     add reaches Amazon, it fails
                   - story 'solved by the user': judge gets the product page; if any of the three watches plus the added
                     one is not checked with no time passing, or a view still says 'blocked', it fails
                   - story 'ignored for three days': if the bridge does not see exactly three loads, one per 24 h, or a
                     second notice appears, it fails
                   - after each story: if a watch reads 'blocked' with no wait row, it fails
                   - 'no marker leaves': markers in the image URL, form token, answer and page text, through solved,
                     failed, timed-out and thrown runs; if one appears in console output, sent report bytes, the
                     diagnostics text, a notice or any database column, it fails. The test first checks that its scan
                     finds a planted marker
                   - if README still says the app never solves a captcha, or does not name amazoncaptcha and MIT,
                     readme.spec fails (assertions added here)

  t-21 Prove the windows in PR CI                    [verification+mvp+risk]
       files:      src/desktop/testing/shop-server.ts, e2e/desktop/seed-child.ts, e2e/desktop/launch.ts,
                   e2e/desktop/captcha.e2e.ts (new)
       covers:     c-1, c-2, c-3, c-4, c-5
       depends_on: t-1, t-9, t-12, t-18, t-19
       desc:       The loopback shop serves a captcha page, t-9's sample images and an answer check. Seed a waiting
                   captcha and a blocked watch. Scheduler off and no server check runs, because its plain fetch would
                   go to the live shop; the re-checks are proven in t-20. Opens windows: PR CI only, on all three
                   systems, never on the developer's Mac.
       contract:   - if readImage's pixels for each solvable sample do not solve to its known answer in real Electron on
                     macOS, Windows or Linux, 'nativeImage matches' fails (also proves the grant works with session.fetch)
                   - if a launch with a seeded wait opens a second window, 'never by itself' fails
                   - if clicking Solve captcha, or the recorded notification, does not show one window with a loaded
                     image (naturalWidth > 0), 'the user can see it' fails
                   - if typing the answer and submitting does not close the window, and remove the wait, the button and
                     'blocked' from the page without a manual reload, 'the user can solve it' fails
                   - if a wrong answer closes the window, 'a wrong answer keeps it open' fails
                   - if closing and reopening, or relaunching, shows the earlier page rather than a new request in the
                     shop's log, 'fresh page' fails
                   - if a hidden load after the solve still meets the captcha, 'solved for the checks too' fails
                   - if a link or script in the captcha page reaches the second origin, or main's request record holds
                     an allowed request off the test origin, the record check fails (r-01)
```

Same-wave file check: no file appears twice within a wave.

Coverage:

| Criterion | Tasks |
|---|---|
| c-1 | t-2, t-3, t-6, t-7, t-9, t-10, t-13, t-20, t-21 |
| c-2 | t-3, t-11, t-17, t-18, t-20, t-21 |
| c-3 | t-6, t-7, t-10, t-12, t-16, t-17, t-18, t-19, t-21 |
| c-4 | t-4, t-11, t-12, t-14, t-16, t-20, t-21 |
| c-5 | t-8, t-14, t-19, t-20, t-21 |
| c-6 | t-4, t-8, t-11, t-14, t-15, t-18, t-19, t-20 |
| c-7 | t-5, t-10, t-13, t-14, t-20 |
| c-8 | t-3, t-7, t-13, t-20 |

8 of 8 covered; c-6 has the gap in D-1. Locked decisions: ignored_captcha in t-11 and t-14, captcha_solver in t-2 and t-9, solve_tries in t-13, captcha_notice_switch in t-17.

## Disagreements

Entries marked "agreed" are not splits between the drafts. All three (or all that addressed it) made the same choice, but it narrows or interprets the spec, so it needs a ruling.

### User-visible

**D-1. Short link added while a captcha waits (agreed; gap in c-6) — user-visible**
- What: c-6 says "a watch added meanwhile is saved". All three drafts refuse a short link (amzn.eu, amzn.to) during a wait and ask for the full product link. mvp and verification both ask for a ruling, and risk asks to confirm.
- Default: refuse, with a message that says why (t-15). Full product links are saved as c-6 promises. A short link whose own check is the first to meet the captcha is also refused, as failed short links are today.
- Why it matters: read strictly, c-6 is not met. Finding out which product a short link names takes a request to Amazon, which c-6 also forbids, and `watch.product_id` is required and unique. Saving it would need a separate list of unresolved links that no draft planned. Either accept the exception in the spec, or add that work.

**D-2. May the 24-hour try solve the captcha? — user-visible**
- What: risk and verification say it only looks whether Amazon has dropped the captcha. mvp sends the same check past the gate and never says that solving is off, so as written it could read and submit up to two more answers a day.
- Default: only looks; it may still press the button-only wall (t-13, t-14).
- Why it matters: letting it solve could end some waits without the user, but it repeats wrong answers daily. solve_tries hands over after two images because repeated wrong answers look like a bot.

**D-3. What counts as an unknown robot check — user-visible**
- What: risk treats any captcha marker (form action, script, iframe or image URL, id, title) on a page without a product title as one. mvp and verification add only the puzzle page's own markers.
- Default: risk's wider rule, with the product-title guard (t-3).
- Why it matters: the repo has no recorded puzzle page, so narrow markers would be guesses, and a miss is recorded as an ordinary failure with no notice, against c-2. The wider rule's cost is that a false match pauses every check until the user opens the window or the next 24-hour try.

**D-4. A notification that was not delivered — user-visible**
- What: mvp notifies once when the wait opens and never retries. verification marks it sent first, takes the mark back if refused, and tries again only at the next launch. risk marks it after delivery and retries on every pass.
- Default: risk's (t-17, t-18). Turning Desktop back on during a wait therefore sends the notice at the next pass.
- Why it matters: a crash at the wrong moment can repeat the notice once, where c-2 says one. The other order can lose it, and then every price alert stops with nobody told.

**D-5. Where the Solve button lives — user-visible**
- What: risk and verification put it on the watchlist and the watch page. mvp puts a banner on every page, settings included, through the layout and a /captcha route.
- Default: the two pages (t-19).
- Why it matters: the banner is harder to miss, and c-5 only says "the app then shows" a button. But the layout load is documented as reading no database, so the banner needs an in-memory copy of the wait, plus a new POST route.

**D-6. 'Blocked' in a watch's past history — user-visible**
- What: verification rewords old timeline rows in the desktop app to 'Amazon asked for a captcha'. risk leaves them, reading c-5 as the current state only. mvp does not mention them.
- Default: reword on display; stored rows are untouched (t-8).
- Why it matters: c-5 says "no watch shows 'blocked'" once nothing waits. Leaving the rows breaks that on the watch page if read literally.

**D-7. What counts as solved — user-visible**
- What: risk needs the requested product's page with status 2xx or 404. verification accepts any status under 500. mvp names no status. For other pages, risk treats a page reached by submitting differently from one reached by a link; verification reloads once whatever the cause; mvp reloads only from the home page.
- Default: risk's statuses with verification's simpler single reload (t-16).
- Why it matters: too loose, and an error page resumes checks into the captcha. Too strict, and the window won't close. All three share one hole: if Amazon redirects that product to a different product, no page ever counts as solved in the window. The 24-hour try has the same hole while it uses that watch. Accepting any amazon.co.uk product page as proof would close it; decide this before t-16.

**D-8. Recording that the app solved a captcha — user-visible (small)**
- What: verification adds a diagnostics entry through the report bridge. risk and mvp write one fixed log line. On an unsolved one, risk and verification add a 'captcha' stage; mvp keeps the existing 'browser' stage.
- Default: verification's entry and stages, never sent for a solved captcha (t-5).
- Why it matters: c-7 says diagnostics record that a captcha was met and whether the app solved it. A log line is not in the diagnostics file the user saves, and phase 10's hands-on check needs that fact.

**D-9. Sign-in page (agreed) — user-visible**
- What: all three submit nothing, start no wait and send no notice; the check fails as it does today. verification asks for confirmation.
- Default: as agreed (t-3, t-13).
- Why it matters: c-8 says a robot check in any other form goes to the user and then lists a sign-in page among its tests. That could be read as "hand the sign-in page to the user", which would pause every check over a page that is not a robot check.

**D-10. Puzzles that need other hosts (agreed) — user-visible**
- What: risk and mvp keep the allowed host list and no sub-frames in the solve window, and accept that such a puzzle may not draw. verification enforces the same policy without naming the effect.
- Default: list unchanged (t-7).
- Why it matters: c-2 would then ask the user to solve something the window can't show, and only Amazon dropping it ends the wait. c-3 limits pages to amazon.co.uk but says nothing about images or frames. No example is recorded to widen the list safely; phase 10's hands-on item is where it would show.

**D-11. The solve window's first load fails — user-visible (small)**
- What: risk shows a fixed message in the window and then closes it. mvp closes it and reports false, so a notification click opens the app instead. verification does not say.
- Default: mvp's, plus a message on the page when the button was used (t-12, t-16, t-19).
- Why it matters: offline, the user sees the app rather than an explanation in the captcha window.

### Internal

**D-12. Where checks are held — internal**
- What: verification puts one lane around whole checks and reads the wait inside it. risk asks a 'may start' callback before every request in the HTTP client, plus an in-memory flag. mvp does the same for each turn in the client's queue.
- Default: the lane (t-11), plus risk's rule that a wait which could not be saved still holds.
- Why it matters: the lane is one place to get right and leaves the HTTP client alone, but every caller must use the gate (t-14, t-15), and a Check now waits for the whole check in progress, not just its current request.

**D-13. How waiting watches become due — internal**
- What: risk and mvp reset the blocked watches' reason and last-checked time when the wait clears. verification derives it: blocked with no wait means due.
- Default: derived (t-14).
- Why it matters: nothing is lost in a crash, 'blocked' rows from 0.2.3 need no clean-up step, and the card keeps its real last-checked time. The cost is that every reader of a stored 'blocked' must know the wait state.

**D-14. Where the image is matched — internal**
- What: risk matches in main and only the answer reaches the server. mvp and verification decode in main and match in the server bundle.
- Default: match in the server (t-9, t-13).
- Why it matters: the matcher and the two-try rule are testable together in vitest. The pixels cross between two bundles in one process and never leave the device.

**D-15. Shape of the bridges — internal**
- What: risk adds a separate captcha bridge and an onClick on notices. mvp and verification extend the browser bridge. For clicks, mvp adds open(), and verification lets clickPath resolve to null. Pixels are BGRA in mvp, grey in verification.
- Default: extended browser bridge, BGRA, null clickPath (t-6).
- Why it matters: fewest new surfaces, and main does no arithmetic on the image, so the greyscale rule is proven in vitest.

**D-16. How the notice is routed — internal**
- What: verification adds a 'captcha' alert kind through the channel layer (four source edits). risk and mvp show it directly through the notifier.
- Default: direct, in its own module (t-17), sent when the wait opens rather than from the re-check path.
- Why it matters: fewer files, and it covers an add that meets the captcha first.

**D-17. Converting the letter data — internal**
- What: risk and verification commit the conversion script with a spec. mvp commits only the converted data. risk uses a binary file, the others JSON.
- Default: script and JSON (t-2).
- Why it matters: without the script nobody can check that the committed shapes match upstream.

**D-18. Local proof on real images — internal**
- What: verification decodes the sample files in headless Chromium inside vitest. risk commits pre-decoded pixels. mvp reads PNGs with a small reader and leaves the JPEG to CI.
- Default: headless Chromium (t-9), with t-21 proving Electron's own decoder.
- Why it matters: the JPEG path is tested before a push, and nobody has to trust pre-decoded pixels.

**D-19. End-to-end proof of the solve button — internal**
- What: risk and verification map amazon.co.uk to the test origin in main, under the existing unpackaged seam. mvp adds no mapping and drives the bridge directly.
- Default: map (t-12, t-21).
- Why it matters: without it, nothing proves the path from button to closed window. The cost is test-only code in main, pinned by a spec that a packaged launch never maps.

**D-20. Task boundaries — internal**
- What: the allowlist row is its own task in risk and verification, and part of the matcher in mvp. Only verification has a draft-PR task. The solve window and main's wiring are one task in mvp, two elsewhere. The app wiring is one task in mvp, two or three elsewhere. The leak proof is its own task in risk, with registry and client edits, and part of the flow spec elsewhere.
- Default: allowlist and draft PR together (t-1); window with main (t-12); startup and pages apart (t-18, t-19); leak proof in the flow spec (t-20), with the raw-error fix in the adapter (t-13).
- Why it matters: t-1 must run first although nothing formally depends on it except t-21, because the suite is red until it lands.
