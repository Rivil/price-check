// The shop session, and what is read through it: the on-disk partition both windows that
// show Amazon pages live on (the hidden browser of browser-fetcher.ts and the solve
// window), the size-checked read of a page, and the captcha image reader
// (08-browser-fallback c-4, c-6; 09-captcha-solving c-1, c-3, c-7).
//
// - One partition, set up once: createShopSession gives a function that makes it on the
//   first call, with the browser policy, the user agent and the languages on it before
//   anyone gets it, and gives the same one ever after. main.ts builds one and shares it.
// - It looks like the Chrome it is: the partition's own default user agent, with
//   Electron's token and the app's name/version token taken out, and en-GB as the plain
//   fetch asks. A UA naming Electron and the app would invite the wall this browser
//   exists to get past; one copied from the plain fetch would claim a Chrome version the
//   engine is not.
// - A page's HTML is read in an isolated world, so the page's own scripts cannot change
//   what the read sees, and its size is checked there first: over MAX_PAGE_BYTES it is
//   never copied into main.
// - A captcha image is one request for one URL, which the policy lets through once and
//   only while this read runs. It must be a small JPEG or PNG whose header declares a
//   captcha's size before any decoder sees it.
// - The image, its pixels and the answer stay private (c-7): nothing here logs, writes
//   to disk (the request skips the HTTP cache) or passes on an error's text, and only
//   six letters or "unreadable" leave.
//
// Runs in the Electron main bundle: no electron import; main.ts passes the real
// session.fromPartition, app and nativeImage.
import type {
	BrowserLoadOptions,
	BrowserRefusal,
	CaptchaReading
} from '#lib/server/browser-bridge.ts';
import { MAX_PAGE_BYTES } from '#lib/server/shops/http-client.ts';
import type { BrowserPolicy, PolicySession } from './browser-policy.ts';
import type { CaptchaBitmap, CaptchaSolver } from './captcha/solve.ts';

/** The shop windows' own persistent (on-disk) session, apart from the app's. */
export const SHOP_PARTITION = 'persist:shop-browser';

/** What the partition is asked for Accept-Language: the plain fetch's en-GB. */
export const SHOP_ACCEPT_LANGUAGES = 'en-GB,en';

/** Amazon's captcha images are 5 to 8 kB. */
export const MAX_CAPTCHA_BYTES = 256 * 1024;

/** Amazon's image is 200 x 70; the matcher (captcha/solve.ts) reads nothing past this. */
export const MAX_CAPTCHA_WIDTH = 400;
export const MAX_CAPTCHA_HEIGHT = 160;

/**
 * Electron's default user agent without its `Electron/<version>` token and the app's
 * `<name>/<version>` token (Electron writes the name with its spaces removed), extra
 * spaces collapsed: the engine's own Chrome UA, with the Chrome version it really is.
 */
export function shopUserAgent(
	defaultUserAgent: string,
	appName: string,
	appVersion: string
): string {
	const appToken = `${appName.replace(/\s+/g, '')}/${appVersion}`;
	return defaultUserAgent
		.split(/\s+/)
		.filter((token) => token !== '' && token !== appToken && !/^Electron\/\S*$/.test(token))
		.join(' ');
}

/** The slice of Electron's Session used on the shop partition, the policy's included. */
export type ShopSession = PolicySession & {
	getUserAgent(): string;
	setUserAgent(userAgent: string, acceptLanguages?: string): void;
	fetch(url: string, init?: RequestInit): Promise<Response>;
};

export type ShopSessionDeps = {
	/** Electron's session.fromPartition: only ever asked for SHOP_PARTITION. */
	fromPartition(partition: string): ShopSession;
	/** Electron's app: its name and version are the UA token taken out. */
	app: { getName(): string; getVersion(): string };
	policy: BrowserPolicy;
};

/**
 * The shop partition, made and set up on the first call. Call it before making a window
 * on SHOP_PARTITION, so that the window never loads anything the policy has not seen.
 */
export type GetShopSession = () => ShopSession;

