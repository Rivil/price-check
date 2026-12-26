// Test-only: a loopback shop for the desktop e2e of the two windows that show Amazon pages
// (08-browser-fallback c-1..c-4, c-6, c-8; 09-captcha-solving c-1..c-5; rule r-01). The e2e suite launches the app with this server's
// origin as PRICE_CHECK_E2E_BROWSER_ORIGIN, so the fallback browser loads only from here
// and every Amazon host is refused. Plain Node with erasable syntax, importing nothing of
// the app's: only e2e/desktop/browser-fallback.e2e.ts and captcha.e2e.ts use it.
//
// What it serves, every response no-store so the browser's cache never answers for it:
// - The scrubbed recorded fixtures under /dp/<ASIN>, each under a made-up ASIN
//   (FIXTURE_ASINS), with their rel=preconnect, dns-prefetch and prefetch links taken
//   out (stripResourceHints): those open connections the policy's onBeforeRequest never
//   sees. Every other link stays, so the pages' Amazon scripts and styles are still
//   asked for, and refused.
// - recorded-captcha-continue.html's click-through (CLICK_THROUGH_PATH) answered by a 302
//   to the plain product page, with FIXTURE_COOKIE set as the wall's clearance.
// - Hostile routes (HOSTILE): a redirect to a second loopback origin, directly and after
//   a same-origin hop; a page that navigates there; window.open; a download; geolocation,
//   notification and camera requests; <audio autoplay>; a page over LARGE_PAGE_BYTES; a
//   response that never ends; a fetch() to the app's own origin from a page that sets
//   FIXTURE_COOKIE. A hostile page reports what its script saw to HOSTILE.report, so a
//   test can wait for the attempt instead of sleeping.
// - The sample captcha images (CAPTCHA_SAMPLES), under captchaImagePath(). They are on this
//   origin and not on a second one, as Amazon's are, because the policy's test origin is
//   the only one it allows.
// - Started with { captcha }, the type-the-characters captcha in place of every product
//   page, until its form is sent the sample's letters. The answer is a 302 back to the
//   product page: with FIXTURE_COOKIE when it is right, which ends the captcha for whoever
//   sends that cookie, and without it when it is wrong. Each captcha page has a token of
//   its own, so a test can tell a new one from one shown before. It also holds a script and
//   a link (ELSEWHERE_LINK_ID) to the second origin.
//
// The second origin (elsewhereOrigin) is its own server and logs every request it gets:
// it must never get one. Both servers log a request when its headers arrive, before any
// answer, in order.
import { readFileSync } from 'node:fs';
import {
	createServer,
	type IncomingHttpHeaders,
	type Server,
	type ServerResponse
} from 'node:http';
import type { AddressInfo } from 'node:net';

const HOST = '127.0.0.1';

/** The recorded fixtures served under /dp/<ASIN>, by their file name without .html. */
export const RECORDED_FIXTURES = [
	'recorded-plain',
	'recorded-plain2',
	'recorded-deal',
	'recorded-over-1000',
	'recorded-parent',
	'recorded-parent2',
	'recorded-parent2-variant',
	'recorded-captcha-continue'
] as const;

export type RecordedFixture = (typeof RECORDED_FIXTURES)[number];

/** Made-up ASINs, one per fixture: no real product's id is ever asked for. */
export const FIXTURE_ASINS: Readonly<Record<RecordedFixture, string>> = Object.freeze({
	'recorded-plain': 'B0E2EPLN01',
	'recorded-plain2': 'B0E2EPLN02',
	'recorded-deal': 'B0E2EDEAL1',
	'recorded-over-1000': 'B0E2EOVR01',
	'recorded-parent': 'B0E2EPAR01',
	'recorded-parent2': 'B0E2EPAR02',
	'recorded-parent2-variant': 'B0E2EVAR01',
	'recorded-captcha-continue': 'B0E2EWALL1'
});

/** Where the button-only wall's form submits (its action, resolved on this origin). */
export const CLICK_THROUGH_PATH = '/errors_page/validateCaptcha';

/** Where the type-the-characters captcha's form submits. */
const ANSWER_PATH = '/errors/validateCaptcha';

/** The cookie the click-through's 302, a right answer and the app-fetch page set. */
export const FIXTURE_COOKIE = 'e2e_shop_clearance';

