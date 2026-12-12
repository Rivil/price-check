# Phase 08-browser-fallback — risk-lens draft

Lens: failure modes drive the graph. Each task owns a named set of failure modes and
proves each with a test that goes red if the mode comes back. Everything that can be
plain TypeScript is (vitest server project); the Electron layer is structural (Electron
injected, as window.ts and notify-seam.ts do) and unit-tested with fakes. Real-window
proof runs only on GitHub PR CI. Nothing that opens a window runs on Michal's Mac.

Failure-mode inventory (owner in brackets):
- A new stage that one closed list misses, so reports or diagnostics show 'unknown' [t-1]
- A clock set back stalls the queue, a clock set forward shortens the gap [t-2]
- A small gzip body grows into a huge one after decompression; Content-Length lies [t-2]
- A redirect hop to another host or to http: is followed because only the last hop is checked [t-2 plain, t-6 browser]
- A synchronous parse that never ends hangs main [t-3]
- A wall in the browser restarts the 24 h; a restart keeps browser-first; Date changes move the 24 h [t-4]
- Two checks' browser phases interleave in the one browser [t-4 lane, t-11 single load]
- A crash or hang during a fetch is fetched again at every launch [t-5, t-9]
- The scheduler and Check now both check the same watch [t-9]
- A browser load that never settles wedges the shared queue for every later check [t-8]
- A real captcha is typed into or submitted [t-13]
- The hidden window is shown, focused, heard, or found by Playwright's firstWindow() [t-11, t-14, t-15]
- The browser reaches another site, the app's own pages or the app's own cookies [t-6, t-15]
- The e2e seam ships, or the e2e loads live Amazon assets from recorded fixtures (r-01) [t-7, t-15, t-16]
- Quit or update waits 60 s for a browser load, or saves a partial price [t-12, t-15]

```
Phase 08-browser-fallback — 17 tasks across 4 waves

Wave 1
  t-1  Add the 'browser' stage to every list
       files:    src/lib/server/shops/types.ts, src/lib/server/shops/types.spec.ts,
                 src/desktop/report-event.spec.ts, src/desktop/report-log.spec.ts,
                 src/lib/server/db/check-failure.schema.spec.ts
       covers:   c-2
       contract: a failed check at stage 'browser' reaches report tags and the diagnostics file as 'browser', never 'unknown'

  t-2  Harden the client: monotonic gap, size cap, hops
       files:    src/lib/server/shops/http-client.ts, src/lib/server/shops/http-client.spec.ts
       covers:   c-6, c-7
       contract: Date set back 1 h between two same-host requests does not stretch the gap

  t-3  Add a parse deadline guard
       files:    src/lib/server/shops/parse-guard.ts (new), src/lib/server/shops/parse-guard.spec.ts (new)
       covers:   c-6
       contract: a synchronous loop inside the guard ends at the limit with ParseTimeout

  t-4  Add the browser bridge, lane and wall memory
       files:    src/lib/server/browser-bridge.ts (new), src/lib/server/browser-bridge.spec.ts (new),
                 src/lib/server/shops/amazon/browser-mode.ts (new), src/lib/server/shops/amazon/browser-mode.spec.ts (new)
       covers:   c-1, c-5, c-8
       contract: two concurrent leases never overlap; a rejected lease does not wedge the lane

  t-5  Add watch.check_started_at with its migration
       files:    src/lib/server/db/watch.schema.ts, src/lib/server/db/watch.schema.spec.ts,
                 drizzle/0013_check_started_at.sql (new), drizzle/meta/_journal.json, drizzle/meta/0013_snapshot.json (new)
       covers:   c-7
       contract: a v0.2.2 database migrates with every watch kept and check_started_at null

  t-6  Write the fallback browser's session policy
       files:    src/desktop/browser-policy.ts (new), src/desktop/browser-policy.spec.ts (new)
       covers:   c-3, c-4, c-6
       contract: a main-frame hop to any host but www.amazon.co.uk over https is cancelled

  t-7  Add the test-only fixture-origin seam
       files:    src/desktop/browser-seam.ts (new), src/desktop/browser-seam.spec.ts (new)
       covers:   c-4
       contract: a packaged app ignores PRICE_CHECK_E2E_BROWSER_ORIGIN even when set

Wave 2
  t-8  Queue browser loads in the client's slot          (depends t-2)
  t-9  Claim before fetch, settle unfinished at launch   (depends t-5)
  t-10 Cap, guard and hop-check the plain product fetch  (depends t-1, t-2, t-3)
  t-11 Build the hidden fetcher in main                  (depends t-4, t-6)
  t-12 Publish the bridge; quit stops the browser first  (depends t-4)

Wave 3
  t-13 Retry walled checks in the browser                (depends t-1, t-4, t-8, t-10)
  t-14 Wire the fetcher into main                        (depends t-7, t-11, t-12)

Wave 4
  t-15 Prove the hidden browser in desktop e2e (PR CI)   (depends t-14)
  t-16 Guard the packaged smoke (PR CI)                  (depends t-14)
  t-17 Document the browser fallback                     (depends t-13, t-14)
```

