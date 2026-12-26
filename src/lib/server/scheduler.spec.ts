import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dueWatches, type DueWatch } from './checks.ts';
import { publishBrowserBridge } from './browser-bridge.ts';
import { PROBE_INTERVAL_MS, captchaGate } from './captcha/wait.ts';
import { captchaWait, checkFailure, watch } from './db/schema.ts';
import { saveChannel } from './alerts/channels.ts';
import { setAlertsKey } from './alerts/crypto.ts';
import type { Db } from './db/client.ts';
import { publishReportBridge, type ReportBridge } from './report-bridge.ts';
import {
	SOLVE_WINDOW_MS,
	STOP_DRAIN_MS,
	TICK_MS,
	createScheduler,
	startScheduler,
	type StartOptions
} from './scheduler.ts';
import { failure, type CheckResult } from './shops/types.ts';
import { createTestDb, type TestDb } from './testing/test-db.ts';

const w = (id: string): DueWatch => ({
	id,
	shop: 'amazon-uk',
	productId: `B0${id.toUpperCase()}`.padEnd(10, '0'),
	canonicalUrl: `https://www.amazon.co.uk/dp/${id}`
});

/** A promise plus the function that settles it. */
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => (resolve = r));
	return { promise, resolve };
}

describe('createScheduler', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('isolation', async () => {
		const checked: string[] = [];
		const log = vi.fn();
		const scheduler = createScheduler({
			due: async () => [w('a'), w('b'), w('c')],
			checkOne: async (watch) => {
				checked.push(watch.id);
				if (watch.id === 'b') throw new Error('boom');
			},
			log
		});

		await scheduler.tick();

		expect(checked).toEqual(['a', 'b', 'c']);
		expect(log).toHaveBeenCalledExactlyOnceWith(
			expect.stringMatching(/^check of watch b failed: Error\n {4}at /)
		);
	});

	it('a failing due query is logged, not thrown', async () => {
		const log = vi.fn();
		const scheduler = createScheduler({
			due: async () => {
				throw new Error('db down');
			},
			checkOne: vi.fn(),
			log
		});

		await expect(scheduler.tick()).resolves.toBeUndefined();
		expect(log).toHaveBeenCalledExactlyOnceWith(
			expect.stringMatching(/^pass failed: Error\n {4}at /)
		);
		// The next tick runs again.
		expect(scheduler.tick()).not.toBeNull();
	});

	it('onError gets a thrown check error once, and the next watch is still checked', async () => {
		const boom = new Error('boom');
		const checked: string[] = [];
		const onError = vi.fn();
		await createScheduler({
			due: async () => [w('a'), w('b'), w('c')],
			checkOne: async (watch) => {
				checked.push(watch.id);
				if (watch.id === 'b') throw boom;
			},
			log: vi.fn(),
			onError
		}).tick();

		expect(checked).toEqual(['a', 'b', 'c']);
		expect(onError.mock.calls).toEqual([[boom]]);
		expect(onError.mock.calls[0][0]).toBe(boom);
	});

	it('onError gets a failed pass once, and the next tick runs', async () => {
		const down = new Error('db down');
		const due = vi
			.fn<() => Promise<DueWatch[]>>()
			.mockRejectedValueOnce(down)
			.mockResolvedValue([]);
		const onError = vi.fn();
		const scheduler = createScheduler({ due, checkOne: vi.fn(), log: vi.fn(), onError });

		await scheduler.tick();
		expect(onError.mock.calls).toEqual([[down]]);
		expect(onError.mock.calls[0][0]).toBe(down);

		await scheduler.tick();
		expect(due).toHaveBeenCalledTimes(2);
		expect(onError).toHaveBeenCalledOnce();
	});

	it('a throwing onError stops neither the pass nor the next tick', async () => {
		const checked: string[] = [];
		const log = vi.fn();
		const onError = vi.fn(() => {
			throw new Error('report broke');
		});
		const due = vi
			.fn<() => Promise<DueWatch[]>>()
			.mockResolvedValueOnce([w('a'), w('b')])
			.mockRejectedValueOnce(new Error('db down'))
			.mockResolvedValue([w('c')]);
		const scheduler = createScheduler({
			due,
			checkOne: async (watch) => {
				checked.push(watch.id);
				if (watch.id === 'a') throw new Error('boom');
			},
			log,
			onError
		});

		await expect(scheduler.tick()).resolves.toBeUndefined();
		expect(checked).toEqual(['a', 'b']);
		await expect(scheduler.tick()).resolves.toBeUndefined();
		await expect(scheduler.tick()).resolves.toBeUndefined();
		expect(checked).toEqual(['a', 'b', 'c']);

		// One call and one line per failure, and no line about onError's own.
		expect(onError).toHaveBeenCalledTimes(2);
		expect(log.mock.calls).toEqual([
			[expect.stringMatching(/^check of watch a failed: Error\n {4}at /)],
			[expect.stringMatching(/^pass failed: Error\n {4}at /)]
		]);
	});

	it('default log', async () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const topic = 'https://ntfy.sh/alice-secret-topic';
			const token = 'tk_abcdefghijklmnopqrstuvwxyz012'; // token-shaped, not a real one
			await createScheduler({
				due: async () => [w('a')],
				checkOne: async () => {
					throw new TypeError(`Failed query\nparams: ${topic},${token}`);
				}
			}).tick();
			await createScheduler({
				due: async () => {
					throw new RangeError(`Failed query\nparams: ${topic},${token}`);
				},
				checkOne: vi.fn()
			}).tick();
			await createScheduler({
				due: async () => {
					throw `not an error object: ${topic}`;
				},
				checkOne: vi.fn()
			}).tick();

			expect(consoleError.mock.calls).toEqual([
				[expect.stringMatching(/^\[scheduler\] check of watch a failed: TypeError\n {4}at /)],
				[expect.stringMatching(/^\[scheduler\] pass failed: RangeError\n {4}at /)],
				['[scheduler] pass failed: string']
			]);
			const logged = consoleError.mock.calls.flat().join('\n');
			expect(logged).not.toContain('alice-secret-topic');
			expect(logged).not.toContain(token);
		} finally {
			consoleError.mockRestore();
		}
	});

	it('no overlap', async () => {
		const gate = deferred();
		const due = vi.fn(async () => [w('a')]);
		const scheduler = createScheduler({ due, checkOne: () => gate.promise });

		const first = scheduler.tick();
		expect(first).not.toBeNull();
		await vi.advanceTimersByTimeAsync(0);
		expect(scheduler.tick()).toBeNull();
		expect(due).toHaveBeenCalledOnce();

		gate.resolve();
		await first;
		expect(scheduler.tick()).not.toBeNull();
		expect(due).toHaveBeenCalledTimes(2);
	});

	it('serial', async () => {
		const gates = { a: deferred(), b: deferred() };
		let inFlight = 0;
		let maxInFlight = 0;
		const started: string[] = [];
		const scheduler = createScheduler({
			due: async () => [w('a'), w('b')],
			checkOne: async (watch) => {
				started.push(watch.id);
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await gates[watch.id as 'a' | 'b'].promise;
				inFlight--;
			}
		});

		const pass = scheduler.tick();
		await vi.advanceTimersByTimeAsync(0);
		expect(started).toEqual(['a']);
		gates.a.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(started).toEqual(['a', 'b']);
		gates.b.resolve();
		await pass;
		expect(maxInFlight).toBe(1);
	});

	it('ticks every 5 minutes until stopped', async () => {
		expect(TICK_MS).toBe(5 * 60 * 1000);
		const due = vi.fn(async () => []);
		const scheduler = createScheduler({ due, checkOne: vi.fn() });
		scheduler.start();

		await vi.advanceTimersByTimeAsync(0);
		expect(due).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(TICK_MS - 1);
		expect(due).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(due).toHaveBeenCalledTimes(2);

		await scheduler.stop();
		await vi.advanceTimersByTimeAsync(TICK_MS * 3);
		expect(due).toHaveBeenCalledTimes(2);
		expect(scheduler.tick()).toBeNull();
	});

	it('resume mid-pass', async () => {
		const asleep = new Date('2026-11-02T12:00:00Z');
		const awake = new Date('2026-11-02T20:00:00Z');
		vi.setSystemTime(asleep);
		const gate = deferred();
		const seen: Date[] = [];
		const due = vi.fn(async (now: Date) => {
			seen.push(now);
			return [w('a')];
		});
		const checkOne = vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValue(undefined);
		const scheduler = createScheduler({ due, checkOne });

		const first = scheduler.tick();
		await vi.advanceTimersByTimeAsync(0);
		expect(checkOne).toHaveBeenCalledOnce();

		// The OS resumes while that pass still waits on its check.
		vi.setSystemTime(awake);
		scheduler.requestPass();
		expect(due).toHaveBeenCalledOnce();

		gate.resolve();
		await first;
		await vi.advanceTimersByTimeAsync(0);
		expect(due).toHaveBeenCalledTimes(2);
		expect(seen).toEqual([asleep, awake]);
		expect(checkOne).toHaveBeenCalledTimes(2);

		// Exactly one follow-up: nothing else runs afterwards.
		await vi.advanceTimersByTimeAsync(TICK_MS * 3);
		expect(due).toHaveBeenCalledTimes(2);
	});

	it('due during sleep', async () => {
		const HOUR = 60 * 60 * 1000;
		const interval = 12 * HOUR;
		const t0 = new Date('2026-11-02T12:00:00Z').getTime();
		// 'slept' comes due 6h into an 8h sleep; 'fresh' only after it.
		const lastChecked = { slept: t0 - 6 * HOUR, fresh: t0 };
		const due = vi.fn(async (now: Date) =>
			Object.entries(lastChecked)
				.filter(([, at]) => at + interval <= now.getTime())
				.map(([id]) => w(id))
		);
		const checked: string[] = [];
		const scheduler = createScheduler({
			due,
			checkOne: async (watch) => {
				checked.push(watch.id);
			}
		});

		vi.setSystemTime(t0);
		await scheduler.tick();
		expect(checked).toEqual([]);

		vi.setSystemTime(t0 + 8 * HOUR);
		scheduler.requestPass();
		await vi.advanceTimersByTimeAsync(0);

		expect(due).toHaveBeenLastCalledWith(new Date(t0 + 8 * HOUR));
		expect(checked).toEqual(['slept']);
	});

	it('requestPass while idle starts a pass at once', () => {
		const due = vi.fn(async () => []);
		const scheduler = createScheduler({ due, checkOne: vi.fn() });

		scheduler.requestPass();

		// Synchronously: no timer, no microtask in between.
		expect(due).toHaveBeenCalledOnce();
	});

	it('requests during a pass do not pile up', async () => {
		const gate = deferred();
		const due = vi.fn(async () => [w('a')]);
		const checkOne = vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValue(undefined);
		const scheduler = createScheduler({ due, checkOne });

		scheduler.requestPass();
		await vi.advanceTimersByTimeAsync(0);
		scheduler.requestPass();
		scheduler.requestPass();
		expect(due).toHaveBeenCalledOnce();

		gate.resolve();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(TICK_MS * 3);
		expect(due).toHaveBeenCalledTimes(2);
	});

	it('stop drains', async () => {
		const gate = deferred();
		const due = vi.fn(async () => [w('a')]);
		const scheduler = createScheduler({ due, checkOne: () => gate.promise });
		scheduler.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(due).toHaveBeenCalledOnce();

		let stopped = false;
		const stopping = scheduler.stop(1000).then(() => {
			stopped = true;
		});
		await vi.advanceTimersByTimeAsync(999);
		// The check is still pending: quit must not close the db under it.
		expect(stopped).toBe(false);

		gate.resolve();
		await stopping;
		expect(stopped).toBe(true);

		// The interval is gone, and a request after stop does nothing.
		await vi.advanceTimersByTimeAsync(TICK_MS * 3);
		scheduler.requestPass();
		expect(due).toHaveBeenCalledOnce();
	});

	it('stop disarms the interval itself', async () => {
		const due = vi.fn(async () => []);
		const scheduler = createScheduler({ due, checkOne: vi.fn() });
		scheduler.start();
		await vi.advanceTimersByTimeAsync(0);
		// Only the tick interval is armed; no pass is in flight.
		expect(vi.getTimerCount()).toBe(1);

		await scheduler.stop();

		// Asserted on the timer, not on due(): tick() returns at once while stopped,
		// so a leaked interval would never show up as an extra pass.
		expect(vi.getTimerCount()).toBe(0);
	});

	it('a pass that settles in time logs no drain timeout and leaves no timer', async () => {
		const gate = deferred();
		const log = vi.fn();
		const scheduler = createScheduler({
			due: async () => [w('a')],
			checkOne: () => gate.promise,
			log
		});
		scheduler.start();
		await vi.advanceTimersByTimeAsync(0);

		const stopping = scheduler.stop(1000);
		await vi.advanceTimersByTimeAsync(500);
		gate.resolve();
		await stopping;
		// Checked before time moves on: the drain timer must be cleared, not left to fire.
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(1000);

		expect(log).not.toHaveBeenCalled();
	});

	it('a wait found gone ends the pass, and one more follows at once', async () => {
		const order: string[] = [];
		const waits = vi
			.fn<() => Promise<boolean>>()
			.mockImplementationOnce(async () => {
				order.push('gone');
				return true;
			})
			.mockImplementation(async () => {
				order.push('none');
				return false;
			});
		const due = vi.fn(async () => {
			order.push('due');
			return [];
		});
		const scheduler = createScheduler({ waits, due, checkOne: vi.fn() });

		await scheduler.tick();
		await vi.advanceTimersByTimeAsync(0);
		expect(order).toEqual(['gone', 'none', 'due']);

		// Stopped while the try ran: nothing follows it.
		const gate = deferred();
		waits.mockImplementationOnce(() => gate.promise.then(() => true));
		void scheduler.tick();
		const stopping = scheduler.stop(1000);
		gate.resolve();
		await stopping;
		await vi.advanceTimersByTimeAsync(0);
		expect(due).toHaveBeenCalledOnce();
	});

	it('a failing try is logged and reported, and the pass goes on', async () => {
		const boom = new Error('boom');
		const log = vi.fn();
		const onError = vi.fn();
		const checkOne = vi.fn();
		await createScheduler({
			waits: () => Promise.reject(boom),
			due: async () => [w('a')],
			checkOne,
			log,
			onError
		}).tick();

		expect(checkOne).toHaveBeenCalledOnce();
		expect(log).toHaveBeenCalledExactlyOnceWith(
			expect.stringMatching(/^captcha try failed: Error\n {4}at /)
		);
		expect(onError.mock.calls).toEqual([[boom]]);
	});

	it('stop drops a queued follow-up', async () => {
		const gate = deferred();
		const due = vi.fn(async () => [w('a')]);
		const scheduler = createScheduler({ due, checkOne: () => gate.promise });

		scheduler.requestPass();
		await vi.advanceTimersByTimeAsync(0);
		scheduler.requestPass();
		const stopping = scheduler.stop(1000);
		gate.resolve();
		await stopping;
		await vi.advanceTimersByTimeAsync(TICK_MS);

		expect(due).toHaveBeenCalledOnce();
	});

	it('stop gives up on a pass that never settles', async () => {
		const log = vi.fn();
		const onError = vi.fn();
		const scheduler = createScheduler({
			due: async () => [w('a')],
			checkOne: () => new Promise(() => {}),
			log,
			onError
		});
		scheduler.start();
		await vi.advanceTimersByTimeAsync(0);

		let stopped = false;
		const stopping = scheduler.stop(1000).then(() => {
			stopped = true;
		});
		await vi.advanceTimersByTimeAsync(999);
		expect(stopped).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await stopping;
		expect(stopped).toBe(true);
		expect(log).toHaveBeenCalledExactlyOnceWith(
			'stop: the pass in flight did not finish within 1000ms'
		);
		// A slow pass is not an error: there is nothing to report.
		expect(onError).not.toHaveBeenCalled();
	});

	it('stop waits STOP_DRAIN_MS by default', async () => {
		const scheduler = createScheduler({
			due: async () => [w('a')],
			checkOne: () => new Promise(() => {}),
			log: vi.fn()
		});
		scheduler.start();
		await vi.advanceTimersByTimeAsync(0);

		let stopped = false;
		void scheduler.stop().then(() => {
			stopped = true;
		});
		await vi.advanceTimersByTimeAsync(STOP_DRAIN_MS - 1);
		expect(stopped).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(stopped).toBe(true);
	});

	it('stop while idle resolves at once', async () => {
		const due = vi.fn(async () => []);
		const scheduler = createScheduler({ due, checkOne: vi.fn() });
		scheduler.start();
		await vi.advanceTimersByTimeAsync(0);

		await expect(scheduler.stop()).resolves.toBeUndefined();
	});
});

