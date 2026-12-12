# Panel draft: mvp lens

Phase 08-browser-fallback: 7 tasks across 4 waves

The design keeps almost all logic in plain TypeScript that vitest's server project can test, with a thin Electron layer:

- The browser is a second lane of the existing rate-limited client, `request(url, { via: 'browser' })`. It shares the client's single FIFO queue and its per-host `lastSettled` map. That one change gives c-3 (one page at a time, the same gap), c-8 (concurrent checks queue) and the 60 s deadline. The phase adds no browser queue of its own.
- Main publishes a `BrowserBridge` on globalThis, following report-bridge's pattern. When no bridge is published (outside Electron), the adapter gets no browser client, so a wall is recorded as blocked at stage 'wall', as today (c-5).
- The adapter holds the 24 h browser-first state in memory, next to its cookie jar.

```
Wave 1
  t-1  Cap, hop-check and queue the shop client
       files:    src/lib/server/shops/http-client.ts, src/lib/server/shops/http-client.spec.ts,
                 src/lib/server/shops/types.ts
       covers:   c-3, c-6, c-7, c-8
       contract: 5 MB + 1 byte body rejects; an off-host redirect hop is never requested

  t-2  Record the attempt first; guard the parse
       files:    src/lib/server/checks.ts, src/lib/server/checks.spec.ts,
                 src/lib/server/shops/amazon/classify.ts, src/lib/server/shops/amazon/classify.spec.ts
       covers:   c-6, c-7, c-8
       contract: a check that never settles leaves a failed attempt and no price point

  t-5  Hidden, locked-down browser fetcher in main
       files:    src/desktop/browser-fetcher.ts (new), src/desktop/browser-fetcher.spec.ts (new)
       covers:   c-3, c-4, c-6
       contract: will-redirect to a non-allowed host is prevented; window.open is denied

Wave 2 (t-3 depends t-1, t-2; t-4 depends t-1)
  t-3  Retry walled checks in the browser
       files:    src/lib/server/shops/types.ts, src/lib/server/shops/amazon/adapter.ts,
                 src/lib/server/shops/amazon/adapter.spec.ts, src/lib/server/shops/amazon/url.ts,
                 src/desktop/report-event.spec.ts
       covers:   c-1, c-2, c-3, c-5, c-6
       contract: recorded wall then recorded product page records the price

  t-4  Browser bridge, wired into checkUrl
       files:    src/lib/server/browser-bridge.ts (new), src/lib/server/browser-bridge.spec.ts (new),
                 src/lib/server/shops/index.ts
       covers:   c-5, c-8
       contract: no published bridge means checkUrl passes no browser client

Wave 3 (depends t-3, t-4, t-5)
  t-6  Wire the fetcher into main and quit
       files:    src/desktop/main.ts, src/desktop/main.spec.ts, src/desktop/server.ts,
                 src/desktop/server.spec.ts, ARCHITECTURE.md
       covers:   c-3, c-4, c-5, c-8
       contract: before-quit destroys the fallback window and the pending load rejects

Wave 4 (depends t-6)
  t-7  Prove the hidden browser in real Electron
       files:    e2e/desktop/browser-fallback.e2e.ts (new), e2e/desktop/launch.ts
       covers:   c-1, c-2, c-3, c-4, c-8
       contract: no visible or focused fallback window; off-host, pop-up, download, permission refused
```

## Tasks in full

### t-1: Cap, hop-check and queue the shop client (wave 1)

- **depends_on:** none
- **covers:** c-3, c-6, c-7, c-8
- **description:**
  - **Clock:** `now` defaults to `performance.now`, not `Date.now` (SEC-41).
  - **Body cap:** the body is read as a stream and cut off at `MAX_PAGE_BYTES` (5 MB). The cut ends in a `ClientError` of a new kind `'too_large'`, which `clientErrorKind` in types.ts learns (SEC-30).
  - **Redirects:** a `follow` request is followed hop by hop, with `redirect: 'manual'` and at most 5 hops. Each `Location` is checked against an `allowRedirect(url)` predicate from the request options before it is requested (SEC-40).
  - **Browser lane:** a request with `via: 'browser'` goes through an injected `browser: () => BrowserLoad | undefined` instead of fetch. It uses the same tail queue and the same `lastSettled` gap. Its deadline is `BROWSER_TIMEOUT_MS` (60 000), and it aborts the load's `AbortSignal` when the deadline passes. The same size cap applies to its body. With no loader it rejects with a `'network'` error.
  - **Types:** types.ts gains `via`, `allowRedirect` and `CheckDeps.browser?: ShopClient`.
