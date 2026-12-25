import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { isActionFailure } from '@sveltejs/kit';
import type { ComponentProps } from 'svelte';
import { render } from 'svelte/server';
import { saveChannel } from '#lib/server/alerts/channels.ts';
import { setAlertsKey } from '#lib/server/alerts/crypto.ts';
import {
	publishBrowserBridge,
	publishBrowserOff,
	type BrowserBridge
} from '#lib/server/browser-bridge.ts';
import { captchaGate } from '#lib/server/captcha/wait.ts';
import { dueWatches } from '#lib/server/checks.ts';
import { captchaWait, pricePoint, watch } from '#lib/server/db/schema.ts';
import type { checkUrl } from '#lib/server/shops/index.ts';
import { failure, type CheckResult } from '#lib/server/shops/types.ts';
import { createTestDb, type TestDb } from '#lib/server/testing/test-db.ts';
import { ALREADY_WATCHED, SHORT_LINK_TOO_LATE } from '#lib/server/watches.ts';
import Page from './+page.svelte';

// The route's db is a fresh migrated temp SQLite; its shop keeps the real offline
// identify but checkUrl is a stub, so nothing here can reach amazon.co.uk (r-01).
const state = vi.hoisted(() => ({
	h: null as TestDb | null,
	checkUrl: null as unknown as Mock<typeof checkUrl>,
	intervalHours: undefined as string | undefined
}));
vi.mock('$app/env/private', () => ({
	get CHECK_INTERVAL_HOURS() {
		return state.intervalHours;
	}
}));
vi.mock('#lib/server/db/index.ts', () => ({
	get db() {
		return state.h!.db;
	}
}));
vi.mock('#lib/server/shops/index.ts', async (importOriginal) => ({
	...(await importOriginal<object>()),
	checkUrl: (...args: Parameters<typeof checkUrl>) => state.checkUrl(...args)
}));

const { load, actions } = await import('./+page.server.ts');

