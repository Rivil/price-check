// The amazon.co.uk shop adapter. Imported by the adapter:check CLI, so it runs
// under Node type stripping: no $app/* or $env/* imports, explicit .ts
// extensions, erasable syntax only.
import { fileURLToPath } from 'node:url';
import { parse, type HTMLElement } from 'node-html-parser';
import {
	withBrowser,
	type BrowserBridge,
	type BrowserPage,
	type BrowserRefusal,
	type CaptchaReading
} from '../../browser-bridge.ts';
import { guardedParse, PageTooLarge, ParseTimeout, type GuardOptions } from '../parse-guard.ts';
import { crashed } from '../registry.ts';
import {
	clientErrorKind,
	failure,
	type CheckDeps,
	type CheckFailure,
	type CheckResult,
	type ShopAdapter,
	type ShopClient,
	type ShopResponse
} from '../types.ts';
import { createWallMemory, type WallMemory } from './browser-mode.ts';
import { classifyParsedPage, provesNoCaptcha } from './classify.ts';
import { resolveShortLink } from './short-link.ts';
import { canonicalAmazonUrl, normaliseAmazonUrl } from './url.ts';
import { createCookieJar, robotCheck, type CookieJar, type RobotCheck } from './wall.ts';

export const AMAZON_UK = 'amazon-uk';

/** A desktop browser's headers. Never an account's cookies: every check is a logged-out view. */
export const REQUEST_HEADERS: Record<string, string> = {
	'user-agent':
		'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
	'accept-language': 'en-GB,en;q=0.9',
	accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
};

/** The longest one browser page load may take before the check fails (c-3). */
export const BROWSER_LOAD_TIMEOUT_MS = 60_000;

/** The most captcha images one check reads; then the user is asked (decision solve_tries). */
export const MAX_CAPTCHA_IMAGES = 2;

const ROBOT_CHECK = 'Amazon served a robot-check (captcha) page';

const AMAZON_UK_HOST = /^(?:www\.|smile\.)?amazon\.co\.uk$/;

/**
 * An amazon.co.uk URL over https, with no port or credentials. Every redirect hop
 * of a product request is checked against it, and so is where the page landed: an
 * http: page is never read (SEC-40).
 */
function isAmazonUk(href: string): boolean {
	try {
		const url = new URL(href);
		return (
			url.protocol === 'https:' &&
			AMAZON_UK_HOST.test(url.hostname) &&
			url.port === '' &&
			url.username === '' &&
			url.password === ''
		);
	} catch {
		return false;
	}
}

/**
 * Where the fetched page actually landed. Only the requested ASIN's own product
 * page is trusted: another product, a sign-in interstitial or any other
 * amazon.co.uk page would report its price under the wrong ASIN.
 */
function landing(href: string, asin: string): 'requested' | 'other-page' | 'off-site' {
	if (!isAmazonUk(href)) return 'off-site';
	const target = normaliseAmazonUrl(href);
	return target.kind === 'product' && target.asin === asin ? 'requested' : 'other-page';
}

/**
 * The URL actually fetched: the canonical /dp/<ASIN> plus psc=1 ("product
 * selected child"). Without it, a logged-out request for a size/colour variant's
 * ASIN is answered with the variation parent's price-range page.
 */
export function productPageUrl(asin: string): string {
	return `${canonicalAmazonUrl(asin)}?psc=1`;
}

function requestHeaders(jar: CookieJar): Record<string, string> {
	const cookie = jar.header();
	return cookie === null ? REQUEST_HEADERS : { ...REQUEST_HEADERS, cookie };
}

/**
 * A hop refused by isAmazonUk rejects the request, so cookies are only ever stored
 * from a response the hop check allowed.
 */
async function fetchPage(url: string, client: ShopClient, jar: CookieJar): Promise<ShopResponse> {
	const response = await client.request(url, {
		method: 'GET',
		headers: requestHeaders(jar),
		allowRedirect: isAmazonUk
	});
	jar.store(response.headers);
	return response;
}

