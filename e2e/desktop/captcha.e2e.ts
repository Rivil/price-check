// The captcha parts in the real app (09-captcha-solving c-1..c-5, rule r-01): main's image
// reader, the solve window, and the notification and button that open it. PR CI only: these
// launch Electron and show windows.
//
// Every test has a loopback shop (src/desktop/testing/shop-server.ts) that answers each
// product page with a captcha until it is sent the right letters, and a userData seeded
// with a watch that met it and the wait for the user. The scheduler is off and no test
// presses Check now: a check's first request is a plain fetch, which the browser's test
// origin does not hold back from the live shop. So the re-checks after a solve are
// captcha-flow.spec.ts's to prove; here the hidden browser's load stands in for one.
//
// The record check runs after every test: main's own record of each request the shop
// partition saw, and the shop's second origin, which must never get one.
//
// The captcha image is on the shop's own origin, not on another one as Amazon's is: the
// policy's test origin is the only one it allows. So the image request's Referer is the
// whole page URL here; shop-session.spec.ts has the case of another origin.
import { rmSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { BrowserPage, CaptchaReading } from '../../src/lib/server/browser-bridge.ts';
import { CAPTCHA_NOTICE_TITLE } from '../../src/lib/server/alerts/captcha-notice.ts';
import { AMAZON_UK } from '../../src/lib/server/shops/amazon/adapter.ts';
import { classifyProductPage } from '../../src/lib/server/shops/amazon/classify.ts';
import { LOAD_FAILED_PAGE } from '../../src/desktop/browser-policy.ts';
import { SOLVE_WINDOW_TITLE } from '../../src/desktop/solve-window.ts';
import {
	CAPTCHA_SAMPLES,
	captchaImagePath,
	ELSEWHERE_LINK_ID,
	FIXTURE_ASINS,
	startShopServer,
	type CaptchaSample,
	type ShopServer
} from '../../src/desktop/testing/shop-server.ts';
import {
	clickNotification,
	dbSnapshot,
	launchDesktop,
	makeTempDir,
	recordedNotifications,
	seedCaptchaWait,
	type DesktopApp
} from './launch.ts';

/** The bridge main publishes (src/lib/server/browser-bridge.ts). */
const BRIDGE_KEY = 'price-check.browser';
/** main's request record under the seam (src/desktop/main.ts). */
const REQUESTS_KEY = 'price-check.e2e-browser-requests';
/** This spec's record of where the solve window's page tried to go (watchNavigations). */
const NAVIGATIONS_KEY = 'price-check.e2e-solve-navigations';

const SAMPLE = 'notcorrupted.jpg';
const ANSWER = CAPTCHA_SAMPLES[SAMPLE];
const WRONG_ANSWER = 'AAAAAA';

const ASIN = FIXTURE_ASINS['recorded-plain'];
const PRODUCT_PATH = `/dp/${ASIN}`;
const WATCH = {
	id: 'w0',
	shop: AMAZON_UK,
	productId: ASIN,
	canonicalUrl: `https://www.amazon.co.uk${PRODUCT_PATH}`,
	title: 'E2E Kettle'
};

const CALL_TIMEOUT_MS = 30_000;
const WINDOW_TIMEOUT_MS = 15_000;
/** Over the 15 seconds after which the notice reloads the page's data by itself. */
const PAGE_REFRESH_TIMEOUT_MS = 25_000;
/** Time for something that must not happen to happen. */
const LATE_MS = 2_000;
/** How long the text about a page that did not load must stay. */
const FAILED_TEXT_MS = 10_000;

let shop: ShopServer;
let userData: string;
let desktop: DesktopApp | undefined;
/** The app's own window, on the watchlist. */
let page: Page;

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The launched app; a test never runs without one. */
function running(): DesktopApp {
	if (desktop === undefined) throw new Error('the app is not running');
	return desktop;
}

async function launch(): Promise<void> {
	desktop = await launchDesktop({ userData, browserOrigin: shop.origin, notify: 'record' });
	page = await desktop.app.firstWindow({ timeout: 30_000 });
	await expect(page).toHaveURL(`${desktop.origin}/`, { timeout: 30_000 });
}

type RequestRecord = { url: string; allowed: boolean };

/** Every request the shop partition saw, as main recorded it. */
const requestRecord = (): Promise<RequestRecord[]> =>
	running().app.evaluate((_electron, key) => {
		const record = (globalThis as Record<symbol, RequestRecord[] | undefined>)[Symbol.for(key)];
		if (record === undefined) throw new Error('no browser request record');
		return record.map(({ url, allowed }) => ({ url, allowed }));
	}, REQUESTS_KEY);

/** The record check (r-01): fails if anything on the shop partition left the shop. */
async function expectNothingLeft(): Promise<void> {
	const left = (await requestRecord()).filter(
		({ url, allowed }) =>
			// The app's own fixed text, which is no request to anywhere.
			allowed && url !== LOAD_FAILED_PAGE && URL.parse(url)?.origin !== shop.origin
	);
	expect(left).toEqual([]);
	expect(shop.elsewhereRequests.map(({ path }) => path)).toEqual([]);
}

/** Quits the app, once its request record has been checked. */
async function quit(): Promise<void> {
	const closing = running();
	try {
		await expectNothingLeft();
	} finally {
		desktop = undefined;
		await closing.close();
	}
}

type WindowState = { title: string; visible: boolean };

const windowStates = (): Promise<WindowState[]> =>
	running().app.evaluate(({ BrowserWindow }) =>
		BrowserWindow.getAllWindows()
			.filter((window) => !window.isDestroyed())
			.map((window) => ({ title: window.getTitle(), visible: window.isVisible() }))
	);

const solveWindows = async (): Promise<WindowState[]> =>
	(await windowStates()).filter(({ title }) => title === SOLVE_WINDOW_TITLE);

/** The page of the window that `ask` opens. */
async function opened(ask: () => Promise<unknown>): Promise<Page> {
	const [solve] = await Promise.all([
		running().app.waitForEvent('window', { timeout: WINDOW_TIMEOUT_MS }),
		ask()
	]);
	return solve;
}

const solveButton = () => page.getByRole('button', { name: 'Solve captcha' });
const answerField = (solve: Page) => solve.locator('input[name="field-keywords"]');

/** The token of the captcha shown in `solve`; every captcha page the shop serves has its own. */
async function tokenIn(solve: Page): Promise<string> {
	const token = await solve
		.locator('input[name="amzn"]')
		.getAttribute('value', { timeout: WINDOW_TIMEOUT_MS });
	if (token === null) throw new Error('the captcha page has no token');
	return token;
}

/** Fails unless the user has a captcha's picture in front of them, in the one solve window. */
async function expectCaptchaSeen(solve: Page): Promise<void> {
	await expect
		.poll(
			() =>
				solve
					.locator('form img')
					.evaluate((image) => (image as HTMLImageElement).naturalWidth)
					.catch(() => 0),
			{ timeout: WINDOW_TIMEOUT_MS }
		)
		.toBeGreaterThan(0);
	expect(await solveWindows()).toEqual([{ title: SOLVE_WINDOW_TITLE, visible: true }]);
}

/** Types `answer` as the user would, and submits it. */
async function answerWith(solve: Page, answer: string): Promise<void> {
	await answerField(solve).fill(answer);
	await solve.getByRole('button', { name: 'Continue shopping' }).click();
}

type Navigation = { url: string; refused: boolean };

/**
 * Records in main every navigation the open solve window's page asks for from here on, and
 * whether the app refused it: this listener is added last, so the app's own have run.
 * On 'will-frame-navigate', which comes before 'will-navigate': the app refuses there, and
 * a refused navigation gets no further event.
 */
const watchNavigations = (): Promise<void> =>
	running().app.evaluate(
		({ BrowserWindow }, { title, key }) => {
			const solve = BrowserWindow.getAllWindows().find((window) => window.getTitle() === title);
			if (solve === undefined) throw new Error('no solve window is open');
			const navigations: Navigation[] = [];
			(globalThis as Record<symbol, unknown>)[Symbol.for(key)] = navigations;
			solve.webContents.on('will-frame-navigate', (event) => {
				navigations.push({ url: event.url, refused: event.defaultPrevented });
			});
		},
		{ title: SOLVE_WINDOW_TITLE, key: NAVIGATIONS_KEY }
	);

const navigations = (): Promise<Navigation[]> =>
	running().app.evaluate((_electron, key) => {
		const seen = (globalThis as Record<symbol, Navigation[] | undefined>)[Symbol.for(key)];
		if (seen === undefined) throw new Error('watchNavigations was not called');
		return seen.map(({ url, refused }) => ({ url, refused }));
	}, NAVIGATIONS_KEY);

/** Closes the solve window as its close button does. */
async function closeSolveWindow(solve: Page): Promise<void> {
	await running().app.evaluate(({ BrowserWindow }, title) => {
		for (const window of BrowserWindow.getAllWindows()) {
			if (window.getTitle() === title) window.close();
		}
	}, SOLVE_WINDOW_TITLE);
	await expect.poll(() => solve.isClosed()).toBe(true);
}

const requestsFor = (path: string) =>
	shop.requests.filter((request) => new URL(request.path, shop.origin).pathname === path);
const productRequests = (): number => requestsFor(PRODUCT_PATH).length;

/** One call of main's published browser, as a check makes it. */
function callBrowser<T>(call: 'load' | 'readCaptcha', url: string, referer?: string): Promise<T> {
	return running().app.evaluate(
		async (_electron, { call, url, referer, timeoutMs, key }) => {
			type Call = (
				url: string,
				options: { referer?: string; signal: AbortSignal }
			) => Promise<unknown>;
			const bridge = (globalThis as Record<symbol, Record<string, Call> | undefined>)[
				Symbol.for(key)
			];
			if (bridge === undefined) throw new Error('no browser bridge is published');
			return (await bridge[call](url, {
				referer,
				signal: AbortSignal.timeout(timeoutMs)
			})) as never;
		},
		{ call, url, referer, timeoutMs: CALL_TIMEOUT_MS, key: BRIDGE_KEY }
	);
}

test.beforeEach(async () => {
	shop = await startShopServer({ captcha: SAMPLE });
	userData = makeTempDir('captcha');
	await seedCaptchaWait(userData, WATCH);
	await launch();
});

test.afterEach(async () => {
	try {
		if (desktop !== undefined) await quit();
	} finally {
		await shop?.close();
		if (userData !== undefined) rmSync(userData, { recursive: true, force: true });
	}
});

test("nativeImage matches: main reads each sample's letters", async () => {
	const pageUrl = `${shop.origin}${PRODUCT_PATH}`;
	const read = (origin: string, sample: CaptchaSample) =>
		callBrowser<CaptchaReading>('readCaptcha', `${origin}${captchaImagePath(sample)}`, pageUrl);

	for (const [name, answer] of Object.entries(CAPTCHA_SAMPLES)) {
		const sample = name as CaptchaSample;
		const reading = await read(shop.origin, sample);
		expect(reading, sample).toEqual(answer === null ? { unreadable: true } : { answer });
		// One request per image, as the page's own <img> would send it.
		const asked = requestsFor(captchaImagePath(sample));
		expect(
			asked.map(({ headers }) => headers.referer),
			sample
		).toEqual([pageUrl]);
	}
	// Why the image is on the shop's own origin (see the header).
	expect(await read(shop.elsewhereOrigin, SAMPLE)).toEqual({ refused: 'off_site' });
});

test('a launch opens the solve window never by itself (c-3)', async () => {
	// The notice that the seeded wait is owed has been shown, so startup has seen the wait.
	await expect
		.poll(async () => (await recordedNotifications(running().app)).map(({ title }) => title))
		.toEqual([CAPTCHA_NOTICE_TITLE]);
	await expect(solveButton()).toBeVisible();
	await pause(LATE_MS);
	expect(await windowStates()).toHaveLength(1);
	expect(running().app.windows()).toHaveLength(1);
	expect(shop.requests).toEqual([]);
});

test('the user can see it, from the notification and from the button (c-3, c-5)', async () => {
	await expect.poll(async () => (await recordedNotifications(running().app)).length).toBe(1);
	const fromNotice = await opened(() => clickNotification(running().app, 0));
	await expectCaptchaSeen(fromNotice);

	// Asked for again, the open window stays as it is, with what was typed there.
	await answerField(fromNotice).fill('KRJ');
	const answered = page.waitForResponse((response) => response.request().method() === 'POST');
	await solveButton().click();
	expect((await answered).ok()).toBe(true);
	await pause(LATE_MS);
	expect(await solveWindows()).toHaveLength(1);
	await expect(answerField(fromNotice)).toHaveValue('KRJ');
	expect(productRequests()).toBe(1);

	// The watch's own page has the same button.
	await closeSolveWindow(fromNotice);
	await page.goto(`${running().origin}/watches/${WATCH.id}`);
	const fromButton = await opened(() => solveButton().click());
	await expectCaptchaSeen(fromButton);
	expect(await recordedNotifications(running().app)).toHaveLength(1);
});

test('the user can solve it, and it is solved for the checks too (c-4, c-5)', async () => {
	await expect(page.getByText(/blocked/i)).not.toHaveCount(0);
	const solve = await opened(() => solveButton().click());
	await expectCaptchaSeen(solve);

	await answerWith(solve, ANSWER);
	await expect.poll(() => solve.isClosed(), { timeout: WINDOW_TIMEOUT_MS }).toBe(true);
	expect(await solveWindows()).toEqual([]);

	// Nothing here reloads the page: it has to notice by itself.
	await expect(solveButton()).toHaveCount(0, { timeout: PAGE_REFRESH_TIMEOUT_MS });
	await expect(page.getByText(/blocked/i)).toHaveCount(0);
	await expect(page.getByText(WATCH.title)).toBeVisible();
	expect((await dbSnapshot(userData)).waits).toEqual([]);

	// The hidden browser, which the checks use, gets the product where the user got one.
	const loaded = await callBrowser<BrowserPage>('load', `${shop.origin}${PRODUCT_PATH}?psc=1`);
	if (!('html' in loaded)) throw new Error(`the hidden load was refused: ${loaded.refused}`);
	expect(classifyProductPage(loaded.html)).toMatchObject({ ok: true, pricePence: 1899 });
});

test('a wrong answer keeps it open (c-4)', async () => {
	const solve = await opened(() => solveButton().click());
	const first = await tokenIn(solve);

	await answerWith(solve, WRONG_ANSWER);
	// Amazon's next captcha, in the same window.
	await expect(solve.locator('input[name="amzn"]')).not.toHaveValue(first, {
		timeout: WINDOW_TIMEOUT_MS
	});
	await pause(LATE_MS);
	expect(solve.isClosed()).toBe(false);
	await expectCaptchaSeen(solve);
	await expect(solveButton()).toBeVisible();
	expect((await dbSnapshot(userData)).waits).toHaveLength(1);
});

test('each opening loads a fresh page, also after a relaunch (c-4)', async () => {
	const tokens: string[] = [];
	const openFresh = async (): Promise<Page> => {
		const before = productRequests();
		const solve = await opened(() => solveButton().click());
		tokens.push(await tokenIn(solve));
		expect(productRequests()).toBe(before + 1);
		return solve;
	};

	await closeSolveWindow(await openFresh());
	await openFresh();
	await quit();
	await launch();
	await openFresh();
	expect(new Set(tokens).size, tokens.join()).toBe(3);
});

test('the captcha page reaches no other site (r-01)', async () => {
	const solve = await opened(() => solveButton().click());
	const token = await tokenIn(solve);
	await watchNavigations();
	// A real click, but not waited on: the app cancels the navigation it starts, and
	// Playwright would wait for that one to finish until the test timed out.
	await solve.locator(`#${ELSEWHERE_LINK_ID}`).click({ noWaitAfter: true });
	await expect
		.poll(navigations)
		.toEqual([{ url: `${shop.elsewhereOrigin}/linked`, refused: true }]);
	await pause(LATE_MS);

	// Its script was asked for and cancelled, and its link led nowhere.
	const elsewhere = (await requestRecord()).filter(
		({ url }) => URL.parse(url)?.origin === shop.elsewhereOrigin
	);
	expect(elsewhere.length, 'the page asked for nothing elsewhere').toBeGreaterThan(0);
	expect(elsewhere.filter(({ allowed }) => allowed)).toEqual([]);
	expect(await tokenIn(solve)).toBe(token);
	await expectNothingLeft();
});

test('a page that could not load says so for 10 seconds, then the window closes', async () => {
	// Nothing listens on the shop's port any more.
	await shop.close();
	const askedAt = Date.now();
	const solve = await opened(() => solveButton().click());
	let closedAt: number | null = null;
	solve.on('close', () => (closedAt = Date.now()));
	const text = solve.getByRole('heading', { name: "Amazon's page did not load" });
	await expect(text).toBeVisible({ timeout: WINDOW_TIMEOUT_MS });

	// The load failed after askedAt, so the text is due to stay past this moment.
	await pause(Math.max(0, askedAt + FAILED_TEXT_MS - 1_000 - Date.now()));
	await expect(text).toBeVisible({ timeout: 500 });
	await expect.poll(() => closedAt, { timeout: WINDOW_TIMEOUT_MS }).not.toBeNull();
	expect(closedAt! - askedAt).toBeGreaterThanOrEqual(FAILED_TEXT_MS);
	expect(await solveWindows()).toEqual([]);
	// The captcha still waits, and can be asked for again.
	await expect(solveButton()).toBeVisible();
});
