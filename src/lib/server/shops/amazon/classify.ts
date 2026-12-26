// Classifies a fetched amazon.co.uk product page into a typed outcome, and says whether
// a page proves that Amazon asks for no captcha. Pure: no requests. Imported by the
// adapter:check CLI, so it runs under Node type stripping: no $app/* or $env/* imports,
// explicit .ts extensions, erasable syntax only.
import { parse, type HTMLElement } from 'node-html-parser';
import { failure, type CheckFailure } from '../types.ts';
import { extractBuyBoxPrice, extractImage, extractTitle } from './extract.ts';
import { normaliseAmazonUrl } from './url.ts';
import { isRobotCheck } from './wall.ts';

export { BOT_WALL_TEXT } from './wall.ts';

/** The page-level part of a successful check; the adapter adds shop, ASIN and URL. */
export type PageSuccess = { ok: true; title: string; pricePence: number; imageUrl: string | null };

export type PageOutcome = PageSuccess | CheckFailure;

export const VARIANT_MESSAGE =
	'pick a size/colour on Amazon, then paste the URL of that exact variant';

const PRICE_RANGE =
	'#corePrice_feature_div .a-price-range, #corePriceDisplay_desktop_feature_div .a-price-range, #apex_desktop .a-price-range';

/** Whether the parsed page is a robot check of any kind: see isRobotCheck. */
export function isBotWallRoot(page: HTMLElement): boolean {
	return isRobotCheck(page);
}

/** Whether the body is Amazon's captcha / robot-check wall, whatever the HTTP status. */
export function isBotWall(html: string): boolean {
	return isBotWallRoot(parse(html));
}

function classNames(element: HTMLElement): string[] {
	return (element.getAttribute('class') ?? '').split(/\s+/);
}

/** A variation parent: a price range, or a twister dimension with nothing chosen. */
function needsVariant(page: HTMLElement): boolean {
	if (page.querySelector(PRICE_RANGE) !== null) return true;

	const twister = page.querySelector('#twister');
	if (twister === null) return false;

	for (const select of twister.querySelectorAll('select')) {
		const chosen = select
			.querySelectorAll('option')
			.find((option) => option.getAttribute('selected') !== undefined);
		if (chosen === undefined || chosen.getAttribute('value') === '-1') return true;
	}
	for (const list of twister.querySelectorAll('ul')) {
		const swatches = list.querySelectorAll('li');
		const picked = swatches.some((li) =>
			classNames(li).some((name) => name === 'swatchSelect' || name === 'a-button-selected')
		);
		if (swatches.length > 0 && !picked) return true;
	}
	return false;
}

function isOutOfStock(page: HTMLElement): boolean {
	if (page.querySelector('#outOfStock') !== null) return true;
	const availability = page.querySelector('#availability')?.text ?? '';
	return /currently unavailable/i.test(availability);
}

function offersOnlyBuyingOptions(page: HTMLElement): boolean {
	if (page.querySelector('#buybox-see-all-buying-choices') !== null) return true;
	return /see all buying options/i.test(page.querySelector('#buybox')?.text ?? '');
}

/** classifyParsedPage over the raw html. */
export function classifyProductPage(html: string): PageOutcome {
	return classifyParsedPage(parse(html));
}

/**
 * Fixed precedence: blocked → variant_required → unavailable → ok → parse_failed.
 * A failure never carries a price, even when the page shows one elsewhere.
 */
export function classifyParsedPage(page: HTMLElement): PageOutcome {
	if (isBotWallRoot(page)) {
		return failure('blocked', 'Amazon served a robot-check (captcha) page', 'wall');
	}
	if (needsVariant(page)) return failure('variant_required', VARIANT_MESSAGE, 'offer');
	if (isOutOfStock(page)) return failure('unavailable', 'currently unavailable', 'offer');

	const pricePence = extractBuyBoxPrice(page);
	if (pricePence === null && offersOnlyBuyingOptions(page)) {
		return failure('unavailable', 'no buy-box offer', 'offer');
	}

	const title = extractTitle(page);
	if (title !== null && pricePence !== null) {
		return { ok: true, title, pricePence, imageUrl: extractImage(page) };
	}

	if (title === null && pricePence === null) {
		return failure('parse_failed', 'no product title or buy-box price found', 'parse');
	}
	return failure(
		'parse_failed',
		title === null ? 'no product title found' : 'no buy-box price found',
		'parse'
	);
}

/**
 * Whether the page proves that Amazon no longer asks for a captcha: an amazon.co.uk
 * product page, whichever product it is, or a 404 on the requested product's own URL.
 * Any other page (the home page, an error, a sign-in) proves nothing.
 */
export function provesNoCaptcha(
	{ url, status }: { url: string; status: number },
	page: HTMLElement,
	asin: string
): boolean {
	const target = normaliseAmazonUrl(url);
	if (target.kind !== 'product' || isRobotCheck(page)) return false;
	if (status === 404) return target.asin === asin;
	return status >= 200 && status <= 299 && extractTitle(page) !== null;
}
