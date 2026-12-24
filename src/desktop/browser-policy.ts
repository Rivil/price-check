// The session policy of the two windows that show Amazon pages (08-browser-fallback c-3,
// c-4, c-6; 09-captcha-solving c-1, c-3, c-8).
//
// The hidden browser, which retries walled checks, may load amazon.co.uk pages over
// https and the scripts, stylesheets and xhr/fetch those pages need, and nothing else.
// Two openings, and no more:
// - grantImage lets exactly one request for exactly one captcha image through, until it
//   is released, so that main can read it.
// - trustWindow marks the solve window, where the user answers a captcha. Its page is
//   still amazon.co.uk over https only, but a puzzle on that page may be served by
//   another company, so what the page loads, sub-frames and images included, may come
//   from any https site. The rights belong to that one webContents: a request that
//   names no window, or another one, gets the hidden browser's rules.
//
// Everything is an allow-list, so anything this module does not name is refused: an
// unlisted resource type, scheme, host, port or permission, a URL that will not parse.
// In particular:
// - Hosts are compared exactly against the parsed URL's hostname, never by substring
//   or suffix on the raw string, so look-alikes (amazon.co.uk.evil.example,
//   evilamazon.co.uk), userinfo tricks (https://www.amazon.co.uk@evil.example/),
//   trailing dots, IDN and punycode hosts and IP literals never match.
// - In the hidden browser, sub-frames, images, media and fonts are refused: the page's
//   HTML is all a check reads, and no media means no sound.
// - Loopback, localhost, IP literals and file: never match in either window, so a page
//   cannot reach the app's own server on 127.0.0.1; the app's cookies live in another
//   session anyway.
// - Every redirect hop is a new onBeforeRequest, so each hop is decided on its own
//   URL, not only the first.
// - Pop-ups, downloads and every permission request are refused, in both windows.
//
// A test origin (from browser-seam, unpackaged e2e only) REPLACES the Amazon hosts
// and the solve window's any-https rule, for every resource type and for grantImage:
// with one, the exact http://127.0.0.1:<port> origin is the only thing that loads over
// the network, in either window, so no e2e request can leave the machine (r-01). It
// never adds to the Amazon list.
//
// Pure, with no imports: the decisions take plain values (URL, resource type,
// permission name), and the installers take structural slices of Electron's Session
// and WebContents, so all of it runs under vitest. The fetcher installs it on its own
// partition, never on defaultSession.

/** The only hosts a page (main frame) may come from: https, default port. */
export const PAGE_HOSTS: readonly string[] = Object.freeze(['www.amazon.co.uk', 'amazon.co.uk']);

/** Amazon's asset hosts: scripts, stylesheets and a granted captcha image, never a page. */
export const STATIC_HOSTS: readonly string[] = Object.freeze([
	'm.media-amazon.com',
	'images-eu.ssl-images-amazon.com',
	'images-na.ssl-images-amazon.com'
]);

const PAGE_HOST_SET: ReadonlySet<string> = new Set(PAGE_HOSTS);
const SUBRESOURCE_HOST_SET: ReadonlySet<string> = new Set([...PAGE_HOSTS, ...STATIC_HOSTS]);

/** The subresource types a page may load; every other type is refused. */
const SUBRESOURCE_TYPES: ReadonlySet<string> = new Set(['script', 'xhr', 'stylesheet']);
const MAIN_FRAME = 'mainFrame';

/** The subresource types the solve window's page may load, from any https site. */
const SOLVE_TYPES: ReadonlySet<string> = new Set([
	...SUBRESOURCE_TYPES,
	'subFrame',
	'image',
	'font',
	'media'
]);

/** Where Amazon's captcha images live on STATIC_HOSTS. */
const CAPTCHA_PATH = '/captcha/';

/**
 * What the solve window shows when Amazon's page would not load: fixed text, with no
 * URL and no error in it. The only data: page either window may show, and only the
 * solve window may.
 */
