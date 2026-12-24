# Risk-lens draft: 10-release-v0-2

Each task starts from one way the release can go wrong and is the only owner of it.

Phase 10-release-v0-2 — 19 tasks across 4 waves

```
Wave 1
  t-1  Set version 0.2.5, allowlist phase 10
       risk:     the tag job refuses v0.2.5, and the unit suite is red from the first commit
       files:    package.json, .gitleaks.toml, scripts/release-tag.spec.ts
       covers:   c-10
       depends:  -
       desc:     package.json version 0.2.4 -> 0.2.5 (release-tag.ts compares it with the tag). Add the
                 exact ^\.dross/phases/10-release-v0-2/tests\.json$ row. The execute workflow bumps
                 STATE to 0.2.5.0; this task leaves that alone.
       contract: - gitleaks-config.spec 'every phase allowlisted' is red on this branch today (seen
                   2026-12-24); without the exact 10-release-v0-2 row it stays red
                 - package.json's real version is below 0.2.5, or checkReleaseTag refuses that
                   version's own v and -rc.1 tags -> release-tag.spec new case fails (0.2.4 today)
  t-2  Treat a future last check as due
       risk:     a clock set back freezes watches, or makes them checked over and over
       files:    src/lib/server/checks.ts, src/lib/server/checks.spec.ts, src/lib/watch-view.ts,
                 src/lib/watch-view.spec.ts
       covers:   c-2, c-12
       depends:  -
       desc:     dueAt gains "last_checked_at > now and check_started_at is null". checkDue uses the
                 same condition in its claim, which stamps now, so the catch-up ends itself.
                 checkStatus says such a watch is due now, as the scheduler does.
       contract: - a watch last checked at now+3h is missing from dueWatches(now) -> checks.spec
                   'clock set back: due on the next round' fails
                 - after one checkDue at now, the watch is due again at now, now+5min or
                   now+interval-1ms, or is not due at now+interval -> 'one catch-up' fails
                 - a watch at now+3h with check_started_at set (a Check now in flight when the clock
                   moved) is listed or claimed -> 'in flight is not due' fails
                 - two checkDue calls for one future-dated watch make more than one request -> fails
                 - three future-dated watches through a real createRateLimitedClient (fake fetch,
                   fake monotonic now), Date set back between them, start two requests less than
                   minGapMs apart -> 'the gap holds' fails
                 - last_checked_at exactly now counts as future -> boundary case fails
                 - checkStatus gives nextDueAt in the future, or 'overdue', for a future last check
                   -> watch-view.spec 'clock set back' fails
  t-3  Share one first check per product
       risk:     two adds of one product at once both ask Amazon
       files:    src/lib/server/first-check.ts (new), src/lib/server/first-check.spec.ts (new),
                 src/lib/server/watches.ts, src/lib/server/watches.spec.ts
       covers:   c-11
       depends:  -
       desc:     first-check.ts keeps the adds in progress per Db (a WeakMap, like captchaGate), keyed
                 by shop + product id, or by the link for a short link. A second add joins the first
                 instead of queueing. The key is taken before the first await and freed in a finally.
       contract: - two addWatch calls for one ASIN (one tracking URL, one canonical), the first
                   check held open: check is called twice -> watches.spec 'joins the queued first
                   check' fails. Today both queue
                 - after the first succeeds, the joiner gets anything but ALREADY_WATCHED with the
                   winner's id, or there are two rows -> fails
                 - the shared check is refused (not_found): the joiner gets no answer or another
                   message, or a row exists -> fails
                 - the shared check throws: the joiner hangs, or a third add still joins the dead
                   entry -> 'a failed add frees its product' fails
                 - two different ASINs share a check, or one Db's entry is seen from another Db
                   -> first-check.spec fails
                 - the same short link twice while queued calls check twice -> fails
                 - a short link and a full link to one product leave two rows -> fails
  t-4  Repair a renamed AppImage's login entry
       risk:     after its first update a Linux app never starts at login again; or a bad entry
                 stops the app from starting at all
       files:    src/desktop/login-item.ts, src/desktop/login-item.spec.ts, src/desktop/tray.ts,
                 src/desktop/tray.spec.ts
       covers:   c-1, c-6 (e)
       depends:  -
       desc:     On an "already registered" Linux launch with APPIMAGE set, if the entry exists, is
                 enabled and its Exec file is gone, replace only the Exec line (temp file + rename).
                 Never creates an entry, never throws. The tray builds its menu with the box unticked
                 when isEnabled throws, and logs it.
       contract: - marker present, enabled entry naming a deleted price-check-0.1.5 file, APPIMAGE
                   the 0.2.5 file: Exec is not quoteExecArg(new path) + --login-launch
                   -> login-item.spec 'follows a renamed AppImage' fails
                 - entry missing, Hidden=true or X-GNOME-Autostart-enabled=false: any file is
                   created or a byte changes -> 'never turns it on' fails (one case each)
                 - the old file still exists (a second copy is being run): the entry changes
                   -> 'another copy does not take over' fails
                 - APPIMAGE unset or unpackaged: the entry changes, or points into /tmp/.mount_
                   -> fails
                 - a user's extra line (X-GNOME-Autostart-Delay=30) is lost -> fails
                 - old paths with a space, %, " and $ are not read back as quoteExecArg wrote them
                   -> round-trip case fails
                 - an unreadable entry, or a failing rename, makes ensureRegisteredOnce throw or
                   leaves a cut-off file -> fails
                 - createTray throws when isEnabled throws, or the menu lacks Open or Quit
                   -> tray.spec 'an unreadable login entry still gives a tray' fails; it throws today
  t-5  Give mail servers a fixed name
       risk:     every alert email tells the mail server the computer's name
       files:    src/lib/server/alerts/smtp.ts, src/lib/server/alerts/smtp.spec.ts,
                 src/lib/server/testing/smtp-server.ts
       covers:   c-6 (a)
       depends:  -
       desc:     Pass name: '[127.0.0.1]' to SMTPConnection, which nodemailer itself uses for a
                 computer with no full domain name. The test server records the name it was greeted with.
       contract: - with os.hostname stubbed to 'sentinel-host.example', the greeting (STARTTLS and
                   465) is not '[127.0.0.1]' -> smtp.spec 'fixed client name' fails. The stub matters:
                   a CI host with no dot would pass on the old code
                 - 'sentinel-host' appears in the raw message, Message-ID included -> fails
  t-6  Shut the environment and data-folder leaks
       risk:     a shell variable weakens TLS or stops startup; other users read the app's data
       files:    src/desktop/server-env.ts, src/desktop/server-env.spec.ts,
                 src/desktop/user-data-dir.ts (new), src/desktop/user-data-dir.spec.ts (new),
                 src/desktop/main.ts, src/desktop/main.spec.ts
       covers:   c-6 (b), c-6 (d)
       depends:  -
       desc:     DROPPED gains NODE_TLS_REJECT_UNAUTHORIZED, NODE_EXTRA_CA_CERTS, SSL_CERT_FILE,
                 SSL_CERT_DIR and BODY_SIZE_LIMIT. main makes userData 0700 before any store reads
                 it, and repairs an existing folder, which is what every v0.1.5 user has. Not on Windows.
       contract: - serverEnv keeps any of the five, in upper or lower case, or drops PATH or
                   CHECK_INTERVAL_HOURS -> server-env.spec fails (one case per name)
                 - a new folder, or an existing 0755 one, is not 0700 after the call, or a file in
                   it is lost -> user-data-dir.spec fails (skipped on win32)
                 - chmod refused (EPERM) throws, or logs the path -> 'startup goes on' fails
                 - on win32 chmod is called -> fails
                 - main builds the consent, limits or log store before the call -> main.spec
                   order case fails
  t-7  Read migrations from inside the archive
       risk:     t-13 packs drizzle/ away and no installed app can open its database
       files:    src/lib/server/db/migrate.ts, src/lib/server/db/migrate.spec.ts,
                 src/desktop/app-paths.ts, src/desktop/app-paths.spec.ts
       covers:   c-6 (c)
       depends:  -
       desc:     migrationsFolder maps a cwd whose last segment is app.asar.unpacked to
                 app.asar/drizzle, which Electron's fs reads. The cwd itself stays: chdir into an
                 archive fails. Works before t-13 too, so this lands first. app-paths.ts: comment only.
       contract: - migrationsFolder('<res>/app.asar.unpacked') is not <res>/app.asar/drizzle, with
                   either separator -> migrate.spec 'migrationsFolder' fails
                 - a repo root, or a folder merely containing 'app.asar.unpacked' in the middle,
                   is remapped -> fails
                 - app-paths.spec 'puts the packaged migrations in...' still names the unpacked
                   folder -> fails (the old expectation is inverted)
                 - packaged smoke on the draft PR (CI, all three OSes) does not open a fresh
                   database -> red
  t-8  Commit the 7-day rule to both trees
       risk:     the rule works only on Michal's Mac, where the user config already sets it
       files:    pnpm-workspace.yaml, signing/.npmrc (new), .github/workflows/audit.yml,
                 scripts/release-age.spec.ts (new)
       covers:   c-5
       depends:  -
       desc:     minimumReleaseAge 10080 and an empty, commented minimumReleaseAgeExclude list in
                 pnpm-workspace.yaml; the same in signing/.npmrc, since --ignore-workspace skips the
                 first. audit.yml's paths gain signing/** and pnpm-workspace.yaml, plus
                 workflow_dispatch for release day. Read the CI hardening reference first.
       contract: - `pnpm config get minimum-release-age` with an empty user config is not 10080 at
                   the root, or in signing/ with --ignore-workspace -> release-age.spec fails. Without
                   the empty user config it would pass today on this Mac
                 - the two exception lists differ, or an entry has no reason comment -> fails
                 - audit.yml's pull_request paths lack pnpm-lock.yaml, package.json, signing/** or
                   pnpm-workspace.yaml -> fails
  t-9  Refuse odd line breaks and defaults.run
       risk:     the checker reads a workflow differently from GitHub
       files:    scripts/workflow-policy.ts, scripts/workflow-policy.spec.ts
       covers:   c-7
       depends:  -
       desc:     In every workflow, comments included, refuse a CR without LF, NEL, U+2028, U+2029,
                 VT and FF. In every job, defaults.run is allowed only as plain block keys.
       contract: - each of the six characters, in a key, a comment and a run body, gives no
                   violation with file and line -> workflow-policy.spec 'line breaks' fails
                 - a CRLF file is refused -> fails (Windows checkouts)
                 - job-level defaults.run as a flow map (on defaults or on run), quoted keys, an
                   anchor, an alias, a merge key or a '? run' key passes -> 'defaults.run' fails
                   (one case each, in a job with and one without secrets)
                 - the plain form, or any shipped workflow, is refused -> 'shipped workflows
                   clean' fails
  t-10 Rewrite the README's Ubuntu steps
       risk:     a reader weakens the whole system without knowing, or start at login fails
                 silently after a restart
       files:    README.md, scripts/readme.spec.ts
       covers:   c-8
       depends:  -
       desc:     Lead with the until-restart sysctl, with the warning before it and the undo after.
                 The permanent system-wide option comes second, with its own warning and undo. Say
                 that with the first one, start at login fails after a restart until it is run again.
                 Add a start-at-login part per OS. Drop "Electron packaging is in progress".
       contract: - in the Linux part, the first apparmor command writes under /etc, or no warning
                   comes before it -> readme.spec 'temporary first, warned' fails
                 - no '...userns=1' and no removal of 60-apparmor-userns.conf follows -> 'undo' fails
                 - the restart / start-at-login note is missing -> fails
                 - no start-at-login part naming where to turn it off, or /packaging is in progress/
                   survives -> fails
                 - --no-sandbox appears -> the existing 'keeps the sandbox' fails
  t-11 Fail the audit on any high advisory
       risk:     a high advisory in a build or test tool passes as a note
       files:    scripts/audit-shipped.ts, scripts/audit-shipped.spec.ts,
                 scripts/audit-accepted.ts (new)
       covers:   c-4
       depends:  -
       desc:     High, critical and unknown severities fail wherever they are. A moderate one fails
                 unless audit-accepted.ts lists its GHSA id and tree with a reason. High ones can't be
                 accepted there. Records that match nothing are noted.
       contract: - a high advisory reaching only vitest or drizzle-kit exits 0 -> audit-shipped.spec
                   fails (it exits 0 today)
                 - an unrecorded moderate exits 0, or a recorded one exits 1 -> fails
                 - a record for the root tree also covers signing -> fails
                 - a record with an empty reason, or naming a high advisory, is honoured -> fails
                 - empty, cut-off or error output exits 0 -> the existing cases fail

Wave 2
  t-12 Answer every add within 60 seconds
       risk:     the add form hangs until the connection drops; a late result is lost, doubled or
                 crashes the app
       files:    src/lib/server/first-check.ts, src/lib/server/first-check.spec.ts,
                 src/lib/server/watches.ts, src/lib/server/watches.spec.ts
       covers:   c-3, c-11
       depends:  t-3
       desc:     One 50 s deadline from the start of addWatch, leaving room for the write.
                 Full link, still queued: save it unchecked and keep its place; at its turn it claims
                 the row, and does nothing if another check already has. Full link, running: save it
                 already claimed; the result is recorded on it. Short link: ask to try again; a
                 queued check is dropped, a running one's result is not saved. AddResult says why a
                 saved watch is unchecked ('captcha' or 'queue').
       contract: - with the shop's lane held, an add is unanswered at 60 s (fake timers) -> 'always
                   answers' fails; also with 20 adds queued, and outside the desktop app
                 - the deadline passes while queued: no row, or last_checked_at not null, or the
                   check never runs once the lane frees -> fails
                 - a scheduler pass or Check now takes that row first, and the add's own turn still
                   makes a request -> 'one first check' fails
                 - the deadline passes mid-check: dueWatches lists the row, or Check now requests
                   -> fails
                 - the late success is not one price point plus one afterSuccess call, or a late
                   not_found deletes the watch instead of recording it -> fails
                 - the result lands while the deadline's save is still being written: two rows, or
                   a lost result -> 'result during the save' fails
                 - the watch is deleted, or the db closed, before the late result: an unhandled
                   rejection, or the lane stays locked -> fails
                 - a short link past the deadline leaves a row, now or later, or its queued check
                   still runs -> fails; a captcha it met must still start the wait
                 - adding the product again after the deadline requests, or is not ALREADY_WATCHED
                   -> fails
                 - a restart with the row mid-check does not settle it as unfinished -> fails
  t-13 Unpack only native binaries
       risk:     app code sits outside the checked archive, or the app can't load its database
       files:    scripts/package-desktop.ts, scripts/package-desktop.spec.ts,
                 scripts/verify-packaged.ts, scripts/verify-packaged.spec.ts
       covers:   c-6 (c)
       depends:  t-7
       desc:     ASAR_UNPACK becomes the four @libsql/<platform>/**/*.node patterns. asar gets
                 smartUnpack: false, or electron-builder unpacks whole packages by itself.
                 verify-packaged fails on any unpacked file that is not a .node, and wants libsql's JS
                 and drizzle/ inside the archive.
       contract: - asarUnpack matches libsql/index.js, a drizzle .sql or @libsql/*/package.json, or
                   misses one of the four index.node files -> package-desktop.spec fails
                 - smartUnpack is not false -> fails
                 - verifyAppFiles passes an unpacked .js, .json or .sql, or a build with no
                   drizzle/meta/_journal.json in the archive -> verify-packaged.spec fails
                 - CI's packaged smoke 'libsql outside asar', the Windows and Linux update test and
                   the macOS universal check are not seen green on the draft PR -> not done
  t-14 Tighten jobs that read secrets
       risk:     a signing-job line does more than the checker thinks
       files:    scripts/workflow-policy.ts, scripts/workflow-policy.spec.ts
       covers:   c-7
       depends:  t-9 (same file)
       desc:     In jobs that read secrets: only $NAME, ${NAME} and the $1, $#, $@ kind of
                 expansion; no container: or services:; no working-directory other than the checkout
                 or signing, inherited workflow defaults included; tar -C only into dist-packaged or
                 a folder under $RUNNER_TEMP.
       contract: - ${X:-y}, ${X:=y}, ${!X}, ${X@P}, ${X/a/b}, ${X[0]}, $((1)) or $[1], quoted or
                   not, passes -> 'expansions' fails (one case each)
                 - container: or services:, in block or flow form, passes -> fails
                 - working-directory on the step, the job's defaults or the workflow's defaults
                   passes with scripts, .., an absolute path or an expression -> fails
                 - tar -xf with -C scripts, -C signing, -C ../x, or no -C, passes -> fails
                 - the same lines in a job with no secrets are refused -> 'other jobs' fails
                 - release.yml's sign-macos is refused -> 'shipped workflows clean' fails
  t-15 Clear high advisories in both trees
       risk:     a forced version breaks migrations, packaging or signing, and shows only on tag day
       files:    package.json, pnpm-workspace.yaml, pnpm-lock.yaml, signing/package.json,
                 signing/pnpm-lock.yaml, scripts/lockfile.spec.ts, scripts/audit-accepted.ts
       covers:   c-4
       depends:  t-1, t-8, t-11
       desc:     Run the audit on both trees; update parents first, then override (known so far:
                 esbuild 0.18.20, minimatch 9.0.9 and 10.2.6, qs 6.15.1). Record each medium left,
                 with a reason. The only task that writes lockfiles. A fix younger than 7 days needs
                 an exception-list entry; a high one with no fix stops the task and goes to Michal.
       contract: - audit-shipped.ts over fresh `pnpm audit --json` output of both trees does not
                   exit 0, seen in this task -> not done
                 - any copy of a bumped package is below its fixed version in either lockfile
                   -> lockfile.spec FLOORS fails (one row per package and tree)
                 - signing's resolutions differ from the root overrides -> the existing 'pin the
                   same versions' fails
                 - after the bump, pnpm db:generate reports a schema change or fails, or pnpm
                   package:desktop --version 0.2.5 fails on this Mac (it opens no window) -> not done
                 - `pnpm install --dir signing --ignore-workspace --frozen-lockfile
                   --ignore-scripts` fails -> not done
  t-16 Check lockfile changes for young versions
       risk:     a lockfile made by another tool, or with the rule off, skips the 7 days: a frozen
                 install doesn't look at publish dates
       files:    scripts/release-age.ts (new), scripts/release-age.spec.ts,
                 .github/workflows/audit.yml
       covers:   c-5
       depends:  t-8
       desc:     Compares both lockfiles with the PR's base and asks the npm registry when each added
                 name@version was published. Fails if one is under 7 days old and not on the list.
                 Node built-ins only, no install. The checkout step fetches the base.
       contract: - an added version published 6 d 23 h ago passes, or one 7 d 1 h ago fails
                   -> release-age.spec fails (registry stubbed)
                 - an entry on the exception list fails, or excuses another version of the same
                   package when it names one version -> fails
                 - an unreadable registry answer, a missing date or an unreadable lockfile passes
                   -> 'fails closed' fails
                 - a young version added only to signing/pnpm-lock.yaml passes -> fails
                 - scoped names or peer suffixes, @a/b@1.0.0(c@2.0.0), are misread -> fails
                 - audit.yml doesn't run it on pull requests, or runs an install -> fails

Wave 3
  t-17 Say what happens to a saved add
       risk:     the form promises "once the captcha is solved" when there is no captcha
       files:    src/routes/+page.server.ts, src/routes/page.server.spec.ts,
                 src/routes/page.svelte.spec.ts
       covers:   c-3
       depends:  t-12
       desc:     The saved message follows AddResult's reason, not last_checked_at being null: the
                 captcha text stays, and the queue one says "It will be checked when its turn comes."
       contract: - a queue-saved add mentions a captcha, or comes back as `added`, also when its
                   check is already running -> page.server.spec 'saved, still queued' fails
                 - the captcha text changes -> the existing 'held add' fails
                 - a timed-out short link is not a 400 on the url field with the typed link and
                   target kept -> fails
                 - the page shows no role=status with the saved text -> page.svelte.spec fails
  t-18 Write the v0.2.5 release checklist
       risk:     the release goes public with a check skipped, or a rollback that doesn't work
       files:    docs/release-checklist-v0.2.5.md (new), scripts/release-checklist.spec.ts (new)
       covers:   c-10, c-4
       depends:  t-1, t-8
       desc:     Ordered rows, each with who, result, date and "computer or VM". See "Checklist
                 order" below. The pages hold no server names, addresses or tokens.
       contract: - a row lacks a result or date field (filled in or not), or any of c-10's five subjects has no
                   row, or an OS is missing from the rc or self-update rows -> release-checklist.spec
                   fails
                 - the rc rows, or the rollback rehearsal, come after "tag v0.2.5" -> 'order' fails
                 - the title and the tag rows name different versions -> fails
                 - the page has a host or address other than github.com -> 'no private details' fails

Wave 4
  t-19 Run the fresh security audit
       risk:     this phase's own changes open a new hole
       files:    none tracked (output goes to the gitignored .dross/security/)
       covers:   c-9
       depends:  t-2, t-4, t-5, t-6, t-10, t-13, t-14, t-15, t-16, t-17, t-18
       precond:  {run = "git status --porcelain | wc -l", max = 0}
       desc:     Run /dross-secure on the finished branch and compare with earlier findings and the
                 accepted risks. A new medium or higher finding becomes a new task before this one,
                 and the audit is run again after the fix.
       contract: - the run's commit is not the branch head, a scanner it lists as needed is missing,
                   or `dross security findings` shows a new open medium or higher -> stays open
                 - repo-hygiene.spec 'audit findings ignored' fails if any output is tracked
```


