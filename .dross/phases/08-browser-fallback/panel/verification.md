# Panel draft: verification lens (08-browser-fallback)

Lens: each criterion's ideal test contract was written first; each task is the smallest change that makes its contracts satisfiable. Most of the logic sits in plain TypeScript proved in vitest: the queue and gap, the 60 s deadline, the 24 h browser-first state, the host and redirect checks, the size and parse caps, the attempt record and the monotonic clock. The Electron layer is thin. main.spec and shop-browser.spec prove it with a structural fake of electron, and the real-Electron behaviour (hidden, no focus, refusals, quit) is proved only in desktop e2e, observed in PR CI.

Standing notes for every task:
- Windowed suites (`pnpm test:e2e:desktop`, `pnpm test:e2e:packaged`, the app itself) never run on Michal's Mac. A task whose proof is one of them says "observed in PR CI" and depends on t-2.
- No test reaches a live shop (r-01). The browser loads only loopback fixture pages in e2e, and only fakes in vitest.
- Fixtures are scrubbed and pass gitleaks (r-02). No host, address or infra detail goes anywhere (r-03).
- Every task: `pnpm lint` and `pnpm check` green, observed, before its commit (r-04).
- The version bump happens at execute and is not a plan task.

```
Phase 08-browser-fallback: 17 tasks across 6 waves

Wave 1
  t-1  Allowlist 08 verify output
       files:    .gitleaks.toml
       covers:   (gate for every later "suite green")
       contract: gitleaks-config.spec 'every phase allowlisted' fails without the 08 row (red today)

Wave 2 (depends t-1)
  t-2  Open the draft PR for CI
       files:    (none)
       covers:   (gate for c-3, c-4, c-8 e2e evidence)
       contract: five checks observed green on the t-1 baseline commit
  t-3  Add the 'browser' stage to every closed list
       files:    src/lib/server/shops/types.ts, src/lib/server/shops/types.spec.ts,
                 src/desktop/report-event.spec.ts, src/desktop/report-log.spec.ts,
                 src/lib/server/db/check-failure.schema.spec.ts
       covers:   c-2
       contract: a settled check at stage 'browser' reports tags.stage 'browser', not 'unknown'
  t-4  Harden the client: size cap, hops, monotonic clock
       files:    src/lib/server/shops/http-client.ts, src/lib/server/shops/http-client.spec.ts,
                 src/lib/server/shops/types.ts
       covers:   c-6, c-7
       contract: a gzip body inflating past 5 MB is refused; a 302 off-site is never requested
  t-5  Bound page parse time and size
       files:    src/lib/server/shops/page-limits.ts (new), src/lib/server/shops/page-limits.spec.ts (new)
       covers:   c-6
       contract: a 5 MB page of unclosed comments is refused in under 1 s
  t-6  Add watch.check_started_at column
       files:    src/lib/server/db/watch.schema.ts, src/lib/server/db/watch.schema.spec.ts,
                 drizzle/0013_check_started_at.sql (new), drizzle/meta/_journal.json,
                 drizzle/meta/0013_snapshot.json (new), src/lib/server/db/migrate.spec.ts
       covers:   c-7
       contract: upgrade 0012->0013 keeps every watch with check_started_at null
  t-7  Publish a shop-browser bridge
       files:    src/lib/server/browser-bridge.ts (new), src/lib/server/browser-bridge.spec.ts (new),
                 src/desktop/server.ts, src/desktop/server.spec.ts
       covers:   c-5
       contract: the bridge is published before the handler import; none without one
  t-8  Pure shop-browser policy
       files:    src/desktop/shop-browser-policy.ts (new), src/desktop/shop-browser-policy.spec.ts (new)
       covers:   c-4, c-6, c-3
       contract: a navigation to any non-amazon.co.uk origin, the app origin included, is refused

Wave 3
  t-9  Browser loads through the client's queue    (depends t-4, t-7)
       files:    src/lib/server/shops/http-client.ts, src/lib/server/shops/http-client.spec.ts,
                 src/lib/server/shops/types.ts, src/lib/server/shops/no-direct-fetch.spec.ts
       covers:   c-3, c-5, c-8
       contract: a browser load after a plain fetch to the same host waits the gap; 60 s abandons it
  t-10 Record the attempt before the fetch          (depends t-6)
       files:    src/lib/server/checks.ts, src/lib/server/checks.spec.ts, src/hooks.server.ts
       covers:   c-7, c-8
       contract: a check that never settles shows as failed after restart and is not due at launch
  t-11 Apply page limits in the Amazon adapter      (depends t-4, t-5)
       files:    src/lib/server/shops/amazon/adapter.ts, src/lib/server/shops/amazon/adapter.spec.ts,
                 src/lib/server/shops/amazon/classify.ts, src/lib/server/shops/amazon/wall.ts
       covers:   c-6
       contract: a refused body or redirect maps to fetch_failed at the right stage; page parsed once
  t-12 Hidden shop browser in main                  (depends t-4, t-7, t-8)
       files:    src/desktop/shop-browser.ts (new), src/desktop/shop-browser.spec.ts (new)
       covers:   c-3, c-4, c-6, c-8
       contract: the window is created show:false, focusable:false, muted, on its own persist: partition

Wave 4
  t-13 Retry walled checks in the browser           (depends t-3, t-9, t-11)
       files:    src/lib/server/shops/amazon/adapter.ts, src/lib/server/shops/amazon/adapter.spec.ts,
                 src/lib/server/shops/amazon/browser-first.ts (new),
                 src/lib/server/shops/amazon/browser-first.spec.ts (new)
       covers:   c-1, c-2, c-5
       contract: recorded wall, then the browser's product page, gives an ok check with the fixture's price
  t-14 Wire the browser into main and quit          (depends t-12)
       files:    src/desktop/main.ts, src/desktop/main.spec.ts, src/desktop/lifecycle.ts,
                 src/desktop/lifecycle.spec.ts
       covers:   c-3, c-5, c-8
       contract: quit stops the browser before the scheduler drain; a hung load does not delay exit

Wave 5
  t-15 Prove the fallback end to end in vitest      (depends t-10, t-13)
       files:    src/lib/server/browser-fallback.spec.ts (new)
       covers:   c-1, c-2, c-5, c-7, c-8
       contract: scheduled + Check now + add watch at once never have two browser loads in flight
  t-16 Test the hidden browser in the real app      (depends t-2, t-14)
       files:    e2e/desktop/launch.ts, e2e/desktop/harness.e2e.ts, e2e/desktop/shop-browser.e2e.ts (new),
                 src/desktop/testing/shop-server.ts (new)
       covers:   c-3, c-4, c-6, c-8
       contract: observed: test (linux), (macos) and (windows) green in PR CI

Wave 6
  t-17 Document the fallback browser                (depends t-15, t-16)
       files:    ARCHITECTURE.md, README.md
       covers:   c-1, c-4, c-5
       contract: repo-hygiene.spec and readme.spec stay green; the diff review checks the content
```

