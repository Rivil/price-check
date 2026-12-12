# Plan Review — 07-error-reporting

Reviewed: 2026-12-11
Plan: 38 tasks across 11 waves

## BLOCKING
- [antipatterns / missing file] t-24 rests on a false claim about the code. It says "Both recordCheck callers (checkWatch, and addWatch's insert for a failed first check) go through it, so no other file changes." `addWatch` does not call `recordCheck`. The private `insert()` in `src/lib/server/watches.ts` (about line 204) writes its own `check_failure` row: `.values({ ...first, reason: result.reason, message: result.message })`. With t-24's files (`checks.ts`, `checks.spec.ts`), every failed first check stores a null stage. That breaks c-6 ("every failed check records the adapter stage") and fails t-24's own second contract row. The column is nullable, so `pnpm check` will not catch it.
  Suggestion: add `src/lib/server/watches.ts` and `watches.spec.ts` to t-24's files, and correct the description to name both insert sites.

- [coverage / c-5] No task delivers the shop and ASIN for a short link that resolves to a product and then fails. c-5 allows leaving them out only "when the link never led to a product". In `amazon/adapter.ts`, `check()` resolves the short link to an ASIN and then calls `checkProduct`, which can return `blocked`, `fetch_failed` or `parse_failed`. `CheckFailure` carries no product identity, so `addWatch` cannot know the ASIN. t-3 and t-11 add only `stage`, and t-32 settles for "without them for a short link, which has no ASIN until it resolves". Its contract tests only "a failed short link", so the gap would pass unnoticed.
  Suggestion: either have the failure carry the resolved identity (this touches t-3, t-11 and t-32, plus a contract row for "resolved, then blocked"), or ask Michal to narrow c-5 to "when the pasted link does not itself name a product".

- [prose-gates] t-38 states three start conditions in prose and has no `preconditions`: "Needs Michal's go-ahead for the time", "Not before server_limits is done on the server" and "PR CI is green on the head commit". This is the only task that sends to the real server, so a skipped gate matters most here.
  Suggestion: encode them with `dross task edit 07-error-reporting t-38 --precondition '{run = "...", max = 0}'`. CI can be a count of checks on the PR that are not successful. server_limits cannot be read from the repo, so check a recorded confirmation from Michal instead. The go-ahead is an attended step because it takes over Michal's screen; whether it should also refuse `--solo` is Michal's call.

## FLAG
- [antipatterns / wrong assumption] t-4 drops the server frames of the packaged app. Kit's `fix_stack_trace` rewrites source-mapped frames with `path.relative(cwd, file)` before `handleError` runs. Packaged, the cwd is `app.asar.unpacked` (`serverCwdFor`) and the code is in `app.asar`, so a frame becomes `../app.asar/src/lib/server/...`. The maps do ship (`build/**/*` in APP_FILES). t-4 says to drop "any path still holding '..'", and its `roots` has no cwd. Server error reports from real installs would therefore lose their app frames. Nothing would show it: unpackaged, cwd equals the app root, and no packaged test may consent.
  Suggestion: resolve relative frames against the server cwd first, then apply the app-root check, and add a t-4 contract row with a `../app.asar/src/...` frame.

- [antipatterns / unwired input] `pageOrigin` is never supplied. t-4 and t-12 need it to keep page frames, but t-27 only says `context`, and t-34 builds the reporter early in main.ts, before the server has its OS-assigned port. A static context means every page frame is dropped as "other origins". No contract in t-27, t-33, t-34 or t-36 fails when a page report arrives with zero frames.
  Suggestion: state in t-27 and t-34 that the origin is read lazily (main already has `serverOrigin`), and add a row that a page error arrives with at least one `_app/...` frame.

- [test-contract] t-36's frame checks can pass on empty frame lists. They fail only if a frame is absolute or the bytes hold a home path. Errors raised through `electronApp.evaluate` or `page.evaluate` have no stack in the app's own files, so those reports may carry no frames. t-38's single `evaluate`-raised error has the same limit, so the real-server check may never exercise frames.
  Suggestion: require at least one in-app frame from at least the server error, on each OS.

- [test-contract] t-33's consented run exceeds the cap it names. "Main, server, page, scheduler, updater" is 5 reports. Three check kinds "through checkWatch and addWatch" is 6 more. That is 11, and the daily total is 10. The contract row "if the paired run does not deliver every source's report, it fails too" cannot hold in a single run with one fresh limits file.
  Suggestion: say how the run is split (for example errors in one, checks in another), so the executor does not resolve it by loosening the assertion or raising the limit.

- [antipatterns / regression] t-22 adds `src/hooks.client.ts` with a `handleError`, which replaces Kit's generated default. That default does `console.error(error)` for kind `unknown` (`write_client_manifest.js`). t-22 says "the console output stays" because it does not call `preventDefault`, which covers only the window events. Kit-caught client errors would stop being logged, against c-4's "behaves as it did before in every other way".
  Suggestion: have the hook log as Kit's default does, with a contract row for it.

