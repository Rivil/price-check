# v0.2.5 release checklist

The test release is `v0.2.5-rc.1`. The release is `v0.2.5`. Work from top to bottom: each table is in order, and so are the tables.

**How to fill it in**

- **Who** does the row: Michal or Claude. The steps for each row are below its table.
- **Computer**: write `real` or `virtual`, and the system, for example `virtual, Ubuntu 24.04`. A virtual machine with a normal desktop counts. `n/a` means the row needs no test computer.
- **Result**: start with `passed` or `failed`, then add a comma and a few words if there is more to say. Only the two captcha rows can say `not seen yet` instead, and only the Windows, Linux and Ubuntu rows can say `not checked, no computer`, with Computer left blank.
- **Date**: write it as `2026-12-31`. A row with a result needs a date.
- Fill in the page in your copy of the repo. Claude commits it.

**If a row fails**, stop and tell Claude. If the app has to change, Claude tags a new test release (`v0.2.5-rc.2`, then `rc.3`) and every row in table 2 is done again with it. Use the new name wherever this page says `v0.2.5-rc.1`.

**Windows and Linux** (Michal, 2026-12-30): there is no computer to check them on, so their rows say `not checked, no computer` and don't hold back the release. GitHub builds both packages for every pull request, starts them and updates one build to a newer one with its data kept. Nobody has seen v0.1.5 itself update on them, or a notification on a real desktop. If a computer turns up, do the rows and replace the result. If someone reports a failed update on either, go to [If a self-update fails](#if-a-self-update-fails).

**Security audit** (Claude): finished 2026-12-25 on commit `238cbc0`. New findings: 5, none medium or higher.

## 1. Before the tags

<!-- prettier-ignore-start -->

| Row | Check | Who | Computer | Result | Date |
| --- | --- | --- | --- | --- | --- |
| 1.1 | Create the `REPO_SETTINGS_TOKEN` secret | Michal | n/a | passed | 2026-12-30 |
| 1.2 | The `REPO_SETTINGS_TOKEN` secret exists (name only) | Claude | n/a | passed | 2026-12-30 |
| 1.3 | Error-report server limits are set | Michal | n/a | passed, logs kept about 15 days, backups about 8 months | 2026-12-30 |
| 1.4 | macOS: v0.1.5 has watches, and its data is kept | Michal | real, macOS 27.3.1 | passed | 2026-12-30 |
| 1.5 | Windows: v0.1.5 has watches, and its data is kept | Michal | | not checked, no computer | 2026-12-30 |
| 1.6 | Linux: v0.1.5 has watches, and its data is kept | Michal | | not checked, no computer | 2026-12-30 |
| 1.7 | The v0.2 work is merged to main | Claude | n/a | passed, #24 and #26 | 2026-12-26 |
| 1.8 | The repo-settings run on main is green | Claude | n/a | passed, run 52710669269 | 2026-12-30 |
| 1.9 | First package audit passes | Claude | n/a | passed, again after #27 | 2026-12-30 |

<!-- prettier-ignore-end -->

### 1.1 Create the token

The repo-settings run on main reads the repo's security settings with this token. Without it, the run fails.

1. On github.com, click your picture, then **Settings**, **Developer settings**, **Personal access tokens**, **Fine-grained tokens**, **Generate new token**.
2. Under **Repository access**, choose **Only select repositories** and pick `Rivil/price-check`.
3. Under **Repository permissions**, set **Administration** to **Read-only**. Metadata is added by itself. Give it nothing else.
4. Generate the token and save it in your password manager, with its end date.
5. Open the `Rivil/price-check` repo, then **Settings**, **Secrets and variables**, **Actions**, **New repository secret**. The name is `REPO_SETTINGS_TOKEN`. Paste the token as the value.

### 1.2 Check that the secret exists

```sh
gh secret list --repo Rivil/price-check --json name --jq '.[].name'
```

Passed: the list has `REPO_SETTINGS_TOKEN`. GitHub never shows the value, and nobody needs to look at it.

### 1.3 Set the error-report server limits

The app tells people their IP address isn't stored with the report, but that the server's web logs and their backups can keep it for several months. All four must hold. Do this in the error-report server's own settings. Don't write its name or address on this page.

