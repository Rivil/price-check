// Where error reports come from, in the real app (07-error-reporting c-4, c-8, c-10,
// c-14): real Electron through launch.ts, each launch pointed at its own fake report
// server on 127.0.0.1 by the launcher's reportAddress, consent given by clicking "Send
// reports" in the window. report-sources.spec runs the same parts in one process; this
// runs them as main.ts wires them.
//
// - An uncaught exception in main, an unhandled rejection in main, an error in the page
//   and an unexpected server error each arrive once, with frames of the app's own files
//   only, and nothing of the runner's home folder, user name, temp folders or checkout.
// - Electron's error dialog is still asked for after the uncaught exception, and the
//   rejection still leaves Node's warning and exit code 1; the app keeps running.
// - A consented launch, use and quit in which nothing goes wrong opens no connection,
//   a failed check included.
// - A report server that never answers slows neither a page nor quitting.
//
// The app's own code fails, never a throw in the test's evaluate, whose frames are not
// the app's. No switch in the app is needed for it:
// - main: the test replaces BrowserWindow's isMinimized, armed for one call, then emits
//   'activate' from a timer. runDesktop attached its showWindow listener for 'activate' through
//   main.ts's lifecycleApp.on; it calls main.ts's showWindow, which calls window.ts
//   showWindow, which asks the window isMinimized() first. Every one of those is in
//   dist-desktop/main.js, so the stack holds that bundle's frames. Thrown straight from
//   the timer it is an uncaught exception; from a promise callback in it, a rejection.
// - the page: history.pushState throws once, and a click on a nav link makes Kit's own
//   router (under /_app/) call it.
// - the server: a second connection to the app's database drops a table the home page
//   reads, and the page is loaded.
//
// An uncaught exception in main opens Electron's modal error box, which waits for a click
// and would hold the job. Every test that makes main fail first replaces
// dialog.showErrorBox through app.evaluate: Electron's own handler (lib/browser/init.ts)
// takes dialog from require('electron') each time, the same object evaluate is given.
//
// "Exactly one" and "nothing" are never a wait of fixed length (as in
// report-consent.e2e): the reporter logs every error for the diagnostics in the same
// synchronous step as it decides about sending it, and a send opens its connection at
// once. So once the diagnostics show the error, server.settled() sees any connection for
// it. Each count is taken again after the app has quit, when it can open no more.
//
// The leak check reads the runner's home folder, user name and temp paths, but never
// prints them: a failure names the kind of value, its form and the connection only.
import { execFile } from 'node:child_process';
import { realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { SHUTDOWN_DEADLINE_MS } from '../../src/desktop/lifecycle.ts';
import {
	startReportServer,
	type ReportServer,
	type ReportServerMode
} from '../../src/desktop/testing/report-server.ts';
import { CONSENT_BUTTONS, CONSENT_QUESTION } from '../../src/lib/report-copy.ts';
import {
	ageLastChecks,
	insertWatches,
	launchDesktop,
	makeTempDir,
	REPO_ROOT,
	type DesktopApp,
	type LaunchOptions
} from './launch.ts';

/** In every error a test makes. Plain words: nothing about it looks like a key. */
const MARKER = 'desktop-source-marker';

/** How long a report on loopback, or a window's state, may take to show (report-consent.e2e). */
const REPORT_TIMEOUT_MS = 10_000;
const WINDOW_TIMEOUT_MS = 10_000;
/**
 * A page against a server that hangs: Playwright's default expect timeout, the limit
 * every toBeVisible in the suite has. Below the report client's own 10s timeout, so a
 * page that waited for its report would fail here.
 */
const PAGE_LIMIT_MS = 5_000;
/**
 * Quitting against a server that hangs: lifecycle.ts's SHUTDOWN_DEADLINE_MS, past which
 * the app exits anyway. Also below the report client's 10s timeout.
 */
const QUIT_LIMIT_MS = SHUTDOWN_DEADLINE_MS;

/** Electron's title for an uncaught exception in main (lib/browser/init.ts). */
const ELECTRON_ERROR_TITLE = 'A JavaScript error occurred in the main process';
/** Where main keeps the titles the replaced showErrorBox was called with. */
const ERROR_BOXES = 'priceCheckE2eErrorBoxes';

/** Node's second warning for an unhandled rejection, as rejection-observer.ts prints it. */
const REJECTION_WARNING =
	/^\(\w+:\d+\) UnhandledPromiseRejectionWarning: Unhandled promise rejection\. .*\(rejection id: \d+\)\r?$/m;

/** A URL no shop adapter claims, so a check records 'unsupported' and fetches nothing (r-01). */
const WATCH = {
	id: 'e2e-sources-watch',
	shop: 'e2e',
	productId: 'sources-1',
	canonicalUrl: 'https://shop.e2e.invalid/item/sources-1',
	title: 'E2E Sources Kettle'
};
/** Read by the home page's load, and by nothing at startup or quit. */
const DROPPED_TABLE = 'price_point';
const DAY_MS = 24 * 60 * 60 * 1000;

type ReportEvent = {
	tags?: Record<string, string>;
	exception?: {
		values?: { type?: string; stacktrace?: { frames?: { filename?: string }[] } }[];
	};
};

const sourceOf = (event: unknown) => (event as ReportEvent).tags?.source;
const typeOf = (event: unknown) => (event as ReportEvent).exception?.values?.[0]?.type;
const filesOf = (event: unknown) =>
	((event as ReportEvent).exception?.values?.[0]?.stacktrace?.frames ?? []).map(
		(frame) => frame.filename ?? ''
	);

const cardOn = (page: Page) => page.getByRole('region', { name: CONSENT_QUESTION });

/** Kit adds this element once the page's scripts have taken over the server's HTML. */
async function hydrated(page: Page) {
	await page.locator('#svelte-announcer').waitFor({ state: 'attached' });
}

/** The app's first window, loaded and running its scripts. */
async function firstPage(desktop: DesktopApp): Promise<Page> {
	const page = await desktop.app.firstWindow({ timeout: 30_000 });
	await expect(page).toHaveURL(`${desktop.origin}/`, { timeout: 30_000 });
	await hydrated(page);
	return page;
}

/** Answers the question in the window with "Send reports", as a user would. */
async function consent(page: Page) {
	const card = cardOn(page);
	await card.getByRole('button', { name: CONSENT_BUTTONS.yes, exact: true }).click();
	await expect(card).toHaveCount(0);
}

/** A full page load of `path` in the app's window; resolves with the HTTP status. */
async function load(page: Page, desktop: DesktopApp, path: string, timeout?: number) {
	const response = await page.goto(`${desktop.origin}${path}`, { timeout });
	return response?.status();
}

/** How many errors from `source` the diagnostics hold, read in main. */
function loggedErrors(desktop: DesktopApp, source: string): Promise<number> {
	return desktop.app.evaluate((_electron, source) => {
		// The bridge main publishes for the server (src/lib/server/report-bridge.ts).
		const bridge = (globalThis as Record<symbol, { diagnostics(): string } | undefined>)[
			Symbol.for('price-check.reports')
		];
		if (!bridge) throw new Error('main has published no report bridge');
		const { errors } = JSON.parse(bridge.diagnostics()) as {
			errors: { tags?: { source?: string } }[];
		};
		return errors.filter((error) => error.tags?.source === source).length;
	}, source);
}

/** Waits until the diagnostics hold `count` errors from `source` (see the header). */
async function expectLogged(desktop: DesktopApp, source: string, count: number) {
	await expect
		.poll(() => loggedErrors(desktop, source), { timeout: REPORT_TIMEOUT_MS })
		.toBe(count);
}

/**
 * Replaces Electron's error box in main with a recorder, so no modal can open. Electron
 * calls it from a promise callback after the exception, so read it with a poll.
 */
async function replaceErrorBox(desktop: DesktopApp) {
	await desktop.app.evaluate(({ dialog }, key) => {
		const titles: string[] = [];
		(globalThis as Record<string, unknown>)[key] = titles;
		dialog.showErrorBox = (title: string) => {
			titles.push(title);
		};
	}, ERROR_BOXES);
}

const errorBoxes = (desktop: DesktopApp) =>
	desktop.app.evaluate(
		(_electron, key) => [
			...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])
		],
		ERROR_BOXES
	);

