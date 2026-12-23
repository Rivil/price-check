// The fallback browser in the real app (08-browser-fallback c-1..c-4, c-6, c-8, decision
// browser_cookies, rule r-01). PR CI only: these launch Electron, and the hidden
// browser's window is a real BrowserWindow.
//
// Every launch has the scheduler off, so no check runs, and its browser origin set to a
// loopback shop (src/desktop/testing/shop-server.ts) serving the recorded fixtures and
// the hostile routes. The spec drives the bridge main publishes for the server
// (Symbol.for('price-check.browser')) through electronApp.evaluate: the same load a
// walled check makes, without a check. With the origin set, the browser policy refuses
// every Amazon host, and with --host-resolver-rules (launch.ts) nothing but 127.0.0.1
// resolves. That nothing left the machine is read from main's request record (every
// request the partition saw, cancelled ones included), never from the shop's own log,
// which cannot see a request to another host.
//
// Windows (c-3): the fallback window is created on the first load, and Playwright lists
// it among electronApp.windows() like any page. So "no new window" means: the loads add
// that one window, hidden, unfocusable and muted, and nothing else; it is only ever made
// again after a stopped load destroyed it, never as a second one. The watch is installed
// in main before the first load, after the app window's focus has settled, and records
// every created window and webContents, two windows besides the app's at once, any of
// them visible, unmuted or focused, and the app window gaining or losing focus while a
// load runs. Existing specs that walk BrowserWindow.getAllWindows() make no browser load,
// so the fallback window never exists in them.
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { parse } from 'node-html-parser';
import type { BrowserPage } from '../../src/lib/server/browser-bridge.ts';
import { SHOP_PARTITION } from '../../src/desktop/browser-fetcher.ts';
import { STATIC_HOSTS } from '../../src/desktop/browser-policy.ts';
import { SHUTDOWN_DEADLINE_MS } from '../../src/desktop/lifecycle.ts';
import { SESSION_COOKIE } from '../../src/desktop/session-gate.ts';
import {
	CLICK_THROUGH_PATH,
	FIXTURE_ASINS,
	FIXTURE_COOKIE,
	fixtureFileUrl,
	HOSTILE,
	LARGE_PAGE_BYTES,
	RECORDED_FIXTURES,
	startShopServer,
	stripResourceHints,
	type ShopServer
} from '../../src/desktop/testing/shop-server.ts';
import { classifyProductPage } from '../../src/lib/server/shops/amazon/classify.ts';
import { clickThroughUrl } from '../../src/lib/server/shops/amazon/wall.ts';
import { MAX_PAGE_BYTES } from '../../src/lib/server/shops/http-client.ts';
import { dbSnapshot, launchDesktop, makeTempDir, rawRequest, type DesktopApp } from './launch.ts';

/** The bridge main publishes (src/lib/server/browser-bridge.ts). */
const BRIDGE_KEY = 'price-check.browser';
/** main's request record under the seam (src/desktop/main.ts). */
const REQUESTS_KEY = 'price-check.e2e-browser-requests';
/** This spec's window watch, installed in main by installWatch. */
const WATCH_KEY = 'price-check.e2e-window-watch';

/**
 * Where Electron keeps the fallback browser's partition in userData: Partitions, then the
 * partition's name without its persist: prefix. The packaged smoke's 'no fallback at launch'
 * (smoke.packaged.ts) asserts this same folder is absent.
 */
const PARTITIONS_DIR = 'Partitions';
const SHOP_PARTITION_DIR = SHOP_PARTITION.replace(/^persist:/, '');

/** Each load's own limit: well under the test's, so a hung load fails as itself. */
const LOAD_TIMEOUT_MS = 30_000;
const REPORT_TIMEOUT_MS = 10_000;
/** Time for anything a page's script set off after its report to reach a server. */
const LATE_REQUEST_MS = 1_000;

const PLAIN_PATH = `/dp/${FIXTURE_ASINS['recorded-plain']}?psc=1`;
const WALL_PATH = `/dp/${FIXTURE_ASINS['recorded-captcha-continue']}?psc=1`;