describe('catch-up after sleep', () => {
	const HOUR = 60 * 60 * 1000;
	const INTERVAL = 4 * HOUR;
	const t0 = new Date('2026-11-02T12:00:00Z');
	let h: TestDb;

	beforeEach(async () => {
		h = await createTestDb();
		vi.useFakeTimers({ now: t0, toFake: ['Date'] });
	});
	afterEach(() => {
		vi.useRealTimers();
		h.dispose();
	});

	it('catch-up after sleep', async () => {
		for (const id of ['one', 'two', 'three']) {
			await h.db.insert(watch).values({
				id,
				shop: 'amazon-uk',
				productId: `B0${id.toUpperCase()}`.padEnd(10, '0'),
				canonicalUrl: `https://www.amazon.co.uk/dp/${id}`,
				lastCheckedAt: t0
			});
		}
		const due = vi.fn((now: Date) => dueWatches(h.db, now, INTERVAL));
		const checked: string[] = [];
		const scheduler = createScheduler({
			due,
			checkOne: async (watch) => {
				checked.push(watch.id);
			}
		});

		// The machine sleeps through three intervals, then resumes.
		vi.setSystemTime(t0.getTime() + 3 * INTERVAL);
		scheduler.requestPass();
		await scheduler.stop(10_000);

		expect(due).toHaveBeenCalledOnce();
		expect([...checked].sort()).toEqual(['one', 'three', 'two']);
	});
});