/**
 * Makes main's own 'activate' listener fail (see the header): the app's window throws
 * from isMinimized once, inside the emit made from a timer. 'throw' leaves it uncaught;
 * 'reject' makes it the rejection of a promise nothing handles.
 */
async function failInMain(desktop: DesktopApp, how: 'throw' | 'reject') {
	await desktop.app.evaluate(
		({ app, BrowserWindow }, { marker, how }) => {
			const live = BrowserWindow.getAllWindows().filter(
				(window) => !window.isDestroyed() && !window.webContents.isDestroyed()
			);
			if (live.length !== 1) throw new Error(`expected one window, found ${live.length}`);
			if (app.listenerCount('activate') !== 1) throw new Error('expected one activate listener');
			// On the prototype, so it is the window main holds whichever wrapper this is.
			const proto = BrowserWindow.prototype;
			const own = Object.hasOwn(proto, 'isMinimized');
			const original = proto.isMinimized;
			// Armed only for the emit below, so an activation from the OS meets the real one.
			let armed = false;
			proto.isMinimized = function (this: InstanceType<typeof BrowserWindow>) {
				if (!armed) return original.call(this);
				armed = false;
				throw new TypeError(marker);
			};
			const restore = () => {
				if (own) proto.isMinimized = original;
				else Reflect.deleteProperty(proto, 'isMinimized');
			};
			const emit = () => {
				armed = true;
				try {
					app.emit('activate');
				} finally {
					armed = false;
					restore();
				}
			};
			setTimeout(() => {
				if (how === 'throw') emit();
				else void Promise.resolve().then(emit);
			}, 0);
		},
		{ marker: `${MARKER} in main`, how }
	);
}

