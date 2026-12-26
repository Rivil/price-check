import type { BrowserWindow, BrowserWindowConstructorOptions, shell } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	appUrl,
	createMainWindow,
	createWindowState,
	isAppUrl,
	showWindow,
	type MainWindow,
	type NavigationEvent,
	type WindowDeps
} from './window.ts';

// Compile-time only (pnpm check): the real Electron BrowserWindow and shell must
// satisfy the structural deps main.ts passes in.
type RealDeps = { BrowserWindow: typeof BrowserWindow; shell: typeof shell };
const realDepsFit = (deps: RealDeps): WindowDeps => deps;
void realDepsFit;

const PORT = 41234;
const ORIGIN = `http://127.0.0.1:${PORT}`;

type OpenHandler = (details: { url: string }) => { action: string };
type Listener = (...args: unknown[]) => void;
type NavigationListener = (event: NavigationEvent) => void;

class FakeWindow implements MainWindow {
	static instances: FakeWindow[] = [];

	readonly options: BrowserWindowConstructorOptions;
	readonly loaded: string[] = [];
	readonly listeners = new Map<string, Listener[]>();
	readonly webListeners = new Map<string, NavigationListener[]>();
	openHandler: OpenHandler | null = null;
	destroyed = false;
	pageDestroyed = false;
	minimized = false;
	restore = vi.fn(() => {
		this.minimized = false;
	});
	show = vi.fn();
	focus = vi.fn();

	readonly webContents = {
		setWindowOpenHandler: (handler: OpenHandler) => {
			this.openHandler = handler;
		},
		on: (event: string, listener: NavigationListener) => {
			this.webListeners.set(event, [...(this.webListeners.get(event) ?? []), listener]);
		},
		isDestroyed: () => this.destroyed || this.pageDestroyed
	};

	constructor(options: BrowserWindowConstructorOptions) {
		this.options = options;
		FakeWindow.instances.push(this);
	}

	loadURL(url: string): Promise<void> {
		this.loaded.push(url);
		return Promise.resolve();
	}

	on(event: string, listener: Listener): this {
		this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
		return this;
	}

	isDestroyed(): boolean {
		return this.destroyed;
	}

	isMinimized(): boolean {
		return this.minimized;
	}

	/** What Electron does on close: 'close' (cancellable), then destroy and 'closed'. */
	close(): { prevented: boolean } {
		let prevented = false;
		const event = {
			preventDefault: () => {
				prevented = true;
			}
		};
		for (const listener of this.listeners.get('close') ?? []) listener(event);
		if (!prevented) {
			this.destroyed = true;
			for (const listener of this.listeners.get('closed') ?? []) listener();
		}
		return { prevented };
	}

	open(url: string): { action: string } {
		if (!this.openHandler) throw new Error('no window open handler set');
		return this.openHandler({ url });
	}

	navigate(event: 'will-navigate' | 'will-redirect', url: string): { prevented: boolean } {
		let prevented = false;
		const navigation: NavigationEvent = {
			url,
			preventDefault: () => {
				prevented = true;
			}
		};
		for (const listener of this.webListeners.get(event) ?? []) listener(navigation);
		return { prevented };
	}
}

function makeDeps() {
	const openExternal = vi.fn((url: string) => {
		void url;
		return Promise.resolve();
	});
	const deps: WindowDeps = { BrowserWindow: FakeWindow, shell: { openExternal } };
	return { deps, openExternal };
}

function openWindow() {
	const { deps, openExternal } = makeDeps();
	const window = createMainWindow(deps, ORIGIN) as FakeWindow;
	return { window, openExternal };
}

afterEach(() => {
	FakeWindow.instances = [];
});

