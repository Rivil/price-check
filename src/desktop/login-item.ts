// Start at login (spec c-6, decision login_start): on by default, registered once on
// a packaged first launch and never re-asserted, so a user's opt-out in the OS
// settings sticks. A marker file in userData records that the one registration
// happened. It is written before the OS call, and if it fails nothing is registered:
// an entry left on without one would be registered again after an opt-out. A failed
// OS call takes the marker back, so the next launch retries. The tray toggle writes it
// too, so the user's choice counts as the registration. Unpackaged dev and e2e runs
// never register anything, not even from the tray toggle: they would register the bare
// electron binary.
//
// macOS and Windows use Electron's login-item API. Linux (which that API does not
// cover) gets an XDG autostart entry. isEnabled always reads the live OS state, never
// the marker.
//
// An update can leave the AppImage under a new name (price-check-0.1.5-… becomes
// price-check-0.2.5-…), and the entry naming a file that is gone. So a later launch of
// an AppImage points an enabled entry whose program no longer exists at the running
// file (repointStaleEntry). It only ever edits an entry that is there and on, so an
// opt-out still sticks, and one whose program still exists is left to that copy.
//
// A login launch is tray-only. It is detected by '--login-launch' in argv on every
// OS (Windows and Linux register with it; on macOS the API ignores args, so there the
// flag is only the e2e seam) and, on macOS, by getLoginItemSettings().wasOpenedAtLogin.
// Electron 45 derives that from the launch Apple event (kAEOpenApplication carrying
// keyAELaunchedAsLogInItem), read in applicationDidFinishLaunching; whether macOS 13+
// still sends that for an SMAppService main-app login item is unconfirmed, so a miss
// there shows the window at login rather than breaking anything.
//
// Runs in the Electron main bundle: Electron is injected structurally, no import.
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

export const LOGIN_LAUNCH_ARG = '--login-launch';
export const MARKER_FILE_NAME = 'login-item-registered';
export const AUTOSTART_FILE_NAME = 'price-check.desktop';
const APP_NAME = 'Price Check';

/** The slice of Electron's app this module uses. */
export type LoginItemApp = {
	readonly isPackaged: boolean;
	setLoginItemSettings(settings: { openAtLogin: boolean; args?: string[] }): void;
	getLoginItemSettings(options?: { args?: string[] }): {
		openAtLogin: boolean;
		wasOpenedAtLogin: boolean;
	};
};

export type LoginItemDeps = {
	app: LoginItemApp;
	platform: NodeJS.Platform;
	argv: readonly string[];
	env: NodeJS.ProcessEnv;
	/** process.execPath: the packaged binary (on an AppImage, its per-run mount path). */
	execPath: string;
	/** os.homedir(), for the ~/.config fallback. */
	homeDir: string;
	userData: string;
};

export type RegisterOutcome =
	| { status: 'registered' }
	| { status: 'already-registered' }
	| { status: 'unpackaged' }
	| { status: 'failed'; error: unknown };

export type LoginItem = {
	/**
	 * Registers on a packaged first launch; never throws, never re-asserts. On a later
	 * launch of a Linux AppImage, repoints an enabled entry whose program is gone.
	 */
	ensureRegisteredOnce(): RegisterOutcome;
	/** True when this process was started by the OS at login. */
	isLoginLaunch(): boolean;
	/** The OS's current start-at-login state for this app. */
	isEnabled(): boolean;
	/**
	 * Adds or removes the OS registration and records the choice in the marker. Throws if
	 * the OS call fails. Turning on also throws, before any OS call, if the marker can't be
	 * written; turning off goes ahead without it.
	 */
	setEnabled(enabled: boolean): void;
};

/** $XDG_CONFIG_HOME/autostart (a relative value is ignored, per the XDG spec), else ~/.config/autostart. */
export function autostartDir(env: NodeJS.ProcessEnv, homeDir: string): string {
	const configHome = env.XDG_CONFIG_HOME;
	const base = configHome && isAbsolute(configHome) ? configHome : join(homeDir, '.config');
	return join(base, 'autostart');
}

/**
 * One Exec argument, quoted per the Desktop Entry spec: inside double quotes, `"`,
 * `` ` ``, `$` and `\` are backslash-escaped; then the value-level string escapes
 * apply (so each backslash is doubled again), and `%` becomes `%%` (field codes).
 */
export function quoteExecArg(arg: string): string {
	const quoted = `"${arg.replace(/["`$\\]/g, '\\$&')}"`;
	return quoted
		.replace(/\\/g, '\\\\')
		.replace(/\n/g, '\\n')
		.replace(/\t/g, '\\t')
		.replace(/\r/g, '\\r')
		.replace(/%/g, '%%');
}

