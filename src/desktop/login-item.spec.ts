import type { App } from 'electron';
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import {
	AUTOSTART_FILE_NAME,
	LOGIN_LAUNCH_ARG,
	MARKER_FILE_NAME,
	autostartDir,
	autostartEntry,
	createLoginItem,
	quoteExecArg,
	type LoginItemApp,
	type LoginItemDeps
} from './login-item.ts';

// Lets a test fail one of login-item.ts's own file calls, or see which paths it used.
// `before` runs ahead of the real call and may throw in its place.
const fsHook = vi.hoisted(() => ({
	before: undefined as undefined | ((call: string, path: string) => void)
}));

vi.mock('node:fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs')>();
	const hooked = <A extends unknown[], R>(call: string, real: (...args: A) => R) =>
		((...args: A): R => {
			fsHook.before?.(call, String(args[0]));
			return real(...args);
		}) as unknown;
	return {
		...actual,
		existsSync: hooked('existsSync', actual.existsSync),
		readFileSync: hooked('readFileSync', actual.readFileSync as (...a: unknown[]) => unknown),
		realpathSync: hooked('realpathSync', actual.realpathSync),
		renameSync: hooked('renameSync', actual.renameSync),
		statSync: hooked('statSync', actual.statSync as (...a: unknown[]) => unknown),
		writeFileSync: hooked('writeFileSync', actual.writeFileSync)
	};
});

// Compile-time only (pnpm check): the real Electron app must satisfy the slice
// main.ts passes in.
const realAppFits = (app: App): LoginItemApp => app;
void realAppFits;

type SetCall = { openAtLogin: boolean; args?: string[] };

/**
 * Electron's login-item API as the OS behaves. On Windows the registry entry is
 * keyed by path + args: get without the registered args reports false, and set(false)
 * with other args leaves the entry in place.
 */
class FakeApp implements LoginItemApp {
	setCalls: SetCall[] = [];
	getCalls = 0;
	registered = false;
	registeredArgs: string[] = [];
	wasOpenedAtLogin = false;
	throwOnSet = false;
	throwOnGet = false;

	constructor(
		readonly isPackaged: boolean,
		private readonly platform: NodeJS.Platform
	) {}

	private argsMatch(args: string[] | undefined): boolean {
		if (this.platform !== 'win32') return true;
		return JSON.stringify(args ?? []) === JSON.stringify(this.registeredArgs);
	}

	setLoginItemSettings(settings: SetCall): void {
		this.setCalls.push(settings);
		if (this.throwOnSet) throw new Error('login item registration failed');
		if (settings.openAtLogin) {
			this.registered = true;
			this.registeredArgs = settings.args ?? [];
		} else if (this.argsMatch(settings.args)) {
			this.registered = false;
		}
	}

	getLoginItemSettings(options?: { args?: string[] }) {
		this.getCalls++;
		if (this.throwOnGet) throw new Error('SMAppService unavailable');
		return {
			openAtLogin: this.registered && this.argsMatch(options?.args),
			wasOpenedAtLogin: this.wasOpenedAtLogin
		};
	}
}

let root: string;
let home: string;
let userData: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'apc-login-'));
	home = join(root, 'home');
	userData = join(root, 'userData');
	mkdirSync(home, { recursive: true });
});

afterEach(() => {
	fsHook.before = undefined;
	removeTempDir(root);
});

const EXEC_PATH = '/opt/Price Check/price-check';

function setup(
	platform: NodeJS.Platform,
	opts: { packaged?: boolean; argv?: string[]; env?: NodeJS.ProcessEnv; execPath?: string } = {}
) {
	const app = new FakeApp(opts.packaged ?? true, platform);
	const deps: LoginItemDeps = {
		app,
		platform,
		argv: opts.argv ?? [EXEC_PATH],
		env: opts.env ?? {},
		execPath: opts.execPath ?? EXEC_PATH,
		homeDir: home,
		userData
	};
	return { app, item: createLoginItem(deps), deps };
}

const markerFile = () => join(userData, MARKER_FILE_NAME);
const linuxEntry = () => join(home, '.config', 'autostart', AUTOSTART_FILE_NAME);