describe('createMainWindow', () => {
	it('locks down webPreferences: isolated, sandboxed, no node, no webview, no preload', () => {
		const { window } = openWindow();
		const prefs = window.options.webPreferences;

		expect(prefs?.contextIsolation).toBe(true);
		expect(prefs?.sandbox).toBe(true);
		expect(prefs?.nodeIntegration).toBe(false);
		expect(prefs?.webviewTag).toBe(false);
		expect(prefs).not.toHaveProperty('preload');
	});

	it('loads the app origin', () => {
		const { window } = openWindow();

		expect(window.loaded).toEqual([ORIGIN]);
	});

	it.each(['https://www.amazon.co.uk/dp/B0X', 'https://ntfy.sh/t', 'http://shop.example/dp/B0X'])(
		'denies window.open(%s) and opens it in the default browser once',
		(url) => {
			const { window, openExternal } = openWindow();

			expect(window.open(url)).toEqual({ action: 'deny' });
			expect(openExternal).toHaveBeenCalledTimes(1);
			expect(openExternal).toHaveBeenCalledWith(url);
			expect(FakeWindow.instances).toHaveLength(1);
		}
	);

	it('denies a same-origin window.open and loads it in this window instead', () => {
		const { window, openExternal } = openWindow();

		expect(window.open(`${ORIGIN}/watches/1`)).toEqual({ action: 'deny' });
		expect(window.loaded).toEqual([ORIGIN, `${ORIGIN}/watches/1`]);
		expect(openExternal).not.toHaveBeenCalled();
		expect(FakeWindow.instances).toHaveLength(1);
	});

	describe.each([
		'file:///etc/passwd',
		'javascript:alert(1)',
		'smb://h/s',
		'ms-msdt:x',
		'not a url'
	])('the non-web URL %s', (url) => {
		it('never reaches shell.openExternal from window.open', () => {
			const { window, openExternal } = openWindow();

			expect(window.open(url)).toEqual({ action: 'deny' });
			expect(openExternal).not.toHaveBeenCalled();
			expect(window.loaded).toEqual([ORIGIN]);
		});

		it('never reaches shell.openExternal from a navigation, which is prevented', () => {
			const { window, openExternal } = openWindow();

			expect(window.navigate('will-navigate', url).prevented).toBe(true);
			expect(openExternal).not.toHaveBeenCalled();
		});
	});

	it.each(['https://evil.example/', `http://127.0.0.1:${PORT + 1}/`, `https://127.0.0.1:${PORT}/`])(
		'prevents an off-origin will-navigate to %s',
		(url) => {
			const { window } = openWindow();

			expect(window.navigate('will-navigate', url).prevented).toBe(true);
		}
	);

	it.each(['https://www.amazon.co.uk/dp/B0X', 'http://shop.example/dp/B0X'])(
		'hands an off-origin link navigation to %s to the default browser',
		(url) => {
			const { window, openExternal } = openWindow();

			expect(window.navigate('will-navigate', url).prevented).toBe(true);
			expect(openExternal).toHaveBeenCalledTimes(1);
			expect(openExternal).toHaveBeenCalledWith(url);
		}
	);

	it('lets a same-origin navigation through', () => {
		const { window, openExternal } = openWindow();

		expect(window.navigate('will-navigate', `${ORIGIN}/watches/1`).prevented).toBe(false);
		expect(openExternal).not.toHaveBeenCalled();
	});

	it('prevents an off-origin redirect and lets a same-origin one through', () => {
		const { window, openExternal } = openWindow();

		expect(window.navigate('will-redirect', 'https://evil.example/').prevented).toBe(true);
		expect(window.navigate('will-redirect', `${ORIGIN}/watches/1`).prevented).toBe(false);
		expect(openExternal).not.toHaveBeenCalled();
	});

	it('never cancels close: the window is destroyed', () => {
		const { window } = openWindow();

		expect(window.close().prevented).toBe(false);
		expect(window.isDestroyed()).toBe(true);
	});
});

describe('isAppUrl', () => {
	it('matches only the exact scheme, host and port', () => {
		expect(isAppUrl(`${ORIGIN}/a?b=1`, ORIGIN)).toBe(true);
		expect(isAppUrl(`http://localhost:${PORT}/`, ORIGIN)).toBe(false);
		expect(isAppUrl(`http://127.0.0.1:${PORT}.evil.example/`, ORIGIN)).toBe(false);
		expect(isAppUrl('about:blank', ORIGIN)).toBe(false);
	});
});

describe('showWindow', () => {
	it('creates the window when none was created yet', () => {
		const { deps } = makeDeps();
		const state = createWindowState(deps, ORIGIN);

		const window = showWindow(state) as FakeWindow;

		expect(FakeWindow.instances).toEqual([window]);
		expect(state.window).toBe(window);
		expect(window.show).toHaveBeenCalledTimes(1);
		expect(window.focus).toHaveBeenCalledTimes(1);
	});

	it('creates exactly one new window after the old one was closed', () => {
		const { deps } = makeDeps();
		const state = createWindowState(deps, ORIGIN);
		const first = showWindow(state) as FakeWindow;
		first.close();

		const second = showWindow(state) as FakeWindow;

		expect(FakeWindow.instances).toEqual([first, second]);
		expect(second).not.toBe(first);
		expect(state.window).toBe(second);
		expect(second.loaded).toEqual([ORIGIN]);
		expect(second.show).toHaveBeenCalledTimes(1);
	});

	it('recreates a window destroyed without a closed event reaching it', () => {
		const { deps } = makeDeps();
		const state = createWindowState(deps, ORIGIN);
		const first = showWindow(state) as FakeWindow;
		first.destroyed = true;

		showWindow(state);

		expect(FakeWindow.instances).toHaveLength(2);
	});

	it('restores a minimised window instead of creating another', () => {
		const { deps } = makeDeps();
		const state = createWindowState(deps, ORIGIN);
		const window = showWindow(state) as FakeWindow;
		window.minimized = true;

		expect(showWindow(state)).toBe(window);
		expect(window.restore).toHaveBeenCalledTimes(1);
		expect(window.show).toHaveBeenCalledTimes(2);
		expect(window.focus).toHaveBeenCalledTimes(2);
		expect(FakeWindow.instances).toHaveLength(1);
	});

	it('only shows and focuses a visible window', () => {
		const { deps } = makeDeps();
		const state = createWindowState(deps, ORIGIN);
		const window = showWindow(state) as FakeWindow;

		expect(showWindow(state)).toBe(window);
		expect(window.restore).not.toHaveBeenCalled();
		expect(FakeWindow.instances).toHaveLength(1);
	});
});