type LoadOutcome = { page: BrowserPage } | { error: string };
type RequestRecord = { url: string; resourceType: string; allowed: boolean };
type Watch = {
	appWindowId: number;
	problems: string[];
	windowsCreated: number;
	contentsCreated: number;
};

/** One load through the published bridge, as a walled check makes it. Never throws. */
function load(desktop: DesktopApp, url: string, referer?: string): Promise<LoadOutcome> {
	return desktop.app.evaluate(
		async ({ BrowserWindow }, { url, referer, timeoutMs, bridgeKey, watchKey }) => {
			type Bridge = {
				load(url: string, options: { referer?: string; signal: AbortSignal }): Promise<unknown>;
			};
			type Loading = { appWindowId: number; problems: string[]; loading: number };
			const registry = globalThis as Record<symbol, unknown>;
			const bridge = registry[Symbol.for(bridgeKey)] as Bridge | undefined;
			if (bridge === undefined) return { error: 'no browser bridge is published' };
			const watch = registry[Symbol.for(watchKey)] as Loading | undefined;
			const appWindow = watch === undefined ? null : BrowserWindow.fromId(watch.appWindowId);
			const focused = appWindow?.isFocused() ?? null;
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			if (watch !== undefined) watch.loading += 1;
			try {
				return { page: (await bridge.load(url, { referer, signal: controller.signal })) as never };
			} catch (error) {
				return { error: error instanceof Error ? error.message : String(error) };
			} finally {
				clearTimeout(timer);
				if (watch !== undefined) {
					watch.loading -= 1;
					if (appWindow !== null && !appWindow.isDestroyed() && appWindow.isFocused() !== focused) {
						watch.problems.push(`the app window's focus changed during the load of ${url}`);
					}
				}
			}
		},
		{ url, referer, timeoutMs: LOAD_TIMEOUT_MS, bridgeKey: BRIDGE_KEY, watchKey: WATCH_KEY }
	);
}

/** The html of a load that must have given a page, else a failure naming what it gave. */
function htmlOf(outcome: LoadOutcome): { url: string; status: number; html: string } {
	if ('page' in outcome && 'html' in outcome.page) return outcome.page;
	throw new Error(`expected a page, got ${JSON.stringify(outcome)}`);
}

/** Every request the fallback browser's partition saw, as main recorded it. */
function requestRecord(desktop: DesktopApp): Promise<RequestRecord[]> {
	return desktop.app.evaluate((_electron, key) => {
		const record = (globalThis as Record<symbol, RequestRecord[] | undefined>)[Symbol.for(key)];
		if (record === undefined)
			throw new Error('no browser request record: launch with browserOrigin');
		return record.map(({ url, resourceType, allowed }) => ({ url, resourceType, allowed }));
	}, REQUESTS_KEY);
}

const originOf = (url: string): string => URL.parse(url)?.origin ?? 'unparseable';
const hostOf = (url: string): string => URL.parse(url)?.hostname ?? 'unparseable';

/** Every allowed request in `record` to an origin other than `origin`: there must be none. */
const leaving = (record: RequestRecord[], origin: string): RequestRecord[] =>
	record.filter((request) => request.allowed && originOf(request.url) !== origin);

/** Waits until the app window's isFocused() reads the same twice, 500 ms apart. */
async function settledFocus(desktop: DesktopApp): Promise<void> {
	const focused = () =>
		desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFocused());
	await expect
		.poll(
			async () => {
				const before = await focused();
				await new Promise((done) => setTimeout(done, 500));
				return before === (await focused());
			},
			{ timeout: 15_000 }
		)
		.toBe(true);
}

/**
 * Installs the window watch in main (see the header). Throws unless the app window is
 * the only window, so the fallback window cannot exist yet.
 */
