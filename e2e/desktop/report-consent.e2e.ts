// The question about error reports in the real app (07-error-reporting c-1, c-2, c-3,
// c-11, c-13): real Electron through launch.ts, each launch pointed at its own fake
// report server (src/desktop/testing/report-server.ts) on 127.0.0.1 by the launcher's
// reportAddress. The headless report-consent.e2e.ts covers the card and Settings in a
// browser with a fake bridge; this one runs main's own consent file, reporter and
// client, and the window's session cookie.
//
// - A fresh install and a v0.1.5 install are asked; each answer is kept across a
//   relaunch; a file that is corrupt asks again.
// - A login launch opens no window and stores nothing, so the next launch asks.
// - Withdrawing in Settings stops the next report from main at once, in the same run.
// - An error thrown in the window reaches the fake server once, without its message.
// - The diagnostics are saved from Settings, to a path set through Electron's
//   will-download in the test, and saving sends nothing.
// - Without an address there is no question, and Settings says so.
//
// Errors in main are unhandled rejections made in main by app.evaluate. An uncaught
// exception would open Electron's own error box, which waits for a click.
//
// "Nothing was sent" is never a wait of fixed length. The reporter logs every error for
// the diagnostics in the same synchronous step as it decides about sending it, and a
// send opens its connection at once. So once the diagnostics show the error, any
// connection for it has been opened; server.settled() then sees it, because the server
// accepts connections in the order they were made. Each such count is taken again after
// the app has quit, when it can open no more.
//
// Nothing read from the bundle, the environment or the fake server's address is put in
// a test name or a message. Every request the app makes stays on 127.0.0.1: its own
// server, and the fake report server.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page, type Request } from '@playwright/test';
import { LOGIN_LAUNCH_ARG } from '../../src/desktop/login-item.ts';
import { REPORT_CONSENT_FILE_NAME } from '../../src/desktop/app-paths.ts';
import { startReportServer, type ReportServer } from '../../src/desktop/testing/report-server.ts';
import {
	CONSENT_BODY,
	CONSENT_BUTTONS,
	CONSENT_QUESTION,
	REPORT_SETTINGS
} from '../../src/lib/report-copy.ts';
import {
	dbSnapshot,
	insertWatches,
	launchDesktop,
	makeTempDir,
	seedV015,
	type DesktopApp,
	type LaunchOptions
} from './launch.ts';

const ANSWERS = ['yes', 'no'] as const;
type Answer = (typeof ANSWERS)[number];

/**
 * In every error a test makes. Short and plain, because V8 quotes only the start of a
 * longer text in its own errors; nothing about it looks like a key.
 */
const MARKER = 'desktop-private-marker';

/** How long a report on loopback, or a window's state, may take to show. */
const REPORT_TIMEOUT_MS = 10_000;
const WINDOW_TIMEOUT_MS = 10_000;
const EMPTY_WATCHLIST = 'Nothing on your watchlist yet.';

/** A URL no shop adapter claims, so nothing could ever fetch it (r-01). */
const WATCH = {
	id: 'e2e-consent-watch',
	shop: 'e2e',
	productId: 'consent-1',
	canonicalUrl: 'https://shop.e2e.invalid/item/consent-1',
	title: 'E2E Consent Kettle'
};

type ReportEvent = {
	tags?: Record<string, string>;
	exception?: {
		values?: { type?: string; stacktrace?: { frames?: { filename?: string }[] } }[];
	};
	event_id?: unknown;
};

const sourceOf = (event: unknown) => (event as ReportEvent).tags?.source;
const typeOf = (event: unknown) => (event as ReportEvent).exception?.values?.[0]?.type;
const framesOf = (event: unknown) =>
	(event as ReportEvent).exception?.values?.[0]?.stacktrace?.frames ?? [];

const cardOn = (page: Page) => page.getByRole('region', { name: CONSENT_QUESTION });
const choiceIn = (parent: Locator, answer: Answer) =>
	parent.getByRole('button', { name: CONSENT_BUTTONS[answer], exact: true });
/** The same two buttons on the Settings page, there once the question is answered. */
const settingsChoice = (page: Page) =>
	page.getByRole('main').getByRole('group', { name: CONSENT_QUESTION });
const stateOn = (page: Page) => page.getByRole('main').getByRole('status');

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

