# Plan Review — 09-captcha-solving

Reviewed: 2026-12-23
Plan: 21 tasks across 5 waves

## BLOCKING
- [contract conflict: t-9 / t-10 / t-21] t-10 and t-21 cannot both pass. t-10 requires `readCaptcha` to refuse "a non-JPEG" without calling the decoder. t-21 requires `readCaptcha` in real Electron to return the known answer for "each solvable sample". Three of the four solvable samples (`corrupted.png`, `corrupted_1.png`, `corrupted_2.png`) are real PNG files: checked against the upstream repo with `file`. Only `notcorrupted.jpg` could pass. This would first show in wave 5, in CI, after t-10 has shipped.
  Suggestion: decide one rule before t-10 starts. Either accept PNG with the same header size check, or limit t-21 to the JPEG sample and say what then proves `toBitmap` on more than one image. Re-encoding the PNGs as JPEG is lossy and could break the exact match at grey <= 1.
- [contract conflict: t-20] `src/lib/server/captcha-flow.spec.ts` must run "t-9's real matcher", which lives in `src/desktop/captcha/solve.ts`. `src/desktop/boundary.spec.ts` ("the SvelteKit app never imports electron or src/desktop") walks every code file under `src/lib` and `src/routes`, spec files included, so that import turns the unit suite red. The matcher was moved to `src/desktop` after the panel; t-20's file path was not moved with it, and `boundary.spec.ts` is in no task's files.
  Suggestion: place the flow spec outside `src/lib` and `src/routes` (specs under `src/desktop` are not held to the db/$app import ban), or list `boundary.spec.ts` and state the exact exception.
- [criterion conflict: t-11 / t-14 / t-17, c-2] As written, the first blocked check can send two desktop notifications. t-14 puts "claim, check and record inside gate.run", and today's `checkWatch` runs the `afterFailure` alert hook in that same call. t-11 creates the wait row from fn's blocked result, so after the hook has run. t-17 drops the desktop channel only "while a wait exists", and none exists yet. A user with failed checks ticked gets a check-failed notice plus the captcha notice. t-17's unit test can pass with a pre-seeded wait and miss it, and t-20's stories do not say failed checks are on.
  Suggestion: state the order in t-11 and t-14 (wait row saved before the alert hooks run), or have t-17 key on the blocked result in the desktop app rather than on the row. Make a contract run the real order with failed checks ticked.

## FLAG
- [underspecified interface: t-11] `gate.run(shop, fn)` must write `page_url`, but neither argument carries it, and a blocked `CheckFailure` has no URL (only a short link's failure carries `product`). It also returns `{held}` whenever a row exists, and nothing says how the 24-hour try gets past that or whether it holds the lane. t-14, t-15 and t-16 all build on this.
  Suggestion: name in t-11 where the page URL comes from, for both full and short links, and which call the try uses.
- [ambiguity: t-13] It is not said whether a 'probe' presses the button-only wall. The panel's default was that it may; the plan says only that it never reads an image or submits an answer, and that "any robot check" is not 'gone'. If Amazon swaps the captcha for the button-only wall, a try that does not press keeps every check paused although the app could clear it alone. That sits badly with the locked `ignored_captcha` ("if Amazon has dropped the captcha, checks resume").
  Suggestion: state it in t-13 and add the matching contract line. If it does press, reconcile this with t-20's "exactly three loads".
- [missing file: t-13] Changing blocked from stage 'browser' to 'captcha' breaks the existing `src/lib/server/browser-fallback.spec.ts` test "c-2: a real captcha in the browser is blocked at 'browser', and reported so" (it asserts the stage twice). That file is in no task's files.
  Suggestion: add it to t-13.
- [contract gap, r-01: t-7] The solve-window rules refuse http and 127.0.0.1, and `grantImage` refuses http and any port, yet t-21 needs both to work on the `http://127.0.0.1:<port>` test origin. The exception is not written down. The test-origin contract also refuses only "any Amazon host", while the solve window newly allows any https site, so a version that still reaches third-party hosts under a test origin would pass t-7.
  Suggestion: say that a test origin replaces every allowance, including the solve window's "any https site" and the image grant, and that only that origin loads.
- [undefined mechanism: t-12] The failed-load message must appear "in the window", but t-7 limits its main frame to https amazon.co.uk and t-12 forbids `executeJavaScript` apart from the page read. How the message gets there (a data: page, a local file, a separate view) is not said.
  Suggestion: name the mechanism, and the policy exception if it needs one.
- [ordering in prose: t-1] "Run this first: the unit suite is red on this branch until the row lands" is prose only. t-2 to t-8 share wave 1 and do not depend on t-1, so a parallel or reordered run has red suites. Phase 04 encoded the same rule by making its allowlist task the only wave-1 task. Not rated blocking because t-1 is listed first and a skipped order fails loudly.
  Suggestion: encode the order with `depends_on` and waves, or with a precondition on the wave-1 siblings.
- [granularity: t-12] One task holds the solve window's whole lifecycle and also main.ts wiring, quit handling, the seam gate and test-origin mapping, with 16 contract lines. It has four files but is two pieces of work, and its size makes a missed contract likely.
  Suggestion: consider separating the window module from main's wiring.
- [granularity: t-3, t-4, t-5, t-6, t-9, t-19] Each touches 5 or more files (8, 7, 7, 5, 9, 9). t-4 is mostly generated files and t-9 mostly samples, so those are fine. t-19 is the real one: component, two loads, two pages, actions and e2e data.
  Suggestion: keep t-19 whole only if its stated size exception still holds after the t-11 interface is settled.
- [granularity: t-1] One file and under 10 minutes of editing: a merge candidate by the rule. The CI baseline is a fair reason to keep it separate.
  Suggestion: no change needed if the ordering above is encoded.

## NOTE
- [coverage] All eight criteria are covered by at least one task. t-1 covers none, by design.
- [forbidden actions] No task tells the executor to break a project rule; no global dross rules file exists. The r-01 gap in t-7 is flagged above. t-21 lacks the "pnpm lint and pnpm check before committing" line the other tasks carry; the plan header still applies it.
- [wave order] Every `depends_on` points to an earlier wave, each task after wave 1 needs something from the wave before it, and no file is owned by two tasks.
- [strength] Contracts name the test that fails and the exact boundary: 24 h - 1 ms, 256 kB, submit counts per try combination, one row per captcha-form change.
- [strength] Gating whole checks in one lane, and treating "blocked with no wait" as due, closes the queued-check race and loses nothing in a crash.
- [strength] t-20's leak test first proves its scan can find a planted marker, so a broken scan cannot pass as clean.

## Summary
Thorough plan with full coverage and unusually sharp contracts, but three contradictions (PNG samples, the desktop import boundary, the double notification) need settling before execution.
