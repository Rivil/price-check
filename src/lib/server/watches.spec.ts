import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { publishBrowserBridge } from './browser-bridge.ts';
import { captchaGate } from './captcha/wait.ts';
import { COOLDOWN_MESSAGE, checkDue, checkNow, dueWatches } from './checks.ts';
import {
	captchaWait,
	checkFailure,
	notifyChannel,
	pricePoint,
	priceDropDelivery,
	watch
} from './db/schema.ts';
import { publishReportBridge, type ReportBridge } from './report-bridge.ts';
import { amazonAdapter } from './shops/amazon/adapter.ts';
import { createShopRegistry } from './shops/registry.ts';
import {
	failure,
	type AdapterStage,
	type CheckFailure,
	type CheckResult,
	type FailureReason,
	type ShopClient
} from './shops/types.ts';
import { createTestDb, type TestDb } from './testing/test-db.ts';
import {
	ALREADY_WATCHED,
	FULL_LINK_WHILE_WAITING,
	SHORT_LINK_TOO_LATE,
	URL_REQUIRED,
	addWatch,
	deleteWatch,
	getWatch,
	listWatches,
	setTarget,
	uncheckedReason,
	type AddResult,
	type WatchDeps
} from './watches.ts';

const fixtures = Object.fromEntries(
	Object.entries(
		// Stryker disable next-line all: import.meta.glob needs literal args for Vite's static transform
		import.meta.glob<string>('./shops/amazon/fixtures/*.html', {
			query: '?raw',
			import: 'default',
			eager: true
		})
	).map(([path, html]) => [path.replace(/^.*\/fixtures\//, '').replace(/\.html$/, ''), html])
);

const registry = createShopRegistry([amazonAdapter]);
const ASIN = 'B0ABC12345';
const URL_ = `https://www.amazon.co.uk/Some-Thing/dp/${ASIN}?tag=x-21`;
const CANONICAL = `https://www.amazon.co.uk/dp/${ASIN}`;
const SHORT = 'https://amzn.eu/d/abc1234';
const NOW = new Date('2026-11-02T21:00:00.000Z');
/** What the check of a short link is given, and that of a full link is not. */
const LINK_OPTIONS = { onProduct: expect.any(Function) as unknown };

/** Where each kind of failure usually happens, for the fake failures below. */
const STAGES: Record<FailureReason, AdapterStage> = {
	unsupported: 'url',
	blocked: 'wall',
	unavailable: 'offer',
	variant_required: 'offer',
	parse_failed: 'parse',
	not_found: 'request',
	fetch_failed: 'request'
};

function ok(productId = ASIN, extra: Partial<CheckResult> = {}): CheckResult {
	return {
		ok: true,
		shop: 'amazon-uk',
		productId,
		canonicalUrl: `https://www.amazon.co.uk/dp/${productId}`,
		title: `Product ${productId}`,
		pricePence: 129900,
		imageUrl: `https://m.media-amazon.com/images/I/${productId}.jpg`,
		...extra
	} as CheckResult;
}

/** identify is the real, offline registry; check is a stub answering in order. */
function deps(...results: CheckResult[]) {
	const check = vi.fn<WatchDeps['check']>(async () => {
		const next = results.shift();
		if (next === undefined) throw new Error('unexpected check');
		return next;
	});
	const identify = vi.fn<WatchDeps['identify']>((url) => registry.identify(url));
	const d: WatchDeps = { identify, check, now: () => NOW, newId: () => `w${++ids}` };
	return { deps: d, check, identify };
}

let h: TestDb;
/** Watch ids handed out by deps(), unique across one test. */
let ids = 0;

beforeEach(async () => {
	ids = 0;
	h = await createTestDb();
});
afterEach(() => {
	Reflect.deleteProperty(globalThis, BROWSER_KEY);
	h.dispose();
});

const rows = () => h.db.select().from(watch);
const failures = () => h.db.select().from(checkFailure);
const waits = () => h.db.select().from(captchaWait);

const BROWSER_KEY = Symbol.for('price-check.browser');
/** Makes this the desktop app, where checks go through the captcha gate. */
const inDesktopApp = () =>
	publishBrowserBridge({ load: () => Promise.reject(new Error('no page is loaded here')) });
/** The page of the check that met the waiting captcha: some other product's. */
const WAITING_PAGE = 'https://www.amazon.co.uk/dp/B0WAITING1';
/** The desktop app while a captcha waits for the user. */
async function holdChecks() {
	inDesktopApp();
	await h.db
		.insert(captchaWait)
		.values({ shop: 'amazon-uk', pageUrl: WAITING_PAGE, startedAt: NOW });
}

describe('addWatch', () => {
	it('add success', async () => {
		const { deps: d, check } = deps(ok());

		const result = await addWatch(h.db, { url: ` ${URL_} `, target: '24.99' }, d);

		expect(check).toHaveBeenCalledExactlyOnceWith(URL_);
		expect(result).toMatchObject({ ok: true });
		const [stored] = await rows();
		expect(stored).not.toHaveProperty('userId');
		expect(stored).toMatchObject({
			id: 'w1',
			shop: 'amazon-uk',
			productId: ASIN,
			canonicalUrl: CANONICAL,
			title: `Product ${ASIN}`,
			imageUrl: `https://m.media-amazon.com/images/I/${ASIN}.jpg`,
			pricePence: 129900,
			targetPence: 2499,
			lastCheckedAt: NOW,
			lastCheckReason: null,
			lastCheckMessage: null
		});
		expect(result.ok && result.watch).toEqual(stored);
	});

	it('add success from a recorded page', async () => {
		// The real adapter and registry, fed the synthetic-plain fixture: no network.
		const plain = 'https://www.amazon.co.uk/dp/B0TESTPLN1';
		const request = vi.fn<ShopClient['request']>(async (url) => {
			if (url !== `${plain}?psc=1`) throw new Error(`unexpected request to ${url}`);
			return { status: 200, url, headers: new Headers(), body: fixtures['synthetic-plain'] };
		});
		const d: WatchDeps = {
			identify: (url) => registry.identify(url),
			check: (url) => registry.check(url, { client: { request } }),
			now: () => NOW
		};

		const result = await addWatch(h.db, { url: `${plain}?ref=x`, target: '' }, d);

		expect(result.ok).toBe(true);
		expect(await rows()).toMatchObject([
			{
				productId: 'B0TESTPLN1',
				canonicalUrl: plain,
				title: 'Acme Stainless Steel Water Bottle 750ml & Carry Loop',
				pricePence: 1999,
				imageUrl: 'https://m.media-amazon.com/images/I/71TestPlnA._AC_SL1500_.jpg',
				targetPence: null
			}
		]);
		expect(request).toHaveBeenCalledOnce();
	});

	it('rejected adds', async () => {
		for (const reason of ['unsupported', 'not_found', 'variant_required'] as FailureReason[]) {
			const { deps: d } = deps(failure(reason, `${reason} message`, STAGES[reason]));

			const result = await addWatch(h.db, { url: URL_, target: '' }, d);

			expect(result, reason).toEqual({ ok: false, field: 'url', message: `${reason} message` });
		}
		expect(await rows()).toEqual([]);
	});

	it('unsupported without a request', async () => {
		for (const url of [
			'https://www.amazon.com/dp/B0ABC12345',
			'https://www.amazon.co.uk/s?k=tv',
			'not a url'
		]) {
			const { deps: d, check } = deps();

			const result = await addWatch(h.db, { url, target: '' }, d);

			expect(result, url).toEqual({ ok: false, field: 'url', message: 'unsupported URL' });
			expect(check).not.toHaveBeenCalled();
		}
		const { deps: d, check, identify } = deps();
		expect(await addWatch(h.db, { url: '   ', target: '' }, d)).toEqual({
			ok: false,
			field: 'url',
			message: URL_REQUIRED
		});
		expect(identify).not.toHaveBeenCalled();
		expect(check).not.toHaveBeenCalled();
		expect(await rows()).toEqual([]);
	});

	it('stored failures', async () => {
		const reasons: FailureReason[] = ['blocked', 'unavailable', 'parse_failed', 'fetch_failed'];
		for (const [i, reason] of reasons.entries()) {
			const productId = `B0FAIL000${i}`;
			const { deps: d } = deps(failure(reason, `${reason} message`, STAGES[reason]));

			const result = await addWatch(
				h.db,
				{ url: `https://www.amazon.co.uk/dp/${productId}?psc=1`, target: '10' },
				d
			);

			expect(result.ok, reason).toBe(true);
			const [stored] = await h.db.select().from(watch).where(eq(watch.productId, productId));
			expect(stored, reason).toMatchObject({
				shop: 'amazon-uk',
				productId,
				canonicalUrl: `https://www.amazon.co.uk/dp/${productId}`,
				title: null,
				imageUrl: null,
				pricePence: null,
				targetPence: 1000,
				lastCheckedAt: NOW,
				lastCheckReason: reason,
				lastCheckMessage: `${reason} message`
			});
		}
		expect(await rows()).toHaveLength(4);
	});

	it('short link failure', async () => {
		for (const reason of ['blocked', 'fetch_failed', 'unavailable'] as FailureReason[]) {
			const { deps: d, check } = deps(failure(reason, `${reason} message`, STAGES[reason]));

			const result = await addWatch(h.db, { url: SHORT, target: '' }, d);

			expect(check).toHaveBeenCalledExactlyOnceWith(SHORT, LINK_OPTIONS);
			expect(result, reason).toEqual({ ok: false, field: 'url', message: `${reason} message` });
		}
		expect(await rows()).toEqual([]);
	});

	it.each([
		['a full link', URL_],
		['a short link', SHORT]
	])('a check that rejects fails the add with its error: %s', async (_, url) => {
		const { deps: d, check } = deps();
		const error = new Error('the check broke');
		check.mockRejectedValue(error);

		await expect(addWatch(h.db, { url, target: '' }, d)).rejects.toBe(error);

		expect(check).toHaveBeenCalledOnce();
		expect(await rows()).toEqual([]);
	});

	it('short link success', async () => {
		const first = deps(ok());
		expect(await addWatch(h.db, { url: SHORT, target: '' }, first.deps)).toMatchObject({
			ok: true,
			watch: { productId: ASIN, canonicalUrl: CANONICAL }
		});

		// The same product again by short link: only the check can name it, then it dedupes.
		const again = deps(ok());
		const newId = vi.fn(() => 'never-used');
		again.deps.newId = newId;
		expect(await addWatch(h.db, { url: SHORT, target: '' }, again.deps)).toMatchObject({
			ok: false,
			message: ALREADY_WATCHED
		});
		expect(again.check).toHaveBeenCalledOnce();
		// Deduped before the insert: no id was drawn.
		expect(newId).not.toHaveBeenCalled();

		// And by its direct URL: deduped before any check.
		const direct = deps();
		expect(await addWatch(h.db, { url: URL_, target: '' }, direct.deps)).toMatchObject({
			ok: false,
			message: ALREADY_WATCHED
		});
		expect(direct.check).not.toHaveBeenCalled();
		expect(await rows()).toHaveLength(1);
	});

	it.each(['with no captcha', 'while a captcha waits'])('duplicate (%s)', async (when) => {
		if (when === 'while a captcha waits') await holdChecks();
		const first = deps(ok());
		const added = await addWatch(h.db, { url: URL_, target: '' }, first.deps);
		const existingId = added.ok ? added.watch.id : '';

		const second = deps(ok());
		expect(await addWatch(h.db, { url: CANONICAL, target: '5' }, second.deps)).toEqual({
			ok: false,
			field: 'url',
			message: ALREADY_WATCHED,
			existingId
		});
		expect(second.check).not.toHaveBeenCalled();
		expect(await rows()).toHaveLength(1);
	});

	it('concurrent adds of one product', async () => {
		// Both adds look the product up before either inserts; the checks are held
		// until both have started. A failed check skips the post-check lookup, so
		// the (shop, product_id) index has to settle it; a success may dedupe first.
		for (const result of [failure('blocked', 'captcha', 'wall'), ok()]) {
			await h.db.delete(watch);
			let started = 0;
			let release!: () => void;
			const bothChecking = new Promise<void>((resolve) => (release = resolve));
			const racing = () => {
				const { deps: d } = deps();
				d.check = async () => {
					if (++started === 2) release();
					await bothChecking;
					return result;
				};
				return d;
			};

			const added = await Promise.all([
				addWatch(h.db, { url: URL_, target: '' }, racing()),
				addWatch(h.db, { url: URL_, target: '' }, racing())
			]);

			const stored = await rows();
			expect(stored, result.ok ? 'ok' : 'failed').toHaveLength(1);
			expect(added.map((r) => (r.ok ? r.watch.id : r.existingId))).toEqual([
				stored[0].id,
				stored[0].id
			]);
			expect(added.filter((r) => !r.ok)).toEqual([
				{ ok: false, field: 'url', message: ALREADY_WATCHED, existingId: stored[0].id }
			]);
		}
	});

	it('duplicate race', async () => {
		// Another add of the same product lands while this one is checking: the
		// unique index refuses the insert and the loser is told it is watched.
		const { deps: d } = deps();
		d.check = async () => {
			await h.db.insert(watch).values({
				id: 'racer',
				shop: 'amazon-uk',
				productId: ASIN,
				canonicalUrl: CANONICAL
			});
			return failure('blocked', 'captcha', 'wall');
		};

		expect(await addWatch(h.db, { url: URL_, target: '' }, d)).toEqual({
			ok: false,
			field: 'url',
			message: ALREADY_WATCHED,
			existingId: 'racer'
		});
		expect(await rows()).toHaveLength(1);
	});

	it('non-product unique error', async () => {
		// A racing add of the same product lands during the check, and this insert
		// then fails for a different reason (NOT NULL is checked before unique
		// indexes). Only the product index means "already watched": this must throw.
		const { deps: d } = deps();
		d.identify = () => ({
			kind: 'product',
			shop: 'amazon-uk',
			productId: ASIN,
			canonicalUrl: null as unknown as string
		});
		d.check = async () => {
			await h.db.insert(watch).values({
				id: 'racer',
				shop: 'amazon-uk',
				productId: ASIN,
				canonicalUrl: CANONICAL
			});
			return failure('blocked', 'captcha', 'wall');
		};

		const error = await addWatch(h.db, { url: URL_, target: '' }, d).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).cause).toMatchObject({
			message: expect.stringMatching(/NOT NULL constraint failed: watch\.canonical_url/)
		});
		expect((await rows()).map((r) => r.id)).toEqual(['racer']);
	});

	it('id collision', async () => {
		// The racing row for this product exists, but the insert fails on the
		// primary key (an id collision), not the product index. That is not a
		// race: the error propagates instead of 'already on your watchlist'.
		// (SQLite reports the product index when both collide, so the PK failure
		// is injected at the batch the insert runs in; reads and the racer's
		// insert hit the real database.)
		const idCollision = Object.assign(new Error('Failed query: insert into "watch"'), {
			cause: new Error('SQLITE_CONSTRAINT: UNIQUE constraint failed: watch.id')
		});
		const db = new Proxy(h.db, {
			get(target, prop, receiver) {
				if (prop !== 'batch') return Reflect.get(target, prop, receiver);
				return () => Promise.reject(idCollision);
			}
		});
		const { deps: d } = deps();
		d.check = async () => {
			await h.db.insert(watch).values({
				id: 'racer',
				shop: 'amazon-uk',
				productId: ASIN,
				canonicalUrl: CANONICAL
			});
			return failure('blocked', 'captcha', 'wall');
		};

		const error = await addWatch(db, { url: URL_, target: '' }, d).catch((e: unknown) => e);

		expect(error).toBe(idCollision);
		expect((await rows()).map((r) => r.id)).toEqual(['racer']);
	});

	it('default clock and id', async () => {
		const before = Date.now();
		const d: WatchDeps = {
			identify: (url) => registry.identify(url),
			check: async () => ok()
		};

		const result = await addWatch(h.db, { url: URL_, target: '' }, d);

		const after = Date.now();
		const stored = result.ok ? result.watch : null;
		expect(stored?.id).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
		);
		const at = stored?.lastCheckedAt?.getTime() ?? 0;
		expect(at).toBeGreaterThanOrEqual(before);
		expect(at).toBeLessThanOrEqual(after);
	});

	it('first point', async () => {
		const points = () => h.db.select().from(pricePoint);

		const added = await addWatch(h.db, { url: URL_, target: '' }, deps(ok()).deps);
		const watchId = added.ok ? added.watch.id : '';
		expect(await points()).toEqual([
			{ id: expect.any(String), watchId, pricePence: 129900, checkedAt: NOW }
		]);

		// A duplicate, a stored failure and a refused add write no point.
		await addWatch(h.db, { url: URL_, target: '' }, deps(ok()).deps);
		await addWatch(
			h.db,
			{ url: 'https://www.amazon.co.uk/dp/B0FAILPNT1', target: '' },
			deps(failure('blocked', 'captcha', 'wall')).deps
		);
		await addWatch(
			h.db,
			{ url: 'https://www.amazon.co.uk/dp/B0REJECTP1', target: '' },
			deps(failure('not_found', 'gone', 'request')).deps
		);
		expect(await points()).toHaveLength(1);
		expect(await rows()).toHaveLength(2);
	});

	it('failed first check', async () => {
		const added = await addWatch(
			h.db,
			{ url: URL_, target: '' },
			deps(failure('blocked', 'captcha', 'wall')).deps
		);

		expect(added).toMatchObject({ ok: true, watch: { lastCheckedAt: NOW } });
		expect(await failures()).toEqual([
			{
				id: expect.any(String),
				watchId: added.ok ? added.watch.id : '',
				reason: 'blocked',
				message: 'captcha',
				checkedAt: NOW,
				stage: 'wall'
			}
		]);

		// An add whose check succeeded has no failure to store.
		await addWatch(
			h.db,
			{ url: 'https://www.amazon.co.uk/dp/B0FINEADD1', target: '' },
			deps(ok('B0FINEADD1')).deps
		);
		expect(await failures()).toHaveLength(1);
	});

	it('the first failure records its stage', async () => {
		const kept: FailureReason[] = ['blocked', 'fetch_failed', 'parse_failed', 'unavailable'];
		let n = 0;
		for (const reason of kept) {
			// The kind's usual stage, then one usual for no kind: the stage is the
			// check's own, never worked out from the reason.
			for (const stage of [STAGES[reason], 'adapter'] as const) {
				const added = await addWatch(
					h.db,
					{ url: `https://www.amazon.co.uk/dp/B0STAGE00${n++}`, target: '' },
					deps(failure(reason, `${reason} message`, stage)).deps
				);

				const watchId = added.ok ? added.watch.id : 'not added';
				expect(
					await h.db
						.select({ reason: checkFailure.reason, stage: checkFailure.stage })
						.from(checkFailure)
						.where(eq(checkFailure.watchId, watchId)),
					`${reason} in ${stage}`
				).toEqual([{ reason, stage }]);
			}
		}
	});

	it('rejected add', async () => {
		for (const reason of ['unsupported', 'not_found', 'variant_required'] as FailureReason[]) {
			const { deps: d } = deps(failure(reason, `${reason} message`, STAGES[reason]));

			expect(await addWatch(h.db, { url: URL_, target: '' }, d), reason).toMatchObject({
				ok: false
			});
		}
		expect(await failures()).toEqual([]);

		// The loser of a product race keeps nothing, and the winner's watch gains nothing.
		const { deps: d } = deps();
		d.check = async () => {
			await h.db.insert(watch).values({
				id: 'racer',
				shop: 'amazon-uk',
				productId: ASIN,
				canonicalUrl: CANONICAL
			});
			return failure('blocked', 'captcha', 'wall');
		};
		expect(await addWatch(h.db, { url: URL_, target: '' }, d)).toMatchObject({
			ok: false,
			existingId: 'racer'
		});
		expect(await failures()).toEqual([]);
	});

	it('after success', async () => {
		const hook = vi.fn(async () => {});
		const withHook = (...results: CheckResult[]) => {
			const d = deps(...results).deps;
			d.afterSuccess = hook;
			return d;
		};

		const added = await addWatch(h.db, { url: URL_, target: '' }, withHook(ok()));
		expect(hook).toHaveBeenCalledExactlyOnceWith(added.ok ? added.watch.id : 'none');

		// Duplicate, stored failure and refused add: no call.
		await addWatch(h.db, { url: URL_, target: '' }, withHook(ok()));
		await addWatch(
			h.db,
			{ url: 'https://www.amazon.co.uk/dp/B0HOOKFAIL', target: '' },
			withHook(failure('blocked', 'captcha', 'wall'))
		);
		await addWatch(
			h.db,
			{ url: 'https://www.amazon.co.uk/dp/B0HOOKGONE', target: '' },
			withHook(failure('not_found', 'gone', 'request'))
		);
		expect(hook).toHaveBeenCalledOnce();

		// A hook that throws never fails the add.
		hook.mockRejectedValueOnce(new Error('alert exploded for https://ntfy.sh/secret-topic'));
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const second = await addWatch(
				h.db,
				{ url: 'https://www.amazon.co.uk/dp/B0HOOKBOOM', target: '' },
				withHook(ok('B0HOOKBOOM'))
			);
			expect(second).toMatchObject({ ok: true, watch: { productId: 'B0HOOKBOOM' } });
			expect(consoleError).toHaveBeenCalledOnce();
			expect(String(consoleError.mock.calls[0])).toMatch(
				/after-success hook for watch .+ failed \(Error\)$/
			);
			expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret-topic');
		} finally {
			consoleError.mockRestore();
		}
	});

	it('no hook', async () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const { deps: d } = deps(ok());
			expect(d.afterSuccess).toBeUndefined();
			expect(await addWatch(h.db, { url: URL_, target: '' }, d)).toMatchObject({ ok: true });
			expect(consoleError).not.toHaveBeenCalled();

			// A hook that rejects with a non-Error is logged as 'error'.
			const second = deps(ok('B0NONERROR'));
			second.deps.afterSuccess = async () => {
				throw 'a plain string';
			};
			await addWatch(
				h.db,
				{ url: 'https://www.amazon.co.uk/dp/B0NONERROR', target: '' },
				second.deps
			);
			expect(consoleError).toHaveBeenCalledOnce();
			expect(String(consoleError.mock.calls[0])).toMatch(/failed \(error\)$/);
		} finally {
			consoleError.mockRestore();
		}
	});

	it('no target', async () => {
		for (const [i, target] of ['', '   '].entries()) {
			const { deps: d, check } = deps(ok(`B0NOTARGE${i}`));

			const result = await addWatch(
				h.db,
				{ url: `https://www.amazon.co.uk/dp/B0NOTARGE${i}`, target },
				d
			);

			expect(check).toHaveBeenCalledOnce();
			expect(result).toMatchObject({ ok: true, watch: { targetPence: null } });
		}
	});

	it('target first', async () => {
		for (const target of ['24.999', '0', 'abc', '-1', '100000.01']) {
			const { deps: d, check, identify } = deps(ok());

			const result = await addWatch(h.db, { url: URL_, target }, d);

			expect(result, target).toMatchObject({ ok: false, field: 'target' });
			expect(result.ok === false && result.message, target).toMatch(/price/i);
			expect(identify).not.toHaveBeenCalled();
			expect(check).not.toHaveBeenCalled();
		}
		expect(await rows()).toEqual([]);
	});
});

