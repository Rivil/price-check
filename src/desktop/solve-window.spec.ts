import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SolveJudge, SolveVerdict } from '#lib/server/browser-bridge.ts';
import { LOAD_FAILED_PAGE, createBrowserPolicy } from './browser-policy.ts';
import { READ_WORLD_ID, SHOP_PARTITION } from './shop-session.ts';
import {
	FAILED_CLOSE_MS,
	SOLVE_WINDOW_TITLE,
	createSolveWindow,
	type SolveBrowserWindow,
	type SolveWindowDeps
} from './solve-window.ts';

// Compile-time only (pnpm check): the real BrowserWindow must fit what main.ts passes.
const realWindowFits = (window: typeof BrowserWindow): SolveWindowDeps['BrowserWindow'] => window;
void realWindowFits;

// Everything here runs on fakes: no Electron, no window, no request (r-01). The policy is
// the real one, and its URLs are only ever parsed.
const PAGE = 'https://www.amazon.co.uk/dp/B000TEST01';
const HOME = 'https://www.amazon.co.uk/';
const CAPTCHA_HTML = '<html><body>Type the characters</body></html>';

type Listener = (...args: never[]) => void;

/** What happened, in order, across every fake. */
let log: string[] = [];
let windows: FakeWindow[] = [];

class FakeEvents {
	readonly listeners = new Map<string, Listener[]>();
	on(event: string, listener: Listener): this {
		this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
		return this;
	}
	emit(event: string, ...args: unknown[]): void {
		for (const listener of this.listeners.get(event) ?? []) listener(...(args as never[]));
	}
}

class FakeContents extends FakeEvents {
	readonly loads: { url: string; resolve(): void; reject(error: unknown): void }[] = [];
	readonly worlds: number[] = [];
	url = '';
	html = CAPTCHA_HTML;
	/** Holds or breaks the page read when set. */
	read: (() => Promise<unknown>) | null = null;
	// Everything that would type, click or run code in the page's own world.
	readonly executeJavaScript = vi.fn();
	readonly sendInputEvent = vi.fn();
	readonly insertText = vi.fn();

	constructor(readonly id: number) {
		super();
	}
	setWindowOpenHandler(): void {
		log.push('policy');
	}
	loadURL(url: string): Promise<void> {
		log.push(`load ${url}`);
		return new Promise((resolve, reject) => this.loads.push({ url, resolve, reject }));
	}
	getURL(): string {
		return this.url;
	}
	executeJavaScriptInIsolatedWorld(worldId: number): Promise<unknown> {
		this.worlds.push(worldId);
		return this.read === null ? Promise.resolve({ html: this.html }) : this.read();
	}
}

class FakeWindow extends FakeEvents implements SolveBrowserWindow {
	readonly webContents: FakeContents;
	destroyed = false;
	minimized = false;
	readonly restore = vi.fn();
	readonly show = vi.fn();
	readonly focus = vi.fn();

	constructor(readonly options: BrowserWindowConstructorOptions) {
		super();
		windows.push(this);
		this.webContents = new FakeContents(windows.length);
		log.push('window');
	}
	isMinimized(): boolean {
		return this.minimized;
	}
	destroy(): void {
		if (this.destroyed) throw new Error('Object has been destroyed');
		this.destroyed = true;
		this.emit('closed');
	}

	/** The main frame reaches a page, which then finishes loading. */
	async lands(url: string, { status = 200, html = CAPTCHA_HTML } = {}): Promise<void> {
		this.webContents.url = url;
		this.webContents.html = html;
		this.webContents.emit('did-navigate', {}, url, status);
		this.webContents.emit('did-finish-load');
		await tick();
	}
	/** The user submits the page's form, or follows a link on it. */
	submits(url: string): void {
		this.webContents.emit('will-navigate', { url, isMainFrame: true, preventDefault: vi.fn() });
	}
	/** Our own latest load fails, as Electron reports it: an event, then the rejection. */
	async loadFails(errno = -106, description = 'ERR_INTERNET_DISCONNECTED'): Promise<void> {
		const { url, reject } = this.webContents.loads.at(-1)!;
		if (errno !== -3) {
			this.webContents.emit('did-fail-load', {}, errno, description, url, true);
		}
		reject(Object.assign(new Error(`${description} (${errno}) loading '${url}'`), { errno }));
		await tick();
	}
	get urls(): string[] {
		return this.webContents.loads.map(({ url }) => url);
	}
}