- [test-contract] t-34 compares the unhandled-rejection warning "with the output of a plain child process". Plain Node 24.14.0 prints no such warning: it prints the uncaught error and exits 1 (run and observed). Electron keeps running in a warn mode, so the stated baseline is the wrong one.
  Suggestion: compare with a child started in Node's warn mode, after confirming which mode Electron 45 uses. The same check should settle whether "leaves process.exitCode alone" matches today's behaviour.

- [antipatterns / drift] Two definitions of "an address" disagree. t-14 accepts whatever `parseReportAddress` (t-7) accepts: any public key as user name, and a project id as the "last path segment", so a path prefix is allowed. The leak pattern (t-1, `REPORT_ADDRESS_SHAPE`) needs a 32-hex key and a project id directly after the host. An address with a path prefix would build and ship, while the hygiene scan (t-1), the launcher's "never consent in a real build" guard (t-35) and the output scan (t-37) all miss it. The "same pattern" also lives in two files, and no contract ties them together.
  Suggestion: add a t-7 contract row that every address `parseReportAddress` accepts matches `REPORT_ADDRESS_SHAPE`, and have the hygiene spec import that constant or assert equality with it.

- [test-contract / c-7] No contract pins the envelope and item header keys. c-7 says a report's keys "at every level" are exactly the allowlist, but `REPORT_KEYS` covers the event only. t-13 checks the item length and the event, and t-33 checks event key paths. An extra envelope header key would pass everything.
  Suggestion: add a t-13 row with the exact key sets of both header lines.

- [wave-order] t-30 (wave 6) depends only on t-29, but does not need its output. It needs the `/settings` page from t-28 (wave 4). It shares no file with t-29, and its suites run on a server with no bridge, where t-29's card never shows.
  Suggestion: depend on t-28 and move to wave 5, or state why the link must wait for the card.

- [granularity] t-22 (5 files) spans a browser module, a Kit client hook and a server endpoint, each with its own contracts. t-28 also has 5 files (server action, page, two specs, CSRF list).
  Suggestion: consider splitting t-22 into endpoint and page side. t-28 is coherent as it is. The 6- and 12-file tasks (t-11, t-15, t-19, t-30) each give a reason that holds up.

- [prose-gates / unowned step] The version bump (0.2.2.0, package.json 0.2.2) "before t-1's code" appears only in the header comment. No task lists `package.json` or the state file, so an executor working task by task can miss it.
  Suggestion: make it part of t-1, or a precondition on t-1.

## NOTE
- [coverage] Every criterion c-1 to c-15 appears in at least one task's `covers`. c-15 is covered only by the manual t-38. t-2 claims c-1, c-2 and c-4 but only opens a PR and tests none of them, so ignore it when judging coverage.
- [locked-decisions] No direct conflict with a locked decision found. t-12's `infer_ip: 'never'`, t-7's refusal to fall back to the baked address, and t-18 keeping the name out of SIGNING_SECRETS all follow the decisions.
- [rules] No forbidden action found. The runtime is native pnpm, fixtures stay local (r-01), and t-38 keeps the address out of argv and output (r-03). There is no global dross rules.toml.
- [locked-decisions] server_limits has no task. It appears in the header and in t-38's prose only, and the locked deadline is the v0.2 release, so it also needs a home in 10-release-v0-2.
- [edge-case] t-5 accepts that a withdrawal whose write and delete both fail comes back as "yes" at the next launch. The contract says so ("where deletion works") and Settings shows the failed-save text. It is a small known hole in c-1.
- [manual-check] t-38 sends one main-process error. No failed-check report (kind, stage, shop, ASIN) is ever seen on the real server, though those fields are the ones the consent text singles out.
- [risk] t-34 has two files but carries every source, both dialogs, quit and eight contract rows in one commit. The plan limits this by proving the composition first in t-33.
- [spec hygiene] spec.toml starts with a stray top-level `new = [...]` key above `[phase]`, as phase 06's did. It looks like tooling residue.
- [strength] Nothing can send until the end. The bridge has no publisher before t-34, and consent, limits and the allowlist are proved against a fake server that counts TCP connections, not requests. "Opens no connection" is therefore a real assertion.
- [strength] The blast radius of t-19 is measured, not guessed. A trial compile with a required `stage` named only spec files that t-19 lists, plus the production files t-11 and t-16 cover.
- [strength] No two tasks in the same wave share a file, and nearly all contracts name the spec and the behaviour that breaks.

## Summary
The structure and consent safety are strong, but fix three things first: t-24 misses the second insert site, c-5 is not met for short links that resolve, and t-38's gates are only prose. The two frame problems (t-4 and `pageOrigin`) deserve the same attention, because they would strip real reports of their locations without failing a test.
