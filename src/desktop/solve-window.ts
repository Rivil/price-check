// The window in which the user answers an Amazon captcha the app could not
// (09-captcha-solving c-3, c-4).
//
// - Only when asked: nothing is made until openSolveWindow() is called, for a click on
//   the notification or the Solve captcha button. There is one window at most; asking
//   again brings it to the front and leaves its page, and what was typed there, alone.
// - The app never types here (c-8). It reads each page the user reaches, through
//   shop-session.ts, and hands it to the caller's judge: keep, reload or cleared.
//   Reload always loads the URL the window was opened with, once per submit, so a page
//   that keeps landing elsewhere cannot spin.
// - Locked down like the hidden browser: sandboxed, no preload, on the shop partition,
//   whose policy (browser-policy.ts) is installed and told of this window before its
//   first load. The page cannot rename the window or keep it from closing.
// - A page that does not load, or crashes, is replaced by the policy's fixed text, and
//   the window closes FAILED_CLOSE_MS later. Asking again meanwhile opens a new one.
// - Nothing is logged: every error here can name the page (c-7).
//
// Runs in the Electron main bundle: Electron types via `import type` only; main.ts
// passes the real BrowserWindow.
import type { BrowserWindowConstructorOptions } from 'electron';
import type { SolveJudge, SolveVerdict } from '#lib/server/browser-bridge.ts';
import {
	LOAD_FAILED_PAGE,
	type BrowserPolicy,
	type PolicyNavigationEvent,
	type TrustedWebContents
} from './browser-policy.ts';
import {
	SHOP_PARTITION,
	readPage,
	type GetShopSession,
	type ReadableContents
} from './shop-session.ts';

export const SOLVE_WINDOW_TITLE = 'Solve captcha';

/** How long the could-not-load text stays before the window closes by itself. */
export const FAILED_CLOSE_MS = 10_000;

/** Chromium's code for a load that was given up, such as one another load replaced. */
const ERR_ABORTED = -3;

/** The slice of Electron's WebContents this module uses, the policy's included. */
export type SolveWebContents = TrustedWebContents &
	ReadableContents & {
		loadURL(url: string): Promise<void>;
		getURL(): string;
		on(event: 'did-finish-load' | 'render-process-gone', listener: () => void): unknown;
		on(
			event: 'did-navigate',
			listener: (event: unknown, url: string, httpResponseCode: number) => void
		): unknown;
		on(
			event: 'did-fail-load',
			listener: (
				event: unknown,
				errorCode: number,
				errorDescription: string,
				validatedURL: string,
				isMainFrame: boolean
			) => void
		): unknown;
		on(
			event: 'will-prevent-unload',
			listener: (event: { preventDefault(): void }) => void
		): unknown;
	};

/** The slice of Electron's BrowserWindow this module uses. */
export type SolveBrowserWindow = {
	readonly webContents: SolveWebContents;
	isMinimized(): boolean;
	restore(): void;
	show(): void;
	focus(): void;
	destroy(): void;
	on(event: 'closed', listener: () => void): unknown;
	on(event: 'page-title-updated', listener: (event: { preventDefault(): void }) => void): unknown;
};

export type SolveWindowDeps = {
	BrowserWindow: new (options: BrowserWindowConstructorOptions) => SolveBrowserWindow;
	/** The shop session shared with the hidden browser. */
	shopSession: GetShopSession;
	policy: Pick<BrowserPolicy, 'allowNavigation' | 'trustWindow'>;
	/** Epoch ms. */
	now?: () => number;
};

export type SolveWindow = {
	/**
	 * Opens the window on this page, or brings the open one to the front as it is.
	 * Resolves to whether one is open, without waiting for the page: false for a URL
	 * the policy refuses and after shutdown().
	 */
	openSolveWindow(url: string, judge: SolveJudge): Promise<boolean>;
	/** When the open window was opened, in epoch ms; null with none open. */
	solveWindowOpenedAt(): number | null;
	/** Quitting: closes the window and opens none from then on. */
	shutdown(): void;
};

export function solveWindowOptions(): BrowserWindowConstructorOptions {
	return {
		width: 900,
		height: 720,
		title: SOLVE_WINDOW_TITLE,
		backgroundColor: '#ffffff',
		autoHideMenuBar: true,
		webPreferences: {
			// The same Session shopSession() returns, policy and all.
			partition: SHOP_PARTITION,
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			nodeIntegrationInSubFrames: false,
			nodeIntegrationInWorker: false,
			webviewTag: false,
			spellcheck: false
		}
	};
}

