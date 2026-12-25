import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import ts from 'typescript';
import {
	CAPTCHA_MESSAGE,
	CHECK_COOLDOWN_MS,
	COOLDOWN_MESSAGE,
	UNFINISHED_MESSAGE,
	checkDue,
	checkIntervalFromEnv,
	checkNow,
	checkWatch,
	dueWatches,
	failureHistory,
	priceHistory,
	recordCheck,
	settleUnfinishedChecks,
	tryWaiting,
	waitingShops,
	type CheckDeps
} from './checks.ts';
import { PROBE_INTERVAL_MS, captchaGate } from './captcha/wait.ts';
import { createDb } from './db/client.ts';
import { captchaWait, checkFailure, pricePoint, watch } from './db/schema.ts';
import { publishReportBridge, type ReportBridge } from './report-bridge.ts';
import { publishBrowserBridge, type BrowserBridge, type BrowserPage } from './browser-bridge.ts';
import { amazonAdapter, createAmazonAdapter } from './shops/amazon/adapter.ts';
import recordedPlain from './shops/amazon/fixtures/recorded-plain.html?raw';
import recordedWall from './shops/amazon/fixtures/recorded-captcha-continue.html?raw';
import { clickThroughUrl } from './shops/amazon/wall.ts';
import { createRateLimitedClient } from './shops/http-client.ts';
import { createShopRegistry } from './shops/registry.ts';
import {
	failure,
	type AdapterStage,
	type CheckResult,
	type FailureReason,
	type ShopClient,
	type ShopResponse
} from './shops/types.ts';
import { createTestDb, type TestDb } from './testing/test-db.ts';
import { addWatch } from './watches.ts';

const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-11-02T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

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

let h: TestDb;
let ids = 0;
const newId = () => `p${++ids}`;

function ok(pricePence = 1999, extra: Partial<CheckResult> = {}): CheckResult {
	return {
		ok: true,
		shop: 'amazon-uk',
		productId: 'B0ABC12345',
		canonicalUrl: 'https://www.amazon.co.uk/dp/B0ABC12345',
		title: 'Fresh Title',
		pricePence,
		imageUrl: 'https://img.example/fresh.jpg',
		...extra
	} as CheckResult;
}

/** The product id addWatchRow gives a watch. */
const productIdOf = (id: string) => `B0${id.padEnd(8, '0')}`.slice(0, 10);

/** The due-watch view of a row from addWatchRow, as dueWatches selects it. */
const dueOf = (id: string) => ({
	id,
	shop: 'amazon-uk',
	productId: productIdOf(id),
	canonicalUrl: `https://www.amazon.co.uk/dp/${id}`
});

async function addWatchRow(id: string, fields: Partial<typeof watch.$inferInsert> = {}) {
	await h.db.insert(watch).values({
		id,
		shop: 'amazon-uk',
		productId: productIdOf(id),
		canonicalUrl: `https://www.amazon.co.uk/dp/${id}`,
		title: 'Old Title',
		imageUrl: 'https://img.example/old.jpg',
		pricePence: 2500,
		...fields
	});
}

const stored = async (id: string) => (await h.db.select().from(watch).where(eq(watch.id, id)))[0];
const points = (watchId: string) =>
	h.db.select().from(pricePoint).where(eq(pricePoint.watchId, watchId));
const failures = (watchId: string) =>
	h.db.select().from(checkFailure).where(eq(checkFailure.watchId, watchId));

type Write = { table: 'watch' | 'price_point' | 'check_failure'; op: 'UPDATE' | 'INSERT' };

/**
 * Makes SQLite itself refuse one kind of write, optionally only for rows
 * matching when, so one statement of a batch really fails part-way through.
 */
async function refuse({ table, op }: Write, when?: string) {
	await h.db.$client.execute(
		`CREATE TRIGGER refuse BEFORE ${op} ON ${table}${when === undefined ? '' : ` WHEN ${when}`}
		BEGIN SELECT RAISE(ABORT, 'refused write'); END`
	);
}
const allow = () => h.db.$client.execute('DROP TRIGGER refuse');

/** The messages along a rejection's cause chain: drizzle wraps the driver's error. */
async function rejection(promise: Promise<unknown>): Promise<string> {
	const error = await promise.then(
		() => null,
		(e: unknown) => e
	);
	const messages: string[] = [];
	for (let e: unknown = error; e instanceof Error; e = e.cause) messages.push(e.message);
	return messages.join(' <- ');
}

beforeEach(async () => {
	ids = 0;
	h = await createTestDb();
});
afterEach(() => h.dispose());

describe('recordCheck', () => {
	it('success', async () => {
		await addWatchRow('w1', {
			lastCheckedAt: ago(HOUR),
			lastCheckReason: 'blocked',
			lastCheckMessage: 'captcha'
		});

		await recordCheck(h.db, 'w1', ok(1799), NOW, newId);

		expect(await stored('w1')).toMatchObject({
			title: 'Fresh Title',
			imageUrl: 'https://img.example/fresh.jpg',
			pricePence: 1799,
			lastCheckedAt: NOW,
			lastCheckReason: null,
			lastCheckMessage: null
		});
		expect(await points('w1')).toEqual([
			{ id: 'p1', watchId: 'w1', pricePence: 1799, checkedAt: NOW }
		]);

		// An unchanged price is still a point (every_success_is_a_point).
		await recordCheck(h.db, 'w1', ok(1799), new Date(NOW.getTime() + HOUR), newId);
		expect(await points('w1')).toHaveLength(2);
	});

	it('failure', async () => {
		const reasons: FailureReason[] = [
			'blocked',
			'unavailable',
			'parse_failed',
			'fetch_failed',
			'not_found',
			'variant_required',
			'unsupported'
		];
		for (const reason of reasons) {
			await addWatchRow(reason, { lastCheckedAt: ago(HOUR) });

			await recordCheck(
				h.db,
				reason,
				failure(reason, `${reason} message`, STAGES[reason]),
				NOW,
				newId
			);

			expect(await stored(reason), reason).toMatchObject({
				title: 'Old Title',
				imageUrl: 'https://img.example/old.jpg',
				pricePence: 2500,
				lastCheckedAt: NOW,
				lastCheckReason: reason,
				lastCheckMessage: `${reason} message`
			});
			expect(await points(reason), reason).toEqual([]);
		}
	});

	it('failure recorded', async () => {
		await addWatchRow('w1');

		await recordCheck(h.db, 'w1', failure('blocked', 'captcha', 'wall'), NOW, newId);

		const { lastCheckedAt } = await stored('w1');
		expect(lastCheckedAt).toEqual(NOW);
		expect(await failures('w1')).toEqual([
			{
				id: 'p1',
				watchId: 'w1',
				reason: 'blocked',
				message: 'captcha',
				checkedAt: lastCheckedAt,
				stage: 'wall'
			}
		]);
	});

	it('records the stage', async () => {
		for (const reason of Object.keys(STAGES) as FailureReason[]) {
			await addWatchRow(reason);
			// The kind's usual stage, then one usual for no kind: the stage is the
			// check's own, never worked out from the reason.
			for (const stage of [STAGES[reason], 'adapter'] as const) {
				const id = newId();
				await recordCheck(h.db, reason, failure(reason, 'message', stage), NOW, () => id);

				expect(
					await h.db
						.select({ reason: checkFailure.reason, stage: checkFailure.stage })
						.from(checkFailure)
						.where(eq(checkFailure.id, id)),
					`${reason} in ${stage}`
				).toEqual([{ reason, stage }]);
			}
		}
	});

	it('consecutive failures', async () => {
		await addWatchRow('w1');

		// The same reason and message each time: every one is still its own row.
		for (const at of [ago(3 * HOUR), ago(2 * HOUR), ago(1 * HOUR)]) {
			await recordCheck(h.db, 'w1', failure('blocked', 'captcha', 'wall'), at, newId);
		}

		expect(await failureHistory(h.db, 'w1')).toEqual([
			{ reason: 'blocked', message: 'captcha', checkedAt: ago(1 * HOUR) },
			{ reason: 'blocked', message: 'captcha', checkedAt: ago(2 * HOUR) },
			{ reason: 'blocked', message: 'captcha', checkedAt: ago(3 * HOUR) }
		]);
	});

	it('success keeps failures', async () => {
		await addWatchRow('w1');
		await recordCheck(h.db, 'w1', failure('blocked', 'captcha', 'wall'), ago(HOUR), newId);
		const before = await failures('w1');
		expect(before).toHaveLength(1);

		await recordCheck(h.db, 'w1', ok(1799), NOW, newId);

		expect(await stored('w1')).toMatchObject({ lastCheckReason: null, lastCheckMessage: null });
		expect(await failures('w1')).toEqual(before);
	});

	it('atomic', async () => {
		await addWatchRow('w1');
		await recordCheck(
			h.db,
			'w1',
			failure('blocked', 'captcha', 'wall'),
			ago(HOUR),
			() => 'same-id'
		);
		const before = await stored('w1');

		await expect(
			recordCheck(h.db, 'w1', failure('unavailable', 'gone', 'offer'), NOW, () => 'same-id')
		).rejects.toThrow();

		expect(await stored('w1')).toEqual(before);
		expect(before.lastCheckedAt).toEqual(ago(HOUR));
		expect(await failures('w1')).toHaveLength(1);
	});

	it('only the checked watch changes', async () => {
		await addWatchRow('w1');
		await addWatchRow('w2');

		await recordCheck(h.db, 'w1', ok(1000), NOW, newId);
		await recordCheck(h.db, 'w1', failure('blocked', 'captcha', 'wall'), NOW, newId);

		expect(await stored('w2')).toMatchObject({
			pricePence: 2500,
			lastCheckedAt: null,
			lastCheckReason: null
		});
		expect(await points('w2')).toEqual([]);
	});
});

describe('dueWatches', () => {
	it('due', async () => {
		await addWatchRow('fresh', { lastCheckedAt: ago(HOUR) });
		await addWatchRow('edge', { lastCheckedAt: ago(6 * HOUR) });
		await addWatchRow('old', { lastCheckedAt: ago(30 * HOUR) });
		await addWatchRow('older', { lastCheckedAt: ago(40 * HOUR) });
		await addWatchRow('never2');
		await addWatchRow('never1');

		const due = await dueWatches(h.db, NOW, 6 * HOUR);

		expect(due.map((w) => w.id)).toEqual(['never1', 'never2', 'older', 'old', 'edge']);
		expect(due[0]).toEqual(dueOf('never1'));
		// A longer interval excludes the edge watch.
		expect((await dueWatches(h.db, NOW, 7 * HOUR)).map((w) => w.id)).not.toContain('edge');
	});

	it('due after failure', async () => {
		for (const reason of ['not_found', 'variant_required', 'blocked'] as const) {
			await addWatchRow(reason, {
				lastCheckedAt: ago(7 * HOUR),
				lastCheckReason: reason,
				lastCheckMessage: 'x'
			});
		}

		const due = await dueWatches(h.db, NOW, 6 * HOUR);

		expect(due.map((w) => w.id).sort()).toEqual(['blocked', 'not_found', 'variant_required']);
	});
});

