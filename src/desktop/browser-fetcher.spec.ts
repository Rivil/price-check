import type { app, BrowserWindow, BrowserWindowConstructorOptions, session } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
	BrowserLoadOptions,
	BrowserPage,
	CaptchaReading
} from '#lib/server/browser-bridge.ts';
import { MAX_PAGE_BYTES } from '#lib/server/shops/http-client.ts';
import {
	ABORT_GRACE_MS,
	SHOP_ACCEPT_LANGUAGES,
	SHOP_PARTITION,
	createBrowserFetcher,
	shopUserAgent,
	type BrowserFetcher,
	type BrowserFetcherDeps,
	type FetcherSession,
	type FetcherWindow
} from './browser-fetcher.ts';
import {
	createBrowserPolicy,
	type BrowserPolicy,
	type PolicyNavigationEvent,
	type RequestCallbackResponse
} from './browser-policy.ts';
import { createShopSession, type GetShopSession } from './shop-session.ts';

// Compile-time only (pnpm check): the real Electron BrowserWindow,
// session.fromPartition and app must satisfy the structural deps main.ts passes in.
type RealDeps = {
	BrowserWindow: typeof BrowserWindow;
	fromPartition: typeof session.fromPartition;
	app: typeof app;
};
const realDepsFit = (deps: RealDeps): Omit<BrowserFetcherDeps, 'policy'> => deps;
void realDepsFit;

// Everything here runs on fakes: no Electron, no window, no request (r-01). The policy
// is the real one with a loopback test origin, so its URLs are only ever parsed.
const TEST_ORIGIN = 'http://127.0.0.1:41999';
const PAGE_URL = `${TEST_ORIGIN}/dp/B000TEST01`;
const OFF_SITE = 'http://127.0.0.1:41998/dp/B000TEST01';
/** A realistic Electron default UA, with the fake app's own token in it. */
const DEFAULT_UA =
	'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) price-check-app/0.2.3 Chrome/140.0.7339.41 Electron/45.0.0 Safari/537.36';
const CHROME_UA =
	'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.41 Safari/537.36';
const FAKE_APP = { getName: () => 'price-check-app', getVersion: () => '0.2.3' };
const PAGE_HTML = '<html><head><title>A product</title></head><body>£12.34</body></html>';

// never[]: any listener shape the fetcher registers fits; emit() calls it untyped.
type Listener = (...args: never[]) => void;
type BeforeRequest = (
	details: { url: string; resourceType: string },
	callback: (response: RequestCallbackResponse) => void
) => void;

/** Every call the fetcher makes on the fakes, in order, across sessions and pages. */
let log: string[] = [];

class FakeSession implements FetcherSession {
	readonly registered: string[] = [];
	readonly userAgents: { userAgent: string; acceptLanguages?: string }[] = [];
	beforeRequest: BeforeRequest | null = null;
	userAgent = DEFAULT_UA;
	/** The image requests, each answered by the test through its resolve. */
	readonly fetches: { url: string; resolve(response: Response): void }[] = [];

	readonly webRequest = {
		onBeforeRequest: (listener: BeforeRequest) => {
			this.record('onBeforeRequest');
			this.beforeRequest = listener;
		}
	};

	constructor(readonly name: string) {}

	setPermissionRequestHandler(): void {
		this.record('setPermissionRequestHandler');
	}

	setPermissionCheckHandler(): void {
		this.record('setPermissionCheckHandler');
	}

	setDevicePermissionHandler(): void {
		this.record('setDevicePermissionHandler');
	}

	on(event: string): this {
		this.record(`on:${event}`);
		return this;
	}

	getUserAgent(): string {
		return this.userAgent;
	}

	setUserAgent(userAgent: string, acceptLanguages?: string): void {
		this.record('setUserAgent');
		this.userAgents.push({ userAgent, acceptLanguages });
		this.userAgent = userAgent;
	}

	fetch(url: string): Promise<Response> {
		this.record('fetch');
		return new Promise((resolve) => {
			this.fetches.push({ url, resolve });
		});
	}

	private record(what: string): void {
		this.registered.push(what);
		log.push(`session(${this.name}).${what}`);
	}
}

/** What the fetcher may touch on the window: nothing that shows, raises or focuses it. */
const WINDOW_ALLOWED = new Set(['webContents', 'destroy', 'isDestroyed']);
/** What it may touch on the page: no focus(), no unmuting, nothing else. */
const CONTENTS_ALLOWED = new Set([
	'setWindowOpenHandler',
	'on',
	'setAudioMuted',
	'loadURL',
	'stop',
	'getURL',
	'isDestroyed',
	'executeJavaScriptInIsolatedWorld'
]);

/** Records every property the fetcher reads; methods run bound to the raw fake. */
function recording<T extends object>(target: T, touched: string[]): T {
	return new Proxy(target, {
		get(raw, property) {
			touched.push(String(property));
			const value: unknown = Reflect.get(raw, property, raw);
			return typeof value === 'function' ? value.bind(raw) : value;
		}
	});
}

class FakeContents {
	readonly touched: string[] = [];
	readonly listeners = new Map<string, Listener[]>();
	readonly loads: { url: string; options: unknown }[] = [];
	readonly reads: { worldId: number; result: unknown }[] = [];
	readonly focus = vi.fn();
	url = '';
	html: string | null = PAGE_HTML;
	destroyed = false;
	/** Whether stop() ends the load in flight, as Electron's ERR_ABORTED does. */
	stopEnds = true;
	stops = 0;
	private pending: { resolve(): void; reject(error: Error): void } | null = null;

	constructor(readonly id: number) {}

	private record(what: string): void {
		log.push(`contents#${this.id}.${what}`);
	}

