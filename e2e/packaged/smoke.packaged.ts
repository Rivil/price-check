// The packaged smoke (05-release c-1, c-2): the app electron-builder made, launched
// from PRICE_CHECK_PACKAGED_EXE by e2e/packaged/launch-packaged.ts, on a run whose
// userData is the packaged app's own dir (see that file's header).
//
// Launch 1 opens on an empty watchlist served by the app itself, as a packaged app,
// with libsql's native binary loaded from app.asar.unpacked; its offline update check
// (the CI build's loopback feed, nothing listening) neither ends the app nor breaks
// the window. Between launches seed-child inserts a watch on a .invalid host, which
// no shop adapter claims (r-01). Launch 2 lists it and changes its target through the
// watch page; launch 3 shows the new target. On darwin the universal app's x86_64
// slice then serves the same watch under Rosetta.
//
// 06-remediate-security, on launch 1 and after: the app runs without the Node
// inspector (c-22), driven through the window's CDP and main's control channel only;
// on Linux that channel adds no listener (c-27); the alerts key is wrapped where
// safeStorage has a real OS backend (c-24). Launch 3 and the x86_64 slice refuse a
// request without the session cookie, and serve the watch to main's own appGet (c-3).
// A fourth launch passes --inspect=0, which the CLI inspect fuse makes the app ignore:
// Node never says its debugger is listening and main listens on no port beyond the
// server's and Chromium's remote debugging (c-8).
//
// 07-error-reporting (c-1, c-8, c-11, c-12, c-13). This smoke also runs on release
// builds, which carry the real report address, so it never answers the question about
// reports: it clicks neither button and writes no consent file. Every launch points the
// app at its own fake report server (launch-packaged.ts), which a packaged app must
// ignore. On launch 1 exactly one of two states holds: no address (no card, Settings
// says reports are not available) or an address (the card, unanswered). A pull_request
// build must be the first, which shows both that the override does nothing and that PR
// builds carry no address. After the last launch, no fake server saw a connection and
// there is no consent file. No launch printed an address-shaped string; a failure says
// so and never prints it. 'packaged server frames' makes a server error in the real
// layout, which needs no consent: a table dropped through a second connection to the
// DB, / loaded through main's appGet, then the diagnostics read the same way.
//
// 08-browser-fallback (c-4, c-5). Every launch has the fallback browser's e2e variable
// set to a loopback origin (launch-packaged.ts), and none makes a check or loads a shop
// page (r-01). So no launch may make the fallback browser: just before each quit the app
// has its one window, and after the last launch userData holds no shop-browser
// partition. A packaged app that started a fallback on the variable, or crashed on it,
// fails here. That it refuses the variable's origin is proved by browser-seam.spec and
// main.spec: with no page loaded, this smoke could not see it.
//
// The tests share one run and run in order: each picks up where the previous left.
//
// 10-release-v0-2 (c-9), Linux only and on a run of its own: started with Chromium's
// no-sandbox switch, as the AppImage's start script starts it where the system blocks user
// namespaces, the app says on the watchlist that some checks are limited. Started normally
// it doesn't, which needs a system that allows them: CI lifts Ubuntu's limit first.
import { execFile, spawn } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { WRAPPED_PREFIX } from '../../src/desktop/alerts-key.ts';
import { REPORT_CONSENT_FILE_NAME } from '../../src/desktop/app-paths.ts';
import { SHOP_PARTITION } from '../../src/desktop/browser-fetcher.ts';
import { BROWSER_TEST_ORIGIN_ENV } from '../../src/desktop/browser-seam.ts';
import type { ReportServer } from '../../src/desktop/testing/report-server.ts';
import {
	CONSENT_BODY,
	CONSENT_BUTTONS,
	CONSENT_QUESTION,
	REPORT_SETTINGS
} from '../../src/lib/report-copy.ts';
import { insertWatches, KEY_FILE_NAME, rawRequest } from '../desktop/launch.ts';
import {
	awaitControl,
	BROWSER_TEST_ORIGIN,
	controlClient,
	createPackagedRun,
	dropTable,
	launchPackaged,
	linuxTreeListenPorts,
	loadedNativeModules,
	spawnX64,
	updaterCheckNow,
	updaterStatus,
	X64_CONTROL_MS,
	X64_LAUNCH_TIMEOUT_MS,
	X64_REQUEST_MS,
	type ControlClient,
	type LaunchPackagedOptions,
	type PackagedApp,
	type PackagedRun
} from './launch-packaged.ts';