1. In the report project's client key settings, set a rate limit.
2. In the project's security and privacy settings, turn on **Prevent Storing of IP Addresses**.
3. In the server's configuration, check that no location database is set up.
4. On the web server in front of it, check how many days the logs keep IP addresses, and how long backups of those logs are kept.

Passed: all four are done. Write the number of days in Result too, for example `passed, logs kept 14 days`. If the logs or their backups are kept for much longer than several months, the app's text is wrong: tell Claude.

### 1.4 to 1.6 Set up v0.1.5 and keep its data

Do this once on each system, before the test release goes anywhere near it. You need the kept data again in table 3.

1. Install v0.1.5 from the [v0.1.5 release](https://github.com/Rivil/price-check/releases/tag/v0.1.5). Use the `.dmg` on macOS, the `.exe` on Windows and the `.AppImage` on Linux. On Ubuntu 24.04 and later, run the first command in row 2.8 before you start it.
2. Add at least two watches, each with a target price. Leave the app running until each has two or more lines under **Price history**. **Check now** adds one, at most every 15 minutes. A `Failed` line counts too: Amazon can block v0.1.5 with a captcha it can't solve, and then no price ever comes. If no watch on this computer has a price, go on anyway and write `passed, no prices` in Result.
3. On the **Alerts** page, change one tick on the **Desktop** card and save it.
4. Write down the watches, their targets, the number of prices and `Failed` lines in each history, and the tick you changed.
5. Choose **Quit** from the tray or menu bar icon. Closing the window isn't enough.
6. Keep the data. On a virtual machine, take a snapshot now. On a real computer, copy the data folder:

| System               | Data folder                                                               | Command that copies it                                                          |
| -------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| macOS                | `~/Library/Application Support/price-check`                               | `cp -a ~/Library/"Application Support"/price-check ~/price-check-v0.1.5-data`   |
| Windows (PowerShell) | `%APPDATA%\price-check`                                                   | `Copy-Item -Recurse "$env:APPDATA\price-check" "$HOME\price-check-v0.1.5-data"` |
| Linux                | `~/.config/price-check`, or `$XDG_CONFIG_HOME/price-check` if that is set | `cp -a ~/.config/price-check ~/price-check-v0.1.5-data`                         |

Passed: the snapshot exists, or the copy holds `price-check.db` and `alerts.key`. Keep the copy private: it can unlock your saved alert settings.

### 1.7 Merge to main

Merge the phase into `milestone/v0.2`, then `milestone/v0.2` into main. Passed: every required check on both pull requests is green.

### 1.8 Check the repo-settings run

The merge starts the run by itself.

```sh
gh run list --repo Rivil/price-check --workflow repo-settings.yml --branch main --limit 1
```

Passed: the newest run says `completed` and `success`. If it failed, `gh run view <run id> --repo Rivil/price-check --log-failed` says which setting is wrong.

### 1.9 Audit the packages

Run this in an up-to-date copy of main:

```sh
out="$(mktemp -d)"
pnpm audit --json > "$out/audit-root.json"
pnpm --dir signing audit --ignore-workspace --json > "$out/audit-signing.json"
node scripts/audit-shipped.ts "$out/audit-root.json" "$out/audit-signing.json"
```

Passed: no line says `FAIL`, and the last line says `no high or critical advisory, and every moderate one has a record`. `pnpm audit` may itself report an error whenever it finds anything. Only the last command decides.

## 2. On the test release

<!-- prettier-ignore-start -->

| Row | Check | Who | Computer | Result | Date |
| --- | --- | --- | --- | --- | --- |
| 2.1 | Tag v0.2.5-rc.1, and the test release is published | Claude | n/a | passed, run 52793511668 | 2026-12-30 |
| 2.2 | v0.2.5-rc.1 files: the report address is only in the app's main bundle | Michal | n/a | | |
| 2.3 | v0.2.5-rc.1 build logs: the report address is in none | Michal | n/a | | |
| 2.4 | macOS: v0.2.5-rc.1 installed by hand over v0.1.5. Data survives, a price check works, a notification shows | Michal | real, macOS 27.3.1 | passed, after allowing notifications in macOS | 2026-12-30 |
| 2.5 | Windows: v0.2.5-rc.1 installed by hand over v0.1.5. Data survives, a price check works, a notification shows | Michal | | not checked, no computer | 2026-12-30 |
| 2.6 | Linux: v0.2.5-rc.1 installed by hand over v0.1.5. Data survives, a price check works, a notification shows | Michal | | not checked, no computer | 2026-12-30 |
| 2.7 | macOS: does the window open at a login launch? | Michal | | | |
| 2.8 | Ubuntu 24.04+: the limited-checks notice before the README's temporary command, gone after it, back after its undo, and start at login | Michal | | not checked, no computer | 2026-12-30 |
| 2.9 | A real captcha: its picture loads in the app window, and it can be solved | Michal | | | |
| 2.10 | Checks resume after the captcha is solved | Michal | | | |
| 2.11 | Rollback rehearsal: v0.2.5-rc.1 turned into a draft and back | Claude | n/a | | |

<!-- prettier-ignore-end -->

### 2.1 Tag the test release

Start only when every row in table 1 has passed. Rows 1.5 and 1.6 may say `not checked, no computer`.

```sh
git fetch origin main
git tag v0.2.5-rc.1 origin/main
git push origin v0.2.5-rc.1
gh run list --repo Rivil/price-check --workflow release.yml --limit 1
```

When the run is finished:

```sh
gh release view v0.2.5-rc.1 --repo Rivil/price-check --json isPrerelease,isDraft,assets --jq '.isPrerelease, .isDraft, (.assets | length)'
curl -sIL -o /dev/null -w '%{url_effective}\n' https://github.com/Rivil/price-check/releases/latest
```

Passed: the run is green, the first command prints `true`, `false` and `10`, and the second prints an address ending in `v0.1.5`. That address is what installed apps read, so none of them is offered the test release.

### 2.2 Search the release files for the report address

Michal does this, because Claude must not see the address. Do it on a Mac, in the repo folder, with `brew install sevenzip` done. Nothing here opens the app, and nothing prints the address. The commands only count files.

1. Unpack every download. This needs about 3 GB of space, and `pnpm install` done. For the final release, use `V=0.2.5`.

   ```sh
   V=0.2.5-rc.1
   R="$(mktemp -d)"
   gh release download "v$V" --repo Rivil/price-check --dir "$R/files"
   ditto -xk "$R/files/price-check-$V-mac-universal.zip" "$R/mac-zip"
   7zz x -y -bso0 -bsp0 "-o$R/mac-dmg" "$R/files/price-check-$V-mac-universal.dmg"
   7zz x -y -bso0 -bsp0 "-o$R/win-setup" "$R/files/price-check-$V-win-x64.exe"
   7zz x -y -bso0 -bsp0 "-o$R/win" "$R/win-setup/\$PLUGINSDIR/app-64.7z"
   7zz x -y -bso0 -bsp0 "-o$R/linux" "$R/files/price-check-$V-linux-x86_64.AppImage"
   find "$R" -name app.asar -type f -exec sh -c 'pnpm exec asar extract "$1" "$1.files" && rm "$1"' _ {} \;
   ```

2. Run this line, paste the address from your password manager, and press Enter. Nothing shows while you paste.

   ```sh
   read -rs PRICE_CHECK_REPORT_ADDRESS
   ```

3. Set up the count. It looks for the address's key and its server name, so a part of the address is found too.

   ```sh
   count_files() {
     a="${PRICE_CHECK_REPORT_ADDRESS#*://}"; h="${a#*@}"
     LC_ALL=C grep -rlFf <(printf '%s\n' "${a%%@*}" "${h%%[:/]*}") -- "$@" | wc -l
   }
   ```

4. Count the files that hold it, first everywhere, then in each app's main bundle:

   ```sh
   count_files "$R"
   find "$R" -path '*/app.asar.files/dist-desktop/main.js' | while IFS= read -r f; do count_files "$f"; done
   ```

Passed: the first number is `4`, then come four lines that each say `1`. The four are the main bundles in the macOS zip, the macOS dmg, the Windows installer and the AppImage. A number in the thousands means the address wasn't pasted: do step 2 again.

If the first number is higher than 4, stop. Don't look for the match on a shared screen. Replace the client key on the error-report server, then tell Claude.

Keep this terminal open for the next row.

### 2.3 Search the build logs for the report address

In the same terminal as row 2.2. `<run id>` is the number from:

```sh
gh run list --repo Rivil/price-check --workflow release.yml --limit 3
```

```sh
gh run view <run id> --repo Rivil/price-check --log > "$R/build.log"
grep -c 'with a report address' "$R/build.log"
count_files "$R/build.log"
```

Passed: the first number is `3`, one for each system's build, which shows this is the right log. The second is `0`. If the run was started again, repeat with `--attempt 1`, `--attempt 2` and so on: old attempts keep their logs.

If the second number isn't 0, stop. Delete the run's logs on GitHub, replace the client key on the error-report server, then tell Claude.

When rows 2.2 and 2.3 are done:

```sh
unset PRICE_CHECK_REPORT_ADDRESS
rm -rf "$R"
```

### 2.4 to 2.6 Install the test release over v0.1.5

Do this on each computer from rows 1.4 to 1.6. Check first that its data is kept.

1. Quit v0.1.5 from its tray or menu bar icon.
2. Download the file for the system from the [v0.2.5-rc.1 release](https://github.com/Rivil/price-check/releases/tag/v0.2.5-rc.1), and install it:
   - **macOS**: open the `.dmg`, drag Price Check into Applications, and choose **Replace**.
   - **Windows**: run the `.exe`. If SmartScreen warns, click **More info**, then **Run anyway**.
   - **Linux**: delete the v0.1.5 AppImage. Run `chmod +x price-check-0.2.5-rc.1-linux-x86_64.AppImage`, then start it.
3. Open the app. It asks **Send error reports?** Either answer is fine.
4. **Data survives**: compare the watches, their targets, their price histories and the **Desktop** card with your notes from v0.1.5.
5. **A price check works**: open a watch and click **Check now**. It should say **Checked just now.** and add a line under **Price history**. If it says the watch was checked less than 15 minutes ago, wait and try again. If a captcha is in the way, do row 2.9 first.
6. **A notification shows**: on the **Alerts** page, click **Send test** on the **Desktop** card. On macOS, allow notifications if asked.

Passed: steps 4, 5 and 6 all worked.

### 2.7 See what a Mac does at login

The README says the window may open at login on some Macs. Nobody has confirmed it.

1. In the menu bar icon's menu, check that **Start at login** is ticked.
2. Quit the app. Log out of the Mac and log in again. Wait a minute.
3. Look for the menu bar icon, and see whether the window opened.

Passed: the icon is there, whether or not the window opened. Write `passed, window opened` or `passed, window stayed closed` in Result, and the macOS version under Computer, for example `real, macOS 27`. Claude corrects the README if it turns out wrong. If the icon isn't there, write `failed, no icon`.

### 2.8 Try the README's Ubuntu steps

Use Ubuntu 24.04 or later. The commands are the ones in the README's [Linux steps](../README.md#linux). They change a security setting for the whole computer until it restarts.

To quit the app, choose **Quit** from the tray icon's menu. Closing the window isn't enough.

1. Restart the computer, so the setting is back to normal. Open the app. It should open and show **Some checks are limited on this computer** on the watchlist.
2. Run this command. Quit the app, then open it again. The notice should be gone.

   ```sh
   sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
   ```

3. Check that **Start at login** is ticked in the tray icon's menu. Log out and log in again, but don't restart. The tray icon should come back without a window. Choose **Open** from its menu. There should be no notice.
4. Undo the change with this command. Quit the app, then open it again. The notice should be back.

   ```sh
   sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1
   ```

5. Restart and log in. The app should be running, with its icon in the tray. Choose **Open** from the icon's menu. It should show the notice.

Passed: every step did what it says here. If one didn't, write its number in Result, for example `failed, step 3`.

**Before rows 2.9, 2.10 and 3.5 on Ubuntu 24.04 and later**, and after any restart during them, run the command from step 2 again. Then quit the app and open it again. While its checks are limited, the app can't show or solve a captcha.

### 2.9 and 2.10 Solve a real captcha

Amazon decides when to show a captcha, so it can't be forced. If none has come up, write `not seen yet` in Result and the date you last looked in Date. Leave Computer blank. The rows stay open. They don't hold back v0.2.5. Fill them in when one comes, on any system.

The app first tries to get past the check by itself. These rows are for when it asks you.

1. A notification says **Amazon needs you to solve a captcha**, and the app shows a **Solve captcha** button. Write down which watches are waiting.
2. Click the notification or the button. Amazon's page opens in its own window.
3. **Row 2.9**: the captcha picture loads in that window. Solve it. The window closes by itself.
4. **Row 2.10**: without clicking **Check now**, look at the waiting watches a few minutes later. Each has a new line under **Price history**, and the **Solve captcha** button is gone.

Passed: steps 3 and 4 went as described. Replace `not seen yet` with `passed` or `failed`, and fill in Computer and the new date.

### 2.11 Rehearse the rollback

This proves that a bad release can be taken back before one is needed. Published releases here are locked, and GitHub's help pages don't say whether a locked release can become a draft. Do this last, when rows 2.2 to 2.8 no longer need the downloads.

1. Turn the test release into a draft, and check that its downloads are gone:

   ```sh
   gh release edit v0.2.5-rc.1 --repo Rivil/price-check --draft=true
   gh release view v0.2.5-rc.1 --repo Rivil/price-check --json isDraft --jq '.isDraft'
   curl -sIL -o /dev/null -w '%{http_code}\n' https://github.com/Rivil/price-check/releases/download/v0.2.5-rc.1/latest-mac.yml
   ```

   It should print `true`, then `404`.

2. Put it back, still as a test release:

   ```sh
   gh release edit v0.2.5-rc.1 --repo Rivil/price-check --draft=false --prerelease
   gh release view v0.2.5-rc.1 --repo Rivil/price-check --json isDraft,isPrerelease --jq '.isDraft, .isPrerelease'
   ```

   It should print `false`, then `true`.

Passed: both steps printed that. If GitHub refuses the draft, the row has failed: don't tag v0.2.5 until Claude and Michal have agreed another way to stop offering a bad release. One to consider is marking it as a pre-release, which GitHub does allow on a locked release and which installed apps ignore.

## 3. On v0.2.5

<!-- prettier-ignore-start -->

| Row | Check | Who | Computer | Result | Date |
| --- | --- | --- | --- | --- | --- |
| 3.1 | Release-day package audit passes | Claude | n/a | | |
| 3.2 | Tag v0.2.5, and the release is published | Claude | n/a | | |
| 3.3 | macOS: an installed v0.1.5 updates itself to v0.2.5. Watches, price history and settings are intact | Michal | | | |
| 3.4 | Windows: an installed v0.1.5 updates itself to v0.2.5. Watches, price history and settings are intact | Michal | | not checked, no computer | 2026-12-30 |
| 3.5 | Linux: an installed v0.1.5 updates itself to v0.2.5. Watches, price history and settings are intact | Michal | | not checked, no computer | 2026-12-30 |
| 3.6 | v0.2.5 files: the report address is only in the app's main bundle | Michal | n/a | | |
| 3.7 | v0.2.5 build logs: the report address is in none | Michal | n/a | | |
| 3.8 | Delete the copied app data | Michal | | | |

<!-- prettier-ignore-end -->

The v0.2 milestone closes only when row 3.3 has passed, and rows 3.4 and 3.5 have passed or say `not checked, no computer`.

### 3.1 Audit the packages again

Do this on the day v0.2.5 is tagged, even if row 1.9 passed: new advisories come out daily. Check out the commit that will be tagged, then run the same commands:

```sh
git fetch origin --tags
git checkout --detach v0.2.5-rc.1
out="$(mktemp -d)"
pnpm audit --json > "$out/audit-root.json"
pnpm --dir signing audit --ignore-workspace --json > "$out/audit-signing.json"
node scripts/audit-shipped.ts "$out/audit-root.json" "$out/audit-signing.json"
```

Passed: the same as row 1.9. If a package has to change, that is a new test release, and table 2 starts again.

### 3.2 Tag v0.2.5

Start only when all of these are true:

- The result of row 2.4 starts with `passed`. Michal filled it in.
- So do rows 2.1 to 2.3, 2.7, 2.11 and 3.1. Rows 2.9 and 2.10 may still say `not seen yet`.
- Rows 2.5, 2.6 and 2.8 start with `passed` or say `not checked, no computer`.
- Michal has time that day for row 3.3, and for 3.4 and 3.5 if there is a computer. Every installed app is offered v0.2.5 within about 6 hours.

Tag the exact commit that was tested:

```sh
git tag v0.2.5 'v0.2.5-rc.1^{commit}'
git push origin v0.2.5
gh run list --repo Rivil/price-check --workflow release.yml --limit 1
```

When the run is finished:

```sh
gh release view v0.2.5 --repo Rivil/price-check --json isPrerelease,isDraft,assets --jq '.isPrerelease, .isDraft, (.assets | length)'
curl -sIL -o /dev/null -w '%{url_effective}\n' https://github.com/Rivil/price-check/releases/latest
```

Passed: the run is green, the first command prints `false`, `false` and `10`, and the second prints an address ending in `v0.2.5`.

### 3.3 to 3.5 Watch v0.1.5 update itself

Do this on each system, as soon as v0.2.5 is out.

1. Put v0.1.5 and its data back. On a virtual machine, go back to the snapshot. On a real computer:
   1. Quit the app from its tray or menu bar icon.
   2. Rename the data folder from row 1.4, 1.5 or 1.6 to `price-check-rc-data`. Copy `price-check-v0.1.5-data` into its place, and name the copy `price-check`.
   3. Remove the test release: on macOS put the app in the Bin, on Windows uninstall it, on Linux delete the AppImage. Install v0.1.5 again from the [v0.1.5 release](https://github.com/Rivil/price-check/releases/tag/v0.1.5).
2. Open v0.1.5. On Linux, untick **Start at login** in the tray icon's menu, then tick it again, so that it points at this file.
3. Don't download anything yourself. Within a few minutes a notification says **Price Check update ready**. If none comes in 15 minutes, look for **Restart to update** in the icon's menu.
4. Choose **Restart to update** from the icon's menu. The app closes and opens again.
5. Check the version. Open **Settings** in the app, choose **Save diagnostics to a file**, and look for `0.2.5` in the file. A v0.1.5 app has no Settings page.
6. Compare the watches, their targets, their price histories and the **Desktop** card with your notes from v0.1.5.
7. On Linux, log out and log in again. The tray icon should come back by itself, although the AppImage now has a new name.

Passed: the app is v0.2.5, and everything in your notes is still there. If not, go to [If a self-update fails](#if-a-self-update-fails) now, before trying the next system.

### 3.6 and 3.7 Search v0.2.5 for the report address

Do rows 2.2 and 2.3 again, with `V=0.2.5` and the run id of the `v0.2.5` run. The same numbers count as passed.

### 3.8 Delete the copied app data

Do this on each computer from rows 1.4 to 1.6, but only when row 3.3 has passed, and so have rows 3.4 and 3.5 if they were checked. After a failure, keep the copies: the next release is tested with them. They have to go in the end, because a copy can unlock your saved alert settings.

On a virtual machine, delete the snapshot from table 1, or the whole machine. On a real computer there are two folders to delete. Run the commands, or use the file manager and then empty the Bin.

| System               | The copy from table 1                                  | The test release's data, renamed in row 3.3, 3.4 or 3.5                                      |
| -------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| macOS                | `rm -r ~/price-check-v0.1.5-data`                      | `rm -r ~/Library/"Application Support"/price-check-rc-data`                                  |
| Windows (PowerShell) | `Remove-Item -Recurse "$HOME\price-check-v0.1.5-data"` | `Remove-Item -Recurse "$env:APPDATA\price-check-rc-data"`                                    |
| Linux                | `rm -r ~/price-check-v0.1.5-data`                      | `rm -r ~/.config/price-check-rc-data`, or the same name in `$XDG_CONFIG_HOME` if that is set |

**Check the name first.** Each folder you delete ends in `-data`. The folder called just `price-check` is the app's own, and it must stay.

Passed: the copies and snapshots are gone from every computer, and the app still opens with its watches. Under Computer, name each one you did, for example `real, macOS 27 and Windows 11`.

## If a self-update fails

This applies when the update from v0.1.5 fails on any system, or loses data.

1. **Michal** tells Claude which system it was and what happened, and writes `failed` in the row.
2. **Claude** turns the v0.2.5 release into a draft at once, before looking for the cause:

   ```sh
   gh release edit v0.2.5 --repo Rivil/price-check --draft=true
   curl -sIL -o /dev/null -w '%{url_effective}\n' https://github.com/Rivil/price-check/releases/latest
   ```

   The last line should end in `v0.1.5` again. From then on no app is offered v0.2.5. An app that has already downloaded it can still install it the next time it quits.

3. **Claude** ships the fix as v0.2.6, with its own test release and its own copy of this checklist. The `v0.2.5` tag is never moved or used again.
