# Synthesis: 10-release-v0-2

Drafts judged: risk (19 tasks, 4 waves), mvp (11 tasks, 3 waves), verification (19 tasks, 5 waves). Conflicting claims were checked in the source. No audit was rerun.

## Scores

| Dimension | risk | mvp | verification |
|---|---|---|---|
| Criteria coverage | 12/12. The only draft that also checks finished lockfiles for young versions (c-5). | 12/12 on paper. c-7 is narrowed to the signing job, which leaves out the build and repo-settings jobs that also read secrets. | 12/12. Clearest split of which secret-reading jobs get which rule. |
| Test-contract specificity | Very good: races, late results, lost entries. The expansion rule doesn't say how the build jobs' `$(…)` passes. | Good and named. Misses the running-check case after a clock change, and `smartUnpack`. | Best: each contract gives the setup, the break and the test. The 7-day rule is proved by behaviour, not by reading a setting. |
| Granularity | Good. Two tasks over the file limit (t-6 has 6 files, t-15 has 7), both explained. | Weak. Tasks of 7, 9 and 9 files, and the whole add flow in one task. | Good. One task over the limit, explained. |
| Wave correctness | Best: every dependency is a real output or a shared file. No task opens the draft PR its CI contracts need. | Mostly right. Very wide wave 1, but t-10 doesn't wait for t-1 although both edit `package.json`. | Weakest: one small task is all of wave 1, and 12 tasks wait for it without using its output. |

Skeleton: **verification**, because its contracts are the sharpest and it caught two build traps (a circular import, `smartUnpack`). Its waves are replaced with risk's shape.

Checked in the source:
- electron-builder unpacks a native module's whole folder unless `asar.smartUnpack` is false (`app-builder-lib`, `unpackDetector.js`). mvp's t-4 lacks this and would fail its own check.
- `scripts/workflow-reader.spec.ts` pins `audit.yml`'s exact path list, so it must change with the workflow. Only mvp listed it.
- `checks.ts` imports `watches.ts`, so `watches.ts` can't import `recordCheck` back without a circular import. Only verification dealt with this.
- `build-windows` and `build-linux` read the report address and use `$(…)` in other steps. An expansion rule over every step of every secret-reading job would refuse the shipped `release.yml`.
- `docs/` doesn't exist yet. t-13 creates it. Every other path below exists or is marked new.

## Merged plan

For every task: new tests are seen red on the old code, then green. `pnpm test:unit --run`, `pnpm lint` and `pnpm check` are seen green before the commit. Desktop and packaged suites run only on GitHub CI.

Run t-1 first inside wave 1: the unit suite is red on this branch until it lands.