/** What a rejected product page or wall request is reported as. */
function requestFailure(error: unknown): CheckFailure {
	switch (clientErrorKind(error)) {
		case 'timeout':
			return failure('fetch_failed', 'product page request timed out', 'request');
		case 'too_large':
			return failure('fetch_failed', 'product page too large', 'request');
		case 'redirect_refused':
			return failure('fetch_failed', 'product page redirected off amazon.co.uk', 'landing');
		default:
			return failure('fetch_failed', 'product page request failed (network error)', 'request');
	}
}

/**
 * A product page read once, by the plain fetch or the browser. It holds what the page
 * says and never the parsed tree, so nothing can read the tree outside the time limit.
 */
type FetchedPage = {
	ok: true;
	response: Pick<ShopResponse, 'status' | 'url'>;
	/** Which robot check it is. Its answerUrl uses only values already read. */
	check: RobotCheck;
	/** What it says about the product; it counts only when `check` is 'none'. */
	result: CheckResult;
	/** Whether it proves that Amazon asks for no captcha. */
	noCaptcha: boolean;
};

/**
 * A page body parsed once and read in full, all under the size cap and one time limit;
 * `tooLarge` is what a body over the cap is reported as. Any other throw is a bug and
 * passes through.
 */
function readPage(
	response: Pick<ShopResponse, 'status' | 'url'>,
	body: string,
	asin: string,
	guard: GuardOptions,
	tooLarge: () => CheckFailure
): FetchedPage | CheckFailure {
	const read = (html: string): FetchedPage => {
		const root = parse(html);
		return {
			ok: true,
			response,
			check: robotCheck(root),
			result: readProduct(asin, response, root),
			noCaptcha: provesNoCaptcha(response, root, asin)
		};
	};
	try {
		return guardedParse(body, read, guard);
	} catch (error) {
		if (error instanceof PageTooLarge) return tooLarge();
		if (error instanceof ParseTimeout) {
			return failure('parse_failed', 'product page took too long to read', 'parse');
		}
		throw error;
	}
}

/** One product page request and its body. */
async function loadPage(
	asin: string,
	client: ShopClient,
	jar: CookieJar,
	guard: GuardOptions
): Promise<FetchedPage | CheckFailure> {
	let response: ShopResponse;
	try {
		response = await fetchPage(productPageUrl(asin), client, jar);
	} catch (error) {
		return requestFailure(error);
	}
	return readPage(response, response.body ?? '', asin, guard, () =>
		failure('fetch_failed', 'product page too large', 'request')
	);
}

/** A client that can run a browser load in its queue. */
type SlotClient = ShopClient & { slot: NonNullable<ShopClient['slot']> };

/** The fallback browser and the client whose queue and gap its loads take turns in. */
type Browser = { bridge: BrowserBridge; client: SlotClient };

function hasSlot(client: ShopClient): client is SlotClient {
	return typeof client.slot === 'function';
}

/**
 * The browser a check may retry in: only with a published bridge and a client that has
 * a slot. Neither, as outside Electron or in the adapter:check CLI, means none.
 */
function usableBrowser({ client, browser }: CheckDeps): Browser | null {
	return browser !== undefined && hasSlot(client) ? { bridge: browser, client } : null;
}

/** What each of the browser's refusals is reported as. */
const REFUSALS = {
	off_site: 'browser page left amazon.co.uk',
	too_large: 'browser page too large',
	stopped: 'browser was stopped before the page loaded',
	crashed: 'browser page crashed'
} satisfies Record<BrowserRefusal, string>;

function refusalFailure(refused: BrowserRefusal): CheckFailure {
	// A bridge answering outside the closed list is still a refusal, never a throw.
	const message = Object.hasOwn(REFUSALS, refused) ? REFUSALS[refused] : 'browser refused the page';
	return failure('fetch_failed', message, 'browser');
}

