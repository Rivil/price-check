// The fallback browser (spec c-3, c-4, c-8, decision browser_cookies): one hidden
// window in main that loads a walled check's product page and hands back its HTML,
// published to the server as the BrowserBridge (browser-bridge.ts). It also reads
// captcha images for the server (09-captcha-solving c-1).
//
// - Never on screen, never focused, never heard (c-3): constructed with show and
//   focusable false and kept off the taskbar, muted before its first load, and
//   nothing here ever calls show, showInactive, focus, moveTop or anything else that
//   would raise it. Destroying it never quits the app: lifecycle's
//   'window-all-closed' listener does nothing.
// - Its own on-disk cookie store (c-4, browser_cookies): the persistent partition
//   persist:shop-browser, never the app's default session, so a page never sees the
//   app's session cookie and a cleared wall stays cleared after a restart.
//   shop-session.ts makes it, once, with the browser policy (browser-policy.ts) and a
//   plain Chrome user agent on it; the policy also goes on every page this module
//   creates, before the page's first load.
// - Made only when needed: neither the partition nor the window exists until the
//   first load, so a launch with no wall leaves no partition and the app window is
//   the first window e2e sees.
// - One page at a time: the lane (withBrowser) serialises checks, so a second load
//   while one is in flight is a bug and rejects without navigating. A load the caller
//   has aborted is not in flight for this purpose: the next load waits for it to end,
//   at most ABORT_GRACE_MS, so two pages never load at once. Reading a captcha image
//   counts as a load here.
// - Abort really stops (c-3, t-10's review): webContents.stop(), and if the load
//   (or the read after it) has not ended ABORT_GRACE_MS later, the window is
//   destroyed. The client's slot moves on at its timeout whatever the task does, so
//   an unstopped load would overlap the next turn.
// - The page's HTML is read, size-checked, by shop-session.ts: over MAX_PAGE_BYTES it
//   is refused 'too_large' and never copied into main (c-6).
// - The final URL is checked against the policy too ('off_site'); the policy has
//   already refused each redirect hop on its own.
// - A page that crashes or hangs is refused 'crashed', destroyed, and replaced on the
//   next load. shutdown() (quit or update, c-8) refuses the load or image read
//   in flight and every later one 'stopped', and destroys the window.
//
// Runs in the Electron main bundle: Electron types via `import type` only; main.ts
// passes the real BrowserWindow and session.fromPartition.
import type { BrowserWindowConstructorOptions } from 'electron';
import type {
	BrowserBridge,
	BrowserLoadOptions,
	BrowserPage,
	BrowserRefusal
} from '#lib/server/browser-bridge.ts';
import type { PolicyNavigationEvent, PolicyWebContents } from './browser-policy.ts';
import {
	SHOP_PARTITION,
	createCaptchaReader,
	createShopSession,
	readPage,
	type CaptchaReader,
	type CaptchaReaderDeps,
	type GetShopSession,
	type ReadableContents,
	type ShopSession,
	type ShopSessionDeps
} from './shop-session.ts';

export { SHOP_ACCEPT_LANGUAGES, SHOP_PARTITION, shopUserAgent } from './shop-session.ts';

/** How long an aborted load gets to end after stop() before its window is destroyed. */
export const ABORT_GRACE_MS = 2_000;

/** The slice of Electron's Session the shop partition needs. */
export type FetcherSession = ShopSession;

/** The slice of Electron's WebContents this module uses, the policy's included. */
export type FetcherWebContents = PolicyWebContents &
	ReadableContents & {
		setAudioMuted(muted: boolean): void;
		loadURL(url: string, options?: { httpReferrer?: string }): Promise<void>;
		stop(): void;
		getURL(): string;
		isDestroyed(): boolean;
		on(
			event: 'did-navigate',
			listener: (event: unknown, url: string, httpResponseCode: number) => void
		): unknown;
		on(event: 'render-process-gone' | 'unresponsive', listener: () => void): unknown;
	};

/** The slice of Electron's BrowserWindow this module uses: nothing that shows it. */
export type FetcherWindow = {
	readonly webContents: FetcherWebContents;
	destroy(): void;
	isDestroyed(): boolean;
};