/**
 * Makes Kit's router fail on the next navigation: history.pushState throws once, then is
 * the browser's again. Kit reads it from history at each navigation.
 */
async function failNextPushState(page: Page) {
	await page.evaluate((marker) => {
		const original = history.pushState;
		history.pushState = function () {
			history.pushState = original;
			throw new TypeError(marker);
		};
	}, `${MARKER} in the page`);
}

const SEED_CHILD = join(REPO_ROOT, 'e2e', 'desktop', 'seed-child.ts');

/**
 * Drops DROPPED_TABLE through a second connection to the app's database: seed-child.ts's
 * 'drop', in a process that has exited before anything removes the folder (Windows keeps
 * a libsql file locked, see launch.ts).
 */
function dropTable(userData: string): Promise<void> {
	return new Promise((done, fail) => {
		execFile(
			process.execPath,
			[SEED_CHILD, 'drop', userData, JSON.stringify({ table: DROPPED_TABLE })],
			{ cwd: REPO_ROOT, windowsHide: true },
			(error, _stdout, stderr) => {
				if (error) fail(new Error(`dropping ${DROPPED_TABLE} failed:\n${stderr}`));
				else done();
			}
		);
	});
}

/**
 * The events of exactly `count` reports once they have arrived whole, and no other
 * connection was opened. Fails if one is still missing after REPORT_TIMEOUT_MS.
 */
async function arrived(server: ReportServer, count: number): Promise<unknown[]> {
	await expect
		.poll(() => server.requests.filter((request) => request.complete).length, {
			timeout: REPORT_TIMEOUT_MS
		})
		.toBe(count);
	await server.settled();
	expect(server.connections.length, 'connections').toBe(count);
	return server.events();
}

/** Whether any byte the fake server received holds the marker. */
const markerSent = (server: ReportServer) =>
	server.connections.some((connection) => connection.raw.includes(MARKER));

