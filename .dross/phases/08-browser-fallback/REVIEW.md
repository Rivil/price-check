# Plan Review — 08-browser-fallback

Reviewed: 2026-12-12
Plan: 21 tasks across 6 waves

(Round 2: the plan as amended after the round-1 review. All ten round-1 findings are addressed. See the last NOTE.)

## BLOCKING
(none)

## FLAG
- [forbidden-actions / r-01, test-contract specificity] t-18's "nothing left the machine" proof misses Chromium preconnects. `recorded-plain.html` contains `<link rel="preconnect" href="https://images-eu.ssl-images-amazon.com" crossorigin>` and `<link rel="preconnect" href="https://m.media-amazon.com" crossorigin>`. Chromium carries out a preconnect (DNS, TCP, TLS) in the network service without creating a URL request. That means `session.webRequest.onBeforeRequest` never sees it: t-8's policy cannot cancel it, and t-16's onDecision record cannot log it. So when the hidden browser loads the fixture from the loopback origin in PR CI, it will open live connections to two Amazon CDN hosts. t-18's contract will still pass ("the recorded pages' Amazon asset and script URLs must never leave the machine"). No page is fetched, so I have not marked this blocking. But the plan claims a property it does not prove, under a hard rule. The `rel="preload"` script links do go through webRequest and are cancelled, so they are not affected.
  Suggestion: under the seam only, make the e2e launch resolve nothing but loopback, e.g. a `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1` switch from launch.ts. Alternatively, have shop-server strip `rel="preconnect"`/`dns-prefetch` links from the fixtures it serves. Then soften or rescope the t-18 contract wording to say what the request record can actually see.
- [test-contract specificity] t-14 has a contract that its description cannot meet. The contract says: "if a stopBrowser that throws or never settles delays app.exit past SHUTDOWN_DEADLINE_MS, **or skips any later step**, … fails". The description only says stopBrowser runs as "a logged step that cannot throw". lifecycle.ts's `step()` (line 223) is a bare `try { await run() } catch`, with no time bound. If stopBrowser never settles, 'stopping the scheduler', 'closing the server' and 'closing the database' never run. The 6 s deadline then hard-exits, and the in-flight check is never recorded, which is exactly the c-8 outcome the task exists to secure. The executor has to invent a bound the plan does not specify.
  Suggestion: state in t-14 that the stopBrowser step is raced against a named bound (e.g. `BROWSER_STOP_MS`, well under SCHEDULER_DRAIN_MS) before the scheduler step. Pin that value in the 'a stuck browser does not hold quit' row.
- [antipattern: one task that should be two / ownership] The line between t-15 and t-21 is unclear in two places.
  - (a) t-15 commits browser routing before t-21 adds the press. The plan never says what t-15 alone does when the browser itself serves a wall. A t-15 contract ('only a plain wall arms browser-first') does require t-15 to handle a browser wall somehow. The executor will choose an interim result, likely blocked at 'browser', and t-21 then rewrites it.
  - (b) Both tasks claim the browser html's cap and guard. t-15 says "A browser product page goes through the same landing check and classify as plain", and after t-12, classify runs through guardedParse. t-21 says "Browser html goes through the same guardedParse as plain" and owns the 'capped and guarded too' contract.
  Suggestion: in t-15, state the interim behaviour (any wall in the browser is blocked at 'browser', with no press). Say which task first routes browser html through guardedParse. t-21's contract can stay as the proof.
- [antipattern: missing files] t-18's contract says "after relaunch() on the same userData". launch.ts has no `relaunch` export. The only `relaunch` is a file-local helper in `e2e/desktop/background.e2e.ts:161`, which is not in t-18's files. This is minor: the executor will write its own in browser-fallback.e2e.ts or export one from launch.ts, which t-18 owns. But the contract reads as if the helper already exists.
  Suggestion: say "a second launchDesktop on the same userData" or "relaunch (added to launch.ts)".