```
Phase 10-release-v0-2 — 20 tasks across 4 waves

Wave 1
  t-1  Set 0.2.5, allowlist phase, open PR   [verification+risk+mvp]
       files:       .gitleaks.toml, package.json, scripts/release-tag.spec.ts
       depends_on:  -
       covers:      c-10
       description: Add the anchored 10-release-v0-2 tests.json row. Set package.json to 0.2.5 if the phase start has
                    not. Push and open a DRAFT PR into milestone/v0.2, which gives the other tasks their CI evidence.
       contract:
         - if the row is missing, unanchored or misspelt, gitleaks-config.spec 'every phase allowlisted' fails
         - if package.json's version is below 0.2.5, or checkReleaseTag refuses that version's own v and -rc.1 tags,
           the new release-tag.spec case fails
         - if the PR has the wrong base, `gh pr checks` lists no ci.yml job and the task is not done

  t-2  Repoint a stale Linux login entry   [verification+risk]
       files:       src/desktop/login-item.ts, src/desktop/login-item.spec.ts, e2e/packaged/update.packaged.ts
       depends_on:  -
       covers:      c-1
       description: In ensureRegisteredOnce's "already registered" branch, on packaged Linux with APPIMAGE set: if the
                    entry exists, is enabled, and its Exec file is gone, replace only the Exec line (temp file, then
                    rename). Never create an entry. Never throw.
       contract:
         - an enabled entry names the deleted 0.1.5 file and APPIMAGE is the 0.2.5 file: if Exec does not name the new
           file with --login-launch, 'renamed by an update' fails; old and new paths with a space, %, " and $ included
         - marker present and the entry missing, Hidden=true or X-GNOME-Autostart-enabled=false: if a launch creates the
           file or changes a byte, 'off stays off' fails, one case each
         - if any other line changes (a user's own delay key), 'only Exec changes' fails
         - if the old file still exists and the entry is rewritten, 'a second copy does not take over' fails
         - an unreadable entry, an Exec it can't parse, a read-only folder or a failed rename: if launch throws or
           leaves a cut-off file, 'repoint never stops startup' fails
         - macOS, Windows, unpackaged, or no APPIMAGE: if any file or Electron call is touched, 'Linux AppImage only' fails
         - Linux CI: a stale entry is written before the updated AppImage starts; if it does not name the running file
           afterwards, update.packaged 'login entry follows the update' fails

  t-3  Treat a future last check as due   [risk+verification]
       files:       src/lib/server/checks.ts, src/lib/server/checks.spec.ts, src/lib/watch-view.ts,
                    src/lib/watch-view.spec.ts
       depends_on:  -
       covers:      c-2, c-12
       description: dueAt also matches a last_checked_at later than now, unless a check of that watch is running. The
                    claim already stamps the present time, which ends the catch-up. checkStatus shows such a watch as due
                    now, the same rule as the scheduler's. The existing 'future' test row is turned round.
       contract:
         - checked at 12:00, clock now 09:00: if dueWatches omits the watch or checkDue returns null, 'clock set back' fails
         - a last check exactly at now or 1 ms ago: if it is due, 'boundary' fails; 1 ms in the future must be due
         - three watches in the future, then a pass every 5 minutes: if any is checked twice before its catch-up time plus
           the interval, or not at that moment, 'one catch-up, then the interval' fails; one row where the catch-up
           succeeds, one where it fails
         - if a watch whose check is still running is listed or claimed, 'no second check beside a running one' fails
         - the three catch-ups go through a real createRateLimitedClient with a fake fetch and its own monotonic clock: if
           two requests start less than minGapMs apart, 'the catch-up keeps the gap' fails
         - while a captcha waits, if a future-dated watch reaches the shop, 'held after a clock change' fails
         - if checkStatus gives a nextDueAt after now, or 'overdue', for a future last check, watch-view.spec
           'clock set back' fails

  t-4  Build the first-check registry with a deadline   [verification+risk]
       files:       src/lib/server/first-check.ts (new), src/lib/server/first-check.spec.ts (new)
       depends_on:  -
       covers:      c-3, c-11
       description: One entry per database and key, in memory. A second caller for a key joins the first. A caller gets
                    the outcome, or 'late' at ADD_ANSWER_MS (50 s). An entry knows whether its check has started, so one
                    still queued can be dropped. No shop or database code here.
       contract:
         - if two joins of one key call the work twice, 'one check per key' fails; two keys, or two databases, must call
           it twice
         - work that never settles: if the caller has no answer at 50,000 ms of fake time, 'answers at the limit' fails
         - if a caller joining at 40 s waits past the first caller's limit, 'joining does not restart the clock' fails
         - if work given up while queued runs when its turn comes, 'dropped before it starts' fails; if running work is
           reported as dropped, 'running is not dropped' fails
         - if a rejected or settled entry stays in the map, 'the key is free again' fails; a rejection after the limit must
           not be unhandled
         - if a timer is left after an early answer, 'no timer left' fails

  t-5  Commit the 7-day package age   [verification+risk+mvp]
       files:       pnpm-workspace.yaml, signing/.npmrc (new), scripts/release-age.spec.ts (new)
       depends_on:  -
       covers:      c-5
       description: minimumReleaseAge 10080 in pnpm-workspace.yaml and minimum-release-age=10080 in signing/.npmrc, because
                    --ignore-workspace skips the first. Exceptions sit beside them, each with a reason comment. The lists
                    start empty.
       contract:
         - the spec runs the pinned pnpm with --lockfile-only in a temp folder holding copies of the committed settings,
           against a loopback registry with 1.0.0 (90 days old) and 1.1.0 (1 day old). Home and user config point at empty
           folders, so a developer's own setting can't make it pass
         - if ^1.0.0 resolves to 1.1.0, or an exact 1.1.0 is accepted, 'root waits 7 days' fails; the same with
           --dir signing --ignore-workspace in 'signing waits 7 days'
         - if a listed exception is refused, or an unlisted package let through, 'exceptions only' fails, in both trees
         - if a control run with no settings does not pick 1.1.0, 'the test can fail' fails
         - an exception with no reason comment fails 'every exception says why'

  t-6  Fail the audit on any high advisory   [verification+mvp]
       files:       scripts/audit-shipped.ts, scripts/audit-shipped.spec.ts, scripts/accepted-advisories.json (new),
                    .github/workflows/audit.yml, scripts/workflow-reader.spec.ts
       depends_on:  -
       covers:      c-4, c-5
       description: High, critical and unknown severities fail in both trees, build and test tools included. A moderate one
                    passes only with a record: tree, package, GHSA id, reason, date. audit.yml also runs on signing/** and
                    pnpm-workspace.yaml, and on demand for release day. Read the CI hardening reference first and check
                    audit.yml against it. workflow-reader.spec pins the old path list. Five files: one gate and its trigger.
       contract:
         - a high advisory reached only through a test tool: if exit is 0, 'dev tools count' fails (0 today); the same for
           critical and an unknown severity
         - a moderate with no record, a record for the other tree or package, or an empty reason: if exit is 0, 'open
           mediums need a reason' fails
         - if a high one is let through because it has a record, 'a record never covers a high' fails
         - if a record whose advisory is gone fails the run, or is not printed as stale, 'stale record' fails
         - a missing or malformed record file: if exit is 0, 'fails closed' fails
         - if audit.yml's pull_request paths lack pnpm-lock.yaml, package.json, signing/** or pnpm-workspace.yaml,
           workflow-reader.spec 'reads the real ci.yml and audit.yml' fails

  t-7  Give mail servers a fixed name   [verification+risk+mvp]
       files:       src/lib/server/alerts/smtp.ts, src/lib/server/alerts/smtp.spec.ts,
                    src/lib/server/testing/smtp-server.ts
       depends_on:  -
       covers:      c-6 (a)
       description: Pass one exported constant, '[127.0.0.1]', as SMTPConnection's `name`. The fake server records the name
                    each session gave.
       contract:
         - os.hostname() stubbed to 'some-laptop.example': if the greeting name is not the constant, 'fixed client name'
           fails, over STARTTLS (after the upgrade too) and implicit TLS
         - if the stubbed name is anywhere in the raw message, Message-ID included, 'no computer name in the mail' fails

  t-8  Drop risky variables, keep the tray   [verification]
       files:       src/desktop/server-env.ts, src/desktop/server-env.spec.ts, src/desktop/tray.ts,
                    src/desktop/tray.spec.ts
       depends_on:  -
       covers:      c-6 (b), c-6 (e)
       description: DROPPED gains NODE_TLS_REJECT_UNAUTHORIZED, NODE_EXTRA_CA_CERTS, SSL_CERT_FILE, SSL_CERT_DIR and
                    BODY_SIZE_LIMIT; check adapter-node's own variable list first. The tray reads a throwing isEnabled as
                    unchecked and logs it.
       contract:
         - one row per variable, in upper and mixed case: if serverEnv's result holds it, 'TLS and body size never pass' fails
         - if PATH, SCHEDULER_DISABLED or CHECK_INTERVAL_HOURS is lost, the pass-through test fails
         - isEnabled throws EACCES: if createTray throws, sets no menu, or lacks Open or Quit, 'unreadable login entry'
           fails (it throws today)
         - the same after a click on Start at login and after setUpdateReady(true): if either throws, that test fails
         - once isEnabled reads again, if a rebuild still shows unchecked, 'recovers' fails

  t-9  Make the data folder private   [verification]
       files:       src/desktop/private-dir.ts (new), src/desktop/private-dir.spec.ts (new), src/desktop/lifecycle.ts,
                    src/desktop/lifecycle.spec.ts
       depends_on:  -
       covers:      c-6 (d)
       description: On macOS and Linux, create userData with mode 0700, or chmod an existing one, which is what every v0.1.5
                    user has. runDesktop does it after it holds the single-instance lock and before loadKey. A failure is
                    logged without the path, and startup goes on.
       contract:
         - a new folder under umask 022, and an existing 0755 folder with files: if the mode is not 0700 after the call,
           'only the user' fails; the files must be unchanged (skipped on Windows runners)
         - if win32 changes any mode, 'Windows untouched' fails
         - if loadKey runs before the folder is private, lifecycle.spec 'private before the key' fails
         - if a second instance touches the folder, or a refused chmod stops startup, lifecycle.spec fails

  t-10 Read migrations from inside the archive   [verification+risk]
       files:       src/lib/server/db/migrate.ts, src/lib/server/db/migrate.spec.ts, src/desktop/app-paths.ts,
                    src/desktop/app-paths.spec.ts
       depends_on:  -
       covers:      c-6 (c)
       description: From a cwd ending in app.asar.unpacked, migrationsFolder names the sibling app.asar/drizzle, which
                    Electron can read. Any other cwd is unchanged, and the server's cwd stays. Works with today's package
                    too, so it lands before t-14. app-paths.ts changes in comments only.
       contract:
         - cwd '<res>/app.asar.unpacked', both separators: if the folder is not '<res>/app.asar/drizzle', 'packaged
           migrations' fails
         - cwd '/repo', '/x/app.asar.unpacked/y' or '/x/myapp.asar.unpacked': if it is remapped, 'other folders stay' fails
         - if app-paths.spec 'puts the packaged migrations' still names the unpacked folder, it fails
         - CI on all three OSes: packaged smoke 'empty' and 'persists' fail if the packaged app can't migrate

  t-11 Refuse odd line breaks and defaults.run   [verification+risk]
       files:       scripts/workflow-policy.ts, scripts/workflow-policy.spec.ts
       depends_on:  -
       covers:      c-7
       description: In every workflow, comments included: a lone CR, NEL, U+2028, U+2029, vertical tab or form feed is a
                    violation at its line. In every job, `defaults` and its `run` must be bare block keys holding a plain map.
       contract:
         - one row per character, in a comment, a key or value, and a run body, in a workflow with no secrets: if it passes
           or the line is wrong, 'unusual line breaks' fails; LF and CRLF files must pass
         - a flow map on defaults or on run, quoted keys, an anchor, an alias, a merge key, a tag or a '? run' key: if any
           passes, 'defaults.run in the plain form only' fails; each row in a job with secrets and one without
         - if the plain block form with shell: bash is refused, 'plain form' fails; if a shipped workflow gets a violation,
           'exits 0 on .github/workflows' fails

  t-12 Fix the README's Ubuntu and login steps   [verification+risk]
       files:       README.md, scripts/readme.spec.ts
       depends_on:  -
       covers:      c-8
       description: Order: a warning that the command changes the whole system, the until-restart command, how to undo it,
                    then the permanent setting with its own warning and undo. Say that with the first one, start at login
                    fails after a restart until it is run again. Add a short "Start at login" part. Drop the packaging line.
       contract:
         - if the first command in the 24.04 step is not `sysctl -w …=0`, or the /etc/sysctl.d command comes before it,
           'temporary fix first' fails
         - if either command has no whole-system warning before it, 'warned before' fails
         - if the undo steps (`sysctl -w …=1`, removing the same /etc/sysctl.d file) are missing or name another file, 'how
           to undo' fails
         - if the restart and start-at-login note is missing, or no part says it is on by default and how to turn it off,
           'start at login' fails
         - if /packaging is in progress/i matches, 'no stale packaging note' fails; 'keeps the sandbox' stays green

  t-13 Write the v0.2.5 release checklist   [verification+risk+mvp]
       files:       docs/release-checklist-v0.2.5.md (new), scripts/release-checklist.spec.ts (new)
       depends_on:  -
       covers:      c-10, c-4
       description: Ordered tables with Who, Computer (real or virtual), Result and Date: before the tags, on the test
                    release, on v0.2.5. Holds the locked release_gate and bad_update steps, a fresh package audit on release
                    day, a kept copy of the v0.1.5 data (or a VM snapshot) before the rc touches it, and a rollback
                    rehearsal on the rc. A real captcha can't be forced, so that row may say "not seen yet" and stay open.
                    No server names, addresses or tokens.
       contract:
         - if any of these is missing, 'every check has a row' fails, naming it: self-update from an installed v0.1.5 on
           macOS, Windows and Linux, each naming watches, price history and settings; a real captcha; checks resuming after
           a solve; error-report server limits; the report address in no log or file; a green repo-settings run on main; the
           release-day package audit
         - if the rc.1 hand install over v0.1.5 has no row per OS naming surviving data, a price check and a notification,
           'release gate' fails
         - if a row lacks a Result, Date or Computer cell, or has a result without a date, 'fillable' fails; blank cells pass
         - if the rc rows, the kept v0.1.5 data or the rollback rehearsal come after "tag v0.2.5", 'order' fails
         - if the failed-update step does not say to turn the release into a draft at once and ship v0.2.6, 'bad update' fails
         - if an address step prints a match instead of counting matches, 'never shows the address' fails
         - if the page names a host other than github.com, 'no private details' fails

Wave 2
  t-14 Unpack only native binaries   [verification+risk]
       files:       scripts/package-desktop.ts, scripts/package-desktop.spec.ts, scripts/verify-packaged.ts,
                    scripts/verify-packaged.spec.ts
       depends_on:  t-10
       covers:      c-6 (c)
       description: ASAR_UNPACK becomes the four @libsql platform packages' *.node files, and asar gets smartUnpack: false.
                    libsql's JavaScript and drizzle/ stay in the archive. The verifier refuses any other unpacked file and
                    wants both inside the archive.
       contract:
         - if the config unpacks libsql/index.js, a @libsql package.json or any drizzle file, or leaves one of the four
           index.node files packed, package-desktop.spec 'native binaries only' fails; the same if smartUnpack is not false
         - an unpacked .js, .json or .sql, or a build with no drizzle/meta/_journal.json in the archive: if verifyAppFiles
           returns no violation, verify-packaged.spec 'nothing but binaries outside' fails
         - CI on all three OSes: `verify-packaged.ts layout` fails on a stray unpacked file; packaged smoke 'libsql outside
           asar' and 'persists' fail if the binary can't load or the database can't migrate. If Electron can't read the
           migrations there, stop and ask Michal, since that changes c-6

  t-15 Tighten jobs that read secrets   [verification+risk]
       files:       scripts/workflow-policy.ts, scripts/workflow-policy.spec.ts
       depends_on:  t-11 (same two files)
       covers:      c-7
       description: Any job that reads a secret: no container:, services: or working-directory:, inherited workflow defaults
                    included. In signing jobs' runs, and in any other step given a secret, only $NAME, ${NAME}, $1 and $#
                    expand. In signing jobs, tar -x must name -C dist-packaged. Constants hold the allowed places.
       contract:
         - ${X:-y}, ${X:=y}, ${X@P}, ${!X}, ${X/a/b}, ${X[0]}, ${#X}, $((1)) and $[1], one row each, quoted and unquoted: if
           any passes in a signing run, or in another job's step that is given a secret, 'reading a variable only' fails;
           $NAME, "${NAME}", "$1" and "$#" must pass
         - container: and services:, in block, flow and quoted-key form, in a signing job, a build job and repo-settings: if
           any passes, 'no container or services' fails
         - working-directory on a step, in job defaults.run and in workflow defaults.run: if any passes, 'working directory'
           fails
         - tar -xf with no -C, or with -C ., scripts, signing, .., dist-packaged/../scripts or $RUNNER_TEMP: if any passes,
           'unpack target' fails; -C dist-packaged must pass
         - if the same lines in a job with no secret are refused, 'secret jobs only' fails; if a shipped workflow gets a
           violation, 'exits 0 on .github/workflows' fails

  t-16 Answer every add within the limit   [verification+risk+mvp]
       files:       src/lib/server/check-record.ts (new), src/lib/server/checks.ts, src/lib/server/watches.ts,
                    src/lib/server/watches.spec.ts
       depends_on:  t-3 (same file), t-4
       covers:      c-3, c-11
       description: addWatch goes through the registry, keyed by product, or by the link when it is short. At the limit:
                    - full link, still queued: saved unchecked, its queued turn dropped; the scheduler checks it.
                    - full link, already running: saved claimed (last_checked_at and check_started_at set), and the late
                      result is recorded on it.
                    - short link: refused with "try again"; a late result keeps no watch.
                    AddResult says why a saved watch is unchecked ('captcha' or 'queue'). recordCheck moves unchanged to
                    check-record.ts, so watches.ts can use it without a circular import.
       contract:
         - the lane held by a check that never ends, a full link added: if there is no answer at 60 s of fake time, or no
           single watch with a null last check, 'saved at the limit' fails; also with 20 adds queued, and outside the
           desktop app
         - the same with a short link: if it is saved, or the message does not ask to try again, 'short link at the limit' fails
         - lane released afterwards, then a scheduler pass: if the product is checked other than exactly once, 'one first
           check' fails
         - limit reached while the check runs: if dueWatches lists the row or Check now makes a request, 'saved while
           running' fails
         - that check then ends with a price, with not_found and with blocked: if the result is not on the watch exactly
           once, or a price skips the alert hook, 'late result' fails, one row each; blocked must also start the captcha wait
         - the result lands while the limit's save is still being written: if there are two rows or a lost result, 'result
           during the save' fails
         - a short link's check ending after the limit: if it creates a watch, 'the refusal stands' fails
         - the same product added twice at once (two URL forms), and again after it was saved unchecked: if there are two
           rows or two checks, or the second is not "already on your watchlist" with the first one's id, 'same product
           twice' fails
         - if a short link stored the product first and the queued full link still requests it, 'already kept' fails
         - two adds, the first check refused as not_found: if the second gets another answer or makes a request, 'joined
           refusal' fails
         - the watch stored but the alert hook never ending: if the add is unanswered at 60 s or reads as queued, 'a slow
           alert' fails
         - the watch deleted, or the database closed, before the late result: if a rejection is unhandled or the lane stays
           locked, 'deleted meanwhile' fails
         - the existing addWatch tests stay unchanged and green

  t-17 Update packages past open advisories   [verification+risk+mvp]
       files:       package.json, pnpm-workspace.yaml, pnpm-lock.yaml, signing/package.json, signing/pnpm-lock.yaml,
                    scripts/lockfile.spec.ts, scripts/accepted-advisories.json, ARCHITECTURE.md
       depends_on:  t-1 (package.json), t-5, t-6
       covers:      c-4
       description: Audit both trees. Update parents first, then override, until no high or critical is left. Then the
                    mediums: record each one that can't move, with a reason. The drafts named vite, domutils, esbuild,
                    minimatch, qs, semver and postcss-selector-parser; go by the fresh output. A fix younger than 7 days needs
                    an exception-list entry. A high one with no fix stops the task and goes to Michal. The only task that
                    writes lockfiles. ARCHITECTURE.md's audit paragraph follows t-6's rule. Over the file limit, but one layer.
       preconditions:
         - { run = "pnpm audit --json | node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>process.exit(JSON.parse(s).metadata?0:1))'" }
           (the advisory service answers)
       contract:
         - if scripts/audit-shipped.ts on fresh output of both trees exits 1, the task is not done; it is run and seen at 0
         - for each package moved, if either lockfile resolves a copy below the fixed version, lockfile.spec 'advisory
           floors' fails, naming tree and package
         - if signing's pins drift from the root's, lockfile.spec 'pin the same versions' fails
         - if a frozen install fails in either tree, or `pnpm db:generate` reports a change or crashes, the task is not done
         - if a bump breaks packaging, the PR's package and verify steps fail on that OS

  t-18 Check lockfile changes for young versions   [risk]
       files:       scripts/release-age.ts (new), scripts/release-age.spec.ts, .github/workflows/audit.yml
       depends_on:  t-5, t-6 (shared files)
       covers:      c-5
       description: On a pull request, compare both lockfiles with the base and ask the npm registry when each added
                    name@version was published. Fail if one is under 7 days old and not on the exception list. Node built-ins
                    only, no install. The checkout step fetches the base.
       contract:
         - an added version published 6 d 23 h ago passes, or one 7 d 1 h ago fails: release-age.spec fails (registry stubbed)
         - if a listed exception fails, or excuses another version when it names one, release-age.spec fails
         - an unreadable registry answer, a missing date or an unreadable lockfile: if it passes, 'fails closed' fails
         - a young version added only to signing/pnpm-lock.yaml: if it passes, release-age.spec fails
         - if scoped names or peer suffixes, @a/b@1.0.0(c@2.0.0), are misread, release-age.spec fails
         - if audit.yml doesn't run it on pull requests, or runs an install, release-age.spec fails

Wave 3
  t-19 Say what happened to a queued add   [verification+risk]
       files:       src/routes/+page.server.ts, src/routes/page.server.spec.ts, src/routes/page.svelte.spec.ts
       depends_on:  t-16
       covers:      c-3
       description: The form's message follows AddResult's reason, not a null last check, which now has two causes. The
                    captcha text stays. The queue one says the watch is saved and will be checked when its turn comes.
       contract:
         - a queued add: if the message mentions a captcha, does not say it is saved and will be checked when its turn comes,
           or comes back as `added` (also when its check is already running), page.server.spec 'queued add' fails
         - if the captcha text changes, the existing 'held add' test fails
         - a short link at the limit: if the answer is not a 400 on the url field that keeps the typed link and target,
           'short link asks again' fails
         - if the page shows no role=status with the saved text, page.svelte.spec fails

Wave 4
  t-20 Run the release checks and fresh audit   [verification+risk+mvp]
       files:       docs/release-checklist-v0.2.5.md, scripts/accepted-advisories.json
       depends_on:  t-2, t-7, t-8, t-9, t-12, t-13, t-14, t-15, t-17, t-18, t-19
       covers:      c-9, c-4
       description: On the finished code: wait for green CI, rerun both package audits, then run /dross-secure. The
                    coordinator runs it, because the audit starts its own agents. Record only the date, the commit and the
                    count of new findings; the report stays in its gitignored folder. A new medium or higher finding becomes
                    its own task, and this one runs again after the fix.
       preconditions:
         - { run = "git status --porcelain | wc -l", max = 0 }
         - { run = "gh pr checks --json bucket --jq '[.[] | select(.bucket != \"pass\")] | length'", max = 0 }
       contract:
         - if the report has a medium, high or critical finding that is not a risk Michal already accepted, c-9 is not met and
           the task stays open
         - if anything but .dross/, the checklist or the advisory records changed after the audited commit, the audit is stale
           and runs again
         - if audit-shipped.ts exits 1 on that day's output, c-4 is not met, even though t-17 passed earlier
         - if any audit output is tracked, repo-hygiene.spec 'nothing under .dross/security/ is tracked' fails
         - if the recorded line carries any finding detail, the review of this diff refuses it
```