- **test_contract:**
  - If a 5 MB + 1 byte body (gzip-sized stream from the fake fetch) resolves instead of rejecting with kind `'too_large'`, the http-client.spec 'size cap' test fails.
  - If a redirect chain's second hop points off the allowed hosts and the fake fetch is still called for that hop, http-client.spec 'redirect per hop' fails. An http: hop is refused the same way, and so is a 6th hop.
  - If `Date.now` jumping forward one hour between two requests to one host lets the second start before `minGapMs`, http-client.spec 'clock jump' fails. `performance.now` is advanced by the test only.
  - If two concurrent `via: 'browser'` requests call the loader at the same time, or if the second starts sooner than `minGapMs` after the first settled, http-client.spec 'browser queue' fails.
  - The same failure applies when a plain request and a browser request to the same host come within one gap.
  - If a browser load that never settles is not rejected with kind `'timeout'` at 60 000 ms (fake timers), http-client.spec fails. It also fails if the load's signal is not aborted, or if the next queued request does not then run.
  - If a 5 MB + 1 byte browser body resolves, http-client.spec fails.

### t-2: Record the attempt first; guard the parse (wave 1)

- **depends_on:** none
- **covers:** c-6, c-7, c-8
- **description:**
  - **Attempt first:** before `deps.check`, `checkWatch` records the attempt in one transaction. It sets `lastCheckedAt`, `lastCheckReason: 'fetch_failed'` and `lastCheckMessage: 'check did not finish'`, and inserts a `check_failure` row with a known id. `recordCheck` then settles that row: it updates the row on failure and deletes it on success, and the watch fields are written as today. This needs no schema change. `checkNow`'s claim stays as it is.
  - **Parse guard:** classify.ts exports a `readablePage(html)` guard. It refuses an unclosed `<!--` comment in one linear scan (node-html-parser is quadratic on those), and it refuses when one parse exceeds `PARSE_BUDGET_MS`, measured with `performance.now`. Either refusal returns `parse_failed` at stage 'parse'.
- **test_contract:**
  - If a check whose result never settles leaves the watch without `lastCheckReason 'fetch_failed'`, without a failure row or with a new price point (read through a second query while it hangs), checks.spec 'attempt recorded before fetch' fails.
  - If that watch is returned by `dueWatches` at the next simulated launch inside the interval, checks.spec fails.
  - If a successful check leaves the pre-recorded failure row in `failureHistory`, checks.spec fails. The same applies if a failed check leaves two rows.
  - If a page with an unclosed `<!--` followed by 1 MB of text reaches node-html-parser, or the guard returns anything but `parse_failed`/'parse', classify.spec 'unclosed comment' fails.
  - If a parse that a fake clock shows over the budget is accepted, classify.spec 'parse budget' fails.
  - If any recorded fixture (manifest) is refused by `readablePage`, classify.spec fails.

### t-5: Hidden, locked-down browser fetcher in main (wave 1)

- **depends_on:** none
- **covers:** c-3, c-4, c-6
- **description:**
  - **Shape:** `createBrowserFetcher({ BrowserWindow, session, isAllowedUrl, isPackaged, env })` is the window logic with Electron injected structurally. It is not wired into main in this task.
  - **Window:** one hidden `BrowserWindow` is created lazily with `show: false`, `focusable: false`, `skipTaskbar: true` and no preload. Its webPreferences are sandbox, contextIsolation, no nodeIntegration and `partition: 'persist:shop-browser'`. Audio is muted. The fetcher never calls show() or focus().
  - **Lockdown:** pop-ups are denied with `setWindowOpenHandler`. will-navigate, will-redirect and will-frame-navigate call preventDefault when a URL is not allowed. Downloads are cancelled with `will-download` preventDefault. The permission request, check and device handlers all deny.
  - **Loading:** `load(url, signal)` loads one URL. On abort it calls `webContents.stop()`. It resolves `{ status, url, body }`: the status from did-navigate's response code, the body as outerHTML via `executeJavaScript`. A load started while another is in flight rejects. `close()` destroys the window and rejects any pending load.
  - **E2E override:** the test-only `PRICE_CHECK_E2E_BROWSER_ORIGIN` adds exactly one http://127.0.0.1:<port> origin to the allowed URLs. It is read once and deleted, and ignored when isPackaged, as notify-seam does.
