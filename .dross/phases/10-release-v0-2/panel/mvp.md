# Draft plan: MVP lens

Shape of the solution:
- Eight independent fixes run in wave 1, next to the release checklist. Only two things have a real order: the 7-day rule comes before the dependency updates it governs, and the audit comes last.
- No new table, setting, service or package. New files are the checklist and its spec, and `signing/.npmrc`.
- Work after the merge (tags, installs, self-update proof) is rows in the checklist, not tasks.
- Run t-1 first within wave 1: the unit suite is red on this branch until its gitleaks row lands, and its draft PR is what gives the other tasks CI.
- For every task: `pnpm test:unit --run`, `pnpm lint` and `pnpm check` seen green before the commit. Suites that open windows run on the draft PR only.

```
Phase 10-release-v0-2 — 11 tasks across 3 waves

Wave 1
  t-1  Write the checklist and open the PR
       files:    RELEASE-CHECKLIST.md (new), scripts/release-checklist.spec.ts (new), .gitleaks.toml, package.json
       desc:     A plain table with empty Result, Date and "Computer or VM" cells. Before the tag: v0.2.5-rc.1 installed by hand over a
                 v0.1.5 with watches, per OS (data kept, a check works, a notification shows). After it: self-update from v0.1.5 per OS
                 (watches, price history, settings), a real Amazon captcha and checks resuming, the error-report server limits, the
                 report address absent from every build log and file, a green repo-settings run on main, a fresh dependency audit.
                 States the bad-update steps: release back to draft at once, fix ships as v0.2.6. Names no server or address.
                 Also adds this phase's anchored tests.json row, sets package.json to 0.2.5 if the phase start has not, and opens
                 the draft PR into milestone/v0.2.
       covers:   c-10
       depends:  -
       contract: - if any OS lacks its rc or its self-update row, or a self-update row omits watches, price history or settings,
                   release-checklist.spec 'per OS' fails
                 - if the captcha, checks-resume, server-limits, report-address or repo-settings row is gone, or a row has no
                   Result, Date or Computer/VM cell, release-checklist.spec 'every hands-on item' fails, naming the row
                 - if the draft or v0.2.6 step is dropped, release-checklist.spec 'a bad update' fails
                 - if the 10-release-v0-2 row is missing or unanchored, gitleaks-config.spec 'every phase allowlisted' fails
                   (red today, green after)
                 - if package.json is not 0.2.5, release-tag.ts's checkReleaseTag refuses refs/tags/v0.2.5-rc.1 (run once by hand,
                   no tag pushed)

  t-2  Repoint the Linux login entry, keep the tray
       files:    src/desktop/login-item.ts, src/desktop/login-item.spec.ts, src/desktop/tray.ts, src/desktop/tray.spec.ts
       desc:     ensureRegisteredOnce, once the marker exists, rewrites the Linux autostart entry only when it exists, is enabled and
                 its Exec target differs from this launch's. A missing or disabled entry is left alone, and any read or write error is
                 returned, never thrown. trayMenuTemplate treats an isEnabled() that throws as unchecked and logs it.
       covers:   c-1, c-6
       depends:  -
       contract: - if an enabled entry naming the 0.1.5 AppImage does not name the new $APPIMAGE after one launch,
                   login-item.spec 'a renamed AppImage' fails
                 - if a launch creates a deleted entry, or changes one with Hidden=true or X-GNOME-Autostart-enabled=false,
                   login-item.spec 'opt-out sticks' fails, one case each
                 - if an entry that already names this file is written again, or a macOS, Windows or unpackaged launch writes one,
                   login-item.spec 'nothing to repair' fails
                 - if an unreadable entry makes ensureRegisteredOnce throw, login-item.spec 'unreadable entry' fails
                 - if isEnabled() throwing stops createTray from setting a menu with Open and Quit, tray.spec
                   'unreadable login entry' fails (it throws today)

  t-3  Fix mail name, server env, folder access
       files:    src/lib/server/alerts/smtp.ts, src/lib/server/alerts/smtp.spec.ts, src/lib/server/testing/smtp-server.ts,
                 src/desktop/server-env.ts, src/desktop/server-env.spec.ts, src/desktop/alerts-key.ts, src/desktop/alerts-key.spec.ts
       desc:     SMTPConnection gets name '[127.0.0.1]', a valid address literal, instead of nodemailer's os.hostname(). DROPPED gains
                 NODE_TLS_REJECT_UNAUTHORIZED, NODE_EXTRA_CA_CERTS, SSL_CERT_FILE, SSL_CERT_DIR and BODY_SIZE_LIMIT.
                 loadOrCreateAlertsKey, which already creates the data folder, creates it 0700 and chmods an existing one, except on
                 Windows; a chmod that fails is logged and startup goes on. Size exception: three fixes of a few lines each.
       covers:   c-6
       depends:  -
       contract: - if the name the test mail server receives in EHLO is not '[127.0.0.1]' with os.hostname() stubbed to a marker,
                   before or after STARTTLS, smtp.spec 'fixed client name' fails
                 - if any of the five variables, in any letter case, is in serverEnv's result, server-env.spec 'TLS and body size'
                   fails; if PATH or CHECK_INTERVAL_HOURS is lost, its pass-through case fails
                 - if a new folder, or an existing 0755 one, is not 0700 after a launch on macOS or Linux, alerts-key.spec
                   'only the user can open the data folder' fails (skipped on Windows)
                 - if a failed chmod stops the key from loading, alerts-key.spec 'chmod refused' fails

  t-4  Unpack only native binaries
       files:    scripts/package-desktop.ts, scripts/package-desktop.spec.ts, scripts/verify-packaged.ts,
                 scripts/verify-packaged.spec.ts, src/lib/server/db/migrate.ts, src/lib/server/db/migrate.spec.ts,
                 src/desktop/app-paths.ts, src/desktop/app-paths.spec.ts, src/desktop/main.ts
       desc:     ASAR_UNPACK becomes the .node files of the four @libsql platform packages. libsql's JavaScript and drizzle/ stay in
                 app.asar. The server still runs in app.asar.unpacked, which must be a real folder, so migrationsFolder maps a cwd
                 ending in app.asar.unpacked to the app.asar/drizzle beside it, which Electron's fs can read. verify-packaged refuses
                 any unpacked file that is not .node. Size exception: app-paths.ts and main.ts change in comments only.
       covers:   c-6
       depends:  -
       contract: - if libsql/index.js, a @libsql README or package.json, or any drizzle file matches asarUnpack, or one of the four
                   index.node files does not, package-desktop.spec 'unpacks only native binaries' fails
                 - if verifyAppFiles accepts an unpacked .js, .json or .sql file, or a build without its .node file,
                   verify-packaged.spec 'only native binaries unpacked' fails
                 - if migrationsFolder of .../app.asar.unpacked is not .../app.asar/drizzle, with either separator, or a dev cwd
                   changes, migrate.spec 'packaged migrations' and app-paths.spec 'puts the packaged migrations' fail
                 - if the packaged app cannot migrate or load libsql from this layout, the PR's packaged smoke fails on that OS at
                   launch 1 (empty watchlist, native module path)

  t-5  Check future-dated watches once
       files:    src/lib/server/checks.ts, src/lib/server/checks.spec.ts, src/lib/server/scheduler.spec.ts
       desc:     dueAt also counts a watch whose last_checked_at is later than now. The existing claim then stamps the present time, so
                 the watch is back on its interval with no new state. The shop client's gap already uses a monotonic clock and is not
                 touched. checks.spec's 'future' row, which pins the old behaviour, is turned round.
       covers:   c-2, c-12
       depends:  -
       contract: - if a watch last checked one hour, or one millisecond, in the future is not listed by dueWatches and claimed by
                   checkDue, checks.spec 'clock set back' fails; one checked exactly at now must stay not due
                 - if two passes after the clock is set back check any of three future-dated watches more than once, or one is not due
                   again exactly one interval after its catch-up, scheduler.spec 'one catch-up check each' fails
                 - if those three checks, run through a real createRateLimitedClient with a fake fetch and monotonic clock, start
                   closer together than minGapMs, scheduler.spec 'catch-up keeps the gap' fails

  t-6  Answer every add within 60 seconds
       files:    src/lib/server/watches.ts, src/lib/server/watches.spec.ts, src/routes/+page.server.ts,
                 src/routes/page.server.spec.ts
       desc:     addWatch races its check against ADD_ANSWER_MS (45 s, counted from the call). At the deadline:
                 - full link, check still queued: saved unchecked. The queued turn then does nothing, and the scheduler checks it.
                 - full link, check already running: saved claimed (last_checked_at and check_started_at set), and the late result is
                   recorded on it through checkWatch, so nothing else checks it meanwhile.
                 - short link: refused with "try again"; a late result keeps no watch.
                 - watch already kept and only its alert hook is slow: answered as added.
                 A per-database map of adds in progress (shop + product id, or the short link's text) makes a second add wait for
                 the first one's answer. A full link's turn looks for the watch again before it makes a request. AddResult says why
                 a watch was saved unchecked, and the page words each case; +page.svelte already shows `saved`.
       covers:   c-3, c-11
       depends:  -
       contract: - if an add behind a lane that never frees has no answer after 60 s of fake time, watches.spec 'always answered'
                   fails, for a full and a short link
                 - if the full link's watch is not saved, or its queued turn later calls check as well as the scheduler's,
                   watches.spec 'saved while queued' fails (check calls for that product: exactly 1)
                 - if a pass or Check now checks a watch whose first check is still running, or the late price, failure, captcha wait
                   or price-drop alert is lost, watches.spec 'saved while running' fails, one case per outcome
                 - if a late short-link success creates a watch, watches.spec 'short link gave up' fails
                 - if a second add of the same queued product or same short link calls check again or leaves two rows, or its answer
                   is not 'already on your watchlist' with the first one's id, watches.spec 'same product twice' fails; after a
                   refused first add, the next add must check afresh
                 - if a short link stored the product first and the queued full link still requests it, watches.spec 'already kept' fails
                 - if a slow alert hook turns a kept add into an error or a duplicate, watches.spec 'slow hook' fails
                 - if a late check that throws becomes an unhandled rejection, watches.spec 'late failure' fails
                 - if the form's saved text for a queue wait mentions a captcha, or a captcha wait's text changes, page.server.spec fails

  t-7  Close the workflow checker's gaps
       files:    scripts/workflow-policy.ts, scripts/workflow-policy.spec.ts
       desc:     In every workflow: refuse a lone CR, VT, FF, NEL, U+2028 and U+2029 (CRLF stays fine). In secret-bearing jobs, as the
                 checker defines them today: accept defaults.run only as a plain block map; refuse expansions other than $NAME,
                 ${NAME}, $1 and $#; refuse container: and services:; refuse any working-directory but signing; let tar unpack only
                 into dist-packaged or a named folder under $RUNNER_TEMP.
       covers:   c-7
       depends:  -
       contract: - if a job defaults.run in flow style, with a quoted key, anchor, alias, tag or merge key passes, or the plain form is
                   refused, workflow-policy.spec 'job defaults.run' fails, one row per spelling
                 - if any of the six line breaks passes in a workflow with no secret, in a comment, key or run body, or a CRLF file is
                   refused, workflow-policy.spec 'unusual line breaks' fails
                 - if ${X:=y}, ${X:-y}, ${!X}, ${X@P}, ${X/a/b}, $((1)) or $[1] passes in a secret-bearing job, or "$NAME", "${NAME}",
                   "$1" or "$#" is refused, workflow-policy.spec 'expansions' fails
                 - if container: or services: passes there in block or flow style, 'no container' fails
                 - if working-directory: scripts (on a step or in defaults), tar -xf with no -C, or -C ., scripts, signing,
                   $RUNNER_TEMP itself or a path with .. passes, 'folders' fails
                 - if the new rules refuse a shipped workflow, `pnpm ci:policy` exits 1 and the PR's static job fails

  t-8  Correct the README's Linux and login text
       files:    README.md, scripts/readme.spec.ts
       desc:     Ubuntu 24.04+: lead with the sysctl that lasts until restart, after a warning that it relaxes a rule for every app, and
                 give the command that turns it back. To keep it working, an AppArmor profile for this AppImage only (a path pattern
                 that survives updates), with its removal steps. The permanent system-wide command goes; its undo stays for people who
                 used it. Adds a start-at-login part (on by default, how to turn it off) and drops "packaging is in progress".
       covers:   c-8
       depends:  -
       contract: - if the first command after the Ubuntu 24.04 step is not the until-restart sysctl, or a warning naming the whole
                   system does not come before it, readme.spec 'temporary first, warned' fails
                 - if a command writing kernel.apparmor_restrict_unprivileged_userns=0 under /etc returns, or the profile's match is
                   not limited to price-check's AppImage, readme.spec 'only this app' fails
                 - if either fix has no undo command, readme.spec 'can be undone' fails
                 - if start at login or how to turn it off is missing, or 'packaging is in progress' is back, readme.spec fails

  t-9  Commit the 7-day rule, widen audits
       files:    pnpm-workspace.yaml, signing/.npmrc (new), .github/workflows/audit.yml, scripts/lockfile.spec.ts,
                 scripts/workflow-reader.spec.ts
       desc:     minimumReleaseAge: 10080 (minutes) in pnpm-workspace.yaml, and minimum-release-age=10080 in signing/.npmrc, because
                 signing/ installs with --ignore-workspace and would not see the first. The exception list is pnpm's own exclude key
                 in each file, each entry with a reason comment; it starts empty. audit.yml's paths gain signing/** and
                 pnpm-workspace.yaml. Audit the edited workflow against the CI hardening checklist in the same edit.
       covers:   c-5
       depends:  -
       contract: - if either file's value is missing or below 10080, or an exception has no reason comment, lockfile.spec
                   '7-day rule' fails
                 - if pnpm does not honour a file, lockfile.spec 'pnpm reads it' fails: it runs `pnpm config get minimumReleaseAge` in
                   the root, and with --ignore-workspace in signing/, with user config pointed at an empty folder, so a developer's
                   own setting cannot make it pass
                 - if audit.yml's pull_request paths lack signing/** or pnpm-workspace.yaml, workflow-reader.spec
                   'reads the real ci.yml and audit.yml' fails

Wave 2 (depends t-9)
  t-10 Clear advisories and gate the rest
       files:    package.json, pnpm-workspace.yaml, pnpm-lock.yaml, signing/package.json, signing/pnpm-lock.yaml,
                 scripts/audit-shipped.ts, scripts/audit-shipped.spec.ts, scripts/lockfile.spec.ts, ARCHITECTURE.md
       desc:     Run pnpm audit on both trees, then update or pin until no high or critical is left; known behind today: esbuild,
                 minimatch and qs. A fix younger than 7 days goes on t-9's exception list with a reason. audit-shipped.ts drops its
                 shipped/dev split: high and critical always fail, and a medium fails unless ACCEPTED in that file names its
                 advisory and a reason. Size exception: two lockfiles and three manifests are one change.
       covers:   c-4
       depends:  t-9
       contract: - if a high advisory reached only through a dev tool (drizzle-kit > esbuild) exits 0, audit-shipped.spec
                   'build and test tools count' fails (it exits 0 today)
                 - if a medium that is not in ACCEPTED exits 0, one that is exits 1, or an entry has an empty reason,
                   audit-shipped.spec 'mediums need a reason' fails
                 - if unreadable audit output stops failing closed, audit-shipped.spec's existing cases fail
                 - if any copy of a pinned package falls below its fixed version in either lockfile, or the two override lists differ,
                   lockfile.spec 'advisory floors' fails
                 - if a forced major breaks a tool, the unit suite, `pnpm db:generate` (must report no change), or the PR's build and
                   packaged jobs fail
                 - observed: the audit job on the PR is green on this commit

Wave 3 (depends t-1 to t-10)
  t-11 Audit the finished code
       files:    RELEASE-CHECKLIST.md
       desc:     Once every ci.yml and audit job is green on the last code commit, the coordinator runs /dross-secure and compares its
                 findings with the risks already accepted. A new medium or higher becomes a fix task in this phase, then the audit
                 runs again. The checklist gets only the date, the commit and the count of new findings: the report stays in the
                 gitignored folder.
       covers:   c-9
       depends:  t-1, t-2, t-3, t-4, t-5, t-6, t-7, t-8, t-9, t-10
       precond:  `gh pr checks` on the draft PR lists no failed or pending job for HEAD (run it, read it, then start)
       contract: - if the report has a medium or higher finding that is not on the accepted list, the task stays open
                 - if a source, script, workflow or lockfile changed after the audited commit (`git diff --name-only <commit> HEAD`
                   lists anything but .dross/ or RELEASE-CHECKLIST.md), the audit is stale and runs again
                 - if any audit file is tracked, repo-hygiene.spec 'nothing under .dross/security/ is tracked' fails
```

