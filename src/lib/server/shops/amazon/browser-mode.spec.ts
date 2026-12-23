import { afterEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_FIRST_MS, createWallMemory } from './browser-mode.ts';

const HOUR = 60 * 60 * 1000;

/** A monotonic clock the test moves by hand. */
function manualClock(start = 0) {
	let at = start;
	return {
		now: () => at,
		advance(ms: number) {
			at += ms;
		}
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('wall memory', () => {
	it('the window is 24 hours', () => {
		expect(BROWSER_FIRST_MS).toBe(24 * HOUR);
	});

	it('starts with plain fetch (a restart forgets the wall)', () => {
		for (const start of [0, 1, 1000, 30 * HOUR]) {
			const clock = manualClock(start);
			const memory = createWallMemory({ now: clock.now });

			expect(memory.browserFirst()).toBe(false);
			clock.advance(HOUR);
			expect(memory.browserFirst()).toBe(false);
		}
	});

	it('24 hours exactly: browser-first until the last millisecond, plain fetch from then', () => {
		const clock = manualClock(1000);
		const memory = createWallMemory({ now: clock.now });

		memory.markWalled();
		expect(memory.browserFirst()).toBe(true);
		clock.advance(BROWSER_FIRST_MS - 1);
		expect(memory.browserFirst()).toBe(true);
		clock.advance(1);
		expect(memory.browserFirst()).toBe(false);
	});

	it('a later plain wall starts a fresh 24 hours from itself', () => {
		const clock = manualClock();
		const memory = createWallMemory({ now: clock.now });

		memory.markWalled();
		clock.advance(BROWSER_FIRST_MS);
		expect(memory.browserFirst()).toBe(false);
		memory.markWalled();
		clock.advance(BROWSER_FIRST_MS - 1);
		expect(memory.browserFirst()).toBe(true);
		clock.advance(1);
		expect(memory.browserFirst()).toBe(false);
	});

	it('two memories are independent', () => {
		const clock = manualClock();
		const walled = createWallMemory({ now: clock.now });
		const fresh = createWallMemory({ now: clock.now });

		walled.markWalled();

		expect(walled.browserFirst()).toBe(true);
		expect(fresh.browserFirst()).toBe(false);
	});

	it('the default clock is performance.now, read at each call', () => {
		const now = vi.spyOn(performance, 'now').mockReturnValue(5000);
		const memory = createWallMemory();

		memory.markWalled();
		now.mockReturnValue(5000 + BROWSER_FIRST_MS - 1);
		expect(memory.browserFirst()).toBe(true);
		now.mockReturnValue(5000 + BROWSER_FIRST_MS);
		expect(memory.browserFirst()).toBe(false);
	});

	it('the system clock does not move the window', () => {
		const start = new Date('2026-12-12T10:00:00Z').getTime();
		vi.setSystemTime(start);
		const memory = createWallMemory();

		memory.markWalled();
		vi.setSystemTime(start + 48 * HOUR);
		expect(memory.browserFirst()).toBe(true);
		vi.setSystemTime(start - 48 * HOUR);
		expect(memory.browserFirst()).toBe(true);
	});
});
