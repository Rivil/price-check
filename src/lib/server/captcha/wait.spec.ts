import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishBrowserBridge, publishBrowserOff } from '../browser-bridge.ts';
import { captchaWait } from '../db/captcha-wait.schema.ts';
import { createDb } from '../db/client.ts';
import { checkFailure, pricePoint, watch } from '../db/schema.ts';
import { startScheduler, type StartOptions } from '../scheduler.ts';
import { failure, type CheckFailure, type CheckResult } from '../shops/types.ts';
import { createTestDb, type TestDb } from '../testing/test-db.ts';
import { PROBE_INTERVAL_MS, captchaGate, isHeld, type CaptchaWait } from './wait.ts';

const BRIDGE_KEY = Symbol.for('price-check.browser');
const OFF_KEY = Symbol.for('price-check.browser-off');
const SHOP = 'amazon-uk';
const PAGE = 'https://www.amazon.co.uk/dp/B0TESTAAAA';
const NOW = new Date('2026-12-23T12:00:00.000Z');
const HELD = { held: true };
const after = (ms: number) => new Date(NOW.getTime() + ms);
const at = (date: Date) => () => date;
const page = () => PAGE;

const blocked = (): CheckResult => failure('blocked', 'Amazon showed a robot check', 'captcha');
const success = (): CheckResult => ({
	ok: true,
	shop: SHOP,
	productId: 'B0TESTAAAA',
	canonicalUrl: PAGE,
	title: 'A kettle',
	pricePence: 1999,
	imageUrl: null
});

/** A promise with its resolver, to hold a fake check part-way. */
function held<T>() {
	let release!: (value: T) => void;
	const promise = new Promise<T>((resolve) => (release = resolve));
	return { promise, release };
}

/** Long enough for anything not held back to have run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

let h: TestDb;

beforeEach(async () => {
	h = await createTestDb();
	publishBrowserBridge({ load: () => Promise.reject(new Error('no page is loaded here')) });
});

afterEach(() => {
	Reflect.deleteProperty(globalThis, BRIDGE_KEY);
	Reflect.deleteProperty(globalThis, OFF_KEY);
	vi.restoreAllMocks();
	h.dispose();
});

const rows = () => h.db.select().from(captchaWait);
const seed = (extra: Partial<CaptchaWait> = {}) =>
	h.db.insert(captchaWait).values({ shop: SHOP, pageUrl: PAGE, startedAt: NOW, ...extra });

/** Makes the next insert fail, or finish late; later ones are real. */
function nextInsert(run: (insert: () => Promise<unknown>) => Promise<unknown>) {
	const real = h.db.insert.bind(h.db);
	vi.spyOn(h.db, 'insert').mockImplementationOnce(((table: typeof captchaWait) => ({
		values: (row: CaptchaWait) => ({
			onConflictDoNothing: () => run(async () => real(table).values(row).onConflictDoNothing())
		})
	})) as never);
}