describe('startScheduler', () => {
	let h: TestDb;
	const HOUR = 60 * 60 * 1000;

	beforeEach(async () => {
		h = await createTestDb();
		vi.useFakeTimers({
			now: new Date('2026-11-02T12:00:00Z'),
			toFake: ['setInterval', 'clearInterval', 'Date']
		});
	});
	afterEach(() => {
		vi.useRealTimers();
		h.dispose();
	});

	it('gating', async () => {
		const check = vi.fn();
		const base = { db: h.db, check };

		expect(startScheduler({ ...base, env: {}, building: true })).toBeNull();
		expect(startScheduler({ ...base, env: { VITEST: 'true' }, building: false })).toBeNull();
		expect(
			startScheduler({ ...base, env: { SCHEDULER_DISABLED: '1' }, building: false })
		).toBeNull();
		expect(check).not.toHaveBeenCalled();

		const controls = startScheduler({ ...base, env: { SCHEDULER_DISABLED: '' }, building: false });
		expect(controls).toEqual({ requestPass: expect.any(Function), stop: expect.any(Function) });
		await controls?.stop();
	});

	it('interval wiring', async () => {
		const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR);
		for (const [id, hoursAgo] of [
			['two', 2],
			['five', 5]
		] as const) {
			await h.db.insert(watch).values({
				id,
				shop: 'amazon-uk',
				productId: `B0${id.toUpperCase()}`.padEnd(10, '0'),
				canonicalUrl: `https://www.amazon.co.uk/dp/${id}`,
				lastCheckedAt: at(hoursAgo)
			});
		}
		const check = vi.fn(async (): Promise<CheckResult> => ({
			ok: false,
			reason: 'blocked',
			message: 'x',
			stage: 'wall'
		}));

		// 4h interval: only the watch checked 5h ago is due.
		const controls = startScheduler({
			db: h.db,
			check,
			env: { CHECK_INTERVAL_HOURS: '4' },
			building: false
		});
		await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
		expect(check).toHaveBeenCalledWith('https://www.amazon.co.uk/dp/five');
		await controls?.stop();

		expect(() =>
			startScheduler({ db: h.db, check, env: { CHECK_INTERVAL_HOURS: '0' }, building: false })
		).toThrow('CHECK_INTERVAL_HOURS');
		expect(() =>
			startScheduler({ db: h.db, check, env: { CHECK_INTERVAL_HOURS: 'abc' }, building: false })
		).toThrow('CHECK_INTERVAL_HOURS');
	});

	it('clock set back: a check now in the future is caught up on the next round, once', async () => {
		const start = Date.now();
		for (const [id, hoursAgo] of [
			['ahead', 1],
			['behind', 4]
		] as const) {
			await h.db
				.insert(watch)
				.values({ ...w(id), lastCheckedAt: new Date(start - hoursAgo * HOUR) });
		}
		const check = vi.fn<StartOptions['check']>(async () => failure('not_found', 'gone', 'request'));
		/** Lets the pass in flight finish: it waits for the database, and for no timer. */
		const settled = async () => {
			for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
		};
		const round = async () => {
			await vi.advanceTimersByTimeAsync(TICK_MS);
			await settled();
		};

		// The default interval, 6 hours: neither is due at startup or on a later round.
		const controls = startScheduler({ db: h.db, check, env: {}, building: false });
		try {
			await settled();
			await round();
			expect(check).not.toHaveBeenCalled();

			// Back 3 hours: 'ahead' was now checked in the future, 'behind' an hour ago.
			vi.setSystemTime(start - 3 * HOUR);
			await round();
			expect(check).toHaveBeenCalledExactlyOnceWith(w('ahead').canonicalUrl);

			await round();
			expect(check).toHaveBeenCalledOnce();
		} finally {
			await controls?.stop();
		}
	});
});

