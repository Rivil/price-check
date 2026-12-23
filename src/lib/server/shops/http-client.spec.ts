import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import {
	ClientError,
	MAX_PAGE_BYTES,
	MAX_REDIRECT_HOPS,
	clientConfigFromEnv,
	createRateLimitedClient,
	getSharedClient,
	type ClientErrorKind,
	type FetchLike
} from './http-client.ts';

const CO_UK = 'https://www.amazon.co.uk/dp/B0ABC12345';
const SHORT = 'https://amzn.eu/d/AbC123';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Call = { url: string; init: RequestInit; at: number };

/** A fetch spy recording when each call starts and how many overlap. */
function fakeFetch(handler: (url: string, init: RequestInit) => Promise<Response> | Response) {
	const calls: Call[] = [];
	let inFlight = 0;
	let maxInFlight = 0;
	const fetch = vi.fn<FetchLike>(async (url, init) => {
		calls.push({ url, init, at: Date.now() });
		inFlight += 1;
		maxInFlight = Math.max(maxInFlight, inFlight);
		try {
			return await handler(url, init);
		} finally {
			inFlight -= 1;
		}
	});
	return { fetch, calls, maxInFlight: () => maxInFlight };
}

function sequence(values: number[]) {
	let i = 0;
	return () => values[Math.min(i++, values.length - 1)];
}