/**
 * The autostart entry. On an AppImage the binary runs from a per-run /tmp/.mount_*
 * dir, so the entry points at $APPIMAGE, the file the user actually has.
 */
export function autostartEntry(env: NodeJS.ProcessEnv, execPath: string): string {
	const appImage = env.APPIMAGE?.trim();
	const target = appImage ? appImage : execPath;
	return [
		'[Desktop Entry]',
		'Type=Application',
		'Version=1.0',
		`Name=${APP_NAME}`,
		'Comment=Checks watched prices in the background',
		`Exec=${quoteExecArg(target)} ${LOGIN_LAUNCH_ARG}`,
		'Terminal=false',
		'X-GNOME-Autostart-enabled=true',
		''
	].join('\n');
}

/** An entry the desktop disabled in place instead of deleting it. */
function entryDisabled(contents: string): boolean {
	return /^\s*(Hidden\s*=\s*true|X-GNOME-Autostart-enabled\s*=\s*false)\s*$/m.test(contents);
}

/**
 * The program (first argument) of a raw Exec value, undoing quoteExecArg's escapes, and
 * the index in `raw` just past it. Null for anything the Desktop Entry spec does not
 * allow, field codes in the program included: a value this cannot read is not ours to
 * rewrite.
 */
function execProgram(raw: string): { program: string; end: number } | null {
	// The value-level string escapes, each character keeping where it ends in `raw`.
	const chars: { char: string; end: number }[] = [];
	const plain: Record<string, string> = { '\\': '\\', s: ' ', n: '\n', t: '\t', r: '\r' };
	for (let i = 0; i < raw.length; i++) {
		let char = raw[i];
		if (char === '\\') {
			char = plain[raw[++i]];
			if (char === undefined) return null;
		}
		chars.push({ char, end: i + 1 });
	}

	const quoted = chars[0]?.char === '"';
	let program = '';
	let at = quoted ? 1 : 0;
	for (; at < chars.length; at++) {
		let { char } = chars[at];
		if (quoted ? char === '"' : char === ' ') break;
		if (char === '%') {
			if (chars[++at]?.char !== '%') return null;
		} else if (quoted && char === '\\') {
			char = chars[++at]?.char;
			if (char === undefined || !'"`$\\'.includes(char)) return null;
		} else if ((quoted ? /[`$]/ : /[\s"'\\><~|&;$*?#()`]/).test(char)) {
			return null;
		}
		program += char;
	}
	if (quoted) {
		// The closing quote, which must end the argument.
		if (at === chars.length) return null;
		at++;
		if (at < chars.length && chars[at].char !== ' ') return null;
	}
	return program === '' ? null : { program, end: chars[at - 1].end };
}

/**
 * `contents` with its Exec program replaced by `appImage`, or null when there is nothing
 * to repoint: no single readable Exec, or a program that still exists. Arguments the
 * user added stay, and every other line keeps its bytes.
 */
function repointedEntry(contents: string, appImage: string): string | null {
	const lines = contents.split('\n');
	// Another group ([Desktop Action …]) can hold an Exec of its own.
	const start = lines.findIndex((line) => line.trim() === '[Desktop Entry]');
	if (start === -1) return null;
	const next = lines.findIndex((line, i) => i > start && line.startsWith('['));
	const end = next === -1 ? lines.length : next;
	const execs = lines.flatMap((line, i) => {
		const match = i > start && i < end ? /^(Exec[ \t]*=[ \t]*)(.*?)(\s*)$/.exec(line) : null;
		return match ? [{ i, key: match[1], value: match[2], tail: match[3] }] : [];
	});
	if (execs.length !== 1) return null;

	const [{ i, key, value, tail }] = execs;
	const parsed = execProgram(value);
	// A bare name is looked up in PATH, so its file cannot be called gone.
	if (parsed === null || !isAbsolute(parsed.program)) return null;
	// Throws on any answer but 'no such file': an unreachable one may still exist.
	if (statSync(parsed.program, { throwIfNoEntry: false }) !== undefined) return null;

	let args = value.slice(parsed.end);
	if (!args.split(' ').includes(LOGIN_LAUNCH_ARG)) args = ` ${LOGIN_LAUNCH_ARG}${args}`;
	lines[i] = `${key}${quoteExecArg(appImage)}${args}${tail}`;
	return lines.join('\n');
}

/**
 * Points the autostart entry at `appImage` when it is on and its program is gone.
 * Written to a temp file and renamed over, so the entry is never cut off; throws when a
 * file operation fails, with the entry as it was.
 */
