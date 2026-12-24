// The captcha flow end to end (09-captcha-solving c-1, c-2, c-4 to c-8), as stories: the
// real startup (hooks.server.ts), scheduler, captcha gate, checks, rate-limited queue,
// Amazon adapter, letter matcher, page loads and actions, over a temp database. Faked:
// Amazon (fetch, and main's browser bridge, whose readCaptcha runs the real matcher on a
// sample image), the notifier and the system clock. Nothing goes over the network (r-01).
//
// It sits here because src/lib may not import src/desktop, specs included
// (boundary.spec.ts). The modules are loaded afresh by each launch, as a restart does.
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { eq } from 'drizzle-orm';
import { chromium } from 'playwright';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	publishBrowserBridge,
	type BrowserPage,
	type CaptchaReading,
	type SolveJudge
} from '#lib/server/browser-bridge.ts';
import { createDb, type Db } from '#lib/server/db/client.ts';
import {
	captchaWait,
	checkFailure,
	notifyChannel,
	pricePoint,
	watch
} from '#lib/server/db/schema.ts';
import { publishNotifier, readNotifier, type DesktopNotice } from '#lib/server/notify-bridge.ts';
import { publishReportBridge } from '#lib/server/report-bridge.ts';
import { readRuntime } from '#lib/server/runtime-bridge.ts';
import { FIXTURES } from '#lib/server/shops/amazon/fixtures/manifest.ts';
import recordedPlain from '#lib/server/shops/amazon/fixtures/recorded-plain.html?raw';
import syntheticCaptcha from '#lib/server/shops/amazon/fixtures/synthetic-captcha.html?raw';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import { createTestDb } from '#lib/server/testing/test-db.ts';
import type { WatchView } from '#lib/watch-view.ts';
import { solveCaptcha, type CaptchaBitmap } from './captcha/solve.ts';
import { parseReportAddress } from './report-address.ts';
import { createReportClient } from './report-client.ts';
import { createReportConsent } from './report-consent.ts';
import { createReportLimits } from './report-limits.ts';
import { createReportLog } from './report-log.ts';
import { createReporter } from './reporter.ts';
import { startReportServer } from './testing/report-server.ts';

const app = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('$app/env', () => ({ building: false }));
vi.mock('$app/env/private', () => ({
	// Base64 of 32 bytes.
	ALERTS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
	CHECK_INTERVAL_HOURS: undefined,
	SCHEDULER_DISABLED: undefined
}));
vi.mock('#lib/server/db/index.ts', () => ({
	get db() {
		return app.db;
	}
}));

const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-12-12T12:00:00.000Z');

const GLOBALS = ['browser', 'browser-lane', 'notifier', 'reports', 'runtime'].map((name) =>
	Symbol.for(`price-check.${name}`)
);

const ASINS = ['B0TESTPLN1', 'B0TESTPLN2', 'B0TESTPLN3', 'B0TESTPLN4', 'B0TESTPLN5'] as const;
type Asin = (typeof ASINS)[number];
const [FIRST, SECOND, THIRD, FOURTH, FIFTH] = ASINS;
const canonicalUrl = (asin: Asin) => `https://www.amazon.co.uk/dp/${asin}`;
const pageUrl = (asin: Asin) => `${canonicalUrl(asin)}?psc=1`;
const PAGES: ReadonlySet<string> = new Set(ASINS.map(pageUrl));

const manifest = FIXTURES['recorded-plain'].expect;
const PRICE = manifest.ok ? manifest.pricePence : NaN;

/** Two of Amazon's own images (captcha/samples): one the matcher reads, one it cannot. */
const SAMPLES = { readable: 'notcorrupted.jpg', unreadable: 'notsolved.jpg' };
type Sample = keyof typeof SAMPLES;
const ANSWER = 'KRJNBY';
const images = {} as Record<Sample, CaptchaBitmap>;

type AmazonRequest = { via: 'fetch' | 'browser' | 'image'; url: string; at: Date };