## Tasks in full

### t-1 Allowlist 08 verify output (wave 1)
- depends_on: []
- description: Add `'^\.dross/phases/08-browser-fallback/tests\.json$'` to the tests.json path list in .gitleaks.toml, next to the 07 row, in the same anchored form. scripts/gitleaks-config.spec.ts is red on this branch until the row lands, because 08 now has a spec.toml, so every later "suite green" waits on this task.
- test_contract:
  - if the 08 row is missing, unanchored or misspelt, gitleaks-config.spec 'every phase allowlisted' fails (red today, green after)

### t-2 Open the draft PR for CI (wave 2)
- depends_on: [t-1]
- description: No file changes. Push phase/08-browser-fallback and open a DRAFT PR into milestone/v0.2. The body says what the phase does and names no host or address. Later windowed tasks push to the branch once per finished wave and read the result with `gh pr checks`. Read ~/.claude/memory/reference_ci_pipeline_optimisation.md first.
- test_contract:
  - if the PR targets anything but milestone/v0.2 or main, no workflow starts and `gh pr checks` lists nothing: the task is not done
  - if static, gitleaks and test (linux), (macos), (windows) are not all observed green on the t-1 commit, the task stays open: that run is the baseline later e2e failures are compared against

### t-3 Add the 'browser' stage to every closed list (wave 2)
- depends_on: [t-1]
- description: Append 'browser' to ADAPTER_STAGES in types.ts, with its doc comment ("the fallback browser's load, its wall, or its refusal"). report-event.ts, report-log.ts and the check_failure `$type` all read ADAPTER_STAGES, so they need no code change, and no migration is needed because stage is a plain text column. Only the specs that spell out stages change.
- test_contract:
  - if ADAPTER_STAGES is not exactly the old eight followed by 'browser', types.spec 'stages' fails
  - if failure('blocked', …, 'browser') throws, types.spec fails. If failure(…, 'browsr') does not throw, it also fails
  - if a SettledCheck with stage 'browser' builds an event whose tags.stage is 'unknown' or missing, report-event.spec fails
  - if the diagnostics text for a failed check at stage 'browser' does not show the stage 'browser', report-log.spec fails
  - if a check_failure row with stage 'browser' does not round-trip, check-failure.schema.spec 'stage' fails (its loop over ADAPTER_STAGES picks it up; asserted to include 'browser')

### t-4 Harden the client: size cap, hops, monotonic clock (wave 2)
- depends_on: [t-1]
- description: http-client.ts gets three changes.
  - (a) The body is read from the stream with a byte cap, MAX_PAGE_BYTES = 5 MiB (exported), counted after decompression. A content-length over the cap is refused before any read. On refusal the stream is cancelled and the client throws a ClientError with the new kind 'too_large'.
  - (b) The client never passes redirect:'follow' to fetch. A request that wants redirects followed passes `followRedirects: { allow(url: URL): boolean; max: number }`. The client then follows hops manually, inside the same queue slot and gap, and checks each Location against allow() before requesting it. A refused hop throws kind 'redirect_refused', and too many hops do the same.
  - (c) The default `now` is performance.now (monotonic), not Date.now.
  - types.ts: ShopRequestOptions gains followRedirects, and ShopClientErrorKind and clientErrorKind gain 'too_large' and 'redirect_refused'. Nothing else in types.ts changes; t-3 edits ADAPTER_STAGES only.