/** A slot that timed out (the load's 60 s), or a load that rejected or was aborted. */
function browserLoadFailure(error: unknown): CheckFailure {
	return clientErrorKind(error) === 'timeout'
		? failure('fetch_failed', 'browser page load timed out', 'browser')
		: failure('fetch_failed', 'browser page load failed', 'browser');
}

/**
 * One page load in the browser, as a turn in the client's queue under its own time
 * limit, and its html read under the same cap and limit as a plain fetch's body.
 * `referer` is sent only when a robot check's form is submitted.
 */
async function loadInBrowser(
	url: string,
	asin: string,
	{ bridge, client }: Browser,
	guard: GuardOptions,
	referer?: string
): Promise<FetchedPage | CheckFailure> {
	let page: BrowserPage;
	try {
		page = await client.slot(
			url,
			(signal) => bridge.load(url, referer === undefined ? { signal } : { referer, signal }),
			{ timeoutMs: BROWSER_LOAD_TIMEOUT_MS }
		);
	} catch (error) {
		return browserLoadFailure(error);
	}
	if ('refused' in page) return refusalFailure(page.refused);
	return readPage({ status: page.status, url: page.url }, page.html, asin, guard, () =>
		failure('fetch_failed', 'browser page too large', 'browser')
	);
}

/** Submits the wall's form; a redirect means it took. The redirect itself isn't followed. */
async function submitWall(
	submitUrl: string,
	pageUrl: string,
	client: ShopClient,
	jar: CookieJar
): Promise<boolean> {
	const response = await client.request(submitUrl, {
		method: 'GET',
		redirect: 'manual',
		readBody: false,
		headers: { ...requestHeaders(jar), referer: pageUrl }
	});
	jar.store(response.headers);
	return response.status === 302;
}

/** What one check's product page is read with. */
type ProductDeps = {
	client: ShopClient;
	browser: Browser | null;
	jar: CookieJar;
	guard: GuardOptions;
	memory: WallMemory;
	/** The 24-hour try: the browser only, and no captcha image is read. */
	probe: boolean;
};

async function checkProduct(
	asin: string,
	{ client, browser, jar, guard, memory, probe }: ProductDeps
): Promise<CheckResult> {
	// While a recent plain wall stands, and in the 24-hour try, no plain product request
	// is made at all.
	if (browser !== null && (probe || memory.browserFirst())) {
		return checkInBrowser(asin, browser, guard, probe);
	}
	// Only the product page URL: tracking params and slugs never reach Amazon.
	let page = await loadPage(asin, client, jar, guard);
	if (!page.ok) return page;
	// One attempt only: a wall that comes back is reported as blocked below.
	if (page.check.kind === 'button') {
		let cleared: boolean;
		try {
			cleared = await submitWall(page.check.url, productPageUrl(asin), client, jar);
		} catch (error) {
			return requestFailure(error);
		}
		if (cleared) {
			page = await loadPage(asin, client, jar, guard);
			if (!page.ok) return page;
		}
	}

	// Amazon serves its robot check with a 200 or a 503: look before using the result.
	if (page.check.kind !== 'none') {
		if (browser === null) return failure('blocked', ROBOT_CHECK, 'wall');
		// Only this, a plain fetch's wall with a browser to retry in, starts the 24 h
		// (decision browser_after_wall).
		memory.markWalled();
		return checkInBrowser(asin, browser, guard, probe);
	}
	return page.result;
}

/**
 * One captcha image read in main, as a turn in the client's queue: its six letters, null
 * for a used try, or the failure of a check the quit stopped. A refused, failed or
 * timed-out read is a used try like an unreadable image.
 */
