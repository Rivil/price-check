# Plan Review — 10-release-v0-2

Reviewed: 2026-12-24
Plan: 20 tasks across 4 waves

## BLOCKING
(none)

## FLAG
- [coverage] t-15 delivers less than c-7 says. c-7 refuses "in jobs that read secrets, shell expansions beyond reading a variable". t-15 applies that only to signing jobs and to steps given a secret. release.yml's `build-macos`, `build-windows` and `build-linux` read `PRICE_CHECK_REPORT_ADDRESS`, and their other steps stay unchecked (build-macos's pack step uses `$(shasum …)`). The panel synthesis explains why (the literal rule would refuse the shipped release.yml), but neither the plan nor the spec records the narrowing, so verify will either fail c-7 or pass it on a reading nobody approved.
  Suggestion: get Michal's agreement and reword c-7 to match, or state the narrowing in t-15 as an agreed exception.
- [test contract] t-15's "reading a variable only" rows leave out `$(cmd)` and backticks, the most direct expansion beyond reading a variable. `shellCommands` already refuses them, but only in signing jobs; repo-settings' token step would be newly covered with no row proving it.
  Suggestion: add both forms to the row list, for a signing run and for another job's step given a secret.
- [test contract] t-15 doesn't define "given a secret". release.yml's publish step has `GH_TOKEN: ${{ github.token }}` and runs `${flags[@]+"${flags[@]}"}`. If `github.token` counts, the shipped workflow gets a violation; if not, that is an exemption that should be deliberate.
  Suggestion: say which it is, and pin it with a test row.
- [wave order] t-1 says "Run this first in wave 1: the unit suite is red on this branch until it lands", but no wave-1 task depends on it. The claim holds: gitleaks-config.spec requires a tests.json row for every phase that has a spec.toml. Nothing but list order stops t-2 to t-13 from starting first, and none of them could then see a green full suite before committing.
  Suggestion: encode the order with `depends_on` or a precondition on the wave-1 tasks, or land t-1 before the wave opens.
- [preconditions] t-20's first precondition, `git status --porcelain | wc -l` with max 0, counts `.dross/`. plan.toml is tracked and holds task statuses, so uncommitted dross bookkeeping makes it refuse on a finished code tree. t-20's own staleness rule exempts `.dross/`; the gate doesn't.
  Suggestion: exclude it in the command, e.g. `git status --porcelain -- . ':!.dross' | wc -l`.
- [preconditions] t-20's second precondition, `gh pr checks`, reads the PR's pushed head, not the local HEAD. With unpushed commits it passes on an older commit's green run, and the security audit then runs on code CI never saw.
  Suggestion: add a precondition that the PR's `headRefOid` equals `git rev-parse HEAD`.
- [granularity] t-16 is several tasks in one: it moves recordCheck to a new module, wires addWatch to the registry, adds three outcomes at the limit, records late results and changes AddResult. It has 13 contract entries, many of them races, in the riskiest code of the phase.
  Suggestion: split candidate. The recordCheck move stands alone, and "answer at the limit" separates from "record the late result".
- [test contract] t-16's 'late result' covers the watch row, the alert hook and the captcha wait, but not the error report. Today every settled add calls `reportCheckSettled` (watches.ts, `settleAdd`). A late path that only calls recordCheck would drop reports for late blocked, parse_failed and fetch_failed checks, and no listed test would fail.
  Suggestion: extend 'late result' to require exactly one report, under the saved watch's id, and say what a refused short link's late failure reports.
- [files] t-16 moves recordCheck out of checks.ts, but checks.spec.ts uses `recordCheck` and isn't in the task's files.
  Suggestion: say that checks.ts re-exports it, or add checks.spec.ts to the files.
- [test contract] t-6 adds an on-demand trigger "for release day", but no contract entry covers it: the workflow-reader entry checks only pull_request paths. GitHub also offers a manual run only once the workflow file with that trigger is on the default branch, so it can't serve an audit before this work reaches main.
  Suggestion: add the trigger to the contract, and have t-13's release-day row name a command that works before the merge to main (the two `pnpm audit` calls plus audit-shipped.ts).
- [granularity] t-17 touches 8 files and t-6 touches 5. Both descriptions admit it and give a reason. t-6 holds together. t-17 mixes high fixes that must land with medium triage that may run long, so one stuck medium holds back every high fix.
  Suggestion: consider separating the high/critical bumps from the medium records.

## NOTE
- [spec hygiene] spec.toml's first line is a stray `new = ["check-record.ts"]`, above `[phase]`. It is committed and `dross validate` accepts it, but it reads like a planning fragment that landed in the wrong file.
- [scope] After a clock change, "Check now" still answers "Checked less than 15 minutes ago" for a future-dated watch, because checkNow has its own cooldown test (checks.ts, `claimable`) that t-3 leaves alone. The next scheduler round clears it, so c-2 is still met.
- [expected red] Once t-6 lands, the audit check on the draft PR is likely to stay red until t-17 finishes. That is the intended order; don't read it as a regression in the tasks between.
- [preconditions] This machine has not trusted the phase's preconditions, so `dross task check` refuses t-17 and t-20. Michal has to run `dross trust --preconditions 10-release-v0-2` in his own terminal before t-17. The commands were read for this review, not run.
- [checked] pnpm 10.33.4 does read `minimum-release-age` and its exclude list from `signing/.npmrc` with `--ignore-workspace`, so t-5's split across two files is sound.
- [strength] Most contracts name the setup, the break and the failing test. t-5's control run ('the test can fail') and t-2's 'off stays off' byte comparison guard against tests that pass for the wrong reason.
- [strength] The build traps were found before execution: `smartUnpack: false`, migrations readable from the archive (t-10) before drizzle/ is packed (t-14), and the circular import between checks.ts and watches.ts.
- [strength] t-13 puts the locked release_gate and bad_update decisions into an ordered checklist with a test on the order, and adds a kept copy of the v0.1.5 data and a rollback rehearsal.

## Summary
Every criterion is claimed, no locked decision or rule is broken, and the plan can proceed; first settle t-15's narrowing of c-7 and t-20's two preconditions, then consider splitting t-16.