/** Lets every settled promise run on. Works under fake timers too. */
async function tick(): Promise<void> {
	for (let i = 0; i < 20; i++) await Promise.resolve();
}

function setup() {
	let clock = 1_000;
	const shopSession = vi.fn(() => {
		log.push('session');
		return {} as ReturnType<SolveWindowDeps['shopSession']>;
	});
	const solve = createSolveWindow({
		BrowserWindow: FakeWindow,
		shopSession,
		policy: createBrowserPolicy(),
		now: () => clock
	});
	const judge = vi.fn<SolveJudge>(async () => 'keep');
	const says = (...verdicts: SolveVerdict[]) => {
		for (const verdict of verdicts) judge.mockResolvedValueOnce(verdict);
	};
	/** Opens a window, which is then the last of `windows`. */
	const open = async (url = PAGE): Promise<FakeWindow> => {
		expect(await solve.openSolveWindow(url, judge)).toBe(true);
		return windows.at(-1)!;
	};
	return { solve, judge, says, open, shopSession, at: (ms: number) => (clock = ms) };
}

const consoleCalls = ['log', 'info', 'warn', 'error', 'debug'] as const;

beforeEach(() => {
	log = [];
	windows = [];
	for (const name of consoleCalls) vi.spyOn(console, name).mockImplementation(() => {});
});