describe('createRateLimitedClient', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('serial FIFO', async () => {
		const settledAt: number[] = [];
		const { fetch, calls, maxInFlight } = fakeFetch(async (url) => {
			await delay(100);
			return new Response(url);
		});
		const client = createRateLimitedClient({ fetch });
		const urls = [1, 2, 3, 4, 5].map((n) => `https://shop${n}.example/p/${n}`);

		const results = urls.map((url, i) =>
			client.request(url).then((response) => {
				settledAt[i] = Date.now();
				return response;
			})
		);
		await vi.runAllTimersAsync();
		const responses = await Promise.all(results);

		expect(maxInFlight()).toBe(1);
		expect(calls.map((call) => call.url)).toEqual(urls);
		expect(responses.map((response) => response.body)).toEqual(urls);
		for (let i = 1; i < urls.length; i++) {
			expect(calls[i].at).toBeGreaterThanOrEqual(settledAt[i - 1]);
		}
	});

	it('gap after settle', async () => {
		const { fetch, calls } = fakeFetch(async () => {
			if (calls.length === 1) await delay(3000);
			return new Response('ok');
		});
		const client = createRateLimitedClient({
			fetch,
			minGapMs: 5000,
			jitterMs: 2000,
			random: () => 0.5
		});

		const both = Promise.all([client.request(CO_UK), client.request(CO_UK)]);
		await vi.runAllTimersAsync();
		await both;

		expect(calls.map((call) => call.at)).toEqual([0, 9000]);
	});

	it('per-request jitter', async () => {
		const { fetch, calls } = fakeFetch(() => new Response('ok'));
		const client = createRateLimitedClient({
			fetch,
			minGapMs: 5000,
			jitterMs: 2000,
			random: sequence([0, 0.5])
		});

		const all = Promise.all([client.request(CO_UK), client.request(CO_UK), client.request(CO_UK)]);
		await vi.runAllTimersAsync();
		await all;

		expect(calls.map((call) => call.at)).toEqual([0, 5000, 11000]);
	});

	it('cross-host', async () => {
		const { fetch, calls, maxInFlight } = fakeFetch(async (url) => {
			if (url === CO_UK) await delay(3000);
			return new Response('ok');
		});
		const client = createRateLimitedClient({ fetch, minGapMs: 5000, jitterMs: 0 });

		const all = Promise.all([client.request(CO_UK), client.request(SHORT)]);
		await vi.runAllTimersAsync();
		await all;

		expect(calls.map((call) => [call.url, call.at])).toEqual([
			[CO_UK, 0],
			[SHORT, 3000]
		]);
		expect(maxInFlight()).toBe(1);
	});

	it('failure releases queue', async () => {
		const { fetch, calls } = fakeFetch(() => {
			if (calls.length === 1) throw new TypeError('fetch failed');
			return new Response('second');
		});
		const client = createRateLimitedClient({
			fetch,
			minGapMs: 5000,
			jitterMs: 2000,
			random: () => 0
		});

		const first = client.request(CO_UK).catch((error: unknown) => error);
		const second = client.request(CO_UK);
		await vi.runAllTimersAsync();

		const error = await first;
		expect(error).toBeInstanceOf(ClientError);
		expect((error as ClientError).kind).toBe('network');
		expect((await second).body).toBe('second');
		expect(calls.map((call) => call.at)).toEqual([0, 5000]);
	});

	it('timeout', async () => {
		const signals: AbortSignal[] = [];
		const { fetch, calls } = fakeFetch((_url, init) => {
			signals.push(init.signal as AbortSignal);
			if (calls.length === 1) return new Promise<Response>(() => {});
			if (calls.length === 2) {
				// Headers arrive, then the body stalls forever.
				return new Response(new ReadableStream({ start() {} }), { status: 200 });
			}
			return new Response('third');
		});
		const client = createRateLimitedClient({
			fetch,
			minGapMs: 1,
			jitterMs: 0,
			timeoutMs: 15000
		});
		const rejectedAt: number[] = [];
		const capture = (promise: Promise<unknown>) =>
			promise.catch((error: unknown) => {
				rejectedAt.push(Date.now());
				return error;
			});

		const hung = capture(client.request('https://a.example/1'));
		const stalled = capture(client.request('https://b.example/2'));
		const third = client.request('https://c.example/3');
		await vi.runAllTimersAsync();

		for (const error of [await hung, await stalled]) {
			expect(error).toBeInstanceOf(ClientError);
			expect((error as ClientError).kind).toBe('timeout');
		}
		expect(rejectedAt).toEqual([15000, 30000]);
		expect(signals[0].aborted).toBe(true);
		expect(signals[1].aborted).toBe(true);
		expect((await third).body).toBe('third');
		expect(calls[2].at).toBe(30000);
	});

	it('redirect-only', async () => {
		const cancel = vi.fn();
		const { fetch, calls } = fakeFetch(
			() =>
				new Response(new ReadableStream({ cancel }), {
					status: 301,
					headers: { location: CO_UK }
				})
		);
		const client = createRateLimitedClient({ fetch });

		const pending = client.request(SHORT, {
			method: 'GET',
			redirect: 'manual',
			readBody: false,
			headers: { 'accept-language': 'en-GB' }
		});
		await vi.runAllTimersAsync();
		const response = await pending;

		expect(response.body).toBeNull();
		expect(response.status).toBe(301);
		expect(response.headers.get('location')).toBe(CO_UK);
		expect(response.url).toBe(SHORT);
		expect(cancel).toHaveBeenCalledOnce();
		// A 'manual' caller gets the 3xx itself: its Location is never requested.
		expect(calls).toHaveLength(1);
		expect(calls[0].init.redirect).toBe('manual');
		expect(calls[0].init.method).toBe('GET');
		expect(calls[0].init.headers).toEqual({ 'accept-language': 'en-GB' });
	});

	it('defaults', async () => {
		const { fetch, calls } = fakeFetch(() => new Response('body'));
		const client = createRateLimitedClient({ fetch });

		const pending = client.request(CO_UK);
		await vi.runAllTimersAsync();

		expect((await pending).body).toBe('body');
		expect(calls[0].init.method).toBe('GET');
		// The client follows redirects itself, one checked hop at a time.
		expect(calls[0].init.redirect).toBe('manual');
	});

	it('default gap', async () => {
		// 5000ms minimum gap plus up to 2000ms jitter when the options leave them out.
		const cases: [Parameters<typeof createRateLimitedClient>[0], number][] = [];
		for (const [random, gap] of [
			[1, 7000],
			[0, 5000]
		]) {
			cases.push([{ random: () => random }, gap]);
			cases.push([{ random: () => random, minGapMs: undefined, jitterMs: undefined }, gap]);
		}

		for (const [options, gap] of cases) {
			vi.setSystemTime(0);
			const { fetch, calls } = fakeFetch(() => new Response('ok'));
			const client = createRateLimitedClient({ ...options, fetch });

			const both = Promise.all([client.request(CO_UK), client.request(CO_UK)]);
			await vi.runAllTimersAsync();
			await both;

			expect(
				calls.map((call) => call.at),
				JSON.stringify(options)
			).toEqual([0, gap]);
		}
	});

	it('default timeout', async () => {
		for (const options of [{}, { timeoutMs: undefined }]) {
			vi.setSystemTime(0);
			const { fetch } = fakeFetch(() => new Promise<Response>(() => {}));
			const client = createRateLimitedClient({ ...options, fetch });
			let settled: unknown = 'pending';

			const pending = client.request(CO_UK).catch((error: unknown) => {
				settled = error;
			});
			await vi.advanceTimersByTimeAsync(14999);
			expect(settled, JSON.stringify(options)).toBe('pending');

			await vi.advanceTimersByTimeAsync(1);
			await pending;
			expect(settled).toBeInstanceOf(ClientError);
			expect((settled as ClientError).kind).toBe('timeout');
		}
	});

	it('no needless sleep', async () => {
		// The first request settles at 0; the second starts exactly at, or after, its slot.
		for (const startedAt of [5000, 100000]) {
			const sleep = vi.fn(async () => {});
			const { fetch } = fakeFetch(() => new Response('ok'));
			const client = createRateLimitedClient({
				fetch,
				sleep,
				now: sequence([0, startedAt]),
				random: () => 0,
				minGapMs: 5000,
				jitterMs: 2000
			});

			await client.request(CO_UK);
			const second = client.request(CO_UK);
			await vi.runAllTimersAsync();
			await second;

			expect(sleep, String(startedAt)).not.toHaveBeenCalled();
		}
	});

	it('default fetch', async () => {
		const stub = vi.fn<FetchLike>(async () => new Response('stubbed'));
		vi.stubGlobal('fetch', stub);
		try {
			const client = createRateLimitedClient({});
			const pending = client.request(CO_UK, { method: 'GET', redirect: 'manual' });
			await vi.runAllTimersAsync();

			expect((await pending).body).toBe('stubbed');
			expect(stub).toHaveBeenCalledOnce();
			expect(stub.mock.calls[0][0]).toBe(CO_UK);
			expect(stub.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'manual' });
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('redirect-only without a body', async () => {
		const { fetch, calls } = fakeFetch(
			() => new Response(null, { status: 302, headers: { location: CO_UK } })
		);
		const client = createRateLimitedClient({ fetch });

		const pending = client.request(SHORT, { redirect: 'manual', readBody: false });
		await vi.runAllTimersAsync();
		const response = await pending;

		expect(response.status).toBe(302);
		expect(response.body).toBeNull();
		expect(calls).toHaveLength(1);
	});

	it('invalid url', async () => {
		const { fetch } = fakeFetch(() => new Response('ok'));
		const client = createRateLimitedClient({ fetch });

		const bad = client.request('not a url').catch((error: unknown) => error);
		const good = client.request(CO_UK);
		await vi.runAllTimersAsync();

		expect(await bad).toBeInstanceOf(ClientError);
		expect((await good).body).toBe('ok');
		expect(fetch).toHaveBeenCalledOnce();
	});

	// Every other timing test passes the defaults, so these use values that differ from them.
	it('configured gap', async () => {
		const { fetch, calls } = fakeFetch(() => new Response('ok'));
		const client = createRateLimitedClient({
			fetch,
			minGapMs: 1000,
			jitterMs: 400,
			random: () => 0.5
		});

		const both = Promise.all([client.request(CO_UK), client.request(CO_UK)]);
		await vi.runAllTimersAsync();
		await both;

		expect(calls.map((call) => call.at)).toEqual([0, 1200]);
	});

	it('configured timeout', async () => {
		const { fetch } = fakeFetch(() => new Promise<Response>(() => {}));
		const client = createRateLimitedClient({ fetch, timeoutMs: 3000 });
		let settled: unknown = 'pending';

		const pending = client.request(CO_UK).catch((error: unknown) => {
			settled = error;
		});
		await vi.advanceTimersByTimeAsync(2999);
		expect(settled).toBe('pending');

		await vi.advanceTimersByTimeAsync(1);
		await pending;
		expect(settled).toBeInstanceOf(ClientError);
		expect((settled as ClientError).kind).toBe('timeout');
	});

	it('timer cleanup', async () => {
		// A leaked deadline timer would hold the adapter:check process open after a check.
		const { fetch, calls } = fakeFetch(() => {
			if (calls.length === 2) throw new TypeError('fetch failed');
			return new Response('ok');
		});
		const client = createRateLimitedClient({ fetch });

		expect((await client.request('https://a.example/1')).body).toBe('ok');
		expect(vi.getTimerCount()).toBe(0);

		const error = await client.request('https://b.example/2').catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ClientError);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('error shapes', async () => {
		const boom = new TypeError('fetch failed');
		const { fetch, calls } = fakeFetch(() => {
			if (calls.length === 1) throw boom;
			return new Promise<Response>(() => {});
		});
		const client = createRateLimitedClient({ fetch, timeoutMs: 3000 });
		const shape = (error: unknown) => {
			expect(error).toBeInstanceOf(ClientError);
			const { name, kind, message, cause } = error as ClientError;
			return { name, kind, message, cause };
		};

		const network = client.request('https://a.example/1').catch((e: unknown) => e);
		const timeout = client.request('https://b.example/2').catch((e: unknown) => e);
		const invalid = client.request('not a url').catch((e: unknown) => e);
		await vi.runAllTimersAsync();

		expect(shape(await network)).toEqual({
			name: 'ClientError',
			kind: 'network',
			message: 'request failed: fetch failed',
			cause: boom
		});
		expect(shape(await timeout)).toEqual({
			name: 'ClientError',
			kind: 'timeout',
			message: 'request timed out after 3000ms',
			cause: undefined
		});
		const bad = shape(await invalid);
		expect(bad).toMatchObject({
			name: 'ClientError',
			kind: 'network',
			message: 'invalid URL: not a url'
		});
		expect(bad.cause).toBeInstanceOf(TypeError);
	});
});

/** Resolves to the rejection's ClientError kind, or fails the test if it resolved. */
async function rejectionKind(promise: Promise<unknown>): Promise<ClientErrorKind> {
	const error = await promise.then(
		() => new Error('expected a rejection'),
		(e: unknown) => e
	);
	expect(error).toBeInstanceOf(ClientError);
	return (error as ClientError).kind;
}

const KB64 = 64 * 1024;

/**
 * A body handed over in chunks, read on demand only (highWaterMark 0), so
 * `pulled` is exactly what the client asked for. No Content-Length is declared.
 */
function chunkedBody(chunks: Iterable<Uint8Array>) {
	const iterator = chunks[Symbol.iterator]();
	const stats = { pulled: 0, bytes: 0 };
	const cancel = vi.fn();
	const stream = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				const next = iterator.next();
				if (next.done) {
					controller.close();
					return;
				}
				stats.pulled += 1;
				stats.bytes += next.value.byteLength;
				controller.enqueue(next.value);
			},
			cancel
		},
		{ highWaterMark: 0 }
	);
	return { stream, stats, cancel };
}