- **test_contract:**
  - If the BrowserWindow is constructed without `show: false`, `focusable: false` and `skipTaskbar: true`, or with a preload, browser-fetcher.spec 'hidden window' fails. It also fails if `show()` or `focus()` is ever called, or if audio is not muted.
  - If the partition is not a `persist:` partition, or the fetcher touches `session.defaultSession`, browser-fetcher.spec 'own cookies' fails.
  - If will-redirect or will-navigate to `https://evil.example/` or to the app's 127.0.0.1 origin is not prevented, browser-fetcher.spec 'allowed hosts' fails.
  - If `setWindowOpenHandler` returns anything but `{ action: 'deny' }`, browser-fetcher.spec fails. It also fails if `will-download` is not prevented, or if any permission handler grants camera, geolocation or notifications.
  - If the e2e origin override is honoured with isPackaged true, or is still in env after creation, browser-fetcher.spec 'override refused when packaged' fails.
  - If aborting the signal does not call `webContents.stop()` and reject the load, browser-fetcher.spec fails. It also fails if `close()` leaves a pending load unsettled.
  - If a second concurrent `load()` reaches `loadURL`, browser-fetcher.spec fails.

### t-3: Retry walled checks in the browser (wave 2)

- **depends_on:** t-1, t-2
- **covers:** c-1, c-2, c-3, c-5, c-6
- **description:**
  - **Stage:** `ADAPTER_STAGES` gains 'browser', so report-event, the diagnostics and the `check_failure` `$type` follow. The column is plain text, so no migration is needed.
  - **Host predicate:** url.ts exports the https-only `isAllowedAmazonUrl` predicate (the moved `isAmazonUk`). The adapter passes it as `allowRedirect` on every request.
  - **Retry:** in `checkProduct`, a page that is still a wall after the existing one-click retry triggers one retry in `deps.browser` when a browser is present. A browser page that is the button-only wall gets its `clickThroughUrl` loaded once in the browser. A real captcha, or a wall that returns, is recorded as `failure('blocked', …, 'browser')`. A browser timeout, error or `too_large` becomes `fetch_failed` at 'browser'. With no `deps.browser`, a wall is recorded as blocked at 'wall', as today.
  - **24 h browser-first:** a plain-fetch wall sets an in-memory `browserFirstUntil` of `performance.now()` + 24 h, with the clock injectable. While it holds, the product page goes straight to the browser.
  - **Parse guard:** `readablePage` from t-2 guards both bodies before any parse.
- **test_contract:**
  - If the plain client serving recorded-captcha-continue.html (no 302 on submit) followed by a browser serving recorded-plain.html does not give `ok: true` with the fixture's `pricePence`, adapter.spec 'wall then browser' fails.
  - If a browser serving recorded-captcha-continue.html does not get exactly one request for the `clickThroughUrl` before recorded-plain.html, adapter.spec 'browser presses the button once' fails.
  - If a browser serving synthetic-captcha.html makes any further request, or the result is not blocked at stage 'browser', adapter.spec 'real captcha is never submitted' fails.
  - If deps without a browser and a plain wall give anything but blocked at stage 'wall', adapter.spec 'no browser outside Electron' fails.
  - If the second check within 24 h makes a plain request, or the first check after 24 h + 1 ms (fake clock) does not, adapter.spec 'browser-first for 24 h' fails.
  - If a browser timeout rejection is not `fetch_failed` at stage 'browser', adapter.spec fails.
  - If a failure with stage 'browser' is dropped or turned into 'unknown' in the built event, report-event.spec 'browser stage' fails. The `check_failure` schema spec already iterates `ADAPTER_STAGES`, so its round trip also covers 'browser'.
  - If any product request goes out without `allowRedirect`, or `isAllowedAmazonUrl` accepts http: or a non-amazon.co.uk host, adapter.spec or url.spec fails.

### t-4: Browser bridge, wired into checkUrl (wave 2)

