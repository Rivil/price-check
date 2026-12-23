// The browser fallback end to end: the real test database, checks, scheduler,
// registry, Amazon adapter, rate-limited client and browser lane, joined by the real
// checkUrl. Faked: fetch (recorded fixtures only), the published browser and report
// bridges, and the system clock. The shop modules are loaded afresh for each test, as
// a launch loads them, so no wall memory, cookie or queue carries over.
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	publishBrowserBridge,
	type BrowserLoadOptions,
	type BrowserPage
} from './browser-bridge.ts';
import {
	UNFINISHED_MESSAGE,
	checkDue,
	checkNow,
	dueWatches,
	settleUnfinishedChecks
} from './checks.ts';
import { checkFailure, pricePoint, watch } from './db/schema.ts';
import { publishReportBridge, type ReportBridge } from './report-bridge.ts';
import { startScheduler } from './scheduler.ts';
import { FIXTURES } from './shops/amazon/fixtures/manifest.ts';
import recordedWall from './shops/amazon/fixtures/recorded-captcha-continue.html?raw';
import recordedPlain from './shops/amazon/fixtures/recorded-plain.html?raw';
import syntheticCaptcha from './shops/amazon/fixtures/synthetic-captcha.html?raw';
import { clickThroughUrl } from './shops/amazon/wall.ts';
import { failure, type CheckResult } from './shops/types.ts';
import { createTestDb, type TestDb } from './testing/test-db.ts';
import { addWatch } from './watches.ts';

const HOUR = 60 * 60 * 1000;
/** startScheduler's interval when CHECK_INTERVAL_HOURS is unset. */
const INTERVAL = 6 * HOUR;
const NOW = new Date('2026-12-12T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const BRIDGE_KEY = Symbol.for('price-check.browser');
const LANE_KEY = Symbol.for('price-check.browser-lane');
const REPORTS_KEY = Symbol.for('price-check.reports');

const ASINS = ['B0TESTPLN1', 'B0TESTPLN2', 'B0TESTPLN3', 'B0TESTPLN4'] as const;
type Asin = (typeof ASINS)[number];
const [FIRST, SECOND, THIRD, FOURTH] = ASINS;
const canonicalUrl = (asin: Asin) => `https://www.amazon.co.uk/dp/${asin}`;
const pageUrl = (asin: Asin) => `${canonicalUrl(asin)}?psc=1`;
const PAGES: ReadonlySet<string> = new Set(ASINS.map(pageUrl));
/** Where the recorded button-only wall's form goes. */
const SUBMIT = clickThroughUrl(recordedWall) as string;
/** What the plain path requests when the wall stands: page, press, page. */
const PLAIN_WALL = [pageUrl(FIRST), SUBMIT, pageUrl(FIRST)];

const manifest = FIXTURES['recorded-plain'].expect;
const PRICE = manifest.ok ? manifest.pricePence : NaN;
const OLD_PRICE = 2500;
const ROBOT_CHECK = 'Amazon served a robot-check (captcha) page';

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => (resolve = r));
	return { promise, resolve };
}

/** Lets every queued promise continuation run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

let h: TestDb;
/** Every plain request made, in order. */
let fetched: string[];
/** Requests and loads of a URL no fixture covers; any entry fails the test (r-01). */
let unexpected: string[];
/** Run in order after each test, before the database closes, passed or not. */
let cleanups: (() => unknown)[];

function clearBridges() {
	for (const key of [BRIDGE_KEY, LANE_KEY, REPORTS_KEY]) {
		delete (globalThis as Record<symbol, unknown>)[key];
	}
}

/** A launch's shop modules: their own shared client, adapter and wall memory. */
async function launch() {
	vi.resetModules();
	return import('./shops/index.ts');
}

/** Amazon as it walls a plain fetch: the button takes the press, then walls again. */
async function walledFetch(url: string): Promise<Response> {
	fetched.push(url);
	if (PAGES.has(url)) return new Response(recordedWall, { status: 200 });
	if (url === SUBMIT) return new Response(null, { status: 302, headers: { location: '/' } });
	unexpected.push(`fetch ${url}`);
	throw new Error(`unexpected fetch of ${url}`);
}

/**
 * Publishes a browser that answers each load with `serve`. shutdown() does what main's
 * does on a quit: the load in flight, and any later one, is refused 'stopped'.
 */