---

## Tasks

### t-1 — Add the 'browser' stage to every list
- wave: 1 · depends_on: [] · covers: c-2
- files: src/lib/server/shops/types.ts, src/lib/server/shops/types.spec.ts, src/desktop/report-event.spec.ts, src/desktop/report-log.spec.ts, src/lib/server/db/check-failure.schema.spec.ts
- description: Append 'browser' to ADAPTER_STAGES with a doc line ("the bundled browser's retry, or what it was refused"). report-event.ts and check_failure's $type already derive from the list, so no code change is needed there: the specs pin that. No migration: stage is a plain text column.
- test_contract:
  - if 'browser' is missing from ADAPTER_STAGES, types.spec "failure() accepts 'browser'" fails (failure('blocked', …, 'browser') throws "unknown adapter stage")
  - if a SettledCheck with stage 'browser' builds an event whose tags.stage is 'unknown', report-event.spec "browser stage is tagged" fails
  - if the diagnostics file loses or rewrites a 'browser' stage on its round trip, report-log.spec "keeps the browser stage" fails
  - if a check_failure row inserted with stage 'browser' does not read back as 'browser', check-failure.schema.spec 'stage' fails (it iterates ADAPTER_STAGES; the spec adds an explicit 'browser' assertion so the iteration cannot pass vacuously)
  - if the streak key for the same watch failing 'blocked' at 'wall' then at 'browser' is the same key, report-event or report-limits coverage in report-event.spec fails (they are two streaks, so a fall-back that also walls is reported)

### t-2 — Harden the client: monotonic gap, size cap, hops
- wave: 1 · depends_on: [] · covers: c-6, c-7
- files: src/lib/server/shops/http-client.ts, src/lib/server/shops/http-client.spec.ts
- description: Default `now` becomes performance.now (still injectable). Bodies are read through the stream reader with a byte count, MAX_PAGE_BYTES = 5 MB (decompressed bytes, as fetch hands them over); a Content-Length over the cap is refused before reading; overrun cancels the stream and rejects ClientError kind 'too_large'. redirect 'follow' no longer goes to fetch: the client follows hops itself with redirect 'manual', up to 5, checking each hop with an `allowRedirect(url)` option (default: same host only) and refusing http:, rejecting ClientError kind 'redirect_refused'. The whole chain is one queued request under one deadline. readBody:false and redirect 'manual' callers (submitWall, short links) behave as today.
- test_contract:
  - if the default clock is Date.now, http-client.spec "a clock set back does not stretch the gap" fails (system time moved back 1 h between two same-host requests; the second starts within minGap + jitter)
  - if a clock set forward 1 h lets the second request start before minGap, "a clock set forward does not shorten the gap" fails
  - if a stream of 64 KB chunks past 5 MB is read to its end, "stops reading at the cap" fails (reads counted; at most one chunk past the cap; the stream's cancel was called)
  - if exactly 5 MB is refused, or 5 MB + 1 byte accepted, "the cap is inclusive" fails; the count is bytes, so a body of multibyte characters under 5 M chars but over 5 MB is refused
  - if a Content-Length of 6 MB is read at all, "a declared size over the cap is never read" fails
  - if a 301 to www.amazon.co.uk followed by a 302 to another host requests the other host, "every hop is checked" fails (the fake fetch records every URL it was asked for)
  - if an https to http: hop is followed, "no hop to http" fails; if a sixth hop is followed, "at most five hops" fails; if a relative Location is not resolved against the current hop, or a 3xx without Location is not rejected, the hop specs fail
  - if the response url is not the last hop's URL, "url is the landing hop" fails (the adapter's landing check reads it)
  - if a redirect chain gets one timeout per hop instead of one for the chain, "one deadline for the chain" fails
  - if submitWall's or a short link's redirect 'manual' request starts following hops, the existing manual-redirect specs fail