describe('after the clock is set back', () => {
	const INTERVAL = 6 * HOUR;
	const MINUTE = 60_000;
	/** Watches were last checked at NOW, 12:00; the clock now says 09:00. */
	const SET_BACK = ago(3 * HOUR);
	const later = (ms: number) => new Date(SET_BACK.getTime() + ms);

	it('clock set back', async () => {
		await addWatchRow('w1', { lastCheckedAt: NOW });

		expect(await dueWatches(h.db, SET_BACK, INTERVAL)).toEqual([dueOf('w1')]);
		const deps: CheckDeps = { check: async () => ok(1500), now: () => SET_BACK, newId };
		expect(await checkDue(h.db, dueOf('w1'), INTERVAL, deps)).toEqual(ok(1500));

		expect(await stored('w1')).toMatchObject({ lastCheckedAt: SET_BACK, checkStartedAt: null });
		expect(await points('w1')).toMatchObject([{ pricePence: 1500, checkedAt: SET_BACK }]);
	});

	it('boundary', async () => {
		await addWatchRow('past', { lastCheckedAt: ago(1) });
		await addWatchRow('present', { lastCheckedAt: NOW });
		await addWatchRow('future', { lastCheckedAt: new Date(NOW.getTime() + 1) });
		const check = vi.fn<CheckDeps['check']>(async () => ok());
		const deps: CheckDeps = { check, now: () => NOW, newId };

		expect(await dueWatches(h.db, NOW, INTERVAL)).toEqual([dueOf('future')]);
		for (const id of ['past', 'present', 'future']) {
			await checkDue(h.db, dueOf(id), INTERVAL, deps);
		}
		expect(check.mock.calls).toEqual([[dueOf('future').canonicalUrl]]);
	});

	it.each<[string, CheckResult]>([
		['the catch-up succeeds', ok()],
		['the catch-up fails', failure('fetch_failed', 'offline', 'request')]
	])('one catch-up, then the interval: %s', async (_, result) => {
		await addWatchRow('w1', { lastCheckedAt: later(1) });
		await addWatchRow('w2', { lastCheckedAt: NOW });
		await addWatchRow('w3', { lastCheckedAt: later(30 * 24 * HOUR) });
		const checkedAt: Record<string, Date[]> = { w1: [], w2: [], w3: [] };

		// Past the moment the clock catches up with w2's old check, and past the interval.
		for (let ms = 0; ms <= INTERVAL + 10 * MINUTE; ms += 5 * MINUTE) {
			const now = later(ms);
			for (const due of await dueWatches(h.db, now, INTERVAL)) {
				await checkDue(h.db, due, INTERVAL, {
					check: async () => {
						checkedAt[due.id].push(now);
						return result;
					},
					now: () => now,
					newId
				});
			}
		}

		const times = [SET_BACK, later(INTERVAL)];
		expect(checkedAt).toEqual({ w1: times, w2: times, w3: times });
	});

	it.each<[string, (deps: CheckDeps) => Promise<unknown>]>([
		['scheduled', (deps) => checkDue(h.db, dueOf('w1'), INTERVAL, deps)],
		['Check now', (deps) => checkNow(h.db, 'w1', deps)]
	])('no second check beside a running one: %s', async (_, run) => {
		await addWatchRow('w1', { lastCheckedAt: ago(7 * HOUR) });
		let release!: (result: CheckResult) => void;
		const check = vi.fn<CheckDeps['check']>(
			() => new Promise<CheckResult>((resolve) => (release = resolve))
		);
		const running = run({ check, now: () => NOW, newId });
		await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());

		// The clock is set back while its request is out.
		const deps: CheckDeps = { check, now: () => SET_BACK, newId };
		expect(await dueWatches(h.db, SET_BACK, INTERVAL)).toEqual([]);
		expect(await checkDue(h.db, dueOf('w1'), INTERVAL, deps)).toBeNull();
		expect(await checkNow(h.db, 'w1', deps)).toMatchObject({ kind: 'cooldown' });
		expect(check).toHaveBeenCalledOnce();

		// Recorded at its claim, which is in the future now: the next pass catches up.
		release(ok());
		await running;
		expect(await dueWatches(h.db, SET_BACK, INTERVAL)).toEqual([dueOf('w1')]);
	});

	it('the catch-up keeps the gap', async () => {
		const minGapMs = 5000;
		// The client's own clock only goes forward, whatever the computer's does.
		let monotonic = 0;
		const starts: number[] = [];
		const client = createRateLimitedClient({
			minGapMs,
			jitterMs: 0,
			now: () => monotonic,
			sleep: async (ms) => void (monotonic += ms),
			fetch: async () => {
				starts.push(monotonic);
				monotonic += 100;
				return new Response('page');
			}
		});
		const deps = (now: Date): CheckDeps => ({
			check: async (url) => {
				await client.request(url);
				return ok();
			},
			now: () => now,
			newId
		});
		// One check just before the change: the first catch-up owes it the gap too.
		await addWatchRow('w1');
		await checkDue(h.db, dueOf('w1'), INTERVAL, deps(NOW));
		await addWatchRow('w2', { lastCheckedAt: NOW });
		await addWatchRow('w3', { lastCheckedAt: NOW });

		const due = await dueWatches(h.db, SET_BACK, INTERVAL);
		expect(due).toHaveLength(3);
		await Promise.all(due.map((one) => checkDue(h.db, one, INTERVAL, deps(SET_BACK))));

		expect(starts).toHaveLength(4);
		for (let i = 1; i < starts.length; i++) {
			expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(minGapMs);
		}
	});
});

describe('checkWatch', () => {
	it('checks the canonical URL and records the result', async () => {
		await addWatchRow('w1');
		const check = vi.fn<CheckDeps['check']>(async () => ok(1500));

		const result = await checkWatch(h.db, dueOf('w1'), { check, now: () => NOW, newId });

		expect(result).toEqual(ok(1500));
		expect(check).toHaveBeenCalledExactlyOnceWith('https://www.amazon.co.uk/dp/w1');
		expect(await stored('w1')).toMatchObject({ pricePence: 1500, lastCheckedAt: NOW });
		expect(await points('w1')).toHaveLength(1);
	});

	it('after success', async () => {
		await addWatchRow('w1');
		await addWatchRow('w2');
		const afterSuccess = vi.fn(async () => {});
		const due = dueOf;

		await checkWatch(h.db, due('w1'), {
			check: async () => ok(),
			afterSuccess,
			now: () => NOW,
			newId
		});
		expect(afterSuccess).toHaveBeenCalledExactlyOnceWith('w1');

		// A failed check: no call.
		await checkWatch(h.db, due('w2'), {
			check: async () => failure('blocked', 'captcha', 'wall'),
			afterSuccess,
			now: () => NOW
		});
		expect(afterSuccess).toHaveBeenCalledOnce();

		// A throwing hook never fails the check; the result is still recorded and returned.
		afterSuccess.mockRejectedValueOnce(
			new Error('alert exploded for https://ntfy.sh/secret-topic')
		);
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			expect(
				await checkWatch(h.db, due('w2'), { check: async () => ok(1111), afterSuccess, newId })
			).toEqual(ok(1111));
			expect(await stored('w2')).toMatchObject({ pricePence: 1111 });
			expect(consoleError).toHaveBeenCalledOnce();
			expect(String(consoleError.mock.calls[0])).toMatch(
				/after-success hook for watch .+ failed \(Error\)$/
			);
			expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret-topic');
		} finally {
			consoleError.mockRestore();
		}

		// 'Check now' passes the hook through.
		await addWatchRow('w3');
		await checkNow(h.db, 'w3', {
			check: async () => ok(),
			afterSuccess,
			now: () => NOW,
			newId
		});
		expect(afterSuccess).toHaveBeenLastCalledWith('w3');
	});

	it('after failure', async () => {
		await addWatchRow('w1');
		await addWatchRow('w2');
		const blocked = failure('blocked', 'captcha', 'wall');
		const afterFailure = vi.fn(async () => {});
		const due = dueOf;

		// Called once the failure is on record.
		afterFailure.mockImplementationOnce(async () => {
			expect(await stored('w1')).toMatchObject({ lastCheckReason: 'blocked' });
		});
		await checkWatch(h.db, due('w1'), {
			check: async () => blocked,
			afterFailure,
			now: () => NOW,
			newId
		});
		expect(afterFailure).toHaveBeenCalledExactlyOnceWith('w1', blocked);

		// A successful check: no call.
		await checkWatch(h.db, due('w2'), { check: async () => ok(), afterFailure, newId });
		expect(afterFailure).toHaveBeenCalledOnce();

		// A throwing hook never changes the check's result.
		afterFailure.mockRejectedValueOnce(
			new Error('alert exploded for https://ntfy.sh/secret-topic')
		);
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			expect(
				await checkWatch(h.db, due('w2'), { check: async () => blocked, afterFailure, newId })
			).toEqual(blocked);
			expect(consoleError).toHaveBeenCalledOnce();
			expect(String(consoleError.mock.calls[0])).toMatch(
				/after-failure hook for watch .+ failed \(Error\)$/
			);
			expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret-topic');
		} finally {
			consoleError.mockRestore();
		}

		// 'Check now' passes the hook through.
		await addWatchRow('w3');
		await checkNow(h.db, 'w3', {
			check: async () => blocked,
			afterFailure,
			now: () => NOW,
			newId
		});
		expect(afterFailure).toHaveBeenLastCalledWith('w3', blocked);
	});

	it('a browser success is a normal check', async () => {
		const ASIN = 'B0TESTPLN1';
		const canonicalUrl = `https://www.amazon.co.uk/dp/${ASIN}`;
		const pageUrl = `${canonicalUrl}?psc=1`;
		const submitUrl = clickThroughUrl(recordedWall) as string;
		await addWatchRow('w1', {
			productId: ASIN,
			canonicalUrl,
			lastCheckedAt: NOW,
			lastCheckReason: 'blocked',
			lastCheckMessage: 'Amazon served a robot-check (captcha) page',
			checkStartedAt: NOW
		});
		// The plain path walls after its one click; the browser then gets the product page.
		const replies: Record<string, ShopResponse[]> = {
			[pageUrl]: [0, 1].map(() => ({
				status: 200,
				url: pageUrl,
				headers: new Headers(),
				body: recordedWall
			})),
			[submitUrl]: [
				{ status: 302, url: submitUrl, headers: new Headers({ location: '/' }), body: null }
			]
		};
		const client: ShopClient = {
			request: vi.fn(async (url: string) => {
				const reply = replies[url]?.shift();
				if (reply === undefined) throw new Error(`unexpected request to ${url}`);
				return reply;
			}),
			slot: (_url, task) => task(new AbortController().signal)
		};
		const load = vi.fn(async (url: string): Promise<BrowserPage> => ({
			url,
			status: 200,
			html: recordedPlain
		}));
		const browser: BrowserBridge = { load };
		const registry = createShopRegistry([createAmazonAdapter()]);
		const due = { id: 'w1', shop: 'amazon-uk', productId: ASIN, canonicalUrl };

		const result = await checkWatch(h.db, due, {
			check: (url) => registry.check(url, { client, browser }),
			now: () => NOW,
			newId
		});

		const title = 'Tassimo Kenco Americano Grande XL Coffee Pods x16 (Pack of 5, Total 80 Drinks)';
		expect(result).toMatchObject({ ok: true, productId: ASIN, title, pricePence: 1899 });
		expect(load).toHaveBeenCalledOnce();
		expect(await stored('w1')).toMatchObject({
			title,
			pricePence: 1899,
			lastCheckedAt: NOW,
			lastCheckReason: null,
			lastCheckMessage: null,
			checkStartedAt: null
		});
		expect(await points('w1')).toEqual([
			{ id: 'p1', watchId: 'w1', pricePence: 1899, checkedAt: NOW }
		]);
		expect(await failures('w1')).toEqual([]);
	});

	it('default clock and id', async () => {
		await addWatchRow('w1');
		const before = Date.now();

		await checkWatch(h.db, dueOf('w1'), { check: async () => ok() });

		const [point] = await points('w1');
		expect(point.id).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
		);
		expect(point.checkedAt.getTime()).toBeGreaterThanOrEqual(before);
		expect(point.checkedAt.getTime()).toBeLessThanOrEqual(Date.now());
	});
});

