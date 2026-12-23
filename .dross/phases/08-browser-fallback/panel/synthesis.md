# Phase 08-browser-fallback: panel synthesis

Judge's notes, read against spec.toml (c-1..c-8, three locked decisions), rules.toml (r-01..r-04),
the planner brief and the repo. All three drafts cover 8/8 criteria on paper. Two repo facts
weighed in the scoring:

- `scripts/gitleaks-config.spec.ts` 'every phase allowlisted' iterates every
  `.dross/phases/*/spec.toml`. `.gitleaks.toml` has a 07 row (line 88) and no 08 row. So the
  suite is red on this branch today. Only the verification draft noticed this.
- `classify.ts` (isBotWall, classifyProductPage) and `wall.ts` (clickThroughUrl) take html
  strings. "Parse each page once" therefore means editing both files. Risk's t-10 relies on that
  but leaves them out of its file list. Verification lists them.

## Scores

Each cell is scored 1-5 with a one-line reason.

| Draft | Criteria coverage | Test-contract specificity | Granularity | Wave correctness |
|---|---|---|---|---|
| risk | 4: 8/8, with a named failure-mode owner for each criterion. c-8's three callers are proved only at the lane level, never through checkWatch, checkNow and addWatch together | 5: every contract names its spec, its boundary (24 h - 1 ms, 5 MB inclusive, Content-Length) and its fake. A precondition proves the vm-timeout assumption before any code is written | 5: 17 tasks with one concern each. The pure logic is split from the thin Electron layer, and the seam is separate from the policy | 4: deps are right and no wave has two tasks on one file. But there is no draft-PR task to gate the PR-CI tasks, the red gitleaks spec is not addressed, and t-10 leaves out classify.ts and wall.ts |
| mvp | 3: 8/8 nominal. The c-6 parse limit is measured after the parse and does not interrupt it. The add-watch and update-quit paths, the packaged app and the 'browser' stage in diagnostics are never asserted | 3: mostly concrete, but several say only "spec fails" with no boundary, and the c-8 quit contract reads "the existing quit limit" with no number | 2: 7 tasks. t-1 bundles four concerns (cap, hops, clock, browser lane) and t-5 bundles window, lockdown and seam, so one red mutation report cannot be pinned to a change | 3: no file collisions, but t-6 waits on t-3 for no reason and there is no PR gate before t-7's PR-CI evidence |
| verification | 4: 8/8, and t-15 adds an end-to-end vitest per criterion. But the c-6 parse limit is a check after the parse, the same weakness as mvp's | 5: off-by-one boundaries (59_999 vs 60_000, exactly at the cap), contracts that are red today, the userinfo trick, a real gzip bomb over loopback | 4: good, though t-7 bundles the bridge module with the server.ts wiring | 3: the gitleaks and draft-PR gates are right, but t-3 and t-4 both edit src/lib/server/shops/types.ts in wave 2 (t-4 even notes it), which is a same-wave collision |

**Skeleton: risk.** It has the strongest failure-mode coverage and the only enforced parse limit
(the vm timeout, gated by a precondition). It is the only draft that holds the whole browser
phase of one check (load, press, reload) in one place. Its waves have no file collisions. From
verification it takes the gitleaks and draft-PR gates, the end-to-end vitest task, the fixture
server under src/desktop/testing and several sharper boundary contracts. From mvp it takes the
"no executeJavaScript click" agreement and two contracts.

## Merged plan

```
Phase 08-browser-fallback: 20 tasks across 5 waves

Wave 1
  t-1  Allowlist 08 verify output                         [verification]

Wave 2 (all depend t-1)
  t-2  Open the draft PR for CI                           [verification]
  t-3  Add the 'browser' stage to every list              [risk+verification]
  t-4  Harden the client: monotonic gap, size cap, hops   [risk+verification+mvp]
  t-5  Add a parse deadline guard                         [risk]
  t-6  Add watch.check_started_at with its migration      [risk+verification]
  t-7  Add the browser bridge, lane and wall memory       [risk+verification]
  t-8  Write the fallback browser's session policy        [risk+verification]
  t-9  Add the test-only fixture-origin seam              [risk]

Wave 3
  t-10 Queue browser loads in the client's slot           [risk+verification+mvp]  (t-4)
  t-11 Claim before fetch, settle unfinished at launch    [risk+verification]      (t-6)
  t-12 Cap, guard and hop-check the plain product fetch   [risk+verification]      (t-3, t-4, t-5)
  t-13 Build the hidden fetcher in main                   [risk+verification+mvp]  (t-7, t-8)
  t-14 Publish the bridge; quit stops the browser first   [risk+verification]      (t-7)

Wave 4
  t-15 Retry walled checks in the browser                 [risk+mvp+verification]  (t-3, t-7, t-10, t-11, t-12)
  t-16 Wire the fetcher into main (PR CI)                 [risk+verification]      (t-2, t-9, t-13, t-14)

Wave 5
  t-17 Prove the fallback end to end in vitest            [verification]           (t-11, t-15)
  t-18 Prove the hidden browser in desktop e2e (PR CI)    [risk+verification+mvp]  (t-2, t-16)
  t-19 Guard the packaged smoke (PR CI)                   [risk]                   (t-2, t-16)
  t-20 Document the browser fallback                      [risk+verification+mvp]  (t-15, t-16)
```

I checked every wave for two tasks touching the same file and found none. Wave 2 keeps
`types.ts` to t-3 alone: the client-error-kind mapping moves to t-12, as in risk, which avoids
verification's collision. t-15 now depends on t-11 explicitly, because its checks.spec case runs
through the changed checkWatch (risk had this only by wave order). Standing rules for every task:
no live shop (r-01), fixtures scrubbed and gitleaks-clean (r-02), no host or address anywhere
(r-03), and `pnpm lint` plus `pnpm check` observed green before each commit (r-04). Nothing that
opens a window runs on the developer's Mac. Desktop and packaged suites run only in PR CI. The
version bump happens at execute and is not a task.

---

### t-1 Allowlist 08 verify output [verification]
- wave: 1 · depends_on: []
- files: .gitleaks.toml
- description: Add `'''^\.dross/phases/08-browser-fallback/tests\.json$'''` to the tests.json path list next to the 07 row, in the same anchored form. scripts/gitleaks-config.spec.ts is red on this branch until the row lands, because 08 now has a spec.toml. Every later "suite green" waits on this task.
- covers: none (gate for every later suite run)
- test_contract:
  - if the 08 row is missing, unanchored or misspelt, gitleaks-config.spec 'every phase allowlisted' fails (red today, green after)

