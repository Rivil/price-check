import { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import { parse } from 'node-html-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	publishBrowserBridge,
	type BrowserBridge,
	type BrowserLoadOptions,
	type BrowserPage,
	type BrowserRefusal,
	type CaptchaReading
} from '../../browser-bridge.ts';
import { createRateLimitedClient, MAX_PAGE_BYTES, type FetchLike } from '../http-client.ts';
import { checkUrl, getSharedClient } from '../index.ts';
import { guardedParse, type GuardOptions } from '../parse-guard.ts';
import type {
	CheckDeps,
	CheckResult,
	ShopClient,
	ShopClientErrorKind,
	ShopRequestOptions,
	ShopResponse,
	ShopSlotOptions
} from '../types.ts';
import {
	amazonAdapter,
	BROWSER_LOAD_TIMEOUT_MS,
	createAmazonAdapter,
	MAX_CAPTCHA_IMAGES,
	REQUEST_HEADERS
} from './adapter.ts';
import { BROWSER_FIRST_MS } from './browser-mode.ts';
import { classifyProductPage } from './classify.ts';
import { FIXTURES } from './fixtures/manifest.ts';
import { clickThroughUrl } from './wall.ts';

// The real parser, counted: every fetched body must be parsed exactly once.
vi.mock('node-html-parser', async (importOriginal) => {
	const real = await importOriginal<typeof import('node-html-parser')>();
	return { ...real, parse: vi.fn(real.parse) };
});
const parseSpy = vi.mocked(parse);