function publishFakeBrowser(
	serve: (url: string, options: BrowserLoadOptions) => BrowserPage | Promise<BrowserPage>
) {
	const loads: string[] = [];
	const stop = deferred<BrowserPage>();
	let stopped = false;
	let inFlight = 0;
	const fake = {
		loads,
		maxInFlight: 0,
		shutdown() {
			stopped = true;
			stop.resolve({ refused: 'stopped' });
		}
	};
	publishBrowserBridge({
		async load(url, options) {
			loads.push(url);
			if (!PAGES.has(url) && url !== SUBMIT) {
				unexpected.push(`browser ${url}`);
				throw new Error(`unexpected browser load of ${url}`);
			}
			if (stopped) return { refused: 'stopped' };
			inFlight++;
			fake.maxInFlight = Math.max(fake.maxInFlight, inFlight);
			try {
				return await Promise.race([serve(url, options), stop.promise]);
			} finally {
				inFlight--;
			}
		}
	});
	cleanups.push(() => fake.shutdown());
	return fake;
}

/** A browser whose every load hangs; `loading` resolves once the first has begun. */
function publishHungBrowser() {
	const loading = deferred();
	const browser = publishFakeBrowser(() => {
		loading.resolve();
		return new Promise<BrowserPage>(() => {});
	});
	return { ...browser, loading: loading.promise };
}

function publishFakeReports() {
	const checkSettled = vi.fn<ReportBridge['checkSettled']>();
	publishReportBridge({
		status: () => ({ available: true, answer: 'yes' }),
		setAnswer: async () => true,
		reportError: vi.fn(),
		checkSettled,
		diagnostics: () => '{}'
	});
	return checkSettled;
}

/** Starts the app's scheduler, whose first pass begins at once; stop() waits for it. */
function startPass(check: (url: string) => Promise<CheckResult>) {
	// An env of its own: under Vitest's, startScheduler never starts.
	const controls = startScheduler({ env: {}, building: false, db: h.db, check });
	if (controls === null) throw new Error('the scheduler did not start');
	cleanups.push(() => controls.stop());
	return controls;
}

/** A watch last checked `sinceCheck` ms ago, with a failure showing. */
async function seedWatch(id: string, asin: Asin, sinceCheck: number) {
	await h.db.insert(watch).values({
		id,
		shop: 'amazon-uk',
		productId: asin,
		canonicalUrl: canonicalUrl(asin),
		title: 'Old Title',
		pricePence: OLD_PRICE,
		lastCheckedAt: ago(sinceCheck),
		lastCheckReason: 'unavailable',
		lastCheckMessage: 'currently unavailable'
	});
}

const stored = async (id: string) => (await h.db.select().from(watch).where(eq(watch.id, id)))[0];
const points = (id: string) => h.db.select().from(pricePoint).where(eq(pricePoint.watchId, id));
const failures = (id: string) =>
	h.db.select().from(checkFailure).where(eq(checkFailure.watchId, id));

beforeEach(async () => {
	fetched = [];
	unexpected = [];
	cleanups = [];
	clearBridges();
	h = await createTestDb();
	vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
	vi.stubGlobal('fetch', walledFetch);
	// The shared client's real config, with a tiny gap.
	vi.stubEnv('SHOP_MIN_GAP_MS', '1');
	vi.stubEnv('SHOP_JITTER_MS', '0');
});
afterEach(async () => {
	for (const cleanup of cleanups) await cleanup();
	clearBridges();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	h.dispose();
	expect(unexpected).toEqual([]);
});

