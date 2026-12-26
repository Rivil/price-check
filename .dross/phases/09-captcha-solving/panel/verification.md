# Phase 09 draft: verification lens

Method: each criterion's ideal contract was written first (section "Ideal contracts"), then the smallest task that makes it testable. Where a criterion could only be proven by hand or by a windowed run, the design was changed until a vitest spec could prove it.

Standing rules, every task: no live shop request (r-01); fixtures scrubbed and gitleaks-clean (r-02); pnpm lint and pnpm check observed green before the commit (r-04). Anything that opens a window is PR-CI evidence only.

## Facts checked for this draft

- The matcher port works. A throwaway headless-Chromium script decoded upstream's sample images through a canvas and ran a JS port of the algorithm: `notcorrupted.jpg` = KRJNBY, `corrupted.png` = UGXGMM, `corrupted_1.png` = BPXHGH, `corrupted_2.png` = KMGMXE (the answers in upstream's own tests); `notsolved.jpg` and `notsolved_1.jpg` = unreadable.
- All 7,723 stored strings inflate to plain 0/1 text. 4 of them appear under two different letters, so 7,719 are distinct. Packed to bits they are 780 kB, about 177 kB gzipped. Comparing inflated bits removes the "another zlib gives other bytes" problem.
- Electron decodes with the same engine family as headless Chromium, but that is not proof for `nativeImage`; t-24 checks it in PR CI.
- `session.webRequest` holds one listener per session, and the hidden browser and the solve window must share the partition (the cookie that clears the captcha lives there). So one policy must tell the two windows apart by `webContentsId`.
- Amazon's form is a GET, so an answer is submitted by loading a URL, as phase 08 does for the button-only wall. Nothing is typed or clicked in a page.
- `.gitleaks.toml` has no 09 row, and 09 has a spec.toml, so `gitleaks-config.spec` is red on this branch now.

## Ideal contracts (criterion first)

- c-1: with a fake bridge serving a characters captcha, a real sample's pixels and then the product page, `checkUrl` returns the product's price, exactly one submit URL carries the right six letters, and no request leaves the allowed hosts.
- c-2: three watches meeting one captcha give one recorded desktop notice; the 24 h try and a restart add none.
- c-3: no window is constructed until the notice's click or the button's action runs; then exactly one is, and every non-amazon.co.uk navigation is refused.
- c-4: a judged product page closes the window, deletes the wait and requests a pass that checks every blocked and newly added watch, all before any interval has elapsed.
- c-5: for every combination of stored reason and wait state, "blocked" is displayed if and only if a wait row exists.
- c-6: with a wait row present, scheduled, Check now and add paths leave a counting client and bridge at zero calls; at 24 h exactly one hidden load happens.
- c-7: unique markers placed in the image, the answer, the form token and the page never appear in console output, sent report bytes, the diagnostics file or the database.
- c-8: for a table of forms, the set of URLs loaded after the first page is empty unless the form is one of the two recognised ones.

## Plan