const fixtures = Object.fromEntries(
	Object.entries(
		// Stryker disable next-line all: import.meta.glob needs literal args for Vite's static transform
		import.meta.glob<string>('./fixtures/*.html', { query: '?raw', import: 'default', eager: true })
	).map(([path, html]) => [path.replace(/^\.\/fixtures\//, '').replace(/\.html$/, ''), html])
);

const PLAIN_ASIN = 'B0TESTPLN1';
const PLAIN_URL = `https://www.amazon.co.uk/dp/${PLAIN_ASIN}`;
/** What the adapter requests: the canonical URL plus psc=1, so variants resolve. */
const PLAIN_FETCH = `${PLAIN_URL}?psc=1`;

type Reply =
	| { status: number; body?: string | null; location?: string; url?: string; setCookies?: string[] }
	| Error;

function clientError(kind: ShopClientErrorKind) {
	return Object.assign(new Error(kind), { kind });
}

/**
 * A fake client answering from a URL table; it records every call and never touches
 * the network. Unless the request is 'manual', a reply with a Location is followed
 * as the real client does, one hop at a time, each hop asked of allowRedirect first
 * (a request without one follows anywhere); a refused hop rejects 'redirect_refused'
 * and is never requested. fetched() lists every URL requested, hops included.
 */
function fakeClient(replies: Record<string, Reply | Reply[]> = {}) {
	const fetched: string[] = [];
	const answer = (url: string): Exclude<Reply, Error> => {
		fetched.push(url);
		const entry = replies[url];
		// An array answers one call each, in order; running out is an unexpected request.
		const reply = Array.isArray(entry) ? entry.shift() : entry;
		if (reply === undefined) throw new Error(`unexpected request to ${url}`);
		if (reply instanceof Error) throw reply;
		return reply;
	};
	const request = vi.fn(
		async (url: string, options?: ShopRequestOptions): Promise<ShopResponse> => {
			const allowRedirect = options?.allowRedirect ?? (() => true);
			let current = url;
			let reply = answer(current);
			while (options?.redirect !== 'manual' && reply.location !== undefined) {
				const next = new URL(reply.location, current).href;
				if (!allowRedirect(next)) throw clientError('redirect_refused');
				current = next;
				reply = answer(current);
			}
			const headers = new Headers();
			if (reply.location !== undefined) headers.set('location', reply.location);
			for (const cookie of reply.setCookies ?? []) headers.append('set-cookie', cookie);
			return { status: reply.status, url: reply.url ?? current, headers, body: reply.body ?? null };
		}
	);
	const client: ShopClient = { request };
	return {
		client,
		request,
		urls: () => request.mock.calls.map(([url]) => url),
		fetched: () => [...fetched]
	};
}

const plainPage = (): Reply => ({ status: 200, body: fixtures['synthetic-plain'] });

/** node-html-parser is quadratic on unclosed tags: seconds unguarded, far over a 10 ms guard. */
const PATHOLOGICAL = '<div>'.repeat(30_000);

/** `inner` inside `depth` nested elements. */
const nested = (open: string, close: string, depth: number, inner = '') =>
	open.repeat(depth) + inner + close.repeat(depth);

type SlowPage = {
	html: string;
	status?: number;
	/** The query of the parsed page that takes SLOW_QUERY_MS, and which use of it does. */
	slowQuery?: { selector: string; use: number };
};

const ROBOT_FORM = 'form[action*="validateCaptcha"]';

/** Pages that parse in milliseconds and take seconds to read, for each part of the reading. */
const SLOW_TO_READ: Record<string, SlowPage> = {
	'robot check': {
		html: fixtures['synthetic-plain'],
		slowQuery: { selector: ROBOT_FORM, use: 1 }
	},
	'wall form': {
		html: fixtures['synthetic-captcha'],
		slowQuery: { selector: 'form', use: 1 }
	},
	// Really slow: every nested element is searched for all that is inside it.
	variants: {
		html: `<div id="twister">${nested('<ul><li>', '</li></ul>', 1500, '<ul><li class="swatchSelect"></li></ul>')}</div>`
	},
	price: {
		html: nested(
			'<div id="corePrice_feature_div">',
			'</div>',
			200,
			'<i class="a-price"></i>'.repeat(4000)
		)
	}
};
/**
 * A 404 on the product's own URL proves, given time, that the captcha is gone. The first
 * look for the robot check's form is the check itself, the second is the proof's.
 */
const SLOW_PROOF: SlowPage = {
	html: '<p>Not here</p>',
	status: 404,
	slowQuery: { selector: ROBOT_FORM, use: 2 }
};
/** Far over the parse of those pages, far under their reading. */
const SLOW_TO_READ_LIMIT_MS = 200;
/** Ends by itself, so that a missing limit fails the test and doesn't hang it. */
const SLOW_QUERY_MS = 2000;

/** Runs act with the parser giving `page` a parsed tree whose slowQuery is slow. */
async function withSlowQuery<T>(page: SlowPage, act: () => Promise<T>): Promise<T> {
	const { html, slowQuery } = page;
	const real = parseSpy.getMockImplementation();
	if (slowQuery === undefined || real === undefined) return act();
	parseSpy.mockImplementation((body, options) => {
		const root = real(body, options);
		if (body !== html) return root;
		let uses = 0;
		const wait = (selector: string) => {
			if (selector !== slowQuery.selector || ++uses !== slowQuery.use) return;
			const stop = performance.now() + SLOW_QUERY_MS;
			while (performance.now() < stop);
		};
		const one = root.querySelector.bind(root);
		const all = root.querySelectorAll.bind(root);
		root.querySelector = (selector: string) => (wait(selector), one(selector));
		root.querySelectorAll = (selector: string) => (wait(selector), all(selector));
		return root;
	});
	try {
		return await act();
	} finally {
		parseSpy.mockImplementation(real);
	}
}

/**
 * The guard for an adapter that is served a page which outruns it, PATHOLOGICAL unless
 * told otherwise. It stays on the default limit until serve() hands that page over, then
 * drops to `timeoutMs`: an ordinary or wall page read before it can take over 10 ms on a
 * busy machine. Call serve() from a getter, so it runs when the page is read and not when
 * the replies are listed.
 */
function outrunGuard(html = PATHOLOGICAL, timeoutMs = 10) {
	const guard: GuardOptions = {};
	return {
		guard,
		serve() {
			guard.timeoutMs = timeoutMs;
			return html;
		}
	};
}

describe('amazonAdapter', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it('unsupported', async () => {
		const { client, request } = fakeClient();

		for (const input of [
			'https://www.amazon.com/dp/B0ABC12345',
			'https://www.amazon.de/dp/B0ABC12345',
			'https://shop.example/p/1',
			'https://www.amazon.co.uk/s?k=tv',
			'garbage'
		]) {
			expect(await checkUrl(input, { client }), input).toStrictEqual({
				ok: false,
				reason: 'unsupported',
				message: 'unsupported URL',
				stage: 'url'
			});
		}
		expect(request).toHaveBeenCalledTimes(0);
	});

	it('identify', () => {
		const ASIN = 'B0ABC12345';
		const canonicalUrl = `https://www.amazon.co.uk/dp/${ASIN}`;
		for (const input of [
			`https://www.amazon.co.uk/dp/${ASIN}`,
			`https://www.amazon.co.uk/gp/product/${ASIN}?psc=1`,
			`https://www.amazon.co.uk/Some-Product-Title/dp/${ASIN}/ref=sr_1_1?tag=x-21&th=1`,
			`https://amazon.co.uk/dp/${ASIN}`,
			`http://smile.amazon.co.uk/dp/${ASIN}?ref_=x`
		]) {
			expect(amazonAdapter.identify?.(new URL(input)), input).toStrictEqual({
				productId: ASIN,
				canonicalUrl
			});
		}
		for (const input of ['https://amzn.eu/d/abc1234', 'https://amzn.to/3xYzAbc']) {
			expect(amazonAdapter.identify?.(new URL(input)), input).toBeNull();
		}
	});

	it('identify is offline', async () => {
		// A fresh module graph in which every http-client function throws and is
		// recorded: creating a client (getSharedClient, createRateLimitedClient) or
		// reading its config fails at the call, and fetch is trapped as well.
		const calls: string[] = [];
		vi.resetModules();
		vi.doMock('../http-client.ts', async (importOriginal) => {
			const real = await importOriginal<Record<string, unknown>>();
			const trapped: Record<string, unknown> = { ...real };
			for (const [name, value] of Object.entries(real)) {
				if (typeof value === 'function' && name !== 'ClientError') {
					trapped[name] = (...args: unknown[]) => {
						calls.push(name);
						throw new Error(`identify reached http-client ${name}(${args.length} args)`);
					};
				}
			}
			return trapped;
		});
		const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
			calls.push('fetch');
			throw new Error('identify must not make a request');
		});
		try {
			const { amazonAdapter: fresh } = await import('./adapter.ts');
			const { createShopRegistry: freshRegistry } = await import('../registry.ts');
			const registry = freshRegistry([fresh]);

			expect(registry.identify('https://www.amazon.co.uk/dp/B0ABC12345?tag=x')).toStrictEqual({
				kind: 'product',
				shop: 'amazon-uk',
				productId: 'B0ABC12345',
				canonicalUrl: 'https://www.amazon.co.uk/dp/B0ABC12345'
			});
			expect(registry.identify('https://amzn.eu/d/abc1234')).toStrictEqual({
				kind: 'needs_check',
				shop: 'amazon-uk'
			});
			expect(fresh.identify?.(new URL('https://amzn.to/3xYzAbc'))).toBeNull();

			// Let any fire-and-forget request reach fetch before asserting.
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(calls).toEqual([]);
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			vi.doUnmock('../http-client.ts');
			vi.resetModules();
		}
	});

	it('canonical fetch', async () => {
		const { client, urls } = fakeClient({ [PLAIN_FETCH]: plainPage() });

		const result = await checkUrl(
			`https://www.amazon.co.uk/Acme-Water-Bottle/dp/${PLAIN_ASIN}?tag=x-21&psc=1`,
			{ client }
		);

		expect(result).toMatchObject({ ok: true, productId: PLAIN_ASIN, pricePence: 1999 });
		expect(urls()).toEqual([PLAIN_FETCH]);
	});

	it('variant fetch', async () => {
		const child = 'B0TESTVAR2';
		const { client, urls } = fakeClient({
			[`https://www.amazon.co.uk/dp/${child}?psc=1`]: plainPage()
		});

		const result = await checkUrl(
			`https://www.amazon.co.uk/Multi-Gym-Weights/dp/${child}/ref=rvi_d_sccl_6?th=1&psc=1&tag=x-21`,
			{ client }
		);

		expect(urls()).toEqual([`https://www.amazon.co.uk/dp/${child}?psc=1`]);
		expect(result).toMatchObject({
			ok: true,
			productId: child,
			canonicalUrl: `https://www.amazon.co.uk/dp/${child}`
		});
	});

	it('short link', async () => {
		const { client, request, urls } = fakeClient({
			'https://amzn.eu/d/abc': {
				status: 301,
				location: `https://www.amazon.co.uk/Acme/dp/${PLAIN_ASIN}?ref=cm_sw_r`
			},
			[PLAIN_FETCH]: plainPage()
		});

		const result = await checkUrl('https://amzn.eu/d/abc', { client });
		expect(result).toMatchObject({
			ok: true,
			productId: PLAIN_ASIN,
			canonicalUrl: PLAIN_URL
		});
		expect(result).not.toHaveProperty('product');
		expect(urls()).toEqual(['https://amzn.eu/d/abc', PLAIN_FETCH]);
		expect(request.mock.calls[0][1]).toMatchObject({ redirect: 'manual', readBody: false });
		expect(request.mock.calls[1][1]?.method).toBe('GET');

		const offSite = fakeClient({
			'https://amzn.eu/d/off': { status: 301, location: `https://www.amazon.com/dp/${PLAIN_ASIN}` }
		});
		expect(await checkUrl('https://amzn.eu/d/off', { client: offSite.client })).toStrictEqual({
			ok: false,
			reason: 'unsupported',
			message: 'unsupported URL',
			stage: 'url'
		});
		expect(offSite.urls()).toEqual(['https://amzn.eu/d/off']);
	});

	it('a resolved short link names its product before the page is asked for', async () => {
		const SHORT = 'https://amzn.eu/d/abc';
		const shop = () =>
			fakeClient({
				[SHORT]: { status: 301, location: `${PLAIN_URL}?ref=cm_sw_r` },
				[PLAIN_FETCH]: plainPage()
			});
		const product = { shop: 'amazon-uk', productId: PLAIN_ASIN, canonicalUrl: PLAIN_URL };

		const passed = shop();
		const seen: string[][] = [];
		const onProduct = vi.fn(async () => {
			seen.push(passed.urls());
		});
		expect(await checkUrl(SHORT, { client: passed.client, onProduct })).toMatchObject({ ok: true });
		expect(onProduct).toHaveBeenCalledExactlyOnceWith(product);
		expect(seen).toEqual([[SHORT]]);
		expect(passed.urls()).toEqual([SHORT, PLAIN_FETCH]);

		// Stopped there: the caller's own error comes back, and the page is never asked for.
		const stopped = shop();
		const stop = new Error('stop here');
		await expect(
			checkUrl(SHORT, { client: stopped.client, onProduct: () => Promise.reject(stop) })
		).rejects.toBe(stop);
		expect(stopped.urls()).toEqual([SHORT]);

		// A product link names its product itself.
		const full = shop();
		onProduct.mockClear();
		await checkUrl(PLAIN_URL, { client: full.client, onProduct });
		expect(onProduct).not.toHaveBeenCalled();
	});

	it('503 captcha', async () => {
		for (const status of [503, 200]) {
			const { client } = fakeClient({
				[PLAIN_FETCH]: { status, body: fixtures['synthetic-captcha'] }
			});
			expect(await checkUrl(PLAIN_URL, { client }), String(status)).toStrictEqual({
				ok: false,
				reason: 'blocked',
				message: 'Amazon served a robot-check (captcha) page',
				stage: 'wall'
			});
		}

		const { client } = fakeClient({ [PLAIN_FETCH]: { status: 503, body: 'Service Unavailable' } });
		expect(await checkUrl(PLAIN_URL, { client })).toStrictEqual({
			ok: false,
			reason: 'fetch_failed',
			message: 'product page returned HTTP 503',
			stage: 'request'
		});
	});

	it('status mapping', async () => {
		const cases: [Reply, string, string][] = [
			[{ status: 404, body: 'Not Found' }, 'not_found', 'product not found (HTTP 404)'],
			[{ status: 403, body: 'Forbidden' }, 'fetch_failed', 'product page returned HTTP 403'],
			[{ status: 500, body: 'oops' }, 'fetch_failed', 'product page returned HTTP 500'],
			// A non-2xx must never be classified, even when its body is a priced page.
			[
				{ status: 403, body: fixtures['synthetic-plain'] },
				'fetch_failed',
				'product page returned HTTP 403'
			],
			[
				{ status: 500, body: fixtures['synthetic-plain'] },
				'fetch_failed',
				'product page returned HTTP 500'
			],
			// 300 is the first status past the 2xx range.
			[
				{ status: 300, body: fixtures['synthetic-plain'] },
				'fetch_failed',
				'product page returned HTTP 300'
			],
			[clientError('timeout'), 'fetch_failed', 'product page request timed out'],
			[clientError('network'), 'fetch_failed', 'product page request failed (network error)']
		];
		for (const [reply, reason, message] of cases) {
			const { client } = fakeClient({ [PLAIN_FETCH]: reply });
			const result = await checkUrl(PLAIN_URL, { client });

			expect(result, `${reason} ${message}`).toStrictEqual({
				ok: false,
				reason,
				message,
				stage: 'request'
			});
			expect('pricePence' in result).toBe(false);
		}

		// 299 is the last status inside the 2xx range: the page is classified.
		const { client } = fakeClient({
			[PLAIN_FETCH]: { status: 299, body: fixtures['synthetic-plain'] }
		});
		expect(await checkUrl(PLAIN_URL, { client })).toMatchObject({ ok: true, pricePence: 1999 });
	});

	/** Checks PLAIN_URL with the plain fixture served from a given final URL. */
	async function landedAt(finalUrl: string) {
		const { client } = fakeClient({
			[PLAIN_FETCH]: { status: 200, body: fixtures['synthetic-plain'], url: finalUrl }
		});
		return checkUrl(PLAIN_URL, { client });
	}

	it('final url host', async () => {
		for (const finalUrl of [
			`https://www.amazon.com/dp/${PLAIN_ASIN}`,
			`https://evilamazon.co.uk/dp/${PLAIN_ASIN}`,
			`https://www.amazon.co.uk.evil.example/dp/${PLAIN_ASIN}`,
			`ftp://www.amazon.co.uk/dp/${PLAIN_ASIN}`,
			''
		]) {
			expect(await landedAt(finalUrl), finalUrl).toStrictEqual({
				ok: false,
				reason: 'fetch_failed',
				message: 'product page redirected off amazon.co.uk',
				stage: 'landing'
			});
		}
		for (const finalUrl of [
			`https://amazon.co.uk/dp/${PLAIN_ASIN}`,
			`https://smile.amazon.co.uk/dp/${PLAIN_ASIN}`
		]) {
			expect(await landedAt(finalUrl), finalUrl).toMatchObject({ ok: true, pricePence: 1999 });
		}
	});

	it('final url asin', async () => {
		for (const finalUrl of [
			'https://www.amazon.co.uk/dp/B0OTHERASN?psc=1',
			'https://www.amazon.co.uk/ap/signin?x=1',
			// Still amazon.co.uk: on the bare host, and on smile.
			'https://amazon.co.uk/ap/signin',
			'https://smile.amazon.co.uk/gp/help'
		]) {
			expect(await landedAt(finalUrl), finalUrl).toStrictEqual({
				ok: false,
				reason: 'fetch_failed',
				message: 'product page redirected to a different page',
				stage: 'landing'
			});
		}
		expect(
			await landedAt(`https://www.amazon.co.uk/Some-Slug/dp/${PLAIN_ASIN}?psc=1&th=1`)
		).toMatchObject({ ok: true, productId: PLAIN_ASIN, pricePence: 1999 });
	});

	it('failure passthrough', async () => {
		for (const [name, stage] of [
			['synthetic-unavailable', 'offer'],
			['synthetic-variant-parent', 'offer'],
			['synthetic-no-price', 'parse']
		]) {
			const body = fixtures[name];
			const { client } = fakeClient({ [PLAIN_FETCH]: { status: 200, body } });
			const expected = classifyProductPage(body);

			expect(expected, name).toMatchObject({ ok: false, stage });
			expect(await checkUrl(PLAIN_URL, { client }), name).toStrictEqual(expected);
		}
	});

	it('direct unsupported', async () => {
		const { client, request } = fakeClient();

		expect(
			await amazonAdapter.check(new URL(`https://www.amazon.com/dp/${PLAIN_ASIN}`), { client })
		).toStrictEqual({ ok: false, reason: 'unsupported', message: 'unsupported URL', stage: 'url' });
		expect(request).toHaveBeenCalledTimes(0);
	});

	describe('product on a failure', () => {
		const SHORT = 'https://amzn.eu/d/abc';
		const resolves: Reply = { status: 301, location: `${PLAIN_URL}?ref=cm_sw_r` };
		/** What the product page answers, and the failure it gives. */
		const pageFailures: [string, Reply, { reason: string; message: string; stage: string }][] = [
			[
				'robot check',
				{ status: 200, body: fixtures['synthetic-captcha'] },
				{
					reason: 'blocked',
					message: 'Amazon served a robot-check (captcha) page',
					stage: 'wall'
				}
			],
			[
				'HTTP 500',
				{ status: 500, body: 'oops' },
				{ reason: 'fetch_failed', message: 'product page returned HTTP 500', stage: 'request' }
			],
			[
				'timeout',
				clientError('timeout'),
				{ reason: 'fetch_failed', message: 'product page request timed out', stage: 'request' }
			],
			[
				'too large',
				clientError('too_large'),
				{ reason: 'fetch_failed', message: 'product page too large', stage: 'request' }
			],
			[
				'refused hop',
				clientError('redirect_refused'),
				{
					reason: 'fetch_failed',
					message: 'product page redirected off amazon.co.uk',
					stage: 'landing'
				}
			],
			[
				'unreadable page',
				{ status: 200, body: '<p>nothing here</p>' },
				{
					reason: 'parse_failed',
					message: 'no product title or buy-box price found',
					stage: 'parse'
				}
			]
		];

		it.each(pageFailures)(
			'a resolved short link keeps its product: %s',
			async (_name, reply, expected) => {
				const { client, urls } = fakeClient({ [SHORT]: resolves, [PLAIN_FETCH]: reply });

				expect(await checkUrl(SHORT, { client })).toStrictEqual({
					ok: false,
					...expected,
					product: { shop: 'amazon-uk', productId: PLAIN_ASIN }
				});
				expect(urls()).toEqual([SHORT, PLAIN_FETCH]);
			}
		);

		it.each(pageFailures)(
			'a product URL has no product key: %s',
			async (_name, reply, expected) => {
				const { client } = fakeClient({ [PLAIN_FETCH]: reply });

				// Strict: an extra key, even an undefined one, fails.
				expect(await checkUrl(PLAIN_URL, { client })).toStrictEqual({ ok: false, ...expected });
			}
		);

		/** Answers the product page with a response whose final URL cannot be read. */
		function crashingClient(): ShopClient {
			const { client } = fakeClient({ [SHORT]: resolves, [PLAIN_FETCH]: plainPage() });
			return {
				async request(url, options) {
					const response = await client.request(url, options);
					if (url !== PLAIN_FETCH) return response;
					return Object.defineProperty(response, 'url', {
						get() {
							throw new Error('page blew up');
						}
					});
				}
			};
		}
		/** What the registry makes of an adapter that throws. */
		const crash = {
			ok: false,
			reason: 'fetch_failed',
			message: 'check failed: page blew up',
			stage: 'adapter'
		};

		it('a resolved short link keeps its product: crash', async () => {
			expect(await checkUrl(SHORT, { client: crashingClient() })).toStrictEqual({
				...crash,
				product: { shop: 'amazon-uk', productId: PLAIN_ASIN }
			});
		});

		it('a product URL has no product key: crash', async () => {
			const client = crashingClient();

			// The adapter lets it through; the registry turns it into the failure.
			await expect(amazonAdapter.check(new URL(PLAIN_URL), { client })).rejects.toThrow(
				'page blew up'
			);
			expect(await checkUrl(PLAIN_URL, { client })).toStrictEqual(crash);
		});

		it.each<[string, Reply, { reason: string; message: string; stage: string }]>([
			[
				'times out',
				clientError('timeout'),
				{ reason: 'fetch_failed', message: 'short link request timed out', stage: 'short_link' }
			],
			[
				'does not redirect',
				{ status: 200 },
				{
					reason: 'fetch_failed',
					message: 'short link did not redirect (HTTP 200)',
					stage: 'short_link'
				}
			],
			[
				'leads off-site',
				{ status: 301, location: `https://www.amazon.com/dp/${PLAIN_ASIN}` },
				{ reason: 'unsupported', message: 'unsupported URL', stage: 'url' }
			]
		])('an unresolved short link has no product key: %s', async (_name, reply, expected) => {
			const { client, urls } = fakeClient({ [SHORT]: reply });

			expect(await checkUrl(SHORT, { client })).toStrictEqual({ ok: false, ...expected });
			expect(urls()).toEqual([SHORT]);
		});
	});

	it('headers', async () => {
		const { client, request } = fakeClient({ [PLAIN_FETCH]: plainPage() });

		await checkUrl(PLAIN_URL, { client });
		const headers = request.mock.calls[0][1]?.headers ?? {};
		const names = Object.keys(headers).map((name) => name.toLowerCase());

		expect(headers['accept-language']).toMatch(/^en-GB/);
		expect(headers['accept']).toMatch(/^text\/html/);
		expect(headers['user-agent']).toMatch(/^Mozilla\/5\.0 /);
		expect(headers['user-agent']).not.toMatch(/node|undici/i);
		expect(names).not.toContain('cookie');
	});

	it('ok shape', async () => {
		const { client } = fakeClient({ [PLAIN_FETCH]: plainPage() });

		expect(await checkUrl(PLAIN_URL, { client })).toStrictEqual({
			ok: true,
			shop: 'amazon-uk',
			productId: PLAIN_ASIN,
			canonicalUrl: PLAIN_URL,
			title: 'Acme Stainless Steel Water Bottle 750ml & Carry Loop',
			pricePence: 1999,
			imageUrl: 'https://m.media-amazon.com/images/I/71TestPlnA._AC_SL1500_.jpg'
		});
		expect(amazonAdapter.fixturesDir).toMatch(/[/\\]amazon[/\\]fixtures[/\\]?$/);
		expect(existsSync(amazonAdapter.fixturesDir)).toBe(true);
	});

	it('shared client', async () => {
		const shared = getSharedClient();
		const request = vi.spyOn(shared, 'request').mockImplementation(async (url) => ({
			status: 200,
			url,
			headers: new Headers(),
			body: fixtures['synthetic-plain']
		}));

		await checkUrl(PLAIN_URL);
		await checkUrl(PLAIN_URL);

		expect(getSharedClient()).toBe(shared);
		expect(request).toHaveBeenCalledTimes(2);
	});

	it('real client timeout', async () => {
		vi.useFakeTimers();
		const neverResolves = vi.fn(() => new Promise<Response>(() => {}));
		const client = createRateLimitedClient({ fetch: neverResolves, timeoutMs: 15000 });

		const pending = checkUrl(PLAIN_URL, { client });
		await vi.advanceTimersByTimeAsync(15000);

		expect(await pending).toMatchObject({
			ok: false,
			reason: 'fetch_failed',
			message: expect.stringContaining('timed out')
		});
		expect(neverResolves).toHaveBeenCalledOnce();
	});
});