describe('run', () => {
	it.each(['at once', 'late'])(
		'a queued check does not reach Amazon (the row is written %s)',
		async (when) => {
			if (when === 'late') {
				nextInsert(async (insert) => {
					await settle();
					return insert();
				});
			}
			const gate = captchaGate(h.db);
			const second = vi.fn(async () => success());
			const results = await Promise.all([
				gate.run(SHOP, page, async () => blocked(), at(NOW)),
				gate.run(SHOP, page, second)
			]);
			expect(results).toEqual([blocked(), HELD]);
			expect(isHeld(results[0])).toBe(false);
			expect(isHeld(results[1])).toBe(true);
			expect(second).not.toHaveBeenCalled();
			expect(await rows()).toEqual([
				{ shop: SHOP, pageUrl: PAGE, startedAt: NOW, lastTryAt: null, notifiedAt: null }
			]);
		}
	);

	it('whole checks run one at a time, in the order they asked', async () => {
		const log: string[] = [];
		const first = held<CheckResult>();
		const gate = captchaGate(h.db);
		const one = gate.run(SHOP, page, () => {
			log.push('one starts');
			return first.promise.finally(() => log.push('one ends'));
		});
		const two = captchaGate(h.db).run(SHOP, page, async () => {
			log.push('two starts');
			return null;
		});
		await settle();
		expect(log).toEqual(['one starts']);
		first.release(success());
		expect(await one).toEqual(success());
		expect(await two).toBeNull();
		expect(log).toEqual(['one starts', 'one ends', 'two starts']);
	});

	it('another shop is neither queued nor held', async () => {
		await seed();
		const slow = held<CheckResult>();
		const gate = captchaGate(h.db);
		const other = gate.run('shop-b', page, () => slow.promise);
		expect(await gate.run('shop-c', page, async () => success())).toEqual(success());
		slow.release(success());
		expect(await other).toEqual(success());
	});

	it.each<[string, CheckResult]>([
		['a success', success()],
		['another failure', failure('fetch_failed', 'no answer', 'request')]
	])('%s starts no wait', async (_, result) => {
		const gate = captchaGate(h.db);
		const listener = vi.fn();
		gate.onWait(listener);
		expect(await gate.run(SHOP, page, async () => result)).toEqual(result);
		expect(await rows()).toEqual([]);
		expect(listener).not.toHaveBeenCalled();
	});

	it('an unsaved wait still holds', async () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		nextInsert(() => Promise.reject(new Error(`disk full at ${PAGE}`)));
		const gate = captchaGate(h.db);
		const listener = vi.fn();
		gate.onWait(listener);
		expect(await gate.run(SHOP, page, async () => blocked(), at(NOW))).toEqual(blocked());
		expect(await rows()).toEqual([]);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(await gate.readWait(SHOP)).toMatchObject({ pageUrl: PAGE, startedAt: NOW });
		await gate.markNotified(SHOP, after(1));

		const next = vi.fn(async () => success());
		expect(await gate.run(SHOP, page, next)).toEqual(HELD);
		expect(next).not.toHaveBeenCalled();
		expect(await rows()).toEqual([
			{ shop: SHOP, pageUrl: PAGE, startedAt: NOW, lastTryAt: null, notifiedAt: after(1) }
		]);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(logged).toHaveBeenCalledTimes(1);
		expect(String(logged.mock.calls[0])).not.toContain(PAGE);
	});

	it('an unsaved wait that is cleared is not written back', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		nextInsert(() => Promise.reject(new Error('disk full')));
		const gate = captchaGate(h.db);
		await gate.run(SHOP, page, async () => blocked());
		await gate.clearWait(SHOP);
		expect(await gate.run(SHOP, page, async () => success())).toEqual(success());
		expect(await rows()).toEqual([]);
	});

	it('a crash does not wedge the lane', async () => {
		const gate = captchaGate(h.db);
		const crash = gate.run(SHOP, page, () => Promise.reject(new Error('boom')));
		const next = gate.run(SHOP, page, async () => success());
		await expect(crash).rejects.toThrow('boom');
		expect(await next).toEqual(success());

		await seed();
		const due = at(after(PROBE_INTERVAL_MS));
		await expect(gate.probe(SHOP, () => Promise.reject(new Error('boom')), due)).rejects.toThrow(
			'boom'
		);
		expect(await gate.run(SHOP, page, async () => success())).toEqual(HELD);
	});

	it('one opening: the listener runs once per wait, whichever caller ran the check', async () => {
		const gate = captchaGate(h.db);
		const seen: CaptchaWait[] = [];
		gate.onWait((wait) => {
			seen.push(wait);
			// Never settles: the check must not wait for it.
			return new Promise(() => {});
		});
		// As an add runs it, then as a re-check does.
		await gate.run(SHOP, page, async () => blocked(), at(NOW));
		await gate.run(SHOP, page, async () => blocked());
		expect(seen).toEqual([
			{ shop: SHOP, pageUrl: PAGE, startedAt: NOW, lastTryAt: null, notifiedAt: null }
		]);
		await gate.clearWait(SHOP);
		await gate.run(SHOP, page, async () => blocked(), at(after(1)));
		expect(seen.map((wait) => wait.startedAt)).toEqual([NOW, after(1)]);
	});

	it.each<[string, () => unknown]>([
		[
			'throws',
			() => {
				throw new Error('listener');
			}
		],
		['rejects', () => Promise.reject(new Error('listener'))]
	])('a listener that %s changes nothing', async (_, listener) => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const gate = captchaGate(h.db);
		gate.onWait(listener);
		expect(await gate.run(SHOP, page, async () => blocked())).toEqual(blocked());
		await settle();
		expect(logged).toHaveBeenCalledTimes(1);
		expect(await rows()).toHaveLength(1);
	});

	it('one waiting captcha: a second blocked result changes nothing', async () => {
		const gate = captchaGate(h.db);
		await gate.run(SHOP, page, async () => blocked(), at(NOW));
		await gate.markNotified(SHOP, after(5));
		const before = await rows();
		const elsewhere = () => 'https://www.amazon.co.uk/dp/B0TESTBBBB';
		await gate.run(SHOP, elsewhere, async () => blocked(), at(after(60_000)));
		expect(await rows()).toEqual(before);
		expect(before[0]).toMatchObject({ pageUrl: PAGE, startedAt: NOW, notifiedAt: after(5) });
	});

	it('the page to open: a short link leads to its product page', async () => {
		const result: CheckFailure = {
			...failure('blocked', 'Amazon showed a robot check', 'captcha'),
			product: { shop: SHOP, productId: 'B0TESTCCCC' }
		};
		const pageUrlOf = (failed: CheckFailure) =>
			`https://www.amazon.co.uk/dp/${failed.product?.productId}`;
		await captchaGate(h.db).run(SHOP, pageUrlOf, async () => result);
		expect((await rows())[0].pageUrl).toBe('https://www.amazon.co.uk/dp/B0TESTCCCC');
	});

	it('desktop only: with no bridge, checks run at once and no row is written', async () => {
		Reflect.deleteProperty(globalThis, BRIDGE_KEY);
		const gate = captchaGate(h.db);
		const slow = held<CheckResult>();
		const first = gate.run(SHOP, page, () => slow.promise);
		expect(await gate.run(SHOP, page, async () => blocked())).toEqual(blocked());
		slow.release(blocked());
		expect(await first).toEqual(blocked());
		expect(await rows()).toEqual([]);

		await seed();
		const probe = vi.fn(async () => success());
		expect(await gate.probe(SHOP, probe, at(after(PROBE_INTERVAL_MS)))).toBeNull();
		expect(probe).not.toHaveBeenCalled();
	});
});