/** A full page load of `path` in the app's window. */
async function open(page: Page, desktop: DesktopApp, path: string) {
	const response = await page.goto(`${desktop.origin}${path}`);
	expect(response?.status(), path).toBe(200);
	await hydrated(page);
}

/** The question, the locked text and both answers are there, once. */
async function expectCard(page: Page, where: string) {
	const card = cardOn(page);
	await expect(card, where).toHaveCount(1);
	await expect(card.getByText(CONSENT_BODY, { exact: true }), where).toBeVisible();
	for (const answer of ANSWERS) await expect(choiceIn(card, answer), where).toBeVisible();
}

/**
 * No card, also by what it posts to. Only after the page has shown something else: the
 * card comes in the same HTML as the page, so it can't turn up later.
 */
async function expectNoCard(page: Page, where: string) {
	await expect(cardOn(page), where).toHaveCount(0);
	await expect(page.locator('form[action="/settings?/reports"]'), where).toHaveCount(0);
}

/** The stored answer, or null without a file. Read by the test, after the app has quit. */
function storedAnswer(userData: string): unknown {
	const file = join(userData, REPORT_CONSENT_FILE_NAME);
	return existsSync(file)
		? (JSON.parse(readFileSync(file, 'utf8')) as { answer?: unknown }).answer
		: null;
}

/** What main's reporter says: whether this build can send, and the answer it holds. */
function reportStatus(desktop: DesktopApp): Promise<unknown> {
	return desktop.app.evaluate(() => {
		// The bridge main publishes for the server (src/lib/server/report-bridge.ts).
		const bridge = (globalThis as Record<symbol, { status(): unknown } | undefined>)[
			Symbol.for('price-check.reports')
		];
		if (!bridge) throw new Error('main has published no report bridge');
		return bridge.status();
	});
}

/** How many errors from main of type `type` the diagnostics hold, read in main. */
function loggedMainErrors(desktop: DesktopApp, type = 'TypeError'): Promise<number> {
	return desktop.app.evaluate((_electron, type) => {
		const bridge = (globalThis as Record<symbol, { diagnostics(): string } | undefined>)[
			Symbol.for('price-check.reports')
		];
		if (!bridge) throw new Error('main has published no report bridge');
		const { errors } = JSON.parse(bridge.diagnostics()) as {
			errors: { tags?: { source?: string }; exception?: { values?: { type?: string }[] } }[];
		};
		return errors.filter(
			(error) => error.tags?.source === 'main' && error.exception?.values?.[0]?.type === type
		).length;
	}, type);
}

/**
 * Makes an unhandled rejection in main and waits until main's reporter has handled it:
 * the diagnostics hold one more such error. By then the reporter has also sent it, or
 * decided not to (see the header).
 */