export const LOAD_FAILED_PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(
	`<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><title>Solve captcha</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:3rem auto;max-width:26rem;padding:0 1rem;color:#1a1a1a;background:#fff}</style>
</head><body><h1>Amazon's page did not load</h1>
<p>Check your internet connection, then choose Solve captcha again. This window closes by itself.</p>
</body></html>`
)}`;

/** What the onBeforeRequest callback is answered with. */
export type RequestCallbackResponse = { cancel: boolean };

/** The slice of a will-navigate / will-redirect / will-frame-navigate event read here. */
export type PolicyNavigationEvent = { url: string; isMainFrame: boolean; preventDefault(): void };

/** The slice of Electron's Session the policy installs on. */
export type PolicySession = {
	webRequest: {
		onBeforeRequest(
			listener: (
				details: { url: string; resourceType: string; webContentsId?: number },
				callback: (response: RequestCallbackResponse) => void
			) => void
		): void;
	};
	setPermissionRequestHandler(
		handler: (
			webContents: unknown,
			permission: string,
			callback: (granted: boolean) => void
		) => void
	): void;
	setPermissionCheckHandler(handler: (webContents: unknown, permission: string) => boolean): void;
	setDevicePermissionHandler(handler: (details: unknown) => boolean): void;
	on(event: 'will-download', listener: (event: { preventDefault(): void }) => void): unknown;
};

/** The slice of Electron's WebContents the policy installs on. */
export type PolicyWebContents = {
	setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
	on(
		event: 'will-navigate' | 'will-redirect' | 'will-frame-navigate',
		listener: (event: PolicyNavigationEvent) => void
	): unknown;
};

/** The solve window's webContents: the same slice, and the id its requests carry. */
export type TrustedWebContents = PolicyWebContents & { readonly id: number };

export type BrowserPolicyOptions = {
	/** Exactly http://127.0.0.1:<port>: replaces every other allowance when given. */
	testOrigin?: string;
	/** Called for every request onBeforeRequest sees, cancelled ones included. */
	onDecision?: (url: string, resourceType: string, allowed: boolean) => void;
};

export type BrowserPolicy = {
	/**
	 * Whether a request of this Electron resource type to this URL may load, under the
	 * solve window's rules when webContentsId is a trusted window's, else the hidden
	 * browser's. Image grants are not counted: they are used up by real requests only.
	 */
	allowRequest(url: string, resourceType: string, webContentsId?: number): boolean;
	/** Whether the hidden browser may navigate: main frame only, to an allowed page. */
	allowNavigation(url: string, isMainFrame: boolean): boolean;
	/**
	 * Lets one request for exactly this captcha image through, whatever resource type
	 * Electron gives it. Returns the function that releases it, or null for a URL that is
	 * not a captcha image's.
	 */
	grantImage(url: string): (() => void) | null;
	/**
	 * Marks the solve window and installs its pop-up refusal and navigation checks, in
	 * place of installContents. Call it before the window loads anything.
	 */
	trustWindow(webContents: TrustedWebContents): void;
	/** Request filter, permission handlers and download refusal, on the partition. */
	installSession(session: PolicySession): void;
	/** Pop-up refusal and navigation checks, on each hidden window's webContents. */
	installContents(webContents: PolicyWebContents): void;
};

function parseUrl(url: string): URL | null {
	try {
		return new URL(url);
	} catch {
		// An unparseable URL has no host to match, so it is refused: null means no.
		return null;
	}
}

/**
 * The test origin as a URL, or a throw: only exactly http://127.0.0.1:<port>, with a
 * port of 1-65535 written as the URL serialises it, is accepted. The message never
 * repeats the value.
 */
function parseTestOrigin(origin: string): URL {
	const parsed = parseUrl(origin);
	if (
		parsed === null ||
		parsed.protocol !== 'http:' ||
		parsed.hostname !== '127.0.0.1' ||
		parsed.port === '' ||
		parsed.port === '0' ||
		parsed.origin !== origin
	) {
		throw new Error('browser policy: the test origin must be exactly http://127.0.0.1:<port>');
	}
	return parsed;
}

/** No userinfo: Amazon never needs it and it only serves to disguise a host. */
function hasUserinfo(url: URL): boolean {
	return url.username !== '' || url.password !== '';
}

function isAllowedType(resourceType: string): boolean {
	return resourceType === MAIN_FRAME || SUBRESOURCE_TYPES.has(resourceType);
}

/** https on the default port. The caller has refused userinfo. */
function isPlainHttps(url: URL): boolean {
	return url.protocol === 'https:' && url.port === '';
}

/**
 * The Amazon rule, for a type isAllowedType has passed: https, default port, and the
 * host exactly on the list for a page or for a subresource.
 */
function allowAmazon(url: URL, resourceType: string): boolean {
	const hosts = resourceType === MAIN_FRAME ? PAGE_HOST_SET : SUBRESOURCE_HOST_SET;
	return isPlainHttps(url) && hosts.has(url.hostname);
}

/**
 * Whether the host can be a public site's: a dotted name that is neither localhost nor
 * an IP literal. The URL parser has already turned every way of writing an IPv4 address
 * (decimal, hex, short) into four dotted numbers, and an IPv6 one has brackets.
 */
function isPublicName(hostname: string): boolean {
	const name = hostname.replace(/\.+$/, '');
	if (!name.includes('.') || name.startsWith('[')) return false;
	return !name.endsWith('.localhost') && !/^\d+\.\d+\.\d+\.\d+$/.test(name);
}

function isCaptchaImage(url: URL): boolean {
	return (
		isPlainHttps(url) &&
		STATIC_HOSTS.includes(url.hostname) &&
		url.pathname.startsWith(CAPTCHA_PATH)
	);
}

export function createBrowserPolicy(options: BrowserPolicyOptions = {}): BrowserPolicy {
	const testOrigin = options.testOrigin === undefined ? null : parseTestOrigin(options.testOrigin);
	const { onDecision } = options;
	/** The solve windows' webContents ids. Electron never gives an id out twice. */
	const trusted = new Set<number>();
	/** The images granted and not yet requested or released. */
	const grants = new Set<{ href: string }>();

	/** A URL that parses and has no userinfo, or null. */
	const cleanUrl = (url: string): URL | null => {
		const parsed = parseUrl(url);
		return parsed === null || hasUserinfo(parsed) ? null : parsed;
	};

	const allowHidden = (url: string, resourceType: string): boolean => {
		if (!isAllowedType(resourceType)) return false;
		const parsed = cleanUrl(url);
		if (parsed === null) return false;
		// The test origin replaces Amazon: with one, nothing else is ever allowed.
		if (testOrigin !== null) return parsed.origin === testOrigin.origin;
		return allowAmazon(parsed, resourceType);
	};

	const allowSolve = (url: string, resourceType: string): boolean => {
		// Its main frame follows the hidden browser's rule, plus the one fixed page.
		if (resourceType === MAIN_FRAME) {
			return url === LOAD_FAILED_PAGE || allowHidden(url, resourceType);
		}
		if (!SOLVE_TYPES.has(resourceType)) return false;
		const parsed = cleanUrl(url);
		if (parsed === null) return false;
		if (testOrigin !== null) return parsed.origin === testOrigin.origin;
		return isPlainHttps(parsed) && isPublicName(parsed.hostname);
	};

	const allowRequest = (url: string, resourceType: string, webContentsId?: number): boolean =>
		webContentsId !== undefined && trusted.has(webContentsId)
			? allowSolve(url, resourceType)
			: allowHidden(url, resourceType);

	const allowNavigation = (url: string, isMainFrame: boolean): boolean =>
		isMainFrame === true && allowHidden(url, MAIN_FRAME);

	const allowSolveNavigation = (url: string, isMainFrame: boolean): boolean => {
		if (isMainFrame) return allowSolve(url, MAIN_FRAME);
		// Puzzle scripts build frames in place. These two request nothing.
		if (url === 'about:blank' || url === 'about:srcdoc') return true;
		return allowSolve(url, 'subFrame');
	};

	/** Uses up the grant for this URL, if there is one. */
	const takeGrant = (url: string): boolean => {
		for (const grant of grants) {
			if (grant.href === url) return grants.delete(grant);
		}
		return false;
	};

	const report = (url: string, resourceType: string, allowed: boolean): void => {
		if (onDecision === undefined) return;
		try {
			onDecision(url, resourceType, allowed);
		} catch {
			// The hook is the e2e request recorder. The request has already been
			// answered, so a broken recorder must neither change nor hold up the
			// decision; the e2e check reading the record fails on its own gaps.
		}
	};

	const install = (
		webContents: PolicyWebContents,
		allow: (url: string, isMainFrame: boolean) => boolean
	): void => {
		webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
		const check = (event: PolicyNavigationEvent): void => {
			if (!allow(event.url, event.isMainFrame)) event.preventDefault();
		};
		webContents.on('will-navigate', check);
		webContents.on('will-redirect', check);
		webContents.on('will-frame-navigate', check);
	};

	return {
		allowRequest,
		allowNavigation,

		grantImage(url) {
			const parsed = cleanUrl(url);
			if (parsed === null) return null;
			const allowed =
				testOrigin === null ? isCaptchaImage(parsed) : parsed.origin === testOrigin.origin;
			if (!allowed) return null;
			// A request never carries the fragment.
			parsed.hash = '';
			const grant = { href: parsed.href };
			grants.add(grant);
			return () => {
				grants.delete(grant);
			};
		},

		trustWindow(webContents) {
			trusted.add(webContents.id);
			install(webContents, allowSolveNavigation);
		},

		installSession(session) {
			session.webRequest.onBeforeRequest(({ url, resourceType, webContentsId }, callback) => {
				const allowed = takeGrant(url) || allowRequest(url, resourceType, webContentsId);
				callback({ cancel: !allowed });
				report(url, resourceType, allowed);
			});
			session.setPermissionRequestHandler((_webContents, _permission, callback) => {
				callback(false);
			});
			session.setPermissionCheckHandler(() => false);
			session.setDevicePermissionHandler(() => false);
			session.on('will-download', (event) => {
				event.preventDefault();
			});
		},

		installContents(webContents) {
			install(webContents, allowNavigation);
		}
	};
}