### Coverage

| Criterion | Tasks |
|---|---|
| c-1 | t-2 |
| c-2 | t-3 |
| c-3 | t-4, t-16, t-19 |
| c-4 | t-6, t-17, t-20, and t-13's release-day row |
| c-5 | t-5, t-6, t-18 |
| c-6 | (a) t-7, (b) t-8, (c) t-10 and t-14, (d) t-9, (e) t-8 |
| c-7 | t-11, t-15 |
| c-8 | t-12 |
| c-9 | t-20 |
| c-10 | t-13, with t-1 for the version |
| c-11 | t-4, t-16 |
| c-12 | t-3 |

All three drafts agree that work after the merge (tags, hand installs, self-update checks) is checklist rows, not plan tasks. Tasks for it could not finish before the phase ships.

## Disagreements

**1. What "the report address absent from every build log and file" means (c-10)**
- risk and verification: the app must contain the address to send reports, so the wording can't be met literally. Both want Michal to confirm a narrower reading. mvp copies the wording without noticing.
- Default: every log, and every file except the app's own main bundle. **Michal should confirm.**
- Why it matters: read literally, this row fails on every release build.

**2. Rehearsing the rollback before v0.2.5**
- risk: turn the rc release back into a draft once, because the repo uses immutable releases and nobody has checked that GitHub allows this on one. mvp and verification write down the bad-update step but don't test it.
- Default: rehearse it, as a checklist row before the v0.2.5 tag. If GitHub refuses, stop and ask Michal.
- Why it matters: the locked bad_update decision depends on it. Finding out during a bad release is too late.

