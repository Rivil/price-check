import type { Session, WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import {
	LOAD_FAILED_PAGE,
	PAGE_HOSTS,
	STATIC_HOSTS,
	createBrowserPolicy,
	type BrowserPolicy,
	type BrowserPolicyOptions,
	type PolicyNavigationEvent,
	type PolicySession,
	type PolicyWebContents,
	type RequestCallbackResponse,
	type TrustedWebContents
} from './browser-policy.ts';

// Compile-time only (pnpm check): the real Electron Session and WebContents must
// satisfy the structural slices the fetcher hands the installers.
const realSessionFits = (session: Session): PolicySession => session;
const realContentsFits = (contents: WebContents): PolicyWebContents => contents;
const realTrustedFits = (contents: WebContents): TrustedWebContents => contents;
void realTrustedFits;
void realSessionFits;
void realContentsFits;

// Every URL here is only parsed: no test makes a request (r-01).
const APP_PORT = 41234;
const TEST_PORT = 41999;
const TEST_ORIGIN = `http://127.0.0.1:${TEST_PORT}`;

/** Electron's resource types, plus names it does not use, which must still be refused. */
const ELECTRON_TYPES = [
	'mainFrame',
	'subFrame',
	'stylesheet',
	'script',
	'image',
	'font',
	'object',
	'xhr',
	'ping',
	'cspReport',
	'media',
	'webSocket',
	'other'
];
const ALL_TYPES = [...ELECTRON_TYPES, 'fetch', 'beacon', '', 'MainFrame', 'SCRIPT'];
const SUBRESOURCE_TYPES = ['script', 'xhr', 'stylesheet'];
const ALLOWED_TYPES = ['mainFrame', ...SUBRESOURCE_TYPES];
const UNLISTED_TYPES = ALL_TYPES.filter((type) => !ALLOWED_TYPES.includes(type));

const PRODUCT = 'https://www.amazon.co.uk/dp/B000000000';

type BeforeRequestListener = (
	details: { url: string; resourceType: string; webContentsId?: number },
	callback: (response: RequestCallbackResponse) => void
) => void;
type PermissionRequestHandler = (
	webContents: unknown,
	permission: string,
	callback: (granted: boolean) => void
) => void;
type PermissionCheckHandler = (webContents: unknown, permission: string) => boolean;
type DeviceHandler = (details: unknown) => boolean;
type DownloadListener = (event: { preventDefault(): void }) => void;
type OpenHandler = (details: { url: string }) => { action: string };
type NavigationListener = (event: PolicyNavigationEvent) => void;

class FakeSession implements PolicySession {
	beforeRequest: BeforeRequestListener | null = null;
	permissionRequest: PermissionRequestHandler | null = null;
	permissionCheck: PermissionCheckHandler | null = null;
	devicePermission: DeviceHandler | null = null;
	readonly downloadListeners: DownloadListener[] = [];

	readonly webRequest = {
		onBeforeRequest: (listener: BeforeRequestListener) => {
			this.beforeRequest = listener;
		}
	};

	setPermissionRequestHandler(handler: PermissionRequestHandler): void {
		this.permissionRequest = handler;
	}

	setPermissionCheckHandler(handler: PermissionCheckHandler): void {
		this.permissionCheck = handler;
	}

	setDevicePermissionHandler(handler: DeviceHandler): void {
		this.devicePermission = handler;
	}

	on(event: 'will-download', listener: DownloadListener): this {
		if (event === 'will-download') this.downloadListeners.push(listener);
		return this;
	}

	/** What Electron does for one request (or one redirect hop): asks, then obeys. */
	request(url: string, resourceType: string, webContentsId?: number): RequestCallbackResponse[] {
		if (!this.beforeRequest) throw new Error('no onBeforeRequest listener');
		const responses: RequestCallbackResponse[] = [];
		this.beforeRequest({ url, resourceType, webContentsId }, (response) =>
			responses.push(response)
		);
		return responses;
	}

	/** Cancelled when the listener answered exactly once, with cancel: true. */
	cancelled(url: string, resourceType: string, webContentsId?: number): boolean {
		const responses = this.request(url, resourceType, webContentsId);
		expect(responses).toHaveLength(1);
		return responses[0].cancel === true;
	}

	download(): { prevented: boolean } {
		let prevented = false;
		const event = {
			preventDefault: () => {
				prevented = true;
			}
		};
		for (const listener of this.downloadListeners) listener(event);
		return { prevented };
	}
}

class FakeContents implements TrustedWebContents {
	constructor(readonly id = 1) {}
	openHandler: OpenHandler | null = null;
	readonly listeners = new Map<string, NavigationListener[]>();

	setWindowOpenHandler(handler: OpenHandler): void {
		this.openHandler = handler;
	}

	on(event: string, listener: NavigationListener): this {
		this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
		return this;
	}

	open(url: string): { action: string } {
		if (!this.openHandler) throw new Error('no window open handler set');
		return this.openHandler({ url });
	}

	navigate(event: string, url: string, isMainFrame = true): { prevented: boolean } {
		const listeners = this.listeners.get(event) ?? [];
		if (listeners.length === 0) throw new Error(`no ${event} listener`);
		let prevented = false;
		const navigation: PolicyNavigationEvent = {
			url,
			isMainFrame,
			preventDefault: () => {
				prevented = true;
			}
		};
		for (const listener of listeners) listener(navigation);
		return { prevented };
	}
}

function installed(options?: BrowserPolicyOptions) {
	const policy = createBrowserPolicy(options);
	const session = new FakeSession();
	const contents = new FakeContents();
	policy.installSession(session);
	policy.installContents(contents);
	return { policy, session, contents };
}

const amazonPolicy = (): BrowserPolicy => createBrowserPolicy();
const testPolicy = (): BrowserPolicy => createBrowserPolicy({ testOrigin: TEST_ORIGIN });

/** Main-frame URLs that are not an amazon.co.uk page over https, each with why. */
const OFF_PAGE_URLS: [string, string][] = [
	['https://www.amazon.com/dp/B000000000', 'another Amazon'],
	['https://amazon.com/', 'another Amazon, bare'],
	['https://www.amazon.co.uk.evil.example/dp/B000000000', 'suffix look-alike'],
	['https://amazon.co.uk.evil.example/', 'suffix look-alike, bare'],
	['https://evilamazon.co.uk/', 'prefix look-alike'],
	['https://evil.amazon.co.uk.example/', 'embedded look-alike'],
	['https://wwwamazon.co.uk/', 'missing dot'],
	['https://evil.www.amazon.co.uk/', 'unlisted subdomain'],
	['https://smile.amazon.co.uk/', 'unlisted subdomain'],
	['https://www.amazon.co.uk:8443/dp/B000000000', 'odd port'],
	['https://www.amazon.co.uk:80/', 'odd port'],
	['https://www.amazon.co.uk@evil.example/', 'userinfo puts the host after @'],
	['https://www.amazon.co.uk:443@evil.example/', 'userinfo with a port-like part'],
	['https://user:pw@www.amazon.co.uk/', 'userinfo on the real host'],
	['https://user@www.amazon.co.uk/', 'username on the real host'],
	['https://:pw@www.amazon.co.uk/', 'password only on the real host'],
	['https://www.amazon.co.uk./dp/B000000000', 'trailing dot'],
	['https://www.amazon.co.uk../', 'two trailing dots'],
	['https://www.amazοn.co.uk/', 'IDN look-alike (Greek omicron)'],
	['https://www.аmazon.co.uk/', 'IDN look-alike (Cyrillic a)'],
	['https://xn--www-amazon-co-uk-xyz.example/', 'punycode'],
	['https://www.xn--amazn-mye.co.uk/', 'punycode of the omicron look-alike'],
	['https://www.amazon.co.uk%2eevil.example/', 'percent-encoded dot'],
	['http://www.amazon.co.uk/dp/B000000000', 'plain http'],
	['http://amazon.co.uk/', 'plain http, bare'],
	['http://www.amazon.co.uk:443/', 'plain http on 443'],
	['wss://www.amazon.co.uk/', 'websocket scheme'],
	['ftp://www.amazon.co.uk/', 'ftp'],
	['blob:https://www.amazon.co.uk/0f0f0f0f', 'blob with an Amazon origin'],
	['data:text/html,<p>hi</p>', 'data'],
	['javascript:alert(1)', 'javascript'],
	['about:blank', 'about'],
	['chrome://settings', 'chrome'],
	['devtools://devtools/bundled/inspector.html', 'devtools'],
	['file:///etc/passwd', 'file'],
	['file://www.amazon.co.uk/dp/B000000000', 'file with an Amazon host'],
	['https://m.media-amazon.com/', 'a static host is no page host'],
	['https://images-eu.ssl-images-amazon.com/', 'a static host is no page host'],
	['https://127.0.0.1/', 'loopback IP'],
	[`http://127.0.0.1:${APP_PORT}/`, "the app's own origin"],
	['https://localhost/', 'localhost'],
	[`http://localhost:${APP_PORT}/`, 'localhost on the app port'],
	['https://[::1]/', 'IPv6 loopback'],
	['https://2130706433/', 'decimal IPv4 loopback'],
	['https://0x7f000001/', 'hex IPv4 loopback'],
	['https://0.0.0.0/', 'any-address'],
	['https://203.0.113.7/', 'public IP literal'],
	['https://[2001:db8::1]/', 'IPv6 literal'],
	['https:\\\\evil.example\\www.amazon.co.uk', 'backslashes'],
	['//www.amazon.co.uk/', 'scheme-relative'],
	['www.amazon.co.uk', 'no scheme'],
	['', 'empty'],
	['not a url', 'garbage']
];

describe('browser policy: pages', () => {
	it('pages are amazon.co.uk over https only', () => {
		const policy = amazonPolicy();
		for (const [url, why] of OFF_PAGE_URLS) {
			expect(policy.allowRequest(url, 'mainFrame'), `${why}: ${url}`).toBe(false);
		}
		for (const url of [
			PRODUCT,
			'https://amazon.co.uk/',
			'https://www.amazon.co.uk/errors/validateCaptcha?amzn=x',
			'https://www.amazon.co.uk:443/dp/B000000000',
			'https://WWW.AMAZON.CO.UK/dp/B000000000',
			'https://Amazon.Co.Uk/'
		]) {
			expect(policy.allowRequest(url, 'mainFrame'), url).toBe(true);
		}
	});

	it('the page hosts are exactly the two amazon.co.uk hosts', () => {
		expect([...PAGE_HOSTS].sort()).toEqual(['amazon.co.uk', 'www.amazon.co.uk']);
	});

	it('the installed listener cancels what allowRequest refuses', () => {
		const { session } = installed();
		for (const [url, why] of OFF_PAGE_URLS) {
			expect(session.cancelled(url, 'mainFrame'), `${why}: ${url}`).toBe(true);
		}
		expect(session.cancelled(PRODUCT, 'mainFrame')).toBe(false);
	});

	it('every hop is checked', () => {
		const { session } = installed();
		// A redirect is a second onBeforeRequest for the same navigation: each hop is
		// decided on its own URL, whatever the first hop was.
		expect(session.cancelled(PRODUCT, 'mainFrame')).toBe(false);
		expect(session.cancelled('https://evil.example/dp/B000000000', 'mainFrame')).toBe(true);
		expect(session.cancelled(PRODUCT, 'mainFrame')).toBe(false);
		expect(session.cancelled('http://www.amazon.co.uk/dp/B000000000', 'mainFrame')).toBe(true);
		expect(session.cancelled(PRODUCT, 'mainFrame')).toBe(false);
		expect(session.cancelled(`http://127.0.0.1:${APP_PORT}/`, 'mainFrame')).toBe(true);
	});

	it('will-redirect prevents an off-list hop and lets an on-list one through', () => {
		const { contents } = installed();
		expect(contents.navigate('will-redirect', 'https://evil.example/').prevented).toBe(true);
		expect(contents.navigate('will-redirect', 'http://www.amazon.co.uk/').prevented).toBe(true);
		expect(contents.navigate('will-redirect', PRODUCT).prevented).toBe(false);
	});
});

describe('browser policy: navigation', () => {
	const events = ['will-navigate', 'will-redirect', 'will-frame-navigate'];

	it('refuses navigation targets off the list, in every navigation event', () => {
		const { contents } = installed();
		for (const event of events) {
			for (const [url, why] of OFF_PAGE_URLS) {
				expect(contents.navigate(event, url).prevented, `${event} ${why}: ${url}`).toBe(true);
			}
			expect(contents.navigate(event, PRODUCT).prevented, event).toBe(false);
			expect(contents.navigate(event, 'https://amazon.co.uk/').prevented, event).toBe(false);
		}
	});

	it('refuses any sub-frame navigation, even to a page host', () => {
		const { contents } = installed();
		for (const event of events) {
			expect(contents.navigate(event, PRODUCT, false).prevented, event).toBe(true);
		}
	});

	it('allowNavigation is the main-frame request rule, for main frames only', () => {
		const policy = amazonPolicy();
		expect(policy.allowNavigation(PRODUCT, true)).toBe(true);
		expect(policy.allowNavigation(PRODUCT, false)).toBe(false);
		expect(policy.allowNavigation('https://m.media-amazon.com/x.js', true)).toBe(false);
		expect(policy.allowNavigation('https://evil.example/', true)).toBe(false);
	});

	it('with a test origin, navigation goes only to that origin', () => {
		const { contents } = installed({ testOrigin: TEST_ORIGIN });
		for (const event of events) {
			expect(contents.navigate(event, `${TEST_ORIGIN}/dp/B000000000`).prevented).toBe(false);
			expect(contents.navigate(event, PRODUCT).prevented, event).toBe(true);
			expect(contents.navigate(event, `http://127.0.0.1:${TEST_PORT + 1}/`).prevented).toBe(true);
		}
	});
});

describe('browser policy: subresources', () => {
	it('allows script, xhr and stylesheet only from the page and static hosts', () => {
		const policy = amazonPolicy();
		for (const type of SUBRESOURCE_TYPES) {
			for (const host of [...PAGE_HOSTS, ...STATIC_HOSTS]) {
				expect(policy.allowRequest(`https://${host}/a/b.js`, type), `${type} ${host}`).toBe(true);
			}
			for (const url of [
				'https://evil.example/a.js',
				'https://m.media-amazon.com.evil.example/a.js',
				'https://evilm.media-amazon.com/a.js',
				'https://x.m.media-amazon.com/a.js',
				'https://media-amazon.com/a.js',
				'https://ssl-images-amazon.com/a.js',
				'https://images-us.ssl-images-amazon.com/a.js',
				'http://m.media-amazon.com/a.js',
				'https://m.media-amazon.com:8443/a.js',
				'https://m.media-amazon.com./a.js',
				'https://user@m.media-amazon.com/a.js',
				'https://m.media-amazon.com@evil.example/a.js',
				'https://fls-eu.amazon.co.uk/1/batch',
				'https://www.amazon.com/a.js',
				`http://127.0.0.1:${APP_PORT}/api/watches`,
				'blob:https://www.amazon.co.uk/0f0f0f0f',
				'data:text/javascript,1'
			]) {
				expect(policy.allowRequest(url, type), `${type} ${url}`).toBe(false);
			}
		}
	});

	it('the static hosts are a fixed list of Amazon asset hosts', () => {
		expect([...STATIC_HOSTS].sort()).toEqual([
			'images-eu.ssl-images-amazon.com',
			'images-na.ssl-images-amazon.com',
			'm.media-amazon.com'
		]);
	});

	it('no media, no sound', () => {
		const hosts = [...PAGE_HOSTS, ...STATIC_HOSTS];
		for (const policy of [amazonPolicy(), testPolicy()]) {
			for (const type of ['image', 'media', 'font']) {
				for (const host of hosts) {
					expect(policy.allowRequest(`https://${host}/a.mp3`, type), `${type} ${host}`).toBe(false);
				}
				expect(policy.allowRequest(`${TEST_ORIGIN}/a.mp3`, type), `${type} test`).toBe(false);
			}
		}
	});

	it('unlisted types are cancelled', () => {
		const amazon = installed();
		const test = installed({ testOrigin: TEST_ORIGIN });
		for (const type of UNLISTED_TYPES) {
			for (const url of [PRODUCT, 'https://m.media-amazon.com/a', 'https://evil.example/']) {
				expect(amazon.session.cancelled(url, type), `${type} ${url}`).toBe(true);
			}
			expect(test.session.cancelled(`${TEST_ORIGIN}/dp/B000000000`, type), type).toBe(true);
		}
	});

	it('static hosts never serve a page', () => {
		const policy = amazonPolicy();
		for (const host of STATIC_HOSTS) {
			expect(policy.allowRequest(`https://${host}/`, 'mainFrame'), host).toBe(false);
		}
	});
});

describe('browser policy: loopback and the app', () => {
	const loopback = [
		`http://127.0.0.1:${APP_PORT}/`,
		`http://127.0.0.1:${APP_PORT}/api/watches`,
		`http://127.0.0.1:${APP_PORT}/health`,
		`https://127.0.0.1:${APP_PORT}/`,
		'http://127.0.0.1/',
		'http://127.0.0.2:41234/',
		`http://localhost:${APP_PORT}/`,
		`http://LOCALHOST:${APP_PORT}/`,
		'http://localhost./',
		`http://[::1]:${APP_PORT}/`,
		`http://0.0.0.0:${APP_PORT}/`,
		`http://2130706433:${APP_PORT}/`,
		`http://127.1:${APP_PORT}/`,
		`ws://127.0.0.1:${APP_PORT}/`,
		'file:///'
	];

	it('no app pages', () => {
		const { session } = installed();
		for (const type of ALL_TYPES) {
			for (const url of loopback) {
				expect(session.cancelled(url, type), `${type} ${url}`).toBe(true);
			}
		}
	});

	it('no app pages with a test origin: only that exact origin is loopback that loads', () => {
		const { session } = installed({ testOrigin: TEST_ORIGIN });
		const others = [
			...loopback,
			`http://127.0.0.1:${TEST_PORT + 1}/`,
			`http://localhost:${TEST_PORT}/`,
			`http://[::1]:${TEST_PORT}/`,
			`http://127.0.0.2:${TEST_PORT}/`,
			`https://127.0.0.1:${TEST_PORT}/`
		];
		for (const type of ALL_TYPES) {
			for (const url of others) {
				expect(session.cancelled(url, type), `${type} ${url}`).toBe(true);
			}
		}
	});
});

describe('browser policy: the test origin', () => {
	it('one test origin exactly', () => {
		const policy = testPolicy();
		for (const type of ALLOWED_TYPES) {
			expect(policy.allowRequest(`${TEST_ORIGIN}/dp/B000000000`, type), type).toBe(true);
			expect(policy.allowRequest(`${TEST_ORIGIN}/`, type), type).toBe(true);
		}
		for (const url of [
			`http://127.0.0.1:${TEST_PORT + 1}/`,
			`http://127.0.0.1:${TEST_PORT - 1}/`,
			`http://127.0.0.1:${APP_PORT}/`,
			'http://127.0.0.1/',
			`http://127.0.0.1:${TEST_PORT}0/`,
			`https://127.0.0.1:${TEST_PORT}/`,
			`ws://127.0.0.1:${TEST_PORT}/`,
			`http://localhost:${TEST_PORT}/`,
			`http://127.0.0.2:${TEST_PORT}/`,
			`http://[::1]:${TEST_PORT}/`,
			`http://user@127.0.0.1:${TEST_PORT}/`,
			`http://127.0.0.1:${TEST_PORT}@evil.example/`,
			`http://127.0.0.1:${TEST_PORT}.evil.example/`
		]) {
			for (const type of ALLOWED_TYPES) {
				expect(policy.allowRequest(url, type), `${type} ${url}`).toBe(false);
			}
		}
	});

	it('a test origin replaces Amazon', () => {
		const { session, policy } = installed({ testOrigin: TEST_ORIGIN });
		const amazon = [...PAGE_HOSTS, ...STATIC_HOSTS].map((host) => `https://${host}/a/b.js`);
		for (const type of ALL_TYPES) {
			for (const url of [...amazon, PRODUCT]) {
				expect(session.cancelled(url, type), `${type} ${url}`).toBe(true);
				expect(policy.allowRequest(url, type), `${type} ${url}`).toBe(false);
			}
		}
	});

	it('refuses a test origin that is not exactly http://127.0.0.1:<port>, without echoing it', () => {
		const messages = new Set<string>();
		for (const origin of [
			'',
			'https://127.0.0.1:41999',
			'http://localhost:41999',
			'http://127.0.0.1',
			'http://127.0.0.1:80',
			'http://127.0.0.1:0',
			'http://127.0.0.1:041999',
			'http://127.0.0.1:41999/',
			'http://127.0.0.1:41999/dp',
			'http://user@127.0.0.1:41999',
			'http://10.0.0.1:41999',
			'http://[::1]:41999',
			'http://127.0.0.2:41999',
			'https://www.amazon.co.uk',
			'not a url'
		]) {
			let message = '';
			try {
				createBrowserPolicy({ testOrigin: origin });
			} catch (error) {
				message = (error as Error).message;
			}
			expect(message, origin).toMatch(/test origin/);
			expect(message, origin).not.toContain('41999');
			expect(message, origin).not.toContain('amazon');
			messages.add(message);
		}
		// One fixed message for every refused value, so none of them can be in it.
		expect(messages.size).toBe(1);
	});

	it('without a test origin, none is assumed', () => {
		for (const options of [undefined, {}, { testOrigin: undefined }]) {
			const policy = createBrowserPolicy(options);
			expect(policy.allowRequest(`${TEST_ORIGIN}/`, 'mainFrame')).toBe(false);
			expect(policy.allowRequest(PRODUCT, 'mainFrame')).toBe(true);
		}
	});
});

describe('browser policy: permissions, downloads, pop-ups', () => {
	const permissions = [
		'camera',
		'microphone',
		'media',
		'geolocation',
		'notifications',
		'clipboard-read',
		'clipboard-sanitized-write',
		'midi',
		'midiSysex',
		'openExternal',
		'fullscreen',
		'pointerLock',
		'hid',
		'serial',
		'usb',
		'display-capture',
		'storage-access',
		'persistent-storage',
		'unknown',
		'some-future-permission'
	];

	it('every permission refused', () => {
		const { session } = installed({ testOrigin: TEST_ORIGIN });
		if (!session.permissionRequest || !session.permissionCheck || !session.devicePermission) {
			throw new Error('a permission handler is missing');
		}
		for (const permission of permissions) {
			const callback = vi.fn();
			session.permissionRequest({}, permission, callback);
			expect(callback, permission).toHaveBeenCalledTimes(1);
			expect(callback, permission).toHaveBeenCalledWith(false);
			expect(session.permissionCheck({}, permission), permission).toBe(false);
			expect(session.permissionCheck(null, permission), permission).toBe(false);
		}
		expect(session.devicePermission({ deviceType: 'usb', origin: TEST_ORIGIN })).toBe(false);
	});

	it('downloads are cancelled', () => {
		const { session } = installed();
		expect(session.downloadListeners).toHaveLength(1);
		expect(session.download().prevented).toBe(true);
	});

	it('pop-ups are denied, whatever the target', () => {
		const { contents } = installed({ testOrigin: TEST_ORIGIN });
		for (const url of [PRODUCT, `${TEST_ORIGIN}/`, 'https://evil.example/', 'about:blank', '']) {
			expect(contents.open(url), url).toStrictEqual({ action: 'deny' });
		}
	});
});

const IMAGE = 'https://images-eu.ssl-images-amazon.com/captcha/abcd/Captcha_efgh.jpg?x=1';
const SOLVE_ID = 77;
const PUZZLE = 'https://puzzle.example/captcha/part';
const PUZZLE_TYPES = ['subFrame', 'script', 'xhr', 'stylesheet', 'image', 'font', 'media'];

/** The installed policy with a trusted solve window beside the hidden one. */
function withSolveWindow(options?: BrowserPolicyOptions) {
	const base = installed(options);
	const solve = new FakeContents(SOLVE_ID);
	base.policy.trustWindow(solve);
	return { ...base, solve };
}

describe('browser policy: image grants', () => {
	it('no image without a grant', () => {
		const { session } = installed();
		for (const type of ['image', 'media', 'font', 'other', 'subFrame', 'mainFrame']) {
			expect(session.cancelled(IMAGE, type), type).toBe(true);
		}
	});

	it('one image exactly: one request, whatever its type', () => {
		for (const type of ALL_TYPES.filter((type) => !SUBRESOURCE_TYPES.includes(type))) {
			const { session, policy } = installed();
			expect(policy.grantImage(IMAGE), type).toBeTypeOf('function');
			expect(session.cancelled(IMAGE, type), type).toBe(false);
			expect(session.cancelled(IMAGE, type), `${type}, again`).toBe(true);
		}
	});

	it('one image exactly: no other URL uses or gets the grant', () => {
		const { session, policy } = installed();
		policy.grantImage(IMAGE);
		for (const url of [
			IMAGE.replace('efgh', 'ijkl'),
			IMAGE.replace('x=1', 'x=2'),
			IMAGE.replace('?x=1', ''),
			IMAGE.replace('images-eu', 'images-na'),
			IMAGE.replace('https:', 'http:'),
			IMAGE.replace('.jpg', '.jpg/more'),
			'https://evil.example/captcha/x.jpg'
		]) {
			expect(session.cancelled(url, 'image'), url).toBe(true);
		}
		expect(session.cancelled(IMAGE, 'image')).toBe(false);
	});

	it('one image exactly: the redirect it answers with is refused, back to itself too', () => {
		const { session, policy } = installed();
		policy.grantImage(IMAGE);
		expect(session.cancelled(IMAGE, 'other')).toBe(false);
		expect(session.cancelled('https://evil.example/x.jpg', 'other')).toBe(true);
		expect(session.cancelled(IMAGE, 'other')).toBe(true);
	});

	it('one image exactly: nothing after release, and only its own grant is released', () => {
		const { session, policy } = installed();
		const release = policy.grantImage(IMAGE);
		release?.();
		expect(session.cancelled(IMAGE, 'image')).toBe(true);
		policy.grantImage(IMAGE);
		release?.();
		expect(session.cancelled(IMAGE, 'image')).toBe(false);
	});

	it('a grant ignores the fragment, which no request carries', () => {
		const { session, policy } = installed();
		policy.grantImage(`${IMAGE}#part`);
		expect(session.cancelled(IMAGE, 'image')).toBe(false);
	});

	it('every image host is accepted', () => {
		for (const host of STATIC_HOSTS) {
			expect(amazonPolicy().grantImage(`https://${host}/captcha/a.jpg`), host).not.toBeNull();
		}
	});

	it('grant refused', () => {
		const { session, policy } = installed();
		for (const url of [
			IMAGE.replace('https:', 'http:'),
			IMAGE.replace('.com/', '.com:8443/'),
			IMAGE.replace('https://', 'https://user@'),
			IMAGE.replace('https://', 'https://:pw@'),
			'https://evil.example/captcha/a.jpg',
			'https://m.media-amazon.com.evil.example/captcha/a.jpg',
			'https://www.amazon.co.uk/captcha/a.jpg',
			'https://m.media-amazon.com/images/a.jpg',
			'https://m.media-amazon.com/captcha/../images/a.jpg',
			'https://m.media-amazon.com/captcha',
			`http://127.0.0.1:${APP_PORT}/captcha/a.jpg`,
			'data:image/png;base64,AAAA',
			'',
			'not a url'
		]) {
			expect(policy.grantImage(url), url).toBeNull();
			expect(session.cancelled(url, 'image'), url).toBe(true);
		}
	});
});

describe('browser policy: the solve window', () => {
	it('puzzle parts load', () => {
		const { session, solve } = withSolveWindow();
		for (const type of PUZZLE_TYPES) {
			expect(session.cancelled(PUZZLE, type, SOLVE_ID), type).toBe(false);
			expect(session.cancelled(IMAGE, type, SOLVE_ID), type).toBe(false);
		}
		for (const event of ['will-frame-navigate', 'will-redirect']) {
			for (const url of [PUZZLE, 'about:blank', 'about:srcdoc']) {
				expect(solve.navigate(event, url, false).prevented, `${event} ${url}`).toBe(false);
			}
		}
	});

	it('solve window: its page is amazon.co.uk over https only', () => {
		const { session, solve } = withSolveWindow();
		for (const [url, why] of [...OFF_PAGE_URLS, [PUZZLE, 'the puzzle site']]) {
			expect(session.cancelled(url, 'mainFrame', SOLVE_ID), `${why}: ${url}`).toBe(true);
			// A sub-frame navigating the top window is a main-frame navigation too.
			for (const event of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
				expect(solve.navigate(event, url).prevented, `${event} ${why}: ${url}`).toBe(true);
			}
		}
		expect(session.cancelled(PRODUCT, 'mainFrame', SOLVE_ID)).toBe(false);
		expect(solve.navigate('will-navigate', PRODUCT).prevented).toBe(false);
	});

	it('solve window: no part from loopback, an IP, another port or scheme', () => {
		const { session, solve } = withSolveWindow();
		for (const url of [
			'http://puzzle.example/',
			'https://puzzle.example:8443/',
			'https://user@puzzle.example/',
			'https://:pw@puzzle.example/',
			'wss://puzzle.example/',
			'file:///etc/passwd',
			'data:text/html,hi',
			LOAD_FAILED_PAGE,
			'https://localhost/',
			'https://localhost./',
			'https://localhost../',
			'https://app.localhost../',
			'https://127.0.0.1../',
			'https://LOCALHOST/',
			'https://app.localhost/',
			'https://app.localhost./',
			`http://localhost:${APP_PORT}/`,
			`http://127.0.0.1:${APP_PORT}/`,
			'https://127.0.0.1/',
			'https://127.0.0.1./',
			'https://127.1/',
			'https://2130706433/',
			'https://0x7f000001/',
			'https://0.0.0.0/',
			'https://192.168.1.1/',
			'https://203.0.113.7/',
			'https://203.0.113.25/',
			'https://[::1]/',
			'https://[::ffff:127.0.0.1]/',
			'https://[2001:db8::1]/',
			'https://router/',
			'',
			'not a url'
		]) {
			for (const type of ALL_TYPES) {
				if (url === LOAD_FAILED_PAGE && type === 'mainFrame') continue;
				expect(session.cancelled(url, type, SOLVE_ID), `${type} ${url}`).toBe(true);
			}
			for (const event of ['will-redirect', 'will-frame-navigate']) {
				expect(solve.navigate(event, url, false).prevented, `${event} ${url}`).toBe(true);
			}
		}
		// Not vacuous: names that only look like those load.
		for (const host of ['notlocalhost.example', '127.0.0.1.example', '1.2.3.example']) {
			expect(session.cancelled(`https://${host}/`, 'script', SOLVE_ID), host).toBe(false);
		}
	});

	it('solve window: unlisted types, pop-ups, downloads and permissions stay refused', () => {
		const { session, solve } = withSolveWindow();
		const listed = ['mainFrame', ...PUZZLE_TYPES];
		for (const type of ALL_TYPES.filter((type) => !listed.includes(type))) {
			expect(session.cancelled(PRODUCT, type, SOLVE_ID), type).toBe(true);
		}
		expect(solve.open(PRODUCT)).toStrictEqual({ action: 'deny' });
		expect(solve.open(PUZZLE)).toStrictEqual({ action: 'deny' });
		expect(session.download().prevented).toBe(true);
		const callback = vi.fn();
		session.permissionRequest?.(solve, 'geolocation', callback);
		expect(callback).toHaveBeenCalledExactlyOnceWith(false);
		expect(session.permissionCheck?.(solve, 'geolocation')).toBe(false);
	});

	it('the hidden window is unchanged', () => {
		const { session, contents, policy } = withSolveWindow();
		for (const type of PUZZLE_TYPES) {
			expect(session.cancelled(PUZZLE, type, contents.id), type).toBe(true);
		}
		for (const type of ['subFrame', 'image', 'font', 'media']) {
			expect(session.cancelled(PRODUCT, type, contents.id), type).toBe(true);
		}
		expect(contents.navigate('will-frame-navigate', PRODUCT, false).prevented).toBe(true);
		expect(contents.navigate('will-frame-navigate', 'about:blank', false).prevented).toBe(true);
		expect(policy.allowNavigation(PRODUCT, false)).toBe(false);
		expect(session.cancelled(PRODUCT, 'mainFrame', contents.id)).toBe(false);
	});

	it('rights belong to one window', () => {
		const { session, policy } = withSolveWindow();
		for (const id of [undefined, 0, SOLVE_ID + 1]) {
			for (const type of PUZZLE_TYPES) {
				expect(session.cancelled(PUZZLE, type, id), `${type} ${id}`).toBe(true);
				expect(policy.allowRequest(PUZZLE, type, id), `${type} ${id}`).toBe(false);
			}
		}
		expect(policy.allowRequest(PUZZLE, 'script', SOLVE_ID)).toBe(true);
		expect(amazonPolicy().allowRequest(PUZZLE, 'script', SOLVE_ID)).toBe(false);
	});

	it('one fixed page', () => {
		const { session, solve, contents, policy } = withSolveWindow();
		expect(new URL(LOAD_FAILED_PAGE).href).toBe(LOAD_FAILED_PAGE);
		expect(session.cancelled(LOAD_FAILED_PAGE, 'mainFrame', SOLVE_ID)).toBe(false);
		for (const url of [
			`${LOAD_FAILED_PAGE}x`,
			`${LOAD_FAILED_PAGE}#x`,
			LOAD_FAILED_PAGE.slice(0, -1),
			'data:text/html,hi',
			'data:,'
		]) {
			expect(session.cancelled(url, 'mainFrame', SOLVE_ID), url).toBe(true);
			expect(solve.navigate('will-navigate', url).prevented, url).toBe(true);
		}
		for (const id of [undefined, contents.id]) {
			expect(session.cancelled(LOAD_FAILED_PAGE, 'mainFrame', id)).toBe(true);
		}
		expect(contents.navigate('will-navigate', LOAD_FAILED_PAGE).prevented).toBe(true);
		expect(policy.allowNavigation(LOAD_FAILED_PAGE, true)).toBe(false);
	});

	it('the fixed page says what happened and links to nothing', () => {
		const html = decodeURIComponent(LOAD_FAILED_PAGE.slice(LOAD_FAILED_PAGE.indexOf(',') + 1));
		expect(html).toContain("Amazon's page did not load");
		expect(html).toContain('Solve captcha');
		expect(html).not.toMatch(/https?:|<script|<a\b|<img|src=/i);
	});
});

describe('browser policy: a test origin replaces everything', () => {
	it('in both windows, for every type', () => {
		const { session, solve } = withSolveWindow({ testOrigin: TEST_ORIGIN });
		for (const id of [undefined, 1, SOLVE_ID]) {
			for (const type of ALL_TYPES) {
				for (const url of [
					PRODUCT,
					IMAGE,
					PUZZLE,
					`http://127.0.0.1:${APP_PORT}/`,
					`http://localhost:${TEST_PORT}/`,
					`http://user@127.0.0.1:${TEST_PORT}/`
				]) {
					expect(session.cancelled(url, type, id), `${id} ${type} ${url}`).toBe(true);
				}
			}
		}
		for (const type of ['mainFrame', ...PUZZLE_TYPES]) {
			expect(session.cancelled(`${TEST_ORIGIN}/x`, type, SOLVE_ID), type).toBe(false);
		}
		// Not a network load, so the fixed page still shows.
		expect(session.cancelled(LOAD_FAILED_PAGE, 'mainFrame', SOLVE_ID)).toBe(false);
		expect(solve.navigate('will-navigate', `${TEST_ORIGIN}/x`).prevented).toBe(false);
		expect(solve.navigate('will-navigate', PRODUCT).prevented).toBe(true);
		expect(solve.navigate('will-frame-navigate', PUZZLE, false).prevented).toBe(true);
	});

	it('for image grants', () => {
		const { session, policy } = installed({ testOrigin: TEST_ORIGIN });
		for (const url of [IMAGE, `http://127.0.0.1:${APP_PORT}/captcha/a.jpg`, PUZZLE]) {
			expect(policy.grantImage(url), url).toBeNull();
			expect(session.cancelled(url, 'image'), url).toBe(true);
		}
		expect(policy.grantImage(`${TEST_ORIGIN}/captcha/a.jpg`)).not.toBeNull();
		expect(session.cancelled(`${TEST_ORIGIN}/captcha/a.jpg`, 'image')).toBe(false);
		expect(session.cancelled(`${TEST_ORIGIN}/captcha/a.jpg`, 'image')).toBe(true);
	});
});

describe('browser policy: decisions', () => {
	it('every decision is reported', () => {
		const decisions: [string, string, boolean][] = [];
		const { session } = installed({
			testOrigin: TEST_ORIGIN,
			onDecision: (url, resourceType, allowed) => decisions.push([url, resourceType, allowed])
		});
		const cases: [string, string][] = [
			[`${TEST_ORIGIN}/dp/B000000000`, 'mainFrame'],
			['https://m.media-amazon.com/a.js', 'script'],
			[PRODUCT, 'mainFrame'],
			[`${TEST_ORIGIN}/a.css`, 'stylesheet'],
			[`${TEST_ORIGIN}/a.png`, 'image'],
			['https://evil.example/', 'xhr']
		];
		const cancels = cases.map(([url, type]) => session.cancelled(url, type));
		expect(cancels).toEqual([false, true, true, false, true, true]);
		expect(decisions).toEqual(
			cases.map(([url, type], i) => [url, type, !cancels[i]] as [string, string, boolean])
		);
	});

	it('a throwing hook neither changes nor withholds the decision', () => {
		const { session } = installed({
			onDecision: () => {
				throw new Error('recorder broke');
			}
		});
		expect(session.cancelled('https://evil.example/', 'mainFrame')).toBe(true);
		expect(session.cancelled(PRODUCT, 'mainFrame')).toBe(false);
	});

	it('without a hook, requests are still decided', () => {
		const { session } = installed();
		expect(session.cancelled('https://evil.example/', 'mainFrame')).toBe(true);
		expect(session.cancelled(PRODUCT, 'mainFrame')).toBe(false);
	});
});

describe('browser policy: module', () => {
	it('has no imports, so it never pulls electron or anything else into the bundle', async () => {
		const { readFileSync } = await import('node:fs');
		const source = readFileSync(new URL('./browser-policy.ts', import.meta.url), 'utf8');
		expect(source).not.toMatch(/^\s*import\b/m);
		expect(source).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
	});
});