describe('addWatch and the captcha gate', () => {
	const CAPTCHA = failure('blocked', 'Amazon showed a robot check', 'captcha');
	const HOUR = 60 * 60 * 1000;

	it('saved unchecked', async () => {
		await holdChecks();
		const { deps: d, check } = deps();
		const afterSuccess = vi.fn(async () => {});

		const added = await addWatch(h.db, { url: URL_, target: '24.99' }, { ...d, afterSuccess });

		expect(check).not.toHaveBeenCalled();
		expect(afterSuccess).not.toHaveBeenCalled();
		const [stored] = await rows();
		expect(added).toEqual({ ok: true, watch: stored });
		expect(stored).toMatchObject({
			id: 'w1',
			shop: 'amazon-uk',
			productId: ASIN,
			canonicalUrl: CANONICAL,
			title: null,
			pricePence: null,
			targetPence: 2499,
			lastCheckedAt: null,
			lastCheckReason: null,
			lastCheckMessage: null,
			checkStartedAt: null
		});
		expect(await failures()).toEqual([]);
		expect(await h.db.select().from(pricePoint)).toEqual([]);
		// The wait is still the other product's.
		expect(await waits()).toMatchObject([{ pageUrl: WAITING_PAGE }]);
	});

	it('first in the next pass', async () => {
		await h.db.insert(watch).values({
			id: 'a-long-overdue',
			shop: 'amazon-uk',
			productId: 'B0OVERDUE1',
			canonicalUrl: 'https://www.amazon.co.uk/dp/B0OVERDUE1',
			lastCheckedAt: new Date(NOW.getTime() - 48 * HOUR)
		});
		await holdChecks();
		await addWatch(h.db, { url: URL_, target: '' }, deps().deps);

		await captchaGate(h.db).clearWait('amazon-uk');

		const due = await dueWatches(h.db, NOW, 6 * HOUR);
		expect(due.map((w) => w.id)).toEqual(['w1', 'a-long-overdue']);
	});

	it('the add meets it first', async () => {
		inDesktopApp();
		const { deps: d, check } = deps(CAPTCHA);

		const added = await addWatch(h.db, { url: URL_, target: '5' }, d);

		expect(check).toHaveBeenCalledOnce();
		expect(added).toMatchObject({
			ok: true,
			watch: { productId: ASIN, targetPence: 500, lastCheckReason: 'blocked', lastCheckedAt: NOW }
		});
		expect(await waits()).toEqual([
			{
				shop: 'amazon-uk',
				pageUrl: CANONICAL,
				startedAt: NOW,
				lastTryAt: null,
				notifiedAt: null
			}
		]);
	});

	it('an add that cannot be stored starts no wait, and the next one does', async () => {
		inDesktopApp();
		const told = vi.fn();
		captchaGate(h.db).onWait(told);
		const { deps: d, check } = deps(CAPTCHA, CAPTCHA);

		// SQLite itself refuses the failure row, so the batch storing the add fails.
		await h.db.$client.execute(
			`CREATE TRIGGER refuse BEFORE INSERT ON check_failure
			BEGIN SELECT RAISE(ABORT, 'refused write'); END`
		);
		const error = await addWatch(h.db, { url: URL_, target: '' }, d).catch((e: unknown) => e);
		await h.db.$client.execute('DROP TRIGGER refuse');

		expect((error as Error).cause).toMatchObject({ message: 'refused write' });
		expect(check).toHaveBeenCalledOnce();
		expect(await rows()).toEqual([]);
		// The wait lives in the same database, so none is started and nobody is told.
		expect(await waits()).toEqual([]);
		expect(told).not.toHaveBeenCalled();

		// The gate is free: the same add asks once more, and holds the one behind it.
		const added = await Promise.all([
			addWatch(h.db, { url: URL_, target: '' }, d),
			addWatch(h.db, { url: 'https://www.amazon.co.uk/dp/B0QUEUED01', target: '' }, d)
		]);
		expect(added).toMatchObject([
			{ ok: true, watch: { productId: ASIN, lastCheckReason: 'blocked' } },
			{ ok: true, watch: { productId: 'B0QUEUED01', lastCheckedAt: null } }
		]);
		expect(check.mock.calls).toEqual([[URL_], [URL_]]);
		const wait = {
			shop: 'amazon-uk',
			pageUrl: CANONICAL,
			startedAt: NOW,
			lastTryAt: null,
			notifiedAt: null
		};
		expect(await waits()).toEqual([wait]);
		expect(told.mock.calls).toEqual([[wait]]);
	});

	it('held part-way', async () => {
		inDesktopApp();
		let meetCaptcha!: () => void;
		const met = new Promise<void>((resolve) => (meetCaptcha = resolve));
		const first = deps();
		first.check.mockImplementation(async () => {
			await met;
			return CAPTCHA;
		});
		const second = deps();

		const adds = [
			addWatch(h.db, { url: URL_, target: '' }, first.deps),
			addWatch(h.db, { url: 'https://www.amazon.co.uk/dp/B0QUEUED01', target: '7' }, second.deps)
		];
		await vi.waitFor(() => expect(first.check).toHaveBeenCalledOnce());
		// Time for the second to look its product up and queue: no captcha waits yet.
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(await waits()).toEqual([]);
		meetCaptcha();

		expect((await Promise.all(adds)).map((added) => added.ok)).toEqual([true, true]);
		expect(second.check).not.toHaveBeenCalled();
		const queued = (await rows()).find((w) => w.productId === 'B0QUEUED01');
		expect(queued).toMatchObject({ targetPence: 700, lastCheckedAt: null, lastCheckReason: null });
	});

	it('two held adds of one product store it once', async () => {
		await holdChecks();

		const added = await Promise.all([
			addWatch(h.db, { url: URL_, target: '' }, deps().deps),
			addWatch(h.db, { url: CANONICAL, target: '' }, deps().deps)
		]);

		const [stored, ...more] = await rows();
		expect(more).toEqual([]);
		expect(added.filter((r) => !r.ok)).toEqual([
			{ ok: false, field: 'url', message: ALREADY_WATCHED, existingId: stored.id }
		]);
	});

	it('short link', async () => {
		await holdChecks();
		const request = vi.fn<ShopClient['request']>(async () => {
			throw new Error('no request may be made');
		});
		const check = vi.fn<WatchDeps['check']>((url) => registry.check(url, { client: { request } }));

		const result = await addWatch(
			h.db,
			{ url: SHORT, target: '' },
			{ identify: (url) => registry.identify(url), check }
		);

		expect(result).toEqual({ ok: false, field: 'url', message: FULL_LINK_WHILE_WAITING });
		expect(FULL_LINK_WHILE_WAITING).toMatch(/captcha.*full product link/);
		expect(check).not.toHaveBeenCalled();
		expect(request).toHaveBeenCalledTimes(0);
		expect(await rows()).toEqual([]);
	});

	it.each([
		[
			'the product the link led to',
			{ ...CAPTCHA, product: { shop: 'amazon-uk', productId: 'B0RESOLVED' } },
			'https://www.amazon.co.uk/dp/B0RESOLVED'
		],
		['the home page when it led to none', CAPTCHA, 'https://www.amazon.co.uk/']
	])('a page to open in any case: %s', async (_, result, pageUrl) => {
		inDesktopApp();

		// The add itself is refused, as any failed short link is; the captcha still waits.
		expect(await addWatch(h.db, { url: SHORT, target: '' }, deps(result).deps)).toEqual({
			ok: false,
			field: 'url',
			message: CAPTCHA.message
		});

		expect(await waits()).toMatchObject([{ shop: 'amazon-uk', pageUrl }]);
		expect(await rows()).toEqual([]);
	});

	it('a link no shop could claim is checked without the gate', async () => {
		await holdChecks();
		const { deps: d, check } = deps(failure('fetch_failed', 'check failed: claims', 'adapter'));
		d.identify = () => ({ kind: 'needs_check', shop: null });

		expect(await addWatch(h.db, { url: SHORT, target: '' }, d)).toEqual({
			ok: false,
			field: 'url',
			message: 'check failed: claims'
		});
		expect(check).toHaveBeenCalledOnce();
	});
});