describe('with the sandbox off', () => {
	const addWatch = (id: string, minutesAgo: number) =>
		h.db.insert(watch).values({
			id,
			shop: SHOP,
			productId: id,
			canonicalUrl: `https://www.amazon.co.uk/dp/${id}`,
			lastCheckedAt: new Date(Date.now() - 24 * 60 * 60_000 - minutesAgo * 60_000)
		});
	const reasons = async () =>
		Object.fromEntries(
			(await h.db.select().from(watch)).map((row) => [row.id, row.lastCheckReason])
		);

	/** One pass of the real scheduler. */
	async function pass(check: StartOptions['check']) {
		const controls = startScheduler({ env: {}, building: false, db: h.db, check });
		await controls!.stop();
	}

	beforeEach(async () => {
		// Alerts have no key here, which is logged.
		vi.spyOn(console, 'error').mockImplementation(() => {});
		Reflect.deleteProperty(globalThis, BRIDGE_KEY);
		publishBrowserOff('no_sandbox');
		await addWatch('B0TESTAAAA', 2);
		await addWatch('B0TESTBBBB', 1);
	});

	it('a blocked check is recorded as blocked, and the next watch is still checked', async () => {
		const check = vi.fn<StartOptions['check']>(async (url) =>
			url === PAGE ? blocked() : success()
		);
		await pass(check);
		expect(check.mock.calls).toEqual([[PAGE], ['https://www.amazon.co.uk/dp/B0TESTBBBB']]);
		expect(await reasons()).toEqual({ B0TESTAAAA: 'blocked', B0TESTBBBB: null });
		expect(await h.db.select().from(checkFailure)).toMatchObject([
			{ watchId: 'B0TESTAAAA', reason: 'blocked' }
		]);
		expect(await h.db.select().from(pricePoint)).toMatchObject([
			{ watchId: 'B0TESTBBBB', pricePence: 1999 }
		]);
		expect(await rows()).toEqual([]);
	});

	it('a wait stored earlier holds no check, and holds them again once there is a browser', async () => {
		await seed();
		const before = await rows();
		const check = vi.fn<StartOptions['check']>(async () => success());
		await pass(check);
		// Plain checks of every watch, not the 24-hour try.
		expect(check.mock.calls).toEqual([[PAGE], ['https://www.amazon.co.uk/dp/B0TESTBBBB']]);
		expect(await rows()).toEqual(before);

		publishBrowserBridge({ load: () => Promise.reject(new Error('no page is loaded here')) });
		expect(await captchaGate(h.db).run(SHOP, page, async () => success())).toEqual(HELD);
	});
});

describe('the wait', () => {
	it('is null when there is none, and clearing it twice is fine', async () => {
		const gate = captchaGate(h.db);
		expect(await gate.readWait(SHOP)).toBeNull();
		await seed();
		expect(await gate.readWait(SHOP)).toMatchObject({ pageUrl: PAGE });
		await gate.clearWait(SHOP);
		await gate.clearWait(SHOP);
		expect(await gate.readWait(SHOP)).toBeNull();
		expect(await gate.run(SHOP, page, async () => success())).toEqual(success());
	});

	it('survives a restart', async () => {
		await captchaGate(h.db).run(SHOP, page, async () => blocked(), at(NOW));
		h.db.$client.close();
		const reopened = createDb(h.url);
		try {
			const gate = captchaGate(reopened);
			expect(await gate.readWait(SHOP)).toMatchObject({ pageUrl: PAGE, startedAt: NOW });
			expect(await gate.run(SHOP, page, async () => success())).toEqual(HELD);
		} finally {
			reopened.$client.close();
		}
	});
});

