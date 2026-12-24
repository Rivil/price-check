// Amazon's robot checks: whether a page is one, and which. Exactly two forms are ever
// submitted, the button-only "continue shopping" wall and the type-the-characters
// captcha (c-8); a robot check that differs from both in any way is 'other' and goes to
// the user. Imported by the adapter:check CLI, so it runs under Node type stripping: no
// $app/* or $env/* imports, explicit .ts extensions, erasable syntax only.
import { parse, type HTMLElement } from 'node-html-parser';

const AMAZON_ORIGIN = 'https://www.amazon.co.uk';

/** The only addresses a robot-check form may submit to. */
const SUBMIT_URLS: ReadonlySet<string> = new Set([
	`${AMAZON_ORIGIN}/errors/validateCaptcha`,
	`${AMAZON_ORIGIN}/errors_page/validateCaptcha`
]);

/**
 * The hosts a captcha image may come from. The same list as STATIC_HOSTS in
 * src/desktop/browser-policy.ts, which app code cannot import.
 */
export const CAPTCHA_IMAGE_HOSTS: readonly string[] = Object.freeze([
	'm.media-amazon.com',
	'images-eu.ssl-images-amazon.com',
	'images-na.ssl-images-amazon.com'
]);

const TOKEN_FIELDS = ['amzn', 'amzn-r'];
const ANSWER_FIELD = 'field-keywords';
const ANSWER = /^[A-Z]{6}$/;

/**
 * Phrases of Amazon's robot-check wall. They mark a wall only on a page with no
 * #productTitle: a real product page can quote them in a review or a feature
 * bullet, and that text must not turn a priced page into 'blocked' (SEC-06).
 */