describe('addWatch at the time limit', () => {
	const REPORTS_KEY = Symbol.for('price-check.reports');
	const INTERVAL = 6 * 60 * 60 * 1000;
	/** Every add must have its answer by now (c-3). */
	const ANSWERED_BY = 60_000;
	const never = () => new Promise<never>(() => {});

	beforeEach(() => {
		// Only the timers: the database and flush() need the real event loop.
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		Reflect.deleteProperty(globalThis, REPORTS_KEY);
	});

	/** Lets everything that waits for no timer finish. */
	async function flush() {
		for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
	}
	async function pass(ms: number) {
		await flush();
		await vi.advanceTimersByTimeAsync(ms);
		await flush();
	}

	function deferred<T = void>() {
		let resolve!: (value: T) => void;
		let reject!: (error: unknown) => void;
		const promise = new Promise<T>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		return { promise, resolve, reject };
	}

	/** Starts an add; its answer, once there is one, is in seen. */
	function start(url: string, d: WatchDeps, target = '') {
		const seen = vi.fn<(answer: AddResult) => void>();
		const answer = addWatch(h.db, { url, target }, d);
		answer.then(seen, () => {});
		return { answer, seen };
	}

	/** The desktop app, its lane held by another check until the returned call. */
	function holdLane(): () => void {
		inDesktopApp();
		const end = deferred();
		void captchaGate(h.db).run(
			'amazon-uk',
			() => WAITING_PAGE,
			async () => {
				await end.promise;
				return null;
			}
		);
		return end.resolve;
	}

	/** deps whose check runs until the test ends it. */
	function running() {
		const end = deferred<CheckResult>();
		const d = deps();
		d.check.mockImplementation(() => end.promise);
		return { ...d, end };
	}

	function reports() {
		const checkSettled = vi.fn<ReportBridge['checkSettled']>();
		publishReportBridge({
			status: () => ({ available: true, answer: 'yes' }),
			setAnswer: async () => true,
			reportError: () => {},
			checkSettled,
			diagnostics: () => '{}'
		});
		return checkSettled;
	}

	/** Holds every single insert of a watch, as the limit's save is, until write resolves. */
	function holdSave() {
		const client = h.db.$client;
		const execute = client.execute.bind(client) as (...args: unknown[]) => Promise<never>;
		const write = deferred();
		const saving = vi.fn();
		vi.spyOn(client, 'execute').mockImplementation((async (...args: unknown[]) => {
			if (/^insert into "watch"/i.test((args[0] as { sql?: string }).sql ?? '')) {
				saving();
				await write.promise;
			}
			return execute(...args);
		}) as typeof client.execute);
		return { write, saving };
	}

	const points = () => h.db.select().from(pricePoint);

	it('saved at the limit', async () => {
		holdLane();
		const { deps: d, check } = deps();

		const { seen } = start(URL_, d, '24.99');
		await pass(ANSWERED_BY);

		expect(seen).toHaveBeenCalledOnce();
		const [answer] = seen.mock.calls[0];
		const stored = await rows();
		expect(stored).toMatchObject([
			{ productId: ASIN, targetPence: 2499, lastCheckedAt: null, checkStartedAt: null }
		]);
		expect(answer).toEqual({ ok: true, watch: stored[0], queued: true });
		expect(answer.ok && uncheckedReason(answer)).toBe('queue');
		expect(check).not.toHaveBeenCalled();
	});

	it('saved at the limit, with 20 adds queued', async () => {
		holdLane();
		const { deps: d, check } = deps();
		const ids = Array.from({ length: 20 }, (_, i) => `B0QUEUED${String(i).padStart(2, '0')}`);

		const adds = ids.map((id) => start(`https://www.amazon.co.uk/dp/${id}`, d));
		await pass(ANSWERED_BY);

		for (const { seen } of adds) {
			expect(seen).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ ok: true, queued: true })
			);
		}
		const stored = await rows();
		expect(stored.map((w) => w.productId).sort()).toEqual(ids);
		expect(stored.every((w) => w.lastCheckedAt === null)).toBe(true);
		expect(check).not.toHaveBeenCalled();
	});

	it('saved at the limit, outside the desktop app', async () => {
		// No lane there: a check waits its turn inside the shop client, so to the add it is
		// already running, and the watch is saved claimed.
		const { deps: d, check, end } = running();
		const other = 'https://www.amazon.co.uk/dp/B0QUEUED01';

		const adds = [start(URL_, d), start(other, d)];
		await pass(ANSWERED_BY);

		for (const { seen } of adds) {
			expect(seen).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ ok: true, queued: true })
			);
		}
		expect(await rows()).toMatchObject([{ checkStartedAt: NOW }, { checkStartedAt: NOW }]);
		expect(check).toHaveBeenCalledTimes(2);
		end.resolve(ok());
		await flush();
		expect(await points()).toHaveLength(2);
	});

	it.each([
		['in the desktop app', 1],
		['with 20 adds queued', 20],
		['outside the desktop app', 1],
		['outside the desktop app, with 20 adds', 20]
	])('short link at the limit, %s', async (where, count) => {
		const outside = where.startsWith('outside');
		const release = outside ? () => {} : holdLane();
		const { deps: d, check, end } = running();

		const adds = Array.from({ length: count }, (_, i) => start(`${SHORT}${i}`, d));
		await pass(ANSWERED_BY);

		for (const { seen } of adds) {
			expect(seen).toHaveBeenCalledExactlyOnceWith({
				ok: false,
				field: 'url',
				message: SHORT_LINK_TOO_LATE
			});
		}
		expect(SHORT_LINK_TOO_LATE).toMatch(/try again/i);
		release();
		end.resolve(ok());
		await flush();
		// Outside the app nothing queues the checks here, so they had all begun.
		expect(check).toHaveBeenCalledTimes(outside ? count : 0);
		expect(await rows()).toEqual([]);
	});

	it('one first check', async () => {
		const release = holdLane();
		const { deps: d, check } = deps(ok());
		start(URL_, d);
		await pass(ANSWERED_BY);

		release();
		await flush();
		expect(check).not.toHaveBeenCalled();
		for (const due of await dueWatches(h.db, NOW, INTERVAL)) {
			await checkDue(h.db, due, INTERVAL, d);
		}

		expect(check).toHaveBeenCalledExactlyOnceWith(CANONICAL);
		expect(await points()).toHaveLength(1);
		expect(await dueWatches(h.db, NOW, INTERVAL)).toEqual([]);
	});

	it('the same short link twice, both queued: one check, one watch', async () => {
		const release = holdLane();
		const { deps: d, check } = deps(ok());
		const first = start(SHORT, d);
		await flush();
		const second = start(SHORT, d);
		await flush();
		expect(check).not.toHaveBeenCalled();

		release();
		await flush();

		expect(check).toHaveBeenCalledExactlyOnceWith(SHORT, LINK_OPTIONS);
		const [stored, ...more] = await rows();
		expect(more).toEqual([]);
		expect(first.seen).toHaveBeenCalledExactlyOnceWith({ ok: true, watch: stored });
		expect(second.seen).toHaveBeenCalledExactlyOnceWith({
			ok: false,
			field: 'url',
			message: ALREADY_WATCHED,
			existingId: stored.id
		});
		expect(await points()).toHaveLength(1);
	});

	it.each(['in the desktop app', 'outside it'])('saved while running (%s)', async (where) => {
		if (where === 'in the desktop app') inDesktopApp();
		const { deps: d, check, end } = running();
		const { seen } = start(URL_, d);
		await pass(ANSWERED_BY);

		const [stored] = await rows();
		expect(stored).toMatchObject({ lastCheckedAt: NOW, checkStartedAt: NOW });
		expect(seen).toHaveBeenCalledExactlyOnceWith({ ok: true, watch: stored, queued: true });
		expect(await dueWatches(h.db, NOW, INTERVAL)).toEqual([]);

		const again = checkNow(h.db, stored.id, d);
		await flush();
		end.resolve(ok());
		expect(await again).toEqual({ kind: 'cooldown', message: COOLDOWN_MESSAGE });
		expect(check).toHaveBeenCalledOnce();
	});

	it.each<[string, CheckResult]>([
		['a price', ok()],
		['a price, after a solved captcha', ok(ASIN, { captcha: 'solved' })],
		['not_found', failure('not_found', 'gone', 'request')],
		['blocked', failure('blocked', 'captcha', 'captcha')],
		['parse_failed', failure('parse_failed', 'no price', 'parse')]
	])('late result: %s', async (_, result) => {
		inDesktopApp();
		const settled = reports();
		const { deps: d, end } = running();
		const afterSuccess = vi.fn(async () => {});
		d.afterSuccess = afterSuccess;
		start(URL_, d);
		await pass(ANSWERED_BY);
		const [{ id }] = await rows();
		expect(settled).not.toHaveBeenCalled();

		end.resolve(result);
		await flush();

		const stored = await rows();
		expect(stored).toMatchObject([{ id, lastCheckedAt: NOW, checkStartedAt: null }]);
		if (result.ok) {
			expect(stored[0]).toMatchObject({ pricePence: 129900, lastCheckReason: null });
			expect(await points()).toMatchObject([{ watchId: id, pricePence: 129900 }]);
			expect(await failures()).toEqual([]);
			expect(afterSuccess).toHaveBeenCalledExactlyOnceWith(id);
			expect(settled.mock.calls).toEqual(
				result.captcha === undefined ? [] : [[{ ok: true, watchId: id, captcha: 'solved' }]]
			);
		} else {
			const { reason, stage, message } = result;
			expect(stored[0]).toMatchObject({ lastCheckReason: reason, lastCheckMessage: message });
			expect(await failures()).toMatchObject([{ watchId: id, reason, stage }]);
			expect(await points()).toEqual([]);
			expect(afterSuccess).not.toHaveBeenCalled();
			expect(settled.mock.calls).toEqual([
				[{ ok: false, watchId: id, shop: 'amazon-uk', productId: ASIN, reason, stage }]
			]);
		}
		expect(await waits()).toMatchObject(
			!result.ok && result.reason === 'blocked' ? [{ pageUrl: CANONICAL }] : []
		);
	});

	it('result during the save', async () => {
		inDesktopApp();
		const { deps: d, end } = running();
		const { write, saving } = holdSave();

		const { seen } = start(URL_, d);
		await pass(50_000);
		expect(saving).toHaveBeenCalledOnce();
		end.resolve(ok());
		await flush();
		expect(seen).not.toHaveBeenCalled();
		write.resolve();
		await flush();

		expect(seen).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ ok: true, queued: true })
		);
		const stored = await rows();
		expect(stored).toMatchObject([{ pricePence: 129900, checkStartedAt: null }]);
		expect(await points()).toMatchObject([{ watchId: stored[0].id }]);
	});

	it('same product added during the save of a dropped check', async () => {
		const release = holdLane();
		const { deps: d, check } = deps();
		const { write, saving } = holdSave();
		const first = start(URL_, d);
		await pass(50_000);
		expect(saving).toHaveBeenCalledOnce();

		// The first check is dropped and its watch is not stored yet.
		const second = start(CANONICAL, d);
		await flush();
		release();
		await flush();
		expect(check).not.toHaveBeenCalled();
		write.resolve();
		await flush();

		const [stored, ...more] = await rows();
		expect(more).toEqual([]);
		expect(first.seen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: true }));
		expect(second.seen).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ message: ALREADY_WATCHED, existingId: stored.id })
		);
		expect(check).not.toHaveBeenCalled();
	});

	it.each<[string, CheckResult]>([
		['a price', ok()],
		['a failure', failure('blocked', 'captcha', 'short_link')]
	])('the refusal stands: %s', async (_, result) => {
		inDesktopApp();
		const settled = reports();
		const { deps: d, check, end } = running();
		const afterSuccess = vi.fn(async () => {});
		d.afterSuccess = afterSuccess;
		const { seen } = start(SHORT, d);
		await pass(ANSWERED_BY);
		const refusal = { ok: false, field: 'url', message: SHORT_LINK_TOO_LATE };
		expect(seen).toHaveBeenCalledExactlyOnceWith(refusal);

		// Tried again while the check still runs: the same answer, and no second check.
		expect(await start(SHORT, d).answer).toEqual(refusal);
		expect(check).toHaveBeenCalledOnce();

		end.resolve(result);
		await flush();
		expect(await rows()).toEqual([]);
		expect(await points()).toEqual([]);
		expect(await failures()).toEqual([]);
		expect(afterSuccess).not.toHaveBeenCalled();
		expect(settled.mock.calls).toEqual(
			result.ok ? [] : [[{ ok: false, watchId: null, reason: 'blocked', stage: 'short_link' }]]
		);
	});

	it.each(['checked in time', 'saved at the limit'])('same product twice: %s', async (when) => {
		const release = holdLane();
		const { deps: d, check } = deps(ok());

		const first = start(URL_, d);
		const second = start(CANONICAL, d);
		if (when === 'checked in time') {
			await flush();
			release();
			await flush();
		} else {
			await pass(ANSWERED_BY);
		}

		const [stored, ...more] = await rows();
		expect(more).toEqual([]);
		const already = {
			ok: false,
			field: 'url',
			message: ALREADY_WATCHED,
			existingId: stored.id
		};
		expect(first.seen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ok: true }));
		expect(second.seen).toHaveBeenCalledExactlyOnceWith(already);
		expect(await start(URL_, d).answer).toEqual(already);

		release();
		await flush();
		expect(check).toHaveBeenCalledTimes(when === 'checked in time' ? 1 : 0);
		expect(await rows()).toHaveLength(1);
	});

	it('already kept', async () => {
		const release = holdLane();
		const { deps: d, check } = deps(ok());
		const short = start(SHORT, d);
		await flush();
		const full = start(URL_, d);
		await flush();

		release();
		await flush();

		expect(check).toHaveBeenCalledExactlyOnceWith(SHORT, LINK_OPTIONS);
		const [stored] = await rows();
		expect(short.seen).toHaveBeenCalledExactlyOnceWith({ ok: true, watch: stored });
		expect(full.seen).toHaveBeenCalledExactlyOnceWith({
			ok: false,
			field: 'url',
			message: ALREADY_WATCHED,
			existingId: stored.id
		});
	});

	it('joined refusal', async () => {
		const { deps: d, check, end } = running();
		const adds = [start(URL_, d), start(CANONICAL, d)];
		await flush();
		end.resolve(failure('not_found', 'gone', 'request'));
		await flush();

		for (const { seen } of adds) {
			expect(seen).toHaveBeenCalledExactlyOnceWith({ ok: false, field: 'url', message: 'gone' });
		}
		expect(check).toHaveBeenCalledOnce();
		expect(await rows()).toEqual([]);
	});

	it.each([
		['full', URL_],
		['short', SHORT]
	])('a slow alert: %s link', async (_, url) => {
		inDesktopApp();
		const { deps: d, check } = deps(ok());
		d.afterSuccess = never;
		const { seen } = start(url, d);
		await pass(ANSWERED_BY);

		const [stored] = await rows();
		expect(stored).toMatchObject({ pricePence: 129900, checkStartedAt: null });
		expect(seen).toHaveBeenCalledExactlyOnceWith({ ok: true, watch: stored });
		const [answer] = seen.mock.calls[0];
		expect(answer.ok && uncheckedReason(answer)).toBeNull();

		// The same link again, while the alert still hangs.
		expect(await start(url, d).answer).toMatchObject({ ok: false, existingId: stored.id });
		expect(check).toHaveBeenCalledOnce();
	});

	describe('re-add after a delete', () => {
		it.each<[string, CheckResult]>([
			['a price', ok()],
			['a failure', failure('parse_failed', 'no price', 'parse')]
		])('while the check runs, which ends with %s', async (_, result) => {
			inDesktopApp();
			const settled = reports();
			const { deps: d, check, end } = running();
			const afterSuccess = vi.fn(async () => {});
			d.afterSuccess = afterSuccess;
			start(URL_, d, '5');
			await pass(ANSWERED_BY);
			const [old] = await rows();
			await deleteWatch(h.db, old.id);

			// Two at once: one saves the product again, the other joins it.
			const again = [start(URL_, d, '7'), start(CANONICAL, d, '7')];
			await flush();
			const [stored, ...more] = await rows();
			expect(more).toEqual([]);
			expect(stored.id).not.toBe(old.id);
			expect(stored).toMatchObject({
				targetPence: 700,
				lastCheckedAt: NOW,
				checkStartedAt: NOW
			});
			const answers = again.map(({ seen }) => seen.mock.calls[0][0]);
			expect(answers.filter((a) => a.ok)).toEqual([{ ok: true, watch: stored, queued: true }]);
			expect(answers.filter((a) => !a.ok)).toEqual([
				{ ok: false, field: 'url', message: ALREADY_WATCHED, existingId: stored.id }
			]);
			expect(await dueWatches(h.db, NOW, INTERVAL)).toEqual([]);

			end.resolve(result);
			await flush();

			expect(check).toHaveBeenCalledOnce();
			expect(await rows()).toMatchObject([{ id: stored.id, checkStartedAt: null }]);
			const history = [...(await points()), ...(await failures())];
			expect(history.map((row) => row.watchId)).toEqual([stored.id]);
			expect(afterSuccess.mock.calls).toEqual(result.ok ? [[stored.id]] : []);
			expect(settled.mock.calls.map(([report]) => report.watchId)).toEqual(
				result.ok ? [] : [stored.id]
			);
		});

		it.each([
			['full', URL_],
			['short', SHORT]
		])('while the alert hook hangs: %s link', async (_, url) => {
			const { deps: d, check } = deps(ok(), ok());
			d.afterSuccess = never;
			start(url, d);
			await pass(ANSWERED_BY);
			const [old] = await rows();
			await deleteWatch(h.db, old.id);

			const added = await start(url, d, '7').answer;

			const stored = await rows();
			expect(stored).toMatchObject([
				{ productId: ASIN, targetPence: 700, lastCheckedAt: null, checkStartedAt: null }
			]);
			expect(stored[0].id).not.toBe(old.id);
			expect(added).toEqual({ ok: true, watch: stored[0], queued: true });
			expect(await points()).toEqual([]);

			// The first check had ended, so the new watch gets one of its own.
			expect(check).toHaveBeenCalledOnce();
			for (const due of await dueWatches(h.db, NOW, INTERVAL)) {
				await checkDue(h.db, due, INTERVAL, { check: d.check, now: d.now });
			}
			expect(check.mock.calls.map(([checked]) => checked)).toEqual([url, CANONICAL]);
			expect(await points()).toMatchObject([{ watchId: stored[0].id }]);
			expect(await start(url, d).answer).toMatchObject({ existingId: stored[0].id });
		});

		it('an add that joined before the delete is not told of the deleted watch', async () => {
			const { deps: d, end } = running();
			d.afterSuccess = never;
			const first = start(URL_, d);
			const second = start(CANONICAL, d);
			await flush();
			end.resolve(ok());
			await flush();
			const [old] = await rows();
			await deleteWatch(h.db, old.id);
			await pass(ANSWERED_BY);

			const stored = await rows();
			expect(stored).toHaveLength(1);
			expect(stored[0].id).not.toBe(old.id);
			expect(first.seen).toHaveBeenCalledOnce();
			expect(second.seen).toHaveBeenCalledExactlyOnceWith({
				ok: true,
				watch: stored[0],
				queued: true
			});
		});
	});

	describe('full link then short link', () => {
		const PAGE = `${CANONICAL}?psc=1`;
		const TOLD = { ok: false, field: 'url', message: ALREADY_WATCHED };

		/**
		 * The real adapter on a fake shop. The short link leads to URL_ once follow() is
		 * called, and the product's page is answered once answer() is.
		 */
		function shop() {
			const link = deferred();
			const page = deferred();
			const request = vi.fn<ShopClient['request']>(async (url) => {
				if (url === SHORT) {
					await link.promise;
					return { status: 301, url, headers: new Headers({ location: URL_ }), body: null };
				}
				if (url !== PAGE) throw new Error(`unexpected request to ${url}`);
				await page.promise;
				return { status: 200, url, headers: new Headers(), body: fixtures['synthetic-plain'] };
			});
			const d: WatchDeps = {
				...deps().deps,
				check: (url, options) => registry.check(url, { client: { request }, ...options })
			};
			const asked = (url: string) => request.mock.calls.filter(([to]) => to === url).length;
			return { deps: d, asked, follow: link.resolve, answer: page.resolve };
		}

		it.each([
			['full link first', [URL_, SHORT]],
			['short link first', [SHORT, URL_]]
		])('queued, %s', async (_, urls) => {
			const release = holdLane();
			const { deps: d, asked, follow, answer } = shop();
			follow();
			answer();
			const adds = new Map<string, ReturnType<typeof start>>();
			for (const url of urls) {
				adds.set(url, start(url, d));
				await flush();
			}

			release();
			await flush();

			const stored = await rows();
			expect(stored).toMatchObject([{ productId: ASIN, pricePence: 1999 }]);
			expect(adds.get(URL_)!.seen).toHaveBeenCalledExactlyOnceWith({ ok: true, watch: stored[0] });
			expect(adds.get(SHORT)!.seen).toHaveBeenCalledExactlyOnceWith({
				...TOLD,
				existingId: stored[0].id
			});
			expect([asked(SHORT), asked(PAGE)]).toEqual([1, 1]);
			expect(await points()).toHaveLength(1);
		});

		it('running', async () => {
			// Outside the desktop app no lane keeps the two checks apart.
			const { deps: d, asked, follow, answer } = shop();
			follow();
			const full = start(URL_, d);
			await flush();
			const short = start(SHORT, d);
			await flush();
			expect([asked(SHORT), asked(PAGE)]).toEqual([1, 1]);
			expect(short.seen).not.toHaveBeenCalled();

			answer();
			await flush();

			const [stored, ...more] = await rows();
			expect(more).toEqual([]);
			expect(full.seen).toHaveBeenCalledExactlyOnceWith({ ok: true, watch: stored });
			expect(short.seen).toHaveBeenCalledExactlyOnceWith({ ...TOLD, existingId: stored.id });
			expect(asked(PAGE)).toBe(1);
		});

		it('saved at the limit, its check still running', async () => {
			const { deps: d, asked, follow, answer } = shop();
			follow();
			start(URL_, d);
			await pass(ANSWERED_BY);
			const [{ id }] = await rows();

			expect(await start(SHORT, d).answer).toEqual({ ...TOLD, existingId: id });

			answer();
			await flush();
			expect(await rows()).toMatchObject([{ id, pricePence: 1999 }]);
			expect(asked(PAGE)).toBe(1);
		});

		it('saved at the limit, its check dropped', async () => {
			const release = holdLane();
			const { deps: d, asked, follow } = shop();
			follow();
			start(URL_, d);
			await pass(ANSWERED_BY);
			const [{ id }] = await rows();
			const short = start(SHORT, d);
			release();
			await flush();

			expect(short.seen).toHaveBeenCalledExactlyOnceWith({ ...TOLD, existingId: id });
			// Left for the scheduler, whose one check it is.
			expect(asked(PAGE)).toBe(0);
			expect(await rows()).toMatchObject([{ id, lastCheckedAt: null }]);
		});

		it('its watch deleted while its check runs: saved again, not checked again', async () => {
			const { deps: d, asked, follow, answer } = shop();
			follow();
			start(URL_, d);
			await pass(ANSWERED_BY);
			const [old] = await rows();
			await deleteWatch(h.db, old.id);

			const added = await start(SHORT, d, '7').answer;

			const [stored] = await rows();
			expect(stored).toMatchObject({ targetPence: 700, checkStartedAt: NOW });
			expect(added).toEqual({ ok: true, watch: stored, queued: true });
			answer();
			await flush();
			expect(await rows()).toMatchObject([{ id: stored.id, pricePence: 1999 }]);
			expect(asked(PAGE)).toBe(1);
		});

		it('the short link keeps its own time limit while it waits', async () => {
			const { deps: d, asked, follow } = shop();
			const { seen } = start(SHORT, d);
			await pass(30_000);
			// Added later, so its own limit is later too.
			start(URL_, d);
			await flush();
			follow();
			await pass(ANSWERED_BY - 30_000);

			expect(seen).toHaveBeenCalledExactlyOnceWith({
				ok: false,
				field: 'url',
				message: SHORT_LINK_TOO_LATE
			});
			expect(asked(PAGE)).toBe(1);
		});

		it('a short link refused already saves nothing when it is followed later', async () => {
			const { deps: d, asked, follow } = shop();
			start(SHORT, d);
			await pass(ANSWERED_BY);
			start(URL_, d);
			await pass(ANSWERED_BY);
			const [{ id }] = await rows();
			await deleteWatch(h.db, id);

			follow();
			await flush();

			expect(await rows()).toEqual([]);
			expect(asked(PAGE)).toBe(1);
		});

		it('stopped, not failed', async () => {
			inDesktopApp();
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			const settled = reports();
			const told = vi.fn();
			captchaGate(h.db).onWait(told);
			const gate = vi.spyOn(captchaGate(h.db), 'run');
			const { deps: d, asked, follow } = shop();
			follow();
			const afterSuccess = vi.fn(async () => {});
			d.afterSuccess = afterSuccess;
			await h.db
				.insert(watch)
				.values({ id: 'kept', shop: 'amazon-uk', productId: ASIN, canonicalUrl: CANONICAL });

			expect(await start(SHORT, d).answer).toEqual({ ...TOLD, existingId: 'kept' });

			expect([asked(SHORT), asked(PAGE)]).toEqual([1, 0]);
			// The gate is told that nothing was checked.
			expect(gate).toHaveBeenCalledOnce();
			expect(await gate.mock.results[0].value).toBeNull();
			expect(await failures()).toEqual([]);
			expect(await points()).toEqual([]);
			expect(await waits()).toEqual([]);
			expect(told).not.toHaveBeenCalled();
			expect(settled).not.toHaveBeenCalled();
			expect(afterSuccess).not.toHaveBeenCalled();
			expect(error).not.toHaveBeenCalled();
			expect(await rows()).toMatchObject([
				{ id: 'kept', lastCheckedAt: null, lastCheckReason: null, checkStartedAt: null }
			]);
		});

		it('a product nobody watches is checked and saved', async () => {
			const { deps: d, asked, follow, answer } = shop();
			follow();
			answer();
			const check = vi.spyOn(d, 'check');
			const added = await start(SHORT, d, '9').answer;

			const [stored] = await rows();
			expect(added).toEqual({ ok: true, watch: stored });
			expect(stored).toMatchObject({ productId: ASIN, targetPence: 900, pricePence: 1999 });
			expect(check).toHaveBeenCalledExactlyOnceWith(SHORT, LINK_OPTIONS);
			expect([asked(SHORT), asked(PAGE)]).toEqual([1, 1]);
		});
	});

	describe('retry after too late', () => {
		it('gets its own check', async () => {
			const release = holdLane();
			const { deps: d, check } = deps(ok());
			const dropped = start(SHORT, d);
			await pass(ANSWERED_BY);
			expect(dropped.seen).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ message: SHORT_LINK_TOO_LATE })
			);

			const retry = start(SHORT, d);
			await flush();
			expect(retry.seen).not.toHaveBeenCalled();
			release();
			await flush();

			expect(check).toHaveBeenCalledOnce();
			const [stored] = await rows();
			expect(retry.seen).toHaveBeenCalledExactlyOnceWith({ ok: true, watch: stored });
		});

		it('keeps its place when the dropped add ends', async () => {
			const release = holdLane();
			const { deps: d, check, end } = running();
			start(SHORT, d);
			await pass(ANSWERED_BY);
			const retry = start(SHORT, d);
			await flush();
			release();
			await flush();
			expect(check).toHaveBeenCalledOnce();

			// The dropped add has let go by now; a third one still joins the retry.
			const third = start(SHORT, d);
			await flush();
			end.resolve(ok());
			await flush();

			expect(check).toHaveBeenCalledOnce();
			const [stored] = await rows();
			expect(retry.seen).toHaveBeenCalledExactlyOnceWith({ ok: true, watch: stored });
			expect(third.seen).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ message: ALREADY_WATCHED, existingId: stored.id })
			);
		});
	});

	it('joined during the save, answered while the lane is still held', async () => {
		holdLane();
		const { deps: d } = deps();
		const { write, saving } = holdSave();
		start(URL_, d);
		await pass(50_000);
		expect(saving).toHaveBeenCalledOnce();
		const second = start(CANONICAL, d);
		await flush();

		write.resolve();
		await flush();

		const [stored] = await rows();
		expect(second.seen).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ message: ALREADY_WATCHED, existingId: stored.id })
		);
	});

	it('default clock', async () => {
		inDesktopApp();
		const { deps: d, end } = running();
		// As in the app, which passes none.
		delete d.now;
		const before = Date.now();
		start(URL_, d);
		await pass(ANSWERED_BY);

		const [saved] = await rows();
		expect(saved.lastCheckedAt!.getTime()).toBeGreaterThanOrEqual(before);
		expect(saved.checkStartedAt).toEqual(saved.lastCheckedAt);

		end.resolve(ok());
		await flush();
		expect(await rows()).toMatchObject([{ checkStartedAt: null, pricePence: 129900 }]);
		const [point] = await points();
		expect(point.checkedAt.getTime()).toBeGreaterThanOrEqual(saved.lastCheckedAt!.getTime());
	});

	it.each<[string, CheckResult]>([
		['a price', ok()],
		['a price, after a solved captcha', ok(ASIN, { captcha: 'solved' })]
	])('a late result for a refused short link is dropped quietly: %s', async (_, result) => {
		inDesktopApp();
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const settled = reports();
		const { deps: d, end } = running();
		start(SHORT, d);
		await pass(ANSWERED_BY);

		end.resolve(result);
		await flush();

		expect(settled).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
		expect(await rows()).toEqual([]);
	});

	it.each<[string, Partial<CheckFailure>, number]>([
		['not reported', {}, 0],
		['reported when a captcha was solved', { captcha: 'solved' }, 1]
	])('a late failure for a product another add keeps: %s', async (_, extra, times) => {
		inDesktopApp();
		const settled = reports();
		const { deps: d, end } = running();
		const { seen } = start(URL_, d);
		await flush();
		await h.db
			.insert(watch)
			.values({ id: 'other', shop: 'amazon-uk', productId: ASIN, canonicalUrl: CANONICAL });
		await pass(ANSWERED_BY);
		expect(seen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ existingId: 'other' }));

		end.resolve({ ...failure('parse_failed', 'no price', 'parse'), ...extra });
		await flush();

		expect(settled).toHaveBeenCalledTimes(times);
		for (const [report] of settled.mock.calls) {
			expect(report).toMatchObject({ watchId: 'other', captcha: 'solved' });
		}
		expect(await failures()).toEqual([]);
	});

	it.each(['the watch deleted', 'the database closed'])('deleted meanwhile: %s', async (what) => {
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			inDesktopApp();
			const settled = reports();
			const { deps: d, end } = running();
			const { seen } = start(URL_, d);
			await pass(ANSWERED_BY);
			const [answer] = seen.mock.calls[0];
			if (what === 'the watch deleted') await deleteWatch(h.db, answer.ok ? answer.watch.id : '');
			else h.db.$client.close();

			end.resolve(failure('parse_failed', 'no price', 'parse'));
			await flush();

			// The lane is free: the next check is let in, or finds the database closed.
			const next = vi.fn();
			void captchaGate(h.db)
				.run(
					'amazon-uk',
					() => WAITING_PAGE,
					async () => null
				)
				.then(next, next);
			await flush();
			expect(next).toHaveBeenCalledOnce();
			if (what === 'the watch deleted') expect(next).toHaveBeenCalledWith(null);
			expect(settled).not.toHaveBeenCalled();
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off('unhandledRejection', unhandled);
		}
	});

	it('a captcha met for a deleted watch still starts the wait', async () => {
		inDesktopApp();
		const { deps: d, end } = running();
		start(URL_, d);
		await pass(ANSWERED_BY);
		const [{ id }] = await rows();
		await deleteWatch(h.db, id);

		end.resolve(failure('blocked', 'captcha', 'captcha'));
		await flush();

		expect(await waits()).toMatchObject([{ pageUrl: CANONICAL }]);
		expect(await failures()).toEqual([]);
	});

	it('an add held by a captcha says so, not that it is queued', async () => {
		await holdChecks();
		const answer = await addWatch(h.db, { url: URL_, target: '' }, deps().deps);
		expect(answer.ok && uncheckedReason(answer)).toBe('captcha');
	});
});