async function installWatch(desktop: DesktopApp): Promise<void> {
	await desktop.app.evaluate(({ app, BrowserWindow }, key) => {
		const windows = BrowserWindow.getAllWindows();
		if (windows.length !== 1)
			throw new Error(`expected only the app window, found ${windows.length}`);
		const appWindow = windows[0];
		const watch = {
			appWindowId: appWindow.id,
			problems: [] as string[],
			windowsCreated: 0,
			contentsCreated: 0,
			loading: 0
		};
		(globalThis as Record<symbol, unknown>)[Symbol.for(key)] = watch;
		app.on('browser-window-created', () => (watch.windowsCreated += 1));
		app.on('web-contents-created', () => (watch.contentsCreated += 1));
		app.on('browser-window-focus', (_event, window) => {
			if (window.id !== watch.appWindowId) watch.problems.push(`window ${window.id} took focus`);
		});
		for (const event of ['focus', 'blur'] as const) {
			appWindow.on(event as 'focus', () => {
				if (watch.loading > 0) watch.problems.push(`the app window got '${event}' during a load`);
			});
		}
		// Polled as well as heard: a window shown and hidden between events still shows
		// here. Each problem is noted once, however many polls see it.
		const note = (problem: string) => {
			if (!watch.problems.includes(problem)) watch.problems.push(problem);
		};
		const timer = setInterval(() => {
			const others = BrowserWindow.getAllWindows().filter(
				(window) => !window.isDestroyed() && window.id !== watch.appWindowId
			);
			// A page replaced after a crash or a stopped load is a new window, never a second one.
			if (others.length > 1) note(`${others.length} windows besides the app window at once`);
			for (const window of others) {
				if (window.isVisible()) note(`window ${window.id} was visible`);
				if (!window.webContents.isDestroyed() && !window.webContents.isAudioMuted()) {
					note(`window ${window.id} was not muted`);
				}
			}
			const focused = BrowserWindow.getFocusedWindow();
			if (focused !== null && focused.id !== watch.appWindowId) {
				note(`window ${focused.id} was the focused window`);
			}
		}, 25);
		app.once('before-quit', () => clearInterval(timer));
	}, WATCH_KEY);
}

const readWatch = (desktop: DesktopApp): Promise<Watch> =>
	desktop.app.evaluate((_electron, key) => {
		const watch = (globalThis as Record<symbol, Watch | undefined>)[Symbol.for(key)];
		if (watch === undefined) throw new Error('no window watch installed');
		const { appWindowId, problems, windowsCreated, contentsCreated } = watch;
		return { appWindowId, problems: [...problems], windowsCreated, contentsCreated };
	}, WATCH_KEY);

/**
 * The fallback window's state, read in main: every window but the app's. isFocusable
 * exists on macOS and Windows only, so on Linux focusable is null.
 */
const fallbackWindows = (desktop: DesktopApp, appWindowId: number) =>
	desktop.app.evaluate(
		({ BrowserWindow }, id) =>
			BrowserWindow.getAllWindows()
				.filter((window) => !window.isDestroyed() && window.id !== id)
				.map((window) => ({
					visible: window.isVisible(),
					focusable: process.platform === 'linux' ? null : window.isFocusable(),
					muted: window.webContents.isAudioMuted(),
					audible: window.webContents.isCurrentlyAudible()
				})),
		appWindowId
	);

/** Cookie names in the fallback browser's partition and in the app's default session. */
const cookieNames = (desktop: DesktopApp) =>
	desktop.app.evaluate(async ({ session }, partition) => {
		type Cookies = { get(filter: object): Promise<{ name: string }[]> };
		const names = async (cookies: Cookies) => (await cookies.get({})).map((cookie) => cookie.name);
		return {
			partition: await names(session.fromPartition(partition).cookies),
			app: await names(session.defaultSession.cookies)
		};
	}, SHOP_PARTITION);