- **depends_on:** t-1
- **covers:** c-5, c-8
- **description:**
  - **Bridge module:** `browser-bridge.ts` publishes and reads `{ load(url, signal) }` under `Symbol.for('price-check.browser')`, using report-bridge's globalThis pattern. It imports types only, so main can bundle it.
  - **Wiring:** the shared client's `browser` loader reads the bridge lazily. `checkUrl` passes `browser: { request: (u, o) => shared.request(u, { ...o, via: 'browser' }) }` only when a bridge is published. So the scheduler, Check now and adding a watch all share the one queue.
- **test_contract:**
  - If `readBrowserBridge()` returns anything before `publishBrowserBridge`, or the published object after it is not the same instance, browser-bridge.spec fails.
  - If `checkUrl` with no published bridge hands the registry a `deps.browser`, browser-bridge.spec 'outside Electron' fails.
  - If a published bridge's `load` is not the loader the shared client's browser lane calls, browser-bridge.spec fails.
  - If browser-bridge.ts gains a non-type import, the main-bundle boundary in browser-bridge.spec fails, as report-bridge.spec does for its own file.

### t-6: Wire the fetcher into main and quit (wave 3)

- **depends_on:** t-3, t-4, t-5
- **covers:** c-3, c-4, c-5, c-8
- **description:**
  - **Server bridges:** `ServerBridges` gains `browser?: BrowserBridge`, and `loadAdapterHandler` publishes it before the import, as `reports` is.
  - **Main wiring:** main.ts builds one `createBrowserFetcher`. It passes `isAllowedAmazonUrl`, `app.isPackaged` and `process.env`, reading the e2e override before `serverEnv` like the other read-and-delete variables. It hands the fetcher to `loadAdapterHandler`.
  - **Quit:** the first 'before-quit' calls `fetcher.close()`. The in-flight browser check then rejects, and is recorded as `fetch_failed` inside the existing scheduler drain. If the drain times out, the attempt row from t-2 stands. The quit order and time limits do not change.
  - **Docs:** the main.ts header and ARCHITECTURE.md get a short paragraph on the fallback browser.
- **test_contract:**
  - If main.spec's mocked electron sees `loadAdapterHandler` called without a browser bridge, or sees the fetcher create a window before the first load, main.spec fails.
  - If the first 'before-quit' does not destroy the fallback window and reject a pending load, main.spec 'quit ends the browser load' fails. It also fails if the existing shutdown steps change order or wait longer.
  - If a packaged launch keeps `PRICE_CHECK_E2E_BROWSER_ORIGIN` in `process.env` or the server's env, main.spec fails.
  - If `loadAdapterHandler` publishes the browser bridge after the handler import, server.spec 'bridges before import' fails. It also fails if publishing is not skipped when none is given.
  - If ARCHITECTURE.md does not describe the fallback browser (hidden, own persistent partition, amazon.co.uk only, shared queue), the diff review rejects it. It must name no private host.

### t-7: Prove the hidden browser in real Electron (wave 4)

- **depends_on:** t-6
- **covers:** c-1, c-2, c-3, c-4, c-8
- **description:**
  - **Where it runs:** observed in PR CI only. These tests open windows, so they never run on the developer's Mac, and the fallback window must never take focus there either.
  - **launch.ts:** gains a `browserOrigin` option, set as `PRICE_CHECK_E2E_BROWSER_ORIGIN`. The launcher refuses anything but 127.0.0.1.
  - **Fixture server:** a local server serves the scrubbed recorded fixtures: recorded-captcha-continue.html with its validateCaptcha GET answered by a 302 to recorded-plain.html. It also serves a redirect to an off-host URL, a `window.open` page, a download, a permission-request page and a never-ending response.
  - **Driving the fetcher:** the test calls the published bridge through `electronApp.evaluate` and checks the following:
    - loading the wall then pressing its button lands on the product page HTML
    - at every step, `BrowserWindow.getAllWindows()` has no visible window except the app's own, and the app window's focus is unchanged
    - the off-host redirect, the pop-up, the download and the permission prompt are each refused
    - a cookie set by the fixture is absent from `session.defaultSession`
    - the app's own origin cannot be loaded
    - quitting during the never-ending load exits within the existing quit limit