/** A URL no shop adapter claims, so nothing could ever fetch it (r-01). */
const WATCH = {
	id: 'e2e-packaged-watch',
	shop: 'e2e',
	productId: 'packaged-1',
	canonicalUrl: 'https://shop.e2e.invalid/item/packaged-1',
	title: 'E2E Packaged Kettle'
};

/** How long the app must survive its launch-time update check. */
const OFFLINE_WINDOW_MS = 15_000;

/** A Node inspector switch: --inspect, --inspect-brk, --inspect-port, ... */
const INSPECT = /^--inspect/;

/** The switch that, with the CLI inspect fuse on, starts main's inspector on any port. */
const INSPECT_ANY_PORT = '--inspect=0';

/** The switch that turns Chromium's sandbox off, which the app then answers with a notice. */
const NO_SANDBOX = '--no-sandbox';

/** SandboxNotice.svelte's title. */
const SANDBOX_NOTICE = 'Some checks are limited on this computer';

/** What Node prints once its inspector listens. */
const DEBUGGER_LISTENING = /Debugger listening/;

const LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), 'launch-packaged.ts');

const EMPTY_WATCHLIST = 'Nothing on your watchlist yet.';

/**
 * Dropped for 'packaged server frames': GET / reads it (recentPrices), and no other
 * table refers to it.
 */
const BROKEN_TABLE = 'price_point';

/** How long the server error may take to show in the diagnostics. */
const DIAGNOSTICS_TIMEOUT_MS = 10_000;

/** What a diagnostics file's errors carry that the frames check reads. */
type DiagnosticsError = {
	tags?: { source?: string };
	exception?: { values?: { stacktrace?: { frames?: { filename?: string }[] } }[] };
};

/** A frame file in the app's own code. */
const isAppFrame = (file: string) => /^(?:src|build)\//.test(file);

/**
 * A frame file that is no app-relative path: it names the archive, climbs out with
 * '..', or is absolute on any system (a drive, a URL scheme, a leading slash).
 */
const isOutsideFrame = (file: string) =>
	file === '' ||
	file.includes('app.asar') ||
	file.split(/[\\/]/).includes('..') ||
	posix.isAbsolute(file) ||
	win32.isAbsolute(file) ||
	/^[a-z][\w+.-]*:/i.test(file);

/** Where Electron keeps persistent partitions, in userData: one folder each. */
const PARTITIONS_DIR = 'Partitions';

/** The fallback browser's partition folder: its name without Electron's persist: prefix. */
const SHOP_PARTITION_DIR = SHOP_PARTITION.replace(/^persist:/, '');

/** Which of the Settings page's report lines `text` is, by name; 'other' for none. */
const settingsState = (text: string) =>
	(Object.keys(REPORT_SETTINGS) as (keyof typeof REPORT_SETTINGS)[]).find(
		(key) => REPORT_SETTINGS[key] === text
	) ?? 'other';

/**
 * The session gate on a running app (c-3): without the cookie, the page and the
 * alerts data are refused; main's appGet, which carries it, gets the seeded watch.
 * Each of the three requests may take `timeoutMs` (default: the harness's own waits).
 */
async function expectSessionGate(
	port: number,
	control: ControlClient,
	output: () => string,
	timeoutMs?: number
) {
	for (const path of ['/', '/account/alerts/__data.json']) {
		const refused = await rawRequest(port, { path, timeoutMs });
		expect(refused.status, `GET ${path} without the session cookie`).toBe(403);
	}
	const served = await control.appGet('/', timeoutMs);
	expect(served.status, output()).toBe(200);
	expect(served.body).toContain(WATCH.title);
}

