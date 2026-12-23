# Plan Review — 09-captcha-solving

Reviewed: 2026-12-23 (round 2)
Plan: 22 tasks across 6 waves

## BLOCKING
- [criterion conflict: t-8 / t-19, c-5] The price chart still says "Blocked by Amazon" after the captcha is gone. `chartInput` in `src/lib/watch-history.ts` builds each failure mark's label as `Failed: ${failureText(failure)}`, and the watch page shows it as the chart tooltip (`page.server.spec.ts:276`, `watch-page.e2e.ts:141` assert that text). t-8 gives the desktop option to `toWatchView`, `checkStatus` and `timeline` only, and its contracts check only those. The panel's D-6 rewords old timeline rows because c-5 says no watch shows 'blocked' once nothing waits; the chart shows the same rows and was missed. No contract is sure to catch it: t-20's "a view still says 'blocked'" does not name the chart.
  Suggestion: name `chartInput` in t-8 next to `timeline`, with a contract line for the chart label in the desktop app.

## FLAG
- [ambiguity: t-6 / t-12 / t-16, c-4] What 'reload' loads is never said. After a correct answer Amazon may land on the home page or another non-product page; t-16 then answers 'reload' once. If t-12 implements that as a reload of the current page, the home page loads again, judge says 'keep', and the window stays open with every check paused although the captcha is solved. Only a load of the wait's product page can prove it. Every contract passes either way: t-12 only counts reloads, t-16 only says the home page itself does not clear the wait. The mvp panel draft did say "loads the URL again".
  Suggestion: state in t-12 that 'reload' loads the URL the window was opened with, and add a contract for "home page after a submit, then the product page, then cleared".
- [locked decision, corner case: t-14, `ignored_captcha`] The 24-hour try is skipped for as long as `solveWindowOpen()` is true, with no limit. A solve window left open behind other windows stops the try, and so every price alert, until someone closes it. The locked decision has one check every 24 hours precisely so that alerts cannot stop for good, and names no exception. Not rated blocking because not trying while the user is typing is reasonable; the missing part is a limit.
  Suggestion: put a bound on the skip, or have Michal accept the exception, and add a contract line for a window left open past it.
- [underspecified interface: t-11 / t-15] `gate.run(shop, ...)` and the held check need a shop, but a short-link add has none: `Identification` is `{ kind: 'needs_check' }` for it, and `WatchDeps` only offers `identify` and `check`. t-15 must know the shop to refuse a short link while held. `registry.ts`, where that type lives, is in no task's files. The round 1 fix settled `page_url` for short links, not the shop.
  Suggestion: say in t-15 where the shop comes from (a fixed Amazon id, or the registry), and list the file if the type changes.
- [contract gap: t-3 / t-7, c-1] Both tasks check the image against "a listed Amazon image host", in the same wave and in two modules that cannot share it as things stand: app code may not import `src/desktop`, and `browser-policy.ts` has no imports by design. Nothing asserts that the two lists agree. If they differ, the adapter recognises the captcha, main refuses the image, and every captcha goes to the user. t-20 uses a fake bridge and t-21's test origin replaces the lists, so no test would show it.
  Suggestion: name the exact hosts in both tasks (the policy's `STATIC_HOSTS` is the obvious list), with one contract that compares them.
- [granularity: t-3, t-4, t-5, t-6, t-9, t-19] Each touches 5 or more files (8, 7, 7, 5, 9, 9). t-4 is mostly generated files, t-9 mostly samples, and t-3 and t-19 state their exceptions. t-19 is still the widest: a component, two loads, two pages, actions and e2e data.
  Suggestion: acceptable as argued; split t-19 by page only if it runs long.
- [granularity: t-1] One file and a few minutes of editing: a merge candidate by the rule. Being the gate for wave 2 and the CI baseline justifies it.
  Suggestion: no change needed.

## NOTE
- [round 1, blocking 1: PNG samples] Resolved. t-10 accepts JPEG and PNG by leading bytes, with the header size check on both and a 'both formats' contract. It now agrees with t-21.
- [round 1, blocking 2: import boundary] Resolved. The flow spec is in `src/desktop`; `boundary.spec.ts` leaves spec files out of its desktop-side import ban, and vitest's server project includes the path.
- [round 1, blocking 3: double notification] Resolved. t-17 keys on the blocked result, has a 'no row needed' contract, and t-20's 'handed over' story runs with failed checks ticked.
- [round 1, flags] Resolved: the page URL and the try's way past the hold (t-11), the button press in a probe (t-13, consistent with t-20's three loads because that captcha never becomes a button wall), `browser-fallback.spec.ts` in t-13, the test origin (t-7), the could-not-load page (t-7, t-12), t-1's order (`depends_on` and waves), and the t-12 / t-22 split. The granularity flags stand as accepted exceptions.
- [wording: t-7] "Only that exact origin then loads, in either window" and "the solve window may also show one exact constant data: page" conflict if read literally under a test origin. The contract speaks of hosts, so both can hold; one clause would settle it.
- [wording: t-11] "A blocked result creates the row, whichever path ran the check" sits beside "gate.probe never creates a row". The contracts make the second one win.
- [coverage] All eight criteria are covered by at least one task. t-1 covers none, by design.
- [wave order] Every `depends_on` points to an earlier wave and no file is owned by two tasks. t-20 does not strictly need t-22 (it uses a fake bridge), but t-18 and t-19 put it in wave 6 anyway.
- [forbidden actions, prose gates] No task breaks a project rule; there is no global dross rules file. The repeated "before committing: lint and check observed green" is a rule for the commit, not a condition for starting a task, so it needs no precondition.
- [strength] Contracts name the failing test and the exact boundary: 24 h - 1 ms, 256 kB, submit counts per try combination, one row per captcha-form change.
- [strength] One lane around whole checks, with "blocked and no wait" treated as due, closes the queued-check race and survives a crash without a marker.
- [strength] t-20's leak test first proves that its scan finds a planted marker.

## Summary
All three round 1 blockers are really fixed, but the price chart would still show "Blocked" against c-5, and four small interface gaps are worth settling before execution.