describe('startScheduler while a captcha waits', () => {
	const BRIDGE_KEY = Symbol.for('price-check.browser');
	const SHOP = 'amazon-uk';
	const MINUTE = 60_000;
	const HOUR = 60 * MINUTE;
	const NOW = new Date('2026-12-23T12:00:00Z');
	const PROBE = { mode: 'probe' };
	const captcha = () => failure('blocked', 'captcha', 'captcha');
	const success = (extra: Partial<CheckResult> = {}) =>
		({
			ok: true,
			shop: SHOP,
			productId: 'B0ABC12345',
			canonicalUrl: 'https://www.amazon.co.uk/dp/B0ABC12345',
			title: 'Acme Kettle',
			pricePence: 1800,
			imageUrl: null,
			...extra
		}) as CheckResult;

	let h: TestDb;
	let consoleError: ReturnType<typeof vi.spyOn>;

	beforeEach(async () => {
		h = await createTestDb();
		vi.useFakeTimers({ now: NOW, toFake: ['setInterval', 'clearInterval', 'Date'] });
		consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		publishBrowserBridge({ load: () => Promise.reject(new Error('no page is loaded here')) });
	});
	afterEach(() => {
		Reflect.deleteProperty(globalThis, BRIDGE_KEY);
		consoleError.mockRestore();
		vi.useRealTimers();
		h.dispose();
	});

	const ago = (ms: number) => new Date(NOW.getTime() - ms);
	const addRow = (id: string, fields: Partial<typeof watch.$inferInsert> = {}) =>
		h.db.insert(watch).values({ ...w(id), ...fields });
	const seedWait = (startedAt = NOW) =>
		h.db.insert(captchaWait).values({ shop: SHOP, pageUrl: w('a').canonicalUrl, startedAt });
	const waits = () => h.db.select().from(captchaWait);
	const urls = (check: ReturnType<typeof vi.fn<StartOptions['check']>>) =>
		check.mock.calls.map(([url]) => url.slice(url.lastIndexOf('/') + 1));

	/** Starts the scheduler, whose first pass begins at once; stop() waits for it. */
	function start(check: StartOptions['check'], options: Partial<StartOptions> = {}) {
		const controls = startScheduler({ env: {}, building: false, db: h.db, check, ...options });
		if (controls === null) throw new Error('the scheduler did not start');
		return controls;
	}

	it('paused', async () => {
		for (const id of ['a', 'b', 'c', 'd', 'e']) await addRow(id);
		await seedWait();
		const check = vi.fn<StartOptions['check']>(async () => captcha());
		// Called once per pass, after any try: the count says how many passes got there.
		const retryNotice = vi.fn();
		// Polled in real time: vi.waitFor would move the faked clock past the 24 hours.
		const passes = async (n: number) => {
			while (retryNotice.mock.calls.length < n) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
		};

		const controls = start(check, { retryNotice });
		await passes(1);
		vi.setSystemTime(NOW.getTime() + PROBE_INTERVAL_MS - 1);
		controls.requestPass();
		await passes(2);
		expect(check).not.toHaveBeenCalled();

		vi.setSystemTime(NOW.getTime() + PROBE_INTERVAL_MS);
		controls.requestPass();
		await passes(3);
		controls.requestPass();
		await passes(4);
		await controls.stop();
		// A restart at the same moment.
		await start(check, { retryNotice }).stop();

		expect(retryNotice).toHaveBeenCalledTimes(5);
		expect(check.mock.calls).toEqual([[w('a').canonicalUrl, PROBE]]);
		expect(consoleError).not.toHaveBeenCalled();
	});

	it('a try needs no due watch', async () => {
		await addRow('a', { lastCheckedAt: ago(HOUR) });
		await seedWait(ago(PROBE_INTERVAL_MS));
		const check = vi.fn<StartOptions['check']>(async () => captcha());

		await start(check, { env: { CHECK_INTERVAL_HOURS: '168' } }).stop();

		expect(check.mock.calls).toEqual([[w('a').canonicalUrl, PROBE]]);
	});

	it('the pass stops', async () => {
		for (const id of ['a', 'b', 'c', 'd', 'e']) await addRow(id);
		const check = vi.fn<StartOptions['check']>(async () => captcha());

		await start(check).stop();

		expect(check.mock.calls).toEqual([[w('a').canonicalUrl]]);
		expect(await waits()).toMatchObject([{ pageUrl: w('a').canonicalUrl, startedAt: NOW }]);
		expect(await h.db.select().from(checkFailure)).toMatchObject([{ watchId: 'a' }]);
	});

	it('straight away', async () => {
		const recent = { lastCheckedAt: ago(MINUTE) };
		await addRow('a', { ...recent, lastCheckReason: 'blocked' });
		await addRow('b', { ...recent, lastCheckReason: 'blocked', lastCheckMessage: 'from 0.2.3' });
		await addRow('c');
		await addRow('fine', recent);
		await seedWait(ago(HOUR));
		const check = vi.fn<StartOptions['check']>(async () => success());

		await start(check).stop();
		expect(check).not.toHaveBeenCalled();

		await captchaGate(h.db).clearWait(SHOP);
		await start(check).stop();
		expect(urls(check).sort()).toEqual(['a', 'b', 'c']);
	});

	it('a try that finds the captcha gone is followed by a pass over what it held', async () => {
		await addRow('a', { lastCheckedAt: ago(MINUTE), lastCheckReason: 'blocked' });
		await addRow('b', { lastCheckedAt: ago(MINUTE), lastCheckReason: 'blocked' });
		await seedWait(ago(PROBE_INTERVAL_MS));
		const check = vi.fn<StartOptions['check']>(async (_, options) =>
			success(options?.mode === 'probe' ? { captcha: 'gone' } : {})
		);
		const retryNotice = vi.fn();

		const controls = start(check, { retryNotice });
		await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2));
		await controls.stop();

		expect(check.mock.calls).toEqual([[w('a').canonicalUrl, PROBE], [w('b').canonicalUrl]]);
		expect(await waits()).toEqual([]);
		// Nothing is left to tell the user about.
		expect(retryNotice).not.toHaveBeenCalled();
	});

	it("not under the user's hands", async () => {
		expect(SOLVE_WINDOW_MS).toBe(HOUR);
		await addRow('a');
		await seedWait(ago(PROBE_INTERVAL_MS));
		const check = vi.fn<StartOptions['check']>(async () => captcha());
		const retryNotice = vi.fn();
		const pass = (openedAt: number | null) =>
			start(check, { solveWindowOpenedAt: () => openedAt, retryNotice }).stop();

		await pass(NOW.getTime() - (HOUR - 1));
		await pass(NOW.getTime());
		expect(check).not.toHaveBeenCalled();
		// Not stamped either: the try is still due once the hour is up.
		expect((await waits())[0].lastTryAt).toBeNull();
		expect(retryNotice).toHaveBeenCalledTimes(2);

		await pass(NOW.getTime() - HOUR);
		expect(check.mock.calls).toEqual([[w('a').canonicalUrl, PROBE]]);
	});

	it('a window opened in the future, by a clock set back, does not stop the try', async () => {
		await addRow('a');
		await seedWait(ago(PROBE_INTERVAL_MS));
		const check = vi.fn<StartOptions['check']>(async () => captcha());
		await start(check, { solveWindowOpenedAt: () => NOW.getTime() + 1 }).stop();
		expect(check).toHaveBeenCalledOnce();
	});

	it('cleared behind the window', async () => {
		await addRow('a', { lastCheckedAt: ago(MINUTE), lastCheckReason: 'blocked' });
		await addRow('b', { lastCheckedAt: ago(MINUTE), lastCheckReason: 'blocked' });
		await seedWait(ago(PROBE_INTERVAL_MS));
		const check = vi.fn<StartOptions['check']>(async (_, options) =>
			success(options?.mode === 'probe' ? { captcha: 'gone' } : {})
		);
		// Opened two hours ago and forgotten, open throughout.
		const controls = start(check, { solveWindowOpenedAt: () => NOW.getTime() - 2 * HOUR });
		await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2));

		// Now the user solves it there: the wait is cleared again and a pass is asked for.
		await captchaGate(h.db).clearWait(SHOP);
		controls.requestPass();
		await controls.stop();
		await start(check).stop();

		expect(urls(check)).toEqual(['a', 'b']);
		expect(consoleError).not.toHaveBeenCalled();
	});

	it('retryNotice: none without a wait, and a failing or hanging one holds up nothing', async () => {
		await addRow('a');
		const check = vi.fn<StartOptions['check']>(async () => success());
		const retryNotice = vi.fn<() => unknown>();
		await start(check, { retryNotice }).stop();
		expect(retryNotice).not.toHaveBeenCalled();

		await seedWait();
		retryNotice.mockImplementationOnce(() => new Promise(() => {}));
		await start(check, { retryNotice }).stop();
		expect(consoleError).not.toHaveBeenCalled();

		retryNotice.mockImplementationOnce(() => {
			throw new Error('secret text');
		});
		await start(check, { retryNotice }).stop();
		expect(retryNotice).toHaveBeenCalledTimes(2);
		expect(consoleError.mock.calls).toEqual([
			[expect.stringMatching(/^\[scheduler\] captcha notice failed: Error\n {4}at /)]
		]);
		expect(consoleError.mock.calls.flat().join()).not.toContain('secret text');
	});
});