```
Phase 09-captcha-solving — 25 tasks across 6 waves

Wave 1
  t-1  Allowlist 09 verify output
       files:    .gitleaks.toml
       covers:   (none)
       desc:     Add the anchored 09-captcha-solving/tests.json row after the 08 row.
                 The suite is red until it lands, so every "observed green" waits on it.
       contract: - if the row is missing, unanchored or misspelt, gitleaks-config.spec
                   'every phase allowlisted' fails (red before this task, green after)

Wave 2 (all depend on t-1)
  t-2  Open the draft PR for CI
       files:    (none)
       covers:   (none)
       desc:     Draft PR into milestone/v0.2; ci.yml runs only on PRs into main and
                 milestone/**. Same pattern as 08's t-2.
       contract: - if the PR targets anything but milestone/v0.2, `gh pr checks` lists nothing
                   and the task is not done
                 - observed: every ci.yml job green on the t-1 commit, as the baseline

  t-3  Pack the letter shapes into the repo
       files:    scripts/pack-captcha-letters.ts (new), scripts/pack-captcha-letters.spec.ts (new),
                 src/lib/server/shops/amazon/captcha/letters.json (new),
                 src/lib/server/shops/amazon/captcha/LICENSE-amazoncaptcha.txt (new)
       covers:   c-1
       desc:     The script takes a folder of upstream JSON files, parses each Python bytes repr
                 with a strict parser (never eval), inflates it and writes, per letter, one gzipped
                 base64 blob of (bit length, packed bits) records. A string filed under two letters
                 is dropped. Run once on the scratchpad copy; output and MIT licence are committed.
       contract: - if a \n, \r, \t, \\, \' or \xNN escape is decoded wrongly, spec 'bytes repr' fails
                   (table, plus a repr delimited by double quotes)
                 - if an entry that is not 0/1 text or does not inflate is skipped silently,
                   'refuses bad data' fails (the script must exit non-zero and write nothing)
                 - if a string filed under two letters survives under either,
                   'ambiguous shapes are dropped' fails
                 - if letters.json does not hold exactly 18 letters and 7,715 shapes with lengths
                   from 176 to 1287 bits, 'committed data' fails
                 - if the licence file lacks 'MIT License' or the upstream copyright line,
                   'licence kept' fails
                 - if the blobs trip gitleaks, the PR's gitleaks job fails

  t-4  Recognise exactly two robot-check forms
       files:    src/lib/server/shops/amazon/wall.ts, wall.spec.ts, classify.ts, classify.spec.ts,
                 fixtures/manifest.ts, fixtures/synthetic-puzzle.html (new),
                 fixtures/synthetic-sign-in.html (new), fixtures/synthetic-captcha-changed.html (new)
                 (all under src/lib/server/shops/amazon/)
       covers:   c-8, c-1
       desc:     robotCheck(root) returns none, button {url}, characters {imageUrl, answerUrl(text)}
                 or other. characters needs: method GET; action exactly /errors/validateCaptcha or
                 /errors_page/validateCaptcha on www.amazon.co.uk; only hidden amzn and amzn-r plus
                 one text input field-keywords; one img at https on a listed Amazon image host under
                 /captcha/. Any extra control is other. The button rule gets the same strictness.
                 classify learns the puzzle page's markers. Size exception: two sources, one layer.
       contract: - if synthetic-captcha is not 'characters' with its own image URL, wall.spec fails
                 - if any one change to that form still gives 'characters' (POST, another action path
                   or host, a second text input, a password/file/checkbox/select/textarea control,
                   an unknown hidden name, field-keywords renamed, no img, two imgs, an img on
                   another host or outside /captcha/, a button with name or formaction),
                   'changed form' fails (one row per change)
                 - if a select, textarea or formaction added to recorded-captcha-continue still
                   gives a press URL, 'button-only stays button-only' fails
                 - if synthetic-puzzle or synthetic-captcha-changed is not 'other', or is not
                   classified blocked, fixtures.spec and classify.spec fail
                 - if synthetic-sign-in is 'button' or 'characters', or counts as a robot check,
                   'a sign-in page is no captcha' fails
                 - if answerUrl accepts anything but six letters A-Z, or drops amzn or amzn-r,
                   'answer URL' fails
                 - if a recorded product fixture stops being 'none', fixtures.spec fails

  t-5  Add captcha stages, check mode and solved flag
       files:    src/lib/server/shops/types.ts, types.spec.ts, src/desktop/report-event.spec.ts,
                 src/desktop/report-log.spec.ts
       covers:   c-7
       desc:     ADAPTER_STAGES gains 'captcha' (handed to the user) and 'captcha_solved' (the app
                 solved it; diagnostics only). CheckResult gains optional captcha: 'solved'.
                 CheckDeps gains optional mode: 'probe'. No new report field, so the locked consent
                 text stays true.
       contract: - if ADAPTER_STAGES is not the old nine followed by these two, types.spec fails
                 - if a blocked check at 'captcha' builds an event whose stage tag is missing, or
                   whose key paths leave REPORT_KEYS, report-event.spec fails
                 - if either stage is lost on the diagnostics round trip, report-log.spec fails

  t-6  Add the captcha_wait table with its migration
       files:    src/lib/server/db/captcha-wait.schema.ts (new), captcha-wait.schema.spec.ts (new),
                 src/lib/server/db/schema.ts, src/lib/server/db/migrate.spec.ts,
                 drizzle/0014_captcha_wait.sql (generated, with meta/0014_snapshot.json and
                 meta/_journal.json)
       covers:   c-4, c-6
       desc:     One row per shop (primary key shop): page_url, started_at, last_try_at,
                 notified_at (null until the notice is sent). The row's existence is the wait.
       contract: - if a second row for one shop can be inserted, schema spec 'one wait per shop' fails
                 - if upgrading a 0013 database with watches and failures changes any row, or starts
                   with a wait, migrate.spec 'upgrade 0013->0014' fails
                 - if the snapshot does not match the schema, 'schema matches snapshot' fails

  t-7  Extend the browser and notify bridges
       files:    src/lib/server/browser-bridge.ts, browser-bridge.spec.ts,
                 src/lib/server/notify-bridge.ts, src/desktop/notifier.ts, src/desktop/notifier.spec.ts
       covers:   c-1, c-3
       desc:     BrowserBridge gains optional readImage(url, {referer, signal}) -> {width, height,
                 grey} or a refusal, and optional openSolveWindow(url, judge), where judge(page)
                 answers 'keep', 'reload' or 'cleared'. A notice's clickPath may resolve to null:
                 the click was handled, so the app window is not opened.
       contract: - if a clickPath resolving to null calls the click handler, notifier.spec
                   'null opens nothing' fails
                 - if a clickPath that rejects stops opening '/', the existing fallback spec fails
                 - if browser-bridge.ts gains any import, its 'no imports' check fails

  t-8  Let one image and one window through the policy
       files:    src/desktop/browser-policy.ts, src/desktop/browser-policy.spec.ts
       covers:   c-1, c-3, c-6
       desc:     Two narrow openings, everything else as before. grantImage(url) allows exactly that
                 URL (https, listed image host, /captcha/ path) until released. trustWindow(
                 webContentsId) lets only that window load images from the page and static hosts.
                 Page navigation rules stay the same for both windows.
       contract: - if the hidden window can load any image without a grant, 'no media' fails
                 - if a grant admits another path, query, host or a second URL, or still works after
                   release, 'one image exactly' fails
                 - if grantImage accepts http, a userinfo URL, an unlisted host or a path outside
                   /captcha/, 'grant refused' fails
                 - if a trusted window may load an image from any other host, a font, media, a
                   sub-frame, a pop-up, a download or a main frame off amazon.co.uk, the
                   'solve window' table fails
                 - if a request with no or another webContentsId gets the solve window's rights,
                   'rights belong to one window' fails
                 - if, with a test origin, any Amazon image host is allowed, 'a test origin
                   replaces Amazon' fails (r-01)

  t-9  Show blocked only while a captcha waits
       files:    src/lib/watch-view.ts, src/lib/watch-view.spec.ts, src/lib/watch-history.ts,
                 src/lib/watch-history.spec.ts
       covers:   c-5
       desc:     toWatchView, checkStatus and timeline take {desktop, captchaWaiting}. In the desktop
                 app with no wait, a stored 'blocked' reads as waiting for its next check, not as
                 blocked or failed. The desktop timeline says 'Amazon asked for a captcha'. Outside
                 the desktop app the wording is unchanged.
       contract: - for the table desktop x waiting x reason (every FailureReason and null), if any
                   desktop row without a wait contains 'blocked' in any returned string, or a
                   blocked row with a wait does not say it, 'blocked iff waiting' fails
                 - if a desktop timeline row contains 'Blocked', watch-history.spec fails
                 - if a stored price is shown as current or at target for a blocked watch whose wait
                   has ended, 'the price is still the last known one' fails
                 - if the non-desktop text changes, the existing watch-view specs fail

Wave 3
  t-10 Match a captcha image to its letters        (depends t-3)
       files:    src/lib/server/shops/amazon/captcha/solve.ts (new), solve.spec.ts (new),
                 samples.spec.ts (new), pixels.ts (new), samples/ (new: notcorrupted.jpg,
                 corrupted.png, corrupted_1.png, corrupted_2.png, notsolved.jpg, metadata stripped)
       covers:   c-1
       desc:     Pure solveCaptcha({width, height, grey}) -> six letters or null: threshold <= 1,
                 split by columns, join a wrapped letter, trim, look the bits up in letters.json
                 (inflated on first use). pixels.ts holds the RGB-to-grey formula main shares.
                 samples.spec decodes the real files in headless Chromium, no page load.
       contract: - if any solvable sample does not read as KRJNBY, UGXGMM, BPXHGH or KMGMXE,
                   samples.spec fails, naming the file
                 - if notsolved.jpg gives letters instead of null, 'never guesses' fails
                 - if one of six letters is unknown and a partial answer comes back,
                   'all six or nothing' fails (one ink pixel flipped in a drawn captcha)
                 - if grey 1 is not ink or grey 2 is, 'threshold' fails
                 - if a letter split across the edges, or two touching letters, are not read from a
                   drawn image, 'wrapped' and 'touching' fail
                 - if a blank, all-black, 1x1 or 5000x5000 image, or grey of the wrong length,
                   throws or takes over 1 s, 'hostile images' fails
                 - if importing the module inflates the data before the first solve, 'lazy' fails

  t-11 Read the captcha image in main               (depends t-7, t-8)
       files:    src/desktop/shop-session.ts (new), shop-session.spec.ts (new),
                 src/desktop/browser-fetcher.ts, src/desktop/browser-fetcher.spec.ts
       covers:   c-1, c-7
       desc:     Move partition creation (policy, user agent, languages) and the size-checked page
                 read into shop-session.ts, made once and shared with t-12. readImage: grant the URL,
                 one session.fetch with redirect 'error' and the referer, 256 kB cap, decode with
                 injected nativeImage, return grey pixels, release the grant in a finally. Nothing is
                 written to disk or logged.
       contract: - if the partition is created twice, or before the first use, 'one shop session' fails
                 - if readImage requests anything but the one URL, or follows a redirect,
                   'one request' fails
                 - if the grant outlives a success, a rejection or an abort, 'grant released' fails
                 - if a body over 256 kB, a non-image or an empty decode gives pixels, 'refuses' fails
                 - if BGRA is read as RGBA, 'grey from bitmap' fails (a pure red and a pure blue pixel)
                 - if a rejected image's error text contains the URL, 'no URL in errors' fails
                 - if a load and a readImage overlap, 'one page at a time' fails
                 - if any phase 08 fetcher spec changes result, the move was not neutral

  t-13 Keep the captcha wait and gate checks        (depends t-6, t-7)
       files:    src/lib/server/captcha/wait.ts (new), wait.spec.ts (new)
       covers:   c-6, c-4, c-2
       desc:     In the desktop app, gate.run(shop, fn) takes one lane for whole checks, reads the
                 wait row, and returns {held} without calling fn while one exists. A blocked result
                 creates the row before the lane is released. Also: readWait, clearWait (idempotent),
                 claimProbe(now) (one conditional UPDATE: last_try_at is 24 h old, or in the future
                 after a clock change), claimNotice, releaseNotice. Without a browser bridge the gate
                 calls fn straight away and never writes a row.
       contract: - if two checks start together and the first is blocked, and the second's fn is
                   called at all, 'a queued check does not reach Amazon' fails
                 - if a row is written after the lane is released, that same test fails under a
                   delayed insert
                 - if fn throwing leaves the lane held, 'a crash does not wedge the lane' fails
                 - if claimProbe succeeds at 24 h - 1 ms, fails at 24 h, or succeeds twice for two
                   parallel calls, 'one try per 24 hours' fails
                 - if last_try_at lies in the future and no try is ever due, 'clock set back' fails
                 - if a second blocked result changes started_at, page_url or notified_at,
                   'one waiting captcha' fails
                 - if the wait is gone after closing and reopening the database, 'survives a restart'
                   fails
                 - if a row is written with no bridge published, 'desktop only' fails

  t-19 Record a solved captcha in diagnostics       (depends t-5)
       files:    src/lib/server/report-bridge.ts, src/desktop/reporter.ts, src/desktop/reporter.spec.ts
       covers:   c-7
       desc:     SettledCheck gains optional captcha: 'solved'. The reporter adds a blocked /
                 captcha_solved entry to the diagnostics and never sends it.
       contract: - if a solved check adds no diagnostics entry, or one with any key outside
                   REPORT_KEYS, 'solved is recorded' fails
                 - if it reaches client.send with consent given, 'solved is never sent' fails
                 - if it uses up a daily report or marks a failure streak, fails

Wave 4
  t-12 Build the solve window                       (depends t-11)
       files:    src/desktop/solve-window.ts (new), src/desktop/solve-window.spec.ts (new)
       covers:   c-3, c-4
       desc:     createSolveWindow({BrowserWindow, shopSession, policy}).open(url, judge): a visible,
                 sandboxed window on the shop partition with no preload. An open window is focused,
                 not reloaded. After each main-frame load it reads the page and asks judge: keep,
                 reload (load the product page once more) or cleared (destroy). Closing it by hand
                 changes nothing. shutdown() destroys it.
       contract: - if a BrowserWindow is constructed before open(), 'never by itself' fails
                 - if two open() calls make two windows, or the second reloads the page under the
                   user's typing, 'one window' fails
                 - if open() after a close does not call loadURL again, 'a fresh page each time' fails
                 - if webPreferences lack sandbox, contextIsolation or the shop partition, or have a
                   preload or nodeIntegration, 'locked webPreferences' fails
                 - if the policy is not installed and the window not trusted before loadURL,
                   'policy first' fails
                 - if executeJavaScript, sendInputEvent or insertText is ever called on it apart from
                   the page read, 'the app never types here' fails
                 - if 'cleared' leaves the window open, or 'keep' or a throwing judge closes it, fails
                 - if a judge answer that arrives after the user closed the window throws, or acts on
                   a newer window, 'late answer' fails
                 - if judge answering 'reload' forever loads more than once per user submit,
                   'no reload loop' fails

  t-14 Solve the captcha inside the check           (depends t-4, t-5, t-7, t-10)
       files:    src/lib/server/shops/amazon/adapter.ts, adapter.spec.ts
       covers:   c-1, c-8
       desc:     In the browser phase: characters -> readImage -> solveCaptcha -> load answerUrl with
                 the page as referer, each as a slot. At most two images per check. An unreadable
                 image uses a try, submits nothing and reloads the product page for a new one. Still
                 walled, or 'other': blocked at 'captcha'. mode 'probe' makes no plain fetch and never
                 reads an image. A solved check carries captcha: 'solved'.
       contract: - if a solved captcha followed by the product page is not a normal success with the
                   fixture's price, 'solved' fails
                 - if a third image is ever read, or a third answer submitted, 'two tries' fails
                   (rows: wrong+wrong, unreadable+wrong, wrong+unreadable, unreadable+unreadable)
                 - if an unreadable image leads to any validateCaptcha load, 'nothing is submitted'
                   fails
                 - if synthetic-sign-in, synthetic-puzzle or synthetic-captcha-changed causes any
                   load or image read after the first page, 'never submits another form' fails
                 - if sign-in is reported as blocked rather than today's landing failure, fails
                 - if a bridge without readImage throws instead of handing over, 'no image reader' fails
                 - if mode 'probe' calls client.request, reads an image or submits an answer,
                   'the 24-hour try only looks' fails
                 - if a refused, timed-out or rejected image read is not one used try, fails
                 - if a request goes to any host but amazon.co.uk and the image's own, 'sent nowhere
                   else' fails (every bridge and client URL recorded)

  t-15 Run every re-check through the gate          (depends t-5, t-13)
       files:    src/lib/server/checks.ts, checks.spec.ts, src/lib/server/scheduler.ts, scheduler.spec.ts
       covers:   c-6, c-4, c-7
       desc:     checkDue and checkNow claim, check and record inside gate.run. Check now while held
                 returns kind 'captcha' and claims nothing. In the desktop app a watch whose last
                 result is blocked is due as soon as no wait exists, unless its check is running; no
                 marker is needed and a crash loses nothing. While waiting, a pass is empty, or one
                 probe. A result that proves the page opened (success, unavailable, variant_required,
                 not_found) clears the wait and asks for a follow-up pass. A blocked result calls
                 afterCaptcha instead of afterFailure. Pass captcha through settledCheck.
       contract: - if a held Check now changes last_checked_at or check_started_at, or uses up the
                   15-minute cooldown, 'held takes no claim' fails
                 - if, while waiting, a pass over five due watches calls check() at all before 24 h, or
                   other than once at 24 h, 'paused' fails (fake clock, two passes at 24 h)
                 - if a captcha met by the first of five due watches lets check() run for the second,
                   'the pass stops' fails
                 - if after clearWait one pass does not check every blocked and never-checked watch,
                   last checked a minute ago, 'straight away' fails
                 - if a blocked watch whose check is running is claimed twice, 'one claim' fails
                 - if a probe ending fetch_failed or parse_failed clears the wait, 'an offline try
                   proves nothing' fails
                 - if a probe ending blocked calls afterFailure or resets the wait, fails
                 - if a blocked watch is due again at once outside the desktop app, 'dev server keeps
                   the interval' fails

  t-16 Save a watch added while waiting             (depends t-13)
       files:    src/lib/server/watches.ts, src/lib/server/watches.spec.ts
       covers:   c-6
       desc:     addWatch runs its check through the gate. Held with a named product: insert with no
                 last check and no history row. Held with a short link: refuse with a message asking
                 for the full product link, because naming it needs a request to Amazon.
       contract: - if an add while waiting calls check(), or is not stored, 'saved unchecked' fails
                 - if the stored row has a last check, a failure reason or a history row, fails
                 - if dueWatches does not list it first once the wait clears, fails
                 - if a short link resolves, or is refused without FULL_LINK_WHILE_WAITING, 'short
                   link' fails (counting client at zero)
                 - if a duplicate added while waiting is stored twice, the existing duplicate spec,
                   run while held, fails

  t-17 Open the window and judge its pages          (depends t-4, t-7, t-13)
       files:    src/lib/server/captcha/solve-window.ts (new), solve-window.spec.ts (new)
       covers:   c-3, c-4
       desc:     openSolveWindow(db) reads the wait: none -> '/'; else bridge.openSolveWindow(product
                 URL, judge) and null. judge: any robot check -> keep; the requested product's page
                 with a status under 500 -> clear the wait, ask the runtime for a pass, cleared; any
                 other page -> reload once, then keep. isOpen() lets the scheduler skip its 24 h try.
       contract: - if judge answers 'cleared' for synthetic-captcha, -puzzle, -captcha-changed,
                   recorded-captcha-continue or synthetic-sign-in, 'not solved yet' fails
                 - if the product page on first load (Amazon dropped the captcha) is not 'cleared',
                   'counts as solved' fails; the same for a 404 on the product's own URL
                 - if a help page or the Amazon home page clears the wait, 'another page is no proof'
                   fails
                 - if requestPass runs before the row is deleted, or not exactly once, 'order' fails
                 - if opening with no wait constructs a window, 'stale notification' fails
                 - if a page that times out the parse guard throws out of judge, fails

  t-18 Send one captcha notification                (depends t-7, t-13)
       files:    src/lib/server/alerts/channel.ts, channels.ts, desktop.ts, live.ts,
                 src/lib/server/alerts/captcha.ts (new), captcha.spec.ts (new), channels.spec.ts
       covers:   c-2, c-3
       desc:     New alert kind 'captcha': channelsFor routes it to an enabled Desktop row whatever
                 its boxes say. alertCaptcha claims notified_at, sends, and releases the claim if the
                 OS refused or Desktop is off. The first blocked check still tells non-desktop channels
                 set for failed checks; later ones tell nobody. The click calls an injected
                 openCaptcha. Size exception: one layer, small edits.
       contract: - if five blocked checks on one wait, two at the same time, show more than one notice,
                   'one notification' fails
                 - if a Desktop row with failed checks off gets no notice, 'whatever the box says' fails
                 - if a disabled Desktop row gets one, 'Desktop off is silent' fails
                 - if a Desktop row with failed checks on gets a check-failed notice as well, fails
                 - if ntfy, Resend or SMTP is ever sent kind 'captcha', 'desktop only' fails
                 - if a second captcha after a cleared one sends nothing, 'a new captcha is news' fails
                 - if the click resolves to an app path while a wait exists, or openCaptcha is called
                   before the click, 'opens on click only' fails
                 - if the notice text does not say Amazon needs the user to solve a captcha, fails

Wave 5
  t-20 Wire the server's startup                    (depends t-15, t-17, t-18)
       files:    src/hooks.server.ts, src/hooks.server.spec.ts, src/lib/server/scheduler.ts,
                 src/lib/server/scheduler.spec.ts
       covers:   c-2, c-3
       desc:     installDesktop gets openCaptcha = openSolveWindow(db). After desktop alerts are set up,
                 send a notice for a wait whose notice was never sent (the app quit in between). The
                 scheduler skips its 24 h try while the solve window is open.
       contract: - if a launch with an already-notified wait shows a notice, 'no repeat' fails
                 - if a launch with an un-notified wait shows none, 'a lost notice is sent' fails
                 - if a launch with a wait opens a window, 'never by itself' fails
                 - if the 24 h try runs while isOpen() is true, 'not under the user's hands' fails
                 - if the scheduler's hooks do not include afterCaptcha, the spec's blocked pass shows
                   no notice and fails

  t-21 Put Solve captcha on both pages              (depends t-9, t-15, t-16, t-17)
       files:    src/lib/components/CaptchaNotice.svelte (new), CaptchaNotice.svelte.spec.ts (new),
                 src/routes/+page.server.ts, src/routes/+page.svelte, src/routes/page.server.spec.ts,
                 src/routes/watches/[id]/+page.server.ts, src/routes/watches/[id]/+page.svelte,
                 src/routes/watches/[id]/page.server.spec.ts, e2e/action-endpoints.ts
       covers:   c-5, c-6, c-3
       desc:     Both loads pass the wait state to the view and show the notice only in the desktop app
                 while a captcha waits. Its button posts ?/solve. Check now, when held, says Amazon is
                 waiting for a captcha. While shown, the notice reloads page data on window focus and
                 every 15 s, so it goes away once solved. Size exception: one feature, two thin pages.
       contract: - if load returns captchaWaiting true with no bridge or no row, page.server.spec fails
                 - if a held Check now is not a 409 with the captcha message, or the page then shows no
                   Solve captcha button, fails
                 - if ?/solve with no wait throws or opens a window, fails
                 - if ?/solve is missing from ACTION_ENDPOINTS, 'every declared action is listed' fails
                 - if the notice does not reload on focus, or its timer outlives the component,
                   CaptchaNotice.spec fails (fake timers)
                 - if a held add does not say the product is saved and will be checked later, fails

  t-22 Wire main and its test seam                  (depends t-11, t-12)
       files:    src/desktop/main.ts, src/desktop/main.spec.ts
       covers:   c-3, c-4
       desc:     Build one shop session, the fetcher and the solve window; publish all three calls;
                 quit stops both windows. Under the unpackaged test origin only, openSolveWindow maps
                 www.amazon.co.uk to that origin and back for judge. Load and readImage are not mapped.
       contract: - if launch creates the partition or either window, main.spec 'made only when needed'
                   fails
                 - if quit leaves the solve window alive, 'stops the browser' fails
                 - if a packaged launch or one without the seam maps any URL, 'no mapping in a real
                   launch' fails
                 - if readImage or openSolveWindow passes the seam's gate before the app's origin is
                   known, the existing gate spec, extended to both, fails

Wave 6
  t-23 Prove the whole story in vitest              (depends t-14, t-19, t-20, t-21)
       files:    src/lib/server/captcha-flow.spec.ts (new)
       covers:   c-1, c-2, c-4, c-5, c-6, c-7, c-8
       desc:     Real adapter, real matcher, real temp database, real scheduler and routes' loads; fake
                 client, bridge, notifier and clock. No network.
       contract: - story 'solved': a sample's pixels lead to a stored price, no wait and no notice; if
                   any of the three is off, it fails
                 - story 'handed over': three due watches, an unreadable captcha; if there is not
                   exactly one notice and one wait, or watches two and three reach the bridge, it fails
                 - story 'restart': database reopened, module state reset; if the wait is gone, or a
                   Check now or an add reaches Amazon, it fails
                 - story 'solved by the user': judge gets the product page; if any of the three watches
                   plus the added one is not checked with no time passing, or a view still says
                   'blocked', it fails
                 - story 'ignored for three days': if the bridge does not see exactly three loads, one
                   per 24 h, or a second notice appears, it fails
                 - 'no marker leaves': markers in the image URL, form token, answer and page text; if
                   one appears in console output, sent report bytes, the diagnostics text or any
                   database column, it fails; the test first checks that its scan finds a planted marker

  t-24 Prove the windows in PR CI                   (depends t-2, t-22, t-20, t-21)
       files:    src/desktop/testing/shop-server.ts, e2e/desktop/seed-child.ts, e2e/desktop/launch.ts,
                 e2e/desktop/captcha.e2e.ts (new)
       covers:   c-1, c-2, c-3, c-4, c-5
       desc:     Shop server serves a captcha page, sample images and an answer check. Seed a waiting
                 captcha. Scheduler off, so no check runs. PR CI only, on all three systems.
       contract: - if readImage's pixels for each solvable sample do not solve to its known answer in
                   real Electron, 'nativeImage matches' fails (this also proves the image grant works
                   with session.fetch)
                 - if a launch with a seeded wait opens a second window, 'never by itself' fails
                 - if clicking Solve captcha, or the recorded notification, does not show one window
                   with a loaded image (naturalWidth > 0), it fails
                 - if typing the answer and submitting does not close the window, remove the button and
                   remove 'blocked' from the page without a manual reload, it fails
                 - if a wrong answer closes the window, it fails
                 - if closing and reopening, or relaunching, shows the earlier page rather than a new
                   request in the shop log, 'fresh page' fails
                 - if a link or script in the captcha page reaches the second origin, it fails
                 - if main's request record holds an allowed request off the test origin, it fails (r-01)

  t-25 Ship the credit and update the docs          (depends t-3, t-22)
       files:    scripts/package-desktop.ts, scripts/package-desktop.spec.ts, README.md,
                 scripts/readme.spec.ts, ARCHITECTURE.md
       covers:   c-1
       desc:     Ship LICENSE-amazoncaptcha.txt in the packaged app; credit the project in README.
                 Replace README's "never ... types anything or solves a captcha" paragraph, which this
                 phase makes false. Add the ARCHITECTURE entry.
       contract: - if APP_FILES does not match the licence file on disk, package-desktop.spec fails
                 - if README still says the app never solves a captcha, or does not name amazoncaptcha
                   and MIT, readme.spec fails (assertions added here)
```