describe('checkNow', () => {
	it('check now', async () => {
		await addWatchRow('recent', { lastCheckedAt: ago(CHECK_COOLDOWN_MS - 1) });
		await addWatchRow('future', { lastCheckedAt: new Date(NOW.getTime() + HOUR) });
		await addWatchRow('stale', { lastCheckedAt: ago(CHECK_COOLDOWN_MS) });
		await addWatchRow('never');
		const check = vi.fn<CheckDeps['check']>(async () => ok(1234));
		const deps: CheckDeps = { check, now: () => NOW, newId };

		for (const id of ['recent', 'future']) {
			expect(await checkNow(h.db, id, deps), id).toEqual({
				kind: 'cooldown',
				message: COOLDOWN_MESSAGE
			});
		}
		expect(check).not.toHaveBeenCalled();

		// An unknown id is not found, without a check.
		expect(await checkNow(h.db, 'missing', deps)).toEqual({ kind: 'not_found' });
		expect(check).not.toHaveBeenCalled();

		for (const id of ['stale', 'never']) {
			expect(await checkNow(h.db, id, deps), id).toEqual({
				kind: 'checked',
				result: ok(1234)
			});
			expect(await stored(id), id).toMatchObject({ pricePence: 1234, lastCheckedAt: NOW });
			expect(await points(id), id).toHaveLength(1);
		}
		expect(check).toHaveBeenCalledTimes(2);

		// A manual check counts for the cooldown too.
		expect(await checkNow(h.db, 'stale', deps)).toMatchObject({ kind: 'cooldown' });
	});

	it('a future last check is still in cooldown', async () => {
		// A day ahead, as the e2e seed dates the watches Check now must never fetch (r-01).
		await addWatchRow('w1', { lastCheckedAt: new Date(NOW.getTime() + 24 * HOUR) });
		const before = await stored('w1');
		const check = vi.fn<CheckDeps['check']>(async () => ok());

		expect(await checkNow(h.db, 'w1', { check, now: () => NOW, newId })).toEqual({
			kind: 'cooldown',
			message: COOLDOWN_MESSAGE
		});
		expect(check).not.toHaveBeenCalled();
		expect(await stored('w1')).toEqual(before);
	});

	it('check now failure', async () => {
		await addWatchRow('w1');
		const check = vi.fn<CheckDeps['check']>(async () => failure('blocked', 'captcha', 'wall'));
		const deps: CheckDeps = { check, now: () => NOW, newId };

		expect(await checkNow(h.db, 'w1', deps)).toMatchObject({ kind: 'checked' });
		expect(await failures('w1')).toMatchObject([
			{ reason: 'blocked', message: 'captcha', checkedAt: NOW }
		]);

		// The failed check started the cooldown: the refusal is not a failed check.
		expect(await checkNow(h.db, 'w1', deps)).toMatchObject({ kind: 'cooldown' });
		expect(check).toHaveBeenCalledOnce();
		expect(await failures('w1')).toHaveLength(1);
	});

	it('one fetch per cooldown window', async () => {
		await addWatchRow('never');
		let release!: (result: CheckResult) => void;
		const held = new Promise<CheckResult>((resolve) => (release = resolve));
		const check = vi.fn<CheckDeps['check']>(() => held);
		const deps: CheckDeps = { check, now: () => NOW, newId };

		const calls = Array.from({ length: 5 }, () => checkNow(h.db, 'never', deps));
		// Four of the five are refused while the one claimed fetch is still held.
		const settled = await Promise.race([
			Promise.all(calls),
			new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 200))
		]);
		expect(settled).toBe('pending');
		expect(check).toHaveBeenCalledOnce();

		release(ok(1234));
		const results = await Promise.all(calls);
		expect(results.filter((r) => r.kind === 'checked')).toEqual([
			{ kind: 'checked', result: ok(1234) }
		]);
		expect(results.filter((r) => r.kind !== 'checked')).toEqual(
			Array.from({ length: 4 }, () => ({ kind: 'cooldown', message: COOLDOWN_MESSAGE }))
		);
		expect(check).toHaveBeenCalledOnce();
		expect(await points('never')).toHaveLength(1);
	});

	it('failure starts the cooldown', async () => {
		await addWatchRow('w1', { lastCheckedAt: ago(HOUR) });
		const check = vi.fn<CheckDeps['check']>(async () => failure('blocked', 'captcha', 'wall'));
		const at = (ms: number): CheckDeps => ({
			check,
			now: () => new Date(NOW.getTime() + ms),
			newId
		});

		expect(await checkNow(h.db, 'w1', at(0))).toMatchObject({ kind: 'checked' });
		expect((await stored('w1')).lastCheckedAt).toEqual(NOW);
		expect(check).toHaveBeenCalledOnce();

		expect(await checkNow(h.db, 'w1', at(CHECK_COOLDOWN_MS - 1))).toEqual({
			kind: 'cooldown',
			message: COOLDOWN_MESSAGE
		});
		expect(check).toHaveBeenCalledOnce();
		expect((await stored('w1')).lastCheckedAt).toEqual(NOW);

		expect(await checkNow(h.db, 'w1', at(CHECK_COOLDOWN_MS))).toMatchObject({
			kind: 'checked'
		});
		expect(check).toHaveBeenCalledTimes(2);
		expect((await stored('w1')).lastCheckedAt).toEqual(new Date(NOW.getTime() + CHECK_COOLDOWN_MS));
	});

	it('a thrown check still holds the cooldown', async () => {
		await addWatchRow('w1');
		const check = vi.fn<CheckDeps['check']>(async () => {
			throw new Error('socket hang up');
		});
		const deps: CheckDeps = { check, now: () => NOW, newId };

		await expect(checkNow(h.db, 'w1', deps)).rejects.toThrow('socket hang up');
		expect((await stored('w1')).lastCheckedAt).toEqual(NOW);
		expect(await checkNow(h.db, 'w1', deps)).toEqual({
			kind: 'cooldown',
			message: COOLDOWN_MESSAGE
		});
		expect(check).toHaveBeenCalledOnce();
	});

	it('an unknown id writes nothing', async () => {
		await addWatchRow('w1', { lastCheckedAt: ago(HOUR) });
		const before = await h.db.select().from(watch);
		const check = vi.fn<CheckDeps['check']>(async () => ok());

		expect(await checkNow(h.db, 'missing', { check, now: () => NOW, newId })).toEqual({
			kind: 'not_found'
		});
		expect(check).not.toHaveBeenCalled();
		expect(await h.db.select().from(watch)).toEqual(before);
		expect(await h.db.select().from(pricePoint)).toEqual([]);
		expect(await h.db.select().from(checkFailure)).toEqual([]);
	});

	it('a watch is not due while its Check-now fetch is in flight', async () => {
		await addWatchRow('w1', { lastCheckedAt: ago(7 * HOUR) });
		await addWatchRow('w2', { lastCheckedAt: ago(7 * HOUR) });
		let release!: (result: CheckResult) => void;
		const check = vi.fn<CheckDeps['check']>(
			() => new Promise<CheckResult>((resolve) => (release = resolve))
		);
		const pending = checkNow(h.db, 'w1', { check, now: () => NOW, newId });
		await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());

		expect((await dueWatches(h.db, NOW, 6 * HOUR)).map((d) => d.id)).toEqual(['w2']);

		release(ok());
		expect(await pending).toMatchObject({ kind: 'checked' });
	});
});