**3. A full link still queued at the deadline (c-3, c-11)**
- risk: it keeps its place in the queue and claims the saved watch when its turn comes. mvp and verification: its turn is dropped and the scheduler checks the watch.
- Default: drop it. Only one thing can then make the first check.
- Why it matters: dropping is simpler, but the first price can come later. The next pass is up to 5 minutes away, and a pass already running works from an old list, so the watch waits for that pass to end.

**4. Which jobs count as "jobs that read secrets" (c-7)**
- mvp: only the jobs the checker already treats as secret-bearing, in practice the signing job. risk: every job that reads a secret, without saying how the build jobs' `$(…)` would pass. verification: container, services and working-directory rules for every such job; the expansion rule for signing jobs and steps given a secret; the unpack rule for signing jobs.
- They also differ on job-level `defaults.run`: every job (risk, verification) or only secret-bearing ones (mvp). And on allowed folders: risk and mvp also allow `signing` as a working directory and a named folder under `$RUNNER_TEMP` for unpacking; verification allows neither.
- Default: verification's split, `defaults.run` in every job, and the stricter folders, which the shipped workflows already meet.
- Why it matters: too narrow leaves part of c-7 unmet. Too wide refuses the shipped release workflow.

**5. A separate check of lockfile changes (c-5)**
- risk: needed, because the pnpm setting acts only when versions are picked, not on a finished lockfile. mvp and verification: the settings are enough.
- Default: keep it, as t-18.
- Why it matters: c-5 says packages "can't move" to a young version. The cost is a new script that asks the npm registry on each dependency PR. The audit job is not a required check, so a failure warns but doesn't block a merge. t-18 can be cut without touching another task except t-20's dependency list.