/** The Exec line's arguments as a Desktop Entry parser reads them back. */
function parseExec(entry: string): string[] {
	const line = entry.split('\n').find((l) => l.startsWith('Exec='));
	if (!line) throw new Error('no Exec line');
	// 1. String-value escapes (applied before quoting, per the spec).
	const value = line
		.slice('Exec='.length)
		.replace(/\\([\\snrt])/g, (_, c: string) =>
			c === '\\' ? '\\' : c === 's' ? ' ' : c === 'n' ? '\n' : c === 't' ? '\t' : '\r'
		);
	// 2. Quoting, field-code escapes outside it.
	const args: string[] = [];
	let i = 0;
	while (i < value.length) {
		if (value[i] === ' ') {
			i++;
			continue;
		}
		let arg = '';
		if (value[i] === '"') {
			i++;
			while (value[i] !== '"') {
				if (i >= value.length) throw new Error('unterminated quote');
				if (value[i] === '\\') {
					const next = value[i + 1];
					if (!'"`$\\'.includes(next)) throw new Error(`bad escape \\${next}`);
					arg += next;
					i += 2;
				} else if (value[i] === '%') {
					if (value[i + 1] !== '%') throw new Error('field code in a quoted arg');
					arg += '%';
					i += 2;
				} else {
					arg += value[i++];
				}
			}
			i++;
		} else {
			while (i < value.length && value[i] !== ' ') {
				if (/["`$\\ ]/.test(value[i])) throw new Error(`reserved char unquoted: ${value[i]}`);
				arg += value[i++];
			}
		}
		args.push(arg);
	}
	return args;
}

describe('ensureRegisteredOnce, packaged first launch', () => {
	it('darwin: registers once with openAtLogin true and writes the marker', () => {
		const { app, item } = setup('darwin');

		expect(item.ensureRegisteredOnce()).toEqual({ status: 'registered' });

		expect(app.setCalls).toEqual([{ openAtLogin: true }]);
		expect(existsSync(markerFile())).toBe(true);
	});

	it('win32: registers once with args [--login-launch] and writes the marker', () => {
		const { app, item } = setup('win32');

		expect(item.ensureRegisteredOnce()).toEqual({ status: 'registered' });

		expect(app.setCalls).toEqual([{ openAtLogin: true, args: [LOGIN_LAUNCH_ARG] }]);
		expect(existsSync(markerFile())).toBe(true);
		expect(item.isEnabled()).toBe(true);
	});

	it('linux: writes the autostart entry and the marker, never calls the Electron API', () => {
		const { app, item } = setup('linux');

		expect(item.ensureRegisteredOnce()).toEqual({ status: 'registered' });

		expect(app.setCalls).toEqual([]);
		expect(parseExec(readFileSync(linuxEntry(), 'utf8'))).toEqual([EXEC_PATH, LOGIN_LAUNCH_ARG]);
		expect(existsSync(markerFile())).toBe(true);
	});

	it('linux: honours an absolute XDG_CONFIG_HOME and ignores a relative one', () => {
		const xdg = join(root, 'xdg');
		const { item } = setup('linux', { env: { XDG_CONFIG_HOME: xdg } });

		item.ensureRegisteredOnce();

		expect(existsSync(join(xdg, 'autostart', AUTOSTART_FILE_NAME))).toBe(true);
		expect(autostartDir({ XDG_CONFIG_HOME: 'relative/dir' }, home)).toBe(
			join(home, '.config', 'autostart')
		);
	});
});

describe('ensureRegisteredOnce never re-asserts over a user opt-out', () => {
	it.each(['darwin', 'win32'] as const)(
		'%s: marker present and OS reporting off: no set call',
		(platform) => {
			const first = setup(platform);
			first.item.ensureRegisteredOnce();
			first.item.setEnabled(false); // the user's opt-out, as the OS would record it

			const { app, item } = setup(platform);
			expect(item.isEnabled()).toBe(false);

			expect(item.ensureRegisteredOnce()).toEqual({ status: 'already-registered' });

			expect(app.setCalls).toEqual([]);
		}
	);

	it('linux: marker present and the entry gone: no file written', () => {
		setup('linux').item.ensureRegisteredOnce();
		expect(existsSync(linuxEntry())).toBe(true);
		rmSync(linuxEntry()); // the user's opt-out

		const { item } = setup('linux');
		expect(item.ensureRegisteredOnce()).toEqual({ status: 'already-registered' });

		expect(existsSync(linuxEntry())).toBe(false);
	});
});

describe('unpackaged runs never register', () => {
	it.each(['darwin', 'win32', 'linux'] as const)(
		'%s: ensureRegisteredOnce and setEnabled(true) touch nothing',
		(platform) => {
			const { app, item } = setup(platform, { packaged: false });

			expect(item.ensureRegisteredOnce()).toEqual({ status: 'unpackaged' });
			item.setEnabled(true);

			expect(app.setCalls).toEqual([]);
			expect(existsSync(markerFile())).toBe(false);
			expect(existsSync(linuxEntry())).toBe(false);
			expect(existsSync(join(home, '.config'))).toBe(false);
			expect(item.isEnabled()).toBe(false);
		}
	);
});

describe('linux autostart entry', () => {
	it('quotes a path with a space so it stays one argument', () => {
		const entry = autostartEntry({}, '/opt/Price Check/price-check');

		expect(entry).toContain('Exec="/opt/Price Check/price-check" --login-launch\n');
		expect(parseExec(entry)).toEqual(['/opt/Price Check/price-check', LOGIN_LAUNCH_ARG]);
	});

	it('escapes a double quote per the spec (quote escape, then string escape)', () => {
		const path = '/opt/a"b/price-check';
		const entry = autostartEntry({}, path);

		expect(entry).toContain('Exec="/opt/a\\\\"b/price-check" --login-launch\n');
		expect(parseExec(entry)).toEqual([path, LOGIN_LAUNCH_ARG]);
	});

	it.each([
		['backslash', '/opt/a\\b/price-check'],
		['dollar and backtick', '/opt/$HOME/`x`/price-check'],
		['percent', '/opt/100%/price-check'],
		['tab', '/opt/a\tb/price-check']
	])('round-trips a path with a %s', (_, path) => {
		expect(parseExec(autostartEntry({}, path))).toEqual([path, LOGIN_LAUNCH_ARG]);
	});

	it('uses $APPIMAGE, not the per-run mount path, when set', () => {
		const appImage = '/home/u/Apps/Price Check.AppImage';
		const { item } = setup('linux', {
			env: { APPIMAGE: appImage },
			execPath: '/tmp/.mount_PriceCabc123/price-check'
		});

		item.ensureRegisteredOnce();

		const entry = readFileSync(linuxEntry(), 'utf8');
		expect(parseExec(entry)).toEqual([appImage, LOGIN_LAUNCH_ARG]);
		expect(entry).not.toContain('.mount_');
	});

	it('quoteExecArg always quotes', () => {
		expect(quoteExecArg('/usr/bin/x')).toBe('"/usr/bin/x"');
	});

	it('is exactly the expected entry for a plain execPath, ending in a newline', () => {
		expect(autostartEntry({}, '/usr/bin/price-check')).toBe(
			[
				'[Desktop Entry]',
				'Type=Application',
				'Version=1.0',
				'Name=Price Check',
				'Comment=Checks watched prices in the background',
				'Exec="/usr/bin/price-check" --login-launch',
				'Terminal=false',
				'X-GNOME-Autostart-enabled=true',
				''
			].join('\n')
		);
	});

	it('writes exactly that entry to the autostart file on registration', () => {
		const { item } = setup('linux', { execPath: '/usr/bin/price-check' });

		item.ensureRegisteredOnce();

		expect(readFileSync(linuxEntry(), 'utf8')).toBe(autostartEntry({}, '/usr/bin/price-check'));
	});

	it.each([
		['newline', '/opt/a\nb/price-check', '"/opt/a\\nb/price-check"'],
		['carriage return', '/opt/a\rb/price-check', '"/opt/a\\rb/price-check"']
	])('escapes a %s as backslash + letter and round-trips it', (_, path, quoted) => {
		expect(quoteExecArg(path)).toBe(quoted);
		const entry = autostartEntry({}, path);
		expect(entry.split('\n')).toHaveLength(9); // no line break leaked into the entry
		expect(parseExec(entry)).toEqual([path, LOGIN_LAUNCH_ARG]);
	});

	it('falls back to execPath when APPIMAGE is whitespace only', () => {
		expect(parseExec(autostartEntry({ APPIMAGE: '  \t ' }, EXEC_PATH))).toEqual([
			EXEC_PATH,
			LOGIN_LAUNCH_ARG
		]);
	});

	it('trims whitespace around APPIMAGE', () => {
		const appImage = '/home/u/Apps/PriceCheck.AppImage';
		expect(parseExec(autostartEntry({ APPIMAGE: ` ${appImage}\n` }, EXEC_PATH))).toEqual([
			appImage,
			LOGIN_LAUNCH_ARG
		]);
	});
});

describe('isLoginLaunch', () => {
	it.each(['win32', 'linux', 'darwin'] as const)('%s: true with --login-launch in argv', (p) => {
		expect(setup(p, { argv: [EXEC_PATH, LOGIN_LAUNCH_ARG] }).item.isLoginLaunch()).toBe(true);
	});

	it.each(['win32', 'linux', 'darwin'] as const)('%s: false for a plain launch', (p) => {
		expect(setup(p).item.isLoginLaunch()).toBe(false);
	});

	it('darwin: true when the OS reports wasOpenedAtLogin', () => {
		const { app, item } = setup('darwin');
		app.wasOpenedAtLogin = true;

		expect(item.isLoginLaunch()).toBe(true);
	});

	it('darwin: an unpackaged run with --login-launch is a login launch (e2e seam)', () => {
		const { item } = setup('darwin', { packaged: false, argv: ['electron', LOGIN_LAUNCH_ARG] });

		expect(item.isLoginLaunch()).toBe(true);
	});

	it('darwin: a throwing getLoginItemSettings means a normal launch, not a crash', () => {
		const { app, item } = setup('darwin');
		app.throwOnGet = true;

		expect(item.isLoginLaunch()).toBe(false);
	});

	it('win32 and linux ignore wasOpenedAtLogin', () => {
		for (const p of ['win32', 'linux'] as const) {
			const { app, item } = setup(p);
			app.wasOpenedAtLogin = true;
			expect(item.isLoginLaunch()).toBe(false);
		}
	});
});

describe('isEnabled / setEnabled (the tray toggle)', () => {
	it.each(['darwin', 'win32'] as const)('%s: isEnabled reads the OS, not the marker', (p) => {
		const { app, item } = setup(p);
		mkdirSync(userData, { recursive: true });
		writeFileSync(markerFile(), ''); // marker present, OS off
		expect(item.isEnabled()).toBe(false);

		app.registered = true;
		app.registeredArgs = p === 'win32' ? [LOGIN_LAUNCH_ARG] : [];
		rmSync(markerFile()); // OS on, marker gone
		expect(item.isEnabled()).toBe(true);
	});

	it('linux: isEnabled reads the entry, not the marker', () => {
		const { item } = setup('linux');
		mkdirSync(userData, { recursive: true });
		writeFileSync(markerFile(), '');
		expect(item.isEnabled()).toBe(false);

		item.setEnabled(true);
		rmSync(markerFile());
		expect(item.isEnabled()).toBe(true);
	});

	it('linux: an entry the desktop disabled in place reads as off', () => {
		const { item } = setup('linux');
		item.setEnabled(true);
		writeFileSync(linuxEntry(), readFileSync(linuxEntry(), 'utf8') + 'Hidden=true\n');

		expect(item.isEnabled()).toBe(false);
	});

	// Each line goes mid-entry (after Type=), replacing the stock
	// X-GNOME-Autostart-enabled=true line, so an end-of-input match cannot pass for
	// an end-of-line one.
	it.each([
		['Hidden=true', false],
		['Hidden = true', false],
		['  X-GNOME-Autostart-enabled =false  ', false],
		['X-GNOME-Autostart-enabled=false', false],
		['X-GNOME-Autostart-enabled = false', false],
		['NoHidden=true', true],
		['X-Hidden=true', true],
		['X-GNOME-Autostart-enabled=falsey', true]
	])('linux: an entry with %j reads as enabled=%s', (line, enabled) => {
		const { item } = setup('linux');
		item.setEnabled(true);
		const lines = readFileSync(linuxEntry(), 'utf8')
			.split('\n')
			.filter((l) => l !== 'X-GNOME-Autostart-enabled=true');
		lines.splice(lines.indexOf('Type=Application') + 1, 0, line);
		writeFileSync(linuxEntry(), lines.join('\n'));

		expect(item.isEnabled()).toBe(enabled);
	});

	it.each(['darwin', 'win32', 'linux'] as const)(
		'%s: an unpackaged run reads as off even when the OS reports it on',
		(p) => {
			const { app, item } = setup(p, { packaged: false });
			app.registered = true;
			app.registeredArgs = p === 'win32' ? [LOGIN_LAUNCH_ARG] : [];
			mkdirSync(join(home, '.config', 'autostart'), { recursive: true });
			writeFileSync(linuxEntry(), autostartEntry({}, EXEC_PATH));
			expect(app.getLoginItemSettings({ args: app.registeredArgs }).openAtLogin).toBe(true);

			expect(item.isEnabled()).toBe(false);
		}
	);

	it('win32: setEnabled(false) passes the registered args, so the entry is removed', () => {
		const { app, item } = setup('win32');
		item.ensureRegisteredOnce();

		item.setEnabled(false);

		expect(app.setCalls.at(-1)).toEqual({ openAtLogin: false, args: [LOGIN_LAUNCH_ARG] });
		expect(app.registered).toBe(false);
		expect(item.isEnabled()).toBe(false);
	});

	it.each(['darwin', 'win32', 'linux'] as const)('%s: off then on restores it', (p) => {
		const { item } = setup(p);
		item.ensureRegisteredOnce();

		item.setEnabled(false);
		expect(item.isEnabled()).toBe(false);
		if (p === 'linux') expect(existsSync(linuxEntry())).toBe(false);

		item.setEnabled(true);
		expect(item.isEnabled()).toBe(true);
		if (p === 'linux') {
			expect(parseExec(readFileSync(linuxEntry(), 'utf8'))).toEqual([EXEC_PATH, LOGIN_LAUNCH_ARG]);
		}
	});
});

describe('registration failures', () => {
	it.each(['darwin', 'win32'] as const)(
		'%s: a throwing setLoginItemSettings is reported, not thrown, and no marker',
		(p) => {
			const { app, item } = setup(p);
			app.throwOnSet = true;

			const outcome = item.ensureRegisteredOnce();

			expect(outcome.status).toBe('failed');
			expect(existsSync(markerFile())).toBe(false);

			app.throwOnSet = false; // the next launch retries
			const next = setup(p);
			expect(next.item.ensureRegisteredOnce()).toEqual({ status: 'registered' });
		}
	);

	it('linux: an unwritable autostart dir is reported, not thrown, and no marker', () => {
		const xdg = join(root, 'xdg-is-a-file');
		writeFileSync(xdg, ''); // mkdir <file>/autostart fails with ENOTDIR
		const { item } = setup('linux', { env: { XDG_CONFIG_HOME: xdg } });

		const outcome = item.ensureRegisteredOnce();

		expect(outcome.status).toBe('failed');
		expect(existsSync(markerFile())).toBe(false);
	});
});

describe('the marker and the login entry stay in step', () => {
	const PLATFORMS = ['darwin', 'win32', 'linux'] as const;

	/** Makes each write to `file` fail, after leaving `partial` in it when given. */
	function failWrites(file: string, partial?: string) {
		let writing = false;
		fsHook.before = (call, path) => {
			if (writing || call !== 'writeFileSync' || path !== file) return;
			if (partial !== undefined) {
				writing = true;
				writeFileSync(file, partial);
				writing = false;
			}
			throw Object.assign(new Error(`ENOSPC: ${basename(file)}`), { code: 'ENOSPC' });
		};
	}

	/** Makes the OS side of `item` fail to turn on, on each OS. */
	function failRegistering(app: FakeApp) {
		app.throwOnSet = true;
		failWrites(linuxEntry());
	}

	/** A next launch on the same OS state; the fake's registration carries over. */
	function relaunch(platform: NodeJS.Platform, before: FakeApp) {
		fsHook.before = undefined;
		const next = setup(platform);
		next.app.registered = before.registered;
		next.app.registeredArgs = before.registeredArgs;
		return { ...next, outcome: next.item.ensureRegisteredOnce() };
	}

	describe.each(PLATFORMS)('%s', (p) => {
		it.each([
			['not created', undefined],
			['cut off half-way', '2026-']
		])('first launch, marker %s: reported, not left on, retried', (_, partial) => {
			const { app, item } = setup(p);
			mkdirSync(userData, { recursive: true });
			failWrites(markerFile(), partial);

			expect(item.ensureRegisteredOnce()).toEqual({
				status: 'failed',
				error: expect.objectContaining({ code: 'ENOSPC' })
			});

			expect(item.isEnabled()).toBe(false);
			expect(existsSync(markerFile())).toBe(false);

			const next = relaunch(p, app);
			expect(next.outcome).toEqual({ status: 'registered' });
			expect(next.item.isEnabled()).toBe(true);
		});

		it('turned off in the app while the marker is missing: the next launch keeps it off', () => {
			const { app, item } = setup(p);
			item.ensureRegisteredOnce();
			rmSync(markerFile());

			item.setEnabled(false);

			const next = relaunch(p, app);
			expect(next.outcome).toEqual({ status: 'already-registered' });
			expect(next.item.isEnabled()).toBe(false);
		});

		it('turned on in the app while the marker is missing: a later opt-out in the OS sticks', () => {
			const { app, item } = setup(p);

			item.setEnabled(true);
			expect(item.isEnabled()).toBe(true);
			app.registered = false; // the user's opt-out in the OS settings
			rmSync(linuxEntry(), { force: true });

			const next = relaunch(p, app);
			expect(next.outcome).toEqual({ status: 'already-registered' });
			expect(next.item.isEnabled()).toBe(false);
		});

		it('registering fails: the marker is written first, then taken back, and retried', () => {
			const { app, item } = setup(p);
			failRegistering(app);
			const fail = fsHook.before;
			const written: string[] = [];
			fsHook.before = (call, path) => {
				if (call === 'writeFileSync') written.push(path);
				fail?.(call, path);
			};

			expect(item.ensureRegisteredOnce().status).toBe('failed');

			expect(written[0]).toBe(markerFile());
			expect(existsSync(markerFile())).toBe(false);
			expect(item.isEnabled()).toBe(false);
			expect(relaunch(p, app).outcome).toEqual({ status: 'registered' });
		});

		it.each([
			['not created', undefined],
			['cut off half-way', '2026-']
		])('turning on, marker %s: thrown, nothing registered, no marker', (_, partial) => {
			const { app, item } = setup(p);
			mkdirSync(userData, { recursive: true });
			failWrites(markerFile(), partial);

			expect(() => item.setEnabled(true)).toThrow(`ENOSPC: ${MARKER_FILE_NAME}`);

			expect(app.setCalls).toEqual([]);
			expect(existsSync(linuxEntry())).toBe(false);
			expect(existsSync(markerFile())).toBe(false);
		});

		it('turning off reaches the OS when the marker cannot be written', () => {
			const { item } = setup(p);
			item.setEnabled(true);
			rmSync(markerFile());
			failWrites(markerFile());

			item.setEnabled(false);

			expect(item.isEnabled()).toBe(false);
		});

		it('turning on fails: thrown, and a marker it wrote is taken back', () => {
			const { app, item } = setup(p);
			failRegistering(app);

			expect(() => item.setEnabled(true)).toThrow(/registration failed|ENOSPC/);

			expect(existsSync(markerFile())).toBe(false);
			expect(relaunch(p, app).outcome).toEqual({ status: 'registered' });
		});

		it('turning on fails: a marker that was there stays as it was', () => {
			const { app, item } = setup(p);
			mkdirSync(userData, { recursive: true });
			writeFileSync(markerFile(), 'earlier launch\n');
			failRegistering(app);

			expect(() => item.setEnabled(true)).toThrow(/registration failed|ENOSPC/);

			expect(readFileSync(markerFile(), 'utf8')).toBe('earlier launch\n');
		});

		it('turning off: a marker that was there stays as it was', () => {
			const { item } = setup(p);
			mkdirSync(userData, { recursive: true });
			writeFileSync(markerFile(), 'earlier launch\n');

			item.setEnabled(false);

			expect(readFileSync(markerFile(), 'utf8')).toBe('earlier launch\n');
		});

		it('turning off fails, and the marker too: the OS error is the one thrown', () => {
			const { app, item } = setup(p);
			app.throwOnSet = true;
			mkdirSync(linuxEntry(), { recursive: true }); // rm refuses a folder
			failWrites(markerFile());

			expect(() => item.setEnabled(false)).toThrow(
				p === 'linux' ? AUTOSTART_FILE_NAME : 'login item registration failed'
			);
		});

		it('turning off fails: thrown, and the choice is still recorded', () => {
			const { app, item } = setup(p);
			app.throwOnSet = true;
			mkdirSync(linuxEntry(), { recursive: true }); // rm refuses a folder

			expect(() => item.setEnabled(false)).toThrow();

			expect(existsSync(markerFile())).toBe(true);
		});
	});

	it('linux: a new entry cut off half-way is removed, so it does not read as on', () => {
		const { item } = setup('linux');
		failWrites(linuxEntry(), '[Desktop En');

		expect(item.ensureRegisteredOnce().status).toBe('failed');

		expect(existsSync(linuxEntry())).toBe(false);
		expect(existsSync(markerFile())).toBe(false);
	});

	it('linux: an entry that was already there is not removed when writing it fails', () => {
		const { item } = setup('linux');
		mkdirSync(dirname(linuxEntry()), { recursive: true });
		writeFileSync(linuxEntry(), 'mine');
		failWrites(linuxEntry());

		expect(item.ensureRegisteredOnce().status).toBe('failed');

		expect(readFileSync(linuxEntry(), 'utf8')).toBe('mine');
	});
});

describe('a later launch of a Linux AppImage', () => {
	const OLD = '/home/u/Apps/price-check-0.1.5-linux-x86_64.AppImage';
	const NEW = '/home/u/Apps/price-check-0.2.5-linux-x86_64.AppImage';
	const posixOnly = it.skipIf(process.platform === 'win32');
	// Root ignores directory permissions, so a read-only folder cannot be set up.
	const canLock = process.platform !== 'win32' && process.getuid?.() !== 0;

	/** The marker of an earlier launch, and `entry` as the autostart file when given. */
	function seed(entry?: string | Buffer) {
		mkdirSync(userData, { recursive: true });
		writeFileSync(markerFile(), 'earlier launch\n');
		if (entry === undefined) return;
		mkdirSync(dirname(linuxEntry()), { recursive: true });
		writeFileSync(linuxEntry(), entry);
	}

	const entryFor = (path: string) => autostartEntry({ APPIMAGE: path }, EXEC_PATH);
	const launch = (appImage = NEW) =>
		setup('linux', { env: { APPIMAGE: appImage } }).item.ensureRegisteredOnce();
	const readEntry = () => readFileSync(linuxEntry(), 'utf8');

	/** The entry is byte for byte `entry`, with no temp file left beside it. */
	function expectUntouched(entry: string | Buffer) {
		expect(readFileSync(linuxEntry()).equals(Buffer.from(entry))).toBe(true);
		expect(readdirSync(dirname(linuxEntry()))).toEqual([AUTOSTART_FILE_NAME]);
	}

	describe('renamed by an update', () => {
		it.each([
			['plain', OLD, NEW],
			['a space', '/home/u/My Apps/pc 0.1.5.AppImage', '/home/u/My Apps/pc 0.2.5.AppImage'],
			['%', '/home/u/100%/pc-0.1.5.AppImage', '/home/u/100%/pc-0.2.5.AppImage'],
			['"', '/home/u/a"b/pc-0.1.5.AppImage', '/home/u/a"b/pc-0.2.5.AppImage'],
			['$', '/home/u/$HOME/pc-0.1.5.AppImage', '/home/u/$HOME/pc-0.2.5.AppImage'],
			['$& and a backslash', '/home/u/$&\\/pc-0.1.5.AppImage', '/home/u/$&\\/pc-0.2.5.AppImage']
		])('points the entry at the new file, paths with %s', (_, oldPath, newPath) => {
			seed(entryFor(oldPath));

			expect(launch(newPath)).toEqual({ status: 'already-registered' });

			expect(parseExec(readEntry())).toEqual([newPath, LOGIN_LAUNCH_ARG]);
			expect(readEntry()).toBe(entryFor(newPath));
			expect(readdirSync(dirname(linuxEntry()))).toEqual([AUTOSTART_FILE_NAME]);
		});

		it('reads an unquoted Exec too, and adds a missing --login-launch', () => {
			seed('[Desktop Entry]\nExec=/home/u/pc-100%%.AppImage\n');

			launch();

			expect(parseExec(readEntry())).toEqual([NEW, LOGIN_LAUNCH_ARG]);
		});

		it.each([
			['unquoted, with arguments', '/home/u/gone --mine', [NEW, LOGIN_LAUNCH_ARG, '--mine']],
			['quoted, without arguments', '"/home/u/gone"', [NEW, LOGIN_LAUNCH_ARG]]
		])('reads an Exec that is %s', (_, exec, args) => {
			seed(`[Desktop Entry]\nExec=${exec}\n`);

			launch();

			expect(parseExec(readEntry())).toEqual(args);
		});

		it('reads an entry with Windows line endings, and keeps them', () => {
			const crlf = (entry: string) => entry.replaceAll('\n', '\r\n');
			seed(crlf(entryFor(OLD)));

			launch();

			expect(readEntry()).toBe(crlf(entryFor(NEW)));
		});

		it('a trimmed APPIMAGE is what the entry names', () => {
			seed(entryFor(OLD));

			launch(` ${NEW}\n`);

			expect(readEntry()).toBe(entryFor(NEW));
		});
	});

	describe('off stays off', () => {
		it('the entry is missing: none is created', () => {
			seed();

			expect(launch()).toEqual({ status: 'already-registered' });

			expect(existsSync(dirname(linuxEntry()))).toBe(false);
		});

		it.each([
			['Hidden=true', `${entryFor(OLD)}Hidden=true\n`],
			[
				'X-GNOME-Autostart-enabled=false',
				entryFor(OLD).replace('X-GNOME-Autostart-enabled=true', 'X-GNOME-Autostart-enabled=false')
			]
		])('%s: no byte changes', (line, entry) => {
			expect(entry).toContain(line);
			seed(entry);

			expect(launch()).toEqual({ status: 'already-registered' });

			expectUntouched(entry);
			expect(setup('linux', { env: { APPIMAGE: NEW } }).item.isEnabled()).toBe(false);
		});
	});

	describe('only Exec changes', () => {
		it("keeps the user's own keys, comments, other groups and line endings", () => {
			const around = (exec: string) =>
				[
					'# mine\r',
					'[Desktop Entry]',
					'Name=Price Check ü',
					'X-GNOME-Autostart-Delay=30',
					'TryExec=/home/u/mine',
					`Exec = ${exec}  \r`,
					'',
					'[Desktop Action other]',
					'Exec="/home/u/gone" --other',
					'no newline at the end'
				].join('\n');
			seed(around(`${quoteExecArg(OLD)} ${LOGIN_LAUNCH_ARG}`));

			launch();

			expect(readEntry()).toBe(around(`${quoteExecArg(NEW)} ${LOGIN_LAUNCH_ARG}`));
		});

		it('keeps arguments the user added to Exec', () => {
			seed(`[Desktop Entry]\nExec=${quoteExecArg(OLD)} --ozone-platform=x11 ${LOGIN_LAUNCH_ARG}\n`);

			launch();

			expect(parseExec(readEntry())).toEqual([NEW, '--ozone-platform=x11', LOGIN_LAUNCH_ARG]);
		});

		posixOnly('keeps the file mode, and a symlink to the entry stays a symlink', () => {
			seed(entryFor(OLD));
			const real = join(root, 'dotfiles.desktop');
			writeFileSync(real, entryFor(OLD));
			chmodSync(real, 0o600);
			rmSync(linuxEntry());
			symlinkSync(real, linuxEntry());

			launch();

			expect(lstatSync(linuxEntry()).isSymbolicLink()).toBe(true);
			expect(readFileSync(real, 'utf8')).toBe(entryFor(NEW));
			expect(statSync(real).mode & 0o777).toBe(0o600);
		});
	});

	it('a second copy does not take over: the old file still exists', () => {
		const existing = join(root, 'first copy.AppImage');
		writeFileSync(existing, '');
		seed(entryFor(existing));

		expect(launch()).toEqual({ status: 'already-registered' });

		expectUntouched(entryFor(existing));
	});

	// Windows allows none of the last three characters in a file name.
	posixOnly.each([
		['\\s', ' '],
		['\\n', '\n'],
		['\\t', '\t'],
		['\\r', '\r']
	])('a program that still exists is left alone, its path written with %s', (escape, char) => {
		const existing = join(root, `first${char}copy.AppImage`);
		writeFileSync(existing, '');
		const exec = quoteExecArg(existing).replace(' ', '\\s');
		expect(exec).toContain(`first${escape}copy`);
		const entry = `[Desktop Entry]\nExec=${exec} ${LOGIN_LAUNCH_ARG}\n`;
		seed(entry);

		launch();

		expectUntouched(entry);
	});

	posixOnly('a program that still exists is left alone, unquoted and without arguments', () => {
		const existing = join(root, 'first-copy.AppImage');
		writeFileSync(existing, '');
		const entry = `[Desktop Entry]\nExec=${existing}`;
		seed(entry);

		launch();

		expectUntouched(entry);
	});

	describe('repoint never stops startup', () => {
		it.each([
			['no Exec', '[Desktop Entry]\nName=Price Check\n'],
			['an empty Exec', '[Desktop Entry]\nExec=\n'],
			['an empty quoted program', '[Desktop Entry]\nExec="" --login-launch\n'],
			['two Exec lines', `${entryFor(OLD)}Exec=/home/u/gone\n`],
			['an Exec outside [Desktop Entry]', `[Other]\nExec=${quoteExecArg(OLD)}\n`],
			['an Exec with no group at all', 'Exec=/home/u/gone\n'],
			['an Exec above [Desktop Entry]', 'Exec=/home/u/gone\n[Desktop Entry]\nName=Price Check\n'],
			['an unterminated quote', '[Desktop Entry]\nExec="/home/u/gone --login-launch\n'],
			['text after the closing quote', '[Desktop Entry]\nExec="/home/u/gone"x\n'],
			['a bad string escape', '[Desktop Entry]\nExec="/home/u/\\gone"\n'],
			['a trailing backslash', '[Desktop Entry]\nExec=/home/u/gone\\\n'],
			['a bad quote escape', '[Desktop Entry]\nExec="/home/u/\\\\gone"\n'],
			['an unescaped $ in quotes', '[Desktop Entry]\nExec="/home/u/$gone"\n'],
			['a reserved character', "[Desktop Entry]\nExec='/home/u/gone'\n"],
			['a reserved character mid-path', '[Desktop Entry]\nExec=/home/u/gone;x\n'],
			['a field code', '[Desktop Entry]\nExec=/home/u/gone%f\n'],
			['a field code in quotes', '[Desktop Entry]\nExec="/home/u/gone%f"\n'],
			['a program looked up in PATH', '[Desktop Entry]\nExec=price-check-gone --login-launch\n'],
			['an empty file', ''],
			['bytes that are not UTF-8', Buffer.concat([Buffer.from(entryFor(OLD)), Buffer.from([0xff])])]
		])('%s: the entry is left alone', (_, entry) => {
			seed(entry);

			expect(launch()).toEqual({ status: 'already-registered' });

			expectUntouched(entry);
		});

		it('the entry is a folder', () => {
			seed();
			mkdirSync(linuxEntry(), { recursive: true });

			expect(launch()).toEqual({ status: 'already-registered' });

			expect(statSync(linuxEntry()).isDirectory()).toBe(true);
		});

		/** Launches with the first `call` whose path passes `on` failing; true if it was reached. */
		function launchFailing(call: string, on: (path: string) => boolean, before?: () => void) {
			let failed = false;
			fsHook.before = (name, path) => {
				if (failed || name !== call || !on(path)) return;
				failed = true;
				before?.();
				throw Object.assign(new Error(`EACCES: ${call}`), { code: 'EACCES' });
			};
			const outcome = launch();
			fsHook.before = undefined;
			expect(outcome).toEqual({ status: 'already-registered' });
			return failed;
		}
		const isTemp = (path: string) => path.endsWith('.tmp');

		it('an unreadable entry', () => {
			seed(entryFor(OLD));

			expect(launchFailing('readFileSync', (p) => basename(p) === AUTOSTART_FILE_NAME)).toBe(true);

			expectUntouched(entryFor(OLD));
		});

		it('a program whose folder cannot be read may still exist', () => {
			seed(entryFor(OLD));

			expect(launchFailing('statSync', (p) => p === OLD)).toBe(true);

			expectUntouched(entryFor(OLD));
		});

		it('a write cut off half-way leaves the whole old entry and no temp file', () => {
			seed(entryFor(OLD));
			const temps: string[] = [];

			const failed = launchFailing(
				'writeFileSync',
				(p) => {
					if (isTemp(p)) temps.push(p);
					return isTemp(p);
				},
				() => {
					writeFileSync(temps[0], '[Desktop En');
					expect(existsSync(temps[0])).toBe(true);
				}
			);

			expect(failed).toBe(true);
			expectUntouched(entryFor(OLD));
		});

		it('a failed rename leaves the whole old entry and no temp file', () => {
			seed(entryFor(OLD));

			expect(launchFailing('renameSync', isTemp)).toBe(true);

			expectUntouched(entryFor(OLD));
		});

		it.skipIf(!canLock)('a read-only folder', () => {
			seed(entryFor(OLD));
			const dir = dirname(linuxEntry());
			chmodSync(dir, 0o555);
			try {
				expect(launch()).toEqual({ status: 'already-registered' });
				expectUntouched(entryFor(OLD));
			} finally {
				chmodSync(dir, 0o755);
			}
		});
	});

	describe('Linux AppImage only', () => {
		const withAppImage = { APPIMAGE: NEW };
		it.each([
			['macOS', 'darwin', true, withAppImage, 'already-registered'],
			['Windows', 'win32', true, withAppImage, 'already-registered'],
			['an unpackaged run', 'linux', false, withAppImage, 'unpackaged'],
			['no APPIMAGE', 'linux', true, {}, 'already-registered'],
			['a blank APPIMAGE', 'linux', true, { APPIMAGE: ' ' }, 'already-registered']
		] as const)('%s: no file or Electron call', (_, platform, packaged, env, status) => {
			seed(entryFor(OLD));
			const { app, item } = setup(platform, { packaged, env });
			const calls: string[] = [];
			fsHook.before = (call, path) => {
				if (path !== markerFile()) calls.push(`${call} ${path}`);
			};

			const outcome = item.ensureRegisteredOnce();
			fsHook.before = undefined;

			expect(outcome).toEqual({ status });
			expect(calls).toEqual([]);
			expect(app.setCalls).toEqual([]);
			expect(app.getCalls).toBe(0);
			expectUntouched(entryFor(OLD));
		});
	});
});