	setWindowOpenHandler(): void {
		this.record('setWindowOpenHandler');
	}

	on(event: string, listener: Listener): this {
		this.record(`on:${event}`);
		this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
		return this;
	}

	setAudioMuted(muted: boolean): void {
		this.record(`setAudioMuted(${muted})`);
	}

	loadURL(url: string, options?: unknown): Promise<void> {
		this.record('loadURL');
		this.loads.push({ url, options });
		return new Promise<void>((resolve, reject) => {
			this.pending = { resolve, reject };
		});
	}

	stop(): void {
		this.record('stop');
		this.stops += 1;
		if (this.stopEnds) this.fail('ERR_ABORTED (-3)');
	}

	getURL(): string {
		return this.url;
	}

	isDestroyed(): boolean {
		return this.destroyed;
	}

	executeJavaScriptInIsolatedWorld(worldId: number, scripts: { code: string }[]): Promise<unknown> {
		this.record('executeJavaScriptInIsolatedWorld');
		const code = scripts.at(-1)?.code ?? '';
		const document = { documentElement: this.html === null ? null : { outerHTML: this.html } };
		// Runs the fetcher's own read script against a stand-in document, so the size
		// check under test is the script's, and `reads` holds exactly what crossed back.
		const result: unknown = new Function('document', `return ${code};`)(document);
		this.reads.push({ worldId, result });
		return Promise.resolve(result);
	}

	// Test drivers.

	emit(event: string, ...args: unknown[]): void {
		for (const listener of this.listeners.get(event) ?? []) {
			(listener as (...values: unknown[]) => void)(...args);
		}
	}

	get loading(): boolean {
		return this.pending !== null;
	}

	/** The main frame commits `url` with `status` (did-navigate), then the load ends. */
	respond(page: { url?: string; status?: number; html?: string; navigate?: boolean } = {}): void {
		const url = page.url ?? PAGE_URL;
		this.url = url;
		if (page.html !== undefined) this.html = page.html;
		if (page.navigate !== false) this.emit('did-navigate', {}, url, page.status ?? 200, 'OK');
		const pending = this.pending;
		this.pending = null;
		pending?.resolve();
	}

	/** The load fails, as loadURL rejects on did-fail-load. */
	fail(code = 'ERR_FAILED (-2)'): void {
		const pending = this.pending;
		this.pending = null;
		pending?.reject(new Error(`${code} loading '${this.loads.at(-1)?.url ?? ''}'`));
	}

	/** A main-frame redirect hop, as Electron emits it before following. */
	redirect(url: string): PolicyNavigationEvent {
		const event = { url, isMainFrame: true, preventDefault: vi.fn() };
		this.emit('will-redirect', event);
		return event;
	}
}

class FakeWindow implements FetcherWindow {
	static instances: FakeWindow[] = [];

	readonly options: BrowserWindowConstructorOptions;
	readonly touched: string[] = [];
	readonly contents: FakeContents;
	readonly webContents: FakeContents;
	destroyed = false;
	// Everything that would put the window on screen or in front, recorded if called.
	readonly show = vi.fn();
	readonly showInactive = vi.fn();
	readonly focus = vi.fn();
	readonly moveTop = vi.fn();
	readonly restore = vi.fn();
	readonly maximize = vi.fn();
	readonly setAlwaysOnTop = vi.fn();
	readonly flashFrame = vi.fn();

	constructor(options: BrowserWindowConstructorOptions) {
		this.options = options;
		FakeWindow.instances.push(this);
		this.contents = new FakeContents(FakeWindow.instances.length);
		this.webContents = recording(this.contents, this.contents.touched);
		log.push(`new BrowserWindow#${FakeWindow.instances.length}`);
		return recording(this, this.touched);
	}

	/** Whether destroy() fires render-process-gone synchronously, as it might. */
	goneOnDestroy = false;

	destroy(): void {
		log.push(`window#${this.contents.id}.destroy`);
		this.destroyed = true;
		this.contents.destroyed = true;
		if (this.goneOnDestroy) {
			this.contents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 0 });
		}
	}

	isDestroyed(): boolean {
		return this.destroyed;
	}
}

type Harness = {
	fetcher: BrowserFetcher;
	policy: BrowserPolicy;
	fromPartition: ReturnType<typeof vi.fn<(partition: string) => FakeSession>>;
	sessions: Map<string, FakeSession>;
	defaultSession: FakeSession;
	installSession: ReturnType<typeof vi.spyOn>;
	installContents: ReturnType<typeof vi.spyOn>;
	/** The shop session given to the fetcher, as main shares it with the solve window. */
	shopSession: GetShopSession;
};

/** A 200 x 70 PNG as far as its header goes; the fake decoder and solver need no more. */
const CAPTCHA_PNG = Buffer.concat([
	Buffer.from('\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR', 'latin1'),
	Buffer.from([0, 0, 0, 200, 0, 0, 0, 70])
]);
const CAPTCHA_URL = `${TEST_ORIGIN}/captcha/one.png`;

const captcha: BrowserFetcherDeps['captcha'] = {
	nativeImage: {
		createFromBuffer: () => ({
			isEmpty: () => false,
			getSize: () => ({ width: 1, height: 1 }),
			toBitmap: () => Buffer.alloc(4)
		})
	},
	solve: () => 'KRJNBY'
};