export type BrowserFetcherDeps = ShopSessionDeps & {
	BrowserWindow: new (options: BrowserWindowConstructorOptions) => FetcherWindow;
	/** The shop session shared with the solve window. Not given, the fetcher makes its own. */
	shopSession?: GetShopSession;
	/** What reads a captcha image. Not given, the bridge has no readCaptcha. */
	captcha?: Pick<CaptchaReaderDeps, 'nativeImage' | 'solve'>;
};

/** The bridge main publishes, plus the quit hook. */
export type BrowserFetcher = BrowserBridge & {
	/**
	 * Refuses the load or image read in flight and every later one 'stopped'; destroys
	 * the window.
	 */
	shutdown(): void;
};

export function fetcherWindowOptions(): BrowserWindowConstructorOptions {
	return {
		// A desktop-sized viewport, so the page lays out as it would for a person.
		width: 1280,
		height: 800,
		show: false,
		focusable: false,
		skipTaskbar: true,
		paintWhenInitiallyHidden: false,
		webPreferences: {
			// The same Session fromPartition(SHOP_PARTITION) returns, policy and all.
			partition: SHOP_PARTITION,
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			nodeIntegrationInSubFrames: false,
			nodeIntegrationInWorker: false,
			webviewTag: false,
			// Hidden windows are throttled by default, which would stall the page.
			backgroundThrottling: false,
			spellcheck: false
		}
	};
}

const refusal = (refused: BrowserRefusal): BrowserPage => ({ refused });

/** One load, from loadURL until it has really ended. */
type Turn = {
	readonly window: FetcherWindow;
	/** The caller gave up: the page is being stopped and the result will be 'stopped'. */
	aborted: boolean;
	/** The policy refused a main-frame redirect hop of this load. */
	offSite: boolean;
	/** The last main-frame did-navigate's HTTP status during this load. */
	status: number | null;
	/** Resolves once the load has ended and the next one may start. */
	readonly ended: Promise<void>;
	/** Ends the turn with a page, a refusal or an error. Only the first call counts. */
	settle(outcome: BrowserPage | Error): void;
};