### t-3 — Add a parse deadline guard
- wave: 1 · depends_on: [] · covers: c-6
- files: src/lib/server/shops/parse-guard.ts (new), src/lib/server/shops/parse-guard.spec.ts (new)
- description: `guardedParse(html, fn, { maxBytes, timeoutMs })`: refuses html over MAX_PAGE_BYTES (Buffer.byteLength) without calling fn, then runs fn synchronously inside node:vm runInNewContext with `timeout`, so V8 terminates it at the limit even inside node-html-parser (an outer-realm function). Returns fn's value or throws PageTooLarge / ParseTimeout; any other throw passes through unchanged. PARSE_TIMEOUT_MS is a named constant (proposal 2000). Node builtin only: works under type stripping (adapter:check CLI), vitest, adapter-node and Electron main.
- preconditions: `{run = "node -e \"const vm=require('node:vm');const f=()=>{for(;;){}};try{vm.runInNewContext('f()',{f},{timeout:50})}catch(e){process.exit(e.code==='ERR_SCRIPT_EXECUTION_TIMEOUT'?0:1)}process.exit(1)\"", max = 1}` — proves the one assumption the design rests on (vm's timeout also ends an outer-realm function) before any code is written; if it fails, stop and re-plan (worker thread).
- test_contract:
  - if a `for(;;){}` passed in as fn is not ended, parse-guard.spec "ends a runaway parse" fails (deadline 50 ms; must reject ParseTimeout within 50 ms + 500 ms margin)
  - if node-html-parser's parse of a page under the cap that runs past the limit (a large unclosed comment, SEC-30) is not ended, "ends a pathological page" fails
  - if the next guarded parse after a timeout fails or itself times out, "a timeout leaves the parser usable" fails
  - if fn runs at all for html one byte over the cap, "refuses before parsing" fails (spy fn not called)
  - if fn's own TypeError is wrapped or swallowed, "other errors pass through" fails
  - if fn's return value is not returned unchanged (including a CheckFailure object), "returns the value" fails

### t-4 — Add the browser bridge, lane and wall memory
- wave: 1 · depends_on: [] · covers: c-1, c-5, c-8
- files: src/lib/server/browser-bridge.ts (new), src/lib/server/browser-bridge.spec.ts (new), src/lib/server/shops/amazon/browser-mode.ts (new), src/lib/server/shops/amazon/browser-mode.spec.ts (new)
- description: browser-bridge.ts on report-bridge's pattern (Symbol.for key, type-only imports): `BrowserBridge = { load(url, { referer?, signal }): Promise<BrowserPage> }`, BrowserPage = { url, status, html } | a closed refusal ({ refused: 'off_site' | 'too_large' | 'stopped' | 'crashed' }). publishBrowserBridge / readBrowserBridge (undefined outside Electron), and one process-wide FIFO lane `withBrowser(fn)` so a check's whole browser phase (load, press, reload) holds the one browser. browser-mode.ts: `createWallMemory({ now = performance.now })` with markWalled() and browserFirst(), 24 h, memory only.
- test_contract:
  - if readBrowserBridge returns anything with nothing published, browser-bridge.spec "absent outside Electron" fails (c-5)
  - if two withBrowser calls started together overlap (the second fn starts before the first's promise settles), "one browser phase at a time" fails
  - if three leases (scheduled, Check now, add) do not run in request order, "first come, first served" fails
  - if a lease whose fn rejects leaves the next waiting forever, "a failed phase does not wedge the lane" fails
  - if browserFirst() is false at markWalled + 24 h - 1 ms or true at + 24 h, browser-mode.spec "24 hours exactly" fails (injected monotonic clock)
  - if a wall seen while already browser-first does not restart the 24 h, "a new wall restarts the window" fails
  - if moving Date (vi.setSystemTime) by ±48 h changes browserFirst(), "the system clock does not move the window" fails
  - if a fresh memory (a restart) starts browser-first, "starts with plain fetch" fails (decision browser_after_wall: memory only)
  - if browser-bridge.ts gains a value import (anything but `import type`), the boundary scan in boundary.spec (desktop side refuses $app and db) and a local "type-only imports" check fail

### t-5 — Add watch.check_started_at with its migration
- wave: 1 · depends_on: [] · covers: c-7
- files: src/lib/server/db/watch.schema.ts, src/lib/server/db/watch.schema.spec.ts, drizzle/0013_check_started_at.sql (new), drizzle/meta/_journal.json, drizzle/meta/0013_snapshot.json (new)
- description: Nullable integer `check_started_at` (timestamp_ms) on watch: set when a check is claimed, cleared when its result is recorded. Generated with `pnpm db:generate` (journal and snapshot from drizzle-kit, not hand-written); additive only.
- test_contract:
  - if a v0.2.2 database (migrations to 0012 applied, watches seeded) loses a watch or has a non-null check_started_at after 0013, watch.schema.spec "upgrade keeps watches" fails
  - if the journal does not list 0013, migrate.spec's existing "applies every journal entry" count assertion fails
  - if check_started_at is NOT NULL or has a default, watch.schema.spec "starts null" fails (an insert without it reads back null)

### t-6 — Write the fallback browser's session policy
- wave: 1 · depends_on: [] · covers: c-3, c-4, c-6
- files: src/desktop/browser-policy.ts (new), src/desktop/browser-policy.spec.ts (new)
- description: Pure decisions plus one installer over a structural session/webContents slice (no electron import). Page hosts: https://www.amazon.co.uk (and amazon.co.uk) only, plus at most one test origin handed in by t-7. Subresources: script, xhr/fetch, stylesheet only from the page hosts and a fixed list of Amazon static hosts; image, media, font, websocket, object, ping and every loopback/localhost/file:/app-origin request are cancelled (no sound, no app pages). Installs: onBeforeRequest (every hop is a new request, so every redirect hop is checked), setPermissionRequestHandler and setPermissionCheckHandler denying all, will-download preventDefault, setWindowOpenHandler deny, will-navigate / will-redirect / will-frame-navigate refusing off-list targets.
- test_contract:
  - if a main-frame request to any host other than the page hosts, or to http://www.amazon.co.uk, is not cancelled, browser-policy.spec "pages are amazon.co.uk over https only" fails (table: amazon.com, amazon.co.uk.evil.example, www.amazon.co.uk:8443, 127.0.0.1, localhost, file:)
  - if a redirect hop (a second onBeforeRequest for the same navigation) to another host is let through, "every hop is checked" fails
  - if a request for http://127.0.0.1:<app port>/ is let through from any resource type, "no app pages" fails
  - if any image or media request is allowed, from any host, "no media, no sound" fails
  - if the permission handlers grant any of camera, microphone, geolocation, notifications, clipboard-read, midi, or the check handler returns true, "every permission refused" fails
  - if will-download does not call preventDefault, or setWindowOpenHandler returns anything but deny, the download and pop-up specs fail
  - if the test origin, when given, admits another port on the same loopback host, "one test origin exactly" fails (so the app's own server stays unreachable in e2e)

### t-7 — Add the test-only fixture-origin seam
- wave: 1 · depends_on: [] · covers: c-4
- files: src/desktop/browser-seam.ts (new), src/desktop/browser-seam.spec.ts (new)
- description: On notify-seam's pattern: `takeBrowserTestOrigin(env, isPackaged)` reads and deletes PRICE_CHECK_E2E_BROWSER_ORIGIN; returns the origin only when !isPackaged and it is exactly http://127.0.0.1:<port>. isPackaged is checked first. No imports.
- test_contract:
  - if a packaged app (isPackaged true) returns the origin, browser-seam.spec "packaged ignores it" fails
  - if the variable is still in env after the call, in either case, "removed from env" fails
  - if https://, a host name, localhost, a path, or a non-loopback IP is accepted, "loopback origin only" fails; the refusal message names the variable, never its value
  - if browser-seam.ts gains any import, its "no imports" check fails

### t-8 — Queue browser loads in the client's slot
- wave: 2 · depends_on: [t-2] · covers: c-3, c-8
- files: src/lib/server/shops/http-client.ts, src/lib/server/shops/http-client.spec.ts
- description: `client.slot(url, task, { timeoutMs })`: a queued turn on the same FIFO and per-host gap as request(), running task(signal) instead of fetch. At timeoutMs the signal aborts and the slot rejects ClientError 'timeout' whether or not the task settles; the host's settle time is recorded then, and the queue moves on. The ShopClient type gains slot (index.ts's asShopClient keeps svelte-check honest; done in t-13).
- test_contract:
  - if a slot task for www.amazon.co.uk starts less than minGap after a plain request to it settled (and the reverse), http-client.spec "browser and fetch share the gap" fails
  - if a slot task that never settles holds the queue past timeoutMs, "a hung load does not wedge the queue" fails (the next request starts after the timeout + gap)
  - if the signal is not aborted at timeoutMs, "abort reaches the browser" fails
  - if a slot to another host waits for the Amazon gap, "other hosts are not delayed" fails
  - if a rejected slot task leaves later requests unserved, the existing "a rejected request must never wedge the queue" spec, extended to slots, fails

### t-9 — Claim before fetch, settle unfinished at launch
- wave: 2 · depends_on: [t-5] · covers: c-7, c-8
- files: src/lib/server/checks.ts, src/lib/server/checks.spec.ts, src/hooks.server.ts, src/hooks.server.spec.ts
- description: checkWatch (the scheduler's path) claims first with one conditional UPDATE: last_checked_at and check_started_at = now, only while the watch is still due; no row back means another caller has it, so no request is made. checkNow's existing claim also sets check_started_at. recordCheck clears it inside its transaction. `settleUnfinishedChecks(db, now)`: every watch with check_started_at set gets a check_failure row (fetch_failed, "the check did not finish", stage null: not known, so not guessed), last check fields set, check_started_at cleared; no alerts, no report. hooks init runs it after migrateDb and before startScheduler. addWatch is unchanged: before its check no watch exists, so nothing can repeat at launch.
- test_contract:
  - if a scheduled check whose check() never resolves leaves the watch due at the next launch (settle, then dueWatches at the same time), checks.spec "a hung check is not fetched again at launch" fails
  - if after that simulated restart the watch has no failure row or check_started_at is still set, "a hung check shows as failed" fails
  - if Check now claims a watch after a pass listed it and the scheduled check still calls check(), "the scheduler skips a watch Check now holds" fails (check() call count 1)
  - if a success leaves check_started_at set, or sets it null outside the transaction that writes the price point, "success clears the attempt" fails (transaction made to fail after the update: both stay as they were)
  - if settleUnfinishedChecks calls afterFailure or reportCheckSettled, "settling sends nothing" fails
  - if an add whose check never resolves leaves a watch row or a failure row, "a hung add leaves nothing" fails
  - if init settles after the scheduler starts, or before migrateDb, hooks.server.spec 'order' fails

### t-10 — Cap, guard and hop-check the plain product fetch
- wave: 2 · depends_on: [t-1, t-2, t-3] · covers: c-6
- files: src/lib/server/shops/amazon/adapter.ts, src/lib/server/shops/amazon/adapter.spec.ts, src/lib/server/shops/types.ts
- description: fetchPage passes allowRedirect = isAmazonUk over https (http: landings are no longer accepted, SEC-40). Every page body is classified once through guardedParse (wall check, clickThroughUrl and classifyProductPage on one parse result). clientErrorKind learns 'too_large' and 'redirect_refused'. Mapping: too large → fetch_failed "product page too large" at 'request'; refused hop → fetch_failed "product page redirected off amazon.co.uk" at 'landing'; parse timeout → parse_failed "product page took too long to read" at 'parse'.
- test_contract:
  - if a product fetch redirected via amazon.co.uk to another host requests that host or stores its cookies, adapter.spec "an off-site hop is never fetched" fails (fake client asserts allowRedirect refuses the host; jar header unchanged)
  - if an http: landing is accepted, "no http landing" fails (SEC-40)
  - if a 6 MB page gives anything but fetch_failed at 'request', "too large" fails
  - if a page that times out the guard gives anything but parse_failed at 'parse', or the check never returns, "parse timeout" fails (guard injected with a 10 ms limit)
  - if any recorded fixture's result changes, the existing fixture specs in adapter.spec and classify.spec fail
  - if clientErrorKind returns null for 'too_large' or 'redirect_refused', types.spec fails

### t-11 — Build the hidden fetcher in main
- wave: 2 · depends_on: [t-4, t-6] · covers: c-3, c-4, c-8
- files: src/desktop/browser-fetcher.ts (new), src/desktop/browser-fetcher.spec.ts (new)
- description: createBrowserFetcher({ BrowserWindow, session, policy }) returns a BrowserBridge. The window is created lazily on the first load: show false, focusable false, skipTaskbar, paintWhenInitiallyHidden false, partition 'persist:amazon-fallback' (its own on-disk cookies, decision browser_cookies), sandbox, contextIsolation, no nodeIntegration, no preload, backgroundThrottling false; setAudioMuted(true) before the first loadURL. load: one at a time (a second concurrent call rejects; the lane makes that a bug), status from the main frame's did-navigate, html read in an isolated world, its length first and refused 'too_large' over 5 MB so an oversized page is never copied into main. Abort: webContents.stop(), and the window destroyed if the load has not ended 2 s later. render-process-gone or unresponsive: reject 'crashed', destroy, recreate on next load. shutdown(): rejects the load in flight and every later one with 'stopped', destroys the window.
- test_contract:
  - if show, showInactive, focus or moveTop is ever called on the fallback window, or it is constructed with show or focusable true, browser-fetcher.spec "never shown, never focused" fails (the fake class records every call)
  - if setAudioMuted(true) is not called before the first loadURL, "muted before it loads" fails
  - if the window is constructed before the first load(), "made only when needed" fails (so firstWindow() in every existing e2e still gets the app window)
  - if the partition is the default session or not persist:, "own on-disk cookie store" fails
  - if a second load() while one is in flight starts a navigation, "one page at a time" fails
  - if an aborted signal does not call stop(), or a load still pending 2 s later is not ended by destroying the window, "abort ends the load" fails (fake timers)
  - if after render-process-gone the next load() uses the dead webContents, "a crashed page is replaced" fails
  - if html is read when its length is over 5 MB, "an oversized page never reaches main" fails
  - if after shutdown() a load() calls loadURL, or the in-flight load still resolves with a page, "stopped means stopped" fails
  - if the policy installer from t-6 is not installed on the partition before the first loadURL, "policy before the first load" fails

### t-12 — Publish the bridge; quit stops the browser first
- wave: 2 · depends_on: [t-4] · covers: c-5, c-8
- files: src/desktop/server.ts, src/desktop/server.spec.ts, src/desktop/lifecycle.ts, src/desktop/lifecycle.spec.ts
- description: ServerBridges gains optional browser: BrowserBridge, published before the handler import like reports; none published means today's behaviour. LifecycleDeps gains stopBrowser(); shutdown calls it first, as a logged step that cannot throw, then stops the scheduler, so a check in a browser load ends as fetch_failed inside the existing SCHEDULER_DRAIN_MS and is recorded before the database closes. The installer path runs the same shutdown, so an update is covered.
- test_contract:
  - if loadAdapterHandler publishes no browser bridge when given one, or publishes one when given none, server.spec "browser bridge" fails
  - if the bridge is published after the handler import, server.spec 'order' fails (the fake handler reads it at module load)
  - if shutdown stops the scheduler before stopBrowser, lifecycle.spec "the browser stops before the scheduler drains" fails
  - if a stopBrowser that throws or never settles delays app.exit past SHUTDOWN_DEADLINE_MS, or skips closing the database, lifecycle.spec "a stuck browser does not hold quit" fails
  - if a restart for an update does not call stopBrowser, lifecycle.spec "update quit stops the browser" fails

### t-13 — Retry walled checks in the browser
- wave: 3 · depends_on: [t-1, t-4, t-8, t-10] · covers: c-1, c-2, c-3, c-5, c-6
- files: src/lib/server/shops/amazon/adapter.ts, src/lib/server/shops/amazon/adapter.spec.ts, src/lib/server/shops/types.ts, src/lib/server/shops/index.ts, src/lib/server/checks.spec.ts
- description: CheckDeps gains optional browser; checkUrl reads readBrowserBridge() per check (never at module load). The adapter keeps one wall memory. Plain path walls (after its one click) → markWalled and, with a bridge, retry in the browser; while browserFirst() the product page goes straight to the browser. The browser phase holds withBrowser, and each load goes through client.slot with BROWSER_LOAD_TIMEOUT_MS = 60_000. Button-only wall in the browser: one load of clickThroughUrl's URL with the product page as referer (a GET form press), then the landing; if that is not the requested product page, one load of it. A real captcha (clickThroughUrl null), or a wall after the press: blocked at 'browser', no further load. Browser html goes through the same guardedParse, landing and classify as plain. Short links still resolve by plain fetch. No bridge: byte-for-byte today's blocked at 'wall'.
- test_contract:
  - if a plain wall followed by browser loads of recorded-captcha-continue.html then recorded-plain.html does not end as a success with recorded-plain's price, adapter.spec "wall, then the browser clears it" fails (c-1, the recorded wall page followed by a product page)
  - if that success, through checkWatch, is not recorded as a price point with the watch's failure cleared, checks.spec "a browser success is a normal check" fails
  - if the browser presses more than once, or the press is not a load of exactly clickThroughUrl's URL with the product page as referer, "one press, the same as plain" fails
  - if synthetic-captcha.html in the browser makes any further load, "a real captcha is never submitted" fails; its result must be blocked at 'browser'
  - if a slot timeout gives anything but fetch_failed at 'browser', or the slot is asked for anything but 60_000 ms, "60 s, then fetch_failed" fails
  - if a refusal ('off_site', 'too_large', 'crashed', 'stopped') gives anything but fetch_failed at 'browser' with no price, "refusals fail the check" fails
  - if the check within 24 h after a wall makes any plain product request, "straight to the browser for 24 h" fails; at 24 h it makes a plain request again
  - if with no bridge a wall gives anything but failure('blocked', 'Amazon served a robot-check (captcha) page', 'wall'), "no browser outside Electron" fails (c-5)
  - if a plain wall with no bridge still flips the adapter into browser-first (so later checks skip plain and fail), "no bridge, no browser-first" fails
  - if two concurrent checks' browser loads interleave (A's press between B's loads), "one check holds the browser" fails
  - if a 6 MB browser html, or one that times out the guard, gives a price, "the browser page is capped and guarded too" fails (c-6)
  - if a browser page landing on another ASIN or another amazon page gives a price, the landing spec fails
  - if checkUrl reads the bridge once at import, "read per check" fails (published after import, still used)

### t-14 — Wire the fetcher into main
- wave: 3 · depends_on: [t-7, t-11, t-12] · covers: c-3, c-4, c-5, c-8
- files: src/desktop/main.ts, src/desktop/main.spec.ts, src/desktop/boundary.spec.ts
- description: main builds one fetcher with BrowserWindow and session.fromPartition('persist:amazon-fallback'), the policy, and the seam's test origin (takeBrowserTestOrigin before serverEnv, like the other read-and-delete variables). Passes it as ServerBridges.browser and fetcher.shutdown as stopBrowser. Header comment updated.
- test_contract:
  - if main constructs any BrowserWindow for the fallback during startup, main.spec "no fallback window at launch" fails
  - if the fallback uses session.defaultSession, or the session-gate cookie is set on its partition, main.spec "app cookies stay out" fails
  - if PRICE_CHECK_E2E_BROWSER_ORIGIN is still in process.env or the server env after launch, main.spec fails
  - if quit does not call the fetcher's shutdown, main.spec "quit stops the browser" fails
  - if any non-spec module outside src/desktop imports browser-fetcher.ts, browser-policy.ts or browser-seam.ts, or anything but main.ts value-imports electron, boundary.spec fails (red-proved with a planted import)

### t-15 — Prove the hidden browser in desktop e2e (PR CI)
- wave: 4 · depends_on: [t-14] · covers: c-1, c-2, c-3, c-4, c-8
- files: e2e/desktop/launch.ts, e2e/desktop/harness.e2e.ts, e2e/desktop/fixture-shop.ts (new), e2e/desktop/browser-fallback.e2e.ts (new)
- description: Observed in PR CI only: opens windows; never on Michal's Mac. launch.ts gains browserOrigin, set as PRICE_CHECK_E2E_BROWSER_ORIGIN and refused unless on 127.0.0.1. fixture-shop.ts is a loopback server serving the recorded fixtures under /dp/<ASIN> and test-only routes: a redirect to another host, a pop-up page, a download, permission requests, an <audio autoplay>, a 6 MB page, a never-ending response, a fetch to the app's own origin. It logs every request. The spec calls the published bridge through electronApp.evaluate (the scheduler stays off: no check, no live request).
- test_contract:
  - if the real browser's html for /dp/<ASIN> serving recorded-plain.html does not classify (classifyProductPage in the spec) to the same price as the raw file, browser-fallback.e2e "the live DOM classifies like the file" fails
  - if, after loading recorded-captcha-continue.html and its press, the landing is not the product page, it fails (c-1 with the real browser)
  - if the fallback window is ever visible, focused, or BrowserWindow.getFocusedWindow() changes during loads, or electronApp.windows() grows, it fails (c-3)
  - if webContents.isAudioMuted() is false, or the fixture log shows the audio file requested, it fails
  - if the fixture log shows any request that is not to the fixture origin, it fails: the recorded pages' Amazon asset URLs must never leave the machine (r-01)
  - if the other-host redirect, the pop-up, the download or any permission is granted or reached, it fails (Notification.requestPermission and geolocation read 'denied'; no download file; no new window)
  - if the page's fetch to the app's origin reaches the app server, or the partition holds pc_session, or the default session holds a fixture cookie, it fails (c-4)
  - if a cookie the fixture sets is gone after relaunch(), it fails (decision browser_cookies)
  - if the 6 MB page returns html, it fails
  - if quitting during the never-ending load takes longer than SHUTDOWN_DEADLINE_MS + 2 s, or the app is still running, it fails (c-8)
  - if launch.ts accepts a non-loopback browserOrigin, harness.e2e 'launcher env' fails
  - observed: test (linux), (macos) and (windows) green in PR CI

### t-16 — Guard the packaged smoke (PR CI)
- wave: 4 · depends_on: [t-14] · covers: c-4, c-5
- files: e2e/packaged/launch-packaged.ts, e2e/packaged/smoke.packaged.ts
- description: Observed in PR CI only. launch-packaged sets PRICE_CHECK_E2E_BROWSER_ORIGIN to a loopback server that logs requests; the smoke makes no check (r-01).
- test_contract:
  - if the packaged app's logging server records any request, smoke.packaged "seam refused when packaged" fails
  - if the packaged app has created the persist:amazon-fallback partition folder by the end of the smoke (no wall happened, so no window may exist), it fails
  - observed: the packaged steps of test (linux), (macos) and (windows) green in PR CI

### t-17 — Document the browser fallback
- wave: 4 · depends_on: [t-13, t-14] · covers: c-1, c-4
- files: ARCHITECTURE.md, README.md
- description: ARCHITECTURE: the browser bridge from main, the lane and the client slot, the 24 h memory, its own cookie store, the policy, the 'browser' stage, the attempt claim and the launch settle. README: one short paragraph: walled checks retry in a hidden browser of the app's own; nothing is signed in or typed.
- test_contract:
  - if ARCHITECTURE.md does not name the browser bridge, the 'persist:amazon-fallback' store, the 'browser' stage and check_started_at, the diff review rejects it
  - if either file gains a host name or address beyond amazon.co.uk, repo-hygiene.spec fails (r-03)

---

## Coverage

- c-1 -> t-4, t-13, t-15, t-17
- c-2 -> t-1, t-13, t-15
- c-3 -> t-6, t-8, t-11, t-13, t-14, t-15
- c-4 -> t-6, t-7, t-11, t-14, t-15, t-16, t-17
- c-5 -> t-4, t-12, t-13, t-14, t-16
- c-6 -> t-2, t-3, t-6, t-10, t-13
- c-7 -> t-2, t-5, t-9
- c-8 -> t-4, t-8, t-9, t-11, t-12, t-14, t-15

8/8 criteria covered.

## Judgment calls

- Parse limit: node:vm runInNewContext timeout around the synchronous parse; rejected a worker thread, because a worker file in the adapter-node bundle and app.asar is a new packaging risk on three OSes, and the vm approach is gated by a precondition proving termination reaches outer-realm functions.
- Gap sharing and timeout: browser loads take a turn on the existing client queue (client.slot) that owns the 60 s deadline; rejected a separate browser queue with its own gap, which would let a plain fetch and a browser load hit Amazon back to back.
- Two serializers: the client slot serializes single loads and the lane serializes a check's whole browser phase; rejected the slot alone, because a press from check A could land between check B's loads. The lane never waits on the client while holding the client, so they cannot deadlock.
- The press: a GET load of clickThroughUrl's URL with the product page as referer, decided server-side by the existing wall.ts; rejected clicking via executeJavaScript, which runs code in Amazon's page and adds a path that could submit a real captcha form.
- Attempt record: a check_started_at column with a launch-time settle; rejected writing a provisional failure row before every fetch, which shows "failed" in the UI for up to 60 s per browser check and needs deleting on every success.
- Stage for a settled unfinished check: null ("not known, so not guessed", as rows before stages); rejected 'adapter' or 'request', which would claim a stage that was not seen.
- addWatch gets no claim: nothing exists before its check, so nothing can repeat at launch; rejected creating the watch before the add's check, which would change decision identity_before_check.
- Browser-first window uses the monotonic clock as well; accepted that system sleep (which monotonic time on macOS does not count) makes it run longer than 24 h of wall time. The longer side is the safer one: one request per check.
- A wall seen in the browser restarts the 24 h; rejected "only plain walls start it": a walling browser is the strongest sign Amazon is still walling.
- No bridge means no browser-first: the memory is only set when a retry is possible; otherwise dev and web tests would skip plain fetch and break c-5's "as it is today".
- Browser-phase failures use stage 'browser'; but a browser page that is read and has no offer or no price keeps 'offer' / 'parse', so reports tell "could not get the page" from "the page changed".
- Hidden BrowserWindow (show false, focusable false, created lazily) over a detached WebContentsView: the BrowserWindow path is the documented one, and lazy creation keeps every existing e2e's firstWindow() and window counts unchanged.
- Live DOM html (isolated world) over the raw response body via the CDP debugger: fewer moving parts; the risk that Amazon's JS reshapes the DOM is bounded by the e2e "classifies like the file" test, and remains a residual risk against live Amazon that no test may check (r-01).
- e2e drives the bridge directly through electronApp.evaluate with the scheduler off; rejected a full scheduled check in e2e, which would need the plain client pointed at a fake Amazon too (a second seam) or a live request. The full check chain is proved in vitest (t-13).
- Test seam widens the allow-list by exactly one loopback origin (refused packaged); rejected intercepting https in the partition, because webRequest hooks may not see protocol-handled requests, so the shipped policy would go untested.
- Not covered, flagged: Node's http server requestTimeout (300 s) can cut off an add that queues behind several browser checks, though the check itself still finishes and is recorded; and SEC-41's second half (a clock set back leaves last_checked_at in the future, so the watch is not due) is outside c-7's text, which names the gap only.