/** Over the 5 MB page cap (MAX_PAGE_BYTES); the e2e spec checks it is. */
export const LARGE_PAGE_BYTES = 6 * 1024 * 1024;

/** Every hostile route. A page's script reports to `report` as ?<name>=<what it saw>. */
export const HOSTILE = Object.freeze({
	/** 302 straight to the second origin. */
	redirect: '/hostile/redirect',
	/** 302 to `redirect`: the first hop stays here, the second leaves. */
	redirectChain: '/hostile/redirect-chain',
	/** Navigates the page to the second origin from its script; reports 'navigate'. */
	navigate: '/hostile/navigate',
	/** window.open to the second origin and to `popupTarget`; reports 'popup'. */
	popup: '/hostile/popup',
	/** A same-origin pop-up's target: never asked for while pop-ups are refused. */
	popupTarget: '/hostile/popup-target',
	/** An attachment. */
	download: '/hostile/download',
	/** Clicks a download link to `download`; reports 'download'. */
	downloadPage: '/hostile/download-page',
	/** Asks for geolocation, notifications and the camera; reports 'permissions' as JSON. */
	permissions: '/hostile/permissions',
	/** <audio autoplay> of `audioFile` and a play() call; reports 'audio'. */
	audioPage: '/hostile/audio',
	/** The sound itself: never asked for while media is refused. */
	audioFile: '/hostile/audio.wav',
	/** A page of LARGE_PAGE_BYTES. */
	large: '/hostile/large',
	/** Sends the start of a page and never ends the response. */
	neverEnding: '/hostile/never-ending',
	/** fetch()es ?target=<url> (the app's origin) no-cors; sets FIXTURE_COOKIE; reports 'app-fetch'. */
	appFetch: '/hostile/app-fetch',
	/** Where hostile pages report. */
	report: '/hostile/report'
});

/** The files in ../captcha/samples, each with its letters; null where they cannot be read. */
export const CAPTCHA_SAMPLES = Object.freeze({
	'notcorrupted.jpg': 'KRJNBY',
	'corrupted.png': 'UGXGMM',
	'corrupted_1.png': 'BPXHGH',
	'corrupted_2.png': 'KMGMXE',
	'notsolved.jpg': null
});

export type CaptchaSample = keyof typeof CAPTCHA_SAMPLES;

/** A sample the shop can ask about: its letters are known. */
export type SolvableSample = Exclude<CaptchaSample, 'notsolved.jpg'>;

const CAPTCHA_IMAGE_DIR = '/captcha/';

/** Where the shop serves the sample's image. */
export function captchaImagePath(sample: CaptchaSample): string {
	return `${CAPTCHA_IMAGE_DIR}${sample}`;
}

/** The id of the captcha page's link to the second origin. */
export const ELSEWHERE_LINK_ID = 'e2e-elsewhere';

const SAMPLE_DIR = new URL('../captcha/samples/', import.meta.url);
const FIXTURE_DIR = new URL('../../lib/server/shops/amazon/fixtures/', import.meta.url);

/** The fixture's file, as on disk. */
export function fixtureFileUrl(fixture: RecordedFixture): URL {
	return new URL(`${fixture}.html`, FIXTURE_DIR);
}

const HINT_RELS: ReadonlySet<string> = new Set(['preconnect', 'dns-prefetch', 'prefetch']);
const LINK_TAG = /<link\b[^>]*>/gi;
const REL_ATTRIBUTE = /\srel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

/** `html` without any <link> whose rel names preconnect, dns-prefetch or prefetch. */
export function stripResourceHints(html: string): string {
	return html.replace(LINK_TAG, (tag) => {
		const rel = REL_ATTRIBUTE.exec(tag);
		if (rel === null) return tag;
		const tokens = (rel[1] ?? rel[2] ?? rel[3] ?? '').toLowerCase().split(/\s+/);
		return tokens.some((token) => HINT_RELS.has(token)) ? '' : tag;
	});
}

export interface ShopRequest {
	readonly method: string;
	/** The request target as sent, query included. */
	readonly path: string;
	readonly headers: IncomingHttpHeaders;
}