describe('while a captcha waits', () => {
	const BRIDGE_KEY = Symbol.for('price-check.browser');
	const REPORTS_KEY = Symbol.for('price-check.reports');
	const SHOP = 'amazon-uk';
	const INTERVAL = 6 * HOUR;
	const MINUTE = 60_000;
	const captcha = () => failure('blocked', 'captcha', 'captcha');

	beforeEach(() => {
		publishBrowserBridge({ load: () => Promise.reject(new Error('no page is loaded here')) });
	});
	afterEach(() => {
		Reflect.deleteProperty(globalThis, BRIDGE_KEY);
		Reflect.deleteProperty(globalThis, REPORTS_KEY);
	});

	const waits = () => h.db.select().from(captchaWait);
	/** A wait met by watch `id`, old enough for its first try unless said otherwise. */
	const seedWait = (id: string, fields: Partial<typeof captchaWait.$inferInsert> = {}) =>
		h.db.insert(captchaWait).values({
			shop: SHOP,
			pageUrl: dueOf(id).canonicalUrl,
			startedAt: ago(PROBE_INTERVAL_MS),
			...fields
		});

	it('held takes no claim', async () => {
		await addWatchRow('old', { lastCheckedAt: ago(7 * HOUR) });
		await addWatchRow('recent', { lastCheckedAt: ago(MINUTE) });
		await addWatchRow('never');
		await seedWait('old');
		const before = await h.db.select().from(watch);
		const check = vi.fn<CheckDeps['check']>(async () => ok());
		const deps: CheckDeps = { check, now: () => NOW, newId };

		// Within the cooldown too: the captcha is the answer, not the 15 minutes.
		for (const id of ['old', 'recent', 'never']) {
			expect(await checkNow(h.db, id, deps), id).toEqual({
				kind: 'captcha',
				message: CAPTCHA_MESSAGE
			});
		}
		expect(CAPTCHA_MESSAGE).toMatch(/^Amazon is waiting for you to solve a captcha/);
		expect(await checkDue(h.db, dueOf('old'), INTERVAL, deps)).toBeNull();
		expect(await checkNow(h.db, 'missing', deps)).toEqual({ kind: 'not_found' });

		expect(check).not.toHaveBeenCalled();
		expect(await h.db.select().from(watch)).toEqual(before);
	});

	it('held after a clock change', async () => {
		await addWatchRow('future', { lastCheckedAt: new Date(NOW.getTime() + 3 * HOUR) });
		await seedWait('future');
		const before = await stored('future');
		const check = vi.fn<CheckDeps['check']>(async () => ok());
		const deps: CheckDeps = { check, now: () => NOW, newId };

		const [due] = await dueWatches(h.db, NOW, INTERVAL);
		expect(due).toEqual(dueOf('future'));
		expect(await checkDue(h.db, due, INTERVAL, deps)).toBeNull();
		expect(await checkNow(h.db, 'future', deps)).toMatchObject({ kind: 'captcha' });
		expect(check).not.toHaveBeenCalled();
		expect(await stored('future')).toEqual(before);

		// Still due once the captcha is gone.
		await captchaGate(h.db).clearWait(SHOP);
		expect(await checkDue(h.db, due, INTERVAL, deps)).toEqual(ok());
		expect(check).toHaveBeenCalledOnce();
	});

	it('the check that meets a captcha starts the wait, on its own product page', async () => {
		await addWatchRow('w1');
		await addWatchRow('w2');
		const check = vi.fn<CheckDeps['check']>(async () => captcha());
		const deps: CheckDeps = { check, now: () => NOW, newId };

		// The second is queued before the first has met the captcha.
		expect(
			await Promise.all([checkNow(h.db, 'w1', deps), checkNow(h.db, 'w2', deps)])
		).toMatchObject([{ kind: 'checked' }, { kind: 'captcha' }]);

		expect(check).toHaveBeenCalledOnce();
		expect(await waits()).toEqual([
			{
				shop: SHOP,
				pageUrl: dueOf('w1').canonicalUrl,
				startedAt: NOW,
				lastTryAt: null,
				notifiedAt: null
			}
		]);
		expect((await stored('w2')).lastCheckedAt).toBeNull();
	});

	it('a watch deleted while its Check now waits its turn is gone, not in cooldown', async () => {
		await addWatchRow('w1');
		await addWatchRow('w2');
		let release!: (result: CheckResult) => void;
		const check = vi.fn<CheckDeps['check']>(
			() => new Promise<CheckResult>((resolve) => (release = resolve))
		);
		const deps: CheckDeps = { check, now: () => NOW, newId };
		// Only watched: the real gate runs.
		const queued = vi.spyOn(captchaGate(h.db), 'run');
		const first = checkNow(h.db, 'w1', deps);
		await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
		const second = checkNow(h.db, 'w2', deps);
		// It has read its watch by now, so only the look after its turn can miss it.
		await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(2));
		await h.db.delete(watch).where(eq(watch.id, 'w2'));
		release(ok());

		expect(await second).toEqual({ kind: 'not_found' });
		expect(await first).toMatchObject({ kind: 'checked' });
		expect(check).toHaveBeenCalledOnce();
	});

	it.each<[string, (id: string, deps: CheckDeps) => Promise<unknown>, unknown]>([
		[
			'Check now',
			(id, deps) => checkNow(h.db, id, deps),
			{ kind: 'captcha', message: CAPTCHA_MESSAGE }
		],
		['a scheduled check', (id, deps) => checkDue(h.db, dueOf(id), INTERVAL, deps), null]
	])(
		'a captcha whose check cannot be recorded waits from the next check on: %s',
		async (_, run, held) => {
			for (const id of ['w1', 'w2', 'w3']) await addWatchRow(id);
			const told = vi.fn();
			captchaGate(h.db).onWait(told);
			const check = vi.fn<CheckDeps['check']>(async () => captcha());
			const afterFailure = vi.fn(async () => {});
			const deps: CheckDeps = { check, now: () => NOW, newId, afterFailure };

			await refuse({ table: 'check_failure', op: 'INSERT' });
			expect(await rejection(run('w1', deps))).toMatch('refused write');
			await allow();

			// The wait lives in the same database, so none is started and nobody is told.
			expect(check).toHaveBeenCalledOnce();
			expect(await waits()).toEqual([]);
			expect(told).not.toHaveBeenCalled();
			expect(afterFailure).not.toHaveBeenCalled();
			// Its claim stands, as after any check that throws.
			expect(await stored('w1')).toMatchObject({
				lastCheckedAt: NOW,
				lastCheckReason: null,
				checkStartedAt: NOW
			});

			// The gate is free: the next check asks once more, and holds the one behind it.
			const [, third] = await Promise.all([run('w2', deps), run('w3', deps)]);
			expect(third).toEqual(held);
			expect(check.mock.calls).toEqual([[dueOf('w1').canonicalUrl], [dueOf('w2').canonicalUrl]]);
			const wait = {
				shop: SHOP,
				pageUrl: dueOf('w2').canonicalUrl,
				startedAt: NOW,
				lastTryAt: null,
				notifiedAt: null
			};
			expect(await waits()).toEqual([wait]);
			expect(told.mock.calls).toEqual([[wait]]);
			expect(afterFailure).toHaveBeenCalledOnce();
		}
	);

	it('a queued check claims at its turn, not when it asked', async () => {
		await addWatchRow('w1');
		await addWatchRow('w2');
		let clock = NOW;
		const later = new Date(NOW.getTime() + 10 * MINUTE);
		const check = vi.fn<CheckDeps['check']>(async () => {
			clock = later;
			return ok();
		});
		const deps: CheckDeps = { check, now: () => clock, newId };

		// checkDue takes its turn as it is called; checkNow reads its watch first.
		await Promise.all([checkDue(h.db, dueOf('w1'), INTERVAL, deps), checkNow(h.db, 'w2', deps)]);

		expect(await points('w1')).toMatchObject([{ checkedAt: NOW }]);
		expect(await points('w2')).toMatchObject([{ checkedAt: later }]);
	});

	it('straight away: a blocked watch is due whatever its age, once', async () => {
		// As 0.2.3 left it: no wait was ever kept for it.
		await addWatchRow('blocked', { lastCheckedAt: ago(MINUTE), lastCheckReason: 'blocked' });
		await addWatchRow('failed', { lastCheckedAt: ago(MINUTE), lastCheckReason: 'fetch_failed' });
		await addWatchRow('fine', { lastCheckedAt: ago(MINUTE) });

		const due = await dueWatches(h.db, NOW, INTERVAL);
		expect(due).toEqual([dueOf('blocked')]);

		const deps: CheckDeps = { check: async () => ok(1500), now: () => NOW, newId };
		expect(await checkDue(h.db, due[0], INTERVAL, deps)).toEqual(ok(1500));
		expect(await dueWatches(h.db, NOW, INTERVAL)).toEqual([]);
	});

	it('one claim', async () => {
		await addWatchRow('w1', { lastCheckedAt: ago(MINUTE), lastCheckReason: 'blocked' });
		const check = vi.fn<CheckDeps['check']>(() => new Promise<CheckResult>(() => {}));
		const deps: CheckDeps = { check, now: () => NOW, newId };
		void checkDue(h.db, dueOf('w1'), INTERVAL, deps);
		await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());

		expect(await dueWatches(h.db, NOW, INTERVAL)).toEqual([]);
		// Another client has a gate of its own, so only the claim itself can refuse here.
		const other = createDb(h.url);
		try {
			expect(await checkDue(other, dueOf('w1'), INTERVAL, deps)).toBeNull();
		} finally {
			other.$client.close();
		}
		expect(check).toHaveBeenCalledOnce();
	});

	it('dev server keeps the interval', async () => {
		Reflect.deleteProperty(globalThis, BRIDGE_KEY);
		await addWatchRow('w1', { lastCheckedAt: ago(MINUTE), lastCheckReason: 'blocked' });
		await seedWait('w1');
		const check = vi.fn<CheckDeps['check']>(async () => ok());
		const deps: CheckDeps = { check, now: () => NOW, newId };

		expect(await dueWatches(h.db, NOW, INTERVAL)).toEqual([]);
		expect(await checkDue(h.db, dueOf('w1'), INTERVAL, deps)).toBeNull();
		// Nor does a row left behind hold or try anything there.
		expect(await waitingShops(h.db)).toEqual([]);
		expect(await tryWaiting(h.db, SHOP, deps)).toBe(false);
		expect(check).not.toHaveBeenCalled();
	});

	it('waitingShops: each shop once, also one with no watch', async () => {
		expect(await waitingShops(h.db)).toEqual([]);
		await addWatchRow('w1');
		await addWatchRow('w2');
		await addWatchRow('w3', { shop: 'other-shop' });
		await seedWait('w1');
		await seedWait('w1', { shop: 'unwatched-shop' });
		expect((await waitingShops(h.db)).sort()).toEqual([SHOP, 'unwatched-shop']);
	});

	it("the try goes to the wait's own watch, else to the oldest-checked one", async () => {
		await addWatchRow('fresh', { lastCheckedAt: ago(MINUTE) });
		await addWatchRow('older', { lastCheckedAt: ago(HOUR) });
		await addWatchRow('elsewhere', { shop: 'other-shop', lastCheckedAt: ago(9 * HOUR) });
		await seedWait('fresh');
		const check = vi.fn<CheckDeps['check']>(async () => captcha());
		const tryAt = (ms: number) =>
			tryWaiting(h.db, SHOP, { check, now: () => new Date(NOW.getTime() + ms), newId });

		await tryAt(0);
		await h.db.delete(watch).where(eq(watch.id, 'fresh'));
		await tryAt(PROBE_INTERVAL_MS);

		expect(check.mock.calls).toEqual([
			[dueOf('fresh').canonicalUrl, { mode: 'probe' }],
			[dueOf('older').canonicalUrl, { mode: 'probe' }]
		]);
	});

	it('with no wait left there is nothing to try', async () => {
		// Solved between the scheduler's look and the try.
		await addWatchRow('w1', { lastCheckedAt: ago(7 * HOUR) });
		const check = vi.fn<CheckDeps['check']>(async () => ok(1500, { captcha: 'gone' }));
		expect(await tryWaiting(h.db, SHOP, { check, now: () => NOW, newId })).toBe(false);
		expect(check).not.toHaveBeenCalled();
	});

	it('with no watch to try, the day is not used up', async () => {
		await seedWait('w1');
		const check = vi.fn<CheckDeps['check']>(async () => captcha());
		expect(await tryWaiting(h.db, SHOP, { check, now: () => NOW })).toBe(false);
		expect(check).not.toHaveBeenCalled();
		expect((await waits())[0].lastTryAt).toBeNull();
	});

	it.each<[string, CheckResult]>([
		['offline', failure('fetch_failed', 'browser page load failed', 'browser')],
		['a 503', failure('fetch_failed', 'product page returned HTTP 503', 'request')],
		['a robot check', captcha()],
		['the home page', failure('fetch_failed', 'redirected to a different page', 'landing')],
		// Only the mark is proof, never a result that merely looks fine.
		['an unmarked success', ok()]
	])('an offline try proves nothing, and is a quiet try: %s', async (_, result) => {
		await addWatchRow('w1', { lastCheckedAt: ago(HOUR), lastCheckReason: 'blocked' });
		await seedWait('w1', { notifiedAt: ago(5 * HOUR) });
		const [wait] = await waits();
		const before = await stored('w1');
		const checkSettled = vi.fn();
		const reportError = vi.fn();
		publishReportBridge({
			status: () => ({ available: true, answer: 'yes' }),
			setAnswer: async () => true,
			reportError,
			checkSettled,
			diagnostics: () => '{}'
		});
		const alert = vi.fn(async () => {});

		const cleared = await tryWaiting(h.db, SHOP, {
			check: async () => result,
			now: () => NOW,
			newId,
			afterSuccess: alert,
			afterFailure: alert
		});

		expect(cleared).toBe(false);
		// The try itself is stamped; the notified time and the rest stand.
		expect(await waits()).toEqual([{ ...wait, lastTryAt: NOW }]);
		expect(await stored('w1')).toEqual(before);
		expect(await failures('w1')).toEqual([]);
		expect(await points('w1')).toEqual([]);
		expect(alert).not.toHaveBeenCalled();
		expect(checkSettled).not.toHaveBeenCalled();
		expect(reportError).not.toHaveBeenCalled();
	});

	it.each<[string, CheckResult]>([
		['its own page', ok(1500, { captcha: 'gone' })],
		['redirected', { ...failure('fetch_failed', 'a different page', 'landing'), captcha: 'gone' }],
		['unavailable', { ...failure('unavailable', 'no offer', 'offer'), captcha: 'gone' }],
		['not found', { ...failure('not_found', 'HTTP 404', 'request'), captcha: 'gone' }]
	])('any product page is proof: %s', async (_, result) => {
		await addWatchRow('w1', { lastCheckedAt: ago(HOUR), lastCheckReason: 'blocked' });
		await seedWait('w1');
		const afterSuccess = vi.fn(async () => {});
		const afterFailure = vi.fn(async () => {});

		const cleared = await tryWaiting(h.db, SHOP, {
			check: async () => result,
			now: () => NOW,
			newId,
			afterSuccess,
			afterFailure
		});

		expect(cleared).toBe(true);
		expect(await waits()).toEqual([]);
		// Recorded and alerted as a normal check is.
		expect(await stored('w1')).toMatchObject({
			lastCheckedAt: NOW,
			lastCheckReason: result.ok ? null : result.reason,
			checkStartedAt: null
		});
		expect(await points('w1')).toHaveLength(result.ok ? 1 : 0);
		expect(await failures('w1')).toHaveLength(result.ok ? 0 : 1);
		expect(afterSuccess).toHaveBeenCalledTimes(result.ok ? 1 : 0);
		expect(afterFailure).toHaveBeenCalledTimes(result.ok ? 0 : 1);
	});

	it('a try that cannot be recorded still ends the wait', async () => {
		await addWatchRow('w1');
		await recordCheck(h.db, 'w1', ok(), ago(HOUR), () => 'taken');
		await seedWait('w1');
		await expect(
			tryWaiting(h.db, SHOP, {
				check: async () => ok(1500, { captcha: 'gone' }),
				now: () => NOW,
				newId: () => 'taken'
			})
		).rejects.toThrow();
		expect(await waits()).toEqual([]);
	});

	it('a crash does not repeat the try', async () => {
		await addWatchRow('w1', { lastCheckedAt: ago(HOUR) });
		await seedWait('w1');
		const check = vi.fn<CheckDeps['check']>(() => new Promise<CheckResult>(() => {}));
		void tryWaiting(h.db, SHOP, { check, now: () => NOW, newId });
		await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
		expect((await waits())[0].lastTryAt).toEqual(NOW);

		// The app dies here. The next launch has a client, and so a gate, of its own.
		const relaunched = createDb(h.url);
		try {
			expect(await settleUnfinishedChecks(relaunched, newId)).toBe(0);
			const again = (ms: number) =>
				tryWaiting(relaunched, SHOP, {
					check: async (...args) => {
						void check(...args);
						return captcha();
					},
					now: () => new Date(NOW.getTime() + ms)
				});
			expect(await again(PROBE_INTERVAL_MS - 1)).toBe(false);
			expect(check).toHaveBeenCalledOnce();
			await again(PROBE_INTERVAL_MS);
			expect(check).toHaveBeenCalledTimes(2);
		} finally {
			relaunched.$client.close();
		}
	});

	it('the wait cleared while a try runs is not opened again by it', async () => {
		await addWatchRow('w1');
		await seedWait('w1');
		const cleared = await tryWaiting(h.db, SHOP, {
			check: async () => {
				await captchaGate(h.db).clearWait(SHOP);
				return captcha();
			},
			now: () => NOW,
			newId
		});
		expect(cleared).toBe(false);
		expect(await waits()).toEqual([]);
	});
});