Wave totals: 1 + 8 + 4 (t-10, t-11, t-13, t-19) + 6 (t-12, t-14, t-15, t-16, t-17, t-18) + 3 (t-20, t-21, t-22) + 3 (t-23, t-24, t-25) = 25. t-15 and t-20 both edit scheduler.ts, in that order.

## Coverage

| Criterion | Tasks | Decisive proof |
|---|---|---|
| c-1 | t-3, t-4, t-7, t-8, t-10, t-11, t-14, t-23, t-24, t-25 | samples.spec (real images), t-14 'solved', t-24 'nativeImage matches' |
| c-2 | t-13, t-18, t-20, t-23, t-24 | t-18 'one notification', t-23 'ignored for three days' |
| c-3 | t-7, t-8, t-12, t-17, t-18, t-20, t-21, t-22, t-24 | t-12 'never by itself', t-8 'solve window' table, t-24 |
| c-4 | t-6, t-12, t-13, t-15, t-17, t-22, t-23, t-24 | t-15 'straight away', t-23 'solved by the user' |
| c-5 | t-9, t-21, t-23, t-24 | t-9 'blocked iff waiting' |
| c-6 | t-6, t-8, t-13, t-15, t-16, t-21, t-23 | t-13 'a queued check does not reach Amazon', t-15 'paused' |
| c-7 | t-5, t-11, t-15, t-19, t-23 | t-23 'no marker leaves' |
| c-8 | t-4, t-14, t-23 | t-14 'never submits another form' |