export function createBrowserFetcher(deps: BrowserFetcherDeps): BrowserFetcher {
	const { policy, captcha } = deps;
	const shopSession = deps.shopSession ?? createShopSession(deps);
	const quit = new AbortController();
	let window: FetcherWindow | null = null;
	let turn: Turn | null = null;
	/** The image read in flight: it has ended once `ended` settles. */
	let reading: { signal: AbortSignal; ended: Promise<unknown> } | null = null;

	/**
	 * What the next load or image read must wait for, or null when it may start. Throws
	 * while one that nobody aborted is in flight.
	 */
	const ahead = (): Promise<unknown> | null => {
		const busy = turn ?? reading;
		if (busy === null) return null;
		if (!('signal' in busy ? busy.signal.aborted : busy.aborted)) {
			throw new Error('browser fetcher: one page at a time (the browser lane is held)');
		}
		return busy.ended;
	};

	const discard = (target: FetcherWindow): void => {
		if (window === target) window = null;
		if (!target.isDestroyed()) target.destroy();
	};

	/** The live window, made (with the partition, the first time) when there is none. */
	const liveWindow = (): FetcherWindow => {
		if (window !== null && !window.isDestroyed() && !window.webContents.isDestroyed()) {
			return window;
		}
		if (window !== null) discard(window);
		shopSession();

		const created = new deps.BrowserWindow(fetcherWindowOptions());
		const contents = created.webContents;
		contents.setAudioMuted(true);
		policy.installContents(contents);

		const ownTurn = (): Turn | null => (turn !== null && turn.window === created ? turn : null);
		const crashed = (): void => {
			ownTurn()?.settle(refusal('crashed'));
			discard(created);
		};
		contents.on('render-process-gone', crashed);
		contents.on('unresponsive', crashed);
		contents.on('did-navigate', (_event, _url, httpResponseCode) => {
			const current = ownTurn();
			if (current !== null) current.status = httpResponseCode;
		});
		// The policy prevents the hop itself; this only remembers why the load failed.
		contents.on('will-redirect', (event: PolicyNavigationEvent) => {
			const current = ownTurn();
			if (current !== null && event.isMainFrame && !policy.allowNavigation(event.url, true)) {
				current.offSite = true;
			}
		});

		window = created;
		return created;
	};

	/** After loadURL resolved: the final URL, the status, then the size-checked read. */
	const read = async (current: Turn): Promise<BrowserPage | Error> => {
		const contents = current.window.webContents;
		const url = contents.getURL();
		if (!policy.allowNavigation(url, true)) return refusal('off_site');
		if (current.status === null) {
			return new Error('browser fetcher: the page gave no main-frame response');
		}
		const status = current.status;
		const page = await readPage(contents);
		return 'tooLarge' in page ? refusal('too_large') : { url, status, html: page.html };
	};

	const start = (
		target: FetcherWindow,
		url: string,
		{ referer, signal }: BrowserLoadOptions
	): Promise<BrowserPage> => {
		const contents = target.webContents;
		let endTurn!: () => void;
		let resolvePage!: (page: BrowserPage) => void;
		let rejectPage!: (error: Error) => void;
		const page = new Promise<BrowserPage>((resolve, reject) => {
			resolvePage = resolve;
			rejectPage = reject;
		});
		let grace: ReturnType<typeof setTimeout> | undefined;

		const onAbort = (): void => {
			if (turn !== current) return;
			current.aborted = true;
			grace = setTimeout(() => {
				// Settled first: destroying may report the page gone at once, and that
				// would otherwise end this turn as 'crashed'.
				current.settle(refusal('stopped'));
				discard(target);
			}, ABORT_GRACE_MS);
			if (!contents.isDestroyed()) contents.stop();
		};

		const current: Turn = {
			window: target,
			aborted: false,
			offSite: false,
			status: null,
			ended: new Promise<void>((resolve) => {
				endTurn = resolve;
			}),
			settle(outcome) {
				if (turn !== current) return;
				turn = null;
				clearTimeout(grace);
				signal.removeEventListener('abort', onAbort);
				endTurn();
				if (outcome instanceof Error) rejectPage(outcome);
				else resolvePage(outcome);
			}
		};

		turn = current;
		signal.addEventListener('abort', onAbort, { once: true });
		contents
			.loadURL(url, referer === undefined ? undefined : { httpReferrer: referer })
			.then(
				async () => (current.aborted ? refusal('stopped') : read(current)),
				(): BrowserPage | Error => {
					// Electron's message names the URL and the net error, and is never
					// passed on: the caller only needs to know the load failed or why it
					// was refused.
					if (current.aborted) return refusal('stopped');
					if (current.offSite) return refusal('off_site');
					return new Error('browser fetcher: the page did not load');
				}
			)
			.then(
				(outcome) => current.settle(current.aborted ? refusal('stopped') : outcome),
				(): void => {
					// The read failed (the page went away or the script threw); its message
					// is the renderer's and is not passed on. A turn already ended by a
					// crash, an abort or shutdown ignores this.
					current.settle(
						current.aborted
							? refusal('stopped')
							: new Error('browser fetcher: reading the page failed')
					);
				}
			);
		return page;
	};

	/** The reader, taking its place in the one-page-at-a-time order and ended by quitting. */
	const inTurn =
		(read: CaptchaReader): CaptchaReader =>
		async (url, options) => {
			// As in load: checked before any await.
			for (let wait = ahead(); wait !== null; wait = ahead()) await wait;
			const signal = AbortSignal.any([options.signal, quit.signal]);
			const ended = read(url, { ...options, signal }).finally(() => {
				reading = null;
			});
			reading = { signal, ended };
			return ended;
		};

	return {
		async load(url, options) {
			// Checked before any await, so a second caller is refused at once.
			for (let wait = ahead(); wait !== null; wait = ahead()) await wait;
			if (quit.signal.aborted || options.signal.aborted) return refusal('stopped');
			if (!policy.allowNavigation(url, true)) return refusal('off_site');
			return start(liveWindow(), url, options);
		},

		...(captcha === undefined
			? {}
			: { readCaptcha: inTurn(createCaptchaReader({ ...captcha, shopSession, policy })) }),

		shutdown() {
			quit.abort();
			const current = turn;
			if (current !== null) {
				// Settled before the destroy, as in the abort grace: a page reported gone
				// while its window is destroyed must not turn this into 'crashed'.
				current.settle(refusal('stopped'));
				discard(current.window);
			}
			if (window !== null) discard(window);
		}
	};
}