describe('showWindow with a path', () => {
	const PATH = '/watches/w1';
	const TARGET = `${ORIGIN}${PATH}`;
	const OFF_ORIGIN_PATHS = [
		'//evil.example/x',
		'https://evil.example/',
		'/\\evil.example',
		`http://127.0.0.1:${PORT + 1}/watches/w1`,
		'javascript:alert(1)',
		'http://['
	];

	it('loads the path as the only page of a window never created yet', () => {
		const { deps } = makeDeps();
		const state = createWindowState(deps, ORIGIN);

		const window = showWindow(state, PATH) as FakeWindow;

		expect(window.loaded).toEqual([TARGET]);
		expect(FakeWindow.instances).toEqual([window]);
		expect(window.show).toHaveBeenCalledTimes(1);
		expect(window.focus).toHaveBeenCalledTimes(1);
	});

	it('loads the path as the only page of a window recreated after close', () => {
		const { deps } = makeDeps();
		const state = createWindowState(deps, ORIGIN);
		(showWindow(state) as FakeWindow).close();

		const second = showWindow(state, PATH) as FakeWindow;

		expect(FakeWindow.instances).toHaveLength(2);
		expect(second.loaded).toEqual([TARGET]);
	});

	it('loads the path as the only page of a window destroyed without a closed event', () => {
		const { deps } = makeDeps();
		const state = createWindowState(deps, ORIGIN);
		(showWindow(state) as FakeWindow).destroyed = true;

		const second = showWindow(state, PATH) as FakeWindow;

		expect(FakeWindow.instances).toHaveLength(2);
		expect(second.loaded).toEqual([TARGET]);
	});

	// Electron destroys a closing window's page before the window itself.
	it('replaces a window whose page is already destroyed', () => {
		const { deps } = makeDeps();
		const state = createWindowState(deps, ORIGIN);
		const closing = showWindow(state) as FakeWindow;
		closing.pageDestroyed = true;

		const second = showWindow(state, PATH) as FakeWindow;

		expect(FakeWindow.instances).toEqual([closing, second]);
		expect(closing.loaded).toEqual([ORIGIN]);
		expect(second.loaded).toEqual([TARGET]);
		// The old window's late 'closed' leaves the new one in place.
		closing.close();
		expect(showWindow(state)).toBe(second);
	});

	it('restores a minimised window, loads the path once, then shows and focuses it', () => {
		const { deps } = makeDeps();
		const state = createWindowState(deps, ORIGIN);
		const window = showWindow(state) as FakeWindow;
		window.minimized = true;

		expect(showWindow(state, PATH)).toBe(window);
		expect(window.restore).toHaveBeenCalledTimes(1);
		expect(window.loaded).toEqual([ORIGIN, TARGET]);
		expect(window.show).toHaveBeenCalledTimes(2);
		expect(window.focus).toHaveBeenCalledTimes(2);
		expect(window.restore.mock.invocationCallOrder[0]).toBeLessThan(
			window.show.mock.invocationCallOrder[1]
		);
		expect(FakeWindow.instances).toHaveLength(1);
	});

	it('loads the path in a visible window without restoring it', () => {
		const { deps } = makeDeps();
		const state = createWindowState(deps, ORIGIN);
		const window = showWindow(state) as FakeWindow;

		expect(showWindow(state, PATH)).toBe(window);
		expect(window.restore).not.toHaveBeenCalled();
		expect(window.loaded).toEqual([ORIGIN, TARGET]);
		expect(FakeWindow.instances).toHaveLength(1);
	});

	it.each([false, true])(
		'never reloads a live window when no path is given (minimised: %s)',
		(minimized) => {
			const { deps } = makeDeps();
			const state = createWindowState(deps, ORIGIN);
			const window = showWindow(state, PATH) as FakeWindow;
			window.minimized = minimized;

			showWindow(state);

			expect(window.loaded).toEqual([TARGET]);
			expect(window.show).toHaveBeenCalledTimes(2);
		}
	);

	describe.each(OFF_ORIGIN_PATHS)('the off-origin path %s', (path) => {
		it('resolves to the app origin', () => {
			expect(appUrl(ORIGIN, path)).toBe(ORIGIN);
		});

		it('loads only the origin in a new window', () => {
			const { deps } = makeDeps();
			const state = createWindowState(deps, ORIGIN);

			const window = showWindow(state, path) as FakeWindow;

			expect(window.loaded).toEqual([ORIGIN]);
		});

		it('loads only the origin in a live window', () => {
			const { deps } = makeDeps();
			const state = createWindowState(deps, ORIGIN);
			const window = showWindow(state) as FakeWindow;

			showWindow(state, path);

			expect(window.loaded).toEqual([ORIGIN, ORIGIN]);
		});
	});

	it.each([
		['/', `${ORIGIN}/`],
		['/account/alerts', `${ORIGIN}/account/alerts`],
		[`${ORIGIN}/watches/7`, `${ORIGIN}/watches/7`]
	])('resolves the same-origin path %s to %s', (path, url) => {
		expect(appUrl(ORIGIN, path)).toBe(url);
	});
});