**6. When to repoint the login entry (c-1)**
- risk and verification: only when the file it names is gone, changing only the Exec line. mvp: whenever it differs from the running file.
- Default: only when the old file is gone.
- Why it matters: with mvp's rule, opening a second copy once takes over start at login. With the default, the entry stays on the old version if an update ever leaves the old file behind.

**7. The lasting fix for Ubuntu 24.04+ (c-8)**
- mvp: an AppArmor profile for this app only, and the permanent system-wide command goes. risk and verification: keep the permanent command second, with a warning and an undo, because nobody has tried a profile with a file name that changes on each update.
- Default: keep the permanent command. All three lead with the until-restart command.
- Why it matters: a per-app profile is safer for users, but an untested one could leave the app not starting.

**8. A check that is running when the clock goes back (c-12)**
- risk and verification: a watch whose check is running is not due. mvp: any future last check is due.
- Default: skip running checks.
- Why it matters: without it, a second check of the same watch can start beside the first. The cost is that if saving a result fails, the watch waits for the next launch to be settled.

**9. How to split the add flow (c-3, c-11)**
- mvp: one task for logic and form. risk: first the shared check, then the deadline, then the form. verification: a standalone registry with the deadline, then wiring it in, then the form.
- Default: verification's split.
- Why it matters: this is the hardest code in the phase. The registry can be tested with fake work alone, but c-11 is not delivered until t-16 lands. With risk's split it would land in wave 1.