/** 10 MB by default: twice the cap, so a client that ignores it reads to the end and fails fast. */
function* repeat(chunk: Uint8Array, times = (2 * MAX_PAGE_BYTES) / chunk.byteLength) {
	for (let i = 0; i < times; i++) yield chunk;
}

describe('body size cap', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('MAX_PAGE_BYTES is 5 MB', () => {
		expect(MAX_PAGE_BYTES).toBe(5 * 1024 * 1024);
	});

	it('stops reading at the cap', async () => {
		const { stream, stats, cancel } = chunkedBody(repeat(new Uint8Array(KB64).fill(97)));
		const { fetch } = fakeFetch(() => new Response(stream));
		const client = createRateLimitedClient({ fetch });

		const pending = rejectionKind(client.request(CO_UK));
		await vi.runAllTimersAsync();

		expect(await pending).toBe('too_large');
		expect(cancel).toHaveBeenCalledOnce();
		// At most one chunk past the cap is ever read.
		expect(stats.bytes).toBeGreaterThan(MAX_PAGE_BYTES);
		expect(stats.bytes).toBeLessThanOrEqual(MAX_PAGE_BYTES + KB64);
	});

	it('the cap is inclusive', async () => {
		const chunk = new Uint8Array(KB64).fill(97);
		const exact = chunkedBody(repeat(chunk, MAX_PAGE_BYTES / KB64));
		const over = chunkedBody([...repeat(chunk, MAX_PAGE_BYTES / KB64), new Uint8Array([97])]);
		// Under 5 M characters, over 5 MB: the cap counts UTF-8 bytes, not characters.
		const multibyte = 'é'.repeat(MAX_PAGE_BYTES / 2 + 1);
		expect(multibyte.length).toBeLessThan(MAX_PAGE_BYTES);
		const wide = chunkedBody([new TextEncoder().encode(multibyte)]);
		const bodies = [exact.stream, over.stream, wide.stream];
		const { fetch } = fakeFetch(() => new Response(bodies.shift()));
		const client = createRateLimitedClient({ fetch, minGapMs: 1, jitterMs: 0 });

		const atCap = client.request('https://a.example/1');
		const pastCap = rejectionKind(client.request('https://b.example/2'));
		const wideKind = rejectionKind(client.request('https://c.example/3'));
		await vi.runAllTimersAsync();

		expect((await atCap).body).toHaveLength(MAX_PAGE_BYTES);
		expect(await pastCap).toBe('too_large');
		expect(await wideKind).toBe('too_large');
	});

	it('decodes UTF-8 split across chunks', async () => {
		const bytes = new TextEncoder().encode('£1.99 – café');
		// Split inside the two-byte '£' and inside the three-byte '–'.
		const { stream } = chunkedBody([bytes.slice(0, 1), bytes.slice(1, 8), bytes.slice(8)]);
		const { fetch } = fakeFetch(() => new Response(stream));
		const client = createRateLimitedClient({ fetch });

		const pending = client.request(CO_UK);
		await vi.runAllTimersAsync();

		expect((await pending).body).toBe('£1.99 – café');
	});

	it('an empty body reads as an empty string', async () => {
		const { fetch } = fakeFetch(() => new Response(null, { status: 204 }));
		const client = createRateLimitedClient({ fetch });

		const pending = client.request(CO_UK);
		await vi.runAllTimersAsync();

		expect((await pending).body).toBe('');
	});

	it('a declared size over the cap is never read', async () => {
		const { stream, stats, cancel } = chunkedBody(repeat(new Uint8Array(KB64)));
		const { fetch } = fakeFetch(
			() => new Response(stream, { headers: { 'content-length': String(6 * 1024 * 1024) } })
		);
		const client = createRateLimitedClient({ fetch });

		const pending = rejectionKind(client.request(CO_UK));
		await vi.runAllTimersAsync();

		expect(await pending).toBe('too_large');
		expect(stats.pulled).toBe(0);
		expect(cancel).toHaveBeenCalledOnce();
	});

	it('a declared size at the cap is read', async () => {
		const { stream } = chunkedBody([new Uint8Array([111, 107])]);
		const { fetch } = fakeFetch(
			() => new Response(stream, { headers: { 'content-length': String(MAX_PAGE_BYTES) } })
		);
		const client = createRateLimitedClient({ fetch });

		const pending = client.request(CO_UK);
		await vi.runAllTimersAsync();

		expect((await pending).body).toBe('ok');
	});

	it('readBody false never reads, whatever the size', async () => {
		const { stream, stats, cancel } = chunkedBody(repeat(new Uint8Array(KB64)));
		const { fetch } = fakeFetch(
			() => new Response(stream, { headers: { 'content-length': String(6 * 1024 * 1024) } })
		);
		const client = createRateLimitedClient({ fetch });

		const pending = client.request(CO_UK, { readBody: false });
		await vi.runAllTimersAsync();

		expect((await pending).body).toBeNull();
		expect(stats.pulled).toBe(0);
		expect(cancel).toHaveBeenCalledOnce();
	});

	it('too_large does not wedge the queue', async () => {
		const { stream } = chunkedBody(repeat(new Uint8Array(KB64)));
		const { fetch } = fakeFetch((url) =>
			url === CO_UK ? new Response(stream) : new Response('next')
		);
		const client = createRateLimitedClient({ fetch });

		const first = rejectionKind(client.request(CO_UK));
		const second = client.request(SHORT);
		await vi.runAllTimersAsync();

		expect(await first).toBe('too_large');
		expect((await second).body).toBe('next');
	});
});