describe('startScheduler alerts', () => {
	const KEY = randomBytes(32);
	let h: TestDb;

	beforeEach(async () => {
		h = await createTestDb();
		setAlertsKey(KEY);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		h.dispose();
	});

	it('alerts', async () => {
		// Global fetch is stubbed: the alert never reaches a real ntfy server.
		const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
		vi.stubGlobal('fetch', fetch);
		await saveChannel(h.db, KEY, 'ntfy', { topic: 'https://ntfy.sh/sched-topic' });
		await h.db.insert(watch).values({
			id: 'w1',
			shop: 'amazon-uk',
			productId: 'B0ABC12345',
			canonicalUrl: 'https://www.amazon.co.uk/dp/B0ABC12345',
			targetPence: 2000
		});
		const check = vi.fn(async (): Promise<CheckResult> => ({
			ok: true,
			shop: 'amazon-uk',
			productId: 'B0ABC12345',
			canonicalUrl: 'https://www.amazon.co.uk/dp/B0ABC12345',
			title: 'Acme Kettle',
			pricePence: 1800,
			imageUrl: null
		}));

		const controls = startScheduler({ db: h.db, check, env: {}, building: false });
		try {
			await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
		} finally {
			await controls?.stop();
		}
		const [target, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(target).toBe('https://ntfy.sh/');
		expect(JSON.parse(String(init.body))).toMatchObject({ topic: 'sched-topic' });
	});
});

describe('startScheduler reports', () => {
	const KEY = Symbol.for('price-check.reports');
	let h: TestDb;
	let consoleError: ReturnType<typeof vi.spyOn>;
	const reported = vi.fn<ReportBridge['reportError']>();

	beforeEach(async () => {
		h = await createTestDb();
		vi.useFakeTimers({
			now: new Date('2026-11-02T12:00:00Z'),
			toFake: ['setInterval', 'clearInterval', 'Date']
		});
		consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		reported.mockReset();
		publishReportBridge({
			status: () => ({ available: true, answer: 'yes' }),
			setAnswer: async () => true,
			reportError: reported,
			checkSettled: () => {},
			diagnostics: () => '{}'
		});
	});
	afterEach(() => {
		delete (globalThis as { [KEY]?: unknown })[KEY];
		consoleError.mockRestore();
		vi.useRealTimers();
		h.dispose();
	});

	it('a check that throws', async () => {
		for (const id of ['a', 'b']) {
			await h.db.insert(watch).values({
				id,
				shop: 'amazon-uk',
				productId: `B0${id.toUpperCase()}`.padEnd(10, '0'),
				canonicalUrl: `https://www.amazon.co.uk/dp/${id}`
			});
		}
		const boom = new TypeError('boom');
		const check = vi
			.fn<(url: string) => Promise<CheckResult>>()
			.mockRejectedValueOnce(boom)
			.mockResolvedValue({ ok: false, reason: 'not_found', message: 'x', stage: 'request' });

		const controls = startScheduler({ db: h.db, check, env: {}, building: false });
		await controls?.stop();

		expect(check.mock.calls).toEqual([
			['https://www.amazon.co.uk/dp/a'],
			['https://www.amazon.co.uk/dp/b']
		]);
		expect(reported.mock.calls).toEqual([['scheduler', boom]]);
		expect(reported.mock.calls[0][1]).toBe(boom);
		expect(consoleError.mock.calls).toEqual([
			[expect.stringMatching(/^\[scheduler\] check of watch a failed: TypeError\n {4}at /)]
		]);
	});

	it('a due query that fails', async () => {
		const down = new RangeError('db down');
		// The real db, except that its first query fails.
		const select = vi.fn(h.db.select.bind(h.db)).mockImplementationOnce(() => {
			throw down;
		});
		const db = new Proxy(h.db, {
			get: (target, key) => (key === 'select' ? select : Reflect.get(target, key))
		}) as Db;

		const controls = startScheduler({ db, check: vi.fn(), env: {}, building: false });
		await vi.waitFor(() => expect(reported).toHaveBeenCalled());
		expect(select).toHaveBeenCalledOnce();

		await vi.advanceTimersByTimeAsync(TICK_MS);
		expect(select).toHaveBeenCalledTimes(2);
		await controls?.stop();

		expect(reported.mock.calls).toEqual([['scheduler', down]]);
		expect(reported.mock.calls[0][1]).toBe(down);
		expect(consoleError.mock.calls).toEqual([
			[expect.stringMatching(/^\[scheduler\] pass failed: RangeError\n {4}at /)]
		]);
	});
});

describe('wiring', () => {
	const root = fileURLToPath(new URL('../../../', import.meta.url));

	it('init hook', () => {
		// Matched loosely on purpose: Stryker instruments this file in its sandbox
		// (coverage calls inside function bodies), and the test must still hold there.
		const hooks = readFileSync(`${root}src/hooks.server.ts`, 'utf8');
		const start = hooks.search(/export const init\b/);
		expect(start).toBeGreaterThanOrEqual(0);
		const init = hooks.slice(start);
		expect(init).toMatch(/startScheduler\(/);
		expect(init).toMatch(/CHECK_INTERVAL_HOURS/);
		expect(init).toMatch(/SCHEDULER_DISABLED/);
	});

	it('e2e never schedules', async () => {
		const { default: config } = await import('../../../playwright.config.ts');
		const webServer = Array.isArray(config.webServer) ? config.webServer[0] : config.webServer;
		expect(webServer?.env?.SCHEDULER_DISABLED).toBe('1');
	});
});