// ---------------------------------------------------------------------------------------
// The leak check, over the raw bytes of every connection.

/**
 * The 8.3 short form of an existing Windows path, as cmd's %~s gives it; the path itself
 * where the volume keeps no short names. Windows only.
 */
function shortPath(path: string, kind: string): Promise<string> {
	return new Promise((done, fail) => {
		execFile(
			'cmd.exe',
			['/d', '/s', '/c', `"for %I in ("${path}") do @echo %~sI"`],
			{ windowsHide: true, windowsVerbatimArguments: true },
			(error, stdout) => {
				const short = stdout.trim();
				// The message names the kind only: the path is the runner's.
				if (error || short === '') fail(new Error(`no short form of the ${kind}`));
				else done(short);
			}
		);
	});
}

/** Every spelling of `path` this OS can give it: as is, long and, on Windows, short. */
async function spellings(path: string, kind: string): Promise<[string, string][]> {
	const found: [string, string][] = [
		[kind, path],
		[`${kind}, resolved`, realpathSync.native(path)]
	];
	if (process.platform === 'win32') found.push([`${kind}, 8.3`, await shortPath(path, kind)]);
	return found;
}

/** The forms a path can take in a report: slashes either way, JSON and URL encoded. */
function pathForms(path: string): [string, string][] {
	const forward = path.replace(/\\/g, '/');
	return [
		['as is', path],
		['with forward slashes', forward],
		['JSON-escaped', JSON.stringify(path).slice(1, -1)],
		['URL-encoded', encodeURIComponent(path)],
		['URL-encoded with forward slashes', encodeURI(forward)],
		['as a file URL', pathToFileURL(path).href]
	];
}

/** A name only counts where no letter or digit runs on from it either side. */
function holdsName(haystack: string, name: string): boolean {
	for (let at = haystack.indexOf(name); at !== -1; at = haystack.indexOf(name, at + 1)) {
		const before = haystack[at - 1] ?? '';
		const after = haystack[at + name.length] ?? '';
		if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) return true;
	}
	return false;
}

/**
 * Fails naming each value of the runner's found in the bytes any connection sent: the
 * home folder, the user name, the temp userData and temp folder, and the checkout, in
 * every spelling and form above. Compared in lower case: Windows paths ignore case, and
 * percent escapes can be either.
 */
async function expectNoLeaks(server: ReportServer, userData: string) {
	await server.settled();
	const paths: [string, string][] = [
		...(await spellings(homedir(), 'home folder')),
		...(await spellings(userData, 'temp userData path')),
		...(await spellings(tmpdir(), 'temp folder')),
		...(await spellings(REPO_ROOT, 'app folder'))
	];
	const names: [string, string][] = [['user name', userInfo().username]];
	// On Windows, the folder's short name is the user name's short form (RUNNER~1).
	for (const [kind, home] of paths) {
		if (kind.startsWith('home folder')) names.push([`user name, from ${kind}`, basename(home)]);
	}

	const sent = server.connections.map((connection) =>
		connection.raw.toString('utf8').toLowerCase()
	);
	const found = new Set<string>();
	for (const [i, text] of sent.entries()) {
		const where = `connection ${i + 1}`;
		for (const [kind, path] of paths) {
			for (const [form, needle] of pathForms(path)) {
				if (text.includes(needle.toLowerCase())) found.add(`${kind} (${form}) in ${where}`);
			}
		}
		for (const [kind, name] of names) {
			// A name this short would turn up by chance; no runner's name is.
			if (name.length < 3) continue;
			for (const [form, needle] of [
				['as is', name],
				['JSON-escaped', JSON.stringify(name).slice(1, -1)],
				['URL-encoded', encodeURIComponent(name)]
			] as const) {
				if (holdsName(text, needle.toLowerCase())) found.add(`${kind} (${form}) in ${where}`);
			}
		}
	}
	expect([...found], 'values of the runner in the bytes sent').toEqual([]);
}