describe('decompressed cap', () => {
	let server: Server | undefined;
	afterEach(async () => {
		server?.closeAllConnections();
		await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
		server = undefined;
	});

	it('decompressed cap', async () => {
		// A gzip bomb served over loopback only (r-01): small on the wire, 20 MB inflated.
		const bomb = gzipSync(Buffer.alloc(20 * 1024 * 1024, '<p>price</p>'));
		expect(bomb.byteLength).toBeLessThan(MAX_PAGE_BYTES);
		server = createServer((_req, res) => {
			res.writeHead(200, {
				'content-type': 'text/html',
				'content-encoding': 'gzip',
				'content-length': String(bomb.byteLength)
			});
			res.end(bomb);
		});
		await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as AddressInfo;

		// Counts what the client reads of the inflated body, chunk by chunk.
		let read = 0;
		let largestChunk = 0;
		const countingFetch: FetchLike = async (input, init) => {
			const response = await globalThis.fetch(input, init);
			const reader = response.body?.getReader();
			const counted = new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						const next = await reader?.read();
						if (!next || next.done) {
							controller.close();
							return;
						}
						read += next.value.byteLength;
						largestChunk = Math.max(largestChunk, next.value.byteLength);
						controller.enqueue(next.value);
					},
					cancel: (reason) => reader?.cancel(reason)
				},
				{ highWaterMark: 0 }
			);
			return new Response(counted, { status: response.status, headers: response.headers });
		};
		const client = createRateLimitedClient({ fetch: countingFetch, timeoutMs: 10_000 });

		const kind = await rejectionKind(client.request(`http://127.0.0.1:${port}/dp/B0ABC12345`));

		expect(kind).toBe('too_large');
		expect(read).toBeGreaterThan(MAX_PAGE_BYTES);
		expect(read).toBeLessThanOrEqual(MAX_PAGE_BYTES + largestChunk);
	});
});