## NOTE
- [coverage] All 8 criteria are covered: c-1 by t-7/15/17/18/20; c-2 by t-3/17/18/21; c-3 by t-8/10/13/15/16/18; c-4 by t-8/9/13/16/18/19/20; c-5 by t-7/14/15/16/17/19/20; c-6 by t-4/5/8/12/18/21; c-7 by t-4/6/11/17; c-8 by t-7/10/11/13/14/16/17/18.
- [locked decisions] No conflicts. browser_after_wall (24 h, memory only) is pinned in t-7 ('24 hours exactly', 'starts with plain fetch') and t-15. browser_cookies (`persist:shop-browser`, never defaultSession, survives relaunch) is pinned in t-13, t-16 and t-18. button_wall_click is pinned in t-21: one GET press, and synthetic-captcha leads to no further load. The fixture's form is `method="get" action="/errors_page/validateCaptcha"`, which is relative, so t-18's loopback 302 path resolves against the fixture origin as intended.
- [wave order] No wave-order problems. Same-wave tasks share no file. The shared files are ordered by depends_on: types.ts t-3 -> t-12 -> t-15; http-client.ts t-4 -> t-10; adapter.ts t-12 -> t-15 -> t-21; checks.spec.ts t-11 -> t-15.
- [granularity] t-6 (6 files) and t-12 (8 files) are over the line, and both state their exceptions. The exceptions hold: a generated migration trio, and four source/spec pairs in one layer. t-11 spans the checks service, the scheduler and init hooks across 5 files, but it is one behaviour (claim, then settle). t-1 is a one-file, 10-minute task that is correctly kept separate, because gitleaks-config.spec really is red until it lands.
- [test-contract specificity] t-13 checks the html size in the renderer by string length (UTF-16 units). t-4 and t-5 cap by UTF-8 bytes. A multibyte page under 5 M chars but over 5 MB gets past t-13 and is refused later by t-21's guardedParse. The page is still refused, but with a different stage or message. This does not matter for c-6. Recorded so nobody is surprised by it.
- [test-contract specificity] t-20's description says "Neither file names a host or address", but the README paragraph it asks for names amazon.co.uk. Its contract already carves out amazon.co.uk. The description wording should match the contract.
- [prose gate] The r-04 pre-commit gate (pnpm lint and pnpm check observed green) is now repeated in every code task's description. It is a pre-commit gate, not a start condition, so check 8 does not require a `preconditions` entry. The "never on the developer's Mac" limit on t-16/18/19 is a prohibition, not a gate.
- [strength] t-5's executable precondition encodes the vm-timeout bet and names a fallback. I re-ran it at review time: exit 0.
- [strength] The round-1 r-01 fix is sound in its design. The test origin *replaces* the Amazon hosts in t-8 (with a contract that pins it), the request record comes from main's onBeforeRequest, not the fixture log (t-16), and t-18 requires at least one cancelled Amazon static request so the check cannot pass vacuously. Only the preconnect gap above remains.
- [strength] The contracts stay boundary-exact and name the spec that breaks. Examples: 24 h - 1 ms vs 24 h, 60_000 vs 59_999, an inclusive 5 MB cap with a multibyte case, a gzip bomb, five-hop and http: downgrade rows, the step order spelled out as an array, and an explicit 'browser' assertion so the ADAPTER_STAGES loop cannot pass vacuously.
- [round-1 follow-up] All round-1 findings are resolved:
  - The test origin replaces the Amazon hosts (t-8/t-9/t-16/t-18).
  - `slot` is optional (t-10/t-15) and `stopBrowser` is optional (t-14).
  - t-6 has the exact drizzle-kit command and the real migrate.spec test name.
  - t-20's contracts are now honest about what is review-only.
  - t-19's vacuous tripwire is gone.
  - t-8 is default-deny for unlisted types.
  - The 2-load press branch is pinned (t-21 'no reload after a clean landing').
  - t-15 is split into t-15 + t-21.
  - r-04 is repeated per task.

## Summary
The amended plan is ready to execute, with no blockers. Before execution, close the preconnect hole in t-18's r-01 proof and give t-14's stopBrowser step an explicit time bound. Both are small wording changes that keep the executor from guessing.