async function rejectInMain(desktop: DesktopApp): Promise<void> {
	const before = await loggedMainErrors(desktop);
	await desktop.app.evaluate((_electron, message) => {
		// The rejection handler runs in main, not in this evaluate: Playwright sees none of it.
		setTimeout(() => void Promise.reject(new TypeError(message)), 0);
	}, `${MARKER} in main`);
	await expect
		.poll(() => loggedMainErrors(desktop), { timeout: REPORT_TIMEOUT_MS })
		.toBe(before + 1);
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

/** Every live BrowserWindow in main, destroyed ones left out (as in background.e2e). */
const windows = (desktop: DesktopApp) =>
	desktop.app.evaluate(({ BrowserWindow }) =>
		BrowserWindow.getAllWindows()
			.filter((window) => !window.isDestroyed() && !window.webContents.isDestroyed())
			.map((window) => ({ visible: window.isVisible(), url: window.webContents.getURL() }))
	);

/** Where main records how the download went, as the test set it up. */
const DOWNLOAD_STATE = 'priceCheckE2eDownloadState';

/**
 * Saves the diagnostics from Settings into `file`, as a user would with the link, and
 * returns the file's text. The test answers Electron's will-download with the path, so
 * no save dialog opens.
 */
async function saveDiagnostics(desktop: DesktopApp, page: Page, file: string): Promise<string> {
	await desktop.app.evaluate(
		({ session }, { file, key }) => {
			const state = globalThis as Record<string, unknown>;
			delete state[key];
			session.defaultSession.once('will-download', (_event, item) => {
				item.setSavePath(file);
				item.once('done', (_done, result) => {
					state[key] = result;
				});
			});
		},
		{ file, key: DOWNLOAD_STATE }
	);
	await open(page, desktop, '/settings');
	await page.getByRole('main').getByRole('link', { name: 'Save diagnostics to a file' }).click();
	await expect
		.poll(
			() =>
				desktop.app.evaluate(
					(_electron, key) => (globalThis as Record<string, unknown>)[key] ?? null,
					DOWNLOAD_STATE
				),
			{ timeout: WINDOW_TIMEOUT_MS }
		)
		.toBe('completed');
	expect(new URL(page.url()).pathname, 'stays on the page').toBe('/settings');
	return readFileSync(file, 'utf8');
}

/** The diagnostics file's own shape, with the platform the app runs on. */
async function expectDiagnostics(desktop: DesktopApp, text: string): Promise<unknown[]> {
	const parsed = JSON.parse(text) as Record<string, unknown>;
	const main = await desktop.app.evaluate(({ app }) => ({
		appVersion: app.getVersion(),
		os: process.platform,
		arch: process.arch
	}));
	expect(Object.keys(parsed).sort()).toEqual(['appVersion', 'arch', 'errors', 'os']);
	expect({ appVersion: parsed.appVersion, os: parsed.os, arch: parsed.arch }).toEqual(main);
	expect(Array.isArray(parsed.errors)).toBe(true);
	return parsed.errors as unknown[];
}

/**
 * Runs `body` with a fake report server and a temp userData, and quits whatever it
 * launched before both are taken down.
 */
async function withReports(
	prefix: string,
	body: (context: {
		server: ReportServer;
		userData: string;
		launch(options?: LaunchOptions): Promise<DesktopApp>;
		quit(): Promise<void>;
	}) => Promise<void>
): Promise<void> {
	const userData = makeTempDir(prefix);
	let server: ReportServer | undefined;
	let desktop: DesktopApp | undefined;
	try {
		server = await startReportServer();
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
	} finally {
		await desktop?.close();
		await server?.close();
		rmSync(userData, { recursive: true, force: true });
	}
}

for (const answer of ANSWERS) {
	test(`a fresh install asks, and keeps the answer: ${answer}`, async () => {
		await withReports('consent-fresh', async ({ server, userData, launch, quit }) => {
			let desktop = await launch();
			const page = await firstPage(desktop);
			await expectCard(page, 'fresh');
			expect(await reportStatus(desktop)).toEqual({ available: true, answer: 'unset' });

			await choiceIn(cardOn(page), answer).click();
			await expectNoCard(page, 'answered');
			expect(await reportStatus(desktop)).toEqual({ available: true, answer });
			await quit();
			expect(storedAnswer(userData)).toBe(answer);

			desktop = await launch();
			const again = await firstPage(desktop);
			await expect(again.getByText(EMPTY_WATCHLIST)).toBeVisible();
			await expectNoCard(again, 'relaunched');
			await open(again, desktop, '/settings');
			await expect(stateOn(again)).toHaveText(REPORT_SETTINGS[answer]);
			await expect(choiceIn(settingsChoice(again), answer)).toHaveAttribute('aria-pressed', 'true');
			await expectNoCard(again, 'Settings, relaunched');
			await quit();
			expect(storedAnswer(userData), 'asked once').toBe(answer);

			// Nothing went wrong, so nothing was sent, whatever the answer.
			await server.settled();
			expect(server.connections.length).toBe(0);
		});
	});
}

test('a v0.1.5 install is asked and keeps its watches', async () => {
	await withReports('consent-v015', async ({ userData, launch, quit }) => {
		// Test-only: 32 bytes, not a secret; the channel's host is .invalid (r-01).
		await seedV015(userData, Buffer.alloc(32, 0x5a), {
			host: 'smtp.consent.e2e.invalid',
			port: '587',
			username: 'e2e-consent',
			password: 'e2e-consent-not-a-secret',
			from: 'alerts@consent.e2e.invalid',
			to: 'me@consent.e2e.invalid'
		});
		await insertWatches(userData, [WATCH]);
		expect(storedAnswer(userData)).toBeNull();

		const desktop = await launch();
		const page = await firstPage(desktop);
		const row = page.locator(`li[data-watch-id="${WATCH.id}"]`);
		await expect(row).toContainText(WATCH.title);
		await expectCard(page, 'v0.1.5');

		await choiceIn(cardOn(page), 'no').click();
		await expectNoCard(page, 'answered');
		await expect(row).toContainText(WATCH.title);
		await quit();

		expect(storedAnswer(userData)).toBe('no');
		const { watches } = await dbSnapshot(userData);
		expect(watches.map((watch) => watch.id)).toEqual([WATCH.id]);
	});
});

test('a login launch opens no window and leaves the question to the next launch', async () => {
	await withReports('consent-login', async ({ userData, launch, quit }) => {
		let desktop = await launch({ args: [LOGIN_LAUNCH_ARG] });
		const { app } = desktop;
		// The lifecycle attaches its 'activate' listener in the same synchronous step as its
		// open-the-window decision, so once it is there that decision has been made.
		await expect
			.poll(() => app.evaluate(({ app }) => app.listenerCount('activate')), {
				timeout: WINDOW_TIMEOUT_MS
			})
			.toBe(1);
		expect(await windows(desktop)).toEqual([]);
		expect(app.windows()).toEqual([]);
		expect(await reportStatus(desktop)).toEqual({ available: true, answer: 'unset' });
		expect(existsSync(join(userData, REPORT_CONSENT_FILE_NAME))).toBe(false);
		await quit();
		expect(existsSync(join(userData, REPORT_CONSENT_FILE_NAME)), 'stored at quit').toBe(false);

		desktop = await launch();
		await expectCard(await firstPage(desktop), 'the launch after a login launch');
	});
});

test('withdrawing in Settings stops the next report from main at once', async () => {
	await withReports('consent-withdraw', async ({ server, launch, quit }) => {
		const desktop = await launch();
		const page = await firstPage(desktop);
		await choiceIn(cardOn(page), 'yes').click();
		await expectNoCard(page, 'answered');

		// With consent, the error arrives.
		await rejectInMain(desktop);
		const [sent] = await arrived(server, 1);
		expect([sourceOf(sent), typeOf(sent)]).toEqual(['main', 'TypeError']);
		expect(markerSent(server), 'the message was sent').toBe(false);

		// Withdrawn in Settings, in this run: the same error, made again, is not sent.
		await open(page, desktop, '/settings');
		await choiceIn(settingsChoice(page), 'no').click();
		await expect(stateOn(page)).toHaveText(REPORT_SETTINGS.no);
		expect(await reportStatus(desktop)).toEqual({ available: true, answer: 'no' });
		await rejectInMain(desktop);
		await server.settled();
		expect(server.connections.length, 'connections after withdrawing').toBe(1);

		await quit();
		await server.settled();
		expect(server.connections.length, 'connections once the app has quit').toBe(1);
	});
});

test('a corrupt answer asks again, and sends nothing until answered', async () => {
	await withReports('consent-corrupt', async ({ server, userData, launch, quit }) => {
		// A 'yes' cut short, as a crash in the middle of a write by another program could leave.
		writeFileSync(join(userData, REPORT_CONSENT_FILE_NAME), '{"version":1,"answer":"ye', 'utf8');

		const desktop = await launch();
		const page = await firstPage(desktop);
		await expectCard(page, 'corrupt');
		expect(await reportStatus(desktop)).toEqual({ available: true, answer: 'unset' });

		// Not given, so not sent.
		await rejectInMain(desktop);
		await server.settled();
		expect(server.connections.length, 'connections before an answer').toBe(0);

		// The pair: the same error after a "yes" arrives.
		await choiceIn(cardOn(page), 'yes').click();
		await expectNoCard(page, 'answered');
		await rejectInMain(desktop);
		const [sent] = await arrived(server, 1);
		expect([sourceOf(sent), typeOf(sent)]).toEqual(['main', 'TypeError']);
		expect(markerSent(server), 'the message was sent').toBe(false);

		await quit();
		expect(storedAnswer(userData)).toBe('yes');
		await server.settled();
		expect(server.connections.length, 'connections once the app has quit').toBe(1);
	});
});

test('the diagnostics are saved from Settings, and saving sends nothing', async () => {
	await withReports('consent-diagnostics', async ({ server, launch, quit }) => {
		const saved = makeTempDir('consent-diagnostics-saved');
		try {
			const desktop = await launch();
			const page = await firstPage(desktop);
			await expectCard(page, 'unanswered');
			await rejectInMain(desktop);

			const text = await saveDiagnostics(desktop, page, join(saved, 'diagnostics.json'));
			const errors = await expectDiagnostics(desktop, text);
			const fromMain = errors.filter((error) => sourceOf(error) === 'main');
			expect(fromMain.map(typeOf)).toEqual(['TypeError']);
			// The file leaves out the event id, which would tie it to a report on the server.
			expect(Object.keys(fromMain[0] as object)).not.toContain('event_id');
			expect(text.includes(MARKER), 'the message is in the file').toBe(false);
			expect(await reportStatus(desktop)).toEqual({ available: true, answer: 'unset' });

			await quit();
			await server.settled();
			expect(server.connections.length).toBe(0);
		} finally {
			rmSync(saved, { recursive: true, force: true });
		}
	});
});

test('a build without a report address asks nothing and still saves the diagnostics', async () => {
	const saved = makeTempDir('consent-unavailable-saved');
	let desktop: DesktopApp | undefined;
	try {
		desktop = await launchDesktop();
		const page = await firstPage(desktop);
		await expect(page.getByText(EMPTY_WATCHLIST)).toBeVisible();
		await expectNoCard(page, '/');
		expect(await reportStatus(desktop)).toEqual({ available: false, answer: 'unset' });

		await open(page, desktop, '/settings');
		await expect(stateOn(page)).toHaveText(REPORT_SETTINGS.unavailable);
		await expect(page.getByRole('main').locator('form, button, input')).toHaveCount(0);
		await expectNoCard(page, '/settings');

		const text = await saveDiagnostics(desktop, page, join(saved, 'diagnostics.json'));
		await expectDiagnostics(desktop, text);
	} finally {
		await desktop?.close();
		rmSync(saved, { recursive: true, force: true });
	}
});

/**
 * Makes the app's own code fail in its next listener for `type`: Kit's listeners on the
 * page ask every event for its path first. So the error is thrown under the build's own
 * frames, and the app needs no switch for it (as in the headless report-consent.e2e).
 * Its message holds the marker, also in a line shaped like a frame.
 */
async function failNextListener(page: Page, type: string) {
	await page.evaluate(
		([type, marker]) => {
			const original = Event.prototype.composedPath;
			Event.prototype.composedPath = function () {
				if (this.type !== type) return original.call(this);
				Event.prototype.composedPath = original;
				throw new TypeError(
					`${marker}\n    at ${marker} (${location.origin}/_app/${marker}.js:1:1)`
				);
			};
		},
		[type, MARKER]
	);
}

test('an error in the window is reported once, through the session cookie', async () => {
	await withReports('consent-page', async ({ server, launch }) => {
		const desktop = await launch();
		const page = await firstPage(desktop);
		await choiceIn(cardOn(page), 'yes').click();
		await expectNoCard(page, 'answered');
		await expect(page.locator('h1')).toHaveCount(1);

		const posts: Request[] = [];
		page.on('request', (request) => {
			if (new URL(request.url()).pathname === '/reports/page-error') posts.push(request);
		});
		await failNextListener(page, 'mousedown');
		await page.locator('h1').click();

		// Then one more error, after it. The page posts in the same turn as an error, so a
		// second post of the first would go out before this one's. Once every post is
		// answered, main has handed each to its reporter: the server answers after that.
		await page.evaluate(
			(message) => void setTimeout(() => Promise.reject(new RangeError(message))),
			'the last one'
		);
		const posted = () => posts.map((post) => (post.postDataJSON() as { name: string }).name);
		await expect.poll(posted, { timeout: REPORT_TIMEOUT_MS }).toContain('RangeError');
		// 204 only with the window's session cookie: without it the server answers 403.
		for (const post of posts) expect((await post.response())?.status()).toBe(204);
		expect(posted()).toEqual(['TypeError', 'RangeError']);

		const events = await arrived(server, 2);
		expect(events.map(sourceOf)).toEqual(['page', 'page']);
		expect(events.map(typeOf).sort()).toEqual(['RangeError', 'TypeError']);
		const thrown = events.find((event) => typeOf(event) === 'TypeError');
		const files = framesOf(thrown).map((frame) => frame.filename ?? '');
		expect(files.filter((file) => file.startsWith('_app/')).length, '_app/ frames').toBeGreaterThan(
			0
		);
		expect(markerSent(server), 'the message was sent').toBe(false);
	});
});
