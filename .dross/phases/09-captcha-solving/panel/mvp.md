# Draft plan: MVP lens

Shape of the solution, in five lines:
- Both allowed forms are GETs, so the app never types into a page. It *loads* the form's URL with the answer in it, exactly as phase 08 presses the button-only wall.
- Main decodes the image (Electron `nativeImage`) and hands raw pixels over the existing browser bridge. Recognising, matching and submitting live in the server bundle, where vitest can prove them.
- One database row says "a captcha is waiting". An in-memory gate mirrors it synchronously, and every check asks the gate.
- The solve window uses the hidden browser's partition, so a captcha solved there is solved for the checks too.
- Clearing the wait resets every blocked watch to "due" and asks the scheduler for a pass. There is no second re-check mechanism.

Feasibility was checked while drafting with a throwaway port of the upstream matcher (scratchpad only). All 7,723 stored shapes inflate to plain 0/1 strings, 7,719 of them distinct. Matching on the inflated string (not the zlib bytes) solves upstream's PNG samples: `corrupted.png` UGXGMM, `corrupted_1.png` BPXHGH, `corrupted_2.png` KMGMXE. Four strings are filed under two different letters. Repacked, the data is about 0.9 MB. The JPEG path was not checked: it needs Electron.

```
Phase 09-captcha-solving — 12 tasks across 5 waves

Wave 1
  t-1  Port the letter matcher with its data
       files:    src/lib/server/shops/amazon/captcha-solver.ts, src/lib/server/shops/amazon/captcha-solver.spec.ts,
                 src/lib/server/shops/amazon/captcha-letters.json, src/lib/server/shops/amazon/fixtures/captcha/ (new: corrupted.png,
                 corrupted_1.png, corrupted_2.png, notcorrupted.jpg), .gitleaks.toml, README.md
       desc:     Pure solveCaptcha({width, height, bgra}) -> six letters or null: upstream's grey conversion, black at <= 1,
                 column split, 7-box wraparound and white trim, then a lookup on the INFLATED 0/1 string, never on zlib bytes.
                 captcha-letters.json holds the 18 letters' shapes re-encoded (deflate + base64), with the source URL, version
                 0.5.11 and the full MIT text in a "licence" field, so the notice ships inside the built app; README credits it.
                 Data is inflated once, on first use. A shape filed under two letters is unreadable. Never throws: any bad input is null.
                 The spec holds a small PNG reader on node:zlib (no new package). Also adds 09's anchored tests.json row, which
                 gitleaks-config.spec requires as soon as the phase has a spec.toml. Size exception: only two code files.
       covers:   c-1, c-7
       depends:  -
       contract: - if corrupted.png, corrupted_1.png or corrupted_2.png does not read UGXGMM, BPXHGH and KMGMXE, captcha-solver.spec
                   'upstream samples' fails (wraparound, overlapping letters, and both at once)
                 - if one letter of a sample is blotted out and anything but null comes back, 'one unreadable letter' fails
                 - if one of the shapes filed under two letters is matched to either, 'ambiguous shape' fails
                 - if a blank, zero-sized or short pixel buffer throws or gives letters, 'bad input is unreadable' fails
                 - if captcha-letters.json lacks a letter of ABCEFGHJKLMNPRTUXY, the MIT text or the copyright line, 'data and licence' fails
                 - if package.json gains a dependency, or 09's tests.json row is missing or not anchored, 'no new package' or
                   gitleaks-config.spec 'every phase allowlisted' fails

  t-2  Recognise the one solvable captcha form
       files:    src/lib/server/shops/amazon/wall.ts, src/lib/server/shops/amazon/wall.spec.ts, src/lib/server/shops/amazon/classify.ts,
                 src/lib/server/shops/amazon/classify.spec.ts, src/lib/server/shops/amazon/fixtures/manifest.ts, and new fixtures
                 synthetic-captcha-changed.html, synthetic-puzzle.html, synthetic-signin.html
       desc:     captchaFormFrom(root) -> {imageUrl, submitUrl(answer)} or null. It accepts only: the page's single validateCaptcha
                 GET form on www.amazon.co.uk, one https image under /captcha/ on a listed Amazon asset host, one text input named
                 field-keywords, and hidden amzn / amzn-r. Anything extra, missing or renamed is null. clickThroughFrom also refuses
                 a form with a select or textarea. isBotWallRoot learns the puzzle page's markers, only without #productTitle.
                 Size exception: two code files, the rest are fixtures.
       covers:   c-1, c-2, c-8
       depends:  -
       contract: - if synthetic-captcha.html does not give its image URL and a submitUrl('ABCDEF') carrying amzn, amzn-r and
                   field-keywords=ABCDEF on www.amazon.co.uk, wall.spec 'the known captcha' fails
                 - if a POST form, an off-site action, a second form, a second image, a renamed text field, or an added password,
                   checkbox, select, textarea or unknown hidden field still gives a form, wall.spec 'any change is not ours' fails, case by case
                 - if synthetic-signin, synthetic-puzzle or synthetic-captcha-changed gives a submit URL from captchaFormFrom or
                   clickThroughFrom, wall.spec 'never submits another form' fails
                 - if synthetic-puzzle or synthetic-captcha-changed is not 'blocked', or a priced product page quoting the puzzle's
                   words is, classify.spec fails

  t-3  Add the captcha wait table and gate hand-off
       files:    src/lib/server/db/captcha-wait.schema.ts, src/lib/server/db/schema.ts, drizzle/0014_captcha_wait.sql,
                 drizzle/meta/_journal.json, drizzle/meta/0014_snapshot.json, src/lib/server/db/migrate.spec.ts,
                 src/lib/server/captcha-gate.ts, src/lib/server/captcha-gate.spec.ts
       desc:     Table captcha_wait: shop (primary key), product_url, since, last_tried_at. Generated with drizzle-kit, never by
                 hand. captcha-gate.ts is the type {waiting(): boolean; met(productUrl): Promise<void>} plus install and read
                 functions. It imports nothing, so the shop code and the adapter:check CLI stay free of the database.
                 Size exception: the generated migration trio.
       covers:   c-4, c-6
       depends:  -
       contract: - if a database on 0013 holding watches, prices and failures loses or changes a row on migrating, migrate.spec '0013 to 0014' fails
                 - if two captcha_wait rows for one shop can be stored, migrate.spec 'one wait per shop' fails
                 - if readCaptchaGate() gives anything but undefined before an install, or captcha-gate.ts gains a runtime import, captcha-gate.spec fails

  t-4  Read captcha images through the browser bridge
       files:    src/lib/server/browser-bridge.ts, src/desktop/browser-policy.ts, src/desktop/browser-policy.spec.ts,
                 src/desktop/browser-fetcher.ts, src/desktop/browser-fetcher.spec.ts
       desc:     The bridge type gains readImage(url, {signal}) -> {width, height, bgra} or a refusal, and openSolve(url, judge)
                 (implemented in t-8). The fetcher's readImage fetches the bytes with the shop partition's session.fetch,
                 redirects refused, 1 MB cap, and decodes with an injected decodeImage. The policy opens exactly that one URL, only
                 while the read is in flight: https, a listed Amazon host, a path under /captcha/ (or the test origin). It also
                 gains allowImagesFor(webContentsId): images from the listed Amazon hosts, for the solve window only. The fetcher
                 exposes its set-up of the partition so the solve window reuses it. Errors never name the URL.
       covers:   c-1, c-3, c-7
       depends:  -
       contract: - if an image request in the hidden window is allowed outside a read, or a second URL is allowed during one,
                   browser-policy.spec 'one captcha image, only while asked' fails
                 - if readImage requests a URL off the listed hosts, over http or outside /captcha/, or follows a redirect,
                   browser-fetcher.spec 'refuses any other image' fails with no fetch made
                 - if the solve window's id gets an image from an unlisted host, or any other id gets one at all, browser-policy.spec 'images for one window' fails
                 - if an aborted read, one over 1 MB, or one after shutdown() resolves with pixels, browser-fetcher.spec fails
                 - if a failed fetch's or decode's error text contains the image URL, browser-fetcher.spec 'says nothing of the image' fails

  t-5  Send the captcha notice, with its own click
       files:    src/lib/server/notify-bridge.ts, src/desktop/notifier.ts, src/desktop/notifier.spec.ts, src/lib/server/alerts/alerts.ts,
                 src/lib/server/alerts/alerts.spec.ts
       desc:     DesktopNotice gains optional open(): Promise<boolean>. On a click the notifier runs it first and goes to clickPath
                 only if it gives false or fails. alerts.ts gains sendCaptchaNotice(db, notifier, open): fixed text saying Amazon
                 needs the user to solve a captcha, sent when the desktop channel's row is enabled, whatever its two boxes say.
                 alertAfterFailure leaves out the desktop channel for a 'blocked' result while the gate is waiting, so the
                 failed-checks box cannot add a second notification. Other channels are unchanged.
       covers:   c-2, c-3
       depends:  -
       contract: - if the notice is not shown with Desktop on and failed checks off, or is shown with Desktop off, alerts.spec 'captcha notice switch' fails
                 - if a blocked result during a wait reaches the desktop channel with failed checks ticked, or stops reaching ntfy,
                   alerts.spec 'no second desktop notice' fails
                 - if a click on a notice with open() also opens the app window when open() gives true, or opens nothing when it
                   gives false or rejects, notifier.spec 'a notice with its own click' fails
                 - if open() is called without a click, the same spec fails

Wave 2
  t-6  Keep and clear the captcha wait
       files:    src/lib/server/captcha-wait.ts, src/lib/server/captcha-wait.spec.ts
       desc:     createCaptchaWait({db, notify, requestPass, openSolve, now}) implements the gate. met() sets the flag before its
                 first await, stores the row, then notifies once. release() clears the flag, and in one batch deletes the row and
                 resets every 'blocked' watch that has no check in flight (reason, message and last_checked_at to null, so it is
                 due), then requests a pass. load() at launch restores a stored wait without notifying, or with no row runs the same reset, which
                 also covers 'blocked' watches left by v0.2.2. takeDailyTry() gives true once 24 h after last_tried_at and stores
                 the new time first. solve() opens the window on the stored product_url and releases when the judge says cleared:
                 not a wall and on that product's page. A non-wall page at '/' means load the product again; anything else, keep waiting.
       covers:   c-2, c-4, c-5, c-6
       depends:  t-3
       contract: - if two met() calls in one turn, or a met() after load() restored a wait, notify more than once in total, captcha-wait.spec 'one notice per wait' fails
                 - if waiting() is still false right after met() is called and before it resolves, 'the gate shuts at once' fails
                 - if release() leaves a 'blocked' watch or the row, touches a watch with another failure, or does not request
                   exactly one pass, 'solved: everything waiting is due' fails
                 - if a new instance over the same database is not waiting, or one without a row leaves a 'blocked' watch, 'after a restart' fails
                 - if takeDailyTry() gives true at 23 h 59 min, or twice in one 24 h, or again after a restart straight after a try, 'one try a day' fails
                 - if the product page with no captcha does not release, or a help page or sign-in page does, 'what counts as solved' fails

  t-7  Solve the captcha inside the browser check
       files:    src/lib/server/shops/amazon/adapter.ts, src/lib/server/shops/amazon/adapter.spec.ts, src/lib/server/shops/types.ts,
                 src/lib/server/shops/http-client.ts, src/lib/server/shops/http-client.spec.ts, src/lib/server/shops/index.ts
       desc:     checkInBrowser, on a recognised captcha: read the image, solve, load submitUrl(answer) with the product page as
                 referer, then read the product as after a press. At most two images per check; an unreadable one uses a try,
                 submits nothing and reloads the product page for the next. After two, or on any other wall, call gate.met() and
                 return 'blocked' at 'browser'. The button-only wall is still pressed once. CheckDeps gains the gate, which checkUrl
                 reads from captcha-gate.ts, and dailyTry, which goes straight to the browser, passes the shut gate and never calls
                 met(). The client's request() and slot() take a mayStart callback, asked when the turn STARTS, so a check queued
                 before the captcha appeared sends nothing. One fixed log line: captcha met, solved by the app or left to the user.
                 Without a gate (outside Electron) behaviour is as today.
       covers:   c-1, c-2, c-6, c-7, c-8
       depends:  t-1, t-2, t-3, t-4
       contract: - if captcha, readable image, then recorded-plain.html is not a success with that fixture's price, adapter.spec 'solved on the device' fails
                 - if a third image is read, an unreadable image leads to any submit load, or met() is not called exactly once after
                   two misses, adapter.spec 'two images, then the user' fails
                 - if the puzzle or changed-captcha page makes readImage or any load beyond the first happen, or does not call met(),
                   adapter.spec 'other robot checks go to the user' fails; the sign-in page must also cause no further load
                 - if a check already queued when the gate shuts sends its request or starts its slot, http-client.spec 'asked at
                   the turn's start' and adapter.spec 'queued behind a captcha' fail
                 - if a dailyTry check makes a plain request, adapter.spec 'the daily try is browser only' fails
                 - if the answer, image URL or amzn token appears in a result's message or a log line, adapter.spec 'keeps the answer to itself' fails

  t-8  Build the solve window and wire main
       files:    src/desktop/captcha-window.ts, src/desktop/captcha-window.spec.ts, src/desktop/main.ts, src/desktop/main.spec.ts,
                 src/desktop/boundary.spec.ts
       desc:     openSolve(url, judge): one visible, focused window on the shop partition, with the browser policy's navigation rules
                 and allowImagesFor its own id. Each main-frame page that finishes loading is read in the isolated world and given
                 to the judge: 'cleared' closes the window, 'reload' loads the URL again, 'waiting' leaves it. A second call while
                 it is open only focuses it. If the first load fails the window closes and openSolve gives false. main.ts passes
                 decodeImage (nativeImage) to the fetcher, publishes readImage and openSolve on the bridge behind the same e2e
                 gate as load, and stopBrowser closes this window as well.
       covers:   c-1, c-3, c-4
       depends:  t-4
       contract: - if a window exists before openSolve is called, or a second call makes a second one, captcha-window.spec 'only when asked, only one' fails
                 - if a navigation, redirect or pop-up to anything but an amazon.co.uk page is let through, 'only amazon.co.uk' fails
                 - if 'cleared' does not close it, or 'waiting' (a wrong answer's new captcha) does, 'closes itself when solved' fails
                 - if opening again after a close does not make a new loadURL of the product page, 'a fresh page each time' fails
                 - if it opens before any hidden load (after a restart) without the policy on the partition, 'policy first' fails
                 - if quitting leaves the window alive, or main.ts publishes a bridge without readImage or openSolve, main.spec fails
                 - if another module takes nativeImage from electron, boundary.spec 'main.ts is the only module' fails

Wave 3
  t-9  Hold every check while a captcha waits
       files:    src/lib/server/checks.ts, src/lib/server/checks.spec.ts, src/lib/server/watches.ts, src/lib/server/watches.spec.ts,
                 src/lib/server/scheduler.ts, src/lib/server/scheduler.spec.ts
       desc:     checkDue and checkNow ask the gate before claiming, so a held watch stays due and Check now spends no cooldown;
                 checkNow gains kind 'captcha'. addWatch saves an identified product unchecked (last_checked_at null, no history
                 row) and refuses a short link, which cannot be named without a request, with a message saying why. A pass during a
                 wait checks nothing, except one watch as the daily try when takeDailyTry() allows. The try releases the wait
                 unless it ends blocked, fetch_failed or parse_failed. A 'blocked' result recorded when no captcha is waiting any
                 more (solved mid-check) calls release().
       covers:   c-4, c-5, c-6
       depends:  t-6, t-7
       contract: - if a pass, a Check now or an add calls check() during a wait, checks.spec, scheduler.spec or watches.spec 'held while a captcha waits' fails
                 - if a held Check now changes last_checked_at or check_started_at, checks.spec 'holding spends nothing' fails
                 - if a product added during the wait is not stored, or is not first in the pass after release, watches.spec 'added while waiting' fails
                 - if passes over 24 h of ticks make more than one try, or a try goes out without dailyTry set, scheduler.spec 'one try a day' fails
                 - if a try that gets a price, 'unavailable' or 'not_found' keeps the wait, or one that ends blocked, fetch_failed or
                   parse_failed ends it, checks.spec 'what the daily try decides' fails
                 - if the user solves while a try is in flight and its late 'blocked' stays on the watch, checks.spec 'solved mid-check' fails

  t-10 Prove image reading and the window in Electron (PR CI)
       files:    src/desktop/testing/shop-server.ts, e2e/desktop/captcha.e2e.ts
       desc:     The loopback shop serves synthetic-captcha.html with its image on its own origin (notcorrupted.jpg), and answers
                 validateCaptcha with a cookie and the product, or a new captcha. The spec drives the bridge in main, as
                 browser-fallback.e2e.ts does, and types into the solve window as a user would. Opens app windows, so its evidence
                 comes only from the draft PR's CI, on all three systems; never run on the developer's Mac.
       covers:   c-1, c-3, c-4
       depends:  t-1, t-8
       contract: - if nativeImage's pixels of notcorrupted.jpg do not solve to KRJNBY on macOS, Windows or Linux, captcha.e2e 'reads the JPEG' fails
                 - if session.fetch's request is not let through by the policy, or any other image request is, the same test fails on main's request record
                 - if the captcha image has no natural width in the solve window, or typing and submitting is refused, 'the user can solve it' fails
                 - if a wrong answer closes the window, or the right one leaves it open, 'closes when solved' fails
                 - if a hidden load after the solve still meets the captcha, or a relaunch does not open a fresh page, 'solved for the checks too' fails
                 - if any request leaves the loopback origin, the request-record check fails (r-01)

Wave 4
  t-11 Wire the wait into the app and pages
       files:    src/hooks.server.ts, src/hooks.server.spec.ts, src/routes/captcha/+server.ts, src/routes/captcha/captcha.server.spec.ts,
                 src/lib/components/CaptchaBanner.svelte, src/lib/components/CaptchaBanner.svelte.spec.ts, src/routes/+layout.server.ts,
                 src/routes/+layout.svelte, src/routes/+page.server.ts, src/routes/watches/[id]/+page.server.ts, README.md
       desc:     init creates and loads the wait after migrating and before the scheduler starts, only when a browser bridge is
                 published, and installs it as the gate. The layout load adds captchaWaiting from the in-memory gate (still no
                 database there). CaptchaBanner, on every page, says Amazon is waiting and holds the 'Solve captcha' button: a plain
                 form posting to /captcha, which opens the window and redirects to '/'. While mounted it refreshes the page data every
                 few seconds, so it goes by itself. Check now during a wait answers 409 with its own message. The two page servers
                 pass the gate to addWatch and checkNow. README's robot-check paragraph tells the user what to expect.
                 Size exception: one thin wire through each file. Split the banner and route out if the diff grows past that.
       covers:   c-2, c-3, c-4, c-5, c-6
       depends:  t-5, t-8, t-9
       contract: - if the scheduler starts before a stored wait is loaded, or a wait is built without a bridge, hooks.server.spec fails
                 - if POST /captcha opens no window while waiting, opens one when nothing waits, or GET opens one, captcha.server.spec fails
                 - if the banner shows with no captcha waiting, is missing on any page while one is, or stays after the wait ends
                   without a reload, the layout server spec or CaptchaBanner.svelte.spec fails
                 - if Check now during a wait does not answer with the captcha message, page.server.spec 'Check now while waiting' fails

Wave 5
  t-12 Prove the captcha flow end to end
       files:    src/lib/server/captcha-flow.spec.ts, ARCHITECTURE.md
       desc:     Real database, scheduler, adapter, client queue and gate, with a fake bridge serving fixtures and sample pixels, as
                 browser-fallback.spec.ts does. Adds the captcha section to ARCHITECTURE.md.
       covers:   c-1, c-2, c-4, c-5, c-6, c-7, c-8
       depends:  t-11
       contract: - if a scheduled check meeting the captcha does not store a price point with no failure and no wait row, 'the app solves it' fails
                 - if three watches meeting one unsolvable captcha, two of them started together, give more than one notification or
                   any request after the first hand-over, 'three watches, one captcha' fails
                 - if solving through openSolve does not check all three, plus one added meanwhile, in the next pass, with the clock
                   not moved, 'solved: checked straight away' fails
                 - if any watch is 'blocked' with no wait row at the end of each scenario, the shared after-each check fails
                 - if the answer, the amzn token, the image URL or a marker planted in the captcha page's HTML turns up in any
                   database text column, console line, report event or the diagnostics text, 'nothing of the captcha is kept' fails
                 - if the sign-in page makes the app load anything built from its form, 'never submits a sign-in' fails
```