describe('redirect hops', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const redirect = (status: number, location?: string) =>
		new Response(null, { status, headers: location === undefined ? {} : { location } });

	/** A fake fetch answering from a URL -> response table; anything else is a 404. */
	function routes(table: Record<string, () => Response>) {
		return fakeFetch((url) => (table[url] ?? (() => new Response('missing', { status: 404 })))());
	}

	it('every hop is checked', async () => {
		const { fetch, calls } = routes({
			'https://www.amazon.co.uk/dp/B0ABC12345': () =>
				redirect(301, 'https://www.amazon.co.uk/dp/B0DEF67890'),
			'https://www.amazon.co.uk/dp/B0DEF67890': () =>
				redirect(302, 'https://elsewhere.example/landing'),
			'https://elsewhere.example/landing': () => new Response('off-site')
		});
		const client = createRateLimitedClient({ fetch });

		const pending = rejectionKind(client.request(CO_UK));
		await vi.runAllTimersAsync();

		expect(await pending).toBe('redirect_refused');
		expect(calls.map((call) => call.url)).toEqual([
			'https://www.amazon.co.uk/dp/B0ABC12345',
			'https://www.amazon.co.uk/dp/B0DEF67890'
		]);
	});

	it('allowRedirect decides each hop', async () => {
		const { fetch, calls } = routes({
			'https://www.amazon.co.uk/dp/B0ABC12345': () =>
				redirect(301, 'https://amazon.co.uk/dp/B0ABC12345'),
			'https://amazon.co.uk/dp/B0ABC12345': () =>
				redirect(302, 'https://www.amazon.co.uk/dp/B0ABC12345?th=1'),
			'https://www.amazon.co.uk/dp/B0ABC12345?th=1': () => new Response('landed')
		});
		const allowRedirect = vi.fn((url: string) => new URL(url).hostname.endsWith('amazon.co.uk'));
		const client = createRateLimitedClient({ fetch });

		const pending = client.request(CO_UK, { allowRedirect });
		await vi.runAllTimersAsync();
		const response = await pending;

		expect(response.body).toBe('landed');
		expect(allowRedirect.mock.calls.map(([url]) => url)).toEqual([
			'https://amazon.co.uk/dp/B0ABC12345',
			'https://www.amazon.co.uk/dp/B0ABC12345?th=1'
		]);
		expect(calls).toHaveLength(3);

		// The same chain, refused at its first hop: the refused URL is never requested.
		const refusing = routes({
			'https://www.amazon.co.uk/dp/B0ABC12345': () =>
				redirect(301, 'https://amazon.co.uk/dp/B0ABC12345')
		});
		const strict = createRateLimitedClient({ fetch: refusing.fetch });
		const refused = rejectionKind(strict.request(CO_UK, { allowRedirect: () => false }));
		await vi.runAllTimersAsync();
		expect(await refused).toBe('redirect_refused');
		expect(refusing.calls).toHaveLength(1);
	});

	it('no hop to http', async () => {
		for (const allowRedirect of [undefined, () => true]) {
			const { fetch, calls } = routes({
				'https://www.amazon.co.uk/dp/B0ABC12345': () =>
					redirect(301, 'http://www.amazon.co.uk/dp/B0ABC12345')
			});
			const client = createRateLimitedClient({ fetch });

			const pending = rejectionKind(client.request(CO_UK, { allowRedirect }));
			await vi.runAllTimersAsync();

			expect(await pending, String(allowRedirect)).toBe('redirect_refused');
			expect(calls).toHaveLength(1);
		}
	});

	it('at most five hops', async () => {
		expect(MAX_REDIRECT_HOPS).toBe(5);
		const hop = (n: number) => `https://www.amazon.co.uk/hop/${n}`;
		const chain = (redirects: number) => {
			const table: Record<string, () => Response> = {};
			for (let n = 0; n < redirects; n++) table[hop(n)] = () => redirect(302, hop(n + 1));
			table[hop(redirects)] = () => new Response('end');
			return routes(table);
		};

		const five = chain(5);
		const fiveClient = createRateLimitedClient({ fetch: five.fetch });
		const followed = fiveClient.request(hop(0));
		await vi.runAllTimersAsync();
		expect((await followed).body).toBe('end');
		expect(five.calls).toHaveLength(6);

		const six = chain(6);
		const sixClient = createRateLimitedClient({ fetch: six.fetch });
		const refused = rejectionKind(sixClient.request(hop(0)));
		await vi.runAllTimersAsync();
		expect(await refused).toBe('redirect_refused');
		// The sixth redirect's target is never requested.
		expect(six.calls.map((call) => call.url)).toEqual([0, 1, 2, 3, 4, 5].map(hop));
	});

	it('a relative Location resolves against the current hop', async () => {
		const { fetch, calls } = routes({
			'https://www.amazon.co.uk/x/y': () => redirect(301, '/p/q'),
			'https://www.amazon.co.uk/p/q': () => redirect(302, 'r?s=1'),
			'https://www.amazon.co.uk/p/r?s=1': () => new Response('resolved')
		});
		const client = createRateLimitedClient({ fetch });

		const pending = client.request('https://www.amazon.co.uk/x/y');
		await vi.runAllTimersAsync();

		expect((await pending).body).toBe('resolved');
		expect(calls.map((call) => call.url)).toEqual([
			'https://www.amazon.co.uk/x/y',
			'https://www.amazon.co.uk/p/q',
			'https://www.amazon.co.uk/p/r?s=1'
		]);
	});

	it('a redirect without a usable Location is refused', async () => {
		for (const location of [undefined, '', '   ', 'https://']) {
			const { fetch, calls } = routes({ [CO_UK]: () => redirect(302, location) });
			const client = createRateLimitedClient({ fetch });

			const pending = rejectionKind(client.request(CO_UK));
			await vi.runAllTimersAsync();

			expect(await pending, String(location)).toBe('redirect_refused');
			expect(calls).toHaveLength(1);
		}
	});

	it('every redirect status is followed; other 3xx are returned', async () => {
		for (const status of [301, 302, 303, 307, 308]) {
			const { fetch, calls } = routes({
				[CO_UK]: () => redirect(status, '/dp/B0DEF67890'),
				'https://www.amazon.co.uk/dp/B0DEF67890': () => new Response('landed')
			});
			const client = createRateLimitedClient({ fetch });
			const pending = client.request(CO_UK);
			await vi.runAllTimersAsync();
			expect((await pending).body, String(status)).toBe('landed');
			expect(calls).toHaveLength(2);
		}
		const { fetch, calls } = routes({ [CO_UK]: () => redirect(304, '/dp/B0DEF67890') });
		const client = createRateLimitedClient({ fetch });
		const pending = client.request(CO_UK);
		await vi.runAllTimersAsync();
		expect((await pending).status).toBe(304);
		expect(calls).toHaveLength(1);
	});

	it('a hop keeps the method and headers and cancels the 3xx body', async () => {
		const cancel = vi.fn();
		const { fetch, calls } = routes({
			[CO_UK]: () =>
				new Response(new ReadableStream({ cancel }), {
					status: 301,
					headers: { location: '/dp/B0DEF67890' }
				}),
			'https://www.amazon.co.uk/dp/B0DEF67890': () => new Response('landed')
		});
		const client = createRateLimitedClient({ fetch });

		const pending = client.request(CO_UK, { method: 'HEAD', headers: { accept: 'text/html' } });
		await vi.runAllTimersAsync();
		await pending;

		expect(cancel).toHaveBeenCalledOnce();
		expect(calls[1].init.method).toBe('HEAD');
		expect(calls[1].init.headers).toEqual({ accept: 'text/html' });
	});

	it('never follow blindly', async () => {
		const { fetch, calls } = routes({
			[CO_UK]: () => redirect(301, '/dp/B0DEF67890'),
			'https://www.amazon.co.uk/dp/B0DEF67890': () => new Response('landed'),
			[SHORT]: () => redirect(301, CO_UK)
		});
		const client = createRateLimitedClient({ fetch, minGapMs: 1, jitterMs: 0 });

		const all = Promise.all([
			client.request(CO_UK),
			client.request(CO_UK, { redirect: 'follow' }),
			client.request(CO_UK, { readBody: false }),
			client.request(SHORT, { redirect: 'manual', readBody: false })
		]);
		await vi.runAllTimersAsync();
		await all;

		expect(calls).toHaveLength(7);
		for (const call of calls) expect(call.init.redirect, call.url).not.toBe('follow');
	});

	it('url is the landing hop', async () => {
		const { fetch } = routes({
			[CO_UK]: () => redirect(301, '/dp/B0DEF67890?psc=1'),
			'https://www.amazon.co.uk/dp/B0DEF67890?psc=1': () => new Response('landed')
		});
		const client = createRateLimitedClient({ fetch });

		const pending = client.request(CO_UK);
		await vi.runAllTimersAsync();
		const response = await pending;

		expect(response.url).toBe('https://www.amazon.co.uk/dp/B0DEF67890?psc=1');
		expect(response.status).toBe(200);
	});

	it('one deadline for the chain', async () => {
		const hop = (n: number) => `https://www.amazon.co.uk/hop/${n}`;
		const slowRedirect = (to: string) => async () => {
			await delay(2000);
			return redirect(302, to);
		};
		const { fetch, calls } = fakeFetch(async (url, init) => {
			if (url === hop(0)) return slowRedirect(hop(1))();
			if (url === hop(1)) return slowRedirect(hop(2))();
			// The last hop never answers before its signal aborts.
			return new Promise<Response>((_, reject) =>
				init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
			);
		});
		const client = createRateLimitedClient({ fetch, timeoutMs: 3000 });
		let rejectedAt = -1;

		const pending = rejectionKind(
			client.request(hop(0)).finally(() => {
				rejectedAt = Date.now();
			})
		);
		await vi.runAllTimersAsync();

		expect(await pending).toBe('timeout');
		// One 3000ms deadline for every hop together, not one per hop.
		expect(rejectedAt).toBe(3000);
		expect(calls.map((call) => call.url)).toEqual([hop(0), hop(1)]);
		expect(calls.every((call) => call.init.signal === calls[0].init.signal)).toBe(true);
	});

	it('redirect_refused does not wedge the queue', async () => {
		const { fetch } = routes({
			[CO_UK]: () => redirect(302, 'https://elsewhere.example/'),
			[SHORT]: () => new Response('next')
		});
		const client = createRateLimitedClient({ fetch });

		const first = rejectionKind(client.request(CO_UK));
		const second = client.request(SHORT);
		await vi.runAllTimersAsync();

		expect(await first).toBe('redirect_refused');
		expect((await second).body).toBe('next');
	});

	it('every host a chain visits waits out its gap', async () => {
		const { fetch, calls } = routes({
			'https://a.example/1': () => redirect(302, 'https://b.example/2'),
			'https://b.example/2': () => new Response('b'),
			'https://b.example/3': () => new Response('b again')
		});
		const client = createRateLimitedClient({ fetch, minGapMs: 5000, jitterMs: 0 });

		const all = Promise.all([
			client.request('https://a.example/1', { allowRedirect: () => true }),
			client.request('https://b.example/3')
		]);
		await vi.runAllTimersAsync();
		await all;

		expect(calls.map((call) => [call.url, call.at])).toEqual([
			['https://a.example/1', 0],
			['https://b.example/2', 0],
			['https://b.example/3', 5000]
		]);
	});

	it("a hop to another host waits out that host's gap", async () => {
		const { fetch, calls } = fakeFetch((url, init) => {
			if (url === 'https://a.example/1') return redirect(302, 'https://b.example/2');
			if (url === 'https://a.example/3') return redirect(302, 'https://b.example/4');
			if (url === 'https://b.example/4') {
				return new Promise<Response>((_, reject) =>
					init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
				);
			}
			return new Response(url);
		});
		// The gap is longer than the deadline: a hop's wait must not count toward it.
		const client = createRateLimitedClient({ fetch, minGapMs: 5000, jitterMs: 0, timeoutMs: 3000 });
		const allowRedirect = () => true;
		let hungAt = -1;

		const first = client.request('https://b.example/0');
		const landed = client.request('https://a.example/1', { allowRedirect });
		const again = client.request('https://b.example/6');
		const hung = rejectionKind(
			client.request('https://a.example/3', { allowRedirect }).finally(() => {
				hungAt = Date.now();
			})
		);
		await vi.runAllTimersAsync();

		await first;
		await again;
		expect((await landed).body).toBe('https://b.example/2');
		expect(await hung).toBe('timeout');
		expect(calls.map((call) => [call.url, call.at])).toEqual([
			['https://b.example/0', 0],
			['https://a.example/1', 0],
			['https://b.example/2', 5000],
			['https://b.example/6', 10000],
			['https://a.example/3', 10000],
			['https://b.example/4', 15000]
		]);
		// The deadline still holds for the hop itself: 3000ms of request time, plus the wait.
		expect(hungAt).toBe(18000);
	});

	it('a hop waits only where a gap is left', async () => {
		const { fetch } = routes({
			'https://b.example/0': () => new Response('b'),
			'https://c.example/0': () => new Response('c'),
			'https://a.example/1': () => redirect(302, 'https://b.example/2'),
			'https://b.example/2': () => redirect(302, 'https://c.example/3'),
			'https://c.example/3': () => new Response('landed')
		});
		const sleep = vi.fn(delay);
		const client = createRateLimitedClient({
			fetch,
			sleep,
			minGapMs: 5000,
			jitterMs: 0,
			timeoutMs: 3000
		});

		await client.request('https://b.example/0');
		await vi.advanceTimersByTimeAsync(60_000);
		await client.request('https://c.example/0');
		// b's gap is long over, c's has just begun. The deadline is shorter than c's wait: b's
		// overdue gap must not be taken off it.
		const chain = client.request('https://a.example/1', { allowRedirect: () => true });
		const landed = expect(chain).resolves.toMatchObject({ body: 'landed' });
		await vi.runAllTimersAsync();
		await landed;

		expect(sleep.mock.calls).toEqual([[5000]]);
	});

	it('a hop to a host the chain already reached does not wait again', async () => {
		const { fetch, calls } = routes({
			[CO_UK]: () => redirect(301, '/dp/B0DEF67890'),
			'https://www.amazon.co.uk/dp/B0DEF67890': () => new Response('landed')
		});
		// A second jitter draw for the hop would add 2000ms.
		const client = createRateLimitedClient({
			fetch,
			minGapMs: 5000,
			jitterMs: 2000,
			random: sequence([0, 1])
		});

		const both = Promise.all([client.request(CO_UK), client.request(CO_UK)]);
		await vi.runAllTimersAsync();
		await both;

		expect(calls.map((call) => call.at)).toEqual([0, 0, 5000, 5000]);
	});
});