describe('click-through wall', () => {
	const wallHtml = fixtures['recorded-captcha-continue'];
	const SUBMIT = clickThroughUrl(wallHtml) as string;
	const wall = (): Reply => ({ status: 200, body: wallHtml });
	const cleared = (): Reply => ({
		status: 302,
		location: '/',
		setCookies: ['x-amz-captcha-1=one; path=/; secure', 'x-amz-captcha-2=two; path=/']
	});
	const check = (adapter: ReturnType<typeof createAmazonAdapter>, client: ShopClient) =>
		adapter.check(new URL(PLAIN_URL), { client });

	it('submits the wall and retries the page with its cookies', async () => {
		const { client, request, urls } = fakeClient({
			[PLAIN_FETCH]: [wall(), plainPage()],
			[SUBMIT]: cleared()
		});

		expect(await check(createAmazonAdapter(), client)).toMatchObject({
			ok: true,
			pricePence: 1999
		});
		expect(urls()).toEqual([PLAIN_FETCH, SUBMIT, PLAIN_FETCH]);
		expect(request.mock.calls[0][1]?.headers).toEqual(REQUEST_HEADERS);
		expect(request.mock.calls[1][1]).toEqual({
			method: 'GET',
			redirect: 'manual',
			readBody: false,
			headers: { ...REQUEST_HEADERS, referer: PLAIN_FETCH }
		});
		expect(request.mock.calls[2][1]?.headers).toEqual({
			...REQUEST_HEADERS,
			cookie: 'x-amz-captcha-1=one; x-amz-captcha-2=two'
		});
	});

	it('reuses the cookies on later checks', async () => {
		const adapter = createAmazonAdapter();
		await check(
			adapter,
			fakeClient({ [PLAIN_FETCH]: [wall(), plainPage()], [SUBMIT]: cleared() }).client
		);

		const { client, request, urls } = fakeClient({ [PLAIN_FETCH]: plainPage() });
		expect(await check(adapter, client)).toMatchObject({ ok: true });
		expect(urls()).toEqual([PLAIN_FETCH]);
		expect(request.mock.calls[0][1]?.headers).toMatchObject({
			cookie: 'x-amz-captcha-1=one; x-amz-captcha-2=two'
		});
	});

	it('keeps cookies a page sets', async () => {
		const adapter = createAmazonAdapter();
		const page: Reply = {
			status: 200,
			body: fixtures['synthetic-plain'],
			setCookies: ['session-id=abc; path=/']
		};
		await check(adapter, fakeClient({ [PLAIN_FETCH]: page }).client);

		const { client, request } = fakeClient({ [PLAIN_FETCH]: plainPage() });
		await check(adapter, client);
		expect(request.mock.calls[0][1]?.headers).toMatchObject({ cookie: 'session-id=abc' });
	});

	it('never submits a real captcha', async () => {
		const { client, urls } = fakeClient({
			[PLAIN_FETCH]: { status: 200, body: fixtures['synthetic-captcha'] }
		});

		expect(await check(createAmazonAdapter(), client)).toMatchObject({ reason: 'blocked' });
		expect(urls()).toEqual([PLAIN_FETCH]);
	});

	it('stops at a second wall', async () => {
		const { client, urls } = fakeClient({
			[PLAIN_FETCH]: [wall(), wall()],
			[SUBMIT]: cleared()
		});

		expect(await check(createAmazonAdapter(), client)).toMatchObject({ reason: 'blocked' });
		expect(urls()).toEqual([PLAIN_FETCH, SUBMIT, PLAIN_FETCH]);
	});

	it('does not retry when the submit is refused', async () => {
		const { client, urls } = fakeClient({ [PLAIN_FETCH]: wall(), [SUBMIT]: { status: 200 } });

		expect(await check(createAmazonAdapter(), client)).toMatchObject({ reason: 'blocked' });
		expect(urls()).toEqual([PLAIN_FETCH, SUBMIT]);
	});

	it('reports a submit that times out as a fetch failure', async () => {
		const { client } = fakeClient({
			[PLAIN_FETCH]: wall(),
			[SUBMIT]: clientError('timeout')
		});

		expect(await check(createAmazonAdapter(), client)).toStrictEqual({
			ok: false,
			reason: 'fetch_failed',
			message: 'product page request timed out',
			stage: 'request'
		});
	});
});