async function readImage(
	imageUrl: string,
	pageUrl: string,
	read: NonNullable<BrowserBridge['readCaptcha']>,
	client: SlotClient
): Promise<string | null | CheckFailure> {
	let reading: CaptchaReading;
	try {
		reading = await client.slot(
			imageUrl,
			(signal) => read(imageUrl, { referer: pageUrl, signal }),
			{
				timeoutMs: BROWSER_LOAD_TIMEOUT_MS
			}
		);
	} catch {
		// The error may name the image, so nothing of it is kept (c-7).
		return null;
	}
	if ('refused' in reading && reading.refused === 'stopped') return refusalFailure('stopped');
	return 'answer' in reading ? reading.answer : null;
}

/** Where the browser phase ended: a page that is no robot check, or why there is none. */
type Reached = { page: FetchedPage | CheckFailure; answered: boolean };

/**
 * Loads the product page and gets past the robot checks it meets. Only two forms are ever
 * submitted (c-8), each a GET, so a submit is a load of the form's URL with the product
 * page as referer, never a click or typing in the page:
 *
 * - the button-only wall, pressed once, as the plain fetch does;
 * - the type-the-characters captcha, for at most MAX_CAPTCHA_IMAGES images, and never in
 *   the 24-hour try. An unreadable image submits nothing; the product page is loaded
 *   again for a new one.
 *
 * Anything else, and either of these once used up, is blocked at 'captcha', for the user.
 * Each pass of the loop uses up the press or an image, so it always ends.
 */
async function reachProduct(
	asin: string,
	browser: Browser,
	guard: GuardOptions,
	probe: boolean
): Promise<Reached> {
	const { bridge, client } = browser;
	const pageUrl = productPageUrl(asin);
	const handOver = () => failure('blocked', ROBOT_CHECK, 'captcha');
	let pressed = false;
	let images = 0;
	let answered = false;

	let page = await loadInBrowser(pageUrl, asin, browser, guard);
	while (page.ok) {
		const { check } = page;
		if (check.kind === 'none') break;

		let submitUrl: string | null;
		if (check.kind === 'button' && !pressed) {
			pressed = true;
			submitUrl = check.url;
		} else if (
			check.kind === 'characters' &&
			!probe &&
			bridge.readCaptcha !== undefined &&
			images < MAX_CAPTCHA_IMAGES
		) {
			images++;
			const read = bridge.readCaptcha.bind(bridge);
			const answer = await readImage(check.imageUrl, pageUrl, read, client);
			if (answer !== null && typeof answer !== 'string') return { page: answer, answered };
			// No image may be read after this one, so no new one is asked for.
			if (answer === null && images === MAX_CAPTCHA_IMAGES) return { page: handOver(), answered };
			submitUrl = answer === null ? null : check.answerUrl(answer);
			answered ||= answer !== null;
		} else {
			return { page: handOver(), answered };
		}

		if (submitUrl !== null) {
			page = await loadInBrowser(submitUrl, asin, browser, guard, pageUrl);
			if (!page.ok) break;
			// A submit that lands on the product page is read as is, and one that lands on
			// another robot check is looked at above; anywhere else, the product page is
			// loaded once more.
			if (landing(page.response.url, asin) === 'requested' || page.check.kind !== 'none') continue;
		}
		page = await loadInBrowser(pageUrl, asin, browser, guard);
	}
	return { page, answered };
}

/**
 * The check's one browser phase. It holds the one browser throughout, every load and
 * image read alike, so two checks' loads never interleave. No wall met here restarts the
 * 24 h. The result says what became of the captcha only when the page it was read from
 * proves that none is asked for.
 */
function checkInBrowser(
	asin: string,
	browser: Browser,
	guard: GuardOptions,
	probe: boolean
): Promise<CheckResult> {
	return withBrowser(async () => {
		try {
			const { page, answered } = await reachProduct(asin, browser, guard, probe);
			if (!page.ok) return page;
			if (!(probe || answered) || !page.noCaptcha) return page.result;
			return { ...page.result, captcha: probe ? 'gone' : 'solved' };
		} catch {
			// Never the error's own text, which crashed() would copy: it may hold a submit URL,
			// and with it the answer (c-7).
			return failure('fetch_failed', 'check failed in the browser', 'adapter');
		}
	});
}

