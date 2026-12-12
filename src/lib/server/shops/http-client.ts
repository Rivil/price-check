// The one HTTP client every live shop request goes through (rule r-01). Imported
// by the adapter:check CLI, so it runs under Node type stripping: no $app/* or
// $env/* imports, explicit .ts extensions, erasable syntax only.
//
// One global FIFO queue with a single request in flight. Each host remembers when
// its last request settled; the next request to that host starts no sooner than
// minGapMs + random() * jitterMs after that. Other hosts are not delayed by it.
// The gap is measured on a monotonic clock, so a system time change can't shorten it.
//
// Redirects are never left to fetch: the client follows them itself, checking every
// hop, and a page body is read through a byte count that stops at MAX_PAGE_BYTES.

export type ClientErrorKind = 'timeout' | 'network' | 'too_large' | 'redirect_refused';

export class ClientError extends Error {
	readonly kind: ClientErrorKind;

	constructor(kind: ClientErrorKind, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = 'ClientError';
		this.kind = kind;
	}
}

export type ClientRequestOptions = {
	method?: 'GET' | 'HEAD';
	headers?: Record<string, string>;
	/**
	 * 'follow' (default): the client follows up to MAX_REDIRECT_HOPS redirects
	 * itself. 'manual': a 3xx is returned as it is. 'error' is passed to fetch.
	 */
	redirect?: 'follow' | 'manual' | 'error';
	/**
	 * Whether a followed hop may be requested, given its absolute URL. Default: the
	 * request URL's host only. A hop that isn't https: is refused before this is asked.
	 */
	allowRedirect?: (url: string) => boolean;
	/** false: return as soon as headers arrive and cancel the body stream. Default true. */
	readBody?: boolean;
};

export type ClientResponse = {
	status: number;
	/** The URL the response came from: the last hop of a followed redirect chain. */
	url: string;
	headers: Headers;
	body: string | null;
};

export type RateLimitedClient = {
	request(url: string, options?: ClientRequestOptions): Promise<ClientResponse>;
};

export type ClientConfig = {
	minGapMs: number;
	jitterMs: number;
	timeoutMs: number;
};

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type ClientDeps = {
	fetch?: FetchLike;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
};

const DEFAULTS: ClientConfig = { minGapMs: 5000, jitterMs: 2000, timeoutMs: 15000 };

/** The largest page body read, in decompressed bytes; a page at exactly this size is read. */
export const MAX_PAGE_BYTES = 5 * 1024 * 1024;

/** The most redirects one request follows; the next one is refused. */
export const MAX_REDIRECT_HOPS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** The longest delay setTimeout honours (2^31 - 1 ms). */
const MAX_TIMER_MS = 2147483647;

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
// Read through globalThis at each call: performance.now needs its receiver.
const defaultNow = () => performance.now();

/** Cancels a body that won't be read. */
async function discard(response: Response): Promise<void> {
	// The body is being thrown away; a cancel that fails has nothing left to release.
	await response.body?.cancel().catch(() => undefined);
}

/**
 * The body as UTF-8 text, like response.text(), but counted in bytes as fetch hands
 * them over (after any decompression): past MAX_PAGE_BYTES the stream is cancelled.
 */
async function readCapped(response: Response): Promise<string> {
	const declared = Number(response.headers.get('content-length'));
	if (declared > MAX_PAGE_BYTES) {
		await discard(response);
		throw new ClientError('too_large', `response declared over ${MAX_PAGE_BYTES} bytes`);
	}
	if (response.body === null) return '';
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const parts: string[] = [];
	let bytes = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		bytes += value.byteLength;
		if (bytes > MAX_PAGE_BYTES) {
			// The overrun is the error reported; a failed cancel adds nothing to it.
			await reader.cancel().catch(() => undefined);
			throw new ClientError('too_large', `response over ${MAX_PAGE_BYTES} bytes`);
		}
		parts.push(decoder.decode(value, { stream: true }));
	}
	parts.push(decoder.decode());
	return parts.join('');
}

/** The next hop's absolute URL, or a 'redirect_refused' rejection. */
function nextHop(
	response: Response,
	current: string,
	allowRedirect: (url: string) => boolean
): string {
	const location = response.headers.get('location')?.trim() ?? '';
	if (location === '') throw new ClientError('redirect_refused', 'redirect had no Location');
	let next: URL;
	try {
		next = new URL(location, current);
	} catch (error) {
		throw new ClientError('redirect_refused', 'redirect Location is not a URL', { cause: error });
	}
	if (next.protocol !== 'https:') {
		throw new ClientError('redirect_refused', 'redirect to a URL that is not https');
	}
	if (!allowRedirect(next.href)) {
		throw new ClientError('redirect_refused', 'redirect to a host that is not allowed');
	}
	return next.href;
}