## Coverage

| Criterion | Tasks |
|---|---|
| c-1 | t-2 |
| c-2 | t-5 |
| c-3 | t-6 |
| c-4 | t-10 (checked again at release by t-1's audit row) |
| c-5 | t-9 |
| c-6 | (a) (b) (d) t-3, (c) t-4, (e) t-2 |
| c-7 | t-7 |
| c-8 | t-8 |
| c-9 | t-11 |
| c-10 | t-1 |
| c-11 | t-6 |
| c-12 | t-5 |

12 of 12 covered.

## Judgment calls

- **Post-merge work:** checklist rows. Rejected tasks for tagging and installs: c-10 asks for a checklist to fill in, and tasks that cannot finish before the merge would block the phase from shipping.
- **Checklist place:** RELEASE-CHECKLIST.md in the repo root. Rejected .dross/, where a spec cannot rely on it because phases can ship without those files.
- **Add deadline:** save at the deadline only. Rejected saving every full link first and checking later: it changes the normal add, which refuses a wrong link before anything is kept.
- **Late first check:** reuse the existing claim columns. Rejected a "pending" column and migration; the cost is that a quit during that check is recorded as "did not finish", as for any check.
- **Queued add after the deadline:** its turn does nothing and the scheduler takes over, up to 5 minutes later. Rejected letting both compete for one claim: more states for the same single check.
- **Second add of a queued product:** waits for the first one's answer. Rejected an instant "already being added" message, which could turn out false if the first add is refused.
- **Clock set back:** one more clause in dueAt. Rejected rewriting timestamps at launch, which misses a change while the app runs. Check now keeps its cooldown until the next round, at most 5 minutes.
- **Migrations:** moved into the archive, because c-6 says only native binaries stay outside. Rejected keeping drizzle/ unpacked as "data". If the packaged smoke shows Electron cannot read them there, stop and ask Michal, since that changes the criterion.
- **Data folder access:** set where the folder is already created (alerts-key.ts). Rejected a new startup step in lifecycle.ts.
- **Mail name:** '[127.0.0.1]'. Rejected an invented host name, which some servers look up and refuse.
- **"Jobs that read secrets":** the checker's existing secret-bearing jobs. Rejected every job naming a secret: the build jobs read the report address and need command substitution to package.
- **Signing tree's 7-day rule:** signing/.npmrc. Rejected signing/pnpm-workspace.yaml: tried with the pinned pnpm, and --ignore-workspace ignores it.
- **Medium advisories:** a list in audit-shipped.ts that the audit job enforces. Rejected a separate document, which would go stale unnoticed.
- **Audit split:** removed. Rejected keeping shipped/dev classes, since c-4 counts build and test tools too.
- **Ubuntu fix order:** the until-restart command leads and the per-app profile is the lasting one. Rejected leading with the profile: it has more steps, and nobody has tried it on a real Ubuntu yet (the checklist's Linux row should use it).
- **Small fixes grouped by file, not one task each:** (e) sits with the login entry it reads. Rejected five tiny tasks.