/** A product page that is not a wall: its status, where it landed, then its offer. */
function readProduct(
	asin: string,
	response: FetchedPage['response'],
	root: HTMLElement
): CheckResult {
	if (response.status === 404) {
		return failure('not_found', 'product not found (HTTP 404)', 'request');
	}
	if (response.status < 200 || response.status > 299) {
		return failure('fetch_failed', `product page returned HTTP ${response.status}`, 'request');
	}
	const landed = landing(response.url, asin);
	if (landed === 'off-site') {
		return failure('fetch_failed', 'product page redirected off amazon.co.uk', 'landing');
	}
	if (landed === 'other-page') {
		return failure('fetch_failed', 'product page redirected to a different page', 'landing');
	}

	const outcome = classifyParsedPage(root);
	if (!outcome.ok) return outcome;
	return {
		ok: true,
		shop: AMAZON_UK,
		productId: asin,
		canonicalUrl: canonicalAmazonUrl(asin),
		title: outcome.title,
		pricePence: outcome.pricePence,
		imageUrl: outcome.imageUrl
	};
}

export type AmazonAdapterOptions = {
	/** The page size cap and the time limit for parsing and reading it. Default: parse-guard's own. */
	guard?: GuardOptions;
	/** The wall memory's monotonic clock in ms. Default: performance.now. */
	now?: () => number;
};

/**
 * An adapter with its own cookie jar, so a cleared wall stays cleared between its
 * checks, and its own wall memory, which starts plain-first.
 */
export function createAmazonAdapter(
	jar: CookieJar = createCookieJar(),
	{ guard = {}, now }: AmazonAdapterOptions = {}
): ShopAdapter {
	const memory = createWallMemory({ now });
	return {
		id: AMAZON_UK,
		fixturesDir: fileURLToPath(new URL('./fixtures/', import.meta.url)),

		claims(url) {
			return normaliseAmazonUrl(url.href).kind !== 'unsupported';
		},

		identify(url) {
			const target = normaliseAmazonUrl(url.href);
			return target.kind === 'product'
				? { productId: target.asin, canonicalUrl: target.canonicalUrl }
				: null;
		},

		async check(url, deps) {
			const target = normaliseAmazonUrl(url.href);
			if (target.kind === 'unsupported') return failure('unsupported', 'unsupported URL', 'url');
			const { client } = deps;
			const browser = usableBrowser(deps);
			const probe = deps.mode === 'probe';
			// The 24-hour try makes no plain request, so it needs the browser and a product link.
			if (probe && (browser === null || target.kind !== 'product')) {
				return failure(
					'fetch_failed',
					'the captcha try needs the browser and a product link',
					'browser'
				);
			}
			const product: ProductDeps = { client, browser, jar, guard, memory, probe };
			if (target.kind === 'product') {
				return checkProduct(target.asin, product);
			}

			// A short link is always resolved by a plain request, browser-first or not.
			const resolved = await resolveShortLink(target.url, client);
			if (!resolved.ok) return resolved;
			// Outside the try below: a caller that stops the check here has not made it fail.
			await deps.onProduct?.({
				shop: AMAZON_UK,
				productId: resolved.asin,
				canonicalUrl: resolved.canonicalUrl
			});
			// The short link does not name the product, so a failure from here on says which it
			// was. A crash too: left to the registry, it would lose the product.
			let result: CheckResult;
			try {
				result = await checkProduct(resolved.asin, product);
			} catch (error) {
				result = crashed(error);
			}
			return result.ok
				? result
				: { ...result, product: { shop: AMAZON_UK, productId: resolved.asin } };
		}
	};
}

export const amazonAdapter = createAmazonAdapter();