/** What Amazon does, and everything it was asked. Set anew before each story. */
let amazon: {
	/** Whether it asks for a captcha before it shows any product. */
	asks: boolean;
	/** Whether it answers every page with an error. */
	down: boolean;
	sample: Sample;
	captcha: string;
	product: string;
	/** Runs before an image is read; may hang or throw. */
	beforeImage(url: string): unknown;
	/** Whether the typed answer is accepted; may hang or throw. */
	judgeAnswer(url: string): boolean | Promise<boolean>;
	requests: AmazonRequest[];
	/** Requests no story expects; any entry fails the test (r-01). */
	unexpected: string[];
};
let notices: DesktopNotice[];
/** The solve window's page and judge each time it was asked for. */
let solveWindows: { url: string; judge: SolveJudge }[];
let server: Awaited<ReturnType<typeof load>>;
let dir: string;
let databaseUrl: string;
/** Run in order after each story, before its temp folder goes. */
let cleanups: (() => unknown)[];

const db = () => app.db as Db;
const waits = () => db().select().from(captchaWait);
const points = (id: string) => db().select().from(pricePoint).where(eq(pricePoint.watchId, id));
const failures = (id: string) =>
	db().select().from(checkFailure).where(eq(checkFailure.watchId, id));

/** Lets every queued promise continuation run; the database driver needs no more. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

const never = () => new Promise<never>(() => {});

/** The sample's pixels, in the byte order Electron's nativeImage gives. */
async function decodeSamples(): Promise<void> {
	const browser = await chromium.launch({ headless: true });
	try {
		// about:blank: the bytes are passed in.
		const page = await browser.newPage();
		for (const sample of ['readable', 'unreadable'] as const) {
			const file = readFileSync(new URL(`./captcha/samples/${SAMPLES[sample]}`, import.meta.url));
			const { width, height, rgba } = await page.evaluate(async (base64) => {
				const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
				const bitmap = await createImageBitmap(new Blob([bytes]), {
					colorSpaceConversion: 'none'
				});
				const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
				context.drawImage(bitmap, 0, 0);
				const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
				return { width: bitmap.width, height: bitmap.height, rgba: Array.from(data) };
			}, file.toString('base64'));
			const bgra = Uint8Array.from(rgba);
			for (let i = 0; i < bgra.length; i += 4) [bgra[i], bgra[i + 2]] = [bgra[i + 2], bgra[i]];
			images[sample] = { width, height, bgra };
		}
	} finally {
		await browser.close();
	}
}

function record(via: AmazonRequest['via'], url: string): void {
	amazon.requests.push({ via, url, at: new Date() });
}

function refuse(what: string): never {
	amazon.unexpected.push(what);
	throw new Error(`unexpected ${what}`);
}

/** Amazon to a plain request. */
async function fakeFetch(url: string): Promise<Response> {
	record('fetch', url);
	if (!PAGES.has(url)) refuse(`fetch of ${url}`);
	if (amazon.down) return new Response('', { status: 500 });
	return new Response(amazon.asks ? amazon.captcha : amazon.product, {
		status: amazon.asks ? 503 : 200
	});
}

/** Amazon to the hidden browser: a product page, or the captcha form's submit. */
async function loadPage(url: string, referer: string | undefined): Promise<BrowserPage> {
	record('browser', url);
	const page = (at: string) => ({
		url: at,
		status: 200,
		html: amazon.asks ? amazon.captcha : amazon.product
	});
	if (PAGES.has(url)) return page(url);
	const isAnswer = new URL(url).pathname === '/errors/validateCaptcha';
	if (!isAnswer || referer === undefined || !PAGES.has(referer)) refuse(`browser load of ${url}`);
	if (!(await amazon.judgeAnswer(url))) return page(url);
	amazon.asks = false;
	return page(referer);
}

async function readImage(url: string): Promise<CaptchaReading> {
	record('image', url);
	await amazon.beforeImage(url);
	const answer = solveCaptcha(images[amazon.sample]);
	return answer === null ? { unreadable: true } : { answer };
}

/** What main publishes before it loads the server. */
function publishMain(): void {
	publishBrowserBridge({
		load: (url, { referer }) => loadPage(url, referer),
		readCaptcha: readImage,
		openSolveWindow: async (url, judge) => {
			solveWindows.push({ url, judge });
			return true;
		},
		solveWindowOpenedAt: () => null
	});
	publishNotifier({
		show: async (notice) => {
			notices.push(notice);
			return { ok: true };
		}
	});
}