### t-2 Open the draft PR for CI [verification]
- wave: 2 · depends_on: [t-1]
- files: none
- description: No file changes. Read ~/.claude/memory/reference_ci_pipeline_optimisation.md first. Push phase/08-browser-fallback and open a DRAFT PR into milestone/v0.2 (ci.yml runs only on PRs into main and milestone/**). The body says what the phase does and names no host or address. Later PR-CI tasks push once per finished wave, not once per commit, and read results with `gh pr checks`. This is the phase 07 pattern (07 plan t-2).
- covers: none (gate for the PR-CI evidence in t-16, t-18, t-19)
- test_contract:
  - if the PR targets anything but milestone/v0.2 or main, no workflow starts and `gh pr checks` lists nothing, so the task is not done
  - if static, gitleaks and test (linux), (macos), (windows) are not all observed green on the t-1 commit, the task stays open. That run is the baseline later e2e failures are compared against
  - observed: static, gitleaks, test (linux), (macos) and (windows) green in PR CI on the t-1 commit

### t-3 Add the 'browser' stage to every list [risk+verification]
- wave: 2 · depends_on: [t-1]
- files: src/lib/server/shops/types.ts, src/lib/server/shops/types.spec.ts, src/desktop/report-event.spec.ts, src/desktop/report-log.spec.ts, src/lib/server/db/check-failure.schema.spec.ts
- description: Append 'browser' to ADAPTER_STAGES with a doc line ("the bundled browser's retry, or what it was refused"). report-event.ts, report-log.ts and check_failure's `$type` already derive from the list, so they need no code change; the specs pin that. No migration is needed because stage is a plain text column. This is the only wave-2 edit to types.ts.
- covers: c-2
- test_contract:
  - if ADAPTER_STAGES is not exactly the old eight followed by 'browser', types.spec 'stages' fails
  - if 'browser' is missing, types.spec "failure() accepts 'browser'" fails (failure('blocked', …, 'browser') throws "unknown adapter stage"). If failure(…, 'browsr') does not throw, types.spec fails
  - if a SettledCheck with stage 'browser' builds an event whose tags.stage is 'unknown' or missing, report-event.spec "browser stage is tagged" fails
  - if the diagnostics file loses or rewrites a 'browser' stage on its round trip, report-log.spec "keeps the browser stage" fails
  - if a check_failure row inserted with stage 'browser' does not read back as 'browser', check-failure.schema.spec 'stage' fails. The spec iterates ADAPTER_STAGES and also asserts 'browser' explicitly, so the loop cannot pass vacuously
  - if a watch that fails 'blocked' at 'wall' and then at 'browser' gets one streak key instead of two, report-event.spec fails (a fallback that also walls must still be reported)

### t-4 Harden the client: monotonic gap, size cap, hops [risk+verification+mvp]
- wave: 2 · depends_on: [t-1]
- files: src/lib/server/shops/http-client.ts, src/lib/server/shops/http-client.spec.ts
- description:
  - **Clock:** the default `now` becomes performance.now. It stays injectable.
  - **Body cap:** bodies are read through the stream reader with a byte count. MAX_PAGE_BYTES is 5 MB, counted on decompressed bytes as fetch hands them over, and is exported. A Content-Length over the cap is refused before any read. An overrun cancels the stream and rejects with ClientError kind 'too_large'.
  - **Redirects:** 'follow' is never passed to fetch. The client follows hops itself with redirect 'manual', up to 5, and checks each hop with an `allowRedirect(url)` option (default: same host only). It refuses http: and rejects with kind 'redirect_refused'. The whole chain is one queued request under one deadline.
  - **Manual callers:** readBody:false and redirect 'manual' callers (submitWall, short links) behave as today.
  - **Out of scope here:** ClientErrorKind lives in http-client.ts. The adapter-side clientErrorKind mapping in types.ts is t-12's job.
- covers: c-6, c-7
- test_contract:
  - if the default clock is Date.now, http-client.spec "a clock set back does not stretch the gap" fails. Date is set back 1 h between two same-host requests with performance not faked, and the second must start within minGap + jitter (red on today's default)
  - if a clock set forward 1 h lets the second request start before minGap, "a clock set forward does not shorten the gap" fails
  - if a stream of 64 KB chunks past 5 MB is read to its end, "stops reading at the cap" fails. Reads are counted: at most one chunk may pass the cap, and the stream's cancel must be called
  - if exactly 5 MB is refused, or 5 MB + 1 byte accepted, "the cap is inclusive" fails. The count is in bytes, so a multibyte body under 5 M chars but over 5 MB is refused
  - if a ~50 KB gzip body from a loopback node:http server that inflates to 20 MB is not rejected 'too_large', or more than MAX_PAGE_BYTES + one chunk is read, "decompressed cap" fails (loopback only, r-01)
  - if a Content-Length of 6 MB is read at all, "a declared size over the cap is never read" fails
  - if a 301 to www.amazon.co.uk followed by a 302 to another host requests the other host, "every hop is checked" fails (the fake fetch records every URL)
  - if an https to http: hop is followed, "no hop to http" fails. If a sixth hop is followed, "at most five hops" fails. If a relative Location is not resolved against the current hop, or a 3xx without Location is not rejected, the hop specs fail
  - if any request reaches the fake fetch with init.redirect === 'follow', "never follow blindly" fails
  - if the response url is not the last hop's URL, "url is the landing hop" fails (the adapter's landing check reads it)
  - if a redirect chain gets one timeout per hop instead of one for the chain, "one deadline for the chain" fails
  - if a 'too_large' or 'redirect_refused' rejection wedges the queue, the next request never settles and the spec fails
  - if submitWall's or a short link's redirect 'manual' request starts following hops, the existing manual-redirect specs fail

### t-5 Add a parse deadline guard [risk]
- wave: 2 · depends_on: [t-1]
- files: src/lib/server/shops/parse-guard.ts (new), src/lib/server/shops/parse-guard.spec.ts (new)
- description: `guardedParse(html, fn, { maxBytes, timeoutMs })` refuses html over MAX_PAGE_BYTES (Buffer.byteLength) without calling fn. Otherwise it runs fn synchronously inside node:vm runInNewContext with `timeout`, so V8 ends it at the limit, even inside node-html-parser. It returns fn's value, or throws PageTooLarge or ParseTimeout. Any other throw passes through unchanged. PARSE_TIMEOUT_MS is a named constant (2000). It uses Node builtins only, so it works under type stripping, vitest, adapter-node and Electron main. Provisional; see Disagreement 1.
- preconditions: `{run = "node -e \"const vm=require('node:vm');const f=()=>{for(;;){}};try{vm.runInNewContext('f()',{f},{timeout:50})}catch(e){process.exit(e.code==='ERR_SCRIPT_EXECUTION_TIMEOUT'?0:1)}process.exit(1)\"", max = 1}`. If it fails, stop and re-plan; Disagreement 1 names the fallback.
- covers: c-6
- test_contract:
  - if a `for(;;){}` passed in as fn is not ended, parse-guard.spec "ends a runaway parse" fails (deadline 50 ms; must reject ParseTimeout within 50 ms + 500 ms margin)
  - if node-html-parser's parse of a page under the cap that runs past the limit (a large unclosed comment, SEC-30) is not ended, "ends a pathological page" fails
  - if the next guarded parse after a timeout fails or itself times out, "a timeout leaves the parser usable" fails
  - if fn runs at all for html one byte over the cap, "refuses before parsing" fails (spy fn not called). If html exactly at the cap is refused, "cap boundary" fails (counted in UTF-8 bytes with multibyte characters)
  - if any recorded or synthetic fixture under src/lib/server/shops/amazon/fixtures is refused or timed out at the production limit, "fixtures pass" fails (no false refusals on real pages)
  - if fn's own TypeError is wrapped or swallowed, "other errors pass through" fails
  - if fn's return value (including a CheckFailure object) is not returned unchanged, "returns the value" fails

### t-6 Add watch.check_started_at with its migration [risk+verification]
- wave: 2 · depends_on: [t-1]
- files: src/lib/server/db/watch.schema.ts, src/lib/server/db/watch.schema.spec.ts, drizzle/0013_check_started_at.sql (new), drizzle/meta/_journal.json, drizzle/meta/0013_snapshot.json (new), src/lib/server/db/migrate.spec.ts
- description: Add a nullable integer `check_started_at` (timestamp_ms) to watch. It is set when a check is claimed and cleared when its result is recorded. Generate it with `pnpm db:generate`, so drizzle-kit writes the journal and snapshot rather than a hand. Additive only. Provisional; see Disagreement 2.
- covers: c-7
- test_contract:
  - if upgrading a 0012 database seeded with watches and failures loses a row, changes a value or leaves check_started_at non-null, migrate.spec 'upgrade 0012->0013' fails
  - if the empty-database migration does not create the column, migrate.spec 'creates every table' fails. If the journal does not list 0013, migrate.spec's "applies every journal entry" count fails
  - if check_started_at is NOT NULL or has a default, watch.schema.spec "starts null" fails (an insert without it reads back null)
  - if watch.schema.spec's round trip of checkStartedAt (Date in, same ms out) fails, the column type is wrong

### t-7 Add the browser bridge, lane and wall memory [risk+verification]
- wave: 2 · depends_on: [t-1]
- files: src/lib/server/browser-bridge.ts (new), src/lib/server/browser-bridge.spec.ts (new), src/lib/server/shops/amazon/browser-mode.ts (new), src/lib/server/shops/amazon/browser-mode.spec.ts (new)
- description:
  - **browser-bridge.ts** follows report-bridge's pattern: a Symbol.for key and type-only imports.
    - `BrowserBridge = { load(url, { referer?, signal }): Promise<BrowserPage> }`. BrowserPage is either `{ url, status, html }` or a closed refusal `{ refused: 'off_site' | 'too_large' | 'stopped' | 'crashed' }`.
    - publishBrowserBridge and readBrowserBridge; readBrowserBridge returns undefined outside Electron.
    - One process-wide FIFO lane, `withBrowser(fn)`, so a check's whole browser phase (load, press, reload) holds the one browser.
  - **browser-mode.ts:** `createWallMemory({ now = performance.now })` with markWalled() and browserFirst(). The window is 24 h, in memory only.
  - Queue structure is provisional; see Disagreement 4.
- covers: c-1, c-5, c-8
- test_contract:
  - if readBrowserBridge returns anything when nothing is published, browser-bridge.spec "absent outside Electron" fails (c-5)
  - if two copies of the module (a second import via a cache-busting query) do not see the same published object, browser-bridge.spec 'two bundles' fails
  - if two withBrowser calls started together overlap (the second fn starts before the first's promise settles), "one browser phase at a time" fails
  - if three leases (scheduled, Check now, add) do not run in request order, "first come, first served" fails
  - if a lease whose fn rejects leaves the next waiting forever, "a failed phase does not wedge the lane" fails
  - if browserFirst() is false at markWalled + 24 h - 1 ms or true at + 24 h, browser-mode.spec "24 hours exactly" fails (injected monotonic clock)
  - if markWalled() called again restarts nothing, "markWalled restarts the window" fails. Who may call it is pinned in t-15 (Disagreement 3)
  - if moving Date (vi.setSystemTime) by ±48 h changes browserFirst(), "the system clock does not move the window" fails
  - if a fresh memory (a restart) starts browser-first, "starts with plain fetch" fails (decision browser_after_wall: memory only)
  - if browser-bridge.ts gains a value import (anything but `import type`), or imports electron or $app/*, a local "type-only imports" check and the boundary in boundary.spec / build-desktop.spec fail

### t-8 Write the fallback browser's session policy [risk+verification]
- wave: 2 · depends_on: [t-1]
- files: src/desktop/browser-policy.ts (new), src/desktop/browser-policy.spec.ts (new)
- description: Pure decisions plus one installer over a structural session/webContents slice. No electron import.
  - **Page hosts:** https www.amazon.co.uk and amazon.co.uk only, plus at most one exact test origin handed in by t-9.
  - **Subresources:** script, xhr/fetch and stylesheet are allowed only from the page hosts and a fixed list of Amazon static hosts.
  - **Cancelled:** image, media, font, websocket, object and ping requests, and every loopback, localhost, file: or app-origin request. That means no sound and no app pages.
  - **The installer sets:**
    - onBeforeRequest. Every hop is a new request, so every redirect hop is checked.
    - setPermissionRequestHandler and setPermissionCheckHandler, both denying everything.
    - will-download with preventDefault.
    - setWindowOpenHandler returning deny.
    - will-navigate, will-redirect and will-frame-navigate refusing targets that are not on the list.
- covers: c-3, c-4, c-6
- test_contract:
  - if a main-frame request to any host but the page hosts, or to http://www.amazon.co.uk, is not cancelled, browser-policy.spec "pages are amazon.co.uk over https only" fails. Table: amazon.com, amazon.co.uk.evil.example, www.amazon.co.uk:8443, a userinfo trick (https://www.amazon.co.uk@evil.example), 127.0.0.1, localhost, file:
  - if a redirect hop (a second onBeforeRequest for the same navigation) to another host is let through, "every hop is checked" fails
  - if a request to the app's 127.0.0.1 origin, or to any loopback port that is not the exact test origin, is let through from any resource type (xhr/fetch included), "no app pages" fails
  - if any image, media or font request is allowed from any host, "no media, no sound" fails
  - if the permission handlers grant any of camera, microphone, geolocation, notifications, clipboard-read, midi or an unknown name, or the check handler returns true, "every permission refused" fails
  - if will-download does not call preventDefault, or setWindowOpenHandler returns anything but `{ action: 'deny' }`, the download and pop-up specs fail
  - if the test origin, when given, admits another port on the same loopback host, "one test origin exactly" fails (the app's own server stays unreachable in e2e)

### t-9 Add the test-only fixture-origin seam [risk]
- wave: 2 · depends_on: [t-1]
- files: src/desktop/browser-seam.ts (new), src/desktop/browser-seam.spec.ts (new)
- description: Follows notify-seam's pattern. `takeBrowserTestOrigin(env, isPackaged)` reads and deletes PRICE_CHECK_E2E_BROWSER_ORIGIN. It returns the origin only when !isPackaged and the value is exactly http://127.0.0.1:<port>. isPackaged is checked first. The module has no imports. The variable name is provisional; see Disagreement 11.
- covers: c-4
- test_contract:
  - if a packaged app (isPackaged true) gets the origin back, browser-seam.spec "packaged ignores it" fails
  - if the variable is still in env after the call, in either case, "removed from env" fails
  - if https://, a host name, localhost, a path or a non-loopback IP is accepted, "loopback origin only" fails. The refusal message names the variable, never its value
  - if browser-seam.ts gains any import, its "no imports" check fails

### t-10 Queue browser loads in the client's slot [risk+verification+mvp]
- wave: 3 · depends_on: [t-4]
- files: src/lib/server/shops/http-client.ts, src/lib/server/shops/http-client.spec.ts
- description: `client.slot(url, task, { timeoutMs })` is a queued turn on the same FIFO and per-host gap as request(). It runs task(signal) instead of fetch. At timeoutMs the signal aborts and the slot rejects with ClientError 'timeout', whether or not the task settles. The host's settle time is recorded at that moment and the queue moves on. The ShopClient type gains slot in t-15, where index.ts's asShopClient keeps svelte-check honest.
- covers: c-3, c-8
- test_contract:
  - if a slot task for www.amazon.co.uk starts less than minGap after a plain request to it settled, or the reverse, http-client.spec "browser and fetch share the gap" fails
  - if three slots issued together ever have two tasks in flight, or run out of FIFO order, "one page at a time" fails
  - if a slot task that never settles holds the queue past timeoutMs, "a hung load does not wedge the queue" fails (the next request starts after the timeout + gap)
  - if the signal is not aborted at timeoutMs, or the slot is abandoned at timeoutMs - 1 (60_000 vs 59_999 under fake timers), "abort reaches the browser" fails
  - if a slot to another host waits for the Amazon gap, "other hosts are not delayed" fails
  - if a rejected slot task leaves later requests unserved, the existing "a rejected request must never wedge the queue" spec, extended to slots, fails

### t-11 Claim before fetch, settle unfinished at launch [risk+verification]
- wave: 3 · depends_on: [t-6]
- files: src/lib/server/checks.ts, src/lib/server/checks.spec.ts, src/hooks.server.ts, src/hooks.server.spec.ts
- description:
  - **The claim:** checkWatch (the scheduler's path) claims first, with one conditional UPDATE that sets last_checked_at and check_started_at to now, only while the watch is still due. If no row comes back, another caller holds it and no request is made. checkNow's existing claim also sets check_started_at.
  - **Recording:** recordCheck clears check_started_at inside its transaction.
  - **`settleUnfinishedChecks(db, now)`:** each watch with check_started_at set gets a check_failure row: fetch_failed, "the check did not finish", stage null, checked_at = check_started_at. Its last-check fields are set and check_started_at is cleared. No alert and no report are sent.
  - **Launch order:** hooks init runs the settle after migrateDb and before startScheduler.
  - **addWatch** is unchanged: no watch exists before its check, so nothing can repeat at launch.
- covers: c-7, c-8
- test_contract:
  - if deps.check is called before check_started_at and last_checked_at are written, checks.spec 'attempt first' fails (the fake check reads the row when called and must see both set)
  - if a scheduled check whose check() never resolves leaves the watch due at the next launch (settle, then dueWatches at the same time), checks.spec "a hung check is not fetched again at launch" fails
  - if after that simulated restart the watch does not have exactly one failure row (fetch_failed, stage null), or check_started_at is still set, "a hung check shows as failed" fails
  - if Check now claims a watch after a pass listed it and the scheduled check still calls check(), "the scheduler skips a watch Check now holds" fails (check() call count 1)
  - if a success leaves check_started_at set, or clears it outside the transaction that writes the price point, "success clears the attempt" fails. The transaction is made to fail after the update, and both values must stay as they were
  - if a check rejected by an abort records a price_point, "no partial price" fails (c-8)
  - if settleUnfinishedChecks calls afterFailure or reportCheckSettled, "settling sends nothing" fails
  - if an add whose check never resolves leaves a watch row or a failure row, "a hung add leaves nothing" fails
  - if init settles after the scheduler starts, or before migrateDb, hooks.server.spec 'order' fails

### t-12 Cap, guard and hop-check the plain product fetch [risk+verification]
- wave: 3 · depends_on: [t-3, t-4, t-5]
- files: src/lib/server/shops/amazon/adapter.ts, src/lib/server/shops/amazon/adapter.spec.ts, src/lib/server/shops/types.ts, src/lib/server/shops/types.spec.ts, src/lib/server/shops/amazon/classify.ts, src/lib/server/shops/amazon/classify.spec.ts, src/lib/server/shops/amazon/wall.ts, src/lib/server/shops/amazon/wall.spec.ts
- description:
  - **Hop check:** fetchPage passes allowRedirect = isAmazonUk over https, so http: landings are no longer accepted (SEC-40). Cookies are stored only from responses the hop check allowed.
  - **Parse once:** every page body is parsed once through guardedParse. classify.ts and wall.ts gain variants that take the parsed root (isBotWallRoot, classifyParsedPage, clickThroughFrom). The string exports stay as thin wrappers, so the existing specs hold.
  - **Error kinds:** clientErrorKind in types.ts learns 'too_large' and 'redirect_refused'.
  - **Mapping:**
    - too large: fetch_failed "product page too large" at 'request'
    - refused hop: fetch_failed "product page redirected off amazon.co.uk" at 'landing'
    - parse timeout: parse_failed "product page took too long to read" at 'parse'
- covers: c-6
- test_contract:
  - if a product fetch redirected via amazon.co.uk to another host requests that host or stores its cookies, adapter.spec "an off-site hop is never fetched" fails (the fake client asserts allowRedirect refuses the host; the jar header is unchanged)
  - if a product request goes out without allowRedirect, or with one that accepts http:// or an off-site host, adapter.spec 'per-hop' fails. If an http: landing is accepted, "no http landing" fails (SEC-40)
  - if a 'too_large' rejection or a 6 MB page gives anything but fetch_failed at 'request', "too large" fails
  - if a 'redirect_refused' rejection is reported at any stage but 'landing', adapter.spec fails
  - if a page that times out the guard (guard injected with a 10 ms limit) gives anything but parse_failed at 'parse', or the check never returns, "parse timeout" fails
  - if node-html-parser's parse is called more than once per fetched body (spy), adapter.spec 'parsed once' fails
  - if any recorded fixture's result changes, the existing fixture specs in adapter.spec, classify.spec, wall.spec and fixtures/fixtures.spec fail (the refactor changes nothing on real pages)
  - if clientErrorKind returns null for 'too_large' or 'redirect_refused', types.spec fails

### t-13 Build the hidden fetcher in main [risk+verification+mvp]
- wave: 3 · depends_on: [t-7, t-8]
- files: src/desktop/browser-fetcher.ts (new), src/desktop/browser-fetcher.spec.ts (new)
- description: `createBrowserFetcher({ BrowserWindow, session, policy })` returns a BrowserBridge, with Electron injected structurally as window.ts does.
  - **Window:** created lazily on the first load, with:
    - show false, focusable false, skipTaskbar, paintWhenInitiallyHidden false
    - partition 'persist:amazon-fallback', its own on-disk cookies (decision browser_cookies; the name is provisional, Disagreement 11)
    - sandbox, contextIsolation, no nodeIntegration, no preload, backgroundThrottling false
    - setAudioMuted(true) before the first loadURL
  - **Policy:** the t-8 policy is installed on the partition only, never on defaultSession.
  - **load:** one at a time. A second concurrent call rejects, because the lane makes that a bug. The status comes from the main frame's did-navigate. The html is read in an isolated world with its length checked first, and the page is refused 'too_large' over 5 MB, so an oversized page is never copied into main.
  - **Abort:** webContents.stop(), and the window is destroyed if the load has not ended 2 s later.
  - **Crashes:** render-process-gone or unresponsive rejects 'crashed', destroys the window and recreates it on the next load.
  - **shutdown():** rejects the load in flight and every later one with 'stopped', and destroys the window.
- covers: c-3, c-4, c-8
- test_contract:
  - if show, showInactive, focus or moveTop is ever called on the fallback window, or it is constructed with show or focusable true, or without skipTaskbar, browser-fetcher.spec "never shown, never focused" fails (the fake class records every call)
  - if webPreferences lacks sandbox:true, contextIsolation:true or nodeIntegration:false, or has a preload, "locked webPreferences" fails
  - if setAudioMuted(true) is not called before the first loadURL, "muted before it loads" fails
  - if the window is constructed before the first load(), "made only when needed" fails (so firstWindow() in every existing e2e still gets the app window)
  - if the partition is the default session or not persist:, or any handler is registered on session.defaultSession, "own on-disk cookie store" fails
  - if the t-8 policy is not installed on the partition before the first loadURL, "policy before the first load" fails
  - if a second load() while one is in flight starts a navigation, "one page at a time" fails
  - if an aborted signal does not call stop(), or a load still pending 2 s later is not ended by destroying the window, "abort ends the load" fails (fake timers)
  - if after render-process-gone the next load() uses the dead webContents, "a crashed page is replaced" fails
  - if html is read when its length is over 5 MB, "an oversized page never reaches main" fails
  - if after shutdown() a load() calls loadURL, or the in-flight load still resolves with a page, "stopped means stopped" fails

### t-14 Publish the bridge; quit stops the browser first [risk+verification]
- wave: 3 · depends_on: [t-7]
- files: src/desktop/server.ts, src/desktop/server.spec.ts, src/desktop/lifecycle.ts, src/desktop/lifecycle.spec.ts
- description:
  - **Bridge:** ServerBridges gains an optional `browser: BrowserBridge`, published before the handler import as reports is. When none is published, behaviour is as today.
  - **Quit:** LifecycleDeps gains stopBrowser(). Shutdown calls it first, as a logged step that cannot throw, and then stops the scheduler. A check in a browser load therefore ends as fetch_failed inside the existing SCHEDULER_DRAIN_MS (3 s) and is recorded before the database closes.
  - **Update:** the installer path runs the same shutdown, so an update is covered too.
  - Provisional; see Disagreement 5.
- covers: c-5, c-8
- test_contract:
  - if loadAdapterHandler publishes no browser bridge when given one, or publishes one when given none, server.spec "browser bridge" fails
  - if the bridge is published after the handler import, server.spec 'bridges before import' fails (the fake handler reads it at module load)
  - if shutdown's step order is not ['stopping the browser', 'stopping the scheduler', 'closing the server', 'closing the database'], lifecycle.spec 'shutdown order' fails
  - if a stopBrowser that throws or never settles delays app.exit past SHUTDOWN_DEADLINE_MS (6 s), or skips any later step, lifecycle.spec "a stuck browser does not hold quit" fails
  - if, with a check whose browser load never settles until stop, quit does not reach app.exit(0) before SCHEDULER_DRAIN_MS elapses (fake timers), lifecycle.spec 'quit during a load' fails (c-8)
  - if a restart for an update does not call stopBrowser before installOnExit, lifecycle.spec "update quit stops the browser" fails

### t-15 Retry walled checks in the browser [risk+mvp+verification]
- wave: 4 · depends_on: [t-3, t-7, t-10, t-11, t-12]
- files: src/lib/server/shops/amazon/adapter.ts, src/lib/server/shops/amazon/adapter.spec.ts, src/lib/server/shops/types.ts, src/lib/server/shops/index.ts, src/lib/server/checks.spec.ts
- description:
  - **Wiring:** CheckDeps gains an optional browser. checkUrl reads readBrowserBridge() on every check, never at module load. The adapter keeps one wall memory.
  - **When the browser is used:** when the plain path walls after its one click, the adapter calls markWalled and, if a bridge exists, retries in the browser. While browserFirst() holds, the product page goes straight to the browser.
  - **Arming the 24 h window:** only a plain-path wall calls markWalled, and only when a bridge exists. A wall inside the browser does not extend the window. Provisional; see Disagreement 3.
  - **Queueing:** the browser phase holds withBrowser, and each load goes through client.slot with BROWSER_LOAD_TIMEOUT_MS = 60_000.
  - **Button-only wall in the browser:** one load of clickThroughFrom's URL with the product page as referer (a GET form press, not an executeJavaScript click), then the landing. If the landing is not the requested product page, one load of it.
  - **Blocked:** a real captcha (no click-through URL), or a wall after the press, is recorded as blocked at 'browser', with no further load.
  - **Browser failures:** a timeout, abort or refusal gives fetch_failed at 'browser'.
  - **Browser pages:** the html goes through the same guardedParse, landing check and classify as plain, so a read page with no offer or no price keeps 'offer' or 'parse'.
  - **Short links** still resolve by plain fetch.
  - **No bridge:** byte-for-byte today's blocked at 'wall', and the wall memory is never set.
- covers: c-1, c-2, c-3, c-5, c-6
- test_contract:
  - if a plain wall followed by browser loads of recorded-captcha-continue.html and then recorded-plain.html does not end as a success with recorded-plain's title and pricePence, adapter.spec "wall, then the browser clears it" fails (c-1: the recorded wall page followed by a product page)
  - if that success, through checkWatch, is not recorded as a price point with the watch's failure cleared and check_started_at null, checks.spec "a browser success is a normal check" fails
  - if that check makes more than one browser product load before the wall, or any plain request after the browser starts, adapter.spec 'retries once' fails
  - if a browser serving recorded-captcha-continue.html does not log exactly [product, the click-through URL with the product page as referer, product], or the press carries anything but the form's hidden fields, "one press, the same as plain" fails (c-2)
  - if synthetic-captcha.html in the browser leads to any further load, "a real captcha is never submitted" fails. The result must be blocked at 'browser'
  - if a slot timeout gives anything but fetch_failed at 'browser' with no price, or the slot is asked for anything but 60_000 ms, "60 s, then fetch_failed" fails
  - if a refusal ('off_site', 'too_large', 'crashed', 'stopped') gives anything but fetch_failed at 'browser' with no price, "refusals fail the check" fails
  - if the check within 24 h after a plain wall makes any plain product request, or a check at T + 24 h makes no plain request first, "straight to the browser for 24 h" fails
  - if a wall seen inside the browser calls markWalled (extending the 24 h), "only a plain wall arms browser-first" fails (Disagreement 3)
  - if a new createAmazonAdapter() starts browser-first, adapter.spec fails (memory only)
  - if with no bridge a wall gives anything but failure('blocked', 'Amazon served a robot-check (captcha) page', 'wall'), or makes more requests than today's (page, click, page), "no browser outside Electron" fails (c-5)
  - if a plain wall with no bridge still flips the adapter into browser-first, so later checks skip plain and fail, "no bridge, no browser-first" fails
  - if two concurrent checks' browser loads interleave (A's press lands between B's loads), "one check holds the browser" fails
  - if a 6 MB browser html, or one that times out the guard, gives a price, "the browser page is capped and guarded too" fails (c-6)
  - if a browser page landing on another ASIN or another amazon page gives a price or any stage but 'landing', the landing spec fails
  - if checkUrl reads the bridge once at import, "read per check" fails (a bridge published after import must still be used)

### t-16 Wire the fetcher into main (PR CI) [risk+verification]
- wave: 4 · depends_on: [t-2, t-9, t-13, t-14]
- files: src/desktop/main.ts, src/desktop/main.spec.ts, src/desktop/boundary.spec.ts
- description: main builds one fetcher with BrowserWindow, session.fromPartition('persist:amazon-fallback'), the policy, and the seam's test origin. takeBrowserTestOrigin runs before serverEnv, like the other read-and-delete variables. main passes the fetcher as ServerBridges.browser and fetcher.shutdown as stopBrowser, and updates its header comment. Part of the evidence comes from PR CI: putting a hidden window into main must leave every existing desktop and packaged suite green, and those suites never run on the developer's Mac.
- covers: c-3, c-4, c-5, c-8
- test_contract:
  - if main constructs any BrowserWindow for the fallback during startup, main.spec "no fallback window at launch" fails
  - if the fallback uses session.defaultSession, or the session-gate cookie is set on its partition, main.spec "app cookies stay out" fails
  - if loadAdapterHandler is not given the browser, main.spec fails
  - if PRICE_CHECK_E2E_BROWSER_ORIGIN is still in process.env or the server env after launch, main.spec fails. If a packaged app with it set gives the fetcher any origin but amazon.co.uk, main.spec fails
  - if quit does not call the fetcher's shutdown, main.spec "quit stops the browser" fails
  - if any non-spec module outside src/desktop imports browser-fetcher.ts, browser-policy.ts or browser-seam.ts, or anything but main.ts value-imports electron, boundary.spec fails (red-proved with a planted import)
  - if the existing desktop and packaged suites are not green after this commit, the task is not done
  - observed: test (linux), (macos) and (windows) green in PR CI after this commit

### t-17 Prove the fallback end to end in vitest [verification]
- wave: 5 · depends_on: [t-11, t-15]
- files: src/lib/server/browser-fallback.spec.ts (new)
- description: An integration spec in the server project over the real composition:
  - real: test DB, registry and Amazon adapter, the rate-limited client and its lane, checkWatch, checkNow and addWatch
  - faked: fetch serves the recorded fixtures with a tiny gap; a fake BrowserBridge is published; the clocks
  - Nothing else is faked.
- covers: c-1, c-2, c-5, c-7, c-8
- test_contract:
  - if a scheduled check whose plain fetch walls (recorded-captcha-continue.html) and whose browser serves recorded-plain.html does not end with one price_point at the manifest price, no check_failure row and lastCheckReason null, browser-fallback.spec 'c-1' fails
  - if the same check with the browser serving synthetic-captcha.html does not store a check_failure row with reason blocked at stage 'browser', and report one SettledCheck with stage 'browser' to a published fake report bridge, browser-fallback.spec 'c-2' fails
  - if, with no bridge published, the wall does not store blocked at stage 'wall' exactly as before this phase, browser-fallback.spec 'c-5' fails
  - if a scheduler pass, a Check now and an addWatch started together while browser-first is active ever have two fake-browser loads in flight, or any of the three ends without its row, browser-fallback.spec 'c-8 queue' fails
  - if aborting the fake browser mid-load (as shutdown does) leaves a price_point or a non-null check_started_at once the check settles, browser-fallback.spec 'c-8 quit' fails
  - if a check whose promise is dropped mid-load does not, after settleUnfinishedChecks, show one failed check and stay off dueWatches at "restart", browser-fallback.spec 'c-7' fails

### t-18 Prove the hidden browser in desktop e2e (PR CI) [risk+verification+mvp]
- wave: 5 · depends_on: [t-2, t-16]
- files: e2e/desktop/launch.ts, e2e/desktop/harness.e2e.ts, src/desktop/testing/shop-server.ts (new), e2e/desktop/browser-fallback.e2e.ts (new)
- description: Observed in PR CI only. These tests open windows and never run on the developer's Mac, and the fallback window must never take focus in CI either.
  - **launch.ts** gains browserOrigin, set as PRICE_CHECK_E2E_BROWSER_ORIGIN. It refuses anything but http://127.0.0.1:<port>.
  - **shop-server.ts** goes under src/desktop/testing next to report-server.ts (Disagreement 10). It is a loopback server that serves the scrubbed recorded fixtures under /dp/<ASIN>, recorded-captcha-continue.html with its click-through answered by a 302 to the product page, and hostile routes:
    - a redirect to a second loopback origin
    - a window.open page and a download
    - geolocation, notification and camera requests
    - an `<audio autoplay>` page
    - a page over 5 MB and a never-ending response
    - a fetch() to the app's own origin and a Set-Cookie
    - It logs every request.
  - **The spec** drives the published bridge through electronApp.evaluate. The scheduler stays off, so no check runs and no live request is made.
- covers: c-1, c-2, c-3, c-4, c-6, c-8
- test_contract:
  - if the real browser's html for /dp/<ASIN> serving recorded-plain.html does not classify (classifyProductPage in the spec) to the same price as the raw file, browser-fallback.e2e "the live DOM classifies like the file" fails
  - if, after loading recorded-captcha-continue.html and its press, the landing is not the product page (its #productTitle present), it fails (c-1, c-2 with the real browser)
  - if a BrowserWindow other than the app window ever reports isVisible() true or is BrowserWindow.getFocusedWindow(), the app window's focus state changes, or electronApp.windows() grows during loads, it fails (c-3)
  - if webContents.isAudioMuted() is false, or the fixture log shows the audio file requested, it fails (c-3: no sound)
  - if the fixture log shows any request that is not to the fixture origin, it fails: the recorded pages' Amazon asset URLs must never leave the machine (r-01)
  - if the 302 or a renderer navigation to the second origin reaches the second server, or the load resolves instead of refusing, it fails (c-4, c-6 per hop)
  - if window.open creates a window, the download leaves a file in a temp downloads path set through app.setPath, or any permission request reads 'granted', it fails (c-4)
  - if the page's fetch to the app's origin reaches the app server, the partition holds pc_session, or defaultSession holds the fixture's cookie, it fails (c-4)
  - if the fixture's cookie is gone from the partition after relaunch() on the same userData, it fails (decision browser_cookies)
  - if the page over 5 MB returns html, it fails (c-6 on the browser's page)
  - if quitting during the never-ending load takes longer than SHUTDOWN_DEADLINE_MS + 2 s, the app is still running, or the load is not rejected 'stopped', it fails (c-8)
  - if launch.ts accepts a non-loopback browserOrigin, or harness.e2e's 'launcher env' does not list the new variable, harness.e2e fails
  - if any shipped module imports src/desktop/testing/shop-server.ts, the existing boundary.spec 'test helpers never ship' fails
  - observed: test (linux), (macos) and (windows) green in PR CI

### t-19 Guard the packaged smoke (PR CI) [risk]
- wave: 5 · depends_on: [t-2, t-16]
- files: e2e/packaged/launch-packaged.ts, e2e/packaged/smoke.packaged.ts
- description: Observed in PR CI only; it never runs on the developer's Mac. launch-packaged sets PRICE_CHECK_E2E_BROWSER_ORIGIN to a loopback server of its own that logs requests. It does not share t-18's shop-server, which runs in the same wave. The smoke makes no check (r-01). Kept against verification's objection; see Disagreement 7.
- covers: c-4, c-5
- test_contract:
  - if the packaged app's logging server records any request, smoke.packaged "seam refused when packaged" fails
  - if the packaged app has created the persist:amazon-fallback partition folder by the end of the smoke (no wall happened, so no window may exist), it fails
  - observed: the packaged steps of test (linux), (macos) and (windows) green in PR CI

### t-20 Document the browser fallback [risk+verification+mvp]
- wave: 5 · depends_on: [t-15, t-16]
- files: ARCHITECTURE.md, README.md
- description:
  - **ARCHITECTURE.md** covers: the browser bridge from main; the lane and the client slot (gap, 60 s, one page at a time); the 24 h memory, armed by plain walls only; the own persist partition; the policy refusals; the 'browser' stage; the check_started_at claim and the launch settle; quit stopping the browser first.
  - **README** gets one short paragraph: when Amazon walls a check, the desktop app retries it in a hidden built-in browser that opens only amazon.co.uk pages and keeps its own Amazon cookies. Nothing is signed in, typed or solved.
  - Neither file names a host or address.
- covers: c-1, c-4, c-5
- test_contract:
  - if either file gains a host name or address-shaped string beyond amazon.co.uk, repo-hygiene.spec fails (r-03)
  - if readme.spec's existing assertions fail on the new paragraph, the wording is wrong
  - if ARCHITECTURE.md still describes a wall as always 'blocked', or does not name the browser bridge, the 'persist:amazon-fallback' store, the 24 h state, the 'browser' stage, check_started_at and the stop-first quit, the diff review rejects it

### Coverage

- c-1: t-7, t-15, t-17, t-18, t-20
- c-2: t-3, t-15, t-17, t-18
- c-3: t-8, t-10, t-13, t-15, t-16, t-18
- c-4: t-8, t-9, t-13, t-16, t-18, t-19, t-20
- c-5: t-7, t-14, t-15, t-16, t-17, t-19, t-20
- c-6: t-4, t-5, t-8, t-12, t-15, t-18
- c-7: t-4, t-6, t-11, t-17
- c-8: t-7, t-10, t-11, t-13, t-14, t-16, t-17, t-18

8/8 covered. Where the locked decisions land:

- browser_after_wall: t-7 and t-15
- browser_cookies: t-13, t-16 and t-18
- button_wall_click: t-15 and t-18

Two gaps are flagged by both risk and verification and left out of scope:

- SEC-41's second half: a clock set back leaves last_checked_at in the future.
- Node's 300 s requestTimeout on an add that queues behind several browser checks (risk only).

## Disagreements

1. **How the parse time limit is enforced (c-6).**
   - risk: node:vm runInNewContext with `timeout`, which really interrupts a runaway synchronous parse. A one-line precondition proves it also ends outer-realm functions. It rejects a worker thread as a packaging risk on three OSes.
   - mvp and verification: a linear pre-scan for unclosed `<!--` (the known quadratic input), a byte cap, and an elapsed-time check after the parse. Verification says outright that this does not interrupt the parse.
   - Provisional: risk's vm guard (t-5), plus verification's "fixtures pass" and cap-boundary contracts. If the precondition fails, fall back to the mvp/verification pre-scan and post-parse check, not to a worker thread.
   - Why it matters: c-7 is about a page that "hangs the app". A check after the parse cannot stop a hang from an input the pre-scan does not know, so only the vm guard makes "parse time limit" a limit. But the vm guard's correctness rests on a V8 behaviour that no draft has observed yet.

2. **How the attempt is recorded before the fetch (c-7).**
   - risk and verification: a nullable `watch.check_started_at` column (migration 0013), cleared in recordCheck's transaction and settled into a failure at launch before the scheduler starts.
   - mvp: no schema change. checkWatch pre-inserts a fetch_failed check_failure row and sets lastCheckReason 'fetch_failed', and recordCheck then updates or deletes it.
   - Provisional: the column (t-6, t-11).
   - Why it matters: mvp's version needs no migration. But every queued browser check shows "failed" in the UI for up to 60 s per queued load, and every success must delete a row. The column costs a migration in a public app's upgrade path.

3. **What arms the 24 h browser-first window (decision browser_after_wall, locked).**
   - risk: any wall restarts it, including one seen inside the browser ("a walling browser is the strongest sign Amazon is still walling").
   - mvp and verification: only a plain-fetch wall arms it, and walls in the browser do not extend it. Otherwise the plain fetch would never be tried again while the browser walls, against the decision's "then try the plain fetch again".
   - Provisional: plain walls only (t-15 contract "only a plain wall arms browser-first"). That is two lenses against one, and the reading closer to the locked text. This overrides the skeleton.
   - Why it matters: it decides whether a long Amazon walling streak ever falls back to plain fetch. The locked decision's wording supports both readings, so **Michal should confirm it** before execute. If he picks risk's reading, t-15 flips one contract and t-20's text changes.

4. **Where browser loads queue, and how many serializers (c-3, c-8).**
   - risk: two serializers. client.slot gives each load its turn and the gap, and the withBrowser lane holds one check's whole browser phase (load, press, reload) so check A's press cannot land between check B's loads. The bridge is read in index.ts's checkUrl. The fetcher rejects a concurrent load as a bug.
   - mvp: a `via: 'browser'` lane inside request().
   - verification: `browse()` on the client, which reads the bridge itself and is guarded by a new no-direct-fetch.spec pattern so that only http-client.ts reads it. The fetcher serialises concurrent loads internally.
   - Both single-queue designs queue each load, not each check.
   - Provisional: risk's slot plus lane (t-7, t-10, t-15). Verification's no-direct-fetch.spec pattern is not grafted, because in this design index.ts, not http-client.ts, reads the bridge.
   - Why it matters: c-8 says checks "run one after another". With per-load queueing, two checks' browser phases can interleave in the one browser, sharing its cookie state mid-wall. The cost is a second primitive to keep deadlock-free.

5. **Where quit stops the browser (c-8).**
   - risk and verification: a new first step in lifecycle.ts's shutdown ('stopping the browser'), before the scheduler drain, which also covers the update path.
   - mvp: the first 'before-quit' in main.ts calls fetcher.close(), and "the quit order and time limits do not change".
   - Provisional: the lifecycle step (t-14).
   - Why it matters: the lifecycle step is unit-testable for order, a throwing stop and the update path in lifecycle.spec. mvp's version leaves the update quit path proved only by assumption.

6. **The process gates: the gitleaks allowlist row and the draft PR as tasks.**
   - verification: adds both as t-1 and t-2 and puts every other task behind t-1, which costs a wave.
   - risk and mvp: have neither, although both rely on PR CI for their e2e evidence.
   - Provisional: adopt both (t-1, t-2).
   - Why it matters: the gitleaks-config spec is red on this branch today (checked: 08 has a spec.toml and `.gitleaks.toml` has no 08 row), so without t-1 no task's "suite green" is honest. Phase 07's plan used the same draft-PR gate. The price is a serial first wave of one tiny task.

7. **A packaged-smoke task.**
   - risk: t-16 has the packaged app given the override and asserts the logging server sees nothing and no fallback partition exists.
   - verification: explicitly rejects new packaged assertions. The refusal is unit-provable (seam and main specs), and a probe would widen the e2e-control channel. The existing packaged suite staying green in PR CI is enough.
   - mvp: has none.
   - Provisional: keep it (t-19). Risk's version adds no e2e-control command, which was verification's stated objection. It only sets an env var and watches a loopback log.
   - Why it matters: it is the only proof against the real packaged artifact, where isPackaged is actually true, that the test seam is dead. It also adds three-OS packaged CI time.

8. **Granularity.**
   - mvp: 7 tasks. It folds the stage into the retry task, ARCHITECTURE into the main wiring, the seam and the policy into the fetcher, and the cap, hops, clock and browser lane into one client task, under the "too small" rule.
   - risk and verification: about 17 each.
   - Provisional: risk's split (20 after grafts).
   - Why it matters: mvp's t-1 and t-5 each carry three or four criteria. A surviving mutant or a red CI run there cannot be pinned to one change, and pair-mode review gets fewer, larger diffs.

9. **When the documentation lands.**
   - verification: after the vitest and e2e proofs (its own wave 6).
   - risk: after the retry and the main wiring.
   - Provisional: risk's (t-20 in wave 5, depending on t-15 and t-16).
   - Why it matters: it saves a wave. But if t-18 forces a design change, ARCHITECTURE.md may need a second edit.

10. **Where the e2e fixture server lives.**
    - risk: e2e/desktop/fixture-shop.ts.
    - verification: src/desktop/testing/shop-server.ts, with a boundary.spec contract.
    - Provisional: verification's location (t-18).
    - Why it matters: phase 07 put report-server.ts in src/desktop/testing, and boundary.spec already guards that folder ('test helpers never ship'). Following the convention gets the guard for free.

11. **Names that persist on disk or in env.**
    - Partition: 'persist:amazon-fallback' (risk) vs 'persist:shop-browser' (mvp, verification).
    - Override variable: PRICE_CHECK_E2E_BROWSER_ORIGIN (risk, mvp) vs PRICE_CHECK_E2E_SHOP_ORIGIN (verification).
    - Modules: browser-fetcher/browser-policy/browser-mode (risk) vs shop-browser/shop-browser-policy/browser-first (verification).
    - Provisional: risk's names throughout.
    - Why it matters: the partition name is a folder under userData. Renaming it in v0.3 (add-any-shop) silently drops every user's stored wall clearance (decision browser_cookies). Verification's shop-neutral name would survive v0.3; risk's Amazon-specific one would not. This one is worth a second look before execute. The env and module names are cosmetic.