/** `shared` builds the fetcher as main does with captchas: a shop session given to it. */
function setup({ shared = false } = {}): Harness {
	const policy = createBrowserPolicy({ testOrigin: TEST_ORIGIN });
	const installSession = vi.spyOn(policy, 'installSession');
	const installContents = vi.spyOn(policy, 'installContents');
	const sessions = new Map<string, FakeSession>();
	// Electron's fromPartition('') is the app's own default session.
	const defaultSession = new FakeSession('default');
	const fromPartition = vi.fn((partition: string): FakeSession => {
		log.push(`fromPartition(${partition})`);
		if (partition === '') return defaultSession;
		let found = sessions.get(partition);
		if (found === undefined) {
			found = new FakeSession(partition);
			sessions.set(partition, found);
		}
		return found;
	});
	const shopSession = createShopSession({ fromPartition, app: FAKE_APP, policy });
	const fetcher = createBrowserFetcher({
		BrowserWindow: FakeWindow,
		fromPartition,
		app: FAKE_APP,
		policy,
		...(shared ? { shopSession, captcha } : {})
	});
	return {
		fetcher,
		policy,
		fromPartition,
		sessions,
		defaultSession,
		installSession,
		installContents,
		shopSession
	};
}

/** Asks the fetcher to read the captcha image; the test answers it with answerImage. */
function readCaptcha(h: Harness, controller = new AbortController()): Promise<CaptchaReading> {
	if (h.fetcher.readCaptcha === undefined) throw new Error('the fetcher reads no captcha');
	return h.fetcher.readCaptcha(CAPTCHA_URL, opts(controller));
}

const imageRequests = (h: Harness) => h.sessions.get(SHOP_PARTITION)?.fetches ?? [];

function answerImage(h: Harness): void {
	imageRequests(h).at(-1)?.resolve(new Response(CAPTCHA_PNG));
}