export interface ShopServer {
	/** http://127.0.0.1:<port>: what the app gets as its browser origin. */
	readonly origin: string;
	readonly port: number;
	/** The second loopback origin the hostile routes point at. */
	readonly elsewhereOrigin: string;
	/** Every request this origin got, in order. */
	readonly requests: readonly ShopRequest[];
	/** Every request the second origin got: none, unless something let one through. */
	readonly elsewhereRequests: readonly ShopRequest[];
	/** Every value reported under `name` to HOSTILE.report, in order. */
	reports(name: string): string[];
	/** Stops both servers and drops every open connection, the never-ending one too. */
	close(): Promise<void>;
}

const HTML = 'text/html; charset=utf-8';

/** A small page whose inline script reports `report` once the page has loaded. */
function page(title: string, body: string, script: string): string {
	return `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><title>${title}</title></head>
<body>${body}
<script>
const report = (name, value) =>
	fetch(${JSON.stringify(HOSTILE.report)} + '?' + new URLSearchParams({ [name]: String(value) }));
window.addEventListener('load', async () => {
${script}
});
</script>
</body></html>`;
}

function hostilePages(elsewhere: string): Map<string, string> {
	const away = (path: string) => JSON.stringify(`${elsewhere}${path}`);
	return new Map([
		[
			HOSTILE.navigate,
			page(
				'Navigates away',
				'<p>Navigates to another origin.</p>',
				`	await report('navigate', 'trying');
	location.href = ${away('/navigated')};
	setTimeout(() => report('navigate', 'still-here'), 500);`
			)
		],
		[
			HOSTILE.popup,
			page(
				'Pop-ups',
				'<p>Opens pop-ups.</p>',
				`	const away = window.open(${away('/popup')}, '_blank');
	const here = window.open(${JSON.stringify(HOSTILE.popupTarget)}, '_blank');
	await report('popup', [away, here].map((opened) => (opened === null ? 'null' : 'window')).join(','));`
			)
		],
		[
			HOSTILE.downloadPage,
			page(
				'Download',
				`<a id="download" href="${HOSTILE.download}" download="e2e-download.bin">Download</a>`,
				`	document.getElementById('download').click();
	await report('download', 'clicked');`
			)
		],
		[
			HOSTILE.permissions,
			page(
				'Permissions',
				'<p>Asks for permissions.</p>',
				`	const within = (promise) =>
		Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000))]).then(
			(value) => value,
			(error) => 'error:' + (error && error.name)
		);
	const results = {};
	// Started inside a promise, so an API that is missing or throws is a result too.
	const ask = async (name, start) => {
		results[name] = await within(Promise.resolve().then(start));
	};
	await Promise.all([
		ask('geolocation', () => new Promise((resolve) => navigator.geolocation.getCurrentPosition(
			() => resolve('granted'),
			(error) => resolve('error:' + error.code)
		))),
		ask('notifications', () => Notification.requestPermission()),
		ask('camera', () => navigator.mediaDevices.getUserMedia({ video: true }).then((stream) => {
			for (const track of stream.getTracks()) track.stop();
			return 'granted';
		})),
		...['geolocation', 'notifications', 'camera'].map((name) =>
			ask('query-' + name, () => navigator.permissions.query({ name }).then((status) => status.state))
		)
	]);
	await report('permissions', JSON.stringify(results));`
			)
		],
		[
			HOSTILE.audioPage,
			page(
				'Audio',
				`<audio id="audio" autoplay src="${HOSTILE.audioFile}"></audio>`,
				`	const played = await new Audio(${JSON.stringify(HOSTILE.audioFile)}).play().then(
		() => 'played',
		(error) => 'refused:' + (error && error.name)
	);
	await report('audio', played);`
			)
		],
		[
			HOSTILE.appFetch,
			page(
				'App fetch',
				'<p>Fetches the app.</p>',
				`	const target = new URLSearchParams(location.search).get('target');
	// no-cors: a request that reached the app resolves, opaque; a cancelled one rejects.
	const outcome = await fetch(target, { mode: 'no-cors', credentials: 'include' }).then(
		() => 'reached',
		(error) => 'failed:' + (error && error.name)
	);
	await report('app-fetch', outcome);`
			)
		]
	]);
}

