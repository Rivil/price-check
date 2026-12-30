# price-check

A desktop app that watches Amazon product prices for you and sends a notification when one drops to your target price. Every check runs on your own computer, from your own internet connection. There's no account to make and no service in the middle. The one thing the app can send to its developer is an error report, and only if you say yes: see [Error reports](#error-reports).

amazon.co.uk first. The shop integration is pluggable, so other shops can follow.

This tool fetches public Amazon product pages. Amazon's Conditions of Use restrict automated access, so you run it at your own risk.

## Install and use

Download the file for your computer from the [GitHub Releases page](https://github.com/Rivil/price-check/releases): the `.dmg` for macOS, the `.exe` for Windows or the `.AppImage` for Linux. The release's `.zip` and `.yml` files are for automatic updates, so you can ignore them.

### macOS

Open the `.dmg` and drag Price Check into Applications. There's one download for every Mac: it runs natively on both Apple silicon and Intel. The app is signed and notarised by Apple, so it opens normally.

### Windows

Run the installer (`.exe`). It installs price-check for your user account only, so it needs no administrator rights. The app isn't signed for Windows, so Microsoft Defender SmartScreen shows a warning the first time. Click **More info**, then **Run anyway**.

### Linux

The AppImage runs on 64-bit Intel and AMD PCs (x86_64).

If the app says **Some checks are limited on this computer**, see step 3. The commands there are only for Ubuntu 24.04 and later. On other Linux systems, the message means that the system doesn't allow the app's security sandbox. We haven't tried those systems, so we can't say how to change it there.

1. Install FUSE 2, which AppImages need to start. On Ubuntu 22.04 that's `sudo apt install libfuse2`. On Ubuntu 24.04 and later the package is called `libfuse2t64`: `sudo apt install libfuse2t64`.
2. Make the file executable with `chmod +x price-check-*.AppImage`, then run it.
3. On Ubuntu 24.04 and later, the app opens but says **Some checks are limited on this computer**. A part of Ubuntu called AppArmor blocks something the app's security sandbox needs. Without the sandbox, the app doesn't open Amazon pages in a browser. Simple price checks still run, but if Amazon blocks one or shows a captcha, the app can't get past it. Product pictures are left out too. To lift the limit, open a terminal and use the commands below.

   **Warning:** this command changes a security setting for your whole computer, not just for this app. Ubuntu uses the setting to limit what every program can do. The change lasts until you restart.

   ```sh
   sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
   ```

   Then choose **Quit** from the app's tray icon menu, and open the app again. The app only checks the setting when it starts, so closing the window isn't enough. The message should be gone.

   After you restart the computer, the app is limited again, also when it [starts by itself at login](#start-at-login). Run the command again, then quit the app and open it again.

   To undo the change without restarting the computer, run this command. The app is limited again the next time it starts.

   ```sh
   sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1
   ```

   If you want the app to work in full after every restart, you can keep the setting.

   **Warning:** this command also changes the setting for your whole computer, and the change stays until you undo it. It takes effect the next time you restart.

   ```sh
   echo 'kernel.apparmor_restrict_unprivileged_userns=0' | sudo tee /etc/sysctl.d/60-apparmor-userns.conf
   ```

   To undo it, delete the file and switch Ubuntu's limit back on. The app is limited again the next time it starts.

   ```sh
   sudo rm /etc/sysctl.d/60-apparmor-userns.conf
   sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1
   ```

### Add your first watch

1. Copy the link of a product page on amazon.co.uk.
2. In price-check, paste the link and set your **target price**.
3. That's it. The app checks the price every few hours and notifies you when it reaches your target.

### When Amazon asks if you're a robot

Amazon sometimes answers a price check with a robot check instead of the product page. The app then tries again in a small browser of its own, which stays hidden. It opens only amazon.co.uk pages and keeps its own Amazon cookies, separate from the browser you use. If Amazon shows only a "continue shopping" button, the app presses it once.

If Amazon shows a picture of letters to type in, the app reads the letters itself, on your computer, and submits them. The picture is sent to no other service. The app tries at most two pictures. It never signs in, and it fills in no other form.

If that doesn't work, or Amazon shows any other kind of check, the app needs you:

- You get one notification, **Amazon needs you to solve a captcha**, as long as the Desktop card is on in your alert settings. The app also shows a **Solve captcha** button.
- Click either one. Amazon's page opens in a window of its own, where you solve the captcha. The window closes by itself when you're done, and the watches that were waiting are checked straight away.
- Until then, price checks are paused. You can still add a watch with a full product link, and it's checked once the captcha is solved. Once every 24 hours the app looks whether Amazon still asks, and carries on by itself if it doesn't.

The letter shapes the app compares the picture with come from the [amazoncaptcha](https://github.com/a-maliarov/amazoncaptcha) project by Anatolii Maliarov, used under the [MIT licence](src/desktop/assets/captcha-letters.LICENSE.txt).

### Start at login

Price Check starts by itself when you log in to your computer, so your prices keep getting checked. This is on by default: the app switches it on the first time you open it.

At login the app starts in the background, without opening its window. Look for its icon in the tray, or in the menu bar on a Mac. On some Macs the window may open too. To open the window yourself, choose **Open** from the icon's menu.

To turn it off, open the icon's menu and untick **Start at login**. The app won't switch it back on by itself. Tick it again if you change your mind.

On Ubuntu 24.04 and later, the app also starts by itself after a restart, but some checks are limited unless you keep the setting from step 3 of the [Linux steps](#linux).

### Updates

The app downloads new releases in the background and tells you when one is ready. Choose **Restart to update** from its tray or menu bar icon, or let it install the next time you quit. Closing the window keeps it running in the tray or menu bar, so your prices keep getting checked.

## Error reports

Error reports are off until you say yes. The app asks once, in its window, with two buttons: **Send reports** and **Don't send**. Until you answer, nothing is sent.

If you say yes and something goes wrong, the app sends a report to its developer. It includes what went wrong and where in the app's code, the app version, and your operating system and processor type. For a failed check, it also includes the shop and the product ID, which shows what you're tracking. It never includes your alert settings, passwords or page contents. Your IP address isn't stored with the report, but the server's web logs and their backups can keep it for several months. Nothing is sent when nothing goes wrong.

To change your answer, open **Settings**. A copy you build yourself from this source never asks and never sends: its Settings page says reports aren't available in this build.

To pass on the same details yourself instead, choose **Save diagnostics to a file** in Settings. You can also save them from the error the app shows when it can't start. The file holds the recent errors with the same details a report would, and saving it sends nothing.

## Development

Built with Electron, SvelteKit (Svelte 5, adapter-node), Drizzle ORM on SQLite (libsql), TypeScript and pnpm. Everything runs with the native Node toolchain.

```sh
pnpm install
pnpm exec playwright install chromium   # browser for component and e2e tests
cp .env.example .env                    # then set ALERTS_ENCRYPTION_KEY (openssl rand -base64 32)
pnpm db:migrate
pnpm dev                                # http://localhost:5173, no sign-in
```

| Task          | Command                |
| ------------- | ---------------------- |
| Unit tests    | `pnpm test:unit --run` |
| e2e tests     | `pnpm test:e2e`        |
| Typecheck     | `pnpm check`           |
| Lint          | `pnpm lint`            |
| Format        | `pnpm format`          |
| Migrate       | `pnpm db:migrate`      |
| New migration | `pnpm db:generate`     |
| CI policy     | `pnpm ci:policy`       |

Tests never hit live shop sites: shop adapters are tested against recorded HTML fixtures.

Every pull request runs lint, typecheck, the workflow policy check, a gitleaks secret scan, and the unit and e2e tests on Linux, macOS and Windows.

## Licence

[GNU Affero General Public License v3.0 or later](LICENSE). You can use, modify and share this program. If you distribute a modified version, or run one that other people use over a network, you must make its source code available to them under the same licence.

This program comes with no warranty. See the licence for details.