- test_contract:
  - if a loopback node:http server's ~50 KB gzip body that inflates to 20 MB is not rejected with kind 'too_large', or more than MAX_PAGE_BYTES + one chunk is read, http-client.spec 'decompressed cap' fails (loopback only, r-01)
  - if a response with content-length over the cap has its body read at all, http-client.spec fails
  - if a 302 to an off-site host or to http:// amazon reaches the fake fetch as a second call, http-client.spec 'per-hop' fails: the refused URL must never be requested
  - if a chain amazon → amazon → off-site is refused only after the off-site request, or a chain of max+1 allowed hops succeeds, http-client.spec fails
  - if any request reaches the fake fetch with init.redirect === 'follow', http-client.spec 'never follow blindly' fails
  - if two requests to one host, with Date faked and set back 1 h between them (performance not faked), wait more than minGapMs + jitterMs, or wait less than minGapMs with Date set forward 1 h, http-client.spec 'monotonic gap' fails (red on today's Date.now default)
  - if a 'too_large' or 'redirect_refused' rejection wedges the queue, the next request in http-client.spec never settles and the spec fails

### t-5 Bound page parse time and size (wave 2)
- depends_on: [t-1]
- description: New pure module page-limits.ts exports `readPage(html, { now?, limitMs? })`, which returns `{ ok: true, root } | { ok: false, why: 'too_large' | 'unparseable' | 'too_slow' }`. Its steps:
  - Refuse when the UTF-8 byte length is over MAX_PAGE_BYTES, which it imports from http-client.ts.
  - Run a linear pre-scan that refuses an unclosed `<!--`. That is node-html-parser's known quadratic input (SEC-30).
  - Parse once with node-html-parser.
  - Refuse when the parse took longer than PARSE_LIMIT_MS (2000), measured on a monotonic clock that can be injected.

  The time check runs after the parse: a synchronous parse cannot be interrupted on the main thread (see judgment calls). It imports nothing from $app.
- test_contract:
  - if a page of 5 MB minus 1 byte of repeated `<!--` with no closing is not refused as 'unparseable' within 1 s, page-limits.spec 'quadratic input' fails (without the pre-scan it runs until vitest's timeout)
  - if a page 1 byte over MAX_PAGE_BYTES (counted in UTF-8 bytes, with multi-byte characters) is accepted, or one exactly at the cap is refused, page-limits.spec 'cap boundary' fails
  - if an injected clock that advances PARSE_LIMIT_MS + 1 across the parse does not give 'too_slow', or one that advances exactly PARSE_LIMIT_MS does, page-limits.spec 'parse limit boundary' fails
  - if every recorded and synthetic fixture under amazon/fixtures is not accepted with a root, page-limits.spec 'fixtures pass' fails (no false refusals on real pages)

### t-6 Add watch.check_started_at column (wave 2)
- depends_on: [t-1]
- description: watch gains `check_started_at` integer timestamp_ms, nullable. Generate migration 0013 with `pnpm db:generate` and keep its snapshot and journal entry. Add a migrate.spec upgrade test from 0012.
- test_contract:
  - if upgrading a 0012 database with watches and failures loses a row, changes a value or leaves check_started_at non-null, migrate.spec 'upgrade 0012->0013' fails
  - if the empty-database migration does not create the column, migrate.spec 'creates every table' fails
  - if watch.schema.spec's insert/select round-trip of checkStartedAt (Date in, same ms out, null by default) fails, the column is wrong

### t-7 Publish a shop-browser bridge (wave 2)
- depends_on: [t-1]
- description: browser-bridge.ts follows report-bridge's pattern: a globalThis registry symbol 'price-check.shop-browser', type-only imports, no electron. It defines:
  - `type ShopBrowser = { load(url: string, opts: { signal: AbortSignal }): Promise<{ status: number; url: string; html: string }> }`, which rejects with an Error carrying `kind: 'timeout' | 'aborted' | 'refused' | 'too_large' | 'failed'`
  - publishShopBrowser and readShopBrowser (undefined outside Electron)

  server.ts: ServerBridges gains optional `browser: ShopBrowser`. loadAdapterHandler publishes it before the import, next to reports, and publishes nothing without one.
- test_contract:
  - if readShopBrowser returns anything but undefined before a publish, browser-bridge.spec fails (c-5: dev and web e2e have no bridge)
  - if two copies of the module (a second import via a cache-busting query) do not see the same published object, browser-bridge.spec 'two bundles' fails
  - if loadAdapterHandler imports the handler before the browser is published, server.spec 'bridges before import' fails: the fake handler module reads readShopBrowser at load time and must see it
  - if loadAdapterHandler called without browser publishes anything, server.spec fails
  - if browser-bridge.ts gains a runtime import (anything but `import type`), or imports electron or $app/*, the boundary in build-desktop.spec / boundary.spec fails

### t-8 Pure shop-browser policy (wave 2)
- depends_on: [t-1]
- description: shop-browser-policy.ts holds pure functions and constants, with no electron import:
  - SHOP_PARTITION = 'persist:shop-browser'
  - `navigationAllowed(url, origins)`: https only, host matching ^(www\.)?amazon\.co\.uk$, or an exact test origin from origins
  - `requestDecision({ url, resourceType }, { origins, appOrigin })`, which cancels:
    - a mainFrame or subFrame request that navigationAllowed refuses (every redirect hop arrives here as its own request)
    - any request at all to the app's own origin or any loopback host that is not an allowed test origin
    - image, media and font requests
  - `permissionAllowed() = false` for every permission
  - `shopBrowserOrigins({ isPackaged, env })`, which reads and deletes PRICE_CHECK_E2E_SHOP_ORIGIN. It returns the extra origin only when the app is unpackaged and the value is exactly an http://127.0.0.1:<port> origin; otherwise it returns none.
- test_contract:
  - if navigationAllowed accepts http://www.amazon.co.uk, amazon.co.uk.evil.example, www.amazon.com, a userinfo trick (https://www.amazon.co.uk@evil.example) or the app's 127.0.0.1 origin, shop-browser-policy.spec fails
  - if a mainFrame redirect hop to an off-site URL, or an xhr/fetch from a shop page to the app origin or any loopback port, is not cancelled, shop-browser-policy.spec fails
  - if image, media or font requests from amazon pass, shop-browser-policy.spec 'no media' fails (no sound, no bandwidth)
  - if permissionAllowed returns true for any of camera, microphone, geolocation, notifications, clipboard-read, media, or an unknown name, shop-browser-policy.spec fails
  - if shopBrowserOrigins returns the override with isPackaged true, accepts a non-loopback or non-http value, or leaves the variable in env, shop-browser-policy.spec fails
  - if the test origin under override allows the app's own origin (same host, different port), shop-browser-policy.spec fails: the override is exact origin, never host-wide
  - if SHOP_PARTITION does not start with 'persist:', or equals '' (the default session), shop-browser-policy.spec fails (decision browser_cookies)

### t-9 Browser loads through the client's queue (wave 3)
- depends_on: [t-4, t-7]
- description: createRateLimitedClient takes an optional `browser: ShopBrowser` and, when it has one, exposes `browse(url, { followRedirects })`. A browse joins the same FIFO tail and the same per-host lastSettled map as request(), so only one page loads at a time and the gap is shared.
  - It has its own deadline, BROWSER_TIMEOUT_MS = 60_000. At the deadline it aborts the signal it passed to the bridge and throws a ClientError with kind 'timeout'.
  - It applies MAX_PAGE_BYTES to the returned html.
  - It checks the final url against followRedirects.allow.

  The result is returned as a ShopResponse. types.ts: ShopClient gains an optional browse. getSharedClient passes readShopBrowser(), read at creation, after main has published the bridge. no-direct-fetch.spec gains a pattern so that only http-client.ts reads the browser bridge (r-01: the one gate).
- test_contract:
  - if a plain request to www.amazon.co.uk settles at t and a browse of the same host starts before t + minGapMs, http-client.spec 'browse shares the gap' fails. The reverse order is asserted too
  - if three browse() calls issued together ever have two bridge loads in flight, or run out of FIFO order, http-client.spec 'one page at a time' fails (c-8)
  - if a bridge load that never settles is not abandoned at 60_000 ms (fake timers) with kind 'timeout' and its AbortSignal aborted, or is abandoned at 59_999, http-client.spec 'browser deadline' fails
  - if a browse that times out or rejects leaves the queue wedged, the next request never settles and the spec fails
  - if a bridge result over MAX_PAGE_BYTES, or with a final url the allow() refuses, is returned rather than rejected ('too_large', 'redirect_refused'), http-client.spec fails
  - if a client created without a browser has a browse property, http-client.spec fails (c-5: no Electron, no retry)
  - if any non-spec source under shops/ or cli/ other than http-client.ts and index.ts references readShopBrowser, no-direct-fetch.spec fails (red-proved with a planted reference)

### t-10 Record the attempt before the fetch (wave 3)
- depends_on: [t-6]
- description: checkWatch first sets, in one UPDATE, `last_checked_at = now` and `check_started_at = now`, and only then calls deps.check. recordCheck clears check_started_at in the same transaction that writes the outcome. A new `settleAbandonedChecks(db, now)` turns each watch with a non-null check_started_at into a recorded failure and clears it: fetch_failed, 'the check did not finish (the app stopped)', stage null, checked_at = check_started_at. hooks.server.ts init runs it after migrateDb and before startScheduler. checkNow's claim already sets last_checked_at, and it now sets check_started_at too.
- test_contract:
  - if deps.check is called before check_started_at and last_checked_at are written, checks.spec 'attempt first' fails: the fake check reads the row when it is called and must see both set
  - if a check that never settles (the promise is dropped) followed by settleAbandonedChecks does not leave exactly one check_failure row (fetch_failed, stage null) and a watch whose lastCheckReason is fetch_failed, checks.spec 'abandoned attempt' fails
  - if dueWatches at restart time (attempt + 1 min, 6 h interval) still returns that watch, checks.spec fails: a crash must not refetch at every launch
  - if a normal success or failure leaves check_started_at non-null, or settleAbandonedChecks then adds a second row, checks.spec fails
  - if a check rejected by an abort records a price_point, checks.spec 'no partial price' fails (c-8)
  - if init calls startScheduler before settleAbandonedChecks, the hooks order assertion in checks.spec or the init spec fails (the first pass must not see the abandoned watch as due)

### t-11 Apply page limits in the Amazon adapter (wave 3)
- depends_on: [t-4, t-5]
- description: The adapter reads each body once with readPage and hands the root to new root-taking variants: classifyParsedPage(root), clickThroughFrom(root) and isBotWallRoot(root). The string exports stay as thin wrappers so existing specs hold.
  - Product fetches pass followRedirects with the isAmazonUk https-only check and max 5.
  - Error mapping:
    - 'too_large' → fetch_failed 'page larger than 5 MB' at stage 'request'
    - 'redirect_refused' → fetch_failed 'product page redirected off amazon.co.uk' at stage 'landing'
    - 'unparseable' or 'too_slow' → parse_failed at stage 'parse'
  - Cookies are stored only from responses the hop check allowed (SEC-40).
- test_contract:
  - if a fake client rejecting with kind 'too_large' does not give fetch_failed at stage 'request', adapter.spec fails
  - if a product request goes out without followRedirects, or with an allow() that accepts http:// or an off-site host, adapter.spec 'per-hop' fails
  - if a 'redirect_refused' rejection is reported at any stage but 'landing', adapter.spec fails
  - if a body of unclosed comments gives anything but parse_failed at stage 'parse', or takes more than 1 s, adapter.spec fails
  - if node-html-parser's parse is called more than once per fetched body (spy), adapter.spec 'parsed once' fails
  - if any fixture in the manifest changes its classified outcome, fixtures.spec fails (the refactor is behaviour-neutral on real pages)

### t-12 Hidden shop browser in main (wave 3)
- depends_on: [t-4, t-7, t-8]
- description: shop-browser.ts runs in the main bundle, with electron injected structurally like window.ts. `createShopBrowser({ BrowserWindow, session, origins, appOrigin })` returns `ShopBrowser & { stop(): void }`.
  - The window is created on first load only, never at startup, with:
    - show:false, focusable:false, skipTaskbar:true
    - webPreferences: partition SHOP_PARTITION, sandbox, contextIsolation, nodeIntegration:false, no preload
    - webContents.setAudioMuted(true)
  - It registers on the partition's session only, never on defaultSession: onBeforeRequest backed by requestDecision, setPermissionRequestHandler and setPermissionCheckHandler denying everything, and 'will-download' cancelling the item.
  - setWindowOpenHandler denies every pop-up, and will-navigate / will-redirect are prevented when navigationAllowed refuses.
  - load() serialises internally, one at a time even if called concurrently. It resolves on did-finish-load with the status and final url, and with document.documentElement.outerHTML capped at MAX_PAGE_BYTES. It rejects with the bridge's kinds: did-fail-load is 'failed', a cancelled main-frame request is 'refused', an over-cap page is 'too_large', and an aborted signal calls webContents.stop() and gives 'aborted'.
  - stop() rejects the load in flight with 'aborted', destroys the window and refuses every later load.
- test_contract:
  - if the BrowserWindow options lack show:false, focusable:false or skipTaskbar:true, or webPreferences lacks partition === SHOP_PARTITION, sandbox:true, contextIsolation:true, nodeIntegration:false, shop-browser.spec 'hidden window' fails
  - if any window is created before the first load(), or show(), focus() or showInactive() is ever called, shop-browser.spec fails
  - if setAudioMuted(true) is not called before the first loadURL, shop-browser.spec fails
  - if any handler is registered on session.defaultSession, shop-browser.spec fails (the app's own session stays untouched)
  - if the window-open handler returns anything but { action: 'deny' }, or will-download does not call item.cancel(), or the permission handlers ever answer true, shop-browser.spec fails
  - if two overlapping load() calls produce overlapping loadURL calls on the fake webContents, shop-browser.spec 'serialised' fails
  - if a page whose outerHTML is MAX_PAGE_BYTES + 1 bytes resolves, shop-browser.spec fails ('too_large')
  - if aborting the signal mid-load does not call webContents.stop() and reject with 'aborted', shop-browser.spec fails
  - if stop() during a load does not reject it with 'aborted' and destroy the window, or a load after stop() does anything but reject at once, shop-browser.spec fails

### t-13 Retry walled checks in the browser (wave 4)
- depends_on: [t-3, t-9, t-11]
- description: browser-first.ts is pure: `createBrowserFirst({ now })` with monotonic now, offering `active()` and `wallSeen()`, and a 24 h window held in memory only (decision browser_after_wall). checkProduct then works like this:
  - If client.browse exists and browserFirst.active(), it goes straight to the browser.
  - Otherwise it does the plain fetch and today's one wall click. If the plain fetch still walls and client.browse exists, it calls wallSeen() and retries once in the browser.
  - In the browser:
    - It loads the product page.
    - On the button-only wall, it loads clickThroughFrom(root) once, then the product page once (decision button_wall_click; the click is the form's GET submit, through browse, so it is gapped too).
    - A page that still walls, or a real captcha, gives blocked at stage 'browser', and nothing further is loaded.
    - Browser timeout, abort, refusal or failure gives fetch_failed at stage 'browser'.
    - A product page goes through the same landing check and classifyParsedPage as the plain path.
  - Without client.browse, a wall is blocked at stage 'wall' as today, and browserFirst is not touched (c-5).
  - Only a plain-fetch wall opens the 24 h window: walls inside the browser do not extend it.
- test_contract:
  - if a plain fetch serving recorded-captcha-continue.html, whose click is not taken, followed by a browser serving recorded-plain.html, does not give ok with the manifest's title and pricePence, adapter.spec 'wall then browser' fails (c-1, the criterion's proof)
  - if that check makes more than one browser product load, or any plain request after the browser starts, adapter.spec 'retries once' fails
  - if a browser serving recorded-captcha-continue.html does not log exactly [product, validateCaptcha…, product], adapter.spec 'browser clicks once' fails. If it never loads a second validateCaptcha, or loads one with anything but the form's hidden fields, it also fails (c-2)
  - if a browser serving synthetic-captcha.html loads anything after the first page, or the result is not blocked at stage 'browser', adapter.spec 'real captcha untouched' fails (c-2)
  - if a client without browse given a walled page does not return blocked at stage 'wall', or makes more requests than today's (page, click, page), adapter.spec 'no Electron' fails (c-5)
  - if, after a wall at T, a check at T + 24 h − 1 ms makes any plain request, or a check at T + 24 h makes no plain request first, browser-first.spec and adapter.spec 'browser first for 24 h' fail
  - if a new createAmazonAdapter() starts browser-first, adapter.spec fails (memory only, never across restarts)
  - if a browse rejecting with 'timeout', 'aborted' or 'refused' gives anything but fetch_failed at stage 'browser', with no price on the result, adapter.spec fails (c-3, c-8)
  - if a browser landing on another amazon page or off-site is not fetch_failed at stage 'landing', adapter.spec fails (same landing check as the plain fetch)

### t-14 Wire the browser into main and quit (wave 4)
- depends_on: [t-12]
- description: main.ts:
  - takes shopBrowserOrigins({ isPackaged, env: process.env }) with the other read-and-delete variables, before serverEnv
  - builds one createShopBrowser, which creates no window yet
  - passes `browser` to loadAdapterHandler
  - hands `stop` to the lifecycle

  lifecycle.ts: LifecycleDeps gains optional `browser?: { stop(): void }`. Shutdown runs 'stopping the browser' as its first step, before the scheduler drain, so a load in flight ends at once and the drain sees the check finish. A throwing stop is logged and changes nothing. The update path goes through the same before-quit shutdown, so it is covered too. Update the header comments.
- test_contract:
  - if shutdown's step order is not ['stopping the browser', 'stopping the scheduler', 'closing the server', 'closing the database'], lifecycle.spec 'shutdown order' fails
  - if a browser stop() that throws skips any later step, lifecycle.spec fails
  - if, with a check whose browser load never settles until stop(), quit does not reach app.exit(0) well inside SHUTDOWN_DEADLINE_MS (fake timers: before SCHEDULER_DRAIN_MS elapses), lifecycle.spec 'quit during a load' fails (c-8)
  - if restart-to-update during a load does not stop the browser before installOnExit, lifecycle.spec fails
  - if starting the app constructs any BrowserWindow besides the app window before a load, main.spec fails (never shown, no focus, nothing at launch)
  - if loadAdapterHandler is not given browser, or PRICE_CHECK_E2E_SHOP_ORIGIN is still in process.env or the server's env, main.spec fails
  - if a packaged app with PRICE_CHECK_E2E_SHOP_ORIGIN set gives the shop browser any origin but amazon.co.uk, main.spec fails
  - if the existing desktop and packaged suites are not observed green in PR CI on all three systems after this commit, the task is not done

### t-15 Prove the fallback end to end in vitest (wave 5)
- depends_on: [t-10, t-13]
- description: An integration spec in the server project over the real composition: test DB, real registry and Amazon adapter, real rate-limited client (fake fetch serving the recorded fixtures, tiny gap), a fake ShopBrowser and the real checkWatch, checkNow and addWatch. Only fetch, the browser and the clocks are faked.
- test_contract:
  - if a scheduled check whose plain fetch walls (recorded-captcha-continue.html) and whose browser serves recorded-plain.html does not end with one price_point at the manifest price, no check_failure row and lastCheckReason null, browser-fallback.spec 'c-1' fails
  - if the same check with the browser serving synthetic-captcha.html does not store a check_failure row with reason blocked and stage 'browser', and report one SettledCheck with stage 'browser' to a published fake report bridge, browser-fallback.spec 'c-2' fails
  - if, with no browser, the wall does not store blocked at stage 'wall' exactly as before this phase, browser-fallback.spec 'c-5' fails
  - if a scheduler pass, a Check now and an addWatch started together while browser-first is active ever have two fake-browser loads in flight, or any of the three ends without its row, browser-fallback.spec 'c-8 queue' fails
  - if aborting the fake browser mid-load (as stop() does) leaves a price_point or a non-null check_started_at once the check settles, browser-fallback.spec 'c-8 quit' fails
  - if a check whose promise is dropped mid-load does not, after settleAbandonedChecks, show one failed check and stay off dueWatches at "restart", browser-fallback.spec 'c-7' fails

### t-16 Test the hidden browser in the real app (wave 5)
- depends_on: [t-2, t-14]
- description: Observed in PR CI only. These tests open windows and must never run on Michal's Mac.
  - src/desktop/testing/shop-server.ts is a loopback fixture server. It serves a scrubbed product fixture and the hostile pages: a 302 to a second loopback origin, window.open, an attachment download, geolocation, notification and camera requests, fetch() to the app's own origin, a Set-Cookie, a page larger than 5 MB, a page that never finishes, and an audio element.
  - launch.ts gains `shopOrigin`, set as PRICE_CHECK_E2E_SHOP_ORIGIN. The launcher refuses anything that is not http://127.0.0.1:<port>.
  - shop-browser.e2e.ts drives the published bridge through electronApp.evaluate, never through a check, so no shop adapter request is ever made (r-01). The scheduler stays off.
- test_contract:
  - if, during and after any load, a BrowserWindow other than the app window reports isVisible() true or is BrowserWindow.getFocusedWindow(), or the app window's focus state changes, shop-browser.e2e fails (c-3: never shown, never takes focus)
  - if the shop window's webContents.isAudioMuted() is false, or the audio page's media request is not cancelled, shop-browser.e2e fails (c-3: no sound)
  - if the 302 to the second origin, or a renderer navigation to it, reaches the second server, or the load resolves instead of rejecting 'refused', shop-browser.e2e fails (c-4, c-6 per hop)
  - if window.open creates a window, the download leaves a file in a temp downloads path set through app.setPath, or any of the permission requests reports granted, shop-browser.e2e fails (c-4)
  - if the page's fetch() to the app's own origin reaches the app server, or the shop partition holds the session-gate cookie, or defaultSession holds the fixture's cookie, shop-browser.e2e fails (c-4: no app pages, no app cookies)
  - if the fixture's cookie is not in the shop partition after a relaunch on the same userData, shop-browser.e2e fails (decision browser_cookies)
  - if the page over 5 MB resolves, shop-browser.e2e fails (c-6 on the browser's page)
  - if quitting during the never-ending load does not end the app within the existing quit limit and reject the load with 'aborted', shop-browser.e2e fails (c-8)
  - if the launcher starts with a non-loopback shopOrigin, or harness.e2e's 'launcher env' does not list the new variable, harness.e2e fails
  - if any non-spec module under src outside src/desktop/testing imports shop-server.ts, boundary.spec 'test helpers never ship' fails
  - observed: test (linux), (macos) and (windows) green in PR CI

### t-17 Document the fallback browser (wave 6)
- depends_on: [t-15, t-16]
- description:
  - ARCHITECTURE.md covers: the shop-browser bridge from main; browse in the one client queue (gap, 60 s, one page at a time); browser-first for 24 h, in memory; the own persist partition; the policy refusals; the 'browser' stage; the check_started_at attempt record; quit stopping the browser first.
  - README gets a short paragraph: when Amazon walls a check, the desktop app retries it in a hidden built-in browser that only opens amazon.co.uk pages, keeps its own Amazon cookies and never solves a captcha.
  - Neither file names a host or address.
- test_contract:
  - if README or ARCHITECTURE.md gains a host or address-shaped string, repo-hygiene.spec fails
  - if readme.spec's existing assertions fail on the new paragraph, the wording is wrong
  - if ARCHITECTURE.md still describes the wall as always 'blocked', or omits the bridge, the partition, the 24 h state or the stop-first quit, the diff review rejects it

## Coverage

| Criterion | Tasks |
|---|---|
| c-1 browser retry after a wall, price recorded | t-13 (proof: 'wall then browser'), t-15 (recorded through checkWatch), t-17 |
| c-2 button wall clicked once; real captcha gives blocked at 'browser', in reports and diagnostics | t-3 (stage in every closed list, report-event, report-log), t-13 (clicks once, captcha untouched), t-15 (row and settled report) |
| c-3 hidden, no focus, no sound; one page at a time; shared gap; 60 s gives fetch_failed | t-8 (media cancelled), t-9 (queue, gap, 60 s), t-12 (window options, mute, serialised), t-13 (timeout mapped to fetch_failed), t-14 (no window at launch), t-16 (real Electron, PR CI) |
| c-4 amazon.co.uk only; no redirects off-site, pop-ups, downloads or permissions; no app pages or cookies | t-8 (policy), t-12 (wired on the partition only), t-16 (real Electron), t-17 |
| c-5 desktop only; outside Electron the wall is blocked as today | t-7 (no bridge outside Electron), t-9 (no browse without a bridge), t-13 ('no Electron'), t-14 (only main publishes), t-15 ('c-5'), t-17 |
| c-6 size cap, parse limit, per-hop redirects; also on the browser's page | t-4 (plain cap and per-hop), t-5 (parse limit), t-11 (adapter mapping), t-8, t-9 and t-12 (browser hops and cap), t-16 (real browser refusals) |
| c-7 attempt recorded before the fetch; monotonic gap | t-4 (monotonic clock), t-6 (column), t-10 (attempt first, settle at launch), t-15 ('c-7') |
| c-8 browser checks queue; quit or update mid-load gives a failed attempt, no partial price, quit on time | t-9 (FIFO, one in flight), t-10 (no partial price), t-12 (stop aborts), t-13 (abort gives fetch_failed), t-14 (stop first, exit on time, update path), t-15 (three callers at once), t-16 (real quit, PR CI) |

All 8 criteria are covered. Locked decisions:
- browser_after_wall: t-13 (24 h, memory only, plain fetch after)
- browser_cookies: t-8, t-12 and t-16 (own persist partition, nothing signed in, apart from the app's cookies)
- button_wall_click: t-13 (one click, a captcha is never typed or submitted)

## Judgment calls

- **Parse time limit.** Chose: a linear pre-scan for the known quadratic input, a byte cap, and a monotonic elapsed check after the parse that refuses the result. Rejected: parsing in a worker_thread with terminate(). The server bundle (Vite SSR) and the Node type-stripped CLI would both have to emit and load a worker entry. The cap and the pre-scan bound the realistic worst case; the elapsed check refuses the rest, though it does not interrupt the parse.
- **Where browser loads join the queue.** Chose: `browse()` on the rate-limited client, so one FIFO, one lastSettled map and r-01's "one gate" cover both kinds of request. Rejected: a separate browser queue in main that talks to the client for the gap. Two queues can interleave, and "one page at a time" would then hold only by convention.
- **Per-hop checks.** Chose: client-level `followRedirects.allow` with manual hops inside one queue slot. The client never passes 'follow' to fetch, so every adapter, including v0.3's arbitrary shops, inherits the check. Rejected: per-hop logic in the Amazon adapter only. It leaves the next adapter unprotected, and it gaps every hop by 5 s.
- **Attempt record.** Chose: a `check_started_at` column (migration 0013), settled into a failure at launch before the scheduler starts. Rejected: writing a provisional fetch_failed row before the fetch and deleting it on success. It needs no migration, but every queued Check now would show "failed" for up to a minute while it waits for the browser.
- **The abandoned attempt's stage.** Chose: null, i.e. not known. Rejected: guessing 'request' or 'browser'. The crash could have happened at any step, and null already means "not known" in check_failure.
- **The button-wall click in the browser.** Chose: the server computes the click URL with today's wall.ts and asks the browser to load it, as a gapped browse. Rejected: form.submit() through executeJavaScript in main. The click would then bypass the queue and gap, and would need its own tests for the "hidden fields only" rule that wall.ts already proves.
- **Browser failure stages.** Chose: timeout, abort, refused and too-large give fetch_failed at 'browser'; a browser wall gives blocked at 'browser'. A product page fetched by the browser keeps the plain path's stages ('landing', 'offer', 'parse'). Rejected: everything from the browser at 'browser', because that would hide an out-of-stock page as a browser problem.
- **What opens the 24 h window.** Chose: only a plain-fetch wall, and walls inside the browser do not extend it. Rejected: re-arming on any wall. While the browser walls, the plain fetch would then never be tried again, which contradicts "then try the plain fetch again".
- **E2E proof route.** Chose: e2e drives the published bridge directly with an exact-origin loopback override, refused when packaged. Rejected: e2e through a full check against a redirected shop origin. That needs a production seam in the adapter's URL, and r-01 is easier to keep when no adapter code runs in e2e.
- **Subresources.** Chose: cancel image, media and font requests, and every request to loopback or the app origin, and let amazon's scripts and xhr through. Rejected: blocking all non-document requests, because Amazon's wall flow may need its scripts. Also rejected: allowing everything, which plays media and fetches the app's own pages.
- **Packaged suite.** Chose: no new packaged assertions. The packaged override refusal is proved in shop-policy and main specs, and the existing packaged suites must stay green in PR CI (t-14). Rejected: a new e2e-control command to probe the shop browser in a packaged app. It widens the test-only control channel for a unit-provable property.
- **Future timestamps (the rest of SEC-41).** Chose: out of scope. c-7 asks only for the gap's clock. dueWatches with a future last_checked_at stays as it is, so it is not silently half-fixed here.
