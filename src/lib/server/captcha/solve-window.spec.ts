import { parse } from 'node-html-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishBrowserBridge, type BrowserBridge } from '../browser-bridge.ts';
import { captchaWait } from '../db/captcha-wait.schema.ts';
import { publishRuntime } from '../runtime-bridge.ts';
import { createTestDb, type TestDb } from '../testing/test-db.ts';
import { createSolveJudge, openSolveWindow } from './solve-window.ts';

// The real parser, which one test has give a page that is slow to read.
vi.mock('node-html-parser', async (importOriginal) => {
	const real = await importOriginal<typeof import('node-html-parser')>();
	return { ...real, parse: vi.fn(real.parse) };
});

const fixtures = Object.fromEntries(
	Object.entries(
		// Stryker disable next-line all: import.meta.glob needs literal args for Vite's static transform
		import.meta.glob<string>('../shops/amazon/fixtures/*.html', {
			query: '?raw',
			import: 'default',
			eager: true
		})
	).map(([path, html]) => [path.replace(/^.*\/fixtures\//, '').replace(/\.html$/, ''), html])
);

const BRIDGE_KEY = Symbol.for('price-check.browser');
const RUNTIME_KEY = Symbol.for('price-check.runtime');
const PAGE = 'https://www.amazon.co.uk/dp/B0TESTAAAA';
const OTHER_PRODUCT = 'https://www.amazon.co.uk/Another-Thing/dp/B0TESTBBBB?ref=x';
const HOME = 'https://www.amazon.co.uk/';
const PRODUCT = fixtures['synthetic-plain'];
const HOME_HTML = '<html><head><title>Amazon.co.uk</title></head><body>Hello</body></html>';

let h: TestDb;
/** How many waits there were each time a pass was asked for. */
let passes: Promise<number>[];

const rows = () => h.db.select().from(captchaWait);
const seed = (pageUrl = PAGE) =>
	h.db.insert(captchaWait).values({ shop: 'amazon-uk', pageUrl, startedAt: new Date() });

function publish(openWindow: BrowserBridge['openSolveWindow']): void {
	publishBrowserBridge({
		load: () => Promise.reject(new Error('no page is loaded here')),
		openSolveWindow: openWindow
	});
}

beforeEach(async () => {
	h = await createTestDb();
	passes = [];
	publishRuntime({
		requestPass: () => void passes.push(rows().then((found) => found.length)),
		stop: async () => {},
		closeDb: async () => {}
	});
});

afterEach(() => {
	Reflect.deleteProperty(globalThis, BRIDGE_KEY);
	Reflect.deleteProperty(globalThis, RUNTIME_KEY);
	vi.restoreAllMocks();
	h.dispose();
});

describe('judge', () => {
	it.each([
		'synthetic-captcha',
		'synthetic-puzzle',
		'synthetic-captcha-changed',
		'recorded-captcha-continue',
		'synthetic-sign-in'
	])('not solved yet: %s', async (name) => {
		expect(fixtures[name]).toBeTypeOf('string');
		await seed();
		const judge = createSolveJudge(h.db, PAGE);
		// Also at the product's own URL, where Amazon serves its robot checks.
		for (const url of [PAGE, `${HOME}ap/signin`]) {
			expect(await judge({ url, status: 200, html: fixtures[name] })).not.toBe('cleared');
		}
		expect(await rows()).toHaveLength(1);
		expect(passes).toEqual([]);
	});

	it('a robot check is left to the user, never reloaded', async () => {
		const judge = createSolveJudge(h.db, PAGE);
		for (const name of ['synthetic-captcha', 'synthetic-puzzle', 'recorded-captcha-continue']) {
			expect(await judge({ url: PAGE, status: 503, html: fixtures[name] }), name).toBe('keep');
		}
	});

	it.each([
		['the product page on the first load', { url: PAGE, status: 200, html: PRODUCT }],
		["another product's page", { url: OTHER_PRODUCT, status: 200, html: PRODUCT }],
		["a 404 on the product's own URL", { url: PAGE, status: 404, html: '<p>Not here</p>' }]
	])('counts as solved: %s', async (_, page) => {
		await seed();
		expect(await createSolveJudge(h.db, PAGE)(page)).toBe('cleared');
		expect(await rows()).toEqual([]);
		expect(passes).toHaveLength(1);
	});

	it.each([
		['a help page', { url: `${HOME}gp/help/customer/display.html`, status: 200, html: HOME_HTML }],
		['the home page', { url: HOME, status: 200, html: HOME_HTML }],
		['a 503', { url: PAGE, status: 503, html: PRODUCT }],
		['a browser error page', { url: 'chrome-error://chromewebdata/', status: 200, html: PRODUCT }],
		["a 404 on another product's URL", { url: OTHER_PRODUCT, status: 404, html: HOME_HTML }]
	])('another page is no proof: %s', async (_, page) => {
		await seed();
		const judge = createSolveJudge(h.db, PAGE);
		expect(await judge(page)).toBe('reload');
		// Once is enough: the user may be reading it.
		expect(await judge(page)).toBe('keep');
		expect(await judge(page)).toBe('keep');
		expect(await rows()).toHaveLength(1);
		expect(passes).toEqual([]);
	});

	it('after another captcha, the page its answer leads to may be reloaded again', async () => {
		const judge = createSolveJudge(h.db, PAGE);
		const home = { url: HOME, status: 200, html: HOME_HTML };
		const captcha = { url: PAGE, status: 200, html: fixtures['synthetic-captcha'] };
		expect(await judge(home)).toBe('reload');
		expect(await judge(captcha)).toBe('keep');
		expect(await judge(home)).toBe('reload');
	});

	it('a wait that names no product is solved by any product page, not by a 404', async () => {
		await seed(HOME);
		const judge = createSolveJudge(h.db, HOME);
		expect(await judge({ url: PAGE, status: 404, html: HOME_HTML })).toBe('reload');
		expect(await judge({ url: PAGE, status: 200, html: PRODUCT })).toBe('cleared');
	});

	it('order: the wait is gone before the one pass is asked for', async () => {
		await seed();
		const judge = createSolveJudge(h.db, PAGE);
		const page = { url: PAGE, status: 200, html: PRODUCT };
		expect(await Promise.all([judge(page), judge(page)])).toEqual(['cleared', 'cleared']);
		expect(await judge(page)).toBe('cleared');
		expect(await Promise.all(passes)).toEqual([0]);
	});

	it('not cleared, not closed: a failed delete keeps the window, and is tried again', async () => {
		await seed();
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(h.db, 'delete').mockImplementationOnce(() => {
			throw new Error(`locked: ${PAGE}`);
		});
		const judge = createSolveJudge(h.db, PAGE);
		const page = { url: PAGE, status: 200, html: PRODUCT };
		expect(await judge(page)).toBe('keep');
		expect(passes).toEqual([]);
		expect(await rows()).toHaveLength(1);
		expect(logged).toHaveBeenCalledTimes(1);
		expect(String(logged.mock.calls[0])).not.toContain(PAGE);

		expect(await judge(page)).toBe('cleared');
		expect(passes).toHaveLength(1);
	});

	it('a pass that cannot be asked for does not hold the window open', async () => {
		await seed();
		vi.spyOn(console, 'error').mockImplementation(() => {});
		Reflect.deleteProperty(globalThis, RUNTIME_KEY);
		const judge = createSolveJudge(h.db, PAGE);
		expect(await judge({ url: PAGE, status: 200, html: PRODUCT })).toBe('cleared');
		expect(await rows()).toEqual([]);
	});

	it.each([
		['too large', { maxBytes: 10 }, PRODUCT],
		// Deeply nested, so its parse alone runs far past a millisecond.
		['too slow', { timeoutMs: 1 }, '<div>'.repeat(200_000)]
	])('unreadable page: %s', async (_, guard, html) => {
		await seed();
		const judge = createSolveJudge(h.db, PAGE, guard);
		expect(await judge({ url: PAGE, status: 200, html })).toBe('keep');
		expect(await rows()).toHaveLength(1);
		expect(passes).toEqual([]);
	});

	it('slow to read: a page that parses fast is ended at the limit, and the wait stays', async () => {
		await seed();
		const guard = { timeoutMs: 200 };
		// The first look at the parsed page is the robot check's; a later one is the proof's.
		for (const slowUse of [1, 3]) {
			const root = parse(PRODUCT);
			const query = root.querySelector.bind(root);
			let uses = 0;
			root.querySelector = (selector: string) => {
				if (++uses === slowUse) {
					// Ends by itself, so that a missing limit fails the test and doesn't hang it.
					const stop = performance.now() + 2000;
					while (performance.now() < stop);
				}
				return query(selector);
			};
			vi.mocked(parse).mockImplementationOnce(() => root);

			// Given time, this product page would count as solved.
			const judge = createSolveJudge(h.db, PAGE, guard);
			const started = performance.now();
			expect(await judge({ url: PAGE, status: 200, html: PRODUCT }), `${slowUse}`).toBe('keep');
			expect(performance.now() - started).toBeLessThan(1000);
			expect(uses).toBe(slowUse);
			expect(await rows()).toHaveLength(1);
			expect(passes).toEqual([]);
		}
	});
});

describe('openSolveWindow', () => {
	it("opens the wait's own page, with a judge that ends the wait", async () => {
		await seed();
		const openWindow = vi.fn<NonNullable<BrowserBridge['openSolveWindow']>>(async () => true);
		publish(openWindow);
		expect(await openSolveWindow(h.db)).toBeNull();
		expect(openWindow).toHaveBeenCalledExactlyOnceWith(PAGE, expect.any(Function));

		const [, judge] = openWindow.mock.calls[0];
		expect(await judge({ url: PAGE, status: 200, html: PRODUCT })).toBe('cleared');
		expect(await rows()).toEqual([]);
	});

	it('stale notification: with no wait nothing is opened', async () => {
		const openWindow = vi.fn(async () => true);
		publish(openWindow);
		expect(await openSolveWindow(h.db)).toBe('/');
		expect(openWindow).not.toHaveBeenCalled();
	});

	it('goes to the watchlist when no window opened', async () => {
		await seed();
		expect(await openSolveWindow(h.db)).toBe('/');
		publish(undefined);
		expect(await openSolveWindow(h.db)).toBe('/');
		publish(async () => false);
		expect(await openSolveWindow(h.db)).toBe('/');

		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		publish(() => Promise.reject(new Error(`no window for ${PAGE}`)));
		expect(await openSolveWindow(h.db)).toBe('/');
		expect(logged).toHaveBeenCalledTimes(1);
		expect(String(logged.mock.calls[0])).not.toContain(PAGE);
	});
});