describe('unfinished checks', () => {
	const INTERVAL = 6 * HOUR;
	/** A check that never settles, as a page that hangs the app does. */
	const hung = () => vi.fn<CheckDeps['check']>(() => new Promise<CheckResult>(() => {}));
	/** What a quit or update does to a browser load in flight. */
	const aborted = () => new DOMException('The operation was aborted.', 'AbortError');

	/** A due watch whose scheduled check hangs, then the app restarts and settles. */
	async function hangThenRelaunch() {
		await addWatchRow('w1', { lastCheckedAt: ago(7 * HOUR) });
		const check = hung();
		void checkDue(h.db, dueOf('w1'), INTERVAL, { check, now: () => NOW, newId });
		await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
		// The process dies here: nothing after check() runs. Launch settles first.
		expect(await settleUnfinishedChecks(h.db, newId)).toBe(1);
		return check;
	}

	it('attempt first', async () => {
		await addWatchRow('due', { lastCheckedAt: ago(7 * HOUR) });
		await addWatchRow('manual', { lastCheckedAt: ago(HOUR) });
		const seen: Record<string, unknown> = {};
		const check = vi.fn<CheckDeps['check']>(async (url) => {
			const id = url.slice(url.lastIndexOf('/') + 1);
			const { lastCheckedAt, checkStartedAt } = await stored(id);
			seen[id] = { lastCheckedAt, checkStartedAt };
			return ok();
		});

		await checkDue(h.db, dueOf('due'), INTERVAL, { check, now: () => NOW, newId });
		await checkNow(h.db, 'manual', { check, now: () => NOW, newId });

		expect(check).toHaveBeenCalledTimes(2);
		expect(seen).toEqual({
			due: { lastCheckedAt: NOW, checkStartedAt: NOW },
			manual: { lastCheckedAt: NOW, checkStartedAt: NOW }
		});
	});

	it('a hung check is not fetched again at launch', async () => {
		const check = await hangThenRelaunch();

		expect(await dueWatches(h.db, NOW, INTERVAL)).toEqual([]);
		expect(check).toHaveBeenCalledOnce();
	});

	it('a hung check shows as failed', async () => {
		await hangThenRelaunch();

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
		expect(await stored('w1')).toMatchObject({
			pricePence: 2500,
			lastCheckedAt: NOW,
			lastCheckReason: 'fetch_failed',
			lastCheckMessage: UNFINISHED_MESSAGE,
			checkStartedAt: null
		});
		expect(await points('w1')).toEqual([]);
		// Settled once: a second launch finds nothing to settle.
		expect(await settleUnfinishedChecks(h.db, newId)).toBe(0);
		expect(await failures('w1')).toHaveLength(1);
	});

	it('a hung check says it did not finish', async () => {
		await hangThenRelaunch();

		// Written out: UNFINISHED_MESSAGE would follow its own change.
		expect((await failures('w1')).map((failure) => failure.message)).toEqual([
			'the check did not finish'
		]);
		expect(await stored('w1')).toMatchObject({ lastCheckMessage: 'the check did not finish' });
	});

	it('settling touches only unfinished watches', async () => {
		const startedAt = ago(HOUR);
		await addWatchRow('w1', { lastCheckedAt: startedAt, checkStartedAt: startedAt });
		await addWatchRow('w2');
		await recordCheck(h.db, 'w2', failure('blocked', 'captcha', 'wall'), ago(2 * HOUR), newId);
		const before = await stored('w2');

		expect(await settleUnfinishedChecks(h.db, newId)).toBe(1);

		expect(await failures('w1')).toMatchObject([{ checkedAt: startedAt, stage: null }]);
		expect(await stored('w2')).toEqual(before);
		expect(await failures('w2')).toHaveLength(1);
	});

	it('the scheduler skips a watch Check now holds', async () => {
		await addWatchRow('w1', { lastCheckedAt: ago(7 * HOUR) });
		const [listed] = await dueWatches(h.db, NOW, INTERVAL);
		expect(listed).toEqual(dueOf('w1'));
		let release!: (result: CheckResult) => void;
		const check = vi.fn<CheckDeps['check']>(
			() => new Promise<CheckResult>((resolve) => (release = resolve))
		);
		const manual = checkNow(h.db, 'w1', { check, now: () => NOW, newId });
		await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());

		// The pass reaches the watch it listed while Check now's fetch is in flight.
		expect(await checkDue(h.db, listed, INTERVAL, { check, now: () => NOW, newId })).toBeNull();
		expect(check).toHaveBeenCalledOnce();

		release(ok(1234));
		expect(await manual).toEqual({ kind: 'checked', result: ok(1234) });
		expect(await points('w1')).toHaveLength(1);
	});

	it('a scheduled claim holds off a second pass', async () => {
		await addWatchRow('w1', { lastCheckedAt: ago(7 * HOUR) });
		const check = hung();
		const deps: CheckDeps = { check, now: () => NOW, newId };
		void checkDue(h.db, dueOf('w1'), INTERVAL, deps);
		await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());

		expect(await checkDue(h.db, dueOf('w1'), INTERVAL, deps)).toBeNull();
		// A watch that is not due is never claimed, so no request either.
		await addWatchRow('fresh', { lastCheckedAt: ago(HOUR) });
		expect(await checkDue(h.db, dueOf('fresh'), INTERVAL, deps)).toBeNull();
		expect((await stored('fresh')).checkStartedAt).toBeNull();
		expect(check).toHaveBeenCalledOnce();
	});

	it('check now still checks', async () => {
		await addWatchRow('w1');
		const check = vi.fn<CheckDeps['check']>(async () => ok(1234));

		expect(await checkNow(h.db, 'w1', { check, now: () => NOW, newId })).toEqual({
			kind: 'checked',
			result: ok(1234)
		});
		expect(check).toHaveBeenCalledExactlyOnceWith('https://www.amazon.co.uk/dp/w1');
		expect(await stored('w1')).toMatchObject({
			pricePence: 1234,
			lastCheckedAt: NOW,
			checkStartedAt: null
		});
	});

	it('a scheduled check records at its claim and clears it', async () => {
		await addWatchRow('w1', { lastCheckedAt: ago(7 * HOUR) });
		await addWatchRow('w2', { lastCheckedAt: ago(7 * HOUR) });

		expect(
			await checkDue(h.db, dueOf('w1'), INTERVAL, {
				check: async () => ok(1500),
				now: () => NOW,
				newId
			})
		).toEqual(ok(1500));
		const blocked = failure('blocked', 'captcha', 'wall');
		expect(
			await checkDue(h.db, dueOf('w2'), INTERVAL, {
				check: async () => blocked,
				now: () => NOW,
				newId
			})
		).toEqual(blocked);

		expect(await stored('w1')).toMatchObject({
			pricePence: 1500,
			lastCheckedAt: NOW,
			checkStartedAt: null
		});
		expect(await points('w1')).toMatchObject([{ checkedAt: NOW }]);
		expect(await stored('w2')).toMatchObject({ lastCheckReason: 'blocked', checkStartedAt: null });
		expect(await failures('w2')).toMatchObject([{ checkedAt: NOW, stage: 'wall' }]);
	});

	it('success clears the attempt', async () => {
		const startedAt = ago(60_000);
		await addWatchRow('w1', { lastCheckedAt: startedAt, checkStartedAt: startedAt });
		await h.db
			.insert(pricePoint)
			.values({ id: 'taken', watchId: 'w1', pricePence: 2500, checkedAt: ago(HOUR) });

		// The point's insert fails after the watch's update, so the whole write rolls back.
		await expect(recordCheck(h.db, 'w1', ok(1799), NOW, () => 'taken')).rejects.toThrow();
		expect(await stored('w1')).toMatchObject({
			pricePence: 2500,
			lastCheckedAt: startedAt,
			checkStartedAt: startedAt
		});

		await recordCheck(h.db, 'w1', ok(1799), NOW, newId);
		expect(await stored('w1')).toMatchObject({
			pricePence: 1799,
			lastCheckedAt: NOW,
			checkStartedAt: null
		});
	});

	it('a failure clears the attempt', async () => {
		const startedAt = ago(60_000);
		await addWatchRow('w1', { lastCheckedAt: startedAt, checkStartedAt: startedAt });
		await h.db.insert(checkFailure).values({
			id: 'taken',
			watchId: 'w1',
			reason: 'blocked',
			message: 'captcha',
			checkedAt: ago(HOUR),
			stage: 'wall'
		});

		const blocked = failure('blocked', 'captcha', 'wall');
		await expect(recordCheck(h.db, 'w1', blocked, NOW, () => 'taken')).rejects.toThrow();
		expect(await stored('w1')).toMatchObject({
			lastCheckedAt: startedAt,
			checkStartedAt: startedAt
		});

		await recordCheck(h.db, 'w1', blocked, NOW, newId);
		expect(await stored('w1')).toMatchObject({ lastCheckedAt: NOW, checkStartedAt: null });
	});

	it('no partial price', async () => {
		await addWatchRow('due', { lastCheckedAt: ago(7 * HOUR) });
		await addWatchRow('manual');
		const check = vi.fn<CheckDeps['check']>(async () => {
			throw aborted();
		});
		const deps: CheckDeps = { check, now: () => NOW, newId };

		await expect(checkDue(h.db, dueOf('due'), INTERVAL, deps)).rejects.toThrow('aborted');
		await expect(checkNow(h.db, 'manual', deps)).rejects.toThrow('aborted');

		for (const id of ['due', 'manual']) {
			expect(await points(id), id).toEqual([]);
			expect(await stored(id), id).toMatchObject({ pricePence: 2500, checkStartedAt: NOW });
		}
		// The next launch ends each as a failed attempt, still with no price.
		expect(await settleUnfinishedChecks(h.db, newId)).toBe(2);
		for (const id of ['due', 'manual']) {
			expect(await points(id), id).toEqual([]);
			expect(await failures(id), id).toMatchObject([{ reason: 'fetch_failed', stage: null }]);
		}
		expect(await h.db.select().from(pricePoint)).toEqual([]);
	});

	it('a hung add leaves nothing', async () => {
		const registry = createShopRegistry([amazonAdapter]);
		const check = hung();
		void addWatch(
			h.db,
			{ url: 'https://www.amazon.co.uk/dp/B0ABC12345', target: '' },
			{ identify: (url) => registry.identify(url), check, now: () => NOW, newId }
		);
		await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());

		expect(await settleUnfinishedChecks(h.db, newId)).toBe(0);
		expect(await h.db.select().from(watch)).toEqual([]);
		expect(await h.db.select().from(checkFailure)).toEqual([]);
		expect(await h.db.select().from(pricePoint)).toEqual([]);
	});

	it('default id', async () => {
		await addWatchRow('w1', { lastCheckedAt: NOW, checkStartedAt: NOW });

		await settleUnfinishedChecks(h.db);

		const [row] = await failures('w1');
		expect(row.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	});
});