export function createRateLimitedClient(
	options: Partial<ClientConfig> & ClientDeps = {}
): RateLimitedClient {
	const { minGapMs, jitterMs, timeoutMs } = { ...DEFAULTS, ...definedOnly(options) };
	const fetchImpl = options.fetch ?? defaultFetch;
	const now = options.now ?? defaultNow;
	const sleep = options.sleep ?? defaultSleep;
	const random = options.random ?? Math.random;

	const lastSettled = new Map<string, number>();
	let tail: Promise<unknown> = Promise.resolve();

	async function waitForHost(host: string) {
		const last = lastSettled.get(host);
		if (last === undefined) return;
		const startAt = last + minGapMs + random() * jitterMs;
		const wait = startAt - now();
		if (wait > 0) await sleep(wait);
	}

	/**
	 * The request and, unless redirect is 'manual' or 'error', each redirect hop in
	 * turn. Every host the chain reaches is added to `visited`.
	 */
	async function exchange(
		url: string,
		opts: ClientRequestOptions,
		signal: AbortSignal,
		visited: Set<string>
	): Promise<ClientResponse> {
		const follow = (opts.redirect ?? 'follow') === 'follow';
		const startHost = new URL(url).host;
		const allowRedirect = opts.allowRedirect ?? ((next) => new URL(next).host === startHost);
		let current = url;
		let response: Response;
		for (let hops = 0; ; hops++) {
			// Past the deadline the chain is abandoned: it must not go on to request a hop.
			signal.throwIfAborted();
			visited.add(new URL(current).host);
			response = await fetchImpl(current, {
				method: opts.method ?? 'GET',
				headers: opts.headers,
				// Never 'follow': fetch would request every hop unchecked.
				redirect: follow ? 'manual' : opts.redirect,
				signal
			});
			if (!follow || !REDIRECT_STATUSES.has(response.status)) break;
			await discard(response);
			if (hops === MAX_REDIRECT_HOPS) {
				throw new ClientError('redirect_refused', `more than ${MAX_REDIRECT_HOPS} redirects`);
			}
			current = nextHop(response, current, allowRedirect);
		}
		let body: string | null = null;
		if (opts.readBody === false) {
			await discard(response);
		} else {
			body = await readCapped(response);
		}
		return { status: response.status, url: current, headers: response.headers, body };
	}

	/** One request, redirect hops included, with one deadline covering headers and body. */
	async function perform(
		url: string,
		opts: ClientRequestOptions,
		visited: Set<string>
	): Promise<ClientResponse> {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				controller.abort();
				reject(new ClientError('timeout', `request timed out after ${timeoutMs}ms`));
			}, timeoutMs);
		});
		try {
			return await Promise.race([exchange(url, opts, controller.signal, visited), deadline]);
		} catch (error) {
			if (error instanceof ClientError) throw error;
			const detail = error instanceof Error ? error.message : String(error);
			throw new ClientError('network', `request failed: ${detail}`, { cause: error });
		} finally {
			clearTimeout(timer);
		}
	}

	async function run(url: string, opts: ClientRequestOptions): Promise<ClientResponse> {
		let host: string;
		try {
			host = new URL(url).host;
		} catch (error) {
			throw new ClientError('network', `invalid URL: ${url}`, { cause: error });
		}
		await waitForHost(host);
		const visited = new Set([host]);
		try {
			return await perform(url, opts, visited);
		} finally {
			// Every host a redirect chain reached waits out its own gap from here.
			const settledAt = now();
			for (const visitedHost of visited) lastSettled.set(visitedHost, settledAt);
		}
	}

	return {
		request(url, opts = {}) {
			const result = tail.then(() => run(url, opts));
			// A rejected request must never wedge the queue.
			tail = result.catch(() => undefined);
			return result;
		}
	};
}

function definedOnly(options: Partial<ClientConfig>): Partial<ClientConfig> {
	const out: Partial<ClientConfig> = {};
	if (options.minGapMs !== undefined) out.minGapMs = options.minGapMs;
	if (options.jitterMs !== undefined) out.jitterMs = options.jitterMs;
	if (options.timeoutMs !== undefined) out.timeoutMs = options.timeoutMs;
	return out;
}

function readMs(
	env: Record<string, string | undefined>,
	name: string,
	fallback: number,
	allowZero: boolean
): number {
	const raw = env[name];
	if (raw === undefined) return fallback;
	const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
	// setTimeout fires after ~1ms for delays past MAX_TIMER_MS, which would void the gap and timeout.
	if (!(value <= MAX_TIMER_MS) || (!allowZero && value === 0)) {
		const kind = allowZero ? 'a non-negative' : 'a positive';
		throw new Error(
			`${name} must be ${kind} whole number of milliseconds up to ${MAX_TIMER_MS}, got "${raw}"`
		);
	}
	return value;
}

/** SHOP_MIN_GAP_MS (5000), SHOP_JITTER_MS (2000), SHOP_TIMEOUT_MS (15000). */
export function clientConfigFromEnv(env: Record<string, string | undefined>): ClientConfig {
	return {
		minGapMs: readMs(env, 'SHOP_MIN_GAP_MS', DEFAULTS.minGapMs, false),
		jitterMs: readMs(env, 'SHOP_JITTER_MS', DEFAULTS.jitterMs, true),
		timeoutMs: readMs(env, 'SHOP_TIMEOUT_MS', DEFAULTS.timeoutMs, false)
	};
}

let shared: RateLimitedClient | undefined;

/** The process-wide client: one queue for every caller. */
export function getSharedClient(): RateLimitedClient {
	shared ??= createRateLimitedClient(clientConfigFromEnv(process.env));
	return shared;
}