describe('addWatch reports', () => {
	const REPORTS_KEY = Symbol.for('price-check.reports');
	/** Planted where a report must never look: the URL, the title, the image and the failure's message. */
	const MARKER = 'MARKER-7f3a';
	const MARKED_URL = `https://www.amazon.co.uk/${MARKER}/dp/${ASIN}?tag=${MARKER}`;
	const RESOLVED = 'B0RESOLVED';

	afterEach(() => {
		delete (globalThis as { [REPORTS_KEY]?: unknown })[REPORTS_KEY];
	});

	/** Publishes a fake bridge, as main does before it loads the server. */
	function publishFake() {
		const bridge = {
			status: vi.fn(() => ({ available: true, answer: 'yes' as const })),
			setAnswer: vi.fn(async () => true),
			reportError: vi.fn(),
			checkSettled: vi.fn<ReportBridge['checkSettled']>(),
			diagnostics: vi.fn(() => '{}')
		} satisfies ReportBridge;
		publishReportBridge(bridge);
		return bridge;
	}

	const marked = (reason: FailureReason, stage = STAGES[reason]) =>
		failure(reason, `${MARKER} ${reason}`, stage);

	it('a blocked first check that is kept is reported once, with the stored watch id', async () => {
		const bridge = publishFake();

		const added = await addWatch(
			h.db,
			{ url: MARKED_URL, target: '' },
			deps(marked('blocked', 'landing')).deps
		);

		const [stored] = await rows();
		expect(added).toMatchObject({ ok: true, watch: { id: stored.id } });
		expect(bridge.checkSettled.mock.calls).toEqual([
			[
				{
					ok: false,
					watchId: stored.id,
					shop: 'amazon-uk',
					productId: ASIN,
					reason: 'blocked',
					stage: 'landing'
				}
			]
		]);
		expect(JSON.stringify(bridge.checkSettled.mock.calls)).not.toContain(MARKER);
	});

	it('every kept kind is reported under its new watch', async () => {
		const bridge = publishFake();
		const kept: FailureReason[] = ['blocked', 'unavailable', 'parse_failed', 'fetch_failed'];

		for (const [i, reason] of kept.entries()) {
			await addWatch(
				h.db,
				{ url: `https://www.amazon.co.uk/dp/B0KEPT000${i}`, target: '' },
				deps(marked(reason)).deps
			);
		}

		expect(bridge.checkSettled.mock.calls).toEqual(
			kept.map((reason, i) => [
				{
					ok: false,
					watchId: `w${i + 1}`,
					shop: 'amazon-uk',
					productId: `B0KEPT000${i}`,
					reason,
					stage: STAGES[reason]
				}
			])
		);
		expect((await rows()).map((r) => r.id).sort()).toEqual(['w1', 'w2', 'w3', 'w4']);
	});

	it('a refused failure is reported with no watch id and the product the URL named', async () => {
		const bridge = publishFake();
		const refused: FailureReason[] = ['unsupported', 'not_found', 'variant_required'];

		for (const reason of refused) {
			await addWatch(h.db, { url: MARKED_URL, target: '' }, deps(marked(reason)).deps);
		}

		expect(bridge.checkSettled.mock.calls).toEqual(
			refused.map((reason) => [
				{
					ok: false,
					watchId: null,
					shop: 'amazon-uk',
					productId: ASIN,
					reason,
					stage: STAGES[reason]
				}
			])
		);
		expect(JSON.stringify(bridge.checkSettled.mock.calls)).not.toContain(MARKER);
		expect(await rows()).toEqual([]);
	});

	it('resolved, then failed', async () => {
		const bridge = publishFake();
		const reasons: FailureReason[] = ['blocked', 'fetch_failed', 'parse_failed'];

		for (const reason of reasons) {
			const result = { ...marked(reason), product: { shop: 'amazon-uk', productId: RESOLVED } };

			const added = await addWatch(h.db, { url: SHORT, target: '' }, deps(result).deps);

			// Still refused as before: a failed short link names no product to keep.
			expect(added, reason).toEqual({ ok: false, field: 'url', message: `${MARKER} ${reason}` });
		}

		expect(bridge.checkSettled.mock.calls).toEqual(
			reasons.map((reason) => [
				{
					ok: false,
					watchId: null,
					shop: 'amazon-uk',
					productId: RESOLVED,
					reason,
					stage: STAGES[reason]
				}
			])
		);
		expect(JSON.stringify(bridge.checkSettled.mock.calls)).not.toContain(MARKER);
		expect(await rows()).toEqual([]);
	});

	it('a short link that never resolved is reported without a shop or product id', async () => {
		const bridge = publishFake();
		const reasons: FailureReason[] = ['fetch_failed', 'not_found', 'blocked'];

		for (const reason of reasons) {
			await addWatch(h.db, { url: SHORT, target: '' }, deps(marked(reason, 'short_link')).deps);
		}

		expect(bridge.checkSettled).toHaveBeenCalledTimes(reasons.length);
		for (const [i, reason] of reasons.entries()) {
			const [settled] = bridge.checkSettled.mock.calls[i];
			// Strict: a key present as undefined is still a key.
			expect(settled, reason).toStrictEqual({
				ok: false,
				watchId: null,
				reason,
				stage: 'short_link'
			});
			expect(settled, reason).not.toHaveProperty('shop');
			expect(settled, reason).not.toHaveProperty('productId');
		}
		expect(JSON.stringify(bridge.checkSettled.mock.calls)).not.toContain(MARKER);
	});

	it('a first check that succeeds, or no check at all, reports nothing', async () => {
		const bridge = publishFake();
		const success = ok(ASIN, {
			title: `${MARKER} title`,
			imageUrl: `https://img.example/${MARKER}.jpg`,
			canonicalUrl: `https://www.amazon.co.uk/dp/${ASIN}?${MARKER}`
		});

		expect(await addWatch(h.db, { url: MARKED_URL, target: '' }, deps(success).deps)).toMatchObject(
			{ ok: true }
		);
		// A short link that turns out to be watched already.
		await addWatch(h.db, { url: SHORT, target: '' }, deps(success).deps);
		// Already watched, unsupported, an empty URL and a bad target: no check made.
		await addWatch(h.db, { url: URL_, target: '' }, deps().deps);
		await addWatch(h.db, { url: 'https://www.amazon.com/dp/B0ABC12345', target: '' }, deps().deps);
		await addWatch(h.db, { url: ' ', target: '' }, deps().deps);
		await addWatch(h.db, { url: URL_, target: 'abc' }, deps().deps);

		expect(bridge.checkSettled).not.toHaveBeenCalled();
	});

	it('add records solved', async () => {
		const bridge = publishFake();
		const solved = { captcha: 'solved' } as const;
		const settled = () => bridge.checkSettled.mock.calls.splice(0).map(([check]) => check);

		await addWatch(h.db, { url: MARKED_URL, target: '' }, deps(ok(ASIN, solved)).deps);
		expect(settled()).toStrictEqual([{ ok: true, watchId: 'w1', ...solved }]);

		// A short link to the same product: nothing new is kept, but a captcha was solved.
		await addWatch(h.db, { url: SHORT, target: '' }, deps(ok(ASIN, solved)).deps);
		expect(settled()).toStrictEqual([{ ok: true, watchId: 'w1', ...solved }]);

		// Solved, and then the product page could not be read.
		const failed = {
			ok: false,
			shop: 'amazon-uk',
			productId: 'B0UNREAD01',
			reason: 'parse_failed',
			stage: 'parse',
			...solved
		};
		const unread = { ...marked('parse_failed'), ...solved };
		const url = 'https://www.amazon.co.uk/dp/B0UNREAD01';
		await addWatch(h.db, { url, target: '' }, deps(unread).deps);
		expect(settled()).toStrictEqual([{ ...failed, watchId: 'w2' }]);

		// The same, by an add that lost its product to another one while it was checking.
		await h.db.delete(watch);
		for (const result of [ok('B0UNREAD01', solved), unread]) {
			const { deps: d } = deps();
			d.check = async () => {
				await h.db
					.insert(watch)
					.values({ id: 'racer', shop: 'amazon-uk', productId: 'B0UNREAD01', canonicalUrl: url })
					.onConflictDoNothing();
				return result;
			};
			expect(await addWatch(h.db, { url, target: '' }, d)).toMatchObject({ existingId: 'racer' });
			expect(settled()).toStrictEqual([
				result.ok ? { ok: true, watchId: 'racer', ...solved } : { ...failed, watchId: 'racer' }
			]);
			await h.db.delete(watch);
		}
	});

	it('two adds racing to keep one failure report it once, under the kept watch', async () => {
		const bridge = publishFake();
		let started = 0;
		let release!: () => void;
		const bothChecking = new Promise<void>((resolve) => (release = resolve));
		const racing = () => {
			const { deps: d } = deps();
			d.check = async () => {
				if (++started === 2) release();
				await bothChecking;
				return failure('blocked', 'captcha', 'wall');
			};
			return d;
		};

		await Promise.all([
			addWatch(h.db, { url: URL_, target: '' }, racing()),
			addWatch(h.db, { url: URL_, target: '' }, racing())
		]);

		const [stored] = await rows();
		expect(bridge.checkSettled.mock.calls).toEqual([
			[
				{
					ok: false,
					watchId: stored.id,
					shop: 'amazon-uk',
					productId: ASIN,
					reason: 'blocked',
					stage: 'wall'
				}
			]
		]);
	});
});