/** A file named relative to the app: no drive, root, backslash, colon or "..". */
const appRelative = (file: string) =>
	file !== '' && !/^[/\\]|[\\:]/.test(file) && !file.split('/').includes('..');

/**
 * Every frame of `event` is app-relative, and at least one is in one of `folders`. An
 * event without frames fails.
 */
function expectAppFrames(event: unknown, folders: string[], source: string) {
	const files = filesOf(event);
	expect(files.length, `${source}: frames`).toBeGreaterThan(0);
	const absolute = files.flatMap((file, i) => (appRelative(file) ? [] : [`frame ${i + 1}`]));
	expect(absolute, `${source}: frames that are not app-relative`).toEqual([]);
	expect(
		files.some((file) => folders.some((folder) => file.startsWith(folder))),
		`${source}: a frame under ${folders.join(' or ')}`
	).toBe(true);
}

// ---------------------------------------------------------------------------------------

type Context = {
	server: ReportServer;
	userData: string;
	launch(options?: LaunchOptions): Promise<DesktopApp>;
	quit(): Promise<void>;
};

/**
 * Runs `body` with a fake report server and a temp userData. Afterwards every step of the
 * clean-up runs, whichever of them throws: quitting the app, closing the server, removing
 * the folder. The test's own error, if any, is the one thrown.
 */
async function withReports(
	prefix: string,
	body: (context: Context) => Promise<void>,
	mode: ReportServerMode = 'ok'
): Promise<void> {
	const userData = makeTempDir(prefix);
	let server: ReportServer | undefined;
	let desktop: DesktopApp | undefined;
	let failure: { error: unknown } | undefined;
	try {
		server = await startReportServer({ mode });
		const address = server.address;
		await body({
			server,
			userData,
			async launch(options = {}) {
				if (desktop) throw new Error('quit the running app first');
				desktop = await launchDesktop({ userData, reportAddress: address, ...options });
				return desktop;
			},
			async quit() {
				const running = desktop;
				desktop = undefined;
				await running?.close();
			}
		});
	} catch (error) {
		failure = { error };
	}

	const cleanUp: [string, () => unknown][] = [
		['quitting the app', () => desktop?.close()],
		['closing the report server', () => server?.close()],
		['removing the temp userData', () => rmSync(userData, { recursive: true, force: true })]
	];
	for (const [step, run] of cleanUp) {
		try {
			await run();
		} catch (error) {
			if (!failure) {
				failure = { error };
				continue;
			}
			// The test's own error is the one to read, and is thrown below. This one is most
			// likely its consequence; its name says which step, never what it holds.
			console.error(`report-sources: ${step} failed too (${(error as Error)?.name ?? 'unknown'})`);
		}
	}
	if (failure) throw failure.error;
}