describe('all-or-nothing writes', () => {
	/** Every row the writes could touch, to compare before and after. */
	const snapshot = async () => ({
		watches: await h.db.select().from(watch),
		points: await h.db.select().from(pricePoint),
		failures: await h.db.select().from(checkFailure)
	});

	it("a check's writes are all or nothing", async () => {
		const startedAt = ago(60_000);
		await addWatchRow('w1', { lastCheckedAt: startedAt, checkStartedAt: startedAt });
		const cases: { result: CheckResult; writes: Write[] }[] = [
			{
				result: ok(1799),
				writes: [
					{ table: 'watch', op: 'UPDATE' },
					{ table: 'price_point', op: 'INSERT' }
				]
			},
			{
				result: failure('blocked', 'captcha', 'wall'),
				writes: [
					{ table: 'watch', op: 'UPDATE' },
					{ table: 'check_failure', op: 'INSERT' }
				]
			}
		];
		const before = await snapshot();

		// Whichever statement fails, first or last, nothing of the check lands: no
		// history row without the watch's fields and cleared claim, nor the reverse.
		for (const { result, writes } of cases) {
			for (const write of writes) {
				const label = `${result.ok ? 'success' : 'failure'}, ${write.op} ${write.table} refused`;
				await refuse(write);
				expect(await rejection(recordCheck(h.db, 'w1', result, NOW, newId)), label).toMatch(
					'refused write'
				);
				await allow();
				expect(await snapshot(), label).toEqual(before);
			}
		}

		// The triggers are gone, so the same writes land, claim cleared.
		await recordCheck(h.db, 'w1', failure('blocked', 'captcha', 'wall'), NOW, newId);
		await recordCheck(h.db, 'w1', ok(1799), NOW, newId);
		expect(await stored('w1')).toMatchObject({ pricePence: 1799, checkStartedAt: null });
		expect(await points('w1')).toHaveLength(1);
		expect(await failures('w1')).toHaveLength(1);
	});

	it('settling is all or nothing', async () => {
		for (const [id, startedAt] of [
			['w1', ago(HOUR)],
			['w2', ago(2 * HOUR)]
		] as const) {
			await addWatchRow(id, { lastCheckedAt: startedAt, checkStartedAt: startedAt });
		}
		const before = await snapshot();

		// Refused for every watch, or only for the second one settled: either way
		// no watch gets its failure row without its cleared claim, or the reverse.
		const refusals: [Write, string | undefined][] = [
			[{ table: 'watch', op: 'UPDATE' }, undefined],
			[{ table: 'check_failure', op: 'INSERT' }, undefined],
			[{ table: 'watch', op: 'UPDATE' }, "NEW.id = 'w2'"],
			[{ table: 'check_failure', op: 'INSERT' }, "NEW.watch_id = 'w2'"],
			[{ table: 'watch', op: 'UPDATE' }, "NEW.id = 'w1'"],
			[{ table: 'check_failure', op: 'INSERT' }, "NEW.watch_id = 'w1'"]
		];
		for (const [write, when] of refusals) {
			const label = `${write.op} ${write.table} refused${when === undefined ? '' : ` when ${when}`}`;
			await refuse(write, when);
			expect(await rejection(settleUnfinishedChecks(h.db, newId)), label).toMatch('refused write');
			await allow();
			expect(await snapshot(), label).toEqual(before);
		}

		expect(await settleUnfinishedChecks(h.db, newId)).toBe(2);
		for (const id of ['w1', 'w2']) {
			expect(await stored(id), id).toMatchObject({
				lastCheckReason: 'fetch_failed',
				checkStartedAt: null
			});
			expect(await failures(id), id).toMatchObject([{ reason: 'fetch_failed', stage: null }]);
		}
	});

	// libsql 0.17 gives each interactive transaction a native connection of its
	// own and never closes it, out of reach of client.close(). Counting open file
	// handles is platform-specific; the client's public transaction() is not, and
	// no check, failure or settling may call it.
	it('checks never open a connection the client cannot close', async () => {
		const opened = vi.spyOn(h.db.$client, 'transaction');
		await addWatchRow('due', { lastCheckedAt: ago(7 * HOUR) });
		await addWatchRow('manual');
		await addWatchRow('hung', { lastCheckedAt: ago(HOUR), checkStartedAt: ago(HOUR) });

		await checkDue(h.db, dueOf('due'), 6 * HOUR, {
			check: async () => ok(),
			now: () => NOW,
			newId
		});
		await checkNow(h.db, 'manual', {
			check: async () => failure('blocked', 'captcha', 'wall'),
			now: () => NOW,
			newId
		});
		expect(await settleUnfinishedChecks(h.db, newId)).toBe(1);

		expect(await points('due')).toHaveLength(1);
		expect(await failures('manual')).toHaveLength(1);
		expect(opened).not.toHaveBeenCalled();
	});
});