## Coverage

| Criterion | Tasks |
|---|---|
| c-1 solved on the device | t-1, t-2, t-4, t-7, t-8, t-10, t-12 |
| c-2 one notification | t-2, t-5, t-6, t-7, t-11, t-12 |
| c-3 solve window | t-4, t-5, t-8, t-10, t-11 |
| c-4 closes and re-checks | t-3, t-6, t-8, t-9, t-10, t-11, t-12 |
| c-5 'blocked' only while waiting, Solve button | t-6, t-9, t-11, t-12 |
| c-6 nothing sent while waiting | t-3, t-6, t-7, t-9, t-11, t-12 |
| c-7 nothing of the captcha kept | t-1, t-4, t-7, t-12 |
| c-8 no other form touched | t-2, t-7, t-12 |

8 of 8 covered, with one gap inside c-6: a short link added during a wait is refused, not saved (first judgment call).

Locked decisions: ignored_captcha in t-6 and t-9; captcha_solver in t-1; solve_tries in t-7; captcha_notice_switch in t-5.

## Judgment calls

- **Short link added during a wait (needs a ruling).** Chose to refuse it with a clear message. Rejected resolving it, because that sends a request to Amazon, and storing an unnamed watch, because `product_id` is required and unique. c-6 says "a watch added meanwhile is saved" with no exception, so read strictly this misses it.
- **Where the solver runs.** Chose the server bundle, with main sending pixels. Rejected solving in main: the letters, form rules and two-try rule would then sit where the adapter tests can't reach them.
- **Image decoding.** Chose `nativeImage` behind an injected function. Rejected writing a JPEG decoder (large, risky) and drawing to a canvas in the page (the image is cross-origin, so its pixels are unreadable). The cost is that the JPEG path is proven only in PR CI.
- **Submitting.** Chose loading the form's GET URL. Rejected typing into the page: it needs input into a hidden window, and c-8 is easier to prove when no typing code exists.
- **Matching key.** Chose the inflated 0/1 string. Rejected upstream's compressed bytes, which depend on the zlib build, and hashes, which would no longer be the copied letter shapes that captcha_solver names.
- **Four shapes filed under two letters.** Chose unreadable. Rejected upstream's first match: a wrong answer costs more than a miss.
- **Wait state.** Chose one table row with an in-memory gate. Rejected deriving it from 'blocked' watches: deleting the last one would lose the wait and notify again.
- **Re-check after solving.** Chose making the watches due and requesting a scheduler pass. Rejected a separate re-check queue. The cost: a card reads "Not checked yet" for the seconds until its turn.
- **A button-only wall that survives its press.** Chose to treat it as a waiting captcha. Rejected leaving it 'blocked' on its own, which c-5 forbids.
- **Sign-in page.** Chose to keep today's fetch_failed and submit nothing. Rejected handing it to the user: it is not a robot check, and it would hold every watch.
- **Daily try that can't reach Amazon.** Chose to keep waiting and count it as that day's try. Rejected retrying sooner, because c-6 allows one try every 24 hours.
- **Puzzles hosted outside the listed Amazon hosts.** Chose not to widen the policy, so such a puzzle may not draw in the solve window. Rejected allowing unknown hosts without a recorded example; phase 10's hands-on item would show it.
- **Recording "met / solved".** Chose one fixed log line plus the existing 'blocked' at 'browser' report. Rejected a new report stage: five lists and specs would change and no criterion needs it.
- **Left out as untraceable:** a standalone allowlist task (folded into t-1), a standalone "open the draft PR" task (t-10 states the need), a settings switch, a wait history, and support for a second shop's captcha.