## Checklist order (t-18)

1. Merged to main; repo-settings run on main green (needs Michal's token); audit run again that day.
2. Error-report server limits set: rate limit, IP addresses not stored, no location lookup, log
   retention checked. Before the rc, because the rc can already send reports.
3. Per OS: install v0.1.5, add watches, settings and history, then keep a copy of the data folder or a
   VM snapshot. The rc upgrades the database, so putting v0.1.5 back on the same data proves nothing.
4. Tag v0.2.5-rc.1. Release run green. Address absent from every log and file (see judgment calls).
5. Per OS: install the rc by hand over v0.1.5. Data survives, a price check works, a notification shows.
6. Rehearse the rollback: turn the rc release back into a draft. The repo requires immutable releases,
   and nobody has checked that GitHub allows this on one. If it refuses, stop and ask Michal.
7. Tag v0.2.5. Release run green.
8. Per OS: a restored v0.1.5, never an rc install, updates itself. Watches, history and settings are
   intact. Linux: also restart and see it start at login from the renamed file.
9. Any failure in 8: Claude makes v0.2.5 a draft at once, checks that releases/latest is v0.1.5 again,
   and the fix ships as v0.2.6. Installs that already updated keep v0.2.5.
10. A real Amazon captcha: solved by the app or in the window, and checks resumed. It can't be
    forced, so "not seen yet" with a date is a valid interim result, but the row stays open.

## Coverage

- c-1 -> t-4
- c-2 -> t-2
- c-3 -> t-12, t-17
- c-4 -> t-11, t-15, t-18 (release-day run)
- c-5 -> t-8, t-16
- c-6 -> a: t-5; b, d: t-6; c: t-7, t-13; e: t-4
- c-7 -> t-9 (all workflows), t-14 (jobs that read secrets)
- c-8 -> t-10
- c-9 -> t-19
- c-10 -> t-1 (version), t-18
- c-11 -> t-3 (before a row exists), t-12 (after the deadline saved one)
- c-12 -> t-2

All 12 of 12 criteria are covered.

## Judgment calls

- Post-merge work: chose the checklist as the runbook, over plan tasks for the tags and hands-on checks. Those tasks could never finish before the phase ships, and the phase must ship before they start.
- Queued add at the deadline: chose to keep its place in the queue, over dropping it for the scheduler. A running pass works from an old list, so the watch could wait for the whole pass.
- Saving on the deadline: chose to save only then, over saving every add up front. Up front would leave rows for wrong links the app refuses today.
- Late short-link result: chose to discard it, over saving it quietly. The user was told to try again, so a watch appearing by itself would be a surprise.
- Short link and full link to one product at once: accepted that both may ask Amazon, over resolving short links first. The product is unknown until the request; there is still only one watch.
- Deadline: chose 50 s, over 60 s. The save and the answer must fit inside the promise.
- Renamed AppImage: chose to repair only when the old file is gone, over whenever the path differs. The updater deletes the old file, and trying a second copy must not take over the login entry.
- Check now after a clock change: left alone, over changing its cooldown too. The next round, at most 5 minutes later, puts the time right.
- drizzle/: chose to move it into the archive, over keeping it as an exception. c-6 says only native binaries. It is the riskiest small fix, so t-7 lands alone first and CI's packaged runs must be seen green.
- 7-day rule: chose settings plus a lockfile check, over settings alone. Settings act only when pnpm picks versions, not on a finished lockfile.
- Unrecorded medium advisory: chose to fail the audit run, over a note. It isn't a required check, so it blocks no merge.
- Ubuntu fix: chose the until-restart command that CI already runs, over a per-app AppArmor profile. Nobody has tried a profile with an AppImage that is renamed on each update.
- defaults.run rule: chose every job, over only jobs that read secrets. The criterion's wording puts it before the "in jobs that read secrets" part.
- "Address absent from every file" (c-10): read as every log and every file except the app's own main bundle. The app needs the address to send reports, and it is baked in there. Michal should confirm this reading.
- t-6 (6 files) and t-15 (7 files) break the 5-file limit. t-6 is one layer with small edits; t-15 must be the only task that writes the lockfiles.
- t-9 and t-14 are split across waves only because they edit the same file; one task would mix two separate risks.
