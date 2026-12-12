import { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import { parse } from 'node-html-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRateLimitedClient, MAX_PAGE_BYTES, type FetchLike } from '../http-client.ts';
import { checkUrl, getSharedClient } from '../index.ts';
import type {
	ShopClient,
	ShopClientErrorKind,
	ShopRequestOptions,
	ShopResponse
} from '../types.ts';
import { amazonAdapter, createAmazonAdapter, REQUEST_HEADERS } from './adapter.ts';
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
				kind: 'needs_check'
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
	/** node-html-parser is quadratic on unclosed comments: far over a 10 ms guard, unguarded. */
	const PATHOLOGICAL = '<!--'.repeat(40_000);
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
		const guarded = () => createAmazonAdapter(undefined, { guard: { timeoutMs: 10 } });
		for (const [name, replies] of [
			['product page', { [PLAIN_FETCH]: { status: 200, body: PATHOLOGICAL } }],
			[
				'page after the click',
				{ [PLAIN_FETCH]: [wall(), { status: 200, body: PATHOLOGICAL }], [SUBMIT]: cleared() }
			]
		] as [string, Record<string, Reply | Reply[]>][]) {
			const { client } = fakeClient(replies);
			const started = performance.now();
			expect(await check(client, guarded()), name).toStrictEqual(TOO_SLOW);
			// Ended by the guard, not by the parse finishing on its own (over a second).
			expect(performance.now() - started, name).toBeLessThan(1000);
		}

		// The same adapter still reads an ordinary page afterwards.
		const { client } = fakeClient({ [PLAIN_FETCH]: plainPage() });
		expect(await check(client, guarded())).toMatchObject({ ok: true, pricePence: 1999 });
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