- **test_contract:**
  - If the wall fixture followed by its button press does not resolve to a body containing recorded-plain.html's `#productTitle`, browser-fallback.e2e (desktop) fails.
  - If the fallback window is ever visible or focused, or the app window loses focus to it, browser-fallback.e2e fails.
  - If the off-host redirect lands, or a second window opens after `window.open`, browser-fallback.e2e fails. The same applies if a file appears in the downloads folder, or the permission page reports 'granted'.
  - If the fixture's cookie is readable from `session.defaultSession`, or the app's 127.0.0.1 origin loads in the fallback window, browser-fallback.e2e fails.
  - If quit during a never-ending load takes longer than the existing quit limit, browser-fallback.e2e fails.
  - If the launcher accepts a non-loopback `browserOrigin`, harness.e2e's launcher-env check fails.
  - Done only when observed: test (linux), (macos) and (windows) green in PR CI.

## Coverage

- c-1 → t-3 (wall then browser success, fixtures), t-7 (real browser lands on the product page)
- c-2 → t-3 (button pressed once, captcha never submitted, 'browser' stage in reports and diagnostics), t-7
- c-3 → t-1 (one at a time, shared gap, 60 s deadline), t-5 (hidden, unfocusable, muted), t-3 (timeout → fetch_failed), t-6, t-7
- c-4 → t-5 (allowed hosts, pop-ups, downloads, permissions, own partition), t-6 (predicate wired), t-7
- c-5 → t-3 (no browser → blocked at 'wall'), t-4 (no bridge → no browser client), t-6
- c-6 → t-1 (size cap, per-hop redirects, browser body cap), t-2 (parse guard), t-3 (guard on both bodies, allowRedirect on every request), t-5 (browser hops checked)
- c-7 → t-2 (attempt before fetch), t-1 (monotonic gap)
- c-8 → t-1 (one queue for both lanes), t-4 (every caller shares it), t-2 (no partial price, failed attempt stands), t-6 (quit ends the load), t-7 (quit time)

Decisions: browser_after_wall → t-3; browser_cookies → t-5 (persist: partition), t-7; button_wall_click → t-3, t-7.

## Judgment calls

- **Browser queue:** I chose to run the browser as a `via: 'browser'` lane of the existing rate-limited client. I rejected a separate browser queue with its own gap, because one FIFO and one `lastSettled` map give c-3's shared gap and c-8's queueing with no new structure.
- **Pressing the button:** the browser "presses" the button-only wall by loading `clickThroughUrl` (the form's GET target) once. I rejected scripting a click with `executeJavaScript`. The GET target is the same request the plain fetch makes and stays inside the host checks, and no page script is needed.
- **Stage list:** I added 'browser' to `ADAPTER_STAGES` with no migration and no report-event code change. The column is plain text and report-event, the diagnostics and the schema spec read the shared list, so one assertion in report-event.spec is enough.
- **Recording the attempt:** the attempt is pre-recorded as a `check_failure` row that the settled result updates or deletes. I rejected a new 'attempt' column or table: c-7 needs no schema change if the pending attempt already looks like a failed check.
- **Parse time limit:** I chose a linear unclosed-comment precheck plus a measured parse budget. I rejected parsing in a worker thread with a hard timeout. The worker would have to load under both the adapter:check CLI's type stripping and the Electron bundle, while the cap plus the precheck remove the known quadratic case.
- **24 h clock:** the 24 h browser-first window uses `performance.now` and is set only by a plain-fetch wall. A wall seen in the browser does not extend it. That follows the locked decision's wording, and in-memory state resets at restart anyway.
- **Real-Electron test:** I kept one real-Electron e2e task (t-7) rather than relying on mocked-electron specs alone. Whether Electron honours `focusable: false`, will-redirect, the window-open handler and the permission handler cannot be proved with mocks, and c-3 and c-4 are about exactly that.
- **How the e2e reaches the fetcher:** t-7 drives the fetcher through the globalThis bridge, not a real check. I rejected a test seam that points the adapter at a local server. Product URLs are always amazon.co.uk, and the adapter path is already proved against fixtures in t-3.
- **Granularity:** I made no separate tasks for the 'browser' stage, the ARCHITECTURE.md update or the url predicate. Each is a few lines and is merged into the task that needs it (t-3, t-6), per the "too small" rule.