describe('slot', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	/** A slot task spy recording when each run starts and how many overlap. */
	function fakeTasks() {
		const starts: { name: string; at: number }[] = [];
		let inFlight = 0;
		let maxInFlight = 0;
		const task =
			(name: string, ms: number) =>
			async (signal: AbortSignal): Promise<string> => {
				expect(signal).toBeInstanceOf(AbortSignal);
				starts.push({ name, at: Date.now() });
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				try {
					await delay(ms);
					return name;
				} finally {
					inFlight -= 1;
				}
			};
		return { task, starts, maxInFlight: () => maxInFlight };
	}

	it('browser and fetch share the gap', async () => {
		const { fetch, calls } = fakeFetch(async () => {
			await delay(1000);
			return new Response('page');
		});
		const { task, starts } = fakeTasks();
		const client = createRateLimitedClient({ fetch, minGapMs: 5000, jitterMs: 0 });

		const all = Promise.all([
			client.request(CO_UK),
			client.slot(CO_UK, task('browser', 2000), { timeoutMs: 60_000 }),
			client.request(CO_UK)
		]);
		await vi.runAllTimersAsync();
		const [, loaded] = await all;

		expect(loaded).toBe('browser');
		// The request settles at 1000, so the slot starts at 6000; it settles at 8000.
		expect(starts).toEqual([{ name: 'browser', at: 6000 }]);
		expect(calls.map((call) => call.at)).toEqual([0, 13000]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('one page at a time', async () => {
		const { task, starts, maxInFlight } = fakeTasks();
		const client = createRateLimitedClient({ minGapMs: 5000, jitterMs: 0 });

		// Different hosts, so no gap separates them: only the queue does.
		const all = Promise.all([
			client.slot('https://a.example/1', task('a', 300), { timeoutMs: 60_000 }),
			client.slot('https://b.example/2', task('b', 100), { timeoutMs: 60_000 }),
			client.slot('https://c.example/3', task('c', 200), { timeoutMs: 60_000 })
		]);
		await vi.runAllTimersAsync();

		expect(await all).toEqual(['a', 'b', 'c']);
		expect(maxInFlight()).toBe(1);
		expect(starts).toEqual([
			{ name: 'a', at: 0 },
			{ name: 'b', at: 300 },
			{ name: 'c', at: 400 }
		]);
	});

	it('a hung load does not wedge the queue', async () => {
		const { fetch, calls } = fakeFetch(() => new Response('next'));
		const client = createRateLimitedClient({ fetch, minGapMs: 5000, jitterMs: 0 });
		let rejectedAt = -1;

		const hung = rejectionKind(
			client
				.slot(CO_UK, () => new Promise<never>(() => {}), { timeoutMs: 60_000 })
				.finally(() => {
					rejectedAt = Date.now();
				})
		);
		const next = client.request(CO_UK);
		await vi.runAllTimersAsync();

		expect(await hung).toBe('timeout');
		expect(rejectedAt).toBe(60_000);
		expect((await next).body).toBe('next');
		// Its settle time is the timeout, so the host's gap runs from there.
		expect(calls.map((call) => call.at)).toEqual([65_000]);
	});

	it('abort reaches the browser', async () => {
		const { fetch, calls } = fakeFetch(() => new Response('next'));
		const client = createRateLimitedClient({ fetch });
		let signal: AbortSignal | undefined;
		let settled: unknown = 'pending';

		// A task that settles from its abort listener still loses to the timeout.
		const load = client
			.slot(
				CO_UK,
				(s) => {
					signal = s;
					return new Promise<string>((resolve) =>
						s.addEventListener('abort', () => resolve('late'))
					);
				},
				{ timeoutMs: 60_000 }
			)
			.then(
				(value) => {
					settled = value;
				},
				(error: unknown) => {
					settled = error;
				}
			);
		const next = client.request(SHORT);

		await vi.advanceTimersByTimeAsync(59_999);
		expect(signal?.aborted).toBe(false);
		expect(settled).toBe('pending');
		expect(calls).toHaveLength(0);

		await vi.advanceTimersByTimeAsync(1);
		await load;
		expect(signal?.aborted).toBe(true);
		expect(settled).toBeInstanceOf(ClientError);
		expect((settled as ClientError).kind).toBe('timeout');
		expect((settled as ClientError).message).toBe('slot timed out after 60000ms');
		expect((await next).body).toBe('next');
		expect(calls.map((call) => call.at)).toEqual([60_000]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('other hosts are not delayed', async () => {
		const { fetch, calls } = fakeFetch(() => new Response('ok'));
		const { task, starts } = fakeTasks();
		const client = createRateLimitedClient({ fetch, minGapMs: 5000, jitterMs: 0 });

		const all = Promise.all([
			client.request(CO_UK),
			client.slot('https://other.example/x', task('other', 1000), { timeoutMs: 60_000 }),
			client.slot(CO_UK, task('amazon', 1000), { timeoutMs: 60_000 }),
			client.request(SHORT)
		]);
		await vi.runAllTimersAsync();
		await all;

		expect(starts).toEqual([
			{ name: 'other', at: 0 },
			{ name: 'amazon', at: 5000 }
		]);
		expect(calls.map((call) => [call.url, call.at])).toEqual([
			[CO_UK, 0],
			[SHORT, 6000]
		]);
	});

	it('a rejected request must never wedge the queue', async () => {
		const { fetch, calls } = fakeFetch(() => new Response('ok'));
		const { task, starts } = fakeTasks();
		const client = createRateLimitedClient({ fetch, minGapMs: 5000, jitterMs: 0 });
		const refused = new ClientError('network', 'browser refused the page');
		const boom = new Error('browser crashed');
		const caught = (promise: Promise<unknown>) => promise.catch((error: unknown) => error);

		const results = [
			caught(client.slot(CO_UK, async () => Promise.reject(refused), { timeoutMs: 60_000 })),
			caught(
				client.slot(
					SHORT,
					() => {
						throw boom;
					},
					{ timeoutMs: 60_000 }
				)
			),
			caught(client.slot('not a url', task('never', 1), { timeoutMs: 60_000 })),
			client.request(CO_UK),
			client.slot(SHORT, task('after', 1), { timeoutMs: 60_000 })
		];
		await vi.runAllTimersAsync();
		const [first, second, invalid, request, after] = await Promise.all(results);

		// A task's own rejection is passed on as it is, not rewrapped.
		expect(first).toBe(refused);
		expect(second).toBe(boom);
		expect(invalid).toBeInstanceOf(ClientError);
		expect((invalid as ClientError).kind).toBe('network');
		expect((request as { body: string }).body).toBe('ok');
		expect(after).toBe('after');
		// A rejected slot still records its host's settle time.
		expect(calls.map((call) => call.at)).toEqual([5000]);
		expect(starts).toEqual([{ name: 'after', at: 5000 }]);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('monotonic gap', () => {
	// Only Date is faked: the client's default clock must be performance.now, which a
	// system clock change does not move.
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(10 * 3600_000);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	/** Two same-host requests with the system clock jumping by shiftMs between them. */
	async function twoRequests(shiftMs: number) {
		const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});
		const { fetch } = fakeFetch((url) => new Response(url));
		const client = createRateLimitedClient({
			fetch,
			sleep,
			random: () => 0,
			minGapMs: 5000,
			jitterMs: 2000
		});
		await client.request(CO_UK);
		vi.setSystemTime(Date.now() + shiftMs);
		await client.request(CO_UK);
		return sleep;
	}

	it('a clock set back does not stretch the gap', async () => {
		const sleep = await twoRequests(-3600_000);

		expect(sleep).toHaveBeenCalledOnce();
		expect(sleep.mock.calls[0][0]).toBeGreaterThan(4000);
		expect(sleep.mock.calls[0][0]).toBeLessThanOrEqual(5000);
	});

	it('a clock set forward does not shorten the gap', async () => {
		const sleep = await twoRequests(3600_000);

		expect(sleep).toHaveBeenCalledOnce();
		expect(sleep.mock.calls[0][0]).toBeGreaterThan(4000);
		expect(sleep.mock.calls[0][0]).toBeLessThanOrEqual(5000);
	});
});

describe('clientConfigFromEnv', () => {
	it('clientConfigFromEnv', () => {
		expect(clientConfigFromEnv({})).toEqual({ minGapMs: 5000, jitterMs: 2000, timeoutMs: 15000 });
		expect(clientConfigFromEnv({ SHOP_MIN_GAP_MS: '8000' }).minGapMs).toBe(8000);
		expect(clientConfigFromEnv({ SHOP_JITTER_MS: '0' }).jitterMs).toBe(0);
		expect(clientConfigFromEnv({ SHOP_TIMEOUT_MS: '30000' }).timeoutMs).toBe(30000);

		for (const name of ['SHOP_MIN_GAP_MS', 'SHOP_JITTER_MS', 'SHOP_TIMEOUT_MS']) {
			// 2147483648 is one past the longest delay setTimeout honours.
			expect(clientConfigFromEnv({ [name]: '2147483647' })).toBeTruthy();
			for (const raw of ['abc', '-5', '', '0.5e', '1.5', ' 100', '2147483648', '3000000000']) {
				expect(() => clientConfigFromEnv({ [name]: raw }), `${name}=${raw}`).toThrow(name);
			}
		}
		expect(() => clientConfigFromEnv({ SHOP_MIN_GAP_MS: '0' })).toThrow('SHOP_MIN_GAP_MS');
		expect(() => clientConfigFromEnv({ SHOP_TIMEOUT_MS: '0' })).toThrow('SHOP_TIMEOUT_MS');

		// Zero is a valid jitter but not a valid gap or timeout; the message says which.
		const limit = 'whole number of milliseconds up to 2147483647';
		expect(() => clientConfigFromEnv({ SHOP_JITTER_MS: 'abc' })).toThrow(
			`SHOP_JITTER_MS must be a non-negative ${limit}, got "abc"`
		);
		expect(() => clientConfigFromEnv({ SHOP_MIN_GAP_MS: '0' })).toThrow(
			`SHOP_MIN_GAP_MS must be a positive ${limit}, got "0"`
		);
		expect(() => clientConfigFromEnv({ SHOP_TIMEOUT_MS: '-1' })).toThrow(
			`SHOP_TIMEOUT_MS must be a positive ${limit}, got "-1"`
		);
	});
});

describe('getSharedClient', () => {
	it('shared instance', () => {
		expect(getSharedClient()).toBe(getSharedClient());
	});
});
