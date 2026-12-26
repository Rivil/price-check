import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADD_ANSWER_MS, createFirstChecks, type FirstCheckWork } from './first-check.ts';

const DB = {};
const KEY = 'amazon-uk:B0TESTPLN1';

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Work whose check has begun and ends when the test says so. */
function running() {
	const end = deferred<string>();
	const work = vi.fn<FirstCheckWork<string>>(async (begin) => (await begin(() => end.promise))!);
	return { work, end };
}

/** Work waiting for its turn, which comes when the test says so. */
function queued() {
	const turn = deferred();
	const check = vi.fn(async () => 'checked');
	const began = vi.fn();
	const work = vi.fn<FirstCheckWork<string>>(async (begin) => {
		await turn.promise;
		const result = await begin(check);
		began(result);
		return result ?? 'nothing';
	});
	return { work, turn, check, began };
}

/** Records a promise's outcome without waiting for it. */
function watchAnswer<T>(promise: Promise<T>) {
	const seen = vi.fn<(answer: T) => void>();
	void promise.then(seen);
	return seen;
}

const checks = () => createFirstChecks<string>();

describe('createFirstChecks', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('one check per key', async () => {
		const registry = checks();
		const first = running();
		const second = running();

		const a = registry.run(DB, KEY, first.work);
		const b = registry.run(DB, KEY, second.work);
		first.end.resolve('price');

		await expect(a).resolves.toEqual({ joined: false, late: false, value: 'price' });
		await expect(b).resolves.toEqual({ joined: true, late: false, value: 'price' });
		expect(first.work).toHaveBeenCalledOnce();
		expect(second.work).not.toHaveBeenCalled();
	});

	it.each([
		['two keys', DB, 'amazon-uk:B0TESTPLN2'],
		['two databases', {}, KEY]
	])('%s are two checks', async (_, db, key) => {
		const registry = checks();
		const first = running();
		const second = running();

		const a = registry.run(DB, KEY, first.work);
		const b = registry.run(db, key, second.work);
		expect(first.work).toHaveBeenCalledOnce();
		expect(second.work).toHaveBeenCalledOnce();

		first.end.resolve('one');
		second.end.resolve('two');
		await expect(a).resolves.toEqual({ joined: false, late: false, value: 'one' });
		await expect(b).resolves.toEqual({ joined: false, late: false, value: 'two' });
	});

	it('answers at the limit', async () => {
		expect(ADD_ANSWER_MS).toBe(50_000);
		const answer = watchAnswer(checks().run(DB, KEY, running().work));

		await vi.advanceTimersByTimeAsync(49_999);
		expect(answer).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(answer).toHaveBeenCalledExactlyOnceWith({ joined: false, late: true, running: true });
	});

	it('joining does not restart the clock', async () => {
		const registry = checks();
		const { work } = running();
		void registry.run(DB, KEY, work);
		await vi.advanceTimersByTimeAsync(40_000);
		const joined = watchAnswer(registry.run(DB, KEY, work));

		await vi.advanceTimersByTimeAsync(9_999);
		expect(joined).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(joined).toHaveBeenCalledExactlyOnceWith({ joined: true, late: true, running: true });

		// Past the limit the check still runs: joining it is answered at once.
		await expect(registry.run(DB, KEY, work)).resolves.toEqual({
			joined: true,
			late: true,
			running: true
		});
		expect(work).toHaveBeenCalledOnce();
	});

	it('dropped before it starts', async () => {
		const registry = checks();
		const { work, turn, check, began } = queued();
		const first = watchAnswer(registry.run(DB, KEY, work));
		const second = watchAnswer(registry.run(DB, KEY, work));

		await vi.advanceTimersByTimeAsync(ADD_ANSWER_MS);
		expect(first).toHaveBeenCalledExactlyOnceWith({ joined: false, late: true, running: false });
		expect(second).toHaveBeenCalledExactlyOnceWith({ joined: true, late: true, running: false });

		turn.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(began).toHaveBeenCalledExactlyOnceWith(null);
		expect(check).not.toHaveBeenCalled();
	});

	it('running is not dropped', async () => {
		const registry = checks();
		const end = deferred<string>();
		const turn = deferred();
		const kept = vi.fn();
		const answer = watchAnswer(
			registry.run(DB, KEY, async (begin) => {
				await turn.promise;
				kept(await begin(() => end.promise));
				return 'done';
			})
		);

		// Its turn comes just before the limit.
		await vi.advanceTimersByTimeAsync(ADD_ANSWER_MS - 1);
		turn.resolve();
		await vi.advanceTimersByTimeAsync(1);
		expect(answer).toHaveBeenCalledExactlyOnceWith({ joined: false, late: true, running: true });

		end.resolve('price');
		await vi.advanceTimersByTimeAsync(0);
		expect(kept).toHaveBeenCalledExactlyOnceWith('price');
	});

	describe('the key is free again', () => {
		/** Whether the key's next caller starts a check of its own. */
		async function isFree(registry: ReturnType<typeof checks>) {
			const work = vi.fn(async () => 'next');
			const answer = await registry.run(DB, KEY, work);
			return work.mock.calls.length === 1 && !answer.joined;
		}

		it('after an answer', async () => {
			const registry = checks();
			await registry.run(DB, KEY, async () => 'price');
			await expect(isFree(registry)).resolves.toBe(true);
		});

		it.each([
			['rejects', () => Promise.reject(new Error('boom'))],
			[
				'throws at once',
				() => {
					throw new Error('boom');
				}
			]
		])('after work that %s, which every caller sees', async (_, work) => {
			const registry = checks();
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});
			const answers = await Promise.allSettled([
				registry.run(DB, KEY, work),
				registry.run(DB, KEY, work)
			]);
			expect(answers).toEqual([
				{ status: 'rejected', reason: new Error('boom') },
				{ status: 'rejected', reason: new Error('boom') }
			]);
			expect(log).not.toHaveBeenCalled();
			await expect(isFree(registry)).resolves.toBe(true);
		});

		it('after a running check ends past the limit, and not before', async () => {
			const registry = checks();
			const { work, end } = running();
			void registry.run(DB, KEY, work);
			await vi.advanceTimersByTimeAsync(ADD_ANSWER_MS);
			await expect(isFree(registry)).resolves.toBe(false);

			end.resolve('price');
			await vi.advanceTimersByTimeAsync(0);
			await expect(isFree(registry)).resolves.toBe(true);
		});

		it('after a drop, and the dropped check ending leaves the next one its key', async () => {
			const registry = checks();
			const dropped = queued();
			void registry.run(DB, KEY, dropped.work);
			await vi.advanceTimersByTimeAsync(ADD_ANSWER_MS);

			const next = running();
			void registry.run(DB, KEY, next.work);
			expect(next.work).toHaveBeenCalledOnce();

			dropped.turn.resolve();
			await vi.advanceTimersByTimeAsync(0);
			expect(dropped.began).toHaveBeenCalledOnce();
			const third = running();
			void registry.run(DB, KEY, third.work);
			expect(third.work).not.toHaveBeenCalled();
		});
	});

	it('a rejection after the limit is logged without its message, not unhandled', async () => {
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const registry = checks();
			const { work, end } = running();
			const answer = watchAnswer(registry.run(DB, KEY, work));
			await vi.advanceTimersByTimeAsync(ADD_ANSWER_MS);

			end.reject(new Error('secret text'));
			await vi.advanceTimersByTimeAsync(0);
			// Node reports an unhandled rejection only after a real turn of the event loop.
			vi.useRealTimers();
			await new Promise((resolve) => setImmediate(resolve));

			expect(unhandled).not.toHaveBeenCalled();
			expect(answer).toHaveBeenCalledExactlyOnceWith({ joined: false, late: true, running: true });
			expect(log).toHaveBeenCalledExactlyOnceWith(
				expect.stringMatching(/^\[first-check\] failed after its add was answered: Error\n {4}at /)
			);
			expect(log.mock.calls[0][0]).not.toContain('secret text');
		} finally {
			process.off('unhandledRejection', unhandled);
		}
	});

	it.each([
		['an answer', async () => 'price'],
		['a rejection', () => Promise.reject(new Error('boom'))]
	])('no timer left after %s', async (_, work) => {
		const answer = checks().run(DB, KEY, work);
		expect(vi.getTimerCount()).toBe(1);
		await Promise.allSettled([answer]);
		expect(vi.getTimerCount()).toBe(0);
	});
});