/**
 * Every TCP port the app's main process `pid` listens on, on any address, ascending:
 * on linux its whole tree (linuxTreeListenPorts), elsewhere main alone, which is where
 * Node's inspector would listen.
 */
async function mainListenPorts(platform: PackagedRun['platform'], pid: number): Promise<number[]> {
	if (platform === 'linux') return linuxTreeListenPorts(pid);
	const [file, args]: [string, string[]] =
		platform === 'darwin'
			? ['lsof', ['-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-P', '-n', '-F', 'n']]
			: [
					'powershell.exe',
					[
						'-NoProfile',
						'-NonInteractive',
						'-Command',
						`Get-NetTCPConnection -State Listen -OwningProcess ${pid} -ErrorAction Stop | ForEach-Object { $_.LocalPort }`
					]
				];
	const { stdout } = await promisify(execFile)(file, args, { encoding: 'utf8', windowsHide: true });
	// lsof -F n: one 'n<address>:<port>' line per socket; PowerShell: one port per line.
	const ports = stdout
		.split(/\r?\n/)
		.map((line) => {
			if (platform !== 'darwin') return line.trim();
			return line.startsWith('n') ? line.slice(line.lastIndexOf(':') + 1) : '';
		})
		.filter((port) => /^\d+$/.test(port))
		.map(Number);
	return [...new Set(ports)].sort((a, b) => a - b);
}