**10. Where the data folder is made private (c-6 d)**
- risk: in main, before the report files are read. mvp: in the alerts-key loader, which already creates the folder. verification: in the startup sequence, after the single-instance lock and before the key.
- Default: verification's place.
- Why it matters: risk's place is earliest, but a second instance would touch the folder too. mvp's needs fewest files but hides a folder rule in the key code. The report files are only read before the default point, so nothing is written first.

**11. Proving the 7-day rule (c-5)**
- verification: run the pinned pnpm against a small local registry. risk and mvp: ask pnpm for the setting's value with an empty user config.
- Default: the local registry.
- Why it matters: it proves the behaviour, exceptions included. It is slower and has more to go wrong on three OSes. If it proves flaky in CI, the config check is the fallback.

**12. Whether t-1 gets a wave to itself**
- verification: yes, everything waits for it. mvp: same wave, but run first. risk: same wave, and it opens no PR.
- Default: same wave, run first, and it opens the draft PR. Only t-17 truly depends on it, because both edit `package.json`.
- Why it matters: if t-1 isn't run first, every other task meets a red unit suite and has no CI for its packaged checks.

**13. What a card shows after the clock goes back (c-2)**
- risk: fix it with the scheduler rule. verification: fix it later, with the form message. mvp: doesn't mention it.
- Default: with the scheduler rule, in t-3.
- Why it matters: otherwise the card promises a check hours away while the scheduler runs it within minutes.
