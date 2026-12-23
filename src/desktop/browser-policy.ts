// The fallback browser's session policy (spec c-3, c-4, c-6). The hidden browser that
// retries walled checks may load amazon.co.uk pages over https and the scripts,
// stylesheets and xhr/fetch those pages need, and nothing else.
//
// Everything is an allow-list, so anything this module does not name is refused: an
// unlisted resource type, scheme, host, port or permission, a URL that will not parse,
// a sub-frame. There is no list of bad things to keep up to date. In particular:
// - Hosts are compared exactly against the parsed URL's hostname, never by substring
//   or suffix on the raw string, so look-alikes (amazon.co.uk.evil.example,
//   evilamazon.co.uk), userinfo tricks (https://www.amazon.co.uk@evil.example/),
//   trailing dots, IDN and punycode hosts and IP literals never match.
// - Images, media and fonts are refused everywhere: the page's HTML is all a check
//   reads, and no media means no sound (c-3).
// - Loopback, localhost and file: never match, so a page cannot reach the app's own
//   server on 127.0.0.1 (c-4); the app's cookies live in another session anyway.
// - Every redirect hop is a new onBeforeRequest, so each hop is decided on its own
//   URL, not only the first (c-6).
// - Pop-ups, downloads and every permission request are refused.
//
// A test origin (from browser-seam, unpackaged e2e only) REPLACES the Amazon hosts
// for every resource type: with one, the exact http://127.0.0.1:<port> origin is the
// only thing that loads and every Amazon host is refused, so no e2e request can
// leave the machine (r-01). It never adds to the Amazon list.
//
// Pure, with no imports: the decisions take plain values (URL, resource type,
// permission name), and the installers take structural slices of Electron's Session
// and WebContents, so all of it runs under vitest. The fetcher installs it on its own
// partition, never on defaultSession.

/** The only hosts a page (main frame) may come from: https, default port. */
export const PAGE_HOSTS: readonly string[] = Object.freeze(['www.amazon.co.uk', 'amazon.co.uk']);

/** Amazon's asset hosts: scripts and stylesheets only, never a page. */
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

/** What the onBeforeRequest callback is answered with. */
export type RequestCallbackResponse = { cancel: boolean };

/** The slice of a will-navigate / will-redirect / will-frame-navigate event read here. */
export type PolicyNavigationEvent = { url: string; isMainFrame: boolean; preventDefault(): void };

/** The slice of Electron's Session the policy installs on. */
export type PolicySession = {
	webRequest: {
		onBeforeRequest(
			listener: (
				details: { url: string; resourceType: string },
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

export type BrowserPolicyOptions = {
	/** Exactly http://127.0.0.1:<port>: replaces every Amazon host when given. */
	testOrigin?: string;
	/** Called for every request onBeforeRequest sees, cancelled ones included. */
	onDecision?: (url: string, resourceType: string, allowed: boolean) => void;
};

export type BrowserPolicy = {
	/** Whether a request of this Electron resource type to this URL may load. */
	allowRequest(url: string, resourceType: string): boolean;
	/** Whether a navigation may proceed: main frame only, to an allowed page. */
	allowNavigation(url: string, isMainFrame: boolean): boolean;
	/** Request filter, permission handlers and download refusal, on the partition. */
	installSession(session: PolicySession): void;
	/** Pop-up refusal and navigation checks, on each window's webContents. */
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

/**
 * The Amazon rule, for a type isAllowedType has passed: https, default port, and the
 * host exactly on the list for a page or for a subresource.
 */
function allowAmazon(url: URL, resourceType: string): boolean {
	if (url.protocol !== 'https:' || url.port !== '') return false;
	const hosts = resourceType === MAIN_FRAME ? PAGE_HOST_SET : SUBRESOURCE_HOST_SET;
	return hosts.has(url.hostname);
}

export function createBrowserPolicy(options: BrowserPolicyOptions = {}): BrowserPolicy {
	const testOrigin = options.testOrigin === undefined ? null : parseTestOrigin(options.testOrigin);
	const { onDecision } = options;

	const allowRequest = (url: string, resourceType: string): boolean => {
		if (!isAllowedType(resourceType)) return false;
		const parsed = parseUrl(url);
		if (parsed === null || hasUserinfo(parsed)) return false;
		// The test origin replaces Amazon: with one, nothing else is ever allowed.
		if (testOrigin !== null) return parsed.origin === testOrigin.origin;
		return allowAmazon(parsed, resourceType);
	};

	const allowNavigation = (url: string, isMainFrame: boolean): boolean =>
		isMainFrame === true && allowRequest(url, MAIN_FRAME);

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

	return {
		allowRequest,
		allowNavigation,

		installSession(session) {
			session.webRequest.onBeforeRequest((details, callback) => {
				const allowed = allowRequest(details.url, details.resourceType);
				callback({ cancel: !allowed });
				report(details.url, details.resourceType, allowed);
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
			webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
			const check = (event: PolicyNavigationEvent): void => {
				if (!allowNavigation(event.url, event.isMainFrame)) event.preventDefault();
			};
			webContents.on('will-navigate', check);
			webContents.on('will-redirect', check);
			webContents.on('will-frame-navigate', check);
		}
	};
}