describe('the 24-hour try', () => {
	it('one try per 24 hours', async () => {
		await seed();
		const gate = captchaGate(h.db);
		const day = PROBE_INTERVAL_MS;
		expect(day).toBe(86_400_000);
		expect(await gate.claimProbe(SHOP, after(day - 1))).toBe(false);
		expect((await rows())[0].lastTryAt).toBeNull();
		const both = await Promise.all([
			gate.claimProbe(SHOP, after(day)),
			gate.claimProbe(SHOP, after(day))
		]);
		expect(both.sort()).toEqual([false, true]);
		// From then on it counts from the last try, not from the start.
		expect(await gate.claimProbe(SHOP, after(2 * day - 1))).toBe(false);
		expect(await gate.claimProbe(SHOP, after(2 * day))).toBe(true);
	});

	it('claims nothing with no wait, or for another shop', async () => {
		const gate = captchaGate(h.db);
		expect(await gate.claimProbe(SHOP, NOW)).toBe(false);
		await seed();
		expect(await gate.claimProbe('shop-b', after(PROBE_INTERVAL_MS))).toBe(false);
		expect((await rows())[0].lastTryAt).toBeNull();
	});

	it.each<[string, Partial<CaptchaWait>]>([
		['last try', { lastTryAt: after(30 * PROBE_INTERVAL_MS) }],
		['start', { startedAt: after(30 * PROBE_INTERVAL_MS) }]
	])('clock set back: a %s in the future is reset to now', async (_, extra) => {
		await seed(extra);
		const gate = captchaGate(h.db);
		expect(await gate.claimProbe(SHOP, NOW)).toBe(false);
		expect((await rows())[0].lastTryAt).toEqual(NOW);
		expect(await gate.claimProbe(SHOP, after(PROBE_INTERVAL_MS))).toBe(true);
	});

	it('the try waits its turn', async () => {
		const gate = captchaGate(h.db);
		const probe = vi.fn(async () => success());
		const due = at(after(PROBE_INTERVAL_MS));
		expect(await gate.probe(SHOP, probe, due)).toBeNull();

		// A check is running when the wait's day is up.
		const running = held<CheckResult>();
		const check = gate.run(SHOP, page, () => running.promise);
		await settle();
		await seed();
		const tried = gate.probe(SHOP, probe, due);
		await settle();
		expect(probe).not.toHaveBeenCalled();
		running.release(success());
		await check;
		expect(await tried).toEqual(success());
		expect(probe).toHaveBeenCalledTimes(1);

		expect(await gate.probe(SHOP, probe, at(after(2 * PROBE_INTERVAL_MS - 1)))).toBeNull();
		expect(probe).toHaveBeenCalledTimes(1);
	});

	it('the try opens nothing: only the try itself is stamped, before it starts', async () => {
		await seed({ notifiedAt: after(5) });
		const [before] = await rows();
		const gate = captchaGate(h.db);
		const listener = vi.fn();
		gate.onWait(listener);
		const now = after(PROBE_INTERVAL_MS);
		let during: CaptchaWait[] = [];
		const result = await gate.probe(
			SHOP,
			async () => {
				during = await rows();
				return blocked();
			},
			at(now)
		);
		expect(result).toEqual(blocked());
		expect(during).toEqual([{ ...before, lastTryAt: now }]);
		expect(await rows()).toEqual(during);
		expect(listener).not.toHaveBeenCalled();
	});

	it('a late result opens nothing: the wait was cleared while the try ran', async () => {
		await seed();
		const gate = captchaGate(h.db);
		const listener = vi.fn();
		gate.onWait(listener);
		const late = held<CheckResult>();
		const started = vi.fn();
		const tried = gate.probe(
			SHOP,
			() => {
				started();
				return late.promise;
			},
			at(after(PROBE_INTERVAL_MS))
		);
		await vi.waitFor(() => expect(started).toHaveBeenCalled());
		await gate.clearWait(SHOP);
		late.release(blocked());
		expect(await tried).toEqual(blocked());
		expect(await rows()).toEqual([]);
		expect(listener).not.toHaveBeenCalled();
	});

	it('an unsaved wait gets its try too', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		nextInsert(() => Promise.reject(new Error('disk full')));
		const gate = captchaGate(h.db);
		await gate.run(SHOP, page, async () => blocked(), at(NOW));
		const due = at(after(PROBE_INTERVAL_MS));
		expect(await gate.probe(SHOP, async () => success(), due)).toEqual(success());
	});
});