test.describe.serial('packaged app', () => {
	let run: PackagedRun;
	let current: PackagedApp | undefined;
	const pageErrors: string[] = [];
	/** Every launch's fake report server, the x86_64 slice's included. */
	const reportServers: ReportServer[] = [];
	/** Each launch's open windows just before it quit: the app's origin and their URLs. */
	const windowsAtQuit: { origin: string; urls: string[] }[] = [];

	/**
	 * After an app has gone: it printed no address-shaped string, and its fake report
	 * server, closed by then, saw no connection. The messages say what failed, never
	 * what was printed.
	 */
	const expectNothingReported = (app: {
		reports: ReportServer;
		printedReportAddress(): boolean;
	}) => {
		expect(
			app.printedReportAddress(),
			'the app printed an address-shaped string (not shown here)'
		).toBe(false);
		expect(app.reports.connections.length, 'connections to the fake report server').toBe(0);
	};

	test.beforeAll(() => {
		run = createPackagedRun();
	});

	test.afterAll(async () => {
		try {
			await current?.quit();
		} finally {
			run.dispose();
		}
	});

	const launch = async (fresh = false, options: LaunchPackagedOptions = {}) => {
		current = await launchPackaged(run, { ...options, fresh });
		reportServers.push(current.reports);
		current.page.on('pageerror', (error) => pageErrors.push(error.message));
		return current;
	};

	const running = () => {
		if (!current) throw new Error('launch 1 is not running');
		return current;
	};

	const quitCleanly = async () => {
		const app = current;
		if (!app) throw new Error('no app is running');
		windowsAtQuit.push({ origin: app.origin, urls: app.windows().map((page) => page.url()) });
		const exit = await app.quit();
		current = undefined;
		expect(exit, `quit:\n${app.output()}`).toEqual({ code: 0, signal: null });
		expectNothingReported(app);
	};

	test('empty', async () => {
		const app = await launch(true);
		expect(app.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(app.page.url()).toBe(`${app.origin}/`);
		await expect(app.page.getByText(EMPTY_WATCHLIST)).toBeVisible();

		const info = await app.control.info();
		expect(info.isPackaged).toBe(true);
		expect(info.origin).toBe(app.origin);
		// The dir the guard checked and dispose() removes is the one the app uses. Compared
		// resolved: macOS reports the temp home as /var/..., its real path is /private/var/...
		expect(realpathSync(info.userData)).toBe(realpathSync(run.userData));
	});

	test('no inspector', async () => {
		const app = running();
		// The harness reaches main only through the control channel (c-22).
		expect(readFileSync(LAUNCHER, 'utf8')).not.toMatch(/\b_electron\b/);
		expect(app.args.filter((arg) => INSPECT.test(arg))).toEqual([]);
		// What the app itself was started with, Node's own switches included.
		const { argv, execArgv } = await app.control.info();
		for (const [name, args] of [
			['argv', argv],
			['execArgv', execArgv]
		] as const) {
			const inspect = args.filter((arg) => INSPECT.test(arg));
			expect(inspect, `${name}: ${args.join(' ')}`).toEqual([]);
		}
	});

	test('no extra listener', async () => {
		test.skip(run.platform !== 'linux', 'ss and /proc show every listener of the app on Linux');
		const app = running();
		// The server and Chromium's remote debugging only: the control channel adds none (c-27).
		const expected = [Number(new URL(app.origin).port), app.devtoolsPort].sort((a, b) => a - b);
		expect(await linuxTreeListenPorts(app.pid)).toEqual(expected);
	});

	test('key wrapped', async () => {
		const app = running();
		const keyFile = join(run.userData, KEY_FILE_NAME);
		const text = readFileSync(keyFile, 'utf8').trim();
		const raw = /^[A-Za-z0-9+/]{43}=$/.test(text) && Buffer.from(text, 'base64').length === 32;
		const { available, backend } = (await app.control.send({ cmd: 'keyBackend' })) as {
			available: boolean;
			backend: string | null;
		};
		if (run.platform !== 'linux') {
			// The macOS mock keychain and Windows DPAPI are real backends (c-24).
			expect(available).toBe(true);
			expect(raw, 'the key file holds the raw key').toBe(false);
			expect(text.startsWith(WRAPPED_PREFIX)).toBe(true);
			return;
		}
		if (available && backend !== null && /^(gnome_libsecret|kwallet\d*)$/.test(backend)) {
			expect(text.startsWith(WRAPPED_PREFIX), `wrapped on ${backend}`).toBe(true);
			return;
		}
		// basic_text (or no encryption): wrapping would protect nothing, so the key stays raw.
		expect(raw, `raw on ${backend}`).toBe(true);
		expect(statSync(keyFile).mode & 0o777).toBe(0o600);
	});

	test('libsql outside asar', async () => {
		const app = running();
		const { platform, arch } = await app.control.info();
		const nativeModules = await loadedNativeModules(run.platform, app.pid);
		const libsql = nativeModules.filter((path) => /[\\/]@libsql[\\/]/.test(path));
		const unpacked = `${sep}app.asar.unpacked${sep}node_modules${sep}@libsql${sep}`;
		const own = libsql.filter((path) => path.includes(`${unpacked}${platform}-${arch}`));
		expect(own, `libsql native modules: ${JSON.stringify(libsql)}`).not.toHaveLength(0);
		// Nothing native comes out of the archive itself (Electron's temp-copy route).
		for (const path of nativeModules) {
			expect(path, 'a native module loaded from outside app.asar.unpacked').not.toMatch(
				/[\\/]app\.asar[\\/]/
			);
		}
		for (const path of libsql) expect(path).toContain(unpacked);
	});

	test('offline update check', async () => {
		const app = running();
		// main.ts builds the updater only when packaged, and starts it once startup is done.
		await updaterStatus(app.control);
		expect(app.output()).toContain('[updater] updates on for');
		// checkNow joins the launch check, or runs one, and waits until it has settled.
		const { state } = await updaterCheckNow(app.control);
		expect(state, `updater:\n${app.output()}`).toBe('idle');

		const wait = app.launchedAt + OFFLINE_WINDOW_MS - Date.now();
		if (wait > 0) await new Promise((done) => setTimeout(done, wait));
		expect(app.running(), `the app exited after launch:\n${app.output()}`).toBe(true);
		expect(app.page.url()).toBe(`${app.origin}/`);
		await expect(app.page.getByText(EMPTY_WATCHLIST)).toBeVisible();
		expect(pageErrors).toEqual([]);
	});

	test('report state', async () => {
		const app = running();
		const { page, origin } = app;
		const card = page.getByRole('region', { name: CONSENT_QUESTION });
		// The card comes in the same HTML as the page, so a loaded page shows it or never will.
		await expect(page.getByText(EMPTY_WATCHLIST)).toBeVisible();
		const cardOnHome = await card.count();
		if (cardOnHome === 1) {
			// Shown whole, and left unanswered: neither button is ever clicked here.
			await expect(card.getByText(CONSENT_BODY, { exact: true })).toBeVisible();
			for (const label of Object.values(CONSENT_BUTTONS)) {
				await expect(card.getByRole('button', { name: label, exact: true })).toBeVisible();
			}
		}

		await page.goto(`${origin}/settings`);
		const status = page.getByRole('main').getByRole('status');
		await expect(status).toBeVisible();
		const state = settingsState(((await status.textContent()) ?? '').trim());
		const cardOnSettings = await card.count();
		await page.goto(`${origin}/`);
		await expect(page.getByText(EMPTY_WATCHLIST)).toBeVisible();

		const seen = { cardOnHome, cardOnSettings, state };
		const noAddress = cardOnHome === 0 && cardOnSettings === 0 && state === 'unavailable';
		const address = cardOnHome === 1 && cardOnSettings === 1 && state === 'unset';
		expect(noAddress || address, `neither state holds: ${JSON.stringify(seen)}`).toBe(true);
		if (process.env.GITHUB_EVENT_NAME === 'pull_request') {
			// The override is set (launch-packaged.ts), so a packaged app that took it would ask.
			expect(noAddress, `a pull_request build asks about reports: ${JSON.stringify(seen)}`).toBe(
				true
			);
		}
		expect(existsSync(join(run.userData, REPORT_CONSENT_FILE_NAME)), 'a consent file').toBe(false);
		expect(pageErrors).toEqual([]);
	});

	test('persists', async () => {
		await quitCleanly();

		// Written by a child process that has exited before anything is removed (Windows EPERM).
		await insertWatches(run.userData, [WATCH]);

		const second = await launch();
		const card = second.page.locator(`li[data-watch-id="${WATCH.id}"]`);
		await expect(card).toContainText(WATCH.title);
		await second.page.goto(`${second.origin}/watches/${WATCH.id}`);
		await second.page.getByLabel('New target (£, leave empty to clear)').fill('12.34');
		await second.page.getByRole('button', { name: 'Save target' }).click();
		await expect(second.page.getByRole('status')).toHaveText('Target saved.');
		await quitCleanly();

		const third = await launch();
		const relaunched = third.page.locator(`li[data-watch-id="${WATCH.id}"]`);
		await expect(relaunched).toContainText(WATCH.title);
		await expect(relaunched.locator('p.target')).toHaveText('Target £12.34');
		await expectSessionGate(Number(new URL(third.origin).port), third.control, third.output);
		expect(pageErrors).toEqual([]);
		await quitCleanly();
	});

	test('inspector refused', async () => {
		// The switch reaches the app on top of the harness's own arguments.
		const app = await launch(false, {
			spawn: (file, args, options) => spawn(file, [...args, INSPECT_ANY_PORT], options)
		});
		const { argv } = await app.control.info();
		expect(argv, 'the app was not started with the switch').toContain(INSPECT_ANY_PORT);
		await expect(app.page.locator(`li[data-watch-id="${WATCH.id}"]`)).toContainText(WATCH.title);
		// The CLI inspect fuse is off (c-8): no inspector started, and none listens.
		expect(app.output()).not.toMatch(DEBUGGER_LISTENING);
		const expected = [Number(new URL(app.origin).port), app.devtoolsPort].sort((a, b) => a - b);
		expect(await mainListenPorts(run.platform, app.pid), app.output()).toEqual(expected);
		expect(pageErrors).toEqual([]);
		await quitCleanly();
	});

	test('x64 slice', async () => {
		test.skip(run.platform !== 'darwin', 'the universal app is macOS only');
		// A cold Rosetta start (listening line, then the control reply), then the gate's
		// three requests and a graceful exit: longer than the harness's own waits, so a
		// stall is reported by its diagnostic error, not cut off by Playwright's timeout.
		test.setTimeout(X64_LAUNCH_TIMEOUT_MS + X64_CONTROL_MS + 3 * X64_REQUEST_MS + 60_000);
		const x64 = await spawnX64(run);
		reportServers.push(x64.reports);
		try {
			await expectSessionGate(x64.port, x64.control, x64.output, X64_REQUEST_MS);
		} finally {
			await x64.kill();
		}
		expectNothingReported(x64);
	});

	test('packaged server frames', async () => {
		// The DB is broken from here on, so no later test may launch the app.
		const app = await launch();
		await dropTable(run.userData, BROKEN_TABLE);
		const failed = await app.control.appGet('/');
		expect(failed.status, `GET / with ${BROKEN_TABLE} gone`).toBe(500);

		// Read in main as the Settings link would save it: what the file holds, unsent.
		const serverErrors = async () => {
			const saved = await app.control.appGet('/reports/diagnostics');
			expect(saved.status, 'GET /reports/diagnostics').toBe(200);
			const { errors } = JSON.parse(saved.body) as { errors: DiagnosticsError[] };
			return errors.filter((error) => error.tags?.source === 'server');
		};
		await expect
			.poll(async () => (await serverErrors()).length, { timeout: DIAGNOSTICS_TIMEOUT_MS })
			.toBeGreaterThan(0);
		for (const [i, error] of (await serverErrors()).entries()) {
			const files = (error.exception?.values ?? [])
				.flatMap((value) => value.stacktrace?.frames ?? [])
				.map((frame) => frame.filename ?? '');
			// Shown in full: a frame that should not be there names this runner's folders,
			// which is what a fix needs, and the frames never hold an error's message.
			const shown = `server error ${i + 1}, frames ${JSON.stringify(files)}`;
			expect(files.filter(isAppFrame), `no src/ or build/ frame: ${shown}`).not.toEqual([]);
			expect(files.filter(isOutsideFrame), `not app-relative: ${shown}`).toEqual([]);
		}
		expect(pageErrors).toEqual([]);
		await quitCleanly();
	});

	test('no fallback at launch', () => {
		expect(current, 'an app is still running').toBeUndefined();
		// Every launch above, the x86_64 slice's included, had the variable set.
		expect(run.env[BROWSER_TEST_ORIGIN_ENV]).toBe(BROWSER_TEST_ORIGIN);
		// One window per launch, the app's own: a fallback window would be listed, though hidden.
		expect(windowsAtQuit.length).toBeGreaterThan(0);
		for (const [i, { origin, urls }] of windowsAtQuit.entries()) {
			const shown = `windows before quit ${i + 1}: ${JSON.stringify(urls)}`;
			expect(urls, shown).toHaveLength(1);
			expect(new URL(urls[0]).origin, shown).toBe(origin);
		}
		// The fallback browser makes its partition with its first window, and it stays on disk.
		const partitions = join(run.userData, PARTITIONS_DIR);
		const made = existsSync(partitions) ? readdirSync(partitions) : [];
		expect(made, "the fallback browser's partition").not.toContain(SHOP_PARTITION_DIR);
	});

	test('no report sent, no answer stored', async () => {
		expect(current, 'an app is still running').toBeUndefined();
		// Every launch above added its server, and each closed with its app.
		expect(reportServers.length).toBeGreaterThan(0);
		const connections = reportServers.reduce((sum, server) => sum + server.connections.length, 0);
		expect(connections, 'connections to the fake report servers').toBe(0);
		expect(existsSync(join(run.userData, REPORT_CONSENT_FILE_NAME)), 'a consent file').toBe(false);
	});
});

test('sandbox notice', async () => {
	test.skip(process.platform !== 'linux', "the AppImage's start script can pass the switch");
	const run = createPackagedRun();
	let app: PackagedApp | undefined;
	try {
		for (const limited of [false, true]) {
			app = await launchPackaged(run, {
				fresh: !limited,
				spawn: (file, args, options) => spawn(file, limited ? [...args, NO_SANDBOX] : args, options)
			});
			const { argv } = await app.control.info();
			const how = limited ? 'started with the switch' : 'started normally';
			// Normally, the start script adds the switch itself only where user namespaces are blocked.
			expect(argv.includes(NO_SANDBOX), `${how}: ${argv.join(' ')}`).toBe(limited);
			// The notice comes in the same HTML as the page, so a loaded page shows it or never will.
			await expect(app.page.getByText(EMPTY_WATCHLIST)).toBeVisible();
			const notice = app.page.getByRole('region', { name: SANDBOX_NOTICE });
			await expect(notice, how).toHaveCount(limited ? 1 : 0);

			const exit = await app.quit();
			expect(exit, `quit:\n${app.output()}`).toEqual({ code: 0, signal: null });
			expect(app.printedReportAddress(), 'an address-shaped string (not shown here)').toBe(false);
			expect(app.reports.connections.length, 'connections to the fake report server').toBe(0);
		}
	} finally {
		try {
			// Safe after a quit: it settles as the first one did.
			await app?.quit();
		} finally {
			run.dispose();
		}
	}
});

// The harness's own report when main never answers; no app is launched.
test.describe('control timeout', () => {
	const PID = 4321;
	const OUTPUT_TAIL = 'the last line the app printed';
	let dir: string;

	test.beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'price-check-control-'));
	});
	test.afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	/** Consumes request 1 as main does, by removing it, and never writes a reply. */
	function consumeFirstRequest(): () => void {
		const request = join(dir, String(PID), 'req-1.json');
		const timer = setInterval(() => rmSync(request, { force: true }), 5);
		return () => clearInterval(timer);
	}

	test('says a request main never took up was not consumed', async () => {
		await expect(controlClient(dir, PID).send({ cmd: 'pid' }, 300)).rejects.toThrow(
			/^control pid: no reply from pid 4321 within 300ms .*req-1\.json was not consumed/
		);
	});

	test('says a request main read but left unanswered was consumed', async () => {
		const stop = consumeFirstRequest();
		try {
			await expect(controlClient(dir, PID).send({ cmd: 'pid' }, 1_000)).rejects.toThrow(
				/^control pid: no reply from pid 4321 within 1000ms .*req-1\.json was consumed/
			);
		} finally {
			stop();
		}
	});

	test("carries the app's output when a launch gets no reply", async () => {
		mkdirSync(join(dir, String(PID)));
		const started = { output: () => `booting\n${OUTPUT_TAIL}\n`, ended: () => null };
		const failure = await awaitControl(started, dir, Date.now() + 300).then(
			() => null,
			(error: unknown) => error as Error
		);
		expect(failure?.message).toContain('req-1.json was not consumed');
		expect(failure?.message).toContain(OUTPUT_TAIL);
	});
});

test('refuses existing data', async () => {
	const run = createPackagedRun();
	// win32's userData is the real one: never create or remove it when it is already there.
	const preexisting = existsSync(run.userData);
	const sentinel = join(run.userData, 'e2e-sentinel');
	let launches = 0;
	try {
		if (!preexisting) {
			mkdirSync(run.userData, { recursive: true });
			writeFileSync(sentinel, 'keep\n', 'utf8');
		}
		const before = readdirSync(run.userData).sort();
		await expect(
			launchPackaged(run, {
				fresh: true,
				spawn: () => {
					launches += 1;
					throw new Error('the guard let a launch through');
				}
			})
		).rejects.toThrow(/refused, .* already exists/);
		expect(launches).toBe(0);
		expect(run.ownsUserData).toBe(false);
		expect(readdirSync(run.userData).sort()).toEqual(before);
	} finally {
		if (!preexisting) rmSync(run.userData, { recursive: true, force: true });
		run.dispose();
	}
});