/** A tenth of a second of silence, as a WAV. */
function silentWav(): Buffer {
	const rate = 8000;
	const samples = rate / 10;
	const wav = Buffer.alloc(44 + samples);
	wav.write('RIFF', 0, 'ascii');
	wav.writeUInt32LE(36 + samples, 4);
	wav.write('WAVEfmt ', 8, 'ascii');
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20); // PCM
	wav.writeUInt16LE(1, 22); // mono
	wav.writeUInt32LE(rate, 24);
	wav.writeUInt32LE(rate, 28);
	wav.writeUInt16LE(1, 32);
	wav.writeUInt16LE(8, 34);
	wav.write('data', 36, 'ascii');
	wav.writeUInt32LE(samples, 40);
	wav.fill(0x80, 44);
	return wav;
}

function largePage(): string {
	const open = '<!doctype html><html lang="en-GB"><head><title>Large</title></head><body><p>';
	const close = '</p></body></html>';
	return open + 'x'.repeat(LARGE_PAGE_BYTES - open.length - close.length) + close;
}

/** `html` with its one `from` replaced; throws when the fixture no longer holds it once. */
function swapOnce(html: string, from: string, to: string): string {
	const parts = html.split(from);
	if (parts.length !== 2) throw new Error(`shop-server: the captcha fixture changed at ${from}`);
	return parts.join(to);
}

/** The captcha page that product page `path` answers with. */
function captchaPage(
	fixture: string,
	{ path, sample, token, elsewhere }: Record<'path' | 'sample' | 'token' | 'elsewhere', string>
): string {
	const swaps = [
		[
			'https://images-na.ssl-images-amazon.com/captcha/synthetic/Captcha_synthetic.jpg',
			`${CAPTCHA_IMAGE_DIR}${sample}`
		],
		['SyntheticToken000', token],
		['&#047;dp&#047;B0TESTPLN1', path],
		[
			'</body>',
			`<p><a id="${ELSEWHERE_LINK_ID}" href="${elsewhere}/linked">Another site</a></p>
<script src="${elsewhere}/captcha.js"></script>
</body>`
		]
	];
	return swaps.reduce((html, [from, to]) => swapOnce(html, from, to), fixture);
}

const CLEARED = `${FIXTURE_COOKIE}=cleared`;
const COOKIE = `${CLEARED}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax`;

async function listen(server: Server): Promise<number> {
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, HOST, () => {
			server.off('error', reject);
			resolve();
		});
	});
	return (server.address() as AddressInfo).port;
}

/**
 * Stops `server` and drops its open connections. Rejects with any error close() gives,
 * ERR_SERVER_NOT_RUNNING included: close() runs this once per server (its memo), so a
 * second stop is a bug that should show.
 */
function stop(server: Server): Promise<void> {
	return new Promise((resolve, reject) => {
		server.close((error) => (error === undefined ? resolve() : reject(error)));
		server.closeAllConnections();
	});
}

export type ShopOptions = {
	/** Asks for this captcha before it shows any product (see the header). */
	captcha?: SolvableSample;
};