describe('reports', () => {
	const REPORTS_KEY = Symbol.for('price-check.reports');
	/** Planted where a report must never look: the watch's title, URL and image, and the failure's message. */
	const MARKER = 'MARKER-7f3a';
	const marked = {
		title: `${MARKER} title`,
		imageUrl: `https://img.example/${MARKER}.jpg`
	};

	afterEach(() => {
		delete (globalThis as { [REPORTS_KEY]?: unknown })[REPORTS_KEY];
	});

	/** Publishes a fake bridge, as main does before it loads the server. */
	function publishFake(checkSettled: ReportBridge['checkSettled'] = () => {}) {
		const bridge = {
			status: vi.fn(() => ({ available: true, answer: 'yes' as const })),
			setAnswer: vi.fn(async () => true),
			reportError: vi.fn(),
			checkSettled: vi.fn(checkSettled),
			diagnostics: vi.fn(() => '{}')
		} satisfies ReportBridge;
		publishReportBridge(bridge);
		return bridge;
	}

	/** A watch whose title, URL and image all carry the marker. */
	async function addMarkedRow(id: string, fields: Partial<typeof watch.$inferInsert> = {}) {
		await addWatchRow(id, {
			...marked,
			canonicalUrl: `https://www.amazon.co.uk/dp/${id}?${MARKER}`,
			...fields
		});
	}

	it('a scheduled check reports the watch, kind and stage once', async () => {
		const reasons = Object.keys(STAGES) as FailureReason[];
		for (const reason of reasons) await addMarkedRow(reason);
		const bridge = publishFake();

		for (const due of await dueWatches(h.db, NOW, 6 * HOUR)) {
			const reason = due.id as FailureReason;
			await checkWatch(h.db, due, {
				check: async () => failure(reason, `${MARKER} ${reason}`, STAGES[reason]),
				now: () => NOW,
				newId
			});
		}

		// Every kind reaches the bridge: dropping the four unreported ones is main's job.
		expect(bridge.checkSettled.mock.calls).toEqual(
			[...reasons].sort().map((reason) => [
				{
					ok: false,
					watchId: reason,
					shop: 'amazon-uk',
					productId: productIdOf(reason),
					reason,
					stage: STAGES[reason]
				}
			])
		);
		expect(JSON.stringify(bridge.checkSettled.mock.calls)).not.toContain(MARKER);
		expect(bridge.reportError).not.toHaveBeenCalled();
	});

	it('check now reports the watch, kind and stage once', async () => {
		await addMarkedRow('w1', { shop: 'other-shop', productId: 'B0OWNPID01' });
		const bridge = publishFake();

		await checkNow(h.db, 'w1', {
			check: async () => failure('parse_failed', `${MARKER} no price`, 'adapter'),
			now: () => NOW,
			newId
		});

		// The watch's own shop and id, and the stage the check gave, not the kind's usual one.
		expect(bridge.checkSettled.mock.calls).toEqual([
			[
				{
					ok: false,
					watchId: 'w1',
					shop: 'other-shop',
					productId: 'B0OWNPID01',
					reason: 'parse_failed',
					stage: 'adapter'
				}
			]
		]);
		expect(JSON.stringify(bridge.checkSettled.mock.calls)).not.toContain(MARKER);

		// A refusal is no check, and reports nothing.
		await checkNow(h.db, 'w1', { check: async () => ok(), now: () => NOW, newId });
		expect(bridge.checkSettled).toHaveBeenCalledOnce();
	});

	it('a success arrives as ok with the watch id only', async () => {
		await addMarkedRow('w1');
		await addMarkedRow('w2');
		const bridge = publishFake();
		const fresh = ok(1500, {
			title: `${MARKER} fresh`,
			imageUrl: `https://img.example/${MARKER}-fresh.jpg`,
			canonicalUrl: `https://www.amazon.co.uk/dp/B0ABC12345?${MARKER}`
		});

		await checkWatch(h.db, dueOf('w1'), { check: async () => fresh, now: () => NOW, newId });
		await checkNow(h.db, 'w2', { check: async () => fresh, now: () => NOW, newId });

		expect(bridge.checkSettled.mock.calls).toEqual([
			[{ ok: true, watchId: 'w1' }],
			[{ ok: true, watchId: 'w2' }]
		]);
		expect(JSON.stringify(bridge.checkSettled.mock.calls)).not.toContain(MARKER);
	});

	it('what became of a captcha is passed on, and nothing else of it', async () => {
		await addMarkedRow('w1');
		await addMarkedRow('w2');
		const bridge = publishFake();
		const lost = failure('unavailable', `${MARKER} gone`, 'offer');

		await checkNow(h.db, 'w1', {
			check: async () => ok(1500, { captcha: 'solved' }),
			now: () => NOW,
			newId
		});
		await checkNow(h.db, 'w2', {
			check: async () => ({ ...lost, captcha: 'solved' }),
			now: () => NOW,
			newId
		});

		expect(bridge.checkSettled.mock.calls).toStrictEqual([
			[{ ok: true, watchId: 'w1', captcha: 'solved' }],
			[
				{
					ok: false,
					watchId: 'w2',
					shop: 'amazon-uk',
					productId: productIdOf('w2'),
					reason: 'unavailable',
					stage: 'offer',
					captcha: 'solved'
				}
			]
		]);
	});

	it('reported once the check is on record, before the alert hooks', async () => {
		await addWatchRow('w1');
		await addWatchRow('w2');
		const order: string[] = [];
		publishFake(() => order.push('report'));
		const hooks = {
			afterSuccess: async () => void order.push('after success'),
			afterFailure: async () => void order.push('after failure')
		};
		const check = vi.fn<CheckDeps['check']>(async () => {
			order.push('check');
			return failure('blocked', 'captcha', 'wall');
		});

		await checkWatch(h.db, dueOf('w1'), { check, ...hooks, now: () => NOW, newId });
		check.mockImplementationOnce(async () => {
			order.push('check');
			return ok();
		});
		await checkWatch(h.db, dueOf('w2'), { check, ...hooks, now: () => NOW, newId });

		expect(order).toEqual(['check', 'report', 'after failure', 'check', 'report', 'after success']);

		// A check whose recording fails (p1 is already the first failure's id) reports nothing.
		const reported = order.length;
		await expect(
			checkWatch(h.db, dueOf('w1'), { check, ...hooks, now: () => NOW, newId: () => 'p1' })
		).rejects.toThrow();
		expect(order.slice(reported)).toEqual(['check']);
	});

	it('settling sends nothing', async () => {
		const bridge = publishFake();
		// An alert would leave through fetch (ntfy): stubbed, so nothing can go out.
		const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
		vi.stubGlobal('fetch', fetch);
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await addMarkedRow('w1', { lastCheckedAt: ago(HOUR), checkStartedAt: ago(HOUR) });

			expect(await settleUnfinishedChecks(h.db, newId)).toBe(1);

			expect(await failures('w1')).toHaveLength(1);
			// Not a new failure for reports, nor an alert: no one saw that check's outcome.
			expect(bridge.checkSettled).not.toHaveBeenCalled();
			expect(bridge.reportError).not.toHaveBeenCalled();
			expect(fetch).not.toHaveBeenCalled();
			expect(consoleError).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
			vi.unstubAllGlobals();
		}
	});

	it('a broken bridge changes nothing about the check', async () => {
		const bridges: [string, ReportBridge['checkSettled']][] = [
			[
				'throws',
				() => {
					throw new Error(`bridge broke ${MARKER}`);
				}
			],
			['rejects', () => Promise.reject(new Error('bridge broke'))],
			['never settles', () => new Promise(() => {})]
		];
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			for (const [i, [name, checkSettled]] of bridges.entries()) {
				const bridge = publishFake(checkSettled);
				// Short ids: addWatchRow's product id is the id's first eight characters.
				const passing = `b${i}ok`;
				const failing = `b${i}no`;
				await addWatchRow(passing);
				await addWatchRow(failing);
				const afterSuccess = vi.fn(async () => {});
				const afterFailure = vi.fn(async () => {});
				const blocked = failure('blocked', 'captcha', 'wall');
				const deps = (result: CheckResult): CheckDeps => ({
					check: async () => result,
					afterSuccess,
					afterFailure,
					now: () => NOW,
					newId
				});

				expect(await checkWatch(h.db, dueOf(passing), deps(ok(1500))), name).toEqual(ok(1500));
				expect(await checkNow(h.db, failing, deps(blocked)), name).toEqual({
					kind: 'checked',
					result: blocked
				});

				expect(bridge.checkSettled, name).toHaveBeenCalledTimes(2);
				expect(await stored(passing), name).toMatchObject({
					pricePence: 1500,
					lastCheckedAt: NOW,
					lastCheckReason: null
				});
				expect(await points(passing), name).toMatchObject([{ pricePence: 1500 }]);
				expect(await stored(failing), name).toMatchObject({
					pricePence: 2500,
					lastCheckedAt: NOW,
					lastCheckReason: 'blocked',
					lastCheckMessage: 'captcha'
				});
				expect(await failures(failing), name).toMatchObject([
					{ reason: 'blocked', message: 'captcha', stage: 'wall' }
				]);
				expect(afterSuccess, name).toHaveBeenCalledExactlyOnceWith(passing);
				expect(afterFailure, name).toHaveBeenCalledExactlyOnceWith(failing, blocked);
			}
			// Nor does it log: a broken bridge would add a line per check.
			expect(consoleError).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
		}
	});
});

describe('priceHistory', () => {
	it('history', async () => {
		await addWatchRow('w1');
		await addWatchRow('w2');
		await h.db.insert(pricePoint).values([
			{ id: 'a', watchId: 'w1', pricePence: 100, checkedAt: ago(3 * HOUR) },
			{ id: 'b', watchId: 'w1', pricePence: 300, checkedAt: ago(1 * HOUR) },
			{ id: 'c', watchId: 'w1', pricePence: 200, checkedAt: ago(2 * HOUR) },
			{ id: 'd', watchId: 'w2', pricePence: 999, checkedAt: ago(1 * HOUR) }
		]);

		expect(await priceHistory(h.db, 'w1')).toEqual([
			{ pricePence: 300, checkedAt: ago(1 * HOUR) },
			{ pricePence: 200, checkedAt: ago(2 * HOUR) },
			{ pricePence: 100, checkedAt: ago(3 * HOUR) }
		]);
		expect(await priceHistory(h.db, 'w2')).toEqual([{ pricePence: 999, checkedAt: ago(1 * HOUR) }]);
		expect(await priceHistory(h.db, 'missing')).toEqual([]);
	});
});

describe('failureHistory', () => {
	it('failure history', async () => {
		await addWatchRow('w1');
		await addWatchRow('w2');
		const row = (
			id: string,
			watchId: string,
			reason: string,
			checkedAt: Date,
			message: string | null
		) => ({ id, watchId, reason, message, checkedAt });
		await h.db
			.insert(checkFailure)
			.values([
				row('a', 'w1', 'blocked', ago(3 * HOUR), 'captcha'),
				row('b', 'w1', 'unavailable', ago(1 * HOUR), null),
				row('c', 'w1', 'parse_failed', ago(2 * HOUR), 'no price'),
				row('d', 'w1', 'fetch_failed', ago(2 * HOUR), 'timed out'),
				row('e', 'w2', 'blocked', ago(1 * HOUR), 'other watch')
			]);

		expect(await failureHistory(h.db, 'w1')).toEqual([
			{ reason: 'unavailable', message: null, checkedAt: ago(1 * HOUR) },
			// One millisecond, two failures: the order is still the same on every read.
			{ reason: 'fetch_failed', message: 'timed out', checkedAt: ago(2 * HOUR) },
			{ reason: 'parse_failed', message: 'no price', checkedAt: ago(2 * HOUR) },
			{ reason: 'blocked', message: 'captcha', checkedAt: ago(3 * HOUR) }
		]);
		expect(await failureHistory(h.db, 'w2')).toEqual([
			{ reason: 'blocked', message: 'other watch', checkedAt: ago(1 * HOUR) }
		]);
		expect(await failureHistory(h.db, 'missing')).toEqual([]);
	});

	it('failures from before stages still list', async () => {
		await addWatchRow('w1');
		const row = (
			id: string,
			checkedAt: Date,
			message: string | null,
			stage: AdapterStage | null
		) => ({ id, watchId: 'w1', reason: 'blocked', message, checkedAt, stage });
		// Rows without a stage before, between and at the same time as rows with one.
		await h.db
			.insert(checkFailure)
			.values([
				row('a', ago(4 * HOUR), 'oldest', null),
				row('b', ago(2 * HOUR), 'same time, staged', 'wall'),
				row('c', ago(2 * HOUR), null, null),
				row('d', ago(3 * HOUR), 'staged', 'landing'),
				row('e', ago(1 * HOUR), 'newest', null)
			]);

		// Strict: a listed failure has these three keys and no stage, not even undefined.
		expect(await failureHistory(h.db, 'w1')).toStrictEqual([
			{ reason: 'blocked', message: 'newest', checkedAt: ago(1 * HOUR) },
			{ reason: 'blocked', message: null, checkedAt: ago(2 * HOUR) },
			{ reason: 'blocked', message: 'same time, staged', checkedAt: ago(2 * HOUR) },
			{ reason: 'blocked', message: 'staged', checkedAt: ago(3 * HOUR) },
			{ reason: 'blocked', message: 'oldest', checkedAt: ago(4 * HOUR) }
		]);
	});
});