/** One window, from its construction until it is closed. */
type Opened = {
	readonly window: SolveBrowserWindow;
	readonly url: string;
	readonly judge: SolveJudge;
	readonly openedAt: number;
	/** The last main-frame page's HTTP status; null before the first page. */
	status: number | null;
	/** Counts main-frame pages, so an answer about an earlier one is known. */
	page: number;
	/** Whether a 'reload' may be acted on: once after each navigation from the page. */
	mayReload: boolean;
	/** It shows the could-not-load text, and this closes it. */
	failed: ReturnType<typeof setTimeout> | null;
};

export function createSolveWindow({
	BrowserWindow,
	shopSession,
	policy,
	now = Date.now
}: SolveWindowDeps): SolveWindow {
	let current: Opened | null = null;
	let quitting = false;

	/** Drops the window's state; the timer goes with it. Safe to repeat. */
	const forget = (opened: Opened): void => {
		if (opened.failed !== null) clearTimeout(opened.failed);
		if (current === opened) current = null;
	};

	const close = (opened: Opened): void => {
		if (current !== opened) return;
		forget(opened);
		opened.window.destroy();
	};

	/** Shows the fixed text in place of a page that is not there. */
	const fail = (opened: Opened): void => {
		if (current !== opened) return;
		// Its renderer is gone again: a blank window helps nobody.
		if (opened.failed !== null) return close(opened);
		opened.failed = setTimeout(() => close(opened), FAILED_CLOSE_MS);
		opened.window.webContents.loadURL(LOAD_FAILED_PAGE).catch(() => {
			// Not a reason to close: the late events of the load that failed may reject this
			// one while its text shows. The timer closes the window either way.
		});
	};

	const load = (opened: Opened): void => {
		opened.window.webContents.loadURL(opened.url).catch((error: unknown) => {
			// Given up for another load, or a refused redirect: the page before it is still
			// there. With no page before it the window is blank, and that is a failure.
			const aborted = (error as { errno?: unknown } | null)?.errno === ERR_ABORTED;
			if (opened.failed === null && !(aborted && opened.status !== null)) fail(opened);
		});
	};

	const judgePage = async (opened: Opened): Promise<void> => {
		const { status, page, window } = opened;
		if (current !== opened || opened.failed !== null || status === null) return;
		const url = window.webContents.getURL();
		let verdict: SolveVerdict;
		try {
			const read = await readPage(window.webContents);
			// Too large to judge. The user can still use the page, and close it.
			if ('tooLarge' in read) return;
			verdict = await opened.judge({ url, status, html: read.html });
		} catch {
			// The page went away while it was read, or the judge failed. The window stays
			// for the user, who can close it; the error may name the page, so it is dropped.
			return;
		}
		if (current !== opened) return;
		if (verdict === 'cleared') close(opened);
		// Only for the page still showing, and once per submit.
		else if (
			verdict === 'reload' &&
			opened.failed === null &&
			opened.page === page &&
			opened.mayReload
		) {
			opened.mayReload = false;
			load(opened);
		}
	};

	const open = (url: string, judge: SolveJudge): void => {
		shopSession();
		const window = new BrowserWindow(solveWindowOptions());
		const contents = window.webContents;
		const opened: Opened = {
			window,
			url,
			judge,
			openedAt: now(),
			status: null,
			page: 0,
			mayReload: false,
			failed: null
		};
		current = opened;
		policy.trustWindow(contents);

		window.on('closed', () => forget(opened));
		window.on('page-title-updated', (event) => event.preventDefault());
		// Preventing the prevention: the page has no say in whether the window closes.
		contents.on('will-prevent-unload', (event) => event.preventDefault());
		contents.on('will-navigate', (event: PolicyNavigationEvent) => {
			if (event.isMainFrame) opened.mayReload = true;
		});
		contents.on('did-navigate', (_event, _url, httpResponseCode) => {
			opened.status = httpResponseCode;
			opened.page += 1;
		});
		contents.on('did-finish-load', () => void judgePage(opened));
		// A page the user went to that did not load; load() sees to the app's own.
		contents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
			if (isMainFrame && errorCode !== ERR_ABORTED && opened.failed === null) fail(opened);
		});
		contents.on('render-process-gone', () => fail(opened));
		load(opened);
	};

	return {
		async openSolveWindow(url, judge) {
			if (quitting || !policy.allowNavigation(url, true)) return false;
			// Its text tells the user to ask again, so asking again starts afresh.
			if (current !== null && current.failed !== null) close(current);
			if (current === null) {
				open(url, judge);
			} else {
				const { window } = current;
				if (window.isMinimized()) window.restore();
				window.show();
				window.focus();
			}
			return true;
		},
		solveWindowOpenedAt: () => current?.openedAt ?? null,
		shutdown() {
			quitting = true;
			if (current !== null) close(current);
		}
	};
}
