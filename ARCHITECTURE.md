# Architecture

This document describes what the system _does_, organized by feature — one entry
per user-facing capability, never one per phase and never one per module. Read it
top-to-bottom to learn the capabilities; follow the symbol links to find the code.

Every entry follows one fixed template:

### <Feature name — a user-facing capability, not a module or a phase>

<One line: what this capability does.>

- Symbol.Name — path/to/file.ext:line
- Another.Symbol — path/to/other.ext:line

_introduced <phase-id> · extended <phase-id> · <short-sha>_

Entries are maintained automatically: dross-ship merges each phase's landmarks
into the matching feature entry (updating in place), and /dross-architecture can
regenerate the whole document from a scan of the code and git history.

<!-- entries below, alphabetical by feature -->

### Access control

Every request, /health included, must be addressed to a loopback Host (localhost or 127.0.0.1, any port) or gets a plain 403 before any route runs, and every POST, PUT, PATCH or DELETE must come from a page the server itself served (its Origin is exactly that Host over http) or gets a 403, under vite dev too; every response denies framing, and there is no sign-in. In the desktop app, a node:http wrapper listens on 127.0.0.1 only, on an OS-assigned port, 403s a non-loopback Host before any asset or route (/_app/immutable/* included), answers only requests carrying this launch's secret in the window's HttpOnly, SameSite=Strict session cookie (GET /health aside, for the readiness probe), and hands the request on as plain http so the window's own form posts pass the origin check.

- isLoopbackHost — src/lib/server/local-request.ts:12
- createLocalRequestHandle — src/lib/server/local-request.ts:56
- handle — src/hooks.server.ts:74
- ACTION_ENDPOINTS — e2e/action-endpoints.ts:9
- startDesktopServer — src/desktop/server.ts:95
- forcePlainHttp — src/desktop/server.ts:62
- guard in the app window — e2e/desktop/guard.e2e.ts:188
- isSameOrigin — src/lib/server/local-request.ts:30
- isAuthorized — src/desktop/session-gate.ts:89
- vite dev guard — e2e/dev-guard.e2e.ts:86

_introduced accounts · 8be9d9c · extended health · a1e390e · extended 02-single-user · 7d337c3 · extended 03-desktop-shell · e6b1e47 · extended 06-remediate-security · bd18b99_

### Accessibility checks

Playwright checks every page, in light and dark, for axe AA text contrast, 3:1 control borders, and a ≥2px, ≥3:1 focus-visible outline on every keyboard stop.

- expectTextContrast — e2e/a11y.ts:61
- expectState — src/routes/contrast.e2e.ts:127
- PAGES — src/routes/focus.e2e.ts:37

_introduced app-design · 3f93e57_

### Adding a watch

Pasting a product link saves a watch after one live first check, and every add is answered within 60 seconds. Adds of the same product or link share one first check, and a short link's check stops before the product page when that product is already watched or being added. When the check has no result after 50 seconds, a full link is saved anyway and a short link is refused: a check already running puts its result on the saved watch once, and one still queued is dropped and left to the scheduler. The form says whether a saved watch waits for a captcha or for its turn.

- addWatch — src/lib/server/watches.ts:97
- createFirstChecks — src/lib/server/first-check.ts:46
- ADD_ANSWER_MS — src/lib/server/first-check.ts:8
- stopIfKnown — src/lib/server/watches.ts:239
- saveQueued — src/lib/server/watches.ts:345
- settleLate — src/lib/server/watches.ts:385
- uncheckedReason — src/lib/server/watches.ts:59
- CHECKED_LATER — src/routes/+page.server.ts:24

_extended 10-release-v0-2 · 9fdb9b5 · extended 10-release-v0-2 · d8e7ec6_

### Alert channel credential encryption

Channel settings are stored under AES-256-GCM with a dedicated ALERTS_ENCRYPTION_KEY bound to the channel kind; the server refuses to start without a valid key and names only the variable. In the desktop app the key file is wrapped by the OS keychain (Electron safeStorage) where one is available, an unwrapped file from an earlier version is migrated in place to the same key, a file that cannot be decrypted is refused and left untouched, and the key is dropped from the main process's environment once the server has loaded it.

- encryptSecret — src/lib/server/alerts/crypto.ts:71
- init — src/hooks.server.ts:46
- loadOrCreateAlertsKey — src/desktop/alerts-key.ts:280
- loadAdapterHandler — src/desktop/server.ts:170
- v0.1.5 key migrates — e2e/desktop/first-run.e2e.ts:144

_introduced alert-channels · 70c444a · extended 06-remediate-security · cdbce85_

### Alert channel drivers

Each channel type implements one driver contract (parse config, view, send) that reports text-free failure reasons; a secret field left blank keeps the saved one only for the destination it was saved for (the same SMTP host, port and username, or the same ntfy server); ntfy sends drops at priority 5 and failed checks at 2, without following redirects; Resend emails through the user's own key to api.resend.com only, classifying failures by status and error name, with a fixed domain hint on a 403 validation_error; SMTP logs in to the user's own server with TLS chosen by port (465 implicit, else required STARTTLS) and certificates always verified, greets every server with one fixed name rather than the computer's own, maps failures from reply codes and error fields only (534/535 on AUTH adds an app-password hint), and destroys the socket when the overall deadline wins.

- ChannelDriver — src/lib/server/alerts/channel.ts:82
- resendDriver — src/lib/server/alerts/resend.ts:96
- smtpDriver — src/lib/server/alerts/smtp.ts:242
- startSmtpServer — src/lib/server/testing/smtp-server.ts:114
- overall deadline — src/lib/server/alerts/smtp.spec.ts:346
- sameDestination — src/lib/server/alerts/smtp.ts:106
- ntfyDriver — src/lib/server/alerts/ntfy.ts:165
- SMTP_CLIENT_NAME — src/lib/server/alerts/smtp.ts:41

_introduced alert-channels · 31dc98b · extended resend-channel · 01c0e9b · extended smtp-channel · af1ed7b · extended 06-remediate-security · 57bf5b7 · extended 10-release-v0-2 · cf2e813_

### Alert channel settings

Account → Alerts shows one card per channel type (ntfy, Resend, SMTP) with per-kind routing, enable/disable, Send test with its failure reason and remove; a new card starts with its type's default routing (the email cards' recipient empty, SMTP's port 587), credentials are write-only, a saved ntfy access token has its own Remove access token tick box, non-text form fields are ignored, and each card's messages show only in that card.

- load — src/routes/account/alerts/+page.server.ts:53
- channel-resend card — src/routes/account/alerts/+page.svelte:209
- channel-smtp card — src/routes/account/alerts/+page.svelte:274
- file token — src/routes/account/alerts/page.server.spec.ts:394
- disabled channel keeps its topic — src/routes/account/alerts/page.svelte.spec.ts:103
- clear_token checkbox — src/routes/account/alerts/+page.svelte:197

_introduced alert-channels · 2901b1c · extended resend-channel · bc62f8a · extended smtp-channel · 4e45454 · extended 06-remediate-security · 39f8e36_

### Alert channels storage

One encrypted channel per kind with write-only secrets and per-watch, per-channel price-drop delivery rows; the legacy plaintext topic store is gone.

- notifyChannel — src/lib/server/db/channel.schema.ts:14
- saveChannel — src/lib/server/alerts/channels.ts:176

_introduced alert-channels · d9672c0_

### Amazon product pages

A check reads the title, buy-box price and image of an amazon.co.uk product page into one typed outcome, treating the robot-check wall's wording as a wall only on a page that is not a product page; amzn.eu and amzn.to share links are followed to their product one hop at a time, over https only. Every redirect of a product request is checked before it is followed, and one off amazon.co.uk or off https is refused; a page over 5 MB is never parsed, and one 2-second limit covers parsing a page and everything read from it.

- classifyParsedPage — src/lib/server/shops/amazon/classify.ts:81
- isBotWallRoot — src/lib/server/shops/amazon/classify.ts:25
- normaliseAmazonUrl — src/lib/server/shops/amazon/url.ts:53
- resolveShortLink — src/lib/server/shops/amazon/short-link.ts:20
- isAmazonUk — src/lib/server/shops/amazon/adapter.ts:56
- loadPage — src/lib/server/shops/amazon/adapter.ts:173
- exchange — src/lib/server/shops/http-client.ts:229
- guardedParse — src/lib/server/shops/parse-guard.ts:60
- readPage — src/lib/server/shops/amazon/adapter.ts:144

_extended 06-remediate-security · 032feef · extended 08-browser-fallback · ae54ffe · extended 10-release-v0-2 · d371eb9_

### At-target price highlight

A successful price at or below the watch's target shows in the ok colour, with a visible "at or below target" label, on the watchlist and on the watch page.

- isAtOrBelowTarget — src/lib/watch-view.ts:54

_introduced app-design · 2a203f3_

### Auto-update

A packaged install checks GitHub Releases at launch and every 6 hours, downloads in the background, then shows one notification per version and a tray 'Restart to update' item; Quit or Restart installs only after the database closes, never by force, an rc install takes the final release but a final never takes an rc, and the relaunched version waits for the old process to exit before opening the database.

- createUpdater — src/desktop/updater.ts:115
- installOnExit — src/desktop/updater.ts:221
- installPending — src/desktop/lifecycle.ts:263
- watchSquirrel — src/desktop/lifecycle.ts:283

_introduced 05-release · 4a43cac · extended 05-release · 89db383_

### Browser fallback

In the desktop app, a check whose plain fetch ends at Amazon's bot wall (a button-only one is pressed once first) retries once in a hidden built-in browser, and a product page it gets there is recorded as a normal check. Main publishes that browser to the server as the browser bridge before it imports the server handler; outside Electron, and in a launch with Chromium's sandbox off (see Limited mode), there is no bridge, and a wall is recorded as blocked at the 'wall' stage. A plain fetch's wall also sends every check straight to the browser for the next 24 h, on a monotonic clock and in memory only, so a restart starts with the plain fetch again; a wall the browser itself meets never starts or extends the 24 h. Short links are always resolved by a plain request. Checks take turns on one lane, each holding the browser for its whole load, press and reload. Every load is also a turn (a slot) in the shop client's queue, so it shares the plain fetch's gap between Amazon requests, one page loads at a time, and a load that passes 60 s is stopped and fails as fetch_failed. A button-only "continue shopping" wall is pressed once, by loading the address its form would submit; the type-the-characters captcha is answered by the app itself, and whatever it cannot get past goes to the user (see Captcha solving). The window is never shown or focused, and is muted. It has its own on-disk partition, persist:shop-browser, so a cleared wall stays cleared after a restart and a page never sees the app's session cookie; nothing is signed in. Neither the partition nor the window exists until the first load. The policy is an allow-list: pages from amazon.co.uk over https, and only scripts, stylesheets and script requests from there and from Amazon's asset hosts. Every other request, sub-frames, images (but one captcha image at a time), media and the app's own server included, is refused, as are pop-ups, downloads and permission requests. A page over 5 MB is refused before its HTML leaves the page's process. Quit and restart to update begin by stopping the browser: the load in flight is refused, so its check can end as a failed one, with no price saved, before the database closes.

- publishBrowserBridge — src/lib/server/browser-bridge.ts:72
- withBrowser — src/lib/server/browser-bridge.ts:101
- createWallMemory — src/lib/server/shops/amazon/browser-mode.ts:25
- checkInBrowser — src/lib/server/shops/amazon/adapter.ts:425
- BROWSER_LOAD_TIMEOUT_MS — src/lib/server/shops/amazon/adapter.ts:42
- slot — src/lib/server/shops/http-client.ts:327
- clickThroughFrom — src/lib/server/shops/amazon/wall.ts:192
- createBrowserFetcher — src/desktop/browser-fetcher.ts:149
- SHOP_PARTITION — src/desktop/shop-session.ts:36
- createBrowserPolicy — src/desktop/browser-policy.ts:228
- browserFetcher wiring — src/desktop/main.ts:468
- stopping the browser — src/desktop/lifecycle.ts:463
- takeBrowserTestOrigin — src/desktop/browser-seam.ts:53
- fallback end to end — src/lib/server/browser-fallback.spec.ts:209
- fallback in the real app — e2e/desktop/browser-fallback.e2e.ts:308
- cookies across a relaunch — e2e/desktop/browser-fallback.e2e.ts:507
- no fallback at launch — e2e/packaged/smoke.packaged.ts:504

_introduced 08-browser-fallback · 232d2a3 · extended 08-browser-fallback · d259704 · extended 09-captcha-solving · ad7160d · extended 10-release-v0-2 · 6de1bad_

### Captcha solving

In the desktop app, a type-the-characters captcha met by the hidden browser is solved on the device: main fetches its one image, the matcher looks each letter up exactly among shapes from the MIT-licensed amazoncaptcha project, and only six letters, "unreadable" or a refusal cross the browser bridge; the answer is submitted by loading the form's URL, and a product page after it is recorded as a normal check. A check reads at most two images, an unreadable one submits nothing, and only that form and the button-only wall are ever submitted, each recognised by its exact shape. Anything else is handed over: the check is recorded as blocked at the 'captcha' stage and a captcha_wait row starts a wait that survives a restart. Every whole check, scheduled, Check now or an add, takes its turn on one lane per shop, the captcha gate, and while a wait stands none makes a request: Check now says so, an add with a full link is saved unchecked and one with a short link is refused. The one exception is one try in the hidden browser every 24 hours, which reads no image and ends the wait only if the page proves that no captcha is asked for; it holds off for an hour after the solve window was opened. The user is told once per wait by a desktop notification, sent whenever the Desktop channel is on, and the desktop channel's own failed-check alert is left out for it. Clicking it, or Solve captcha on the watchlist or a watch page, opens the page stored with the wait (the product's, or the home page when a short link never led to one) in a window on the hidden browser's partition; nothing else opens it. The server judges each page the window reaches: one that proves no captcha is asked for deletes the wait, asks for a pass that checks every blocked, unchecked or due watch, and closes the window. A watch reads as blocked only while a wait stands. The image, its URL, the form's token, the answer and the page's text are never logged, stored, reported or shown; the diagnostics say only that a captcha was met or solved. Outside Electron there is no gate and no wait; with Chromium's sandbox off (see Limited mode) there is none either, and a wait stored earlier is kept for a launch that has the browser.

- robotCheck — src/lib/server/shops/amazon/wall.ts:179
- reachProduct — src/lib/server/shops/amazon/adapter.ts:366
- MAX_CAPTCHA_IMAGES — src/lib/server/shops/amazon/adapter.ts:45
- provesNoCaptcha — src/lib/server/shops/amazon/classify.ts:113
- createCaptchaReader — src/desktop/shop-session.ts:289
- solveCaptcha — src/desktop/captcha/solve.ts:173
- letter shapes' licence — src/desktop/assets/captcha-letters.LICENSE.txt:1
- captchaWait — src/lib/server/db/captcha-wait.schema.ts:7
- captchaGate — src/lib/server/captcha/wait.ts:62
- tryWaiting — src/lib/server/checks.ts:192
- SOLVE_WINDOW_MS — src/lib/server/scheduler.ts:29
- sendCaptchaNotice — src/lib/server/alerts/captcha-notice.ts:77
- openSolveWindow — src/lib/server/captcha/solve-window.ts:93
- createSolveJudge — src/lib/server/captcha/solve-window.ts:40
- createSolveWindow — src/desktop/solve-window.ts:140
- captchaState — src/lib/server/captcha/page-state.ts:22
- setUpCaptcha — src/hooks.server.ts:53
- checkInBrowser — src/lib/server/shops/amazon/adapter.ts:425
- BrowserBridge — src/lib/server/browser-bridge.ts:52
- createBrowserPolicy — src/desktop/browser-policy.ts:228
- addWatch — src/lib/server/watches.ts:97
- CaptchaState — src/lib/watch-view.ts:22
- CaptchaNotice — src/lib/components/CaptchaNotice.svelte:1
- readShapes — scripts/pack-captcha-letters.ts:88
- underSeam — src/desktop/main.ts:530
- captcha window tests — e2e/desktop/captcha.e2e.ts:1
- the flow end to end — src/desktop/captcha-flow.spec.ts:1

_introduced 09-captcha-solving · e39518b · extended 09-captcha-solving · bd0c1f6 · extended 10-release-v0-2 · 6de1bad_

### Check failure history

Every failed check and failed first add stores its own check_failure row atomically, in one database batch (never an interactive transaction, which leaks a libsql connection), with the adapter stage it failed in (from a closed list, set where the failure is created; migration 0012 adds the column, so older rows keep no stage and still list; a check settled at the next launch has none either), and migration 0006 backfills each watch's current failure; failureHistory reads them newest first.

- checkFailure — src/lib/server/db/check-failure.schema.ts:9
- recordCheck — src/lib/server/check-record.ts:23
- ADAPTER_STAGES — src/lib/server/shops/types.ts:93
- failure — src/lib/server/shops/types.ts:201
- crashed — src/lib/server/shops/registry.ts:44
- failureHistory — src/lib/server/checks.ts:382

_introduced price-chart · 042974d · extended 07-error-reporting · bc7a633 · extended 08-browser-fallback · 324faf3_

### Check now

The watch page's 'Check now' runs one live check at once and records it like any other; the watch is claimed before its fetch, so parallel requests make one fetch and the rest are refused until 15 minutes have passed. A last check later than now, left by a clock set back, still counts as cooldown; the scheduler catches it up (see Scheduled checks).

- checkNow — src/lib/server/checks.ts:279
- CHECK_COOLDOWN_MS — src/lib/server/checks.ts:24
- check action — src/routes/watches/[id]/+page.server.ts:49

_extended 06-remediate-security · 54fbae1 · extended 10-release-v0-2 · 43f1ce4_

### Content security policy

Every page carries a strict Content-Security-Policy, under vite dev too: scripts come only from the app itself or carry its per-response nonce, images only from the app and Amazon's CDN, and no site may frame it; every desktop e2e launch fails on a violation in any window.

- csp — vite.config.ts:21
- strict CSP per page — e2e/security-headers.e2e.ts:36
- recordCsp — e2e/desktop/launch.ts:393
- dev runs under the CSP — e2e/dev-guard.e2e.ts:166

_introduced 06-remediate-security · 4d61003_

### Continuous integration

Public CI runs tests, typecheck, lint, the web e2e suite and the Electron desktop e2e suite on Linux, macOS and Windows (Linux under xvfb with the AppArmor user-namespace restriction lifted), with the Electron download cached before install and a secret scan of the PR's full history ahead of the tests; every PR also packages an unsigned app per OS, verifies its layout and Electron fuses, runs the packaged smoke and, on Windows and Linux, the update e2e, and specs pin the workflows through a no-YAML-library line reader. The workflow policy check accepts only the line forms this repo uses and refuses any other; job defaults must be in the plain block form, and a job that reads a secret gets no containers, services or working folders, with only plain variables in the steps given one.

- desktop e2e — .github/workflows/ci.yml:138
- package step — .github/workflows/ci.yml:166
- readWorkflow — scripts/workflow-reader.ts:164
- verify fuses step — .github/workflows/ci.yml:221
- gitleaks job — .github/workflows/ci.yml:59
- gitleaks allowlist — .gitleaks.toml:54
- gitleaks survivor-id allowlist — .gitleaks.toml:78
- workflow policy step — .github/workflows/ci.yml:55
- LINE — scripts/workflow-policy.ts:117
- checkLineBreaks — scripts/workflow-policy.ts:970
- checkJobDefaults — scripts/workflow-policy.ts:1019
- checkSecretReaders — scripts/workflow-policy.ts:1117

_introduced 03-desktop-shell · 79bbc38 · extended 05-release · 4152909 · extended 06-remediate-security · 697f21e · extended 09-captcha-solving · 6f313a9 · extended 10-release-v0-2 · 67a066e_

### Dependency checks

An audit of both dependency trees, build and test tools included, runs weekly, on demand and on pull requests that change them or the audit's own rules. It fails on a high, critical or unknown-severity advisory, on a medium one with no written record of why it stays open, and on output it cannot read. Pins move transitive packages past their advisories, the same ones in both trees; a spec holds every moved package at or above its fixed version in both lockfiles, the shipped HTML parser's own domutils and css-what among them, and proves that each packaging tool loads the plist version pinned in both trees. Neither tree resolves a version published less than 7 days ago unless its exception list names it. A pull request is held to the same rule, for a changed pnpm version too: it fails on an added version that is too young or whose integrity is not the registry's, and on a lockfile, settings file or package.json holding anything but the forms and keys this repo uses.

- classify — scripts/audit-shipped.ts:131
- accepted mediums — scripts/accepted-advisories.json
- audit step — .github/workflows/audit.yml:60
- patched versions — scripts/lockfile.spec.ts:90
- PARSER_FLOORS — scripts/lockfile.spec.ts:127
- FLOORS — scripts/lockfile.spec.ts:146
- advisory floors — scripts/lockfile.spec.ts:213
- PLIST_CONSUMERS — scripts/lockfile.spec.ts:278
- overrides — pnpm-workspace.yaml:17
- minimumReleaseAge — pnpm-workspace.yaml:8
- release age step — .github/workflows/audit.yml:65
- checkAges — scripts/release-age.ts:492
- readTree — scripts/release-age.ts:427

_introduced 06-remediate-security · 188b9f2 · extended 08-browser-fallback · a27a42c · extended 10-release-v0-2 · d181215_

### Design tokens

Every page takes its colours (light and dark), type and spacing from shared tokens and token-only base styles; a source scan fails on any colour literal outside tokens.css.

- parseTokens — src/lib/styles/tokens.ts:124
- base.css — src/lib/styles/base.css:1

_introduced app-design · ae4d978_

### Desktop app window

The app window is sandboxed on the local origin and never leaves it: window.open is always denied, off-origin http(s) links open in the default browser, and off-origin navigations and redirects are prevented; showing the window restores it or creates a new one, optionally on a same-origin path (an off-app path falls back to the origin, and a live window is never reloaded without one), and replaces a closing window whose page is already destroyed.

- createMainWindow — src/desktop/window.ts:111
- showWindow — src/desktop/window.ts:167

_introduced 03-desktop-shell · 453d539 · extended 03-desktop-shell · 68af770 · extended 04-desktop-notify · b94c08d · extended 06-remediate-security · fc604d9_

### Desktop background running

The desktop app keeps running in the tray after its window closes: a single-instance lock refocuses the running app, a resume from sleep runs one scheduler pass at once, and Quit stops the fallback browser, scheduler, server and database, in that order, within a deadline before exiting; the tray offers Open, Start at login and Quit, and appears even when the login entry can't be read. The app sets the server's database, key and origin variables itself, leaves inherited proxy, TLS trust and request size variables out, and passes the rest through.

- runDesktop — src/desktop/lifecycle.ts:412
- createTray — src/desktop/tray.ts:105
- publishRuntime — src/lib/server/runtime-bridge.ts:21
- runDesktop wiring — src/desktop/main.ts:821
- loginEnabled — src/desktop/tray.ts:69
- serverEnv — src/desktop/server-env.ts:44
- DROPPED — src/desktop/server-env.ts:15

_introduced 03-desktop-shell · 40cba9a · extended 03-desktop-shell · e7f79f2 · extended 08-browser-fallback · aa4f054 · extended 10-release-v0-2 · 668ef38_

### Desktop build

esbuild bundles the Electron main process to dist-desktop/main.js and refuses any $app, libsql or drizzle-orm/libsql import, so the server stays in the adapter-node build; the error-report address is baked in through a define (an empty string without one), a release build run with --require-address fails naming only the variable, and the address is never printed.

- buildDesktop — scripts/build-desktop.ts:105
- runCli — scripts/build-desktop.ts:137
- REFUSED — scripts/build-desktop.ts:52

_introduced 03-desktop-shell · 981d0d9 · extended 03-desktop-shell · 2674302 · extended 07-error-reporting · 3dc84e4_

### Desktop first launch

A first launch on an empty userData dir opens the empty watchlist with no setup: the database lives in userData and a 32-byte alerts key is created once (0600 on POSIX, wrapped by the OS keychain where one is available) and never regenerated, so saved channel credentials survive relaunches.

- loadOrCreateAlertsKey — src/desktop/alerts-key.ts:280
- quitThroughApp — e2e/desktop/quit-relaunch.e2e.ts:47

_introduced 03-desktop-shell · 40971db · extended 03-desktop-shell · 42f96b3 · extended 06-remediate-security · cdbce85_

### Desktop notifications

The desktop app shows price drops (and, when ticked, failed checks) as native notifications through a seeded Desktop channel that starts on and cannot be removed; a watch notifies once per target reached, a click opens the app window on that watch (or the watchlist if it is gone), Send test reports an unsupported OS as a failure, and Windows sets the shared AppUserModelId before any notification.

- readNotifier — src/lib/server/notify-bridge.ts:33
- createNotifier — src/desktop/notifier.ts:70
- notificationClassFor — src/desktop/notify-seam.ts:116
- createDesktopDriver — src/lib/server/alerts/desktop.ts:42
- ensureChannel — src/lib/server/alerts/channels.ts:221
- setUpDesktopAlerts — src/hooks.server.ts:24
- runDesktop — src/desktop/lifecycle.ts:344
- KEPT_KINDS — src/routes/account/alerts/+page.server.ts:44
- recordedNotifications — e2e/desktop/launch.ts:545
- saveTicks — e2e/desktop/desktop-alerts.e2e.ts:87

_introduced 04-desktop-notify · 3b59163 · extended 04-desktop-notify · 15c2572_

### Desktop packaging

electron-builder packages one universal macOS app (dmg and zip), a per-user Windows x64 NSIS installer and a Linux x64 AppImage, with only libsql's native binaries (both darwin arches) unpacked outside app.asar; the server runs from app.asar.unpacked and reads its database migrations from inside the archive; the AppImage's menu entry passes no switches; local and PR packaging never publishes and signs only through a --sign credential gate; every build, signed or not, has the Electron fuses for running as plain Node, NODE_OPTIONS and command-line inspection off and asar integrity on, and the macOS app and its helpers are signed with allow-jit as their only entitlement.

- supportedArchitectures — pnpm-workspace.yaml:53
- builderConfig — scripts/package-desktop.ts:214
- serverCwdFor — src/desktop/app-paths.ts:47
- ELECTRON_FUSES — scripts/package-desktop.ts:88
- ENTITLEMENTS_PLIST — scripts/package-desktop.ts:85
- ASAR_UNPACK — scripts/package-desktop.ts:127
- migrationsFolder — src/lib/server/db/migrate.ts:14

_introduced 05-release · bf9ebbc · extended 06-remediate-security · 6ae574e · extended 10-release-v0-2 · 9c12e01_

### Docs checks

A spec pins the README's end-user-first shape and per-OS install notes (the Ubuntu steps lead with the until-restart fix, with a warning before and an undo after each change, and say what is limited without it; start at login is explained) and fails on auth-stack traces in the docs, package.json or src, and on multi-user leftovers in this document.

- staleArchitecture — scripts/readme.spec.ts:36
- osPart — scripts/readme.spec.ts:80
- Linux steps — README.md:21
- Start at login — README.md:82
- limited, not closed — scripts/readme.spec.ts:276

_introduced 01-public-ci · 19df497 · extended 02-single-user · 00118d3 · extended 05-release · efe0cbc · extended 10-release-v0-2 · d652228_

### E2E test harness

Playwright runs against a freshly migrated database seeded with one install's data (watches with long content, chart and card watches timed relative to seeding, failures and an ntfy channel, no accounts) built and previewed before the suite; node-build specs spawn the built server with an allowlisted env and stop it without the 30s drain; desktop specs launch real Electron through Playwright on a temp userData, seed through a child process, and kill the process tree on Windows.

- webServer — playwright.config.ts:12
- SEEDED_DESIGN_TOPIC_URL — e2e/accounts.ts:24
- chartFull — e2e/accounts.ts:181
- startNodeServer — e2e/node-server.ts:98
- startNodeServer.stop — e2e/node-server.ts:195
- launchDesktop — e2e/desktop/launch.ts:430

_introduced accounts · 62effc6 · extended app-design · 5944cfe · extended price-chart · 54fd517 · extended 02-single-user · 93a5f70 · extended 03-desktop-shell · 84ac028_

### Error reports

The desktop app sends an error report only with the user's consent, asked once on a card in the app window (two equal buttons, the locked wording) and changed in Settings; main keeps the answer in a JSON file in userData, and anything it cannot read counts as not given. The report path runs in main: an uncaught exception or unhandled rejection in main, an unexpected server error and a scheduler error (through the globalThis report bridge), a page error (posted to /reports/page-error with the session cookie), an updater error, and a check that failed as blocked, parse_failed or fetch_failed each go to the one reporter; a check settled at the next launch is not reported. It builds the event from allowlisted fields only, with no message and frames rebuilt as app-relative paths, keeps it for the diagnostics file, and sends it only when the build has an address, the answer is yes and the daily limits have room: one envelope over one connection, dropped without a retry when it cannot be delivered. The address is added to the main bundle at build time in release builds only; a build without one never asks or sends, and an override for tests counts only unpackaged and on loopback. The same diagnostics can be saved from Settings or from the startup error, whatever the answer, and saving sends nothing.

- resolveReportAddress — src/desktop/report-address.ts:88
- createReporter — src/desktop/reporter.ts:72
- reporter wiring — src/desktop/main.ts:559
- errorEvent — src/desktop/report-event.ts:253
- reportFrames — src/desktop/report-frames.ts:177
- createReportClient — src/desktop/report-client.ts:44
- createReportConsent — src/desktop/report-consent.ts:171
- createReportLimits — src/desktop/report-limits.ts:207
- createReportLog — src/desktop/report-log.ts:238
- publishReportBridge — src/lib/server/report-bridge.ts:51
- handleError — src/hooks.server.ts:119
- page errors — src/routes/reports/page-error/+server.ts:15
- diagnostics download — src/routes/reports/diagnostics/+server.ts:10
- Settings — src/routes/settings/+page.server.ts:18
- showStartupError — src/desktop/startup-error.ts:90
- observeRejections — src/desktop/rejection-observer.ts:76
- isObject — src/lib/page-errors.ts:46
- CONSENT_BODY — src/lib/report-copy.ts:10
- startReportServer — src/desktop/testing/report-server.ts:79
- nothing without consent — src/desktop/report-sources.spec.ts:660

_introduced 07-error-reporting · b34b3c4 · extended 07-error-reporting · d987b1e · aac47a2 · extended 09-captcha-solving · 4e21686_

### Failed-check alerts

A failed check tells every enabled failures channel in parallel, every time, with no claim and no retry; a channel this install's key cannot decrypt is logged by kind and skipped while the others are still told, and the check never fails. A check settled at the next launch tells no channel.

- alertAfterFailure — src/lib/server/alerts/alerts.ts:207
- undecryptable channel — src/lib/server/alerts/alerts.spec.ts:1030

_extended 02-single-user · aa810e8_

### Header and footer

Every page shows a header with Watchlist, Alerts and Settings (the current link marked with aria-current, no sign-in chrome), below it the consent card asking about error reports while that question is unanswered in a build that can send, and a footer Source link to the public repo (AGPL-3.0 §13).

- navItems — src/lib/nav.ts:36
- Main nav — src/routes/+layout.svelte:25
- ReportConsent in the layout — src/routes/+layout.svelte:42
- SiteFooter — src/lib/components/SiteFooter.svelte:9
- source link on every page — src/routes/header.e2e.ts:48

_introduced app-design · 2f29576 · extended 02-single-user · 32275bd · extended 07-error-reporting · aaa7098_

### Health probe

A public GET /health reads every schema table and answers 200 or 503 with no detail, retrying a locked database for about 1s.

- healthResponse — src/lib/server/health.ts:53
- retry deadline — src/lib/server/health.spec.ts:137

_introduced health · 8bb016d_

### Interrupted checks

A check of a watch that crashes or hangs the app shows as a failed check after a restart and is not fetched again at once. Scheduled checks and Check now claim the watch before fetching, setting check_started_at (migration 0013) and last_checked_at in one conditional update, and recording the result clears check_started_at. At launch, before the scheduler starts, every watch still claimed gets one fetch_failed failure at the time it was claimed, with no stage, alert or error report. Adding a watch claims nothing, unless the add's time runs out while its first check is running: the watch saved then is claimed for that check (see Adding a watch).

- checkDue — src/lib/server/checks.ts:114
- settleUnfinishedChecks — src/lib/server/checks.ts:323
- init — src/hooks.server.ts:75
- checkStartedAt — src/lib/server/db/watch.schema.ts:28
- saveQueued — src/lib/server/watches.ts:345

_introduced 08-browser-fallback · c33023c · extended 10-release-v0-2 · 9fdb9b5_

### Limited mode

When Chromium's sandbox is off for a launch (the no-sandbox switch, which the AppImage's start script can add), the desktop app opens no Amazon page in a browser: neither the fallback browser nor the solve window is built, and the server is given the reason instead of a browser bridge. Plain price checks still run, and a wall is recorded as blocked. The watchlist and the watch page show a notice that links to the README's Linux steps, and leave product pictures out.

- sandboxOff — src/desktop/main.ts:374
- shopWindows — src/desktop/main.ts:479
- serverBrowser — src/desktop/main.ts:558
- publishBrowserOff — src/lib/server/browser-bridge.ts:85
- isSandboxOff — src/lib/server/captcha/page-state.ts:16
- SandboxNotice — src/lib/components/SandboxNotice.svelte:1
- watchlist load — src/routes/+page.server.ts:38
- watch page load — src/routes/watches/[id]/+page.server.ts:14

_introduced 10-release-v0-2 · 6de1bad · extended 10-release-v0-2 · 96bc499_

### Packaged app checks

verify-packaged checks a packaged build's app.asar file set, that the per-OS libsql binaries and nothing else are unpacked, stamped versions and latest*.yml files, the Electron fuses in every slice, the macOS universal slices, signing and entitlements, and the Windows per-user install and AUMID; the packaged smoke launches the real app on a guarded temp home, drives it over Chromium remote debugging and a test-only control channel that no normal launch starts, and checks the empty watchlist, the alerts key file, libsql outside asar, that no Node inspector opens, a watch persisting across relaunch, the session gate, the x64 slice and, on Linux, that the limited-mode notice shows only when Chromium's sandbox is off. Every launch also points the app at its own fake report server on loopback, which a packaged app ignores; the smoke never answers the question about reports, accepts only "no address" (no card, Settings says not available) or "address" (the card, unanswered), requires the first on a pull request, finds no consent file and no connection to any fake server at the end and no address-shaped string in the app's output (shown with each one replaced), and checks a server error's frames in the diagnostics of the real packaged layout.

- verifyLayout — scripts/verify-packaged.ts:708
- verifyWin — scripts/verify-packaged.ts:384
- locate — scripts/packaged-app.ts:133
- launchPackaged — e2e/packaged/launch-packaged.ts:620
- withoutReportAddresses — e2e/packaged/launch-packaged.ts:435
- report state — e2e/packaged/smoke.packaged.ts:380
- packaged server frames — e2e/packaged/smoke.packaged.ts:473
- verifyFuses — scripts/verify-packaged.ts:289
- forbiddenEntitlements — scripts/verify-packaged.ts:199
- packAsar — scripts/verify-packaged.spec.ts:1033
- startE2eControl — src/desktop/e2e-control.ts:190
- startE2eControl wiring — src/desktop/main.ts:795
- mayBeUnpacked — scripts/verify-packaged.ts:511
- sandbox notice — e2e/packaged/smoke.packaged.ts:531

_introduced 05-release · 5367b21 · extended 05-release · b0f3189 · extended 06-remediate-security · a2cf2fb · extended 10-release-v0-2 · f9f0ae9_

### Packaged update tests

On Windows and Linux an installed build A updates from a 127.0.0.1-only feed serving a newer build B, and the test proves the download, one notification, install on quit and B's relaunch after A exits with its data intact and its session gate on, finding B by its own serving port, and on Linux that B points a start-at-login entry naming the old file at itself; a failed step attaches the app's captured output and per-OS process state.

- packaged update — e2e/packaged/update.packaged.ts:390
- startUpdateFeed — scripts/update-feed.ts:166
- replaceExecutable — scripts/packaged-app.ts:184
- servingPort — scripts/process-probe.ts:480
- isAppImageApp — scripts/process-probe.ts:310
- osState — e2e/packaged/update.packaged.ts:345
- startOutputCapture — src/desktop/main.ts:266
- withControlHandOver — src/desktop/main.ts:327
- login entry follows the update — e2e/packaged/update.packaged.ts:707

_introduced 05-release · be5d71a · extended 05-release · f3e92eb · extended 06-remediate-security · d17e706 · extended 10-release-v0-2 · faf6dc8_

### Price chart

The watch page draws price and failure marks on a true time axis with 30-day, 90-day and all-time ranges, roving-focus marks and a nearest-mark tooltip.

- chartView — src/lib/chart.ts:62
- PriceChart — src/lib/components/PriceChart.svelte:1
- chart marks contrast — src/routes/contrast.e2e.ts:187
- expectStructure — e2e/a11y.ts:105

_introduced price-chart · 1a95d5a_

### Price-drop alerts

A check at or below target sends each drop once to every enabled drops channel, retries only the channels that failed, and re-arms when the price rises above target or the target changes.

- alertAfterSuccess — src/lib/server/alerts/alerts.ts:130
- setTarget — src/lib/server/watches.ts:151
- ntfy and resend — src/lib/server/alerts/alerts.spec.ts:615
- ntfy, resend and smtp — src/lib/server/alerts/alerts.spec.ts:711

_introduced push-alerts · extended alert-fixes · extended alert-channels · 5a13e00 · extended resend-channel · 94d2351 · extended smtp-channel · a6450c5_

### Private data folder

On macOS and Linux only the user can open the app's data folder: every launch creates it with, or sets it to, mode 0700 before the alerts key loads, and a failure is logged by its code alone without stopping the app. On Windows the folder keeps the user profile's access list.

- makeDirPrivate — src/desktop/private-dir.ts:18
- protectUserData — src/desktop/lifecycle.ts:249

_introduced 10-release-v0-2 · 14dc4a9_

### Release publishing

Pushing a v* tag on a main commit whose version matches package.json builds and smoke-tests all three OSes, then one gh-only job holding the workflow's sole contents: write publishes a single GitHub Release (a pre-release for -rc.N) with every artefact at once, refusing an existing release; each OS's release files are uploaded once they are verified and before the packaged app is started, and a failed smoke test still publishes nothing; the macOS app is built unsigned, signed and notarised by the one job that holds the Apple credentials, then verified and smoke-tested by another, and the signing job runs no project install, build or test code: it checks the build's sha256, then signs it with a separately pinned toolchain, while the workflow policy admits only listed commands there and a spec locks the job's exact text; the error-report address secret reaches only the build:desktop step of the three build jobs, and the policy refuses it, or any other secret, anywhere else in those jobs; any failed build, wrong tag or missing Apple credential publishes nothing. A spec holds package.json at 0.2.5 or later, and a checklist orders the hands-on checks before the tags, on the test release and on v0.2.5.

- checkReleaseTag — scripts/release-tag.ts:38
- WRITE_SCOPE_ALLOWLIST — scripts/workflow-policy.ts:85
- sign-macos job — .github/workflows/release.yml:125
- sign-macos verified download — .github/workflows/release.yml:146
- signingPackagerFactory — scripts/sign-mac.ts:70
- checkSecretJobs — scripts/workflow-policy.ts:709
- checkReportAddress — scripts/workflow-policy.ts:923
- sign-macos text lock — scripts/release-workflow.spec.ts:680
- upload before the smoke — .github/workflows/release.yml:230
- version check — scripts/release-tag.spec.ts:93
- v0.2.5 release checklist — docs/release-checklist-v0.2.5.md:1

_introduced 05-release · 61c138b · extended 05-release · 0d932af · extended 06-remediate-security · d6b3a56 · extended 07-error-reporting · 51cd0fa · extended 10-release-v0-2 · d648ea4_

### Repository settings checks

On every push to main and daily, a check reads the live GitHub settings that protect a release and fails unless the v* tag ruleset (only the admin role can create, move or delete those tags), the release environment, immutable releases and vulnerability alerts are as required; a setting it cannot read counts as a failure.

- evaluate — scripts/repo-settings.ts:92
- collect — scripts/repo-settings.ts:176
- release tags ruleset — .github/rulesets/release-tags.json:1
- release environment — .github/environments/release.json:1

_introduced 06-remediate-security · 2303c71_

### Responsive layout

Pages sit in a centred 44rem column and never scroll sideways at 375px, even with long titles, URLs and account names.

- check375 — src/routes/layout.e2e.ts:78

_introduced app-design · cadd0fa_

### Scheduled checks

While the app runs, a pass every 5 minutes checks the watches that are due, one at a time: never-checked ones first, then the longest unchecked, each due again after CHECK_INTERVAL_HOURS (6 by default). A last check later than now counts as due, unless a check of that watch is running, so a clock set back costs one catch-up check.

- createScheduler — src/lib/server/scheduler.ts:69
- dueWatches — src/lib/server/checks.ts:97
- checkedInFuture — src/lib/server/checks.ts:70
- checkStatus — src/lib/watch-view.ts:93

_extended 10-release-v0-2 · ac6a088_

### Secret-safe error logging

Server and scheduler errors log only their type, route or watch id, and real stack frames, so message text such as a topic URL or token never reaches the log.

- formatError — src/lib/server/error-log.ts:42
- frames — src/lib/server/error-log.ts:23
- handleError — src/hooks.server.ts:46

_introduced alert-fixes · d00d0dc_

### Single-user install

One install owns all data with no accounts, sign-in or admin: / opens straight on the watchlist, only DATABASE_URL and ALERTS_ENCRYPTION_KEY are required, the removed auth routes are plain 404s, and watches (unique per shop and product) and channels (one per kind) survive a restart.

- addWatch — src/lib/server/watches.ts:97
- variables — src/env.ts:3
- 0011_drop_auth — drizzle/0011_drop_auth.sql:1
- opens without login — src/routes/watchlist.e2e.ts:26
- data survives a restart on the same database — e2e/restart.e2e.ts:52

_introduced 02-single-user · 4d5a234_

### Start at login

A packaged first launch registers the app to start at login once (Electron's login item on macOS and Windows, an XDG autostart entry on Linux) and never re-asserts it: a marker file records the registration and the user's own choice from the tray, and without one the app never turns it on. When an update leaves the AppImage under a new name, the next launch points an enabled Linux entry at the new file once the old one is gone; a login launch shows only the tray, and the tray's toggle reads and writes the OS state.

- createLoginItem — src/desktop/login-item.ts:255
- autostartEntry — src/desktop/login-item.ts:120
- repointStaleEntry — src/desktop/login-item.ts:221

_introduced 03-desktop-shell · 2df5492 · extended 03-desktop-shell · 5556161 · extended 10-release-v0-2 · faf6dc8_

### Test database harness

Unit tests get a freshly migrated temp-file SQLite per call; dispose() closes the client and removes its directory.

- createTestDb — src/lib/server/testing/test-db.ts:24

_introduced 02-single-user · c5fd8f4_

### Watch page history

The watch page shows one newest-first timeline of prices and failures, ever-stats and the chart from one captured now, or says there is no successful check.

- timeline — src/lib/watch-history.ts:30
- priceStats — src/lib/watch-history.ts:61
- load — src/routes/watches/[id]/+page.server.ts:14
- PriceChart — src/routes/watches/[id]/+page.svelte:60

_introduced price-chart · a56d54a_

### Watchlist cards

Each card says when its watch was checked and is next due, reading overdue only past a one-hour grace, and draws a 30-day sparkline or says why it has none.

- checkStatus — src/lib/watch-view.ts:73
- sparkline — src/lib/sparkline.ts:25
- recentPrices — src/lib/server/sparklines.ts:8
- load — src/routes/+page.server.ts:33

_introduced price-chart · 76ac1dd_