function repointStaleEntry(autostartFile: string, appImage: string): void {
	if (!existsSync(autostartFile)) return;
	// Through a symlink (a dotfiles repo), so the rename replaces the file, not the link.
	const file = realpathSync(autostartFile);
	const bytes = readFileSync(file);
	const contents = bytes.toString('utf8');
	// Not UTF-8: writing it back would change bytes outside the Exec line.
	if (!Buffer.from(contents, 'utf8').equals(bytes)) return;
	if (entryDisabled(contents)) return;
	const repointed = repointedEntry(contents, appImage);
	if (repointed === null) return;

	// Not named *.desktop, so a leftover would never be started at login.
	const temp = join(dirname(file), `.${AUTOSTART_FILE_NAME}.${process.pid}.tmp`);
	try {
		// Flushed, or a power cut after the rename could leave an empty entry.
		writeFileSync(temp, repointed, { encoding: 'utf8', flush: true });
		chmodSync(temp, statSync(file).mode & 0o777);
		renameSync(temp, file);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

/** Undoes a half-done step; a failure here must not hide the error that led to it. */
function removeQuietly(file: string): void {
	try {
		rmSync(file, { force: true });
	} catch {
		// The caller reports its own error.
	}
}

export function createLoginItem(deps: LoginItemDeps): LoginItem {
	const { app, platform, argv, env, execPath, homeDir, userData } = deps;
	const markerFile = join(userData, MARKER_FILE_NAME);
	const autostartFile = join(autostartDir(env, homeDir), AUTOSTART_FILE_NAME);
	const usesElectronApi = platform === 'darwin' || platform === 'win32';
	// Windows compares the registered args too: without them, get reports false and
	// set(false) leaves the registry entry in place.
	const loginArgs = platform === 'win32' ? { args: [LOGIN_LAUNCH_ARG] } : {};

	function osEnabled(): boolean {
		if (usesElectronApi) return app.getLoginItemSettings(loginArgs).openAtLogin;
		if (!existsSync(autostartFile)) return false;
		return !entryDisabled(readFileSync(autostartFile, 'utf8'));
	}

	function osSet(enabled: boolean): void {
		if (usesElectronApi) {
			app.setLoginItemSettings({ openAtLogin: enabled, ...loginArgs });
			return;
		}
		if (enabled) {
			mkdirSync(autostartDir(env, homeDir), { recursive: true });
			const hadEntry = existsSync(autostartFile);
			try {
				writeFileSync(autostartFile, autostartEntry(env, execPath), 'utf8');
			} catch (error) {
				// A new entry cut off half-way would still read as on.
				if (!hadEntry) removeQuietly(autostartFile);
				throw error;
			}
		} else {
			rmSync(autostartFile, { force: true });
		}
	}

	function writeMarker(): void {
		mkdirSync(userData, { recursive: true });
		writeFileSync(markerFile, `${new Date().toISOString()}\n`, 'utf8');
	}

	return {
		ensureRegisteredOnce() {
			if (!app.isPackaged) return { status: 'unpackaged' };
			if (existsSync(markerFile)) {
				const appImage = env.APPIMAGE?.trim();
				if (platform === 'linux' && appImage) {
					try {
						repointStaleEntry(autostartFile, appImage);
					} catch {
						// The entry is as it was; the next launch tries again.
					}
				}
				return { status: 'already-registered' };
			}
			try {
				writeMarker();
				osSet(true);
				return { status: 'registered' };
			} catch (error) {
				// Also a marker cut off half-way: any file there would stop the retry.
				removeQuietly(markerFile);
				return { status: 'failed', error };
			}
		},

		isLoginLaunch() {
			if (argv.includes(LOGIN_LAUNCH_ARG)) return true;
			// An unpackaged run is never registered, so only the flag can mark it.
			if (platform !== 'darwin' || !app.isPackaged) return false;
			try {
				return app.getLoginItemSettings().wasOpenedAtLogin === true;
			} catch {
				return false;
			}
		},

		isEnabled() {
			if (!app.isPackaged) return false;
			return osEnabled();
		},

		setEnabled(enabled) {
			if (!app.isPackaged) return;
			const hadMarker = existsSync(markerFile);
			if (enabled) {
				try {
					if (!hadMarker) writeMarker();
					osSet(true);
				} catch (error) {
					// Not on, so the next launch may still register.
					if (!hadMarker) removeQuietly(markerFile);
					throw error;
				}
				return;
			}
			if (!hadMarker) {
				try {
					writeMarker();
				} catch {
					// Turning off still goes to the OS. With no marker, though, a later launch
					// that can write one registers again.
				}
			}
			// If this throws, the marker stays: the user has said no.
			osSet(false);
		}
	};
}