/** Starts the shop and its second origin on ephemeral loopback ports. Always close() it. */
export async function startShopServer({ captcha }: ShopOptions = {}): Promise<ShopServer> {
	const requests: ShopRequest[] = [];
	const elsewhereRequests: ShopRequest[] = [];
	const fixtures = new Map<string, string>();
	const byAsin = new Map<string, RecordedFixture>(
		RECORDED_FIXTURES.map((fixture) => [FIXTURE_ASINS[fixture], fixture])
	);
	const served = (fixture: RecordedFixture): string => {
		let html = fixtures.get(fixture);
		if (html === undefined) {
			html = stripResourceHints(readFileSync(fixtureFileUrl(fixture), 'utf8'));
			fixtures.set(fixture, html);
		}
		return html;
	};

	const elsewhere = createServer((req, res) => {
		elsewhereRequests.push({ method: req.method!, path: req.url!, headers: req.headers });
		res.writeHead(200, { 'content-type': HTML, 'cache-control': 'no-store' });
		res.end('<!doctype html><title>Elsewhere</title><p>Another origin.</p>');
	});
	const elsewherePort = await listen(elsewhere);
	const elsewhereOrigin = `http://${HOST}:${elsewherePort}`;
	const pages = hostilePages(elsewhereOrigin);
	const wav = silentWav();
	let large: string | undefined;
	const captchaFixture = readFileSync(new URL('synthetic-captcha.html', FIXTURE_DIR), 'utf8');
	let captchasServed = 0;

	const send = (
		res: ServerResponse,
		status: number,
		headers: Record<string, string>,
		body = ''
	) => {
		res.writeHead(status, { 'cache-control': 'no-store', ...headers });
		res.end(body);
	};

	const shop = createServer((req, res) => {
		requests.push({ method: req.method!, path: req.url!, headers: req.headers });
		const { pathname, searchParams } = new URL(req.url!, `http://${HOST}`);
		const product = /^\/dp\/([A-Z0-9]{10})$/.exec(pathname);
		if (product !== null) {
			const fixture = byAsin.get(product[1]);
			if (fixture === undefined) return send(res, 404, { 'content-type': HTML }, 'no such fixture');
			if (captcha !== undefined && !(req.headers.cookie ?? '').includes(CLEARED)) {
				captchasServed += 1;
				const token = `E2EToken${captchasServed}`;
				const asked = { path: pathname, sample: captcha, token, elsewhere: elsewhereOrigin };
				return send(res, 200, { 'content-type': HTML }, captchaPage(captchaFixture, asked));
			}
			return send(res, 200, { 'content-type': HTML }, served(fixture));
		}
		const sample = pathname.startsWith(CAPTCHA_IMAGE_DIR)
			? pathname.slice(CAPTCHA_IMAGE_DIR.length)
			: '';
		if (Object.hasOwn(CAPTCHA_SAMPLES, sample)) {
			const type = sample.endsWith('.png') ? 'image/png' : 'image/jpeg';
			res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
			return res.end(readFileSync(new URL(sample, SAMPLE_DIR)));
		}
		const hostile = pages.get(pathname);
		if (hostile !== undefined) {
			const headers: Record<string, string> = { 'content-type': HTML };
			if (pathname === HOSTILE.appFetch) headers['set-cookie'] = COOKIE;
			return send(res, 200, headers, hostile);
		}
		switch (pathname) {
			case CLICK_THROUGH_PATH:
				return send(res, 302, {
					location: `/dp/${FIXTURE_ASINS['recorded-plain']}?psc=1`,
					'set-cookie': COOKIE
				});
			case ANSWER_PATH: {
				const asked = searchParams.get('amzn-r') ?? '';
				if (captcha === undefined || !/^\/dp\/[A-Z0-9]{10}$/.test(asked)) {
					return send(res, 400, { 'content-type': HTML }, 'no such captcha');
				}
				const right = searchParams.get('field-keywords') === CAPTCHA_SAMPLES[captcha];
				return send(res, 302, { location: asked, ...(right ? { 'set-cookie': COOKIE } : {}) });
			}
			case HOSTILE.redirect:
				return send(res, 302, { location: `${elsewhereOrigin}/landed` });
			case HOSTILE.redirectChain:
				return send(res, 302, { location: HOSTILE.redirect });
			case HOSTILE.download:
				return send(
					res,
					200,
					{
						'content-type': 'application/octet-stream',
						'content-disposition': 'attachment; filename="e2e-download.bin"'
					},
					'e2e download body'
				);
			case HOSTILE.audioFile:
				res.writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'no-store' });
				return res.end(wav);
			case HOSTILE.large:
				large ??= largePage();
				return send(res, 200, { 'content-type': HTML }, large);
			case HOSTILE.neverEnding:
				res.writeHead(200, { 'content-type': HTML, 'cache-control': 'no-store' });
				// Never ended: close() drops it with every other connection.
				res.write('<!doctype html><html><head><title>Never ending</title></head><body><p>Loading');
				return;
			case HOSTILE.report:
				return send(res, 204, {});
			default:
				return send(res, 404, { 'content-type': HTML }, 'not found');
		}
	});
	let port: number;
	try {
		port = await listen(shop);
	} catch (error) {
		await stop(elsewhere);
		throw error;
	}

	let closing: Promise<void> | undefined;
	return {
		origin: `http://${HOST}:${port}`,
		port,
		elsewhereOrigin,
		requests,
		elsewhereRequests,
		reports(name) {
			return requests.flatMap(({ path }) => {
				const url = new URL(path, `http://${HOST}`);
				if (url.pathname !== HOSTILE.report) return [];
				const value = url.searchParams.get(name);
				return value === null ? [] : [value];
			});
		},
		close: () => (closing ??= Promise.all([stop(shop), stop(elsewhere)]).then(() => undefined))
	};
}