export function createShopSession({ fromPartition, app, policy }: ShopSessionDeps): GetShopSession {
	let ready: ShopSession | null = null;
	return () => {
		if (ready === null) {
			const session = fromPartition(SHOP_PARTITION);
			policy.installSession(session);
			session.setUserAgent(
				shopUserAgent(session.getUserAgent(), app.getName(), app.getVersion()),
				SHOP_ACCEPT_LANGUAGES
			);
			ready = session;
		}
		return ready;
	};
}

/**
 * The isolated world a page is read in: not 0 (the page's own) or 999 (Electron's
 * contextIsolation world). Electron accepts 1..536870911.
 */
export const READ_WORLD_ID = 1_000;

/**
 * Runs in the page's renderer, in READ_WORLD_ID. Gives { tooLarge: true } for a page
 * over MAX_PAGE_BYTES of UTF-8, so its HTML never crosses into main, else { html }.
 * A UTF-16 length over the cap is over it in bytes too (every code unit is at least a
 * byte), so the byte count is only taken when the length cannot settle it.
 */
const READ_PAGE_SCRIPT = `(() => {
	const root = document.documentElement;
	const html = root === null ? '' : root.outerHTML;
	if (html.length > ${MAX_PAGE_BYTES}) return { tooLarge: true };
	if (html.length * 3 > ${MAX_PAGE_BYTES} && new TextEncoder().encode(html).length > ${MAX_PAGE_BYTES}) {
		return { tooLarge: true };
	}
	return { html };
})()`;

/** The slice of Electron's WebContents a page is read through. */
export type ReadableContents = {
	executeJavaScriptInIsolatedWorld(worldId: number, scripts: { code: string }[]): Promise<unknown>;
};

/**
 * The loaded page's HTML, or tooLarge over the cap. Rejects when the read fails; the
 * message may then be the renderer's, so a caller must not pass it on.
 */
export async function readPage(
	contents: ReadableContents
): Promise<{ html: string } | { tooLarge: true }> {
	const result = await contents.executeJavaScriptInIsolatedWorld(READ_WORLD_ID, [
		{ code: READ_PAGE_SCRIPT }
	]);
	if (typeof result === 'object' && result !== null) {
		if ('tooLarge' in result && result.tooLarge === true) return { tooLarge: true };
		if ('html' in result && typeof result.html === 'string') {
			// The script has counted already; this guards against a renderer that lies.
			if (Buffer.byteLength(result.html, 'utf8') > MAX_PAGE_BYTES) return { tooLarge: true };
			return { html: result.html };
		}
	}
	throw new Error('shop session: reading the page gave no html');
}

/** The slice of Electron's nativeImage that decodes a captcha. */
export type ImageDecoder = {
	createFromBuffer(buffer: Buffer): {
		isEmpty(): boolean;
		getSize(): { width: number; height: number };
		/** Four bytes a pixel: B, G, R, A. */
		toBitmap(): Buffer;
	};
};

export type CaptchaReaderDeps = {
	shopSession: GetShopSession;
	policy: Pick<BrowserPolicy, 'grantImage'>;
	nativeImage: ImageDecoder;
	solve: CaptchaSolver;
};

/** Never rejects: a failure of any kind is an unreadable image. */
export type CaptchaReader = (url: string, options: BrowserLoadOptions) => Promise<CaptchaReading>;

type Size = { width: number; height: number };

const PNG_SIGNATURE = Buffer.from('\x89PNG\r\n\x1a\n', 'latin1');
const JPEG_START = Buffer.from([0xff, 0xd8, 0xff]);

const startsWith = (bytes: Buffer, prefix: Buffer): boolean =>
	bytes.subarray(0, prefix.length).equals(prefix);

/** The size in a PNG's IHDR, which is always its first chunk. */
function pngSize(bytes: Buffer): Size | null {
	if (bytes.length < 24 || bytes.toString('latin1', 12, 16) !== 'IHDR') return null;
	return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** C0 to CF start a frame, but for C4, C8 and CC, which are tables and a reserved one. */
const isFrameHeader = (marker: number): boolean =>
	marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);

/**
 * The size in a JPEG's frame header. Each segment is stepped over by its length, so a
 * thumbnail inside one is never taken for the image.
 */