/** Quits through app.quit() and fails if the process outlives `limitMs`. */
async function quitWithin(desktop: DesktopApp, limitMs: number) {
	const child = desktop.app.process();
	const exit = new Promise<'exited'>((done) => {
		if (child.exitCode !== null || child.signalCode !== null) done('exited');
		else child.once('exit', () => done('exited'));
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<'timeout'>((done) => {
		timer = setTimeout(() => done('timeout'), limitMs);
	});
	// The quit is asynchronous (before-quit runs the shutdown), so this returns first.
	await desktop.app.evaluate(({ app }) => app.quit());
	const outcome = await Promise.race([exit, deadline]);
	clearTimeout(timer);
	expect(outcome, `the app quits within ${limitMs}ms`).toBe('exited');
}

/** Whether the app's process is still running, and still answers in main. */
async function expectRunning(desktop: DesktopApp) {
	const child = desktop.app.process();
	expect([child.exitCode, child.signalCode], 'the process has not exited').toEqual([null, null]);
	expect(await desktop.app.evaluate(({ app }) => app.isReady())).toBe(true);
}

/** What the app's process writes to stderr from now on. */
function stderrOf(desktop: DesktopApp): () => string {
	let text = '';
	desktop.app.process().stderr?.on('data', (chunk: Buffer | string) => {
		text += chunk.toString();
	});
	return () => text;
}

test('an uncaught exception in main is reported once, and Electron still asks for its dialog', async () => {
	await withReports('sources-uncaught', async ({ server, userData, launch, quit }) => {
		const desktop = await launch();
		const page = await firstPage(desktop);
		await consent(page);
		await replaceErrorBox(desktop);

		await failInMain(desktop, 'throw');
		await expectLogged(desktop, 'main', 1);
		const [event] = await arrived(server, 1);
		expect([sourceOf(event), typeOf(event)]).toEqual(['main', 'TypeError']);
		expectAppFrames(event, ['dist-desktop/'], 'main');
		expect(markerSent(server), 'the message was sent').toBe(false);

		// Electron's own handling is unchanged: its dialog is asked for, once, and the app
		// carries on as before, window and server included.
		await expect
			.poll(() => errorBoxes(desktop), { timeout: WINDOW_TIMEOUT_MS })
			.toEqual([ELECTRON_ERROR_TITLE]);
		await expectRunning(desktop);
		expect(await load(page, desktop, '/settings')).toBe(200);
		await hydrated(page);

		await quit();
		await server.settled();
		expect(server.connections.length, 'connections once the app has quit').toBe(1);
		await expectNoLeaks(server, userData);
	});
});

test('an unhandled rejection in main is reported once, and keeps the warning and exit code', async () => {
	await withReports('sources-rejection', async ({ server, userData, launch, quit }) => {
		const desktop = await launch();
		const stderr = stderrOf(desktop);
		const page = await firstPage(desktop);
		await consent(page);
		// Only a safety net: a rejection must not open the box, and the test checks that.
		await replaceErrorBox(desktop);
		expect(await desktop.app.evaluate(() => process.exitCode ?? 0)).toBe(0);

		await failInMain(desktop, 'reject');
		await expectLogged(desktop, 'main', 1);
		const [event] = await arrived(server, 1);
		expect([sourceOf(event), typeOf(event)]).toEqual(['main', 'TypeError']);
		expectAppFrames(event, ['dist-desktop/'], 'main');
		expect(markerSent(server), 'the message was sent').toBe(false);

		// What Electron's warn-with-error-code mode does without a listener (t-39): Node's
		// warning on stderr and exit code 1, and the app keeps running.
		await expect.poll(stderr, { timeout: WINDOW_TIMEOUT_MS }).toMatch(REJECTION_WARNING);
		expect(stderr().match(new RegExp(REJECTION_WARNING.source, 'gm'))?.length).toBe(1);
		expect(await desktop.app.evaluate(() => process.exitCode)).toBe(1);
		await expectRunning(desktop);
		expect(await load(page, desktop, '/settings')).toBe(200);
		await hydrated(page);
		expect(await errorBoxes(desktop), 'error boxes').toEqual([]);

		await quit();
		await server.settled();
		expect(server.connections.length, 'connections once the app has quit').toBe(1);
		await expectNoLeaks(server, userData);
	});
});

test('an error in the page is reported once', async () => {
	await withReports('sources-page', async ({ server, userData, launch, quit }) => {
		const desktop = await launch();
		const page = await firstPage(desktop);
		await consent(page);

		await failNextPushState(page);
		await page
			.getByRole('navigation', { name: 'Main' })
			.getByRole('link', { name: 'Settings' })
			.click();
		await expectLogged(desktop, 'page', 1);
		const [event] = await arrived(server, 1);
		expect([sourceOf(event), typeOf(event)]).toEqual(['page', 'TypeError']);
		expectAppFrames(event, ['_app/'], 'page');
		expect(markerSent(server), 'the message was sent').toBe(false);

		await quit();
		await server.settled();
		expect(server.connections.length, 'connections once the app has quit').toBe(1);
		await expectNoLeaks(server, userData);
	});
});

test('an unexpected server error is reported once', async () => {
	await withReports('sources-server', async ({ server, userData, launch, quit }) => {
		const desktop = await launch();
		const page = await firstPage(desktop);
		await consent(page);

		await dropTable(userData);
		expect(await load(page, desktop, '/')).toBe(500);
		await expectLogged(desktop, 'server', 1);
		const [event] = await arrived(server, 1);
		expect(sourceOf(event)).toBe('server');
		expectAppFrames(event, ['src/', 'build/'], 'server');
		expect(markerSent(server), 'the message was sent').toBe(false);

		await quit();
		await server.settled();
		expect(server.connections.length, 'connections once the app has quit').toBe(1);
		await expectNoLeaks(server, userData);
	});
});

test('a consented launch, use and quit with nothing wrong opens no connection', async () => {
	await withReports('sources-quiet', async ({ server, userData, launch, quit }) => {
		await insertWatches(userData, [WATCH], { migrate: true });
		let desktop = await launch({ scheduler: 'unsupported-only' });
		let page = await firstPage(desktop);
		await consent(page);

		// A failed check after consent: 'unsupported', which is never reported. The startup
		// pass made the first failure; a resume after the watch came due makes the second.
		const failures = async () => {
			expect(await load(page, desktop, `/watches/${WATCH.id}`)).toBe(200);
			return page.locator('td.failure', { hasText: 'Failed: ' }).count();
		};
		await expect.poll(failures, { timeout: REPORT_TIMEOUT_MS }).toBe(1);
		await ageLastChecks(userData, [WATCH.id], new Date(Date.now() - 2 * DAY_MS));
		await desktop.app.evaluate(({ powerMonitor }) => {
			powerMonitor.emit('resume');
		});
		await expect.poll(failures, { timeout: REPORT_TIMEOUT_MS }).toBe(2);

		for (const path of ['/', '/account/alerts', '/settings']) {
			expect(await load(page, desktop, path), path).toBe(200);
			await hydrated(page);
		}
		await server.settled();
		expect(server.connections.length, 'connections while running').toBe(0);
		await quit();
		await server.settled();
		expect(server.connections.length, 'connections once the app has quit').toBe(0);

		// The pair: the same install, its "yes" kept, sends an error that does happen.
		desktop = await launch();
		page = await firstPage(desktop);
		await expect(cardOn(page)).toHaveCount(0);
		await replaceErrorBox(desktop);
		await failInMain(desktop, 'reject');
		await expectLogged(desktop, 'main', 1);
		const [event] = await arrived(server, 1);
		expect(sourceOf(event)).toBe('main');
	});
});

test('a report server that never answers slows neither a page nor quitting', async () => {
	await withReports(
		'sources-hang',
		async ({ server, userData, launch, quit }) => {
			// Started against the hanging server within the launcher's own limit; at startup
			// there is nothing to send.
			const desktop = await launch();
			const page = await firstPage(desktop);
			await consent(page);
			await replaceErrorBox(desktop);

			// A report from main that is never answered.
			await failInMain(desktop, 'reject');
			await expect
				.poll(() => server.requests.filter((request) => request.complete).length, {
					timeout: REPORT_TIMEOUT_MS
				})
				.toBe(1);
			expect(await load(page, desktop, '/settings', PAGE_LIMIT_MS)).toBe(200);

			// A page whose own error is reported while that one still hangs.
			await dropTable(userData);
			expect(await load(page, desktop, '/', PAGE_LIMIT_MS)).toBe(500);
			await expect
				.poll(() => server.requests.filter((request) => request.complete).length, {
					timeout: REPORT_TIMEOUT_MS
				})
				.toBe(2);

			// Quit at once, with both still unanswered.
			await quitWithin(desktop, QUIT_LIMIT_MS);
			await quit();
			await server.settled();
			expect(server.connections.length, 'connections: no retry').toBe(2);
			await expectNoLeaks(server, userData);
		},
		'hang'
	);
});
