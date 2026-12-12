// The amazon.co.uk shop adapter. Imported by the adapter:check CLI, so it runs
// under Node type stripping: no $app/* or $env/* imports, explicit .ts
// extensions, erasable syntax only.
import { fileURLToPath } from 'node:url';
import { parse, type HTMLElement } from 'node-html-parser';
import { guardedParse, PageTooLarge, ParseTimeout, type GuardOptions } from '../parse-guard.ts';
import { crashed } from '../registry.ts';
import {
	clientErrorKind,
	failure,
	type CheckFailure,
	type CheckResult,
	type ShopAdapter,
	type ShopClient,
	type ShopResponse
} from '../types.ts';
import { classifyParsedPage, isBotWallRoot } from './classify.ts';
import { resolveShortLink } from './short-link.ts';
import { canonicalAmazonUrl, normaliseAmazonUrl } from './url.ts';
import { clickThroughFrom, createCookieJar, type CookieJar } from './wall.ts';

export const AMAZON_UK = 'amazon-uk';

/** A desktop browser's headers. Never an account's cookies: every check is a logged-out view. */
export const REQUEST_HEADERS: Record<string, string> = {
	'user-agent':
		'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
	'accept-language': 'en-GB,en;q=0.9',
	accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
};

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

type FetchedPage = { ok: true; response: ShopResponse; root: HTMLElement };

/**
 * One product page request and its body, parsed once under the size cap and the
 * parse time limit. Any other throw from the parse is a bug and passes through.
 */
async function loadPage(
	url: string,
	client: ShopClient,
	jar: CookieJar,
	guard: GuardOptions
): Promise<FetchedPage | CheckFailure> {
	let response: ShopResponse;
	try {
		response = await fetchPage(url, client, jar);
	} catch (error) {
		return requestFailure(error);
	}
	try {
		return { ok: true, response, root: guardedParse(response.body ?? '', parse, guard) };
	} catch (error) {
		if (error instanceof PageTooLarge) {
			return failure('fetch_failed', 'product page too large', 'request');
		}
		if (error instanceof ParseTimeout) {
			return failure('parse_failed', 'product page took too long to read', 'parse');
		}
		throw error;
	}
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

async function checkProduct(
	asin: string,
	canonicalUrl: string,
	client: ShopClient,
	jar: CookieJar,
	guard: GuardOptions
): Promise<CheckResult> {
	// Only the product page URL: tracking params and slugs never reach Amazon.
	const pageUrl = productPageUrl(asin);
	let page = await loadPage(pageUrl, client, jar, guard);
	if (!page.ok) return page;
	// One attempt only: a wall that comes back is reported as blocked below.
	const submitUrl = clickThroughFrom(page.root);
	if (submitUrl !== null) {
		let cleared: boolean;
		try {
			cleared = await submitWall(submitUrl, pageUrl, client, jar);
		} catch (error) {
			return requestFailure(error);
		}
		if (cleared) {
			page = await loadPage(pageUrl, client, jar, guard);
			if (!page.ok) return page;
		}
	}

	const { response, root } = page;
	// Amazon serves its robot check with a 200 or a 503: look before mapping the status.
	if (isBotWallRoot(root)) {
		return failure('blocked', 'Amazon served a robot-check (captcha) page', 'wall');
	}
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
		canonicalUrl,
		title: outcome.title,
		pricePence: outcome.pricePence,
		imageUrl: outcome.imageUrl
	};
}

export type AmazonAdapterOptions = {
	/** The page size cap and parse time limit. Default: parse-guard's own. */
	guard?: GuardOptions;
};

/** An adapter with its own cookie jar, so a cleared wall stays cleared between its checks. */
export function createAmazonAdapter(
	jar: CookieJar = createCookieJar(),
	{ guard = {} }: AmazonAdapterOptions = {}
): ShopAdapter {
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

		async check(url, { client }) {
			const target = normaliseAmazonUrl(url.href);
			if (target.kind === 'unsupported') return failure('unsupported', 'unsupported URL', 'url');
			if (target.kind === 'product') {
				return checkProduct(target.asin, target.canonicalUrl, client, jar, guard);
			}

			const resolved = await resolveShortLink(target.url, client);
			if (!resolved.ok) return resolved;
			// The short link does not name the product, so a failure from here on says which it
			// was. A crash too: left to the registry, it would lose the product.
			let result: CheckResult;
			try {
				result = await checkProduct(resolved.asin, resolved.canonicalUrl, client, jar, guard);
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
