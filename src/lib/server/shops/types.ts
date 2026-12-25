// The shop-adapter contract. Imported by the adapter:check CLI, so it runs under
// Node type stripping: no $app/* or $env/* imports, explicit .ts extensions,
// erasable syntax only.
import type { BrowserBridge } from '../browser-bridge.ts';

/**
 * The HTTP client an adapter is handed. Declared here, not imported from
 * http-client.ts, so adapters depend on the shape only; index.ts asserts the real
 * client is assignable to it.
 */
export type ShopRequestOptions = {
	method?: 'GET' | 'HEAD';
	headers?: Record<string, string>;
	redirect?: 'follow' | 'manual' | 'error';
	/**
	 * Whether a followed redirect hop may be requested, given its absolute URL.
	 * Default: the request URL's host only. A hop that isn't https: is refused first.
	 */
	allowRedirect?: (url: string) => boolean;
	readBody?: boolean;
};

export type ShopResponse = {
	status: number;
	url: string;
	headers: Headers;
	body: string | null;
};

export type ShopSlotOptions = {
	/** Past this the task's signal aborts and the slot rejects with kind 'timeout'. */
	timeoutMs: number;
};

export type ShopClient = {
	/** Rejects with an Error carrying a ShopClientErrorKind as `kind` (see clientErrorKind). */
	request(url: string, options?: ShopRequestOptions): Promise<ShopResponse>;
	/**
	 * One turn on the same queue and per-host gap as request() that runs `task`, such
	 * as a browser page load, instead of a request. The task's own rejection is passed
	 * on as it is. Optional: a client without it (the adapter:check CLI's tap) gives a
	 * check no browser.
	 */
	slot?<T>(
		url: string,
		task: (signal: AbortSignal) => Promise<T>,
		options: ShopSlotOptions
	): Promise<T>;
};

/** timeout, network, a body over the size cap, or a redirect hop the client refused. */
export type ShopClientErrorKind = 'timeout' | 'network' | 'too_large' | 'redirect_refused';

const CLIENT_ERROR_KINDS = {
	timeout: true,
	network: true,
	too_large: true,
	redirect_refused: true
} satisfies Record<ShopClientErrorKind, true>;

/** The kind of a client rejection, read structurally so fakes need not import ClientError. */
export function clientErrorKind(error: unknown): ShopClientErrorKind | null {
	if (!(error instanceof Error) || !('kind' in error)) return null;
	const { kind } = error;
	return typeof kind === 'string' && Object.hasOwn(CLIENT_ERROR_KINDS, kind)
		? (kind as ShopClientErrorKind)
		: null;
}

export type FailureReason =
	| 'unsupported'
	| 'blocked'
	| 'unavailable'
	| 'variant_required'
	| 'parse_failed'
	| 'not_found'
	| 'fetch_failed';

const FAILURE_REASONS = {
	unsupported: true,
	blocked: true,
	unavailable: true,
	variant_required: true,
	parse_failed: true,
	not_found: true,
	fetch_failed: true
} satisfies Record<FailureReason, true>;

/**
 * How far a check had got when it failed. A closed list, because it is sent in
 * error reports: a stage is always one of these names, never free text.
 */
export const ADAPTER_STAGES = [
	/** The URL is not one the shop supports. */
	'url',
	/** Following a short link. */
	'short_link',
	/** The product request, its timeout, or its HTTP status. */
	'request',
	/** The shop served a robot check. */
	'wall',
	/** The request ended on another site or page. */
	'landing',
	/** The page was read, but has no buyable offer or needs a variant. */
	'offer',
	/** The title or price was not found. */
	'parse',
	/** The adapter threw. */
	'adapter',
	/** The retry in the app's bundled browser, or what that browser was refused. */
	'browser',
	/** A captcha the app did not solve, handed to the user. */
	'captcha',
	/**
	 * A captcha the app solved. No check fails here: only the reporter names it, for the
	 * saved diagnostics, and it is never sent.
	 */
	'captcha_solved'
] as const;

export type AdapterStage = (typeof ADAPTER_STAGES)[number];

export const MAX_FAILURE_MESSAGE = 120;

/**
 * What became of a captcha: the app 'solved' it, or it is 'gone', because the 24-hour
 * try saw a page that proves none is asked for.
 */
export type CaptchaOutcome = 'solved' | 'gone';

export type CheckSuccess = {
	ok: true;
	shop: string;
	productId: string;
	canonicalUrl: string;
	title: string;
	pricePence: number;
	imageUrl: string | null;
	captcha?: CaptchaOutcome;
};

/**
 * The product a check found that the URL itself did not name: today, a short
 * link that resolved before the failure. For error reports only, so it is
 * neither stored nor shown.
 */
export type FailedProduct = { shop: string; productId: string };

/**
 * A failure never carries a price. Its keys are ok, reason, message and stage,
 * plus product only when the check itself led from a link to a product, and captcha
 * only when one was solved or proved gone before the check failed.
 */
export type CheckFailure = {
	ok: false;
	reason: FailureReason;
	message: string;
	stage: AdapterStage;
	product?: FailedProduct;
	captcha?: CaptchaOutcome;
};

export type CheckResult = CheckSuccess | CheckFailure;

/** A product named from its URL alone, with no request made. */
export type ProductIdentity = { productId: string; canonicalUrl: string };

/** The product a link was followed to, before anything of its page is known. */
export type FoundProduct = ProductIdentity & { shop: string };

export type CheckDeps = {
	client: ShopClient;
	/** The desktop app's fallback browser; absent outside Electron, where a wall stays blocked. */
	browser?: BrowserBridge;
	/** 'probe' is the 24-hour try while a captcha waits for the user; absent for a normal check. */
	mode?: 'probe';
	/**
	 * Called once a link that did not name its product has led to one, before the product
	 * page is asked for, and awaited. Rejecting stops the check there: no further request
	 * is made, and the check rejects with the same error, never as a failure.
	 */
	onProduct?: (product: FoundProduct) => Promise<void>;
};

export type ShopAdapter = {
	id: string;
	/** Absolute path of this adapter's recorded/synthetic HTML fixtures. */
	fixturesDir: string;
	/** Whether this adapter handles the URL. Must not make requests. */
	claims(url: URL): boolean;
	check(url: URL, deps: CheckDeps): Promise<CheckResult>;
	/**
	 * Names the product a claimed URL points at without making any request, or
	 * null when only a check can tell (e.g. a short link). Optional: an adapter
	 * without it is always "needs a check".
	 */
	identify?(url: URL): ProductIdentity | null;
};

/** Never sets product or captcha: the adapter that found them out adds them. */
export function failure(reason: FailureReason, message: string, stage: AdapterStage): CheckFailure {
	if (!Object.hasOwn(FAILURE_REASONS, reason)) {
		throw new Error(`unknown failure reason: ${String(reason)}`);
	}
	if (message.trim() === '') throw new Error('failure message must not be empty');
	if (message.length > MAX_FAILURE_MESSAGE) {
		throw new Error(`failure message longer than ${MAX_FAILURE_MESSAGE} chars: ${message}`);
	}
	if (!ADAPTER_STAGES.includes(stage)) throw new Error(`unknown adapter stage: ${String(stage)}`);
	return { ok: false, reason, message, stage };
}

/** Shortens free text (e.g. an error message) to fit a failure message. */
export function clipMessage(text: string): string {
	const flat = text.replace(/\s+/g, ' ').trim() || 'unknown error';
	return flat.length <= MAX_FAILURE_MESSAGE ? flat : `${flat.slice(0, MAX_FAILURE_MESSAGE - 1)}…`;
}