afterEach(() => {
	// Every error in here can name the page, so nothing is ever logged.
	for (const name of consoleCalls) expect(console[name]).not.toHaveBeenCalled();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('opening', () => {
	it('never by itself', async () => {
		const h = setup();
		expect(windows).toEqual([]);
		expect(h.shopSession).not.toHaveBeenCalled();
		await h.open();
		expect(windows).toHaveLength(1);
	});

	it('policy first: the session, then the window is trusted, then the load', async () => {
		await setup().open();
		expect(log).toEqual(['session', 'window', 'policy', `load ${PAGE}`]);
	});

	it('trusts this window, so its page may load a puzzle from elsewhere', async () => {
		const policy = createBrowserPolicy();
		const solve = createSolveWindow({
			BrowserWindow: FakeWindow,
			shopSession: () => ({}) as ReturnType<SolveWindowDeps['shopSession']>,
			policy
		});
		await solve.openSolveWindow(PAGE, async () => 'keep');
		const { id } = windows[0].webContents;
		expect(policy.allowRequest('https://puzzle.example.com/a', 'subFrame', id)).toBe(true);
		expect(policy.allowRequest('https://puzzle.example.com/a', 'subFrame')).toBe(false);
	});

	it('locked webPreferences', async () => {
		const { options } = await setup().open();
		expect(options.webPreferences).toEqual({
			partition: SHOP_PARTITION,
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			nodeIntegrationInSubFrames: false,
			nodeIntegrationInWorker: false,
			webviewTag: false,
			spellcheck: false
		});
		// On screen: nothing hides it.
		expect(options.show).toBeUndefined();
	});

	it('one window: asking again brings it to the front and leaves its page alone', async () => {
		const h = setup();
		const window = await h.open();
		await window.lands(PAGE);
		await h.open('https://www.amazon.co.uk/dp/B000TEST02');
		expect(windows).toHaveLength(1);
		expect(window.urls).toEqual([PAGE]);
		expect(window.show).toHaveBeenCalledTimes(1);
		expect(window.focus).toHaveBeenCalledTimes(1);
		expect(window.restore).not.toHaveBeenCalled();

		window.minimized = true;
		await h.open();
		expect(window.restore).toHaveBeenCalledTimes(1);
	});

	it('one window: two calls at once', async () => {
		const h = setup();
		await Promise.all([h.open(), h.open()]);
		expect(windows).toHaveLength(1);
		expect(windows[0].urls).toEqual([PAGE]);
	});

	it('a fresh page each time: closing by hand changes nothing', async () => {
		const h = setup();
		(await h.open()).destroy();
		const second = await h.open();
		expect(windows).toHaveLength(2);
		expect(second.urls).toEqual([PAGE]);
	});

	it.each([
		'https://evil.example/',
		'http://www.amazon.co.uk/dp/B000TEST01',
		'http://127.0.0.1:3000/',
		LOAD_FAILED_PAGE,
		'not a url'
	])('refused URL: %s', async (url) => {
		const h = setup();
		expect(await h.solve.openSolveWindow(url, h.judge)).toBe(false);
		expect(windows).toEqual([]);
	});

	it('opened at', async () => {
		const h = setup();
		expect(h.solve.solveWindowOpenedAt()).toBeNull();
		const window = await h.open();
		expect(h.solve.solveWindowOpenedAt()).toBe(1_000);
		h.at(2_000);
		await h.open();
		expect(h.solve.solveWindowOpenedAt()).toBe(1_000);
		window.destroy();
		expect(h.solve.solveWindowOpenedAt()).toBeNull();
		await h.open();
		expect(h.solve.solveWindowOpenedAt()).toBe(2_000);
	});

	it('shutdown closes the window and opens none after', async () => {
		const h = setup();
		const window = await h.open();
		h.solve.shutdown();
		h.solve.shutdown();
		expect(window.destroyed).toBe(true);
		expect(await h.solve.openSolveWindow(PAGE, h.judge)).toBe(false);
		expect(windows).toHaveLength(1);
	});

	it('the page can neither rename the window nor keep it open', async () => {
		const window = await setup().open();
		expect(window.options.title).toBe(SOLVE_WINDOW_TITLE);
		const rename = { preventDefault: vi.fn() };
		window.emit('page-title-updated', rename, 'Amazon.co.uk: a private thing');
		expect(rename.preventDefault).toHaveBeenCalledTimes(1);
		const unload = { preventDefault: vi.fn() };
		window.webContents.emit('will-prevent-unload', unload);
		expect(unload.preventDefault).toHaveBeenCalledTimes(1);
	});
});

describe('judging', () => {
	it('hands each page to the judge; the app never types here', async () => {
		const h = setup();
		const window = await h.open();
		await window.lands(PAGE, { status: 503 });
		window.submits(HOME);
		await window.lands(HOME, { html: '<html>home</html>' });
		expect(h.judge.mock.calls).toEqual([
			[{ url: PAGE, status: 503, html: CAPTCHA_HTML }],
			[{ url: HOME, status: 200, html: '<html>home</html>' }]
		]);
		const { webContents } = window;
		expect(webContents.worlds).toEqual([READ_WORLD_ID, READ_WORLD_ID]);
		for (const typed of ['executeJavaScript', 'sendInputEvent', 'insertText'] as const) {
			expect(webContents[typed]).not.toHaveBeenCalled();
		}
	});

	it('closes when solved', async () => {
		const h = setup();
		const window = await h.open();
		await window.lands(PAGE);
		expect(window.destroyed).toBe(false);

		h.judge.mockRejectedValueOnce(new Error(`no answer for ${PAGE}`));
		await window.lands(PAGE);
		expect(window.destroyed).toBe(false);

		h.says('cleared');
		await window.lands(PAGE);
		expect(window.destroyed).toBe(true);
		expect(h.solve.solveWindowOpenedAt()).toBeNull();
	});

	it('a page that cannot be read, or is too large, is left alone', async () => {
		const h = setup();
		const window = await h.open();
		window.webContents.read = () => Promise.reject(new Error(`gone: ${PAGE}`));
		await window.lands(PAGE);
		window.webContents.read = async () => ({ tooLarge: true });
		await window.lands(PAGE);
		expect(h.judge).not.toHaveBeenCalled();
		expect(window.destroyed).toBe(false);
	});

	it.each<SolveVerdict>(['cleared', 'reload', 'keep'])(
		'late answer: %s after the user closed the window',
		async (verdict) => {
			const h = setup();
			let answer!: (verdict: SolveVerdict) => void;
			h.judge.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
			const first = await h.open();
			first.submits(HOME);
			await first.lands(PAGE);
			first.destroy();
			const second = await h.open();
			answer(verdict);
			await tick();
			expect(first.urls).toEqual([PAGE]);
			expect(second.urls).toEqual([PAGE]);
			expect(second.destroyed).toBe(false);
			expect(h.solve.solveWindowOpenedAt()).not.toBeNull();
		}
	);

	it('a late reload does not replace the page the user has reached since', async () => {
		const h = setup();
		let answer!: (verdict: SolveVerdict) => void;
		h.judge.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
		const window = await h.open();
		window.submits(HOME);
		await window.lands(HOME);
		await window.lands(PAGE);
		answer('reload');
		await tick();
		expect(window.urls).toEqual([PAGE]);
	});

	it('reload means the product page, and the page that follows closes the window', async () => {
		const h = setup();
		h.says('keep', 'reload', 'cleared');
		const window = await h.open();
		await window.lands(PAGE);
		window.submits(`${HOME}errors/validateCaptcha`);
		await window.lands(HOME);
		expect(window.urls).toEqual([PAGE, PAGE]);
		await window.lands(PAGE);
		expect(window.destroyed).toBe(true);
	});

	it('no reload loop: one reload per submit', async () => {
		const h = setup();
		h.judge.mockResolvedValue('reload');
		const window = await h.open();
		// Nothing submitted yet.
		await window.lands(HOME);
		expect(window.urls).toEqual([PAGE]);
		window.submits(HOME);
		await window.lands(HOME);
		await window.lands(HOME);
		await window.lands(HOME);
		expect(window.urls).toEqual([PAGE, PAGE]);
		window.submits(HOME);
		await window.lands(HOME);
		await window.lands(HOME);
		expect(window.urls).toEqual([PAGE, PAGE, PAGE]);
	});
});

describe('load failed', () => {
	const failures: [string, (window: FakeWindow) => Promise<void> | void][] = [
		['the first load fails', (window) => window.loadFails()],
		['the first load is given up with no page to show', (window) => window.loadFails(-3)],
		[
			'a page the user went to fails',
			async (window) => {
				await window.lands(PAGE);
				window.webContents.emit('did-fail-load', {}, -105, 'ERR_NAME', HOME, true);
			}
		],
		[
			'the page crashes',
			async (window) => {
				await window.lands(PAGE);
				window.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
			}
		]
	];

	it.each(failures)('%s: the fixed text, then it closes by itself', async (_name, breaks) => {
		vi.useFakeTimers();
		const h = setup();
		const window = await h.open();
		await breaks(window);
		expect(window.urls).toEqual([PAGE, LOAD_FAILED_PAGE]);
		expect(window.destroyed).toBe(false);
		vi.advanceTimersByTime(FAILED_CLOSE_MS - 1);
		expect(window.destroyed).toBe(false);
		vi.advanceTimersByTime(1);
		expect(window.destroyed).toBe(true);
		expect(FAILED_CLOSE_MS).toBe(10_000);
		expect(h.solve.solveWindowOpenedAt()).toBeNull();
	});

	it('our own page is not judged', async () => {
		const h = setup();
		const window = await h.open();
		await window.loadFails();
		await window.lands(LOAD_FAILED_PAGE);
		expect(h.judge).not.toHaveBeenCalled();
		expect(window.destroyed).toBe(false);
	});

	it('its timer never closes a newer window', async () => {
		vi.useFakeTimers();
		const h = setup();
		const first = await h.open();
		await first.loadFails();
		// The text says to choose Solve captcha again: that starts afresh.
		const second = await h.open();
		expect(first.destroyed).toBe(true);
		expect(second).not.toBe(first);
		expect(second.urls).toEqual([PAGE]);
		vi.advanceTimersByTime(FAILED_CLOSE_MS * 2);
		expect(second.destroyed).toBe(false);
	});

	it('closed by hand first, its timer does nothing', async () => {
		vi.useFakeTimers();
		const h = setup();
		const window = await h.open();
		await window.loadFails();
		window.destroy();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('a late event of the failed load does not take the text away', async () => {
		vi.useFakeTimers();
		const h = setup();
		const window = await h.open();
		await window.loadFails();
		await window.loadFails(-3);
		expect(window.destroyed).toBe(false);
		vi.advanceTimersByTime(FAILED_CLOSE_MS);
		expect(window.destroyed).toBe(true);
	});

	it('late failures of the page before it do not take the text away', async () => {
		vi.useFakeTimers();
		const h = setup();
		const window = await h.open();
		window.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
		expect(window.urls).toEqual([PAGE, LOAD_FAILED_PAGE]);
		window.webContents.emit('did-fail-load', {}, -105, 'ERR_NAME', PAGE, true);
		expect(window.destroyed).toBe(false);
		window.webContents.loads[0].reject(Object.assign(new Error('late'), { errno: -105 }));
		await tick();
		expect(window.destroyed).toBe(false);
		expect(window.urls).toEqual([PAGE, LOAD_FAILED_PAGE]);
		vi.advanceTimersByTime(FAILED_CLOSE_MS);
		expect(window.destroyed).toBe(true);
	});

	it('a load that fails after the user closed the window does nothing', async () => {
		vi.useFakeTimers();
		const h = setup();
		const window = await h.open();
		window.destroy();
		await window.loadFails();
		expect(window.urls).toEqual([PAGE]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		['an error code', Object.assign(new Error('refused'), { errno: -2 })],
		['no error at all', undefined]
	])('a reload rejected with %s, and no event, shows the text', async (_name, error) => {
		const h = setup();
		h.says('reload');
		const window = await h.open();
		window.submits(HOME);
		await window.lands(HOME);
		expect(window.urls).toEqual([PAGE, PAGE]);
		window.webContents.loads[1].reject(error);
		await tick();
		expect(window.urls).toEqual([PAGE, PAGE, LOAD_FAILED_PAGE]);
	});

	it('a crash of the text itself closes the window at once', async () => {
		const h = setup();
		const window = await h.open();
		await window.loadFails();
		window.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
		expect(window.destroyed).toBe(true);
	});

	it('a reload answered after the page crashed leaves the text alone', async () => {
		const h = setup();
		let answer!: (verdict: SolveVerdict) => void;
		h.judge.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
		const window = await h.open();
		window.submits(HOME);
		await window.lands(HOME);
		window.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
		answer('reload');
		await tick();
		expect(window.urls).toEqual([PAGE, LOAD_FAILED_PAGE]);
	});

	it('a load the user replaced, or a failed frame inside the page, is no failure', async () => {
		const h = setup();
		const window = await h.open();
		window.webContents.emit('did-navigate', {}, PAGE, 200);
		await window.loadFails(-3);
		window.webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', HOME, true);
		window.webContents.emit('did-fail-load', {}, -105, 'ERR_NAME', HOME, false);
		expect(window.urls).toEqual([PAGE]);
		expect(window.destroyed).toBe(false);
	});
});