describe('hops, size and parse limits', () => {
	const OFF_SITE = {
		ok: false,
		reason: 'fetch_failed',
		message: 'product page redirected off amazon.co.uk',
		stage: 'landing'
	};
	const TOO_LARGE = {
		ok: false,
		reason: 'fetch_failed',
		message: 'product page too large',
		stage: 'request'
	};
	const TOO_SLOW = {
		ok: false,
		reason: 'parse_failed',
		message: 'product page took too long to read',
		stage: 'parse'
	};
	const plainHtml = fixtures['synthetic-plain'];
	const wallHtml = fixtures['recorded-captcha-continue'];
	const SUBMIT = clickThroughUrl(wallHtml) as string;
	const wall = (): Reply => ({ status: 200, body: wallHtml });
	const cleared = (): Reply => ({ status: 302, location: '/' });
	/** The plain page padded with a trailing comment to exactly `bytes` UTF-8 bytes. */
	const padded = (bytes: number) => {
		const filler = bytes - Buffer.byteLength(plainHtml) - '<!---->'.length;
		return `${plainHtml}<!--${'x'.repeat(filler)}-->`;
	};
	const check = (client: ShopClient, adapter = createAmazonAdapter()) =>
		adapter.check(new URL(PLAIN_URL), { client });

	it('per-hop: every product request checks each hop against amazon.co.uk over https', async () => {
		const { client, request } = fakeClient({
			[PLAIN_FETCH]: [wall(), plainPage()],
			[SUBMIT]: cleared()
		});

		expect(await check(client)).toMatchObject({ ok: true, pricePence: 1999 });
		const productCalls = request.mock.calls.filter(([url]) => url === PLAIN_FETCH);
		expect(productCalls).toHaveLength(2);
		for (const [, options] of productCalls) {
			const allow = options?.allowRedirect;
			expect(allow).toBeTypeOf('function');
			for (const hop of [
				`https://www.amazon.co.uk/dp/${PLAIN_ASIN}?psc=1`,
				'https://amazon.co.uk/gp/help',
				'https://smile.amazon.co.uk/ap/signin'
			]) {
				expect(allow?.(hop), hop).toBe(true);
			}
			for (const hop of [
				`http://www.amazon.co.uk/dp/${PLAIN_ASIN}?psc=1`,
				'http://amazon.co.uk/',
				`https://www.amazon.com/dp/${PLAIN_ASIN}`,
				'https://evil.example/',
				'https://evilamazon.co.uk/',
				'https://www.amazon.co.uk.evil.example/',
				'https://www.amazon.co.uk:8443/',
				'https://someone@www.amazon.co.uk/',
				'https://:pw@www.amazon.co.uk/',
				'ftp://www.amazon.co.uk/',
				'not a url'
			]) {
				expect(allow?.(hop), hop).toBe(false);
			}
		}
	});

	it('no http landing (SEC-40)', async () => {
		for (const finalUrl of [
			`http://www.amazon.co.uk/dp/${PLAIN_ASIN}?psc=1`,
			`http://amazon.co.uk/Some-Slug/dp/${PLAIN_ASIN}`
		]) {
			const { client } = fakeClient({
				[PLAIN_FETCH]: { status: 200, body: plainHtml, url: finalUrl }
			});
			expect(await check(client), finalUrl).toStrictEqual(OFF_SITE);
		}

		// A redirect to the page over http: is refused before it is requested.
		const httpPage = `http://www.amazon.co.uk/dp/${PLAIN_ASIN}?psc=1`;
		const { client, fetched } = fakeClient({
			[PLAIN_FETCH]: { status: 301, location: httpPage },
			[httpPage]: plainPage()
		});
		expect(await check(client)).toStrictEqual(OFF_SITE);
		expect(fetched()).toEqual([PLAIN_FETCH]);
	});

	it('an off-site hop is never fetched, and its cookies are never kept', async () => {
		const adapter = createAmazonAdapter();
		await check(
			fakeClient({
				[PLAIN_FETCH]: { status: 200, body: plainHtml, setCookies: ['session-id=abc; path=/'] }
			}).client,
			adapter
		);

		const HOP = 'https://www.amazon.co.uk/gp/redirect';
		const EVIL = 'https://evil.example/dp/x';
		const { client, fetched } = fakeClient({
			[PLAIN_FETCH]: { status: 302, location: HOP },
			[HOP]: { status: 302, location: EVIL, setCookies: ['hop=1'] },
			[EVIL]: { status: 200, body: plainHtml, setCookies: ['evil=1'] }
		});
		expect(await check(client, adapter)).toStrictEqual(OFF_SITE);
		expect(fetched()).toEqual([PLAIN_FETCH, HOP]);

		const next = fakeClient({ [PLAIN_FETCH]: plainPage() });
		await check(next.client, adapter);
		expect(next.request.mock.calls[0][1]?.headers).toMatchObject({ cookie: 'session-id=abc' });
	});

	it('the real client follows only the hops the adapter allows', async () => {
		const BARE = `https://amazon.co.uk/dp/${PLAIN_ASIN}?psc=1`;
		const routes: Record<string, () => Response> = {
			[PLAIN_FETCH]: () => new Response(null, { status: 302, headers: { location: BARE } }),
			[BARE]: () => new Response(plainHtml, { status: 200 })
		};
		const offSite: Record<string, () => Response> = {
			[PLAIN_FETCH]: () =>
				new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }),
			'https://evil.example/': () => new Response(plainHtml, { status: 200 })
		};
		const realClient = (table: Record<string, () => Response>) => {
			const fetch = vi.fn<FetchLike>(async (input) => {
				const route = table[input];
				if (route === undefined) throw new Error(`unexpected fetch of ${input}`);
				return route();
			});
			const client = createRateLimitedClient({
				fetch,
				sleep: async () => {},
				minGapMs: 1,
				jitterMs: 0
			});
			return { client, fetched: () => fetch.mock.calls.map(([input]) => input) };
		};

		// Another amazon.co.uk host: the client's own default (same host only) would refuse it.
		const allowed = realClient(routes);
		expect(await check(allowed.client)).toMatchObject({ ok: true, pricePence: 1999 });
		expect(allowed.fetched()).toEqual([PLAIN_FETCH, BARE]);

		const refused = realClient(offSite);
		expect(await check(refused.client)).toStrictEqual(OFF_SITE);
		expect(refused.fetched()).toEqual([PLAIN_FETCH]);
	});

	it('too large: a refused body or a page over the cap is fetch_failed at request', async () => {
		for (const [name, replies] of [
			['rejected', { [PLAIN_FETCH]: clientError('too_large') }],
			[
				'rejected after the click',
				{ [PLAIN_FETCH]: [wall(), clientError('too_large')], [SUBMIT]: cleared() }
			],
			['6 MB page', { [PLAIN_FETCH]: { status: 200, body: padded(6 * 1024 * 1024) } }],
			['one byte over', { [PLAIN_FETCH]: { status: 200, body: padded(MAX_PAGE_BYTES + 1) } }],
			[
				'over the cap with a 404',
				{ [PLAIN_FETCH]: { status: 404, body: padded(MAX_PAGE_BYTES + 1) } }
			]
		] as [string, Record<string, Reply | Reply[]>][]) {
			parseSpy.mockClear();
			const { client } = fakeClient(replies);
			expect(await check(client), name).toStrictEqual(TOO_LARGE);
			// Refused before parsing: an oversized body never reaches the parser.
			const oversized = parseSpy.mock.calls.some(([html]) => html.length > MAX_PAGE_BYTES);
			expect(oversized, name).toBe(false);
		}

		// Exactly at the cap is read.
		const { client } = fakeClient({ [PLAIN_FETCH]: { status: 200, body: padded(MAX_PAGE_BYTES) } });
		expect(await check(client)).toMatchObject({ ok: true, pricePence: 1999 });
	});

	it('a refused redirect is reported at landing, whichever request it ends', async () => {
		for (const [name, replies] of [
			['product page', { [PLAIN_FETCH]: clientError('redirect_refused') }],
			['wall submit', { [PLAIN_FETCH]: wall(), [SUBMIT]: clientError('redirect_refused') }],
			[
				'page after the click',
				{ [PLAIN_FETCH]: [wall(), clientError('redirect_refused')], [SUBMIT]: cleared() }
			]
		] as [string, Record<string, Reply | Reply[]>][]) {
			const { client } = fakeClient(replies);
			expect(await check(client), name).toStrictEqual(OFF_SITE);
		}
	});

	it('parse timeout: a page that outruns the guard is parse_failed at parse', async () => {
		for (const [name, replies] of [
			['product page', (slow) => ({ [PLAIN_FETCH]: slow })],
			['page after the click', (slow) => ({ [PLAIN_FETCH]: [wall(), slow], [SUBMIT]: cleared() })]
		] as [string, (slow: Reply) => Record<string, Reply | Reply[]>][]) {
			const { guard, serve } = outrunGuard();
			const adapter = createAmazonAdapter(undefined, { guard });
			const slow: Reply = {
				status: 200,
				get body() {
					return serve();
				}
			};
			const { client } = fakeClient(replies(slow));
			const started = performance.now();
			expect(await check(client, adapter), name).toStrictEqual(TOO_SLOW);
			// Ended by the guard, not by the parse finishing on its own (over a second).
			expect(performance.now() - started, name).toBeLessThan(1000);

			// The same adapter still reads an ordinary page afterwards, on the default limit.
			delete guard.timeoutMs;
			const next = fakeClient({ [PLAIN_FETCH]: plainPage() });
			expect(await check(next.client, adapter), name).toMatchObject({ ok: true, pricePence: 1999 });
		}
	});

	it.each(Object.entries(SLOW_TO_READ))('slow to read, plain fetch: %s', async (_, slow) => {
		// It is the reading that is slow: the parse alone fits the limit.
		const timeoutMs = SLOW_TO_READ_LIMIT_MS;
		const parsed = guardedParse(slow.html, (body) => parse(body).childNodes.length, { timeoutMs });
		expect(parsed).toBeGreaterThan(0);

		const { guard, serve } = outrunGuard(slow.html, timeoutMs);
		const { client } = fakeClient({
			[PLAIN_FETCH]: {
				status: 200,
				get body() {
					return serve();
				}
			}
		});
		const adapter = createAmazonAdapter(undefined, { guard });
		const started = performance.now();
		expect(await withSlowQuery(slow, () => check(client, adapter))).toStrictEqual(TOO_SLOW);
		expect(performance.now() - started).toBeLessThan(timeoutMs + 800);
	});

	it('a parse error that is not the timeout passes through', async () => {
		// vm refuses a limit of 0 with a range error: a bug here, not a slow page.
		const adapter = createAmazonAdapter(undefined, { guard: { timeoutMs: 0 } });
		await expect(
			check(fakeClient({ [PLAIN_FETCH]: plainPage() }).client, adapter)
		).rejects.toMatchObject({ name: 'RangeError', code: 'ERR_OUT_OF_RANGE' });
	});

	it('parsed once: each fetched body goes through the parser exactly once', async () => {
		parseSpy.mockClear();
		await check(fakeClient({ [PLAIN_FETCH]: plainPage() }).client);
		expect(parseSpy.mock.calls.map(([html]) => html)).toEqual([plainHtml]);

		parseSpy.mockClear();
		await check(fakeClient({ [PLAIN_FETCH]: [wall(), plainPage()], [SUBMIT]: cleared() }).client);
		expect(parseSpy.mock.calls.map(([html]) => html)).toEqual([wallHtml, plainHtml]);

		for (const [name, reply] of [
			['robot check', { status: 503, body: fixtures['synthetic-captcha'] }],
			['HTTP 500', { status: 500, body: 'oops' }],
			['no price', { status: 200, body: fixtures['synthetic-no-price'] }]
		] as [string, Reply][]) {
			parseSpy.mockClear();
			await check(fakeClient({ [PLAIN_FETCH]: reply }).client);
			expect(parseSpy, name).toHaveBeenCalledOnce();
		}
	});

	it('every recorded and synthetic fixture keeps its manifest outcome', async () => {
		expect(Object.keys(FIXTURES).sort()).toEqual(Object.keys(fixtures).sort());
		for (const [name, { expect: expected }] of Object.entries(FIXTURES)) {
			// The button-only wall is pressed, so the click-through specs cover it.
			if (name === 'recorded-captcha-continue') continue;
			const result = await check(
				fakeClient({ [PLAIN_FETCH]: { status: 200, body: fixtures[name] } }).client
			);
			if (expected.ok) {
				expect(result, name).toStrictEqual({
					ok: true,
					shop: 'amazon-uk',
					productId: PLAIN_ASIN,
					canonicalUrl: PLAIN_URL,
					title: expected.title,
					pricePence: expected.pricePence,
					imageUrl: expected.imageUrl
				});
			} else {
				expect(result, name).toMatchObject({ ok: false, reason: expected.reason });
				if (expected.message !== undefined) {
					expect(result.ok === false && result.message, name).toBe(expected.message);
				}
				expect(result, name).toStrictEqual(classifyProductPage(fixtures[name]));
			}
		}
	});
});