export const BOT_WALL_TEXT = [
	/make sure you(?:'|&#39;|’)re not a robot/i,
	/enter the characters you see below/i,
	/type the characters you see in this image/i,
	/click the button below to continue shopping/i
];

/** Attributes that name a captcha when its form, script, frame, image or box does. */
const MARKED_ATTRIBUTES = [
	['form[action]', 'action'],
	['script[src]', 'src'],
	['iframe[src]', 'src'],
	['img[src]', 'src'],
	['[id]', 'id']
] as const;

export type RobotCheck =
	| { kind: 'none' }
	/** The button-only wall; `url` submits it. */
	| { kind: 'button'; url: string }
	/** The type-the-characters captcha. `answerUrl` throws unless given six letters A-Z. */
	| { kind: 'characters'; imageUrl: string; answerUrl: (text: string) => string }
	/** Any other robot check: never submitted by the app. */
	| { kind: 'other' };

function hasCaptchaMarker(page: HTMLElement): boolean {
	return (
		MARKED_ATTRIBUTES.some(([selector, name]) =>
			page
				.querySelectorAll(selector)
				.some((element) => /captcha/i.test(element.getAttribute(name) ?? ''))
		) || page.querySelectorAll('title').some((title) => /captcha/i.test(title.text))
	);
}

/**
 * Whether the page is a robot check of any kind. A validateCaptcha form marks one on
 * any page; phrases and captcha markers count only on a page that is not a product page
 * (no #productTitle), because a false positive here pauses every check.
 */
export function isRobotCheck(page: HTMLElement): boolean {
	if (page.querySelector('form[action*="validateCaptcha"]') !== null) return true;
	if (page.querySelector('#productTitle') !== null) return false;
	const text = page.text;
	return BOT_WALL_TEXT.some((pattern) => pattern.test(text)) || hasCaptchaMarker(page);
}

function parseUrl(url: string): URL | null {
	try {
		return new URL(url, AMAZON_ORIGIN);
	} catch {
		// No URL at all, so it is none of the addresses allowed here.
		return null;
	}
}

type SubmitForm = { form: HTMLElement; action: string; inputs: HTMLElement[] };

/**
 * The page's form, if it could be one of the two: the only form, a GET to one of
 * SUBMIT_URLS, with nothing on the page to fill in or embed but the form's own inputs,
 * and no button that changes what is sent or where. Null for anything else.
 */
function submitFormOf(page: HTMLElement): SubmitForm | null {
	const forms = page.querySelectorAll('form');
	if (forms.length !== 1) return null;
	const [form] = forms;
	if (form.getAttribute('method')?.toLowerCase() !== 'get') return null;

	const action = parseUrl(form.getAttribute('action') ?? '')?.href;
	if (action === undefined || !SUBMIT_URLS.has(action)) return null;

	if (page.querySelector('select, textarea, iframe, object, embed') !== null) return null;
	const inputs = form.querySelectorAll('input');
	// A field outside the form can still belong to it, through its form attribute.
	if (page.querySelectorAll('input').length !== inputs.length) return null;
	if (page.querySelector('button[name], [formaction], [formmethod]') !== null) return null;
	return { form, action, inputs };
}

const typeOf = (input: HTMLElement) => input.getAttribute('type')?.toLowerCase();

/** The URL a GET of the form with these fields goes to. */
function submitUrl(action: string, fields: (readonly [name: string, value: string])[]): string {
	const url = new URL(action);
	for (const [name, value] of fields) url.searchParams.set(name, value);
	return url.href;
}

const fieldOf = (input: HTMLElement) =>
	[input.getAttribute('name') ?? '', input.getAttribute('value') ?? ''] as const;

/**
 * The button-only wall: hidden fields, no image in the form and no captcha image
 * anywhere on the page. Its hidden fields may have any name, since pressing the button
 * sends them back as they came and answers nothing.
 */
function buttonCheck(page: HTMLElement, { form, action, inputs }: SubmitForm): RobotCheck | null {
	if (form.querySelector('img') !== null) return null;
	const images = page.querySelectorAll('img');
	if (images.some((img) => /captcha/i.test(img.getAttribute('src') ?? ''))) return null;
	if (inputs.some((input) => typeOf(input) !== 'hidden')) return null;
	return { kind: 'button', url: submitUrl(action, inputs.map(fieldOf)) };
}

/** The captcha image's URL, or null unless it is an https one Amazon serves captchas from. */
function captchaImageUrl(src: string | undefined): string | null {
	const url = parseUrl(src ?? '');
	if (url === null || url.protocol !== 'https:' || url.port !== '') return null;
	if (url.username !== '' || url.password !== '') return null;
	if (!CAPTCHA_IMAGE_HOSTS.includes(url.hostname)) return null;
	return url.pathname.startsWith('/captcha/') ? url.href : null;
}

/** The type-the-characters captcha: its two tokens, its one text field and its one image. */
function charactersCheck({ form, action, inputs }: SubmitForm): RobotCheck | null {
	const names = (type: string) =>
		inputs
			.filter((input) => typeOf(input) === type)
			.map((input) => input.getAttribute('name'))
			.sort();
	const hidden = names('hidden');
	const text = names('text');
	if (inputs.length !== 3 || text.length !== 1 || text[0] !== ANSWER_FIELD) return null;
	if (!TOKEN_FIELDS.every((name, i) => hidden[i] === name)) return null;

	const images = form.querySelectorAll('img');
	if (images.length !== 1) return null;
	const imageUrl = captchaImageUrl(images[0].getAttribute('src'));
	if (imageUrl === null) return null;

	const tokens = inputs.filter((input) => typeOf(input) === 'hidden').map(fieldOf);
	return {
		kind: 'characters',
		imageUrl,
		answerUrl(answer) {
			// The answer is never part of the message (c-7).
			if (!ANSWER.test(answer)) throw new Error('a captcha answer is six letters A to Z');
			return submitUrl(action, [...tokens, [ANSWER_FIELD, answer]]);
		}
	};
}

/** Which robot check the parsed page is, if any. */
export function robotCheck(page: HTMLElement): RobotCheck {
	if (!isRobotCheck(page)) return { kind: 'none' };
	const form = submitFormOf(page);
	if (form === null) return { kind: 'other' };
	return buttonCheck(page, form) ?? charactersCheck(form) ?? { kind: 'other' };
}

/** clickThroughFrom over the raw html. */
export function clickThroughUrl(html: string): string | null {
	return clickThroughFrom(parse(html));
}

/** The URL that submits the button-only wall, or null for any other parsed page. */
export function clickThroughFrom(page: HTMLElement): string | null {
	const check = robotCheck(page);
	return check.kind === 'button' ? check.url : null;
}

export type CookieJar = {
	/** Keeps every cookie a response set, replacing any of the same name. */
	store(headers: Headers): void;
	/** The Cookie header value, or null with nothing kept. */
	header(): string | null;
};

/** Memory only: cookies are never written to disk or logged, and a restart just clicks again. */
export function createCookieJar(): CookieJar {
	const cookies = new Map<string, string>();
	return {
		store(headers) {
			for (const line of headers.getSetCookie()) {
				const [pair] = line.split(';');
				const split = pair.indexOf('=');
				if (split > 0) cookies.set(pair.slice(0, split).trim(), pair.slice(split + 1).trim());
			}
		},
		header() {
			if (cookies.size === 0) return null;
			return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
		}
	};
}