type Event = Parameters<typeof load>[0];
type Card = {
	id: string;
	label: string;
	status: { nextDueAt: Date | null };
	sparkline: { path: string } | null;
	sparklineLabel: string | null;
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const CHECKED_AT = new Date('2026-11-01T09:30:00Z');

/** No signed-in user anywhere: the install's data is everyone's who can reach it. */
function event(form?: Record<string, string>): Event {
	const body = new URLSearchParams(form ?? {});
	return {
		locals: {},
		request: new Request('http://localhost/?/add', { method: 'POST', body })
	} as unknown as Event;
}

async function cards() {
	return ((await load(event())) as { watches: Card[] }).watches;
}

async function card(id: string) {
	const found = (await cards()).find((c) => c.id === id);
	if (found === undefined) throw new Error(`no card ${id}`);
	return found;
}

function addPoints(watchId: string, points: [daysAgo: number, pricePence: number][]) {
	return state.h!.db.insert(pricePoint).values(
		points.map(([daysAgo, pricePence]) => ({
			id: `${watchId}-${daysAgo}`,
			watchId,
			pricePence,
			checkedAt: new Date(Date.now() - daysAgo * DAY)
		}))
	);
}

const BRIDGE_KEY = Symbol.for('price-check.browser');
const OFF_KEY = Symbol.for('price-check.browser-off');
const WAITING_PAGE = 'https://www.amazon.co.uk/dp/B0WAITING1';

/** Makes this the desktop app, whose solve window opens or not. */
function publishDesktop(opens = true) {
	const openWindow = vi.fn<NonNullable<BrowserBridge['openSolveWindow']>>(async () => opens);
	publishBrowserBridge({
		load: () => Promise.reject(new Error('no page is loaded here')),
		openSolveWindow: openWindow
	});
	return openWindow;
}

const seedWait = () =>
	state
		.h!.db.insert(captchaWait)
		.values({ shop: 'amazon-uk', pageUrl: WAITING_PAGE, startedAt: new Date() });

/** Two watches, w1 and w2, both last checked at CHECKED_AT. */
async function seed() {
	const row = (id: string, productId: string, title: string) => ({
		id,
		shop: 'amazon-uk',
		productId,
		canonicalUrl: `https://www.amazon.co.uk/dp/${productId}`,
		title,
		pricePence: 129900,
		lastCheckedAt: CHECKED_AT
	});
	await state
		.h!.db.insert(watch)
		.values([row('w1', 'B0KETTLE01', 'Kettle'), row('w2', 'B0TOASTER1', 'Toaster')]);
}

beforeEach(async () => {
	state.h = await createTestDb();
	state.checkUrl = vi.fn<typeof checkUrl>();
	state.intervalHours = undefined;
});
afterEach(() => {
	Reflect.deleteProperty(globalThis, BRIDGE_KEY);
	Reflect.deleteProperty(globalThis, OFF_KEY);
	state.h!.dispose();
});

describe('load', () => {
	it('fresh install', async () => {
		// No login, no redirect, no account: the empty watchlist straight away.
		await expect(load(event())).resolves.toEqual({
			captchaWaiting: false,
			sandboxOff: false,
			watches: []
		});
	});

	it('load', async () => {
		await seed();
		const data = (await load(event())) as {
			watches: { id: string; label: string; price: string }[];
		};
		expect(
			data.watches
				.map(({ id, label, price }) => ({ id, label, price }))
				.sort((a, b) => a.id.localeCompare(b.id))
		).toEqual([
			{ id: 'w1', label: 'Kettle', price: '£1,299.00' },
			{ id: 'w2', label: 'Toaster', price: '£1,299.00' }
		]);
	});

	it('carries no nav data (the layout owns the header)', async () => {
		const data = (await load(event())) as Record<string, unknown>;
		expect(Object.keys(data)).toStrictEqual(['captchaWaiting', 'sandboxOff', 'watches']);
	});

	it('status interval', async () => {
		await seed();
		state.intervalHours = '12';
		expect((await card('w1')).status.nextDueAt).toEqual(new Date(CHECKED_AT.getTime() + 12 * HOUR));

		state.intervalHours = undefined;
		expect((await card('w1')).status.nextDueAt).toEqual(new Date(CHECKED_AT.getTime() + 6 * HOUR));
	});

	it('matches scheduler', async () => {
		await seed();
		const nextDueAt = (await card('w1')).status.nextDueAt as Date;
		const dueAt = async (at: Date) =>
			(await dueWatches(state.h!.db, at, 6 * HOUR)).map((due) => due.id);

		expect(await dueAt(nextDueAt)).toContain('w1');
		expect(await dueAt(new Date(nextDueAt.getTime() - 1))).not.toContain('w1');
	});

	it('sparkline per watch', async () => {
		await seed();
		await addPoints('w1', [
			[40, 9900],
			[20, 2000],
			[10, 1800]
		]);
		await addPoints('w2', [[5, 100]]);

		const kettle = await card('w1');
		expect(kettle.sparkline?.path.match(/[ML]/g)).toHaveLength(2);
		expect(kettle.sparklineLabel).toBe('30-day prices, lowest £18.00, highest £20.00');
		expect((await card('w2')).sparkline?.path.match(/[ML]/g)).toHaveLength(1);
	});

	it('no sparkline without recent prices', async () => {
		await seed();
		await addPoints('w1', [[40, 9900]]);

		expect(await card('w1')).toEqual(
			expect.objectContaining({ sparkline: null, sparklineLabel: null })
		);
	});
});

describe('captcha', () => {
	const statusOf = async (id: string) =>
		(await card(id)).status as unknown as { text: string; failed: boolean };
	const block = () => state.h!.db.update(watch).set({ lastCheckReason: 'blocked' });

	it('waits only in the desktop app, and only with a row', async () => {
		const waiting = async () =>
			((await load(event())) as { captchaWaiting: boolean }).captchaWaiting;
		await seedWait();
		expect(await waiting()).toBe(false);
		publishDesktop();
		expect(await waiting()).toBe(true);
		await state.h!.db.delete(captchaWait);
		expect(await waiting()).toBe(false);
	});

	it('with the sandbox off an earlier wait shows no captcha, and a blocked card says so', async () => {
		await seed();
		await block();
		await seedWait();
		publishBrowserOff('no_sandbox');
		expect(await load(event())).toMatchObject({ captchaWaiting: false, sandboxOff: true });
		expect((await statusOf('w1')).text).toContain('Blocked by Amazon');
	});

	it('with a browser the page is not told of a sandbox that is off', async () => {
		publishDesktop();
		await seedWait();
		expect(await load(event())).toMatchObject({ captchaWaiting: true, sandboxOff: false });
	});

	it('a card reads as blocked only while a captcha waits', async () => {
		await seed();
		await block();
		publishDesktop();
		await seedWait();
		expect((await statusOf('w1')).text).toContain('Blocked by Amazon');
		await state.h!.db.delete(captchaWait);
		expect(await statusOf('w1')).toMatchObject({ failed: false });
		expect((await statusOf('w1')).text).not.toMatch(/blocked/i);
		expect((await card('w1')) as unknown).toMatchObject({ failure: { reason: 'waiting' } });
	});

	it('nothing posted decides the URL', async () => {
		const openWindow = publishDesktop();
		await seedWait();
		const posted = { url: 'https://evil.example/', pageUrl: 'https://evil.example/' };
		expect(await actions.solve!(event(posted))).toEqual({ asked: true });
		expect(openWindow).toHaveBeenCalledExactlyOnceWith(WAITING_PAGE, expect.any(Function));
	});

	it('stale button: with no captcha waiting nothing opens', async () => {
		const openWindow = publishDesktop();
		expect(await actions.solve!(event())).toEqual({ asked: true });
		expect(openWindow).not.toHaveBeenCalled();
	});

	it('could not open', async () => {
		publishDesktop(false);
		await seedWait();
		const refused = await actions.solve!(event());
		expect(isActionFailure(refused)).toBe(true);
		expect(refused).toMatchObject({
			status: 503,
			data: { solveMessage: 'The captcha window did not open. Try again.' }
		});
	});
});

describe('product pictures', () => {
	const IMAGE = 'https://m.media-amazon.com/images/I/kettle.jpg';

	/** The page's data and the HTML the server makes of it. Nothing requests the picture. */
	async function shown() {
		const data = await load(event());
		const props = { data, form: null, params: {} } as unknown as ComponentProps<typeof Page>;
		return { data: JSON.stringify(data), html: render(Page, { props }).body };
	}

	beforeEach(async () => {
		await seed();
		await state.h!.db.update(watch).set({ imageUrl: IMAGE });
	});

	it('with the sandbox off neither the data nor the HTML holds an image address', async () => {
		publishBrowserOff('no_sandbox');
		const { data, html } = await shown();
		expect(data).not.toContain('media-amazon');
		expect(html).not.toContain('media-amazon');
		expect(html).not.toContain('<img');
		// The cards themselves are still there.
		expect(html).toContain('Kettle');
		expect(html).toContain('Toaster');
	});

	it('with the sandbox on every card shows its picture', async () => {
		publishDesktop();
		const { html } = await shown();
		expect(html.split(`<img src="${IMAGE}"`)).toHaveLength(3);
	});
});

describe('actions.add', () => {
	it('held add', async () => {
		publishDesktop();
		await seedWait();
		const url = 'https://www.amazon.co.uk/dp/B0HELDADD1';
		expect(await actions.add!(event({ url, target: '20' }))).toEqual({
			saved: `Saved ${url}. It will be checked once the captcha is solved.`
		});
		expect(state.checkUrl).not.toHaveBeenCalled();
		expect(await cards()).toHaveLength(1);
	});

	it('add refusals', async () => {
		const badTarget = await actions.add!(
			event({ url: 'https://www.amazon.com/dp/B000000000', target: '24.999' })
		);
		expect(isActionFailure(badTarget)).toBe(true);
		expect(badTarget).toMatchObject({
			status: 400,
			data: {
				field: 'target',
				message: 'Enter a price in pounds, like 24.99',
				url: 'https://www.amazon.com/dp/B000000000',
				target: '24.999'
			}
		});

		const unsupported = await actions.add!(
			event({ url: 'https://www.amazon.com/dp/B000000000', target: '' })
		);
		expect(unsupported).toMatchObject({
			status: 400,
			data: {
				field: 'url',
				message: 'unsupported URL',
				url: 'https://www.amazon.com/dp/B000000000',
				target: ''
			}
		});

		const missing = await actions.add!(event({}));
		expect(missing).toMatchObject({ status: 400, data: { field: 'url', url: '', target: '' } });
		expect(state.checkUrl).not.toHaveBeenCalled();
	});

	it('add alerts', async () => {
		// Global fetch is stubbed for ntfy; the shop check is the checkUrl stub.
		const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
		vi.stubGlobal('fetch', fetch);
		try {
			const key = randomBytes(32);
			setAlertsKey(key);
			await saveChannel(state.h!.db, key, 'ntfy', { topic: 'https://ntfy.sh/route-topic' });
			state.checkUrl.mockResolvedValueOnce({
				ok: true,
				shop: 'amazon-uk',
				productId: 'B0CHEAPNOW',
				canonicalUrl: 'https://www.amazon.co.uk/dp/B0CHEAPNOW',
				title: 'Cheap Now',
				pricePence: 1800,
				imageUrl: null
			});

			await actions.add!(event({ url: 'https://www.amazon.co.uk/dp/B0CHEAPNOW', target: '20' }));

			expect(fetch).toHaveBeenCalledOnce();
			const [target, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
			expect(target).toBe('https://ntfy.sh/');
			expect(JSON.parse(String(init.body))).toMatchObject({
				topic: 'route-topic',
				title: 'Price drop: Cheap Now'
			});
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('add success', async () => {
		const ok: CheckResult = {
			ok: true,
			shop: 'amazon-uk',
			productId: 'B0NEWPROD1',
			canonicalUrl: 'https://www.amazon.co.uk/dp/B0NEWPROD1',
			title: 'New Blender',
			pricePence: 4999,
			imageUrl: null
		};
		state.checkUrl.mockResolvedValueOnce(ok);

		const result = await actions.add!(
			event({ url: 'https://www.amazon.co.uk/dp/B0NEWPROD1?tag=x', target: '40' })
		);

		expect(result).toEqual({ added: 'New Blender' });
		expect(state.checkUrl).toHaveBeenCalledExactlyOnceWith(
			'https://www.amazon.co.uk/dp/B0NEWPROD1?tag=x',
			undefined
		);
		// On a fresh install, the added watch is the whole list.
		const data = (await load(event())) as { watches: { label: string; target: string }[] };
		expect(data.watches.map((w) => [w.label, w.target])).toEqual([['New Blender', '£40.00']]);

		// A stored failure is labelled by its canonical URL.
		state.checkUrl.mockResolvedValueOnce(failure('blocked', 'captcha', 'wall'));
		expect(
			await actions.add!(event({ url: 'https://www.amazon.co.uk/dp/B0FAILED01', target: '' }))
		).toEqual({ added: 'https://www.amazon.co.uk/dp/B0FAILED01' });
		expect(await cards()).toHaveLength(2);
	});

	it('a short link to a watched product stops there', async () => {
		await seed();
		// As the real one does: the link leads to the product, then its page is asked for.
		const page = vi.fn();
		state.checkUrl.mockImplementation(async (_url, options) => {
			await options?.onProduct?.({
				shop: 'amazon-uk',
				productId: 'B0KETTLE01',
				canonicalUrl: 'https://www.amazon.co.uk/dp/B0KETTLE01'
			});
			page();
			return failure('blocked', 'captcha', 'wall');
		});

		expect(
			await actions.add!(event({ url: 'https://amzn.eu/d/0abcdef', target: '' }))
		).toMatchObject({ status: 400, data: { field: 'url', message: ALREADY_WATCHED } });
		expect(state.checkUrl).toHaveBeenCalledOnce();
		expect(page).not.toHaveBeenCalled();
		expect(await cards()).toHaveLength(2);
	});
});

describe('actions.add at the time limit', () => {
	const URL_ = 'https://www.amazon.co.uk/dp/B0QUEUED01';
	/** Every add must have its answer by now (c-3). */
	const ANSWERED_BY = 60_000;
	const SAVED = { saved: `Saved ${URL_}. It will be checked when its turn comes.` };
	/** Ends whatever a test left waiting, so that nothing outlives its database. */
	let end: () => void;

	beforeEach(() => {
		// Only the timers: the database and flush() need the real event loop.
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	});
	afterEach(async () => {
		end();
		await flush();
		vi.useRealTimers();
	});

	/** Lets everything that waits for no timer finish. */
	async function flush() {
		for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
	}

	/** Posts the add form and gives its answer once the limit has passed. */
	async function addAtLimit(form: Record<string, string>) {
		const seen = vi.fn<(answer: unknown) => void>();
		void Promise.resolve(actions.add!(event(form))).then(seen);
		await flush();
		await vi.advanceTimersByTimeAsync(ANSWERED_BY);
		await flush();
		expect(seen).toHaveBeenCalledOnce();
		return seen.mock.calls[0][0];
	}

	/** The desktop app with another check under way, so that an add's own has to queue. */
	function holdLane() {
		publishDesktop();
		void captchaGate(state.h!.db).run(
			'amazon-uk',
			() => WAITING_PAGE,
			() => new Promise<null>((resolve) => (end = () => resolve(null)))
		);
	}

	/** A shop that does not answer until the test ends. */
	function holdShop() {
		state.checkUrl.mockReturnValue(
			new Promise((resolve) => (end = () => resolve(failure('blocked', 'test over', 'wall'))))
		);
	}

	it('queued add', async () => {
		holdLane();
		expect(await addAtLimit({ url: URL_, target: '20' })).toEqual(SAVED);
		expect(state.checkUrl).not.toHaveBeenCalled();
		expect(await cards()).toHaveLength(1);
	});

	it('queued add, its check already running', async () => {
		holdShop();
		expect(await addAtLimit({ url: URL_, target: '' })).toEqual(SAVED);
		expect(state.checkUrl).toHaveBeenCalledOnce();
		expect(await cards()).toHaveLength(1);
	});

	it('queued add, made again after its watch was deleted', async () => {
		holdShop();
		await addAtLimit({ url: URL_, target: '' });
		await state.h!.db.delete(watch);
		expect(await addAtLimit({ url: URL_, target: '' })).toEqual(SAVED);
		expect(state.checkUrl).toHaveBeenCalledOnce();
		expect(await cards()).toHaveLength(1);
	});

	it('short link asks again', async () => {
		holdLane();
		const typed = { url: 'https://amzn.eu/d/0abcdef', target: '24.99' };
		const refused = await addAtLimit(typed);
		expect(isActionFailure(refused)).toBe(true);
		expect(refused).toMatchObject({
			status: 400,
			data: { field: 'url', message: SHORT_LINK_TOO_LATE, ...typed }
		});
		expect(await cards()).toEqual([]);
	});
});