describe('browser fallback, end to end', () => {
	it('c-1: a walled scheduled check records the price the browser reads', async () => {
		await seedWatch('w1', FIRST, 7 * HOUR);
		const browser = publishFakeBrowser((url) => ({ url, status: 200, html: recordedPlain }));
		const { checkUrl } = await launch();

		await startPass(checkUrl).stop();

		expect(fetched).toEqual(PLAIN_WALL);
		expect(browser.loads).toEqual([pageUrl(FIRST)]);
		expect(await points('w1')).toEqual([
			{ id: expect.any(String), watchId: 'w1', pricePence: PRICE, checkedAt: NOW }
		]);
		expect(await failures('w1')).toEqual([]);
		expect(await stored('w1')).toMatchObject({
			pricePence: PRICE,
			lastCheckedAt: NOW,
			lastCheckReason: null,
			lastCheckMessage: null,
			checkStartedAt: null
		});
	});

	it("c-2: a real captcha in the browser is blocked at 'captcha', and reported so", async () => {
		await seedWatch('w1', FIRST, 7 * HOUR);
		const browser = publishFakeBrowser((url) => ({ url, status: 200, html: syntheticCaptcha }));
		const checkSettled = publishFakeReports();
		const { checkUrl } = await launch();

		await startPass(checkUrl).stop();

		expect(fetched).toEqual(PLAIN_WALL);
		// One load of the product page: nothing was pressed or submitted.
		expect(browser.loads).toEqual([pageUrl(FIRST)]);
		expect(await failures('w1')).toEqual([
			{
				id: expect.any(String),
				watchId: 'w1',
				reason: 'blocked',
				message: ROBOT_CHECK,
				checkedAt: NOW,
				stage: 'captcha'
			}
		]);
		expect(await points('w1')).toEqual([]);
		expect(await stored('w1')).toMatchObject({
			pricePence: OLD_PRICE,
			lastCheckReason: 'blocked',
			checkStartedAt: null
		});
		expect(checkSettled.mock.calls).toEqual([
			[
				{
					ok: false,
					watchId: 'w1',
					shop: 'amazon-uk',
					productId: FIRST,
					reason: 'blocked',
					stage: 'captcha'
				}
			]
		]);
	});

	it("c-5: with no bridge published the wall is blocked at 'wall', as before", async () => {
		await seedWatch('w1', FIRST, 7 * HOUR);
		const { checkUrl } = await launch();

		await startPass(checkUrl).stop();

		expect(fetched).toEqual(PLAIN_WALL);
		expect(await failures('w1')).toEqual([
			{
				id: expect.any(String),
				watchId: 'w1',
				reason: 'blocked',
				message: ROBOT_CHECK,
				checkedAt: NOW,
				stage: 'wall'
			}
		]);
		expect(await points('w1')).toEqual([]);
		expect(await stored('w1')).toMatchObject({
			pricePence: OLD_PRICE,
			lastCheckedAt: NOW,
			lastCheckReason: 'blocked',
			lastCheckMessage: ROBOT_CHECK,
			checkStartedAt: null
		});
	});

	it('c-8 queue: a scheduler pass, a Check now and an add take turns in the one browser', async () => {
		await seedWatch('armed', FIRST, HOUR);
		await seedWatch('manual', SECOND, HOUR);
		await seedWatch('scheduled', THIRD, 7 * HOUR);
		const release = deferred();
		/** The product each load belongs to, in order: a press names its page as referer. */
		const turns: string[] = [];
		const pressed = new Set<string>();
		const browser = publishFakeBrowser(async (url, { referer }) => {
			// Arms browser-first below, before anything is queued.
			if (url === pageUrl(FIRST)) return { url, status: 200, html: recordedPlain };
			const page = referer ?? url;
			turns.push(page);
			// The first load holds the browser until all three checks have been started.
			await release.promise;
			await flush();
			// Each product shows the button wall, so each check loads, presses and reloads.
			if (url === SUBMIT) {
				pressed.add(page);
				return { url: 'https://www.amazon.co.uk/', status: 200, html: '<title>Home</title>' };
			}
			return { url, status: 200, html: pressed.has(page) ? recordedPlain : recordedWall };
		});
		const { checkUrl, defaultRegistry } = await launch();
		// A plain wall: every later check goes straight to the browser.
		await checkNow(h.db, 'armed', { check: checkUrl });
		expect(fetched).toEqual(PLAIN_WALL);

		const scheduler = startPass(checkUrl);
		const manual = checkNow(h.db, 'manual', { check: checkUrl });
		const added = addWatch(
			h.db,
			{ url: canonicalUrl(FOURTH), target: '' },
			{ identify: (url) => defaultRegistry.identify(url), check: checkUrl, newId: () => 'added' }
		);
		// A re-check waits at the captcha gate for the one before it, so they never all ask
		// the browser at once. With the first load held, the rest get time to overtake.
		// Not vi.waitFor, which would move the fake clock on.
		while (turns.length === 0) await flush();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(turns).toHaveLength(1);
		release.resolve();
		await Promise.all([scheduler.stop(), manual, added]);

		expect(browser.maxInFlight).toBe(1);
		// Still browser-first: not one more plain request.
		expect(fetched).toEqual(PLAIN_WALL);
		// One check's three loads end before the next check's begin, whichever came first.
		const order = [turns[0], turns[3], turns[6]];
		expect(turns).toEqual(order.flatMap((page) => [page, page, page]));
		expect([...order].sort()).toEqual([SECOND, THIRD, FOURTH].map(pageUrl));
		for (const id of ['manual', 'scheduled', 'added']) {
			expect(await points(id), id).toMatchObject([{ pricePence: PRICE, checkedAt: NOW }]);
			expect(await failures(id), id).toEqual([]);
			expect(await stored(id), id).toMatchObject({
				pricePence: PRICE,
				lastCheckReason: null,
				checkStartedAt: null
			});
		}
	});

	it('c-8 quit: a load the quit stops ends as a failed check with no price', async () => {
		await seedWatch('w1', FIRST, 7 * HOUR);
		const browser = publishHungBrowser();
		const { checkUrl } = await launch();
		const scheduler = startPass(checkUrl);
		await browser.loading;
		expect((await stored('w1')).checkStartedAt).toEqual(NOW);

		browser.shutdown();
		await scheduler.stop();

		expect(await points('w1')).toEqual([]);
		expect(await failures('w1')).toMatchObject([
			{ reason: 'fetch_failed', checkedAt: NOW, stage: 'browser' }
		]);
		expect(await stored('w1')).toMatchObject({
			pricePence: OLD_PRICE,
			lastCheckReason: 'fetch_failed',
			checkStartedAt: null
		});
	});

	it('c-7: a check dropped mid-load is one failed check after a restart, not fetched again', async () => {
		await seedWatch('w1', FIRST, 7 * HOUR);
		const browser = publishHungBrowser();
		const { checkUrl } = await launch();
		const [due] = await dueWatches(h.db, NOW, INTERVAL);
		expect(due.id).toBe('w1');
		const dropped = checkDue(h.db, due, INTERVAL, { check: checkUrl });
		cleanups.push(() => dropped);
		await browser.loading;

		// The app dies here and starts again: settling comes first, then the scheduler.
		const relaunched = await launch();
		expect(await settleUnfinishedChecks(h.db)).toBe(1);

		expect(await failures('w1')).toEqual([
			{
				id: expect.any(String),
				watchId: 'w1',
				reason: 'fetch_failed',
				message: UNFINISHED_MESSAGE,
				checkedAt: NOW,
				stage: null
			}
		]);
		expect(await points('w1')).toEqual([]);
		expect(await stored('w1')).toMatchObject({
			lastCheckReason: 'fetch_failed',
			checkStartedAt: null
		});
		expect(await dueWatches(h.db, NOW, INTERVAL)).toEqual([]);
		await startPass(relaunched.checkUrl).stop();
		expect(fetched).toEqual(PLAIN_WALL);
		expect(browser.loads).toEqual([pageUrl(FIRST)]);
		expect(await failures('w1')).toHaveLength(1);
	});

	it('scheduler claims first: no fetch without a claim, or of a watch Check now holds', async () => {
		await seedWatch('first', FIRST, 8 * HOUR);
		await seedWatch('second', SECOND, 7 * HOUR);
		const blocked = failure('blocked', ROBOT_CHECK, 'wall');
		const reached = deferred();
		const releasePass = deferred();
		const releaseManual = deferred();
		cleanups.push(releasePass.resolve, releaseManual.resolve);
		/** Each scheduled fetch, with the claim its watch held as the fetch began. */
		const scheduled: { url: string; claimedAt: Date | null }[] = [];
		const scheduler = startPass(async (url) => {
			const [row] = await h.db.select().from(watch).where(eq(watch.canonicalUrl, url));
			scheduled.push({ url, claimedAt: row.checkStartedAt });
			reached.resolve();
			await releasePass.promise;
			return blocked;
		});
		await reached.promise;

		// The pass has listed both watches and is still on the first: Check now takes the second.
		const manualReached = deferred();
		const manual = checkNow(h.db, 'second', {
			check: async () => {
				manualReached.resolve();
				await releaseManual.promise;
				return blocked;
			}
		});
		await manualReached.promise;
		releasePass.resolve();
		await scheduler.stop();

		expect(scheduled).toEqual([{ url: canonicalUrl(FIRST), claimedAt: NOW }]);
		// Check now's claim is still its own, and its check still lands.
		expect((await stored('second')).checkStartedAt).toEqual(NOW);
		releaseManual.resolve();
		expect(await manual).toEqual({ kind: 'checked', result: blocked });
		expect(await failures('first')).toHaveLength(1);
		expect(await failures('second')).toHaveLength(1);
	});
});