/** A fresh copy of every server module: no gate, wall memory or queue carries over. */
async function load() {
	vi.resetModules();
	return {
		hooks: await import('../hooks.server.ts'),
		scheduler: await import('#lib/server/scheduler.ts'),
		shops: await import('#lib/server/shops/index.ts'),
		notice: await import('#lib/server/alerts/captcha-notice.ts'),
		solveWindow: await import('#lib/server/captcha/solve-window.ts'),
		list: await import('../routes/+page.server.ts'),
		watch: await import('../routes/watches/[id]/+page.server.ts')
	};
}

/** Starts the server as the app does, its scheduler and the scheduler's first pass too. */
async function launch(): Promise<void> {
	server = await load();
	// Under Vitest's own variable startScheduler starts nothing.
	vi.stubEnv('VITEST', undefined);
	try {
		await server.hooks.init();
	} finally {
		vi.stubEnv('VITEST', 'true');
	}
	// With nothing to check, or a captcha waiting, the first pass ends here, so it cannot
	// take a watch that the story seeds next.
	await flush();
}

/** Quits: the pass in flight ends, then the database closes. */
async function quit(): Promise<void> {
	await readRuntime().stop();
	await flush();
	await readRuntime().closeDb();
}

async function restart(): Promise<void> {
	await quit();
	app.db = createDb(databaseUrl);
	await launch();
}

/**
 * One scheduler pass, to its end. The app's own scheduler gives no way to wait for a
 * pass but stopping it for good, so this is a second one, wired as hooks.server.ts does.
 */
async function pass(): Promise<void> {
	const { scheduler, shops, notice, solveWindow } = server;
	const controls = scheduler.startScheduler({
		env: {},
		building: false,
		db: db(),
		check: shops.checkUrl,
		retryNotice: () =>
			notice.sendCaptchaNotice(db(), readNotifier()!, () => solveWindow.openSolveWindow(db()))
	});
	if (controls === null) throw new Error('the scheduler did not start');
	await controls.stop();
	await flush();
}

type WatchEvent = Parameters<typeof server.watch.load>[0];
type ListEvent = Parameters<typeof server.list.load>[0];

const event = (id: string, form: Record<string, string> = {}) => ({
	params: { id },
	request: new Request('http://localhost/', { method: 'POST', body: new URLSearchParams(form) })
});

/** The watch page's Check now. */
const checkNow = (id: string) =>
	server.watch.actions.check(
		event(id) as unknown as Parameters<typeof server.watch.actions.check>[0]
	);

/** The watchlist's add form. */
const add = (asin: Asin) =>
	server.list.actions.add(
		event('', { url: canonicalUrl(asin), target: '' }) as unknown as Parameters<
			typeof server.list.actions.add
		>[0]
	);

type ListData = { captchaWaiting: boolean; watches: WatchView[] };
type PageData = { captchaWaiting: boolean; watch: WatchView };

const listPage = async () => (await server.list.load({} as ListEvent)) as ListData;
const watchPage = async (id: string) =>
	(await server.watch.load(event(id) as unknown as WatchEvent)) as PageData;

/** Everything the watchlist and each watch's own page show, as text. */
async function allPages(): Promise<string> {
	const list = await listPage();
	const pages = await Promise.all(list.watches.map(({ id }) => watchPage(id)));
	return JSON.stringify([list, pages]);
}

/** A watch last checked `sinceCheck` ago, whose check then failed. Due from 6 hours on. */
async function seedWatch(id: string, asin: Asin, sinceCheck: number): Promise<void> {
	await db()
		.insert(watch)
		.values({
			id,
			shop: 'amazon-uk',
			productId: asin,
			canonicalUrl: canonicalUrl(asin),
			title: 'Old Title',
			pricePence: 2500,
			lastCheckedAt: new Date(NOW.getTime() - sinceCheck),
			lastCheckReason: 'unavailable',
			lastCheckMessage: 'currently unavailable',
			createdAt: NOW
		});
}

/** Three due watches, w1 first. */
async function seedThree(): Promise<void> {
	await seedWatch('w1', FIRST, 9 * HOUR);
	await seedWatch('w2', SECOND, 8 * HOUR);
	await seedWatch('w3', THIRD, 7 * HOUR);
}