// The stage column is nullable, so the type checker accepts an insert that leaves
// it out. This scan does not: every insert(checkFailure) in the server's sources
// must name the stage in its values. One insert is let through with a literal
// null, and only that one: settling a check that never finished, which has no stage.
describe('check_failure inserts', () => {
	/** The one function whose insert may write `stage: null`, a check with no stage. */
	const NULL_STAGE_FUNCTION = 'settleUnfinishedChecks';

	// Stryker disable all: import.meta.glob needs literal args for Vite's static transform
	const sources = import.meta.glob<string>(
		['/src/lib/server/**/*.{ts,js}', '!**/*.{spec,test,e2e}.{ts,js}'],
		{ query: '?raw', import: 'default', eager: true }
	);
	// Stryker restore all

	/**
	 * Whether every row these values can hold names a stage; unreadable values do
	 * not. A literal null counts only when nullAllowed (the one exception above).
	 */
	function namesStage(values: ts.Expression | undefined, nullAllowed = false): boolean {
		const inner = (v: ts.Expression | undefined) => namesStage(v, nullAllowed);
		if (values === undefined) return false;
		if (ts.isParenthesizedExpression(values)) return inner(values.expression);
		if (ts.isArrayLiteralExpression(values)) return values.elements.every((v) => inner(v));
		if (ts.isConditionalExpression(values)) {
			// Stryker's sandbox holds instrumented sources: mutated ? {} : (covered, { ... }).
			const instrumented = values.condition.getText().startsWith('stryMutAct_');
			return (instrumented || inner(values.whenTrue)) && inner(values.whenFalse);
		}
		if (ts.isBinaryExpression(values) && values.operatorToken.kind === ts.SyntaxKind.CommaToken) {
			return inner(values.right);
		}
		if (!ts.isObjectLiteralExpression(values)) return false;
		return values.properties.some((p) => {
			if (p.name?.getText() !== 'stage') return false;
			if (ts.isPropertyAssignment(p)) {
				const value = p.initializer.getText();
				if (value === 'null') return nullAllowed;
				return value !== 'undefined';
			}
			return ts.isShorthandPropertyAssignment(p);
		});
	}

	/** The name of the nearest function declaration around a node, if any. */
	function enclosingFunction(node: ts.Node): string | undefined {
		for (let at = node.parent; at !== undefined; at = at.parent) {
			if (ts.isFunctionDeclaration(at)) return at.name?.text;
		}
		return undefined;
	}

	/** Every insert(checkFailure) in a source, in order: does it name the stage? */
	function failureInserts(source: string): boolean[] {
		const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
		const tables = new Set(['checkFailure']);
		const found: boolean[] = [];
		const visit = (node: ts.Node): void => {
			// import { checkFailure as other }
			if (ts.isImportSpecifier(node) && node.propertyName?.text === 'checkFailure') {
				tables.add(node.name.text);
			}
			if (
				ts.isCallExpression(node) &&
				ts.isPropertyAccessExpression(node.expression) &&
				node.expression.name.text === 'insert' &&
				node.arguments.length > 0
			) {
				const table = node.arguments[0];
				// checkFailure, or schema.checkFailure
				const name = ts.isPropertyAccessExpression(table) ? table.name.text : table.getText();
				if (tables.has(name)) {
					const values = node.parent;
					const call = values.parent;
					found.push(
						ts.isPropertyAccessExpression(values) &&
							values.name.text === 'values' &&
							ts.isCallExpression(call) &&
							namesStage(call.arguments[0], enclosingFunction(node) === NULL_STAGE_FUNCTION)
					);
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(file);
		return found;
	}

	it('the scan tells an insert with a stage from one without', () => {
		for (const staged of [
			'db.insert(checkFailure).values({ id, stage: result.stage });',
			'await tx\n\t.insert(checkFailure)\n\t.values({ ...first, stage });',
			'db.insert(schema.checkFailure).values([{ id, stage }, { id, stage: s }]);',
			'db.insert(checkFailure).values(a ? { stage } : { id, stage });',
			'db.insert(checkFailure).values(stryMutAct_9fa48("1") ? {} : (stryCov_9fa48("1"), { stage }));'
		]) {
			expect(failureInserts(staged), staged).toEqual([true]);
		}
		for (const stageless of [
			'db.insert(checkFailure).values({ id, reason: result.reason });',
			'db.insert(checkFailure).values({ id, stage: null });',
			'db.insert(checkFailure).values({ id, stage: undefined });',
			'db.insert(checkFailure).values({ id /* stage: result.stage */ });',
			'db.insert(checkFailure).values({ id, message: "stage: wall" });',
			'db.insert(checkFailure).values([{ id, stage }, { id }]);',
			'db.insert(checkFailure).values(a ? { id } : { id, stage });',
			'db.insert(checkFailure).values(row);',
			'db.insert(checkFailure).select(rows);',
			'db.insert(schema.checkFailure).values({ id });',
			"import { checkFailure as f } from './schema.ts';\ndb.insert(f).values({ id });"
		]) {
			expect(failureInserts(stageless), stageless).toEqual([false]);
		}
		expect(failureInserts('db.insert(pricePoint).values({ id });')).toEqual([]);
		expect(failureInserts('// db.insert(checkFailure).values({ id })')).toEqual([]);
	});

	it('only settling may write a null stage', () => {
		const insert = (values: string) => `await tx.insert(checkFailure).values(${values});`;
		const inside = (name: string, body: string) =>
			`async function ${name}(db) {\n\tawait db.transaction(async (tx) => {\n\t\t${body}\n\t});\n}`;

		// The exception: a literal null inside settleUnfinishedChecks, even in a callback.
		expect(failureInserts(inside(NULL_STAGE_FUNCTION, insert('{ id, stage: null }')))).toEqual([
			true
		]);
		// It covers a literal null only: a missing or undefined stage there is still caught.
		for (const values of ['{ id }', '{ id, stage: undefined }', '[{ id, stage: null }, { id }]']) {
			expect(failureInserts(inside(NULL_STAGE_FUNCTION, insert(values))), values).toEqual([false]);
		}
		// A second, unmarked null in the same source is still caught, as is one at top level
		// or in a function named like it.
		const source = [
			inside(NULL_STAGE_FUNCTION, insert('{ id, stage: null }')),
			inside('recordCheck', insert('{ id, stage: null }')),
			insert('{ id, stage: null }'),
			inside(`${NULL_STAGE_FUNCTION}Again`, insert('{ id, stage: null }'))
		].join('\n');
		expect(failureInserts(source)).toEqual([true, false, false, false]);
	});

	it('every insert names the stage', () => {
		const inserts = Object.entries(sources).flatMap(([path, source]) =>
			failureInserts(source).map((staged) => ({ path, staged }))
		);

		// The two known places are seen, so the scan reads real sources.
		const paths = inserts.map(({ path }) => path);
		expect(paths).toContain('/src/lib/server/checks.ts');
		expect(paths).toContain('/src/lib/server/watches.ts');
		// The null-stage exception is not dead: settling still writes its literal null.
		expect(sources['/src/lib/server/checks.ts']).toMatch(
			new RegExp(`function ${NULL_STAGE_FUNCTION}\\b[\\s\\S]*stage: null`)
		);
		expect(paths.filter((path) => /\.spec\.ts$/.test(path))).toEqual([]);
		expect(inserts.filter(({ staged }) => !staged)).toEqual([]);
	});
});

// libsql 0.17 leaks a native connection per interactive transaction (see
// recordCheck), so the server writes with db.batch only. This scan keeps it so:
// no transaction() call anywhere in the server's sources.
describe('no interactive transactions', () => {
	// Stryker disable all: import.meta.glob needs literal args for Vite's static transform
	const sources = import.meta.glob<string>(
		['/src/lib/server/**/*.{ts,js}', '!**/*.{spec,test,e2e}.{ts,js}'],
		{ query: '?raw', import: 'default', eager: true }
	);
	// Stryker restore all

	/** How many calls of a method named transaction the source makes; comments and strings are not calls. */
	function transactionCalls(source: string): number {
		const file = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true);
		let calls = 0;
		const visit = (node: ts.Node) => {
			if (ts.isCallExpression(node)) {
				const callee = node.expression;
				if (
					(ts.isPropertyAccessExpression(callee) && callee.name.text === 'transaction') ||
					(ts.isElementAccessExpression(callee) &&
						ts.isStringLiteralLike(callee.argumentExpression) &&
						callee.argumentExpression.text === 'transaction')
				) {
					calls++;
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(file);
		return calls;
	}

	it('the scan sees a transaction call however it is written', () => {
		for (const call of [
			'await db.transaction(async (tx) => {});',
			'return db\n\t.transaction(async (tx) => tx.select());',
			'await this.db.transaction(fn, { behavior: "immediate" });',
			"await db['transaction'](fn);",
			'await db.$client.transaction("write");',
			'const x = a ? db.transaction(fn) : null;'
		]) {
			expect(transactionCalls(call), call).toBe(1);
		}
		for (const notCall of [
			'// never db.transaction(fn): it leaks a connection',
			'const why = "db.transaction( leaks";',
			'await db.batch([a, b]);',
			'const transaction = 1;'
		]) {
			expect(transactionCalls(notCall), notCall).toBe(0);
		}
	});

	it('the server never calls transaction()', () => {
		// The scan reads real sources: checks.ts is there.
		expect(Object.keys(sources)).toContain('/src/lib/server/checks.ts');
		expect(Object.keys(sources).filter((path) => /\.(spec|test|e2e)\.(ts|js)$/.test(path))).toEqual(
			[]
		);
		const calls = Object.entries(sources)
			.map(([path, source]) => ({ path, calls: transactionCalls(source) }))
			.filter(({ calls }) => calls > 0);
		expect(calls).toEqual([]);
	});
});

describe('checkIntervalFromEnv', () => {
	it('interval', () => {
		expect(checkIntervalFromEnv({})).toBe(6 * HOUR);
		expect(checkIntervalFromEnv({ CHECK_INTERVAL_HOURS: '  ' })).toBe(6 * HOUR);
		expect(checkIntervalFromEnv({ CHECK_INTERVAL_HOURS: '1' })).toBe(1 * HOUR);
		expect(checkIntervalFromEnv({ CHECK_INTERVAL_HOURS: ' 24 ' })).toBe(24 * HOUR);
		expect(checkIntervalFromEnv({ CHECK_INTERVAL_HOURS: '168' })).toBe(168 * HOUR);
		for (const bad of ['0', '169', '-1', '1.5', 'abc', '6h', '1e2']) {
			expect(() => checkIntervalFromEnv({ CHECK_INTERVAL_HOURS: bad }), bad).toThrow(
				`CHECK_INTERVAL_HOURS must be a whole number of hours from 1 to 168, got "${bad}"`
			);
		}
	});
});