All 8 criteria are covered. t-1 and t-2 cover none; they make the other results observable.

Edges: concurrency (c-6) in t-13 and t-15; boundary (c-4) in t-13, t-15 and t-17; adjacency (c-8) in t-4 and t-14.

Not proven by any task: how often the matcher reads today's real Amazon captchas. The samples are upstream's. The spec already defers this to 10-release-v0-2.

## Judgment calls

- Submit the answer by loading the form's GET URL. Rejected: typing and clicking in the page. The URL can be checked in vitest and c-8 becomes a list of loaded URLs.
- Match in the server's adapter, with main returning only pixels. Rejected: matching in main. The matcher stays pure and the letter data stays out of the main bundle.
- Decode with nativeImage in main. Rejected: a canvas in the page (a cross-origin image blocks pixel reads) and a hand-written JPEG decoder (large, and the <= 1 threshold depends on exact decoding).
- Prove real images in vitest by decoding them in headless Chromium. Rejected: leaving all image proof to PR CI, and committing only pre-decoded pixels, which nobody could check against the image.
- Commit re-packed bit strings, not upstream's files. Rejected: copying the 2.5 MB of Python reprs, which would need a repr parser at run time. Same shapes, same source, licence kept.
- Drop the 4 shapes filed under two letters. Rejected: picking one, which could submit a wrong answer. A drop costs one try at most.
- One lane around whole checks, with the wait read inside it. Rejected: checking the wait before queueing, which lets an already queued check reach Amazon. Cost: a second Check now waits for the check in progress.
- "Blocked and no wait" means due now. Rejected: a list of waiting watches or resetting last_checked_at; both can be lost in a crash and the second erases a displayed time.
- The 24-hour try only looks. Rejected: letting it solve; the two tries were spent, and the decision asks only whether the captcha is gone. It may still press the button-only wall.
- Only a page that proves the product URL opened clears a wait. Rejected: any non-captcha page; a help link or an offline try would resume checks wrongly.
- A sign-in page is not treated as a captcha: nothing is submitted, no wait starts, and the check fails as it does today. Rejected: sending it to the user, because checks are logged-out by design. c-8's wording could be read either way, so the judge should confirm this one.
- A short link added while waiting is refused with a clear message. Rejected: storing it unnamed, since watch.product_id is required. This narrows c-6's "a watch added meanwhile is saved", so the judge should confirm it too.
- A failed-check alert on ntfy or email still goes out for the first watch that meets a captcha. Rejected: silence, because those users asked for failed checks and have no captcha notice.
- 'captcha_solved' is a stage in the diagnostics only. Rejected: a new report field, which would break the locked consent wording.
- The solve window's test origin is mapped in main under the existing unpackaged seam. Rejected: no mapping, which would leave button-to-closed-window unproven anywhere.