/** A pass over three due watches whose first meets a captcha the app cannot read. */
async function meetCaptcha(): Promise<void> {
	await seedThree();
	amazon.asks = true;
	amazon.sample = 'unreadable';
	await pass();
	expect(await waits()).toMatchObject([{ shop: 'amazon-uk', pageUrl: canonicalUrl(FIRST) }]);
	expect(notices).toHaveLength(1);
	amazon.requests = [];
}

const HELD_CHECK = { status: 409, data: { held: true } };
const HELD_ADD = { saved: expect.stringContaining('once the captcha is solved') };

beforeAll(decodeSamples, 60_000);

beforeEach(async () => {
	amazon = {
		asks: false,
		down: false,
		sample: 'readable',
		captcha: syntheticCaptcha,
		product: recordedPlain,
		beforeImage: () => undefined,
		judgeAnswer: (url) => new URL(url).searchParams.get('field-keywords') === ANSWER,
		requests: [],
		unexpected: []
	};
	notices = [];
	solveWindows = [];
	cleanups = [];
	vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
	vi.stubGlobal('fetch', fakeFetch);
	// The shared client's real config, with a tiny gap.
	vi.stubEnv('SHOP_MIN_GAP_MS', '1');
	vi.stubEnv('SHOP_JITTER_MS', '0');
	const created = await createTestDb();
	({ dir, url: databaseUrl } = created);
	app.db = created.db;
	publishMain();
	await launch();
});

afterEach(async () => {
	try {
		await readRuntime().stop();
		await flush();
		// After every story: no watch reads as blocked unless a captcha waits (c-5).
		const { watches } = await listPage();
		const blocked = watches.filter(({ failure }) => failure?.reason === 'blocked');
		const waiting = await waits();
		expect(blocked.length === 0 || waiting.length > 0, 'blocked with no wait').toBe(true);
		expect(amazon.unexpected).toEqual([]);
	} finally {
		for (const cleanup of cleanups) await cleanup();
		await quit();
		for (const key of GLOBALS) Reflect.deleteProperty(globalThis, key);
		vi.restoreAllMocks();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		removeTempDir(dir);
	}
});