/** Lets the fetcher's promise chains run. */
async function flush(): Promise<void> {
	for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** A load whose outcome can be read without awaiting it. */
function track(promise: Promise<BrowserPage>): {
	promise: Promise<BrowserPage>;
	outcome: { settled: boolean; page?: BrowserPage; error?: unknown };
} {
	const outcome: { settled: boolean; page?: BrowserPage; error?: unknown } = { settled: false };
	promise.then(
		(page) => Object.assign(outcome, { settled: true, page }),
		(error: unknown) => Object.assign(outcome, { settled: true, error })
	);
	return { promise, outcome };
}

function opts(controller = new AbortController(), referer?: string): BrowserLoadOptions {
	return referer === undefined
		? { signal: controller.signal }
		: { signal: controller.signal, referer };
}

const win = (index: number): FakeWindow => {
	const found = FakeWindow.instances[index];
	if (found === undefined) throw new Error(`no window #${index + 1}`);
	return found;
};

/** One load that the fake page answers with a 200 product page. */
async function loadOk(h: Harness, index: number): Promise<BrowserPage> {
	const pending = h.fetcher.load(PAGE_URL, opts());
	await flush();
	win(index).contents.respond();
	return pending;
}

beforeEach(() => {
	log = [];
	FakeWindow.instances = [];
});

afterEach(() => {
	vi.useRealTimers();
});

describe('browser fetcher', () => {
	it('made only when needed', async () => {
		const idle = setup();
		idle.fetcher.shutdown();
		expect(FakeWindow.instances).toHaveLength(0);
		expect(idle.fromPartition).not.toHaveBeenCalled();
		expect(log).toEqual([]);

		const h = setup();
		expect(FakeWindow.instances).toHaveLength(0);
		expect(h.fromPartition).not.toHaveBeenCalled();
		await expect(loadOk(h, 0)).resolves.toMatchObject({ status: 200 });
		expect(FakeWindow.instances).toHaveLength(1);
		await expect(loadOk(h, 0)).resolves.toMatchObject({ status: 200 });
		expect(FakeWindow.instances).toHaveLength(1);
		expect(h.fromPartition).toHaveBeenCalledTimes(1);
	});

	it('own on-disk cookie store', async () => {
		expect(SHOP_PARTITION).toBe('persist:shop-browser');
		const h = setup();
		await loadOk(h, 0);
		win(0).contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
		await loadOk(h, 1);

		// One persistent (on-disk) partition, asked for once, crash or not.
		expect(h.fromPartition.mock.calls).toEqual([['persist:shop-browser']]);
		const shop = h.sessions.get('persist:shop-browser');
		expect(shop?.registered).toContain('onBeforeRequest');
		expect(h.installSession.mock.calls).toEqual([[shop]]);
		// Nothing lands on the app's own session.
		expect(h.defaultSession.registered).toEqual([]);
		for (const window of FakeWindow.instances) {
			expect(window.options.webPreferences?.partition).toBe('persist:shop-browser');
			expect(window.options.webPreferences).not.toHaveProperty('session');
		}
	});

	it('never shown, never focused', async () => {
		vi.useFakeTimers();
		const h = setup();
		// A page, an abort that stop() does not end, a crash, and a shutdown mid-load.
		await loadOk(h, 0);
		win(0).contents.stopEnds = false;
		const aborter = new AbortController();
		const stuck = h.fetcher.load(PAGE_URL, opts(aborter));
		await flush();
		aborter.abort();
		await vi.advanceTimersByTimeAsync(ABORT_GRACE_MS);
		await expect(stuck).resolves.toEqual({ refused: 'stopped' });
		const crashing = h.fetcher.load(PAGE_URL, opts());
		await flush();
		win(1).contents.emit('unresponsive');
		await expect(crashing).resolves.toEqual({ refused: 'crashed' });
		const last = h.fetcher.load(PAGE_URL, opts());
		await flush();
		h.fetcher.shutdown();
		await expect(last).resolves.toEqual({ refused: 'stopped' });

		expect(FakeWindow.instances).toHaveLength(3);
		for (const window of FakeWindow.instances) {
			expect(window.options).toMatchObject({
				show: false,
				focusable: false,
				skipTaskbar: true,
				paintWhenInitiallyHidden: false
			});
			for (const raise of [
				window.show,
				window.showInactive,
				window.focus,
				window.moveTop,
				window.restore,
				window.maximize,
				window.setAlwaysOnTop,
				window.flashFrame,
				window.contents.focus
			]) {
				expect(raise).not.toHaveBeenCalled();
			}
			expect(window.touched.filter((name) => !WINDOW_ALLOWED.has(name))).toEqual([]);
			expect(window.contents.touched.filter((name) => !CONTENTS_ALLOWED.has(name))).toEqual([]);
		}
	});

	it('locked webPreferences', async () => {
		const h = setup();
		await loadOk(h, 0);
		win(0).contents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 1 });
		await loadOk(h, 1);

		for (const window of FakeWindow.instances) {
			const prefs = window.options.webPreferences;
			expect(prefs).toMatchObject({
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
				nodeIntegrationInSubFrames: false,
				nodeIntegrationInWorker: false,
				webviewTag: false,
				backgroundThrottling: false,
				spellcheck: false
			});
			expect(prefs).not.toHaveProperty('preload');
		}
	});

	it('muted before it loads', async () => {
		const h = setup();
		await loadOk(h, 0);
		win(0).contents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 9 });
		await loadOk(h, 1);

		for (const id of [1, 2]) {
			const muted = log.indexOf(`contents#${id}.setAudioMuted(true)`);
			expect(muted).toBeGreaterThanOrEqual(0);
			expect(muted).toBeLessThan(log.indexOf(`contents#${id}.loadURL`));
		}
		expect(log.filter((line) => line.endsWith('setAudioMuted(false)'))).toEqual([]);
	});

	describe('a Chrome user agent, not Electron', () => {
		it('takes out the Electron and app tokens and keeps the engine Chrome', () => {
			const ua = shopUserAgent(DEFAULT_UA, 'price-check-app', '0.2.3');
			expect(ua).not.toMatch(/electron/i);
			expect(ua).not.toMatch(/price-check/i);
			expect(ua).toContain('Chrome/140.0.7339.41');
			expect(ua).toContain('Safari/537.36');
			expect(ua).not.toMatch(/\s{2}|^\s|\s$/);
			expect(ua).toBe(CHROME_UA);
		});

		it('matches the app token as Electron writes it, spaces removed', () => {
			const withProduct = DEFAULT_UA.replace('price-check-app/0.2.3', 'PriceCheck/1.4.0');
			expect(shopUserAgent(withProduct, 'Price Check', '1.4.0')).toBe(CHROME_UA);
			// Another app's token is not the app's own: only this name and version go.
			expect(shopUserAgent(DEFAULT_UA, 'other-app', '0.2.3')).toContain('price-check-app/0.2.3');
		});

		it('is set on the partition once, before the first load, with en-GB', async () => {
			const h = setup();
			await loadOk(h, 0);
			win(0).contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
			await loadOk(h, 1);

			const shop = h.sessions.get(SHOP_PARTITION);
			expect(SHOP_ACCEPT_LANGUAGES).toBe('en-GB,en');
			expect(shop?.userAgents).toEqual([{ userAgent: CHROME_UA, acceptLanguages: 'en-GB,en' }]);
			const set = log.indexOf(`session(${SHOP_PARTITION}).setUserAgent`);
			expect(set).toBeGreaterThanOrEqual(0);
			expect(set).toBeLessThan(log.indexOf('contents#1.loadURL'));
			expect(h.defaultSession.userAgents).toEqual([]);
		});
	});

	it('policy before the first load', async () => {
		const h = setup();
		await loadOk(h, 0);
		win(0).contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
		await loadOk(h, 1);

		const firstLoad = log.indexOf('contents#1.loadURL');
		expect(firstLoad).toBeGreaterThan(0);
		for (const what of [
			'onBeforeRequest',
			'setPermissionRequestHandler',
			'setPermissionCheckHandler',
			'setDevicePermissionHandler',
			'on:will-download'
		]) {
			const at = log.indexOf(`session(persist:shop-browser).${what}`);
			expect(at, what).toBeGreaterThanOrEqual(0);
			expect(at, what).toBeLessThan(firstLoad);
		}
		// Each page, the replacement included, gets the page half before its load.
		for (const id of [1, 2]) {
			const load = log.indexOf(`contents#${id}.loadURL`);
			for (const what of [
				'setWindowOpenHandler',
				'on:will-navigate',
				'on:will-redirect',
				'on:will-frame-navigate'
			]) {
				const at = log.indexOf(`contents#${id}.${what}`);
				expect(at, `#${id} ${what}`).toBeGreaterThanOrEqual(0);
				expect(at, `#${id} ${what}`).toBeLessThan(load);
			}
		}
		expect(h.installSession).toHaveBeenCalledTimes(1);
		expect(h.installContents).toHaveBeenCalledTimes(2);

		// And it is the real policy's filter: an off-policy page is cancelled.
		const callback = vi.fn();
		h.sessions
			.get(SHOP_PARTITION)
			?.beforeRequest?.({ url: OFF_SITE, resourceType: 'mainFrame' }, callback);
		expect(callback).toHaveBeenCalledWith({ cancel: true });
	});

	it('one page at a time', async () => {
		const h = setup();
		const first = h.fetcher.load(PAGE_URL, opts());
		await flush();
		await expect(h.fetcher.load(PAGE_URL, opts())).rejects.toThrow(/one page at a time/);
		expect(win(0).contents.loads).toHaveLength(1);

		win(0).contents.respond();
		await expect(first).resolves.toMatchObject({ status: 200 });
		await expect(loadOk(h, 0)).resolves.toMatchObject({ status: 200 });
		expect(win(0).contents.loads).toHaveLength(2);
	});

	describe('abort ends the load', () => {
		it('stops the page on abort', async () => {
			const h = setup();
			const controller = new AbortController();
			const pending = track(h.fetcher.load(PAGE_URL, opts(controller)));
			await flush();
			expect(win(0).contents.stops).toBe(0);
			controller.abort();
			expect(win(0).contents.stops).toBe(1);
			await expect(pending.promise).resolves.toEqual({ refused: 'stopped' });
			// stop() was enough, so the window lives on for the next load.
			expect(win(0).destroyed).toBe(false);
			await expect(loadOk(h, 0)).resolves.toMatchObject({ status: 200 });
		});

		it('destroys the window when stop() does not end the load within the grace', async () => {
			vi.useFakeTimers();
			const h = setup();
			const controller = new AbortController();
			const pending = track(h.fetcher.load(PAGE_URL, opts(controller)));
			await flush();
			win(0).contents.stopEnds = false;
			controller.abort();
			expect(win(0).contents.stops).toBe(1);

			await vi.advanceTimersByTimeAsync(ABORT_GRACE_MS - 1);
			expect(pending.outcome.settled).toBe(false);
			expect(win(0).destroyed).toBe(false);

			await vi.advanceTimersByTimeAsync(1);
			expect(win(0).destroyed).toBe(true);
			await expect(pending.promise).resolves.toEqual({ refused: 'stopped' });
			expect(ABORT_GRACE_MS).toBe(2_000);

			// The next load gets a fresh window; the dead page is never used again.
			await expect(loadOk(h, 1)).resolves.toMatchObject({ status: 200 });
			expect(win(0).contents.loads).toHaveLength(1);
		});

		it('a page that loaded but is still being read is torn down too', async () => {
			vi.useFakeTimers();
			const h = setup();
			const controller = new AbortController();
			const contents = (): FakeContents => win(0).contents;
			const pending = track(h.fetcher.load(PAGE_URL, opts(controller)));
			await flush();
			// The read hangs, as a busy renderer would: stop() has nothing to stop.
			vi.spyOn(contents(), 'executeJavaScriptInIsolatedWorld').mockReturnValue(
				new Promise<unknown>(() => {})
			);
			contents().respond();
			await flush();
			controller.abort();
			await vi.advanceTimersByTimeAsync(ABORT_GRACE_MS);
			expect(win(0).destroyed).toBe(true);
			await expect(pending.promise).resolves.toEqual({ refused: 'stopped' });
		});

		it('the next load never overlaps one still stopping', async () => {
			vi.useFakeTimers();
			const h = setup();
			const controller = new AbortController();
			const first = track(h.fetcher.load(PAGE_URL, opts(controller)));
			await flush();
			win(0).contents.stopEnds = false;
			controller.abort();
			// The slot has moved on and the next check asks at once.
			const next = track(h.fetcher.load(PAGE_URL, opts()));
			await vi.advanceTimersByTimeAsync(ABORT_GRACE_MS - 1);
			expect(win(0).contents.loads).toHaveLength(1);
			expect(FakeWindow.instances).toHaveLength(1);
			expect(next.outcome.settled).toBe(false);

			await vi.advanceTimersByTimeAsync(1);
			await expect(first.promise).resolves.toEqual({ refused: 'stopped' });
			expect(win(0).destroyed).toBe(true);
			expect(win(1).contents.loads).toHaveLength(1);
			win(1).contents.respond();
			await expect(next.promise).resolves.toMatchObject({ status: 200 });
		});

		it('an already-aborted signal loads nothing', async () => {
			const h = setup();
			const controller = new AbortController();
			controller.abort();
			await expect(h.fetcher.load(PAGE_URL, opts(controller))).resolves.toEqual({
				refused: 'stopped'
			});
			expect(FakeWindow.instances).toHaveLength(0);
		});

		it('an abort after the load ended does nothing', async () => {
			const h = setup();
			const controller = new AbortController();
			const pending = h.fetcher.load(PAGE_URL, opts(controller));
			await flush();
			win(0).contents.respond();
			await expect(pending).resolves.toMatchObject({ status: 200 });
			controller.abort();
			expect(win(0).contents.stops).toBe(0);
			expect(win(0).destroyed).toBe(false);
		});

		it('an abort after the page destroyed itself never calls stop on it', async () => {
			vi.useFakeTimers();
			const h = setup();
			const controller = new AbortController();
			const pending = track(h.fetcher.load(PAGE_URL, opts(controller)));
			await flush();
			// Electron throws on a call into a destroyed page, and no event told of it.
			win(0).contents.destroyed = true;
			controller.abort();
			expect(win(0).contents.stops).toBe(0);
			await vi.advanceTimersByTimeAsync(ABORT_GRACE_MS);
			await expect(pending.promise).resolves.toEqual({ refused: 'stopped' });
		});
	});

	describe('a late event from a dead page leaves the next load alone', () => {
		/** Load 1 crashed on window 1; load 2 is in flight on window 2. */
		const crashedThenLoading = async (h: Harness) => {
			const first = h.fetcher.load(PAGE_URL, opts());
			await flush();
			win(0).contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
			await expect(first).resolves.toEqual({ refused: 'crashed' });
			const second = track(h.fetcher.load(PAGE_URL, opts()));
			await flush();
			expect(win(1).contents.loads).toHaveLength(1);
			return second;
		};

		it('a late answer does not free the browser for a second page', async () => {
			const h = setup();
			const second = await crashedThenLoading(h);
			win(0).contents.respond();
			await flush();

			await expect(h.fetcher.load(PAGE_URL, opts())).rejects.toThrow(/one page at a time/);
			expect(win(1).contents.loads).toHaveLength(1);
			expect(second.outcome.settled).toBe(false);
			win(1).contents.respond();
			await expect(second.promise).resolves.toMatchObject({ status: 200 });
		});

		it('a late crash neither ends the next load nor drops its window', async () => {
			const h = setup();
			const second = await crashedThenLoading(h);
			win(0).contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
			await flush();
			expect(second.outcome.settled).toBe(false);
			expect(win(1).destroyed).toBe(false);
			win(1).contents.respond();
			await expect(second.promise).resolves.toMatchObject({ status: 200 });

			// Window 2 is still the live one, so no third is made.
			await expect(loadOk(h, 1)).resolves.toMatchObject({ status: 200 });
			expect(FakeWindow.instances).toHaveLength(2);
		});

		it('a late navigation does not give the next load its status', async () => {
			const h = setup();
			const second = await crashedThenLoading(h);
			win(0).contents.emit('did-navigate', {}, PAGE_URL, 200, 'OK');
			win(1).contents.respond({ navigate: false });
			await expect(second.promise).rejects.toThrow(/main-frame response/);
		});
	});

	describe('a crashed page is replaced', () => {
		it.each([
			['render-process-gone', [{}, { reason: 'crashed', exitCode: 1 }]],
			['unresponsive', []]
		] as const)('on %s', async (event, args) => {
			const h = setup();
			const pending = h.fetcher.load(PAGE_URL, opts());
			await flush();
			win(0).contents.emit(event, ...args);
			await expect(pending).resolves.toEqual({ refused: 'crashed' });
			expect(win(0).destroyed).toBe(true);

			await expect(loadOk(h, 1)).resolves.toMatchObject({ status: 200 });
			expect(win(0).contents.loads).toHaveLength(1);
			expect(win(1).contents.loads).toHaveLength(1);
			expect(h.installContents).toHaveBeenCalledTimes(2);
			expect(h.installSession).toHaveBeenCalledTimes(1);
		});

		it('also when it crashed between loads', async () => {
			const h = setup();
			await loadOk(h, 0);
			win(0).contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
			expect(win(0).destroyed).toBe(true);
			await expect(loadOk(h, 1)).resolves.toMatchObject({ status: 200 });
			expect(win(0).contents.loads).toHaveLength(1);
		});
	});

	describe('an oversized page never reaches main', () => {
		const pageOf = async (html: string): Promise<{ page: BrowserPage; reads: unknown[] }> => {
			const h = setup();
			const pending = h.fetcher.load(PAGE_URL, opts());
			await flush();
			win(0).contents.respond({ html });
			const page = await pending;
			return { page, reads: win(0).contents.reads.map((read) => read.result) };
		};

		/** Whether any read handed main a string over the cap. */
		const crossed = (reads: unknown[]): boolean =>
			reads.some((result) => JSON.stringify(result ?? null).length > MAX_PAGE_BYTES);

		it('refuses a page over the cap without copying it', async () => {
			const { page, reads } = await pageOf('a'.repeat(MAX_PAGE_BYTES + 1));
			expect(page).toEqual({ refused: 'too_large' });
			expect(reads).toHaveLength(1);
			expect(crossed(reads)).toBe(false);
		});

		it('counts bytes, not characters', async () => {
			const html = '£'.repeat(MAX_PAGE_BYTES / 2) + 'a';
			expect(html.length).toBeLessThan(MAX_PAGE_BYTES);
			const { page, reads } = await pageOf(html);
			expect(page).toEqual({ refused: 'too_large' });
			expect(reads.some((result) => JSON.stringify(result ?? null).includes('£'))).toBe(false);
		});

		it('refuses html over the cap even when the read hands it over', async () => {
			const h = setup();
			const pending = h.fetcher.load(PAGE_URL, opts());
			await flush();
			// A renderer that lies about the size: over the cap in bytes, not characters.
			vi.spyOn(win(0).contents, 'executeJavaScriptInIsolatedWorld').mockResolvedValue({
				html: '£'.repeat(MAX_PAGE_BYTES / 2) + 'a'
			});
			win(0).contents.respond();
			await expect(pending).resolves.toEqual({ refused: 'too_large' });
		});

		it('gives a page of exactly the cap', async () => {
			const html = 'a'.repeat(MAX_PAGE_BYTES);
			const { page } = await pageOf(html);
			expect(page).toEqual({ url: PAGE_URL, status: 200, html });
		});

		it('reads in an isolated world, never the page own', async () => {
			const h = setup();
			await loadOk(h, 0);
			const [read] = win(0).contents.reads;
			expect(read?.worldId).toBeGreaterThan(0);
		});
	});

	describe('stopped means stopped', () => {
		it('is still stopped when destroying the window reports the page gone', async () => {
			vi.useFakeTimers();
			const h = setup();
			// The grace teardown: stop() does not end the load, the window is destroyed.
			const controller = new AbortController();
			const stuck = h.fetcher.load(PAGE_URL, opts(controller));
			await flush();
			win(0).goneOnDestroy = true;
			win(0).contents.stopEnds = false;
			controller.abort();
			await vi.advanceTimersByTimeAsync(ABORT_GRACE_MS);
			expect(win(0).destroyed).toBe(true);
			await expect(stuck).resolves.toEqual({ refused: 'stopped' });

			// The next load still gets a fresh window.
			await expect(loadOk(h, 1)).resolves.toMatchObject({ status: 200 });
			expect(win(0).contents.loads).toHaveLength(1);

			// Shutdown mid-load.
			const last = h.fetcher.load(PAGE_URL, opts());
			await flush();
			win(1).goneOnDestroy = true;
			h.fetcher.shutdown();
			expect(win(1).destroyed).toBe(true);
			await expect(last).resolves.toEqual({ refused: 'stopped' });
		});

		it('ends the load in flight and destroys the window', async () => {
			const h = setup();
			const pending = h.fetcher.load(PAGE_URL, opts());
			await flush();
			h.fetcher.shutdown();
			await expect(pending).resolves.toEqual({ refused: 'stopped' });
			expect(win(0).destroyed).toBe(true);

			// A page that still arrives changes nothing.
			win(0).contents.respond();
			await flush();
			await expect(pending).resolves.toEqual({ refused: 'stopped' });
		});

		it('refuses every later load without loading', async () => {
			const h = setup();
			await loadOk(h, 0);
			h.fetcher.shutdown();
			h.fetcher.shutdown();
			await expect(h.fetcher.load(PAGE_URL, opts())).resolves.toEqual({ refused: 'stopped' });
			expect(FakeWindow.instances).toHaveLength(1);
			expect(win(0).contents.loads).toHaveLength(1);
		});

		it('stops a load waiting behind one still stopping', async () => {
			vi.useFakeTimers();
			const h = setup();
			const controller = new AbortController();
			const first = h.fetcher.load(PAGE_URL, opts(controller));
			await flush();
			win(0).contents.stopEnds = false;
			controller.abort();
			const next = h.fetcher.load(PAGE_URL, opts());
			await flush();
			h.fetcher.shutdown();
			await expect(first).resolves.toEqual({ refused: 'stopped' });
			await expect(next).resolves.toEqual({ refused: 'stopped' });
			expect(FakeWindow.instances).toHaveLength(1);
			expect(win(0).contents.loads).toHaveLength(1);
		});
	});

	describe('the page it hands back', () => {
		it('is the main frame URL, did-navigate status and html, with the referer sent', async () => {
			const h = setup();
			const referer = `${TEST_ORIGIN}/errors/validateCaptcha`;
			const pending = h.fetcher.load(PAGE_URL, opts(new AbortController(), referer));
			await flush();
			win(0).contents.respond({ status: 503 });
			await expect(pending).resolves.toEqual({ url: PAGE_URL, status: 503, html: PAGE_HTML });
			expect(win(0).contents.loads).toEqual([
				{ url: PAGE_URL, options: { httpReferrer: referer } }
			]);
		});

		it('sends no referer when none is given', async () => {
			const h = setup();
			await loadOk(h, 0);
			expect(win(0).contents.loads[0]?.options).toBeUndefined();
		});

		it('ignores a did-navigate from outside the load', async () => {
			const h = setup();
			await loadOk(h, 0);
			// The idle page navigates on its own; the next load commits nothing.
			win(0).contents.emit('did-navigate', {}, PAGE_URL, 200, 'OK');
			const pending = h.fetcher.load(PAGE_URL, opts());
			await flush();
			win(0).contents.respond({ navigate: false });
			await expect(pending).rejects.toThrow(/main-frame response/);
		});

		it('refuses a final URL the policy does not allow', async () => {
			const h = setup();
			const pending = h.fetcher.load(PAGE_URL, opts());
			await flush();
			win(0).contents.respond({ url: OFF_SITE });
			await expect(pending).resolves.toEqual({ refused: 'off_site' });
			expect(win(0).contents.reads).toEqual([]);
		});

		it('refuses an off-site start URL without loading', async () => {
			const h = setup();
			await expect(h.fetcher.load(OFF_SITE, opts())).resolves.toEqual({ refused: 'off_site' });
			expect(FakeWindow.instances).toHaveLength(0);
		});

		it('gives off_site when the policy stopped a redirect hop', async () => {
			const h = setup();
			const pending = h.fetcher.load(PAGE_URL, opts());
			await flush();
			const hop = win(0).contents.redirect(OFF_SITE);
			expect(hop.preventDefault).toHaveBeenCalled();
			win(0).contents.fail('ERR_ABORTED (-3)');
			await expect(pending).resolves.toEqual({ refused: 'off_site' });
		});

		it('ignores a redirect while no load runs', async () => {
			const h = setup();
			await loadOk(h, 0);
			expect(() => win(0).contents.redirect(OFF_SITE)).not.toThrow();

			// Nor does it mark the next load off-site.
			const pending = h.fetcher.load(PAGE_URL, opts());
			await flush();
			win(0).contents.fail();
			await expect(pending).rejects.toThrow('browser fetcher: the page did not load');
		});

		it.each([
			['an allowed redirect', { url: `${TEST_ORIGIN}/gp/product/B000TEST01`, isMainFrame: true }],
			["a frame's refused redirect", { url: OFF_SITE, isMainFrame: false }]
		])('rejects, not off_site, when the load fails after %s', async (_name, hop) => {
			const h = setup();
			const pending = h.fetcher.load(PAGE_URL, opts());
			await flush();
			win(0).contents.emit('will-redirect', { ...hop, preventDefault: vi.fn() });
			win(0).contents.fail();
			await expect(pending).rejects.toThrow('browser fetcher: the page did not load');
		});

		describe('when the read script fails', () => {
			/** A load whose page answered and whose read is held until `failRead`. */
			const reading = async (controller: AbortController) => {
				const h = setup();
				const pending = track(h.fetcher.load(PAGE_URL, opts(controller)));
				await flush();
				let failRead!: (error: Error) => void;
				vi.spyOn(win(0).contents, 'executeJavaScriptInIsolatedWorld').mockReturnValue(
					new Promise<unknown>((_resolve, reject) => {
						failRead = reject;
					})
				);
				win(0).contents.respond();
				await flush();
				return { pending, failRead };
			};

			it("rejects with its own message, never the renderer's", async () => {
				const { pending, failRead } = await reading(new AbortController());
				failRead(new Error(`script failed at ${PAGE_URL}`));
				await flush();
				expect(pending.outcome.settled).toBe(true);
				expect(pending.outcome.error).toEqual(
					new Error('browser fetcher: reading the page failed')
				);
			});

			it('gives stopped at once when the load was aborted', async () => {
				vi.useFakeTimers();
				const controller = new AbortController();
				const { pending, failRead } = await reading(controller);
				controller.abort();
				failRead(new Error('the page went away'));
				await flush();
				// Before the grace runs out: the failed read ends the load itself.
				expect(pending.outcome).toEqual({ settled: true, page: { refused: 'stopped' } });
				expect(win(0).destroyed).toBe(false);
			});
		});

		it('rejects a failed load with a message that never repeats the URL', async () => {
			const h = setup();
			const pending = h.fetcher.load(PAGE_URL, opts());
			await flush();
			win(0).contents.fail('ERR_NAME_NOT_RESOLVED (-105)');
			const error = await pending.then(
				() => null,
				(caught: unknown) => caught
			);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).not.toContain('127.0.0.1');
			expect((error as Error).cause).toBeUndefined();
			// The window survives a failed load and serves the next one.
			await expect(loadOk(h, 0)).resolves.toMatchObject({ status: 200 });
		});
	});

	describe('captcha images', () => {
		it('has no image reader unless it is given one', () => {
			expect(setup().fetcher).not.toHaveProperty('readCaptcha');
		});

		it.each([
			['the hidden browser', async (h: Harness) => void (await loadOk(h, 0))],
			['the solve window', async (h: Harness) => void h.shopSession()],
			[
				'an image read',
				async (h: Harness) => {
					const reading = readCaptcha(h);
					await flush();
					answerImage(h);
					await reading;
				}
			]
		])('one shop session, when %s asks first', async (_name, first) => {
			const h = setup({ shared: true });
			expect(h.fromPartition).not.toHaveBeenCalled();
			await first(h);

			await loadOk(h, 0);
			const reading = readCaptcha(h);
			await flush();
			answerImage(h);
			await expect(reading).resolves.toEqual({ answer: 'KRJNBY' });

			expect(h.fromPartition.mock.calls).toEqual([[SHOP_PARTITION]]);
			const shop = h.sessions.get(SHOP_PARTITION);
			expect(h.shopSession()).toBe(shop);
			expect(h.installSession.mock.calls).toEqual([[shop]]);
			expect(shop?.userAgents).toHaveLength(1);
			// Both are on it before any window exists and before any request.
			const ready = Math.max(
				log.indexOf(`session(${SHOP_PARTITION}).onBeforeRequest`),
				log.indexOf(`session(${SHOP_PARTITION}).setUserAgent`)
			);
			expect(ready).toBeLessThan(log.indexOf('new BrowserWindow#1'));
			expect(ready).toBeLessThan(log.indexOf(`session(${SHOP_PARTITION}).fetch`));
		});

		describe('one page at a time', () => {
			it('refuses an image read while a page loads', async () => {
				const h = setup({ shared: true });
				const loading = h.fetcher.load(PAGE_URL, opts());
				await expect(readCaptcha(h)).rejects.toThrow(/one page at a time/);
				expect(imageRequests(h)).toHaveLength(0);
				await flush();
				win(0).contents.respond();
				await expect(loading).resolves.toMatchObject({ status: 200 });
			});

			it('refuses a page, or a second image, while an image is read', async () => {
				const h = setup({ shared: true });
				const reading = readCaptcha(h);
				await expect(h.fetcher.load(PAGE_URL, opts())).rejects.toThrow(/one page at a time/);
				await expect(readCaptcha(h)).rejects.toThrow(/one page at a time/);
				expect(FakeWindow.instances).toHaveLength(0);
				expect(imageRequests(h)).toHaveLength(1);

				answerImage(h);
				await expect(reading).resolves.toEqual({ answer: 'KRJNBY' });
				await expect(loadOk(h, 0)).resolves.toMatchObject({ status: 200 });
			});

			it('an image read waits for an aborted page to end', async () => {
				vi.useFakeTimers();
				const h = setup({ shared: true });
				const controller = new AbortController();
				const loading = h.fetcher.load(PAGE_URL, opts(controller));
				await flush();
				win(0).contents.stopEnds = false;
				controller.abort();
				const reading = readCaptcha(h);
				await vi.advanceTimersByTimeAsync(ABORT_GRACE_MS - 1);
				expect(imageRequests(h)).toHaveLength(0);
				await vi.advanceTimersByTimeAsync(1);
				await expect(loading).resolves.toEqual({ refused: 'stopped' });
				expect(imageRequests(h)).toHaveLength(1);
				answerImage(h);
				await expect(reading).resolves.toEqual({ answer: 'KRJNBY' });
			});

			it('a page asked for as an image read is aborted still loads', async () => {
				const h = setup({ shared: true });
				const controller = new AbortController();
				const reading = readCaptcha(h, controller);
				controller.abort();
				const loading = loadOk(h, 0);
				await expect(reading).resolves.toEqual({ refused: 'stopped' });
				await expect(loading).resolves.toMatchObject({ status: 200 });
			});
		});

		it('stopped is not unreadable: quitting ends the read in flight and every later one', async () => {
			const h = setup({ shared: true });
			const reading = readCaptcha(h);
			await flush();
			h.fetcher.shutdown();
			await expect(reading).resolves.toEqual({ refused: 'stopped' });
			await expect(readCaptcha(h)).resolves.toEqual({ refused: 'stopped' });
			expect(imageRequests(h)).toHaveLength(1);
		});
	});
});