describe('browser fallback', () => {
	const BRIDGE_KEY = Symbol.for('price-check.browser');
	const LANE_KEY = Symbol.for('price-check.browser-lane');
	const clearBridge = () => {
		const holder = globalThis as { [BRIDGE_KEY]?: unknown; [LANE_KEY]?: unknown };
		delete holder[BRIDGE_KEY];
		delete holder[LANE_KEY];
	};
	beforeEach(clearBridge);
	afterEach(() => {
		clearBridge();
		vi.useRealTimers();
	});

	const wallHtml = fixtures['recorded-captcha-continue'];
	const SUBMIT = clickThroughUrl(wallHtml) as string;
	const wall = (): Reply => ({ status: 200, body: wallHtml });
	const cleared = (): Reply => ({ status: 302, location: '/' });
	/** A plain path that still walls after its one click: page, click, page. */
	const wallsAfterClick = () => ({ [PLAIN_FETCH]: [wall(), wall()], [SUBMIT]: cleared() });
	const PLAIN_WALL = [`plain ${PLAIN_FETCH}`, `plain ${SUBMIT}`, `plain ${PLAIN_FETCH}`];
	const recordedPlain = FIXTURES['recorded-plain'].expect;
	/** The success a browser load of recorded-plain.html gives. */
	const RECORDED_SUCCESS = {
		ok: true,
		shop: 'amazon-uk',
		productId: PLAIN_ASIN,
		canonicalUrl: PLAIN_URL,
		title: recordedPlain.ok ? recordedPlain.title : '',
		pricePence: recordedPlain.ok ? recordedPlain.pricePence : 0,
		imageUrl: recordedPlain.ok ? recordedPlain.imageUrl : null
	};
	const ROBOT_CHECK = 'Amazon served a robot-check (captcha) page';
	const HANDED_OVER = {
		ok: false,
		reason: 'blocked',
		message: ROBOT_CHECK,
		stage: 'captcha'
	};
	const BLOCKED_AT_WALL = { ok: false, reason: 'blocked', message: ROBOT_CHECK, stage: 'wall' };

	/** A main-frame page the browser loaded from the product page URL. */
	const browserPage = (html: string, status = 200, url = PLAIN_FETCH): BrowserPage => ({
		url,
		status,
		html
	});

	/** outrunGuard's page as a browser page, and the guard that drops once it is read. */
	function outrunningPage(
		html?: string,
		timeoutMs?: number,
		status = 200
	): { guard: GuardOptions; page: BrowserPage } {
		const { guard, serve } = outrunGuard(html, timeoutMs);
		const page: BrowserPage = {
			url: PLAIN_FETCH,
			status,
			get html() {
				return serve();
			}
		};
		return { guard, page };
	}

	/**
	 * A fake bridge giving one reply per load, in order; running out is an unexpected
	 * load. Every load is logged to `log` as 'browser <url>'.
	 */
	function fakeBrowser(replies: (BrowserPage | Error)[], log: string[] = []) {
		const load = vi.fn(async (url: string, options: BrowserLoadOptions): Promise<BrowserPage> => {
			void options;
			log.push(`browser ${url}`);
			const reply = replies.shift();
			if (reply === undefined) throw new Error(`unexpected browser load of ${url}`);
			if (reply instanceof Error) throw reply;
			return reply;
		});
		const bridge: BrowserBridge = { load };
		return { bridge, load };
	}

	/**
	 * fakeClient with a slot that runs its task at once. Every plain request is logged to
	 * `log` as 'plain <url>', so the order of plain and browser work can be read back.
	 */
	function slotClient(replies: Record<string, Reply | Reply[]> = {}, log: string[] = []) {
		const fake = fakeClient(replies);
		// Recorded with its options, so a spec can read the timeout the slot was asked for.
		const slot = vi.fn<
			(
				url: string,
				task: (signal: AbortSignal) => Promise<unknown>,
				options: ShopSlotOptions
			) => Promise<unknown>
		>((_url, task) => task(new AbortController().signal));
		const client: ShopClient = {
			request(url, options) {
				log.push(`plain ${url}`);
				return fake.request(url, options);
			},
			slot: <T>(url: string, task: (signal: AbortSignal) => Promise<T>, options: ShopSlotOptions) =>
				slot(url, task, options) as Promise<T>
		};
		return { ...fake, client, slot };
	}

	/** One check of PLAIN_URL through `adapter`, logging plain and browser work to one list. */
	function rig(
		replies: Record<string, Reply | Reply[]>,
		browserReplies: (BrowserPage | Error)[],
		log: string[] = []
	) {
		const client = slotClient(replies, log);
		const browser = fakeBrowser(browserReplies, log);
		return {
			...client,
			...browser,
			log,
			check: (adapter: ReturnType<typeof createAmazonAdapter>) =>
				adapter.check(new URL(PLAIN_URL), { client: client.client, browser: browser.bridge })
		};
	}

	/** An adapter on a settable clock, armed browser-first by one plain wall at time 0. */
	async function armed() {
		let time = 0;
		const adapter = createAmazonAdapter(undefined, { now: () => time });
		const first = rig(wallsAfterClick(), [browserPage(fixtures['recorded-plain'])]);
		expect(await first.check(adapter)).toStrictEqual(RECORDED_SUCCESS);
		return {
			adapter,
			setTime(ms: number) {
				time = ms;
			}
		};
	}

	it('wall, then the browser clears it', async () => {
		const { check, load, slot, log } = rig(wallsAfterClick(), [
			browserPage(fixtures['recorded-plain'])
		]);

		expect(await check(createAmazonAdapter())).toStrictEqual(RECORDED_SUCCESS);
		expect(log).toEqual([...PLAIN_WALL, `browser ${PLAIN_FETCH}`]);
		expect(slot).toHaveBeenCalledOnce();
		expect(slot.mock.calls[0][0]).toBe(PLAIN_FETCH);
		expect(load).toHaveBeenCalledExactlyOnceWith(PLAIN_FETCH, {
			signal: expect.any(AbortSignal)
		});
	});

	it('retries once', async () => {
		for (const [name, replies, plain] of [
			['a wall after the click', wallsAfterClick, PLAIN_WALL],
			[
				'a real captcha, never clicked',
				() => ({ [PLAIN_FETCH]: { status: 503, body: fixtures['synthetic-captcha'] } }),
				[`plain ${PLAIN_FETCH}`]
			]
		] as [string, () => Record<string, Reply | Reply[]>, string[]][]) {
			// Whether the browser's page reads or not, it is the check's only browser load.
			for (const html of [fixtures['recorded-plain'], fixtures['synthetic-no-price']]) {
				const { check, load, slot, log } = rig(replies(), [browserPage(html)]);
				await check(createAmazonAdapter());
				// One browser load, last: no plain request once the browser has started.
				expect(log, name).toEqual([...plain, `browser ${PLAIN_FETCH}`]);
				expect(load, name).toHaveBeenCalledOnce();
				expect(slot, name).toHaveBeenCalledOnce();
			}
		}
	});

	it('60 s, then fetch_failed', async () => {
		expect(BROWSER_LOAD_TIMEOUT_MS).toBe(60_000);
		const TIMED_OUT = {
			ok: false,
			reason: 'fetch_failed',
			message: 'browser page load timed out',
			stage: 'browser'
		};

		// The slot's own timeout, as the real client rejects it.
		const { client, slot } = slotClient(wallsAfterClick());
		slot.mockRejectedValueOnce(clientError('timeout'));
		const { bridge, load } = fakeBrowser([browserPage(fixtures['recorded-plain'])]);
		const result = await createAmazonAdapter().check(new URL(PLAIN_URL), {
			client,
			browser: bridge
		});
		expect(result).toStrictEqual(TIMED_OUT);
		expect(slot.mock.calls[0][2]).toStrictEqual({ timeoutMs: 60_000 });
		expect(load).not.toHaveBeenCalled();

		// The real client: a load that never settles is abandoned at 60 s, its signal aborted.
		vi.useFakeTimers();
		const fetch = vi.fn<FetchLike>(
			async () => new Response(fixtures['synthetic-captcha'], { status: 503 })
		);
		const real = createRateLimitedClient({
			fetch,
			sleep: async () => {},
			minGapMs: 1,
			jitterMs: 0
		});
		const signals: AbortSignal[] = [];
		const hung: BrowserBridge = {
			load: vi.fn((_url: string, { signal }: BrowserLoadOptions) => {
				signals.push(signal);
				return new Promise<BrowserPage>(() => {});
			})
		};
		const pending = createAmazonAdapter().check(new URL(PLAIN_URL), {
			client: real,
			browser: hung
		});
		await vi.advanceTimersByTimeAsync(60_000);

		expect(await pending).toStrictEqual(TIMED_OUT);
		expect(fetch).toHaveBeenCalledOnce();
		expect(signals).toHaveLength(1);
		expect(signals[0].aborted).toBe(true);
	});

	it('refusals fail the check', async () => {
		const refusals: [BrowserRefusal, string][] = [
			['off_site', 'browser page left amazon.co.uk'],
			['too_large', 'browser page too large'],
			['crashed', 'browser page crashed'],
			['stopped', 'browser was stopped before the page loaded']
		];
		const cases: [string, BrowserPage | Error, string][] = [
			...refusals.map(([refused, message]): [string, BrowserPage, string] => [
				refused,
				{ refused },
				message
			]),
			['a rejected load', new Error('load exploded'), 'browser page load failed'],
			[
				'an aborted load',
				new DOMException('The operation was aborted.', 'AbortError'),
				'browser page load failed'
			],
			// Outside the closed list: still a failure, never a throw.
			['an unknown refusal', { refused: 'gremlins' as BrowserRefusal }, 'browser refused the page']
		];
		for (const [name, reply, message] of cases) {
			const { check, log } = rig(wallsAfterClick(), [reply]);
			const result: CheckResult = await check(createAmazonAdapter());

			expect(result, name).toStrictEqual({
				ok: false,
				reason: 'fetch_failed',
				message,
				stage: 'browser'
			});
			expect('pricePence' in result, name).toBe(false);
			expect(log, name).toEqual([...PLAIN_WALL, `browser ${PLAIN_FETCH}`]);
		}
	});

	it('straight to the browser for 24 h', async () => {
		const { adapter, setTime } = await armed();

		setTime(BROWSER_FIRST_MS - 1);
		const within = rig({}, [browserPage(fixtures['recorded-plain'])]);
		expect(await within.check(adapter)).toStrictEqual(RECORDED_SUCCESS);
		expect(within.log).toEqual([`browser ${PLAIN_FETCH}`]);

		setTime(BROWSER_FIRST_MS);
		const after = rig({ [PLAIN_FETCH]: plainPage() }, []);
		expect(await after.check(adapter)).toMatchObject({ ok: true, pricePence: 1999 });
		expect(after.log).toEqual([`plain ${PLAIN_FETCH}`]);
		expect(after.load).not.toHaveBeenCalled();
	});

	it('only a plain wall arms browser-first', async () => {
		let time = 0;
		const adapter = createAmazonAdapter(undefined, { now: () => time });
		// The browser's own wall is pressed, and walls again: blocked, and the 24 h stand.
		const first = rig(wallsAfterClick(), [browserPage(wallHtml), browserPage(wallHtml)]);
		expect(await first.check(adapter)).toStrictEqual(HANDED_OVER);
		expect(first.log).toEqual([...PLAIN_WALL, `browser ${PLAIN_FETCH}`, `browser ${SUBMIT}`]);

		// A wall met inside the window, in the browser: it must not move the window's end.
		time = BROWSER_FIRST_MS / 2;
		const inside = rig({}, [browserPage(fixtures['synthetic-captcha'], 503)]);
		expect(await inside.check(adapter)).toStrictEqual(HANDED_OVER);
		expect(inside.log).toEqual([`browser ${PLAIN_FETCH}`]);

		time = BROWSER_FIRST_MS;
		const after = rig({ [PLAIN_FETCH]: plainPage() }, []);
		expect(await after.check(adapter)).toMatchObject({ ok: true, pricePence: 1999 });
		expect(after.log).toEqual([`plain ${PLAIN_FETCH}`]);
	});

	it('memory only: a new adapter starts plain-first', async () => {
		await armed();

		const fresh = rig({ [PLAIN_FETCH]: plainPage() }, []);
		expect(await fresh.check(createAmazonAdapter())).toMatchObject({ ok: true, pricePence: 1999 });
		expect(fresh.log).toEqual([`plain ${PLAIN_FETCH}`]);
		expect(fresh.load).not.toHaveBeenCalled();
	});

	it('no browser outside Electron', async () => {
		// A slot but no bridge: exactly today's page, click, page and blocked at 'wall'.
		const { client, slot, urls } = slotClient(wallsAfterClick());
		expect(await createAmazonAdapter().check(new URL(PLAIN_URL), { client })).toStrictEqual(
			BLOCKED_AT_WALL
		);
		expect(urls()).toEqual([PLAIN_FETCH, SUBMIT, PLAIN_FETCH]);
		expect(slot).not.toHaveBeenCalled();

		// Through checkUrl with nothing published.
		const viaCheckUrl = slotClient(wallsAfterClick());
		expect(await checkUrl(PLAIN_URL, { client: viaCheckUrl.client })).toStrictEqual(
			BLOCKED_AT_WALL
		);
		expect(viaCheckUrl.urls()).toEqual([PLAIN_FETCH, SUBMIT, PLAIN_FETCH]);
		expect(viaCheckUrl.slot).not.toHaveBeenCalled();
	});

	it('no bridge, no browser-first', async () => {
		/** The check after a wall: with a bridge and a slot, it must still start plain. */
		async function startsPlain(adapter: ReturnType<typeof createAmazonAdapter>) {
			const next = rig({ [PLAIN_FETCH]: plainPage() }, []);
			expect(await next.check(adapter)).toMatchObject({ ok: true, pricePence: 1999 });
			expect(next.log).toEqual([`plain ${PLAIN_FETCH}`]);
			expect(next.load).not.toHaveBeenCalled();
		}

		// No bridge.
		const noBridge = createAmazonAdapter();
		const { client } = slotClient(wallsAfterClick());
		expect(await noBridge.check(new URL(PLAIN_URL), { client })).toStrictEqual(BLOCKED_AT_WALL);
		await startsPlain(noBridge);

		// A bridge, but a client with no slot (the adapter:check CLI's tap).
		const noSlot = createAmazonAdapter();
		const plainOnly = fakeClient(wallsAfterClick());
		const { bridge, load } = fakeBrowser([browserPage(fixtures['recorded-plain'])]);
		expect(
			await noSlot.check(new URL(PLAIN_URL), { client: plainOnly.client, browser: bridge })
		).toStrictEqual(BLOCKED_AT_WALL);
		expect(plainOnly.urls()).toEqual([PLAIN_FETCH, SUBMIT, PLAIN_FETCH]);
		expect(load).not.toHaveBeenCalled();
		await startsPlain(noSlot);
	});

	it('one check holds the browser', async () => {
		const { adapter } = await armed();
		let releaseA!: (page: BrowserPage) => void;
		const loads: string[] = [];
		const bridge: BrowserBridge = {
			load: vi.fn((url: string) => {
				loads.push(url);
				if (loads.length === 1) {
					return new Promise<BrowserPage>((resolve) => {
						releaseA = resolve;
					});
				}
				return Promise.resolve(browserPage(fixtures['synthetic-plain']));
			})
		};
		const flush = () => new Promise((resolve) => setImmediate(resolve));
		const { client } = slotClient();
		const deps = { client, browser: bridge };

		const a = adapter.check(new URL(PLAIN_URL), deps);
		await vi.waitFor(() => expect(loads).toHaveLength(1));
		const b = adapter.check(new URL(PLAIN_URL), deps);
		for (let i = 0; i < 5; i++) await flush();
		// B waits for the browser while A's load is still out.
		expect(loads).toHaveLength(1);

		releaseA(browserPage(fixtures['recorded-plain']));
		expect(await a).toStrictEqual(RECORDED_SUCCESS);
		expect(await b).toMatchObject({ ok: true, pricePence: 1999 });
		expect(loads).toEqual([PLAIN_FETCH, PLAIN_FETCH]);
	});

	it('read per check', async () => {
		// A fresh index: published only after it has been imported, the bridge must be used.
		vi.resetModules();
		try {
			const { checkUrl: freshCheckUrl } = await import('../index.ts');
			const first = fakeBrowser([browserPage(fixtures['recorded-plain'])]);
			publishBrowserBridge(first.bridge);

			const walled = slotClient(wallsAfterClick());
			expect(await freshCheckUrl(PLAIN_URL, { client: walled.client })).toStrictEqual(
				RECORDED_SUCCESS
			);
			expect(first.load).toHaveBeenCalledOnce();

			// A bridge published later still replaces it on the next check.
			const second = fakeBrowser([browserPage(fixtures['recorded-plain'])]);
			publishBrowserBridge(second.bridge);
			const next = slotClient();
			expect(await freshCheckUrl(PLAIN_URL, { client: next.client })).toStrictEqual(
				RECORDED_SUCCESS
			);
			expect(second.load).toHaveBeenCalledOnce();
			expect(first.load).toHaveBeenCalledOnce();
		} finally {
			vi.resetModules();
		}
	});

	it('the browser page is capped and guarded too', async () => {
		const plainHtml = fixtures['synthetic-plain'];
		const padded = (bytes: number) => {
			const filler = bytes - Buffer.byteLength(plainHtml) - '<!---->'.length;
			return `${plainHtml}<!--${'x'.repeat(filler)}-->`;
		};

		parseSpy.mockClear();
		const big = rig(wallsAfterClick(), [browserPage(padded(6 * 1024 * 1024))]);
		const tooLarge = await big.check(createAmazonAdapter());
		expect(tooLarge).toStrictEqual({
			ok: false,
			reason: 'fetch_failed',
			message: 'browser page too large',
			stage: 'browser'
		});
		expect(parseSpy.mock.calls.some(([html]) => html.length > MAX_PAGE_BYTES)).toBe(false);

		const { guard, page } = outrunningPage();
		const slow = rig(wallsAfterClick(), [page]);
		const guarded = createAmazonAdapter(undefined, { guard });
		const started = performance.now();
		expect(await slow.check(guarded)).toStrictEqual({
			ok: false,
			reason: 'parse_failed',
			message: 'product page took too long to read',
			stage: 'parse'
		});
		expect(performance.now() - started).toBeLessThan(1000);

		// Exactly at the cap is read.
		const atCap = rig(wallsAfterClick(), [browserPage(padded(MAX_PAGE_BYTES))]);
		expect(await atCap.check(createAmazonAdapter())).toMatchObject({ ok: true, pricePence: 1999 });
	});

	it.each([
		...Object.entries(SLOW_TO_READ).map(([name, slow]) => [name, slow] as const),
		['proof of no captcha', SLOW_PROOF] as const
	])('slow to read, browser: %s', async (_, slow) => {
		const TOO_SLOW = {
			ok: false,
			reason: 'parse_failed',
			message: 'product page took too long to read',
			stage: 'parse'
		};
		for (const mode of [undefined, 'probe'] as const) {
			const { guard, page } = outrunningPage(slow.html, SLOW_TO_READ_LIMIT_MS, slow.status);
			const { client } = slotClient(mode === 'probe' ? {} : wallsAfterClick());
			const { bridge, load } = fakeBrowser([page]);
			const adapter = createAmazonAdapter(undefined, { guard });

			const started = performance.now();
			const result = await withSlowQuery(slow, () =>
				adapter.check(new URL(PLAIN_URL), { client, browser: bridge, mode })
			);
			const elapsed = performance.now() - started;
			// Exactly that failure: it says nothing about a captcha.
			expect(result, mode).toStrictEqual(TOO_SLOW);
			expect(elapsed, mode).toBeLessThan(SLOW_TO_READ_LIMIT_MS + 800);
			expect(load, mode).toHaveBeenCalledOnce();
		}
	});

	it('the browser page is read like a plain one', async () => {
		const cases: [string, BrowserPage, object][] = [
			[
				'another product',
				browserPage(fixtures['recorded-plain'], 200, 'https://www.amazon.co.uk/dp/B0OTHERASN'),
				{
					reason: 'fetch_failed',
					message: 'product page redirected to a different page',
					stage: 'landing'
				}
			],
			[
				'off amazon.co.uk',
				browserPage(fixtures['recorded-plain'], 200, `https://www.amazon.com/dp/${PLAIN_ASIN}`),
				{
					reason: 'fetch_failed',
					message: 'product page redirected off amazon.co.uk',
					stage: 'landing'
				}
			],
			[
				'HTTP 404',
				browserPage('Not Found', 404),
				{ reason: 'not_found', message: 'product not found (HTTP 404)', stage: 'request' }
			],
			[
				'no price',
				browserPage(fixtures['synthetic-no-price']),
				classifyProductPage(fixtures['synthetic-no-price'])
			]
		];
		for (const [name, page, expected] of cases) {
			const { check } = rig(wallsAfterClick(), [page]);
			expect(await check(createAmazonAdapter()), name).toMatchObject({ ok: false, ...expected });
		}
	});

	/** Where Amazon sends a press (the form's amzn-r, '/'): an amazon.co.uk page, not the product. */
	const HOME = 'https://www.amazon.co.uk/';
	const pressedHome = (): BrowserPage =>
		browserPage('<html><body><p>Hello, sign in</p></body></html>', 200, HOME);

	/**
	 * Runs `pages` as the browser's replies twice, after a plain wall and browser-first,
	 * and gives each run's result and the loads it made, plain requests included.
	 */
	async function bothWays(pages: () => (BrowserPage | Error)[]) {
		const afterWall = rig(wallsAfterClick(), pages());
		const walledResult = await afterWall.check(createAmazonAdapter());
		const { adapter } = await armed();
		const first = rig({}, pages());
		const firstResult = await first.check(adapter);
		return [
			{ name: 'after a plain wall', result: walledResult, run: afterWall, before: PLAIN_WALL },
			{ name: 'browser-first', result: firstResult, run: first, before: [] as string[] }
		];
	}

	it('one press, the same as plain', async () => {
		for (const [landedAt, landedPage] of [
			['the home page', pressedHome],
			[
				'another product',
				() => browserPage(fixtures['recorded-plain'], 200, `${HOME}dp/B0OTHERASN`)
			]
		] as [string, () => BrowserPage][]) {
			const runs = await bothWays(() => [
				browserPage(wallHtml),
				landedPage(),
				browserPage(fixtures['recorded-plain'])
			]);
			for (const { name, result, run, before } of runs) {
				const label = `${name}, press landing on ${landedAt}`;
				expect(result, label).toStrictEqual(RECORDED_SUCCESS);
				// Product, press, product: the press lands elsewhere, so the page is loaded once more.
				expect(run.log, label).toEqual([
					...before,
					`browser ${PLAIN_FETCH}`,
					`browser ${SUBMIT}`,
					`browser ${PLAIN_FETCH}`
				]);
				// A GET form's press: one load of its URL, the product page as referer.
				expect(run.load.mock.calls, label).toEqual([
					[PLAIN_FETCH, { signal: expect.any(AbortSignal) }],
					[SUBMIT, { referer: PLAIN_FETCH, signal: expect.any(AbortSignal) }],
					[PLAIN_FETCH, { signal: expect.any(AbortSignal) }]
				]);
				expect(run.load.mock.calls[0][1], label).not.toHaveProperty('referer');
				expect(run.load.mock.calls[2][1], label).not.toHaveProperty('referer');
				// Each load is its own turn in the queue, under the same 60 s.
				expect(
					run.slot.mock.calls.map(([url, , options]) => [url, options]),
					label
				).toEqual([
					[PLAIN_FETCH, { timeoutMs: BROWSER_LOAD_TIMEOUT_MS }],
					[SUBMIT, { timeoutMs: BROWSER_LOAD_TIMEOUT_MS }],
					[PLAIN_FETCH, { timeoutMs: BROWSER_LOAD_TIMEOUT_MS }]
				]);

				// The press carries the form's hidden fields and nothing else.
				const press = new URL(run.load.mock.calls[1][0]);
				expect(`${press.origin}${press.pathname}`, label).toBe(
					'https://www.amazon.co.uk/errors_page/validateCaptcha'
				);
				expect([...press.searchParams], label).toEqual([
					['amzn', 'BViCudyBCTZOr0cbtJ45lA=='],
					['amzn-r', '/'],
					['field-keywords', 'BJLEFX']
				]);
			}
		}
	});

	it('no reload after a clean landing', async () => {
		for (const landedAt of [PLAIN_FETCH, PLAIN_URL]) {
			const runs = await bothWays(() => [
				browserPage(wallHtml),
				browserPage(fixtures['recorded-plain'], 200, landedAt)
			]);
			for (const { name, result, run, before } of runs) {
				const label = `${name}, landing on ${landedAt}`;
				expect(result, label).toStrictEqual(RECORDED_SUCCESS);
				expect(run.log, label).toEqual([...before, `browser ${PLAIN_FETCH}`, `browser ${SUBMIT}`]);
				expect(run.load, label).toHaveBeenCalledTimes(2);
			}
		}
	});

	it('no image reader: a real captcha is handed over, never submitted', async () => {
		for (const status of [200, 503]) {
			const runs = await bothWays(() => [browserPage(fixtures['synthetic-captcha'], status)]);
			for (const { name, result, run, before } of runs) {
				const label = `${name}, HTTP ${status}`;
				expect(result, label).toStrictEqual(HANDED_OVER);
				// The bridge has no readCaptcha. Nothing typed or submitted: no further load, and no plain request.
				expect(run.log, label).toEqual([...before, `browser ${PLAIN_FETCH}`]);
				expect(run.load, label).toHaveBeenCalledOnce();
			}
		}
	});

	it('one press only', async () => {
		const wallAgain = [
			['the button-only wall at the press', () => browserPage(wallHtml, 200, SUBMIT)],
			['the button-only wall at the product page', () => browserPage(wallHtml)],
			['a real captcha', () => browserPage(fixtures['synthetic-captcha'], 503)]
		] as [string, () => BrowserPage][];
		for (const [wallName, wallPage] of wallAgain) {
			// The press itself walls again.
			for (const { name, result, run, before } of await bothWays(() => [
				browserPage(wallHtml),
				wallPage()
			])) {
				const label = `${name}, ${wallName} after the press`;
				expect(result, label).toStrictEqual(HANDED_OVER);
				expect(run.log, label).toEqual([...before, `browser ${PLAIN_FETCH}`, `browser ${SUBMIT}`]);
			}
			// The press lands elsewhere and the reload walls.
			for (const { name, result, run, before } of await bothWays(() => [
				browserPage(wallHtml),
				pressedHome(),
				wallPage()
			])) {
				const label = `${name}, ${wallName} at the reload`;
				expect(result, label).toStrictEqual(HANDED_OVER);
				expect(run.log, label).toEqual([
					...before,
					`browser ${PLAIN_FETCH}`,
					`browser ${SUBMIT}`,
					`browser ${PLAIN_FETCH}`
				]);
			}
		}
	});

	it('a reload that fails after the press fails the check', async () => {
		for (const [reload, message] of [
			[{ refused: 'off_site' }, 'browser page left amazon.co.uk'],
			[clientError('timeout'), 'browser page load timed out']
		] as [BrowserPage | Error, string][]) {
			for (const { name, result, run, before } of await bothWays(() => [
				browserPage(wallHtml),
				pressedHome(),
				reload
			])) {
				const label = `${name}, ${message}`;
				expect(result, label).toStrictEqual({
					ok: false,
					reason: 'fetch_failed',
					message,
					stage: 'browser'
				});
				expect(run.log, label).toEqual([
					...before,
					`browser ${PLAIN_FETCH}`,
					`browser ${SUBMIT}`,
					`browser ${PLAIN_FETCH}`
				]);
			}
		}
	});

	it('a landing on another page is fetch_failed at landing', async () => {
		const ELSEWHERE = {
			ok: false,
			reason: 'fetch_failed',
			message: 'product page redirected to a different page',
			stage: 'landing'
		};
		for (const url of [`${HOME}dp/B0OTHERASN`, HOME, `${HOME}ap/signin`]) {
			const elsewhere = () => browserPage(fixtures['recorded-plain'], 200, url);
			// The product load itself, and the reload after a press.
			for (const [when, pages] of [
				['the product load', () => [elsewhere()]],
				['the reload', () => [browserPage(wallHtml), pressedHome(), elsewhere()]]
			] as [string, () => BrowserPage[]][]) {
				for (const { name, result } of await bothWays(pages)) {
					expect(result, `${name}, ${when} landing on ${url}`).toStrictEqual(ELSEWHERE);
				}
			}
		}
	});

	it('a read page keeps its stage', async () => {
		for (const fixture of ['synthetic-no-buy-box', 'synthetic-no-price']) {
			const read = () => browserPage(fixtures[fixture]);
			const expected = classifyProductPage(fixtures[fixture]);
			expect(expected, fixture).toMatchObject({ ok: false });
			expect(expected, fixture).not.toMatchObject({ stage: 'browser' });
			for (const [when, pages] of [
				['the product load', () => [read()]],
				['the press landing', () => [browserPage(wallHtml), read()]],
				['the reload', () => [browserPage(wallHtml), pressedHome(), read()]]
			] as [string, () => BrowserPage[]][]) {
				for (const { name, result } of await bothWays(pages)) {
					expect(result, `${name}, ${fixture} at ${when}`).toStrictEqual(expected);
				}
			}
		}
		expect(classifyProductPage(fixtures['synthetic-no-buy-box'])).toMatchObject({
			stage: 'offer'
		});
	});

	it('the press landing is capped and guarded', async () => {
		const plainHtml = fixtures['recorded-plain'];
		const filler = 5 * 1024 * 1024 + 1 - Buffer.byteLength(plainHtml) - '<!---->'.length;
		const overCap = `${plainHtml}<!--${'x'.repeat(filler)}-->`;
		expect(Buffer.byteLength(overCap)).toBeGreaterThan(MAX_PAGE_BYTES);

		parseSpy.mockClear();
		for (const { name, result, run, before } of await bothWays(() => [
			browserPage(wallHtml),
			browserPage(overCap)
		])) {
			expect(result, name).toStrictEqual({
				ok: false,
				reason: 'fetch_failed',
				message: 'browser page too large',
				stage: 'browser'
			});
			expect(run.log, name).toEqual([...before, `browser ${PLAIN_FETCH}`, `browser ${SUBMIT}`]);
		}
		expect(parseSpy.mock.calls.some(([html]) => html.length > MAX_PAGE_BYTES)).toBe(false);

		const { guard, page } = outrunningPage();
		const guarded = createAmazonAdapter(undefined, { guard });
		const slow = rig(wallsAfterClick(), [browserPage(wallHtml), page]);
		const started = performance.now();
		const result: CheckResult = await slow.check(guarded);
		expect(result).toStrictEqual({
			ok: false,
			reason: 'parse_failed',
			message: 'product page took too long to read',
			stage: 'parse'
		});
		expect('pricePence' in result).toBe(false);
		expect(performance.now() - started).toBeLessThan(1000);
		expect(slow.log).toEqual([...PLAIN_WALL, `browser ${PLAIN_FETCH}`, `browser ${SUBMIT}`]);
	});

	it('short links still resolve by plain fetch', async () => {
		const SHORT = 'https://amzn.eu/d/abc';
		const { adapter } = await armed();
		const log: string[] = [];
		const client = slotClient({ [SHORT]: { status: 301, location: `${PLAIN_URL}?ref=x` } }, log);
		const { bridge } = fakeBrowser([browserPage(fixtures['recorded-plain'])], log);

		expect(
			await adapter.check(new URL(SHORT), { client: client.client, browser: bridge })
		).toStrictEqual(RECORDED_SUCCESS);
		expect(log).toEqual([`plain ${SHORT}`, `browser ${PLAIN_FETCH}`]);
	});

	describe('captcha', () => {
		const captchaHtml = fixtures['synthetic-captcha'];
		const IMAGE = 'https://images-na.ssl-images-amazon.com/captcha/synthetic/Captcha_synthetic.jpg';
		const VALIDATE = 'https://www.amazon.co.uk/errors/validateCaptcha';
		/** Where the synthetic captcha's form goes with this answer typed in. */
		const answerUrl = (answer: string) =>
			`${VALIDATE}?amzn=SyntheticToken000&amzn-r=%2Fdp%2F${PLAIN_ASIN}&field-keywords=${answer}`;
		const captcha = () => browserPage(captchaHtml);
		const product = () => browserPage(fixtures['recorded-plain']);
		const FIRST_TRY: CaptchaReading = { answer: 'ABCDEF' };
		const SECOND_TRY: CaptchaReading = { answer: 'GHJKLM' };
		const UNREADABLE: CaptchaReading = { unreadable: true };

		type Pages = (BrowserPage | Error)[] | ((load: number) => BrowserPage);
		type Readings = (CaptchaReading | Error)[] | (() => CaptchaReading);

		/** A bridge that can read captcha images; each read is logged as 'image <url>'. */
		function captchaBrowser(pages: Pages, readings: Readings, log: string[]) {
			let loads = 0;
			const load = vi.fn(async (url: string, options: BrowserLoadOptions): Promise<BrowserPage> => {
				void options;
				log.push(`browser ${url}`);
				const page = typeof pages === 'function' ? pages(++loads) : pages.shift();
				if (page === undefined) throw new Error(`unexpected browser load of ${url}`);
				if (page instanceof Error) throw page;
				return page;
			});
			const readCaptcha = vi.fn(
				async (url: string, options: BrowserLoadOptions): Promise<CaptchaReading> => {
					void options;
					log.push(`image ${url}`);
					const reading = typeof readings === 'function' ? readings() : readings.shift();
					if (reading === undefined) throw new Error(`unexpected image read of ${url}`);
					if (reading instanceof Error) throw reading;
					return reading;
				}
			);
			return { bridge: { load, readCaptcha } satisfies BrowserBridge, load, readCaptcha };
		}

		/**
		 * One check in the browser. A normal one starts browser-first; the 24-hour try uses
		 * a fresh adapter, which would otherwise start with a plain request.
		 */
		async function run(pages: Pages, readings: Readings = [], mode?: CheckDeps['mode']) {
			const adapter = mode === 'probe' ? createAmazonAdapter() : (await armed()).adapter;
			const log: string[] = [];
			const { client, request, slot } = slotClient({}, log);
			const browser = captchaBrowser(pages, readings, log);
			const result: CheckResult = await adapter.check(new URL(PLAIN_URL), {
				client,
				browser: browser.bridge,
				mode
			});
			const submits = log.filter((line) => line.includes('/errors/validateCaptcha'));
			return { ...browser, result, log, submits, request, slot };
		}

		it('solved', async () => {
			// The answer leads to the product page itself.
			const direct = await run([captcha(), product()], [FIRST_TRY]);
			expect(direct.result).toStrictEqual({ ...RECORDED_SUCCESS, captcha: 'solved' });
			expect(direct.log).toEqual([
				`browser ${PLAIN_FETCH}`,
				`image ${IMAGE}`,
				`browser ${answerUrl('ABCDEF')}`
			]);
			const signal = expect.any(AbortSignal);
			expect(direct.readCaptcha.mock.calls).toEqual([[IMAGE, { referer: PLAIN_FETCH, signal }]]);
			expect(direct.load.mock.calls[1]).toEqual([
				answerUrl('ABCDEF'),
				{ referer: PLAIN_FETCH, signal }
			]);
			// Each is its own turn in the client's queue, under the same time limit.
			expect(direct.slot.mock.calls.map(([url, , options]) => [url, options])).toEqual(
				[PLAIN_FETCH, IMAGE, answerUrl('ABCDEF')].map((url) => [
					url,
					{ timeoutMs: BROWSER_LOAD_TIMEOUT_MS }
				])
			);

			// It leads elsewhere: the product page is loaded once more.
			const viaHome = await run([captcha(), pressedHome(), product()], [FIRST_TRY]);
			expect(viaHome.result).toStrictEqual({ ...RECORDED_SUCCESS, captcha: 'solved' });
			expect(viaHome.submits).toHaveLength(1);
			expect(viaHome.log.at(-1)).toBe(`browser ${PLAIN_FETCH}`);

			// The first answer is wrong, the second right.
			const second = await run([captcha(), captcha(), product()], [FIRST_TRY, SECOND_TRY]);
			expect(second.result).toStrictEqual({ ...RECORDED_SUCCESS, captcha: 'solved' });
			expect(second.submits).toEqual(
				['ABCDEF', 'GHJKLM'].map((answer) => `browser ${answerUrl(answer)}`)
			);
		});

		it('solved, then a product that cannot be bought', async () => {
			const expected = classifyProductPage(fixtures['synthetic-unavailable']);
			expect(expected).toMatchObject({ ok: false, reason: 'unavailable' });
			const { result } = await run(
				[captcha(), browserPage(fixtures['synthetic-unavailable'])],
				[FIRST_TRY]
			);
			expect(result).toStrictEqual({ ...expected, captcha: 'solved' });
		});

		it('an answer that ends on an error page does not count as solved', async () => {
			const { result } = await run(
				[captcha(), browserPage('Service Unavailable', 503)],
				[FIRST_TRY]
			);
			expect(result).toStrictEqual({
				ok: false,
				reason: 'fetch_failed',
				message: 'product page returned HTTP 503',
				stage: 'request'
			});
		});

		it('two tries', async () => {
			expect(MAX_CAPTCHA_IMAGES).toBe(2);
			for (const [name, readings, submits] of [
				['wrong, wrong', [FIRST_TRY, SECOND_TRY], ['ABCDEF', 'GHJKLM']],
				['unreadable, wrong', [UNREADABLE, SECOND_TRY], ['GHJKLM']],
				['wrong, unreadable', [FIRST_TRY, UNREADABLE], ['ABCDEF']],
				['unreadable, unreadable', [UNREADABLE, UNREADABLE], []]
			] as [string, CaptchaReading[], string[]][]) {
				// Amazon never stops asking, and a third image would be read as well.
				const check = await run(captcha, [...readings, FIRST_TRY]);
				expect(check.result, name).toStrictEqual(HANDED_OVER);
				expect(check.readCaptcha, name).toHaveBeenCalledTimes(2);
				expect(check.submits, name).toEqual(
					submits.map((answer) => `browser ${answerUrl(answer)}`)
				);
			}
		});

		it('nothing is submitted for an unreadable image', async () => {
			const { result, log } = await run([captcha(), product()], [UNREADABLE]);
			// The product page came back without a captcha: read as usual, and not solved.
			expect(result).toStrictEqual(RECORDED_SUCCESS);
			expect(log).toEqual([`browser ${PLAIN_FETCH}`, `image ${IMAGE}`, `browser ${PLAIN_FETCH}`]);
		});

		it('never submits another form', async () => {
			const SIGN_IN = 'https://www.amazon.co.uk/ap/signin';
			for (const [fixture, url, expected] of [
				[
					'synthetic-sign-in',
					SIGN_IN,
					{
						ok: false,
						reason: 'fetch_failed',
						message: 'product page redirected to a different page',
						stage: 'landing'
					}
				],
				['synthetic-puzzle', PLAIN_FETCH, HANDED_OVER],
				['synthetic-captcha-changed', PLAIN_FETCH, HANDED_OVER]
			] as [string, string, object][]) {
				const { result, log } = await run(
					() => browserPage(fixtures[fixture], 200, url),
					() => FIRST_TRY
				);
				expect(result, fixture).toStrictEqual(expected);
				expect(log, fixture).toEqual([`browser ${PLAIN_FETCH}`]);
			}
		});

		it('no wall loop', async () => {
			const button = () => browserPage(wallHtml);
			const cycles: [string, (() => BrowserPage)[], CaptchaReading, number][] = [
				['captcha first', [captcha, button], FIRST_TRY, 4],
				['button first', [button, captcha], FIRST_TRY, 3],
				['unreadable', [captcha, button], UNREADABLE, 3],
				// The longest: every submit lands elsewhere, so each is followed by a reload.
				['by way of home', [captcha, pressedHome, button, pressedHome], FIRST_TRY, 7]
			];
			for (const [name, cycle, reading, loads] of cycles) {
				const { result, load } = await run(
					(n) => {
						// Fails here, rather than hanging, if the loop has no end.
						if (n > 20) throw new Error('the walls never ended');
						return cycle[(n - 1) % cycle.length]();
					},
					() => reading
				);
				expect(result, name).toStrictEqual(HANDED_OVER);
				expect(load, name).toHaveBeenCalledTimes(loads);
			}
		});

		it('image read ended', async () => {
			const usedTries: [string, CaptchaReading | Error][] = [
				...(['off_site', 'too_large', 'crashed'] as const).map(
					(refused): [string, CaptchaReading] => [refused, { refused }]
				),
				['timed out', clientError('timeout')],
				['rejected', new Error('read exploded')]
			];
			for (const [name, reading] of usedTries) {
				// One used try: the next image is still read, and nothing was submitted for this one.
				const once = await run([captcha(), captcha(), product()], [reading, SECOND_TRY]);
				expect(once.result, name).toStrictEqual({ ...RECORDED_SUCCESS, captcha: 'solved' });
				expect(once.submits, name).toEqual([`browser ${answerUrl('GHJKLM')}`]);

				const twice = await run(captcha, () => {
					if (reading instanceof Error) throw reading;
					return reading;
				});
				expect(twice.result, name).toStrictEqual(HANDED_OVER);
				expect(twice.readCaptcha, name).toHaveBeenCalledTimes(2);
			}

			// The app is quitting: a failed check, not a captcha for the user.
			for (const before of [[], [UNREADABLE]] as CaptchaReading[][]) {
				const { result, load } = await run(captcha, [...before, { refused: 'stopped' }]);
				expect(result).toStrictEqual({
					ok: false,
					reason: 'fetch_failed',
					message: 'browser was stopped before the page loaded',
					stage: 'browser'
				});
				expect(load).toHaveBeenCalledTimes(before.length + 1);
			}
		});

		it('sent nowhere else', async () => {
			const log: string[] = [];
			const { client, slot } = slotClient(wallsAfterClick(), log);
			const { bridge } = captchaBrowser(
				[browserPage(wallHtml), captcha(), captcha(), pressedHome(), product()],
				[UNREADABLE, FIRST_TRY],
				log
			);
			expect(
				await createAmazonAdapter().check(new URL(PLAIN_URL), { client, browser: bridge })
			).toStrictEqual({ ...RECORDED_SUCCESS, captcha: 'solved' });

			const hosts = (kind: string) =>
				new Set(
					log
						.filter((line) => line.startsWith(`${kind} `))
						.map((line) => new URL(line.slice(kind.length + 1)).host)
				);
			const amazon = new Set(['www.amazon.co.uk']);
			expect(hosts('plain')).toEqual(amazon);
			expect(hosts('browser')).toEqual(amazon);
			expect(hosts('image')).toEqual(new Set([new URL(IMAGE).host]));
			expect(new Set(slot.mock.calls.map(([url]) => new URL(url).host))).toEqual(
				new Set(['www.amazon.co.uk', new URL(IMAGE).host])
			);
		});

		it('keeps the answer to itself', async () => {
			const leak = () => new Error(`failed: ${answerUrl('ABCDEF')}`);
			const SHORT = 'https://amzn.eu/d/abc';
			// A page whose html cannot be read throws where no load failure is caught.
			const unreadablePage = (): BrowserPage => ({
				url: PLAIN_FETCH,
				status: 200,
				get html(): string {
					throw leak();
				}
			});
			for (const [name, reply, message, stage] of [
				['a rejected load', leak, 'browser page load failed', 'browser'],
				['a throw', unreadablePage, 'check failed in the browser', 'adapter']
			] as [string, () => BrowserPage | Error, string, string][]) {
				for (const [url, product] of [
					[PLAIN_URL, {}],
					[SHORT, { product: { shop: 'amazon-uk', productId: PLAIN_ASIN } }]
				] as [string, object][]) {
					const { client } = slotClient({
						[SHORT]: { status: 301, location: PLAIN_URL },
						...wallsAfterClick()
					});
					const { bridge, load } = captchaBrowser([captcha(), reply()], [FIRST_TRY], []);
					const result = await createAmazonAdapter().check(new URL(url), {
						client,
						browser: bridge
					});
					expect(load, name).toHaveBeenCalledTimes(2);
					expect(JSON.stringify(result), name).not.toMatch(/ABCDEF|validateCaptcha/);
					expect(result, name).toStrictEqual({
						ok: false,
						reason: 'fetch_failed',
						message,
						stage,
						...product
					});
				}
			}
		});

		it('the 24-hour try only looks', async () => {
			const met = await run(captcha, () => FIRST_TRY, 'probe');
			expect(met.result).toStrictEqual(HANDED_OVER);
			expect(met.log).toEqual([`browser ${PLAIN_FETCH}`]);

			// Pressing the button may lead to a captcha: still no image, still no answer.
			const pressed = await run(
				(n) => (n === 1 ? browserPage(wallHtml) : captcha()),
				() => FIRST_TRY,
				'probe'
			);
			expect(pressed.result).toStrictEqual(HANDED_OVER);
			expect(pressed.log).toEqual([`browser ${PLAIN_FETCH}`, `browser ${SUBMIT}`]);

			// Through checkUrl, which passes the mode on.
			const log: string[] = [];
			const { client } = slotClient({ [PLAIN_FETCH]: plainPage() }, log);
			const { bridge } = captchaBrowser([product()], [], log);
			expect(await checkUrl(PLAIN_URL, { client, browser: bridge, mode: 'probe' })).toStrictEqual({
				...RECORDED_SUCCESS,
				captcha: 'gone'
			});
			expect(log).toEqual([`browser ${PLAIN_FETCH}`]);
		});

		it('the 24-hour try only looks: without a browser or a product link it asks for nothing', async () => {
			const cases: [string, string, boolean][] = [
				['no bridge', PLAIN_URL, false],
				['a short link', 'https://amzn.eu/d/abc', true]
			];
			for (const [name, url, withBridge] of cases) {
				const log: string[] = [];
				const { client } = slotClient({}, log);
				const { bridge } = captchaBrowser([], [], log);
				const result = await createAmazonAdapter().check(new URL(url), {
					client,
					browser: withBridge ? bridge : undefined,
					mode: 'probe'
				});
				expect(result, name).toStrictEqual({
					ok: false,
					reason: 'fetch_failed',
					message: 'the captcha try needs the browser and a product link',
					stage: 'browser'
				});
				expect(log, name).toEqual([]);
			}
		});

		it('the try reports what it saw', async () => {
			const gone: [string, BrowserPage, object][] = [
				['the product', product(), RECORDED_SUCCESS],
				[
					'another product',
					browserPage(fixtures['recorded-plain'], 200, `${HOME}dp/B0OTHERASN`),
					{
						ok: false,
						reason: 'fetch_failed',
						message: 'product page redirected to a different page',
						stage: 'landing'
					}
				],
				[
					'an unavailable product',
					browserPage(fixtures['synthetic-unavailable']),
					classifyProductPage(fixtures['synthetic-unavailable'])
				],
				[
					'its own 404',
					browserPage('Not Found', 404),
					{
						ok: false,
						reason: 'not_found',
						message: 'product not found (HTTP 404)',
						stage: 'request'
					}
				]
			];
			for (const [name, page, expected] of gone) {
				const { result } = await run([page], [], 'probe');
				expect(result, name).toStrictEqual({ ...expected, captcha: 'gone' });
			}

			const proveNothing: [string, () => BrowserPage][] = [
				['the button-only wall', () => browserPage(wallHtml)],
				['a captcha', captcha],
				['a puzzle', () => browserPage(fixtures['synthetic-puzzle'])],
				['a changed captcha', () => browserPage(fixtures['synthetic-captcha-changed'])],
				['a 503', () => browserPage('Service Unavailable', 503)],
				['the home page', pressedHome]
			];
			for (const [name, page] of proveNothing) {
				const { result } = await run(page, [], 'probe');
				expect(result.ok, name).toBe(false);
				expect(result, name).not.toHaveProperty('captcha');
			}
		});

		it('the try presses the button', async () => {
			for (const [name, after] of [
				['straight to the product', []],
				['by way of the home page', [pressedHome()]]
			] as [string, BrowserPage[]][]) {
				const { result, log } = await run(
					[browserPage(wallHtml), ...after, product()],
					[],
					'probe'
				);
				expect(result, name).toStrictEqual({ ...RECORDED_SUCCESS, captcha: 'gone' });
				expect(log.slice(0, 2), name).toEqual([`browser ${PLAIN_FETCH}`, `browser ${SUBMIT}`]);
				expect(log, name).toHaveLength(2 + after.length);
			}
		});
	});
});