describe('captcha stories', () => {
	it("solved: a sample's pixels lead to a price stored as a plain check's is", async () => {
		await seedWatch('plain', FIRST, 7 * HOUR);
		await seedWatch('solved', SECOND, 7 * HOUR);
		expect(await checkNow('plain')).toEqual({ checked: true });
		expect(amazon.requests.map(({ via }) => via)).toEqual(['fetch']);
		amazon.requests = [];

		amazon.asks = true;
		expect(await checkNow('solved')).toEqual({ checked: true });

		const [walled, first, image, submit, ...rest] = amazon.requests;
		expect(walled).toMatchObject({ via: 'fetch', url: pageUrl(SECOND) });
		expect(first).toMatchObject({ via: 'browser', url: pageUrl(SECOND) });
		expect(image.via).toBe('image');
		expect(submit.via).toBe('browser');
		expect(new URL(submit.url).searchParams.get('field-keywords')).toBe(ANSWER);
		expect(rest).toEqual([]);

		/** What a check stored, without what names the watch or its product. */
		const storedBy = async (id: string) => {
			const [row] = await db().select().from(watch).where(eq(watch.id, id));
			return {
				watch: { ...row, id: '', productId: '', canonicalUrl: '' },
				points: (await points(id)).map((point) => ({ ...point, id: '', watchId: '' })),
				failures: await failures(id)
			};
		};
		const solved = await storedBy('solved');
		expect(solved).toEqual(await storedBy('plain'));
		expect(solved.points).toEqual([{ id: '', watchId: '', pricePence: PRICE, checkedAt: NOW }]);
		expect(solved.watch).toMatchObject({ pricePence: PRICE, lastCheckReason: null });
		expect(await waits()).toEqual([]);
		expect(notices).toEqual([]);
	});

	it('handed over: one notice and one wait, and the other due watches never reach Amazon', async () => {
		await db().update(notifyChannel).set({ checkFailures: true });
		await seedWatch('control', FOURTH, HOUR);
		// The box works: any other failed check is told to the desktop.
		amazon.down = true;
		expect(await checkNow('control')).toEqual({ checked: false });
		expect(notices.map(({ title }) => title)).toEqual(['Check failed: Old Title']);
		notices = [];
		amazon.requests = [];

		amazon.down = false;
		amazon.asks = true;
		amazon.sample = 'unreadable';
		await seedThree();
		await Promise.all([pass(), checkNow('w2')]);
		await flush();

		const waiting = await waits();
		expect(waiting).toHaveLength(1);
		expect(notices.map(({ title }) => title)).toEqual([server.notice.CAPTCHA_NOTICE_TITLE]);
		// Two images of one product's captcha, nothing submitted, and no other product.
		const met = `${waiting[0].pageUrl}?psc=1`;
		expect(amazon.requests.map(({ via }) => via)).toEqual([
			'fetch',
			'browser',
			'image',
			'browser',
			'image'
		]);
		const pages = amazon.requests.filter(({ via }) => via !== 'image').map(({ url }) => url);
		expect(new Set(pages)).toEqual(new Set([met]));
		const failed = await Promise.all(['w1', 'w2', 'w3'].map(failures));
		expect(failed.flat()).toMatchObject([{ reason: 'blocked', stage: 'captcha' }]);

		// Nor do they later, and nothing more is told.
		amazon.requests = [];
		await pass();
		expect(amazon.requests).toEqual([]);
		expect(notices).toHaveLength(1);
	});

	it('the add meets it first: an add that opens the wait shows the notice', async () => {
		amazon.asks = true;
		amazon.sample = 'unreadable';

		expect(await add(FIRST)).toEqual({ added: canonicalUrl(FIRST) });
		await flush();

		expect(await waits()).toMatchObject([{ pageUrl: canonicalUrl(FIRST) }]);
		expect(notices.map(({ title }) => title)).toEqual([server.notice.CAPTCHA_NOTICE_TITLE]);
	});

	it('held: Check now, an add, a resume and a pass at once make no request', async () => {
		await meetCaptcha();

		const checked = checkNow('w2');
		const added = add(FOURTH);
		readRuntime().requestPass();
		await Promise.all([checked, added, pass()]);
		await readRuntime().stop();

		expect(amazon.requests).toEqual([]);
		expect(await checked).toMatchObject(HELD_CHECK);
		expect(await added).toEqual(HELD_ADD);
		expect(await waits()).toHaveLength(1);
	});

	it('restart: the wait is still there and still holds every check', async () => {
		await meetCaptcha();
		const before = await waits();

		await restart();

		expect(await waits()).toEqual(before);
		expect(await checkNow('w2')).toMatchObject(HELD_CHECK);
		expect(await add(FOURTH)).toEqual(HELD_ADD);
		// The launch's own pass has ended too.
		await readRuntime().stop();
		await flush();
		expect(amazon.requests).toEqual([]);
		expect(await waits()).toEqual(before);
		expect(notices).toHaveLength(1);
	});

	it('solved by the user: every waiting watch is checked with no time passing', async () => {
		await meetCaptcha();
		expect(await add(FOURTH)).toEqual(HELD_ADD);
		expect((await watchPage('w1')).watch.failure).toMatchObject({ reason: 'blocked' });
		expect(solveWindows).toEqual([]);

		// The click on the notice opens the page that met the captcha.
		expect(await notices[0].clickPath()).toBeNull();
		expect(solveWindows.map(({ url }) => url)).toEqual([canonicalUrl(FIRST)]);
		const [{ url, judge }] = solveWindows;
		expect(await judge({ url, status: 200, html: amazon.captcha })).toBe('keep');
		expect(amazon.requests).toEqual([]);

		amazon.asks = false;
		expect(await judge({ url, status: 200, html: amazon.product })).toBe('cleared');
		// Before the pass has checked them all, and after.
		expect(await allPages()).not.toMatch(/blocked/i);
		await readRuntime().stop();
		expect(await allPages()).not.toMatch(/blocked/i);

		const { captchaWaiting, watches } = await listPage();
		expect(captchaWaiting).toBe(false);
		expect(watches).toHaveLength(4);
		expect(new Date()).toEqual(NOW);
		for (const { id, failure } of watches) {
			expect(failure, id).toBeNull();
			expect(await points(id), id).toMatchObject([{ pricePence: PRICE, checkedAt: NOW }]);
		}
		expect(await waits()).toEqual([]);
		expect(notices).toHaveLength(1);
	});

	it('ignored for three days: one load every 24 hours and no second notice', async () => {
		await meetCaptcha();

		for (let hour = 1; hour <= 72; hour++) {
			vi.setSystemTime(NOW.getTime() + hour * HOUR);
			await pass();
		}

		// No image is read in a try, so a load is all there is.
		expect(amazon.requests).toEqual(
			[24, 48, 72].map((hour) => ({
				via: 'browser',
				url: pageUrl(FIRST),
				at: new Date(NOW.getTime() + hour * HOUR)
			}))
		);
		expect(notices).toHaveLength(1);
		expect(await waits()).toHaveLength(1);
	});
});