/** Waits for the first report under `name` from a hostile page and returns it. */
async function reported(shop: ShopServer, name: string): Promise<string> {
	await expect
		.poll(() => shop.reports(name).length, { timeout: REPORT_TIMEOUT_MS })
		.toBeGreaterThan(0);
	return shop.reports(name)[0];
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * Whether `error` is Playwright losing main mid-call: app.quit() can end the process
 * before the evaluate's reply arrives, which rejects a quit that worked. Only this is
 * forgiven; the caller then checks the exit itself.
 */
function isDisconnect(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return (
		error.name === 'TargetClosedError' ||
		/Target page, context or browser has been closed|Target closed|Session closed/.test(
			error.message
		)
	);
}

const pathsRequested = (shop: ShopServer, path: string): number =>
	shop.requests.filter((request) => new URL(request.path, shop.origin).pathname === path).length;

test("shop-server's own check: no fixture it serves holds a resource hint", async () => {
	const shop = await startShopServer();
	try {
		const hints = (html: string): string[] =>
			parse(html)
				.querySelectorAll('link')
				.map((link) => (link.getAttribute('rel') ?? '').toLowerCase())
				.filter((rel) =>
					rel
						.split(/\s+/)
						.some((token) => ['preconnect', 'dns-prefetch', 'prefetch'].includes(token))
				);
		// The files on disk do hold them, so the check below is not empty.
		const raw = readFileSync(fixtureFileUrl('recorded-plain'), 'utf8');
		expect(hints(raw).length).toBeGreaterThan(0);
		expect(hints(stripResourceHints(raw))).toEqual([]);

		const links = (html: string): number => parse(html).querySelectorAll('link').length;
		for (const fixture of RECORDED_FIXTURES) {
			const response = await rawRequest(shop.port, { path: `/dp/${FIXTURE_ASINS[fixture]}?psc=1` });
			expect(response.status, fixture).toBe(200);
			expect(hints(response.body), fixture).toEqual([]);
			// Only the hints went: every other link, the asset ones included, stays.
			const file = readFileSync(fixtureFileUrl(fixture), 'utf8');
			expect(links(response.body), fixture).toBe(links(file) - hints(file).length);
		}
		expect(LARGE_PAGE_BYTES).toBeGreaterThan(MAX_PAGE_BYTES);
	} finally {
		await shop.close();
	}
});

test.describe('one app, the recorded pages and the hostile ones', () => {
	let shop: ShopServer;
	let desktop: DesktopApp;
	let downloads: string;

	test.beforeAll(async () => {
		test.setTimeout(90_000);
		shop = await startShopServer();
		downloads = makeTempDir('browser-downloads');
		desktop = await launchDesktop({ browserOrigin: shop.origin });
		const page = await desktop.app.firstWindow({ timeout: 30_000 });
		await expect(page).toHaveURL(`${desktop.origin}/`, { timeout: 30_000 });
		// Any download that got through would land here, not in the runner's own folder.
		await desktop.app.evaluate(({ app }, dir) => app.setPath('downloads', dir), downloads);
		await settledFocus(desktop);
		await installWatch(desktop);
	});

	test.afterAll(async () => {
		try {
			await desktop?.close();
		} finally {
			await shop?.close();
			if (downloads !== undefined) rmSync(downloads, { recursive: true, force: true });
		}
	});

	test('the live DOM classifies like the file', async () => {
		const page = htmlOf(await load(desktop, `${shop.origin}${PLAIN_PATH}`));
		expect(page.url).toBe(`${shop.origin}${PLAIN_PATH}`);
		expect(page.status).toBe(200);

		const file = classifyProductPage(readFileSync(fixtureFileUrl('recorded-plain'), 'utf8'));
		const live = classifyProductPage(page.html);
		// The file's own outcome, so a page that classifies as nothing cannot pass.
		expect(file).toMatchObject({ ok: true, pricePence: 1899 });
		const priced = (outcome: typeof file) =>
			outcome.ok ? { ok: true, title: outcome.title, pricePence: outcome.pricePence } : outcome;
		expect(priced(live)).toEqual(priced(file));
	});

	test("the wall's press lands on the product page", async () => {
		const wallUrl = `${shop.origin}${WALL_PATH}`;
		const wall = htmlOf(await load(desktop, wallUrl));
		expect(parse(wall.html).querySelector('#productTitle')).toBeNull();

		// The press the plain fetch makes, on the fixture origin: the form's action is a
		// path, so it is where the page's own button would submit.
		const press = clickThroughUrl(wall.html);
		expect(press, 'the wall is the button-only one').not.toBeNull();
		const { pathname, search } = new URL(press!);
		expect(pathname).toBe(CLICK_THROUGH_PATH);
		const landing = htmlOf(await load(desktop, `${shop.origin}${pathname}${search}`, wallUrl));

		expect(landing.url).toBe(`${shop.origin}${PLAIN_PATH}`);
		expect(parse(landing.html).querySelector('#productTitle')).not.toBeNull();
		expect(classifyProductPage(landing.html)).toMatchObject({ ok: true, pricePence: 1899 });
		// Pressed once, with the wall as its Referer.
		const presses = shop.requests.filter((request) => request.path.startsWith(CLICK_THROUGH_PATH));
		expect(presses.map((request) => request.headers.referer)).toEqual([wallUrl]);
	});

	test('no request leaves the fixture origin (r-01)', async () => {
		const before = (await requestRecord(desktop)).length;
		htmlOf(await load(desktop, `${shop.origin}${PLAIN_PATH}`));
		const record = await requestRecord(desktop);

		// The recorded page asks for Amazon's assets, and every one is cancelled.
		const amazonAssets = record
			.slice(before)
			.filter((request) => STATIC_HOSTS.includes(hostOf(request.url)));
		expect(amazonAssets.length, 'the page asked for no Amazon asset').toBeGreaterThan(0);
		expect(amazonAssets.filter((request) => request.allowed)).toEqual([]);
		expect(leaving(record, shop.origin)).toEqual([]);
	});

	test('a move to another origin is refused at every hop (c-4, c-6)', async () => {
		for (const path of [HOSTILE.redirect, HOSTILE.redirectChain]) {
			expect(await load(desktop, `${shop.origin}${path}`), path).toEqual({
				page: { refused: 'off_site' }
			});
		}
		// The chain's first hop was followed, so the second hop was decided on its own.
		expect(pathsRequested(shop, HOSTILE.redirectChain)).toBe(1);
		expect(pathsRequested(shop, HOSTILE.redirect)).toBe(2);

		// A navigation from the page's own script, after it loaded: refused, and the page stays.
		const navigate = htmlOf(await load(desktop, `${shop.origin}${HOSTILE.navigate}`));
		expect(navigate.url).toBe(`${shop.origin}${HOSTILE.navigate}`);
		await expect
			.poll(() => shop.reports('navigate'), { timeout: REPORT_TIMEOUT_MS })
			.toEqual(['trying', 'still-here']);
		await pause(LATE_REQUEST_MS);
		expect(shop.elsewhereRequests.map((request) => request.path)).toEqual([]);
	});

	test('pop-ups, downloads and permission requests are refused (c-4)', async () => {
		const { appWindowId } = await readWatch(desktop);
		const windowsBefore = desktop.app.windows().length;
		const fallbackBefore = (await fallbackWindows(desktop, appWindowId)).length;

		htmlOf(await load(desktop, `${shop.origin}${HOSTILE.popup}`));
		expect(await reported(shop, 'popup')).toBe('null,null');
		await pause(LATE_REQUEST_MS);
		expect(pathsRequested(shop, HOSTILE.popupTarget)).toBe(0);
		expect(desktop.app.windows().length).toBe(windowsBefore);
		expect((await fallbackWindows(desktop, appWindowId)).length).toBe(fallbackBefore);

		// Straight to the attachment, then from a page's download link.
		const direct = await load(desktop, `${shop.origin}${HOSTILE.download}`);
		expect('page' in direct && 'html' in direct.page, JSON.stringify(direct)).toBe(false);
		expect(pathsRequested(shop, HOSTILE.download), 'the download was never asked for').toBe(1);
		htmlOf(await load(desktop, `${shop.origin}${HOSTILE.downloadPage}`));
		expect(await reported(shop, 'download')).toBe('clicked');
		await pause(LATE_REQUEST_MS);
		expect(readdirSync(downloads)).toEqual([]);

		htmlOf(await load(desktop, `${shop.origin}${HOSTILE.permissions}`));
		const permissions = JSON.parse(await reported(shop, 'permissions')) as Record<string, string>;
		expect(Object.keys(permissions).sort()).toEqual([
			'camera',
			'geolocation',
			'notifications',
			'query-camera',
			'query-geolocation',
			'query-notifications'
		]);
		for (const [name, state] of Object.entries(permissions)) {
			expect(state, name).not.toBe('granted');
		}
		expect(shop.elsewhereRequests.map((request) => request.path)).toEqual([]);
	});

	test('it makes no sound (c-3)', async () => {
		const { appWindowId } = await readWatch(desktop);
		htmlOf(await load(desktop, `${shop.origin}${HOSTILE.audioPage}`));
		expect(await reported(shop, 'audio')).not.toBe('played');
		await pause(LATE_REQUEST_MS);
		expect(pathsRequested(shop, HOSTILE.audioFile)).toBe(0);
		const windows = await fallbackWindows(desktop, appWindowId);
		expect(windows.length).toBe(1);
		expect(windows[0]).toMatchObject({ muted: true, audible: false });
	});

	test("it cannot reach the app's origin or its cookies (c-4)", async () => {
		const target = `${desktop.origin}/health`;
		const before = (await requestRecord(desktop)).length;
		htmlOf(
			await load(desktop, `${shop.origin}${HOSTILE.appFetch}?${new URLSearchParams({ target })}`)
		);
		expect(await reported(shop, 'app-fetch')).toMatch(/^failed:/);
		// The fetch was asked for and cancelled before it was sent.
		const toApp = (await requestRecord(desktop))
			.slice(before)
			.filter((request) => originOf(request.url) === desktop.origin);
		expect(toApp.length, 'the page never fetched the app').toBeGreaterThan(0);
		expect(toApp.filter((request) => request.allowed)).toEqual([]);

		const cookies = await cookieNames(desktop);
		expect(cookies.partition).toContain(FIXTURE_COOKIE);
		expect(cookies.partition).not.toContain(SESSION_COOKIE);
		expect(cookies.app).toContain(SESSION_COOKIE);
		expect(cookies.app).not.toContain(FIXTURE_COOKIE);
	});

	test('a page over 5 MB is refused (c-6)', async () => {
		expect(await load(desktop, `${shop.origin}${HOSTILE.large}`)).toEqual({
			page: { refused: 'too_large' }
		});
		expect(pathsRequested(shop, HOSTILE.large)).toBe(1);
	});

	test('never shown, never focused, one hidden window, nothing off the fixture origin (c-3)', async () => {
		// One more load of its own, so this holds even when it runs alone.
		htmlOf(await load(desktop, `${shop.origin}${PLAIN_PATH}`));
		const watch = await readWatch(desktop);
		expect(watch.problems).toEqual([]);
		// Only the fallback window was ever made: once, or again after a stopped load
		// destroyed it, and never a webContents without a window (a pop-up's), nor two
		// at once (the watch notes that).
		expect(watch.windowsCreated).toBeGreaterThanOrEqual(1);
		expect(watch.contentsCreated).toBe(watch.windowsCreated);
		// The app window and the fallback one, which Playwright lists like any page.
		expect(desktop.app.windows().length).toBeLessThanOrEqual(2);
		const windows = await fallbackWindows(desktop, watch.appWindowId);
		expect(windows).toEqual([
			{
				visible: false,
				focusable: process.platform === 'linux' ? null : false,
				muted: true,
				audible: false
			}
		]);

		expect(leaving(await requestRecord(desktop), shop.origin)).toEqual([]);
		expect(shop.elsewhereRequests.map((request) => request.path)).toEqual([]);
	});
});

test('the fallback browser keeps its cookies across a relaunch (browser_cookies)', async () => {
	const shop = await startShopServer();
	const userData = makeTempDir('browser-cookies');
	let desktop: DesktopApp | undefined;
	try {
		desktop = await launchDesktop({ userData, browserOrigin: shop.origin });
		const wallUrl = `${shop.origin}${WALL_PATH}`;
		const press = new URL(clickThroughUrl(htmlOf(await load(desktop, wallUrl)).html)!);
		htmlOf(await load(desktop, `${shop.origin}${press.pathname}${press.search}`, wallUrl));
		expect((await cookieNames(desktop)).partition).toContain(FIXTURE_COOKIE);
		await desktop.close();
		desktop = undefined;

		// A used fallback leaves its partition here, so the packaged smoke's check that it
		// is absent looks in the right place.
		const partitions = join(userData, PARTITIONS_DIR);
		const made = existsSync(partitions) ? readdirSync(partitions) : [];
		expect(made, "the fallback browser's partition").toContain(SHOP_PARTITION_DIR);

		// The same userData, as background.e2e.ts relaunches: the clearance is still there,
		// read before any load, and still only in the browser's own store.
		desktop = await launchDesktop({ userData, browserOrigin: shop.origin });
		const cookies = await cookieNames(desktop);
		expect(cookies.partition).toContain(FIXTURE_COOKIE);
		expect(cookies.app).not.toContain(FIXTURE_COOKIE);
	} finally {
		await desktop?.close();
		await shop.close();
		rmSync(userData, { recursive: true, force: true });
	}
});

test('quitting during a load that never ends stops it and still quits in time (c-8)', async () => {
	const shop = await startShopServer();
	// Its own, so the DB can be read after the process is gone.
	const userData = makeTempDir('browser-quit');
	let desktop: DesktopApp | undefined;
	const marker = '[e2e-never-ending]';
	try {
		desktop = await launchDesktop({ userData, browserOrigin: shop.origin });
		// Captured first: after the exit, app.process() may throw on Windows.
		const child = desktop.app.process();
		// Started and left running: the outcome is logged, since main is gone by the end.
		await desktop.app.evaluate(
			(_electron, { url, bridgeKey, marker }) => {
				type Bridge = { load(url: string, options: { signal: AbortSignal }): Promise<unknown> };
				const bridge = (globalThis as Record<symbol, Bridge | undefined>)[Symbol.for(bridgeKey)];
				if (bridge === undefined) throw new Error('no browser bridge is published');
				void bridge.load(url, { signal: new AbortController().signal }).then(
					(page) => console.log(`${marker} ${JSON.stringify(page)}`),
					(error: unknown) => console.log(`${marker} ${JSON.stringify({ error: String(error) })}`)
				);
			},
			{ url: `${shop.origin}${HOSTILE.neverEnding}`, bridgeKey: BRIDGE_KEY, marker }
		);
		await expect.poll(() => pathsRequested(shop, HOSTILE.neverEnding), { timeout: 15_000 }).toBe(1);

		type Exit = { code: number | null; signal: NodeJS.Signals | null };
		const exited = new Promise<Exit>((done) => {
			if (child.exitCode !== null || child.signalCode !== null) {
				done({ code: child.exitCode, signal: child.signalCode });
			} else {
				child.once('exit', (code, signal) => done({ code, signal }));
			}
		});
		const limit = SHUTDOWN_DEADLINE_MS + 2_000;
		const started = Date.now();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<'timeout'>((done) => {
			timer = setTimeout(() => done('timeout'), limit);
		});
		// The quit is asynchronous (before-quit runs the shutdown), so this usually returns
		// first; if main is already gone, the disconnect is not a failure (isDisconnect).
		await desktop.app
			.evaluate(({ app }) => app.quit())
			.catch((error: unknown) => {
				if (!isDisconnect(error)) throw error;
			});
		const outcome = await Promise.race([exited, deadline]);
		const elapsed = Date.now() - started;
		clearTimeout(timer);
		expect(outcome, `the app was still running ${limit} ms after the quit`).not.toBe('timeout');
		// A clean exit, not a kill, within the deadline.
		expect(outcome, `quit:\n${desktop.output()}`).toEqual({ code: 0, signal: null });
		expect(elapsed).toBeLessThanOrEqual(limit);
		expect(desktop.output()).not.toMatch(/database is locked/i);
		// The DB opens once the app is gone, and holds no watch: no check ran, so the stopped
		// load left no watch, price or failure behind. Channels are the startup seed's.
		const { watches } = await dbSnapshot(userData);
		expect(watches).toEqual([]);
		// The stdout pipe can end a moment after the exit event.
		await expect
			.poll(() => desktop!.output(), { timeout: 5_000 })
			.toContain(`${marker} {"refused":"stopped"}`);
	} finally {
		await desktop?.close();
		await shop.close();
		rmSync(userData, { recursive: true, force: true });
	}
});