describe('watch reads and edits', () => {
	/** Three watches, w1 oldest to w3 newest. */
	async function seed() {
		let n = 0;
		const add = async (productId: string) => {
			const d: WatchDeps = {
				identify: (url) => registry.identify(url),
				check: async () => ok(productId),
				now: () => NOW,
				newId: () => `w${++n}`
			};
			const result = await addWatch(
				h.db,
				{ url: `https://www.amazon.co.uk/dp/${productId}`, target: '20' },
				d
			);
			if (!result.ok) throw new Error(result.message);
			// Distinct, increasing created times so the newest-first order is pinned.
			await h.db
				.update(watch)
				.set({ createdAt: new Date(NOW.getTime() + n * 1000) })
				.where(eq(watch.id, result.watch.id));
			return result.watch.id;
		};
		const w1 = await add('B0FIRST001');
		const w2 = await add('B0SECOND01');
		const w3 = await add('B0THIRD001');
		return { w1, w2, w3 };
	}

	it('list, get, delete', async () => {
		const { w1, w2, w3 } = await seed();

		expect((await listWatches(h.db)).map((w) => w.id)).toEqual([w3, w2, w1]);
		expect(await getWatch(h.db, w1)).toMatchObject({ id: w1, productId: 'B0FIRST001' });

		// An unknown id is nothing, never an error.
		expect(await getWatch(h.db, 'missing')).toBeNull();
		expect(await setTarget(h.db, 'missing', '1')).toEqual({ kind: 'not_found' });
		expect(await deleteWatch(h.db, 'missing')).toBe(false);

		expect(await deleteWatch(h.db, w1)).toBe(true);
		expect(await getWatch(h.db, w1)).toBeNull();
		expect((await rows()).map((w) => w.id).sort()).toEqual([w2, w3]);
		expect(await deleteWatch(h.db, w1)).toBe(false);
	});

	it('target', async () => {
		const { w1, w2, w3 } = await seed();

		// Each watch has delivered its drop alert to an ntfy and a second channel.
		await h.db.insert(notifyChannel).values([{ kind: 'ntfy' }, { kind: 'resend' }]);
		for (const watchId of [w1, w2, w3]) {
			await h.db.insert(priceDropDelivery).values([
				{ watchId, kind: 'ntfy', targetPence: 2000 },
				{ watchId, kind: 'resend', targetPence: 2000 }
			]);
		}
		const delivered = async (watchId: string) =>
			(
				await h.db
					.select({ kind: priceDropDelivery.kind })
					.from(priceDropDelivery)
					.where(eq(priceDropDelivery.watchId, watchId))
			).length;

		// Re-saving the same value (20 -> '20.00'), an invalid one, or an unknown
		// watch: no delivery row goes, so one drop never alerts twice.
		expect(await setTarget(h.db, w1, '20.00')).toEqual({ kind: 'updated', targetPence: 2000 });
		expect(await setTarget(h.db, w1, '0')).toMatchObject({ kind: 'invalid' });
		expect(await setTarget(h.db, 'missing', '5')).toEqual({ kind: 'not_found' });
		expect([await delivered(w1), await delivered(w2), await delivered(w3)]).toEqual([2, 2, 2]);

		expect(await setTarget(h.db, w1, '19.99')).toEqual({ kind: 'updated', targetPence: 1999 });
		expect(await getWatch(h.db, w1)).toMatchObject({ targetPence: 1999 });
		// A real change re-arms that watch on every channel, and only that watch.
		expect([await delivered(w1), await delivered(w2), await delivered(w3)]).toEqual([0, 2, 2]);

		for (const bad of ['24.999', '0', 'abc']) {
			expect(await setTarget(h.db, w1, bad), bad).toMatchObject({ kind: 'invalid' });
		}
		expect(await getWatch(h.db, w1)).toMatchObject({ targetPence: 1999 });

		expect(await setTarget(h.db, w1, '  ')).toEqual({ kind: 'updated', targetPence: null });
		expect(await getWatch(h.db, w1)).toMatchObject({ targetPence: null });
		// Only the targeted watch changed.
		expect(await getWatch(h.db, w2)).toMatchObject({ targetPence: 2000 });

		// Clearing re-arms too; clearing again (no change) leaves a new row alone.
		expect(await setTarget(h.db, w2, '')).toEqual({ kind: 'updated', targetPence: null });
		expect(await delivered(w2)).toBe(0);
		await h.db.insert(priceDropDelivery).values({ watchId: w2, kind: 'ntfy', targetPence: 2000 });
		expect(await setTarget(h.db, w2, '')).toEqual({ kind: 'updated', targetPence: null });
		expect(await delivered(w2)).toBe(1);
		expect(await delivered(w3)).toBe(2);
	});
});