describe('no marker leaves (c-7)', () => {
	/** Found only in what the captcha pages, their image's URL and its answer hold. */
	const MARKERS = {
		image: 'MARKERIMAGE',
		token: 'MARKERTOKEN',
		page: 'MARKERPAGETEXT',
		answer: ANSWER
	};
	/** Shaped like a product id, the one free value that reports and diagnostics carry. */
	const PLANTED = 'PLANTEDMRK';

	/** The real reporter, with the user's yes, sending to a report server on loopback. */
	async function publishReports() {
		const reports = await startReportServer();
		cleanups.push(() => reports.close());
		const folder = join(dir, 'reports');
		mkdirSync(folder);
		const [appVersion, os, arch] = ['0.2.0', 'linux', 'x64'];
		const now = () => new Date();
		const client = createReportClient(parseReportAddress(reports.address)!, { appVersion });
		const log = createReportLog({ file: join(folder, 'log.json'), appVersion, os, arch });
		cleanups.push(() => log.flush());
		const sends: Promise<unknown>[] = [];
		const reporter = createReporter({
			consent: createReportConsent(join(folder, 'consent.json')),
			limits: createReportLimits({ file: join(folder, 'limits.json'), appVersion, now }),
			log,
			client: {
				send(report, signal) {
					const sent = client.send(report, signal);
					sends.push(sent);
					return sent;
				}
			},
			context: {
				appVersion,
				os,
				arch,
				appRoot: '/app',
				serverCwd: '/app',
				pageOrigin: () => null,
				now
			}
		});
		expect(await reporter.setAnswer('yes')).toBe(true);
		publishReportBridge(reporter);
		const settled = async () => {
			await Promise.all(sends);
			await reports.settled();
		};
		return { reporter, reports, settled };
	}

	/** Everything written to the console from here on, errors with their causes. */
	function recordConsole(): string[] {
		const lines: string[] = [];
		for (const method of ['debug', 'error', 'info', 'log', 'trace', 'warn'] as const) {
			vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
				lines.push(...args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg))));
			});
		}
		return lines;
	}

	/** Every row of every table. */
	async function dumpDatabase(): Promise<string> {
		const { $client } = db();
		const tables = await $client.execute("select name from sqlite_master where type = 'table'");
		const dumps = await Promise.all(
			tables.rows.map(({ name }) => $client.execute(`select * from "${String(name)}"`))
		);
		return JSON.stringify(dumps.map(({ rows }) => rows));
	}

	/** Runs a check whose loads may hang, moving the clock on until it has ended. */
	async function timeOut(run: () => Promise<unknown>): Promise<unknown> {
		vi.useFakeTimers({ now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
		try {
			let ended = false;
			const result = run().finally(() => (ended = true));
			for (let second = 0; second < 300 && !ended; second++) {
				await vi.advanceTimersByTimeAsync(1000);
			}
			expect(ended, 'the check ended').toBe(true);
			return await result;
		} finally {
			const now = Date.now();
			vi.useRealTimers();
			vi.useFakeTimers({ now, toFake: ['Date'] });
		}
	}

	it('through solved, timed-out, thrown and failed runs', async () => {
		const lines = recordConsole();
		const { reporter, reports, settled } = await publishReports();
		/** The places that hold `marker`. */
		const placesWith = async (marker: string): Promise<string[]> => {
			await settled();
			const places = {
				console: lines.join('\n'),
				reports: Buffer.concat(reports.connections.map(({ raw }) => raw)).toString('latin1'),
				diagnostics: reporter.diagnostics(),
				notices: JSON.stringify(notices),
				database: await dumpDatabase()
			};
			return Object.entries(places)
				.filter(([, text]) => text.includes(marker))
				.map(([place]) => place);
		};

		// The scan finds a marker wherever there is one.
		console.error(new Error('outer', { cause: new Error(PLANTED) }));
		reporter.checkSettled({
			ok: false,
			watchId: null,
			shop: 'amazon-uk',
			productId: PLANTED,
			reason: 'blocked',
			stage: 'wall'
		});
		await readNotifier()!.show({ title: PLANTED, body: '', clickPath: async () => null });
		await seedWatch('planted', FOURTH, 0);
		await db().update(watch).set({ title: PLANTED }).where(eq(watch.id, 'planted'));
		expect(await placesWith(PLANTED)).toEqual([
			'console',
			'reports',
			'diagnostics',
			'notices',
			'database'
		]);

		amazon.captcha = syntheticCaptcha
			.replace('Captcha_synthetic', MARKERS.image)
			.replace('SyntheticToken000', MARKERS.token)
			.replace('</body>', `<p>${MARKERS.page}</p></body>`);
		amazon.product = recordedPlain.replace('</body>', `<p>${MARKERS.page}</p></body>`);
		for (const html of [amazon.captcha, amazon.product]) expect(html).toContain(MARKERS.page);
		await seedThree();
		await seedWatch('w4', FIFTH, 7 * HOUR);
		const lastFailure = async (id: string) => (await failures(id))[0];

		// Solved.
		amazon.asks = true;
		expect(await checkNow('w1')).toEqual({ checked: true });
		expect(await points('w1')).toMatchObject([{ pricePence: PRICE }]);

		// Timed out: the first image, then the answer to the second.
		amazon.asks = true;
		amazon.beforeImage = vi.fn().mockImplementationOnce(never);
		amazon.judgeAnswer = never;
		expect(await timeOut(async () => checkNow('w2'))).toEqual({ checked: false });
		expect(await lastFailure('w2')).toMatchObject({
			reason: 'fetch_failed',
			message: 'browser page load timed out'
		});

		// Thrown: the same two, with errors that say all they know.
		const tellAll = (url: string): never => {
			throw new Error(`failed at ${url}`, { cause: new Error(amazon.captcha) });
		};
		amazon.beforeImage = vi.fn().mockImplementationOnce(tellAll);
		amazon.judgeAnswer = tellAll;
		expect(await checkNow('w3')).toEqual({ checked: false });
		expect(await lastFailure('w3')).toMatchObject({
			reason: 'fetch_failed',
			message: 'browser page load failed'
		});

		// Failed: both answers are refused, so the user is asked.
		amazon.beforeImage = () => undefined;
		amazon.judgeAnswer = () => false;
		expect(await checkNow('w4')).toEqual({ checked: false });
		await flush();
		expect(await lastFailure('w4')).toMatchObject({ reason: 'blocked', stage: 'captcha' });
		expect(await waits()).toHaveLength(1);

		// Each run was logged or sent, and each marker in the image and submit URLs was in use.
		await settled();
		const stages = reports.events().map(({ tags }) => (tags as { stage: string }).stage);
		expect(stages).toEqual(['wall', 'browser', 'browser', 'captcha']);
		expect(reporter.diagnostics()).toContain('captcha_solved');
		expect(notices.map(({ title }) => title)).toEqual([
			PLANTED,
			server.notice.CAPTCHA_NOTICE_TITLE
		]);
		const asked = JSON.stringify(amazon.requests);
		for (const name of ['image', 'token', 'answer'] as const) {
			expect(asked, name).toContain(MARKERS[name]);
		}

		for (const [name, marker] of Object.entries(MARKERS)) {
			expect(await placesWith(marker), name).toEqual([]);
		}
	});
});