function jpegSize(bytes: Buffer): Size | null {
	let at = 2;
	// Marker (2), length (2), precision (1), height (2), width (2).
	while (at + 9 <= bytes.length && bytes[at] === 0xff) {
		const marker = bytes[at + 1];
		if (isFrameHeader(marker)) {
			return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
		}
		// Image data or the end, with no frame header before it.
		if (marker === 0xda || marker === 0xd9) return null;
		at += 2 + bytes.readUInt16BE(at + 2);
	}
	return null;
}

/** The size the image's own header declares; null for anything but a JPEG or a PNG. */
function declaredSize(bytes: Buffer): Size | null {
	if (startsWith(bytes, PNG_SIGNATURE)) return pngSize(bytes);
	if (startsWith(bytes, JPEG_START)) return jpegSize(bytes);
	return null;
}

function decode(bytes: Buffer, nativeImage: ImageDecoder): CaptchaBitmap | null {
	const size = declaredSize(bytes);
	if (size === null || size.width > MAX_CAPTCHA_WIDTH || size.height > MAX_CAPTCHA_HEIGHT) {
		return null;
	}
	const image = nativeImage.createFromBuffer(bytes);
	if (image.isEmpty()) return null;
	const { width, height } = image.getSize();
	return { width, height, bgra: image.toBitmap() };
}

/** The response's body, or null once it is over the cap; the rest is then not read. */
async function cappedBody(response: Response): Promise<Buffer | null> {
	if (response.body === null) return null;
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return Buffer.concat(chunks);
		bytes += value.byteLength;
		if (bytes > MAX_CAPTCHA_BYTES) {
			// The image is refused either way; a failed cancel adds nothing.
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
}

/**
 * The Referer header for the image request, as a browser sends it under Chromium's
 * default policy, strict-origin-when-cross-origin: the full page URL to the page's own
 * origin, only its origin to another. Chromium may cancel a request that says more, and
 * the captcha would then look unreadable. No header without a referer that parses.
 */
function refererHeader(referer: string | undefined, imageUrl: string): { Referer?: string } {
	if (referer === undefined || !URL.canParse(referer)) return {};
	const { origin } = new URL(referer);
	return { Referer: origin === new URL(imageUrl).origin ? referer : `${origin}/` };
}

/** The image's bytes, or null for an answer that is not a 200 or is over the cap. */
async function fetchImage(
	session: ShopSession,
	url: string,
	{ referer, signal }: BrowserLoadOptions
): Promise<Buffer | null> {
	const response = await session.fetch(url, {
		redirect: 'error',
		// The partition is on disk, and so is its cache.
		cache: 'no-store',
		headers: refererHeader(referer, url),
		signal
	});
	if (response.status !== 200) {
		// The body is being thrown away; a cancel that fails has nothing left to release.
		await response.body?.cancel().catch(() => undefined);
		return null;
	}
	return cappedBody(response);
}

/** work's result, or a rejection as soon as signal aborts, whatever work does then. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => reject(new Error('shop session: stopped'));
		signal.addEventListener('abort', onAbort, { once: true });
		void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
	});
}

const refusal = (refused: BrowserRefusal): CaptchaReading => ({ refused });

/** Reads one captcha image at a time; the caller keeps two from running at once. */
export function createCaptchaReader({
	shopSession,
	policy,
	nativeImage,
	solve
}: CaptchaReaderDeps): CaptchaReader {
	return async (url, options) => {
		const { signal } = options;
		if (signal.aborted) return refusal('stopped');
		const release = policy.grantImage(url);
		if (release === null) return refusal('off_site');

		let answer: string | null = null;
		try {
			const bytes = await untilAborted(fetchImage(shopSession(), url, options), signal);
			const bitmap = bytes === null ? null : decode(bytes, nativeImage);
			if (bitmap !== null) answer = solve(bitmap);
		} catch {
			// The message may name the URL, so it goes no further: the image is unreadable,
			// or the read was stopped, which is told apart below.
		} finally {
			release();
		}
		if (signal.aborted) return refusal('stopped');
		return answer === null ? { unreadable: true } : { answer };
	};
}
