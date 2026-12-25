// The hand-off for the fallback browser, on report-bridge's pattern: the Electron main
// process publishes its hidden browser before it imports the server handler, and the
// Amazon adapter reads it on each check. Two bundles hold two copies of this module,
// so the bridge and the lane live on globalThis under registry symbols both copies
// resolve to the same keys. No imports at all: main bundles this file and refuses
// $app/* and libsql, and the server bundle must never pull in electron.

const BROWSER_KEY = Symbol.for('price-check.browser');
const OFF_KEY = Symbol.for('price-check.browser-off');
const LANE_KEY = Symbol.for('price-check.browser-lane');

/** Why the browser gave no page. A closed list: the adapter maps each to a failure. */
export type BrowserRefusal = 'off_site' | 'too_large' | 'stopped' | 'crashed';

/** A loaded main-frame page, or the browser's refusal to give one. */
export type BrowserPage =
	{ url: string; status: number; html: string } | { refused: BrowserRefusal };

export type BrowserLoadOptions = {
	/** Sent as the Referer, as the plain fetch does on a wall's click-through. */
	referer?: string;
	/** Aborted when the load's time is up or the app quits; the load then stops. */
	signal: AbortSignal;
};

/**
 * What main read in a captcha image: six letters, or that it could not read them, or
 * the browser's refusal. The image is fetched and matched in main, so neither it, its
 * pixels nor any free text ever crosses the bridge (c-1, c-7).
 */
export type CaptchaReading =
	{ answer: string } | { unreadable: true } | { refused: BrowserRefusal };

/**
 * What the solve window does with a page the user reached in it: leave it alone, load
 * the URL it was opened with again (never the current page), or close, as the captcha
 * is gone.
 */
export type SolveVerdict = 'keep' | 'reload' | 'cleared';

/** Asked about each page the solve window finishes loading. */
export type SolveJudge = (page: {
	url: string;
	status: number;
	html: string;
}) => Promise<SolveVerdict>;

/**
 * What main publishes: one hidden browser, loading one page at a time, and the captcha
 * parts. Those are optional: without them a captcha is left recorded as blocked.
 */
export type BrowserBridge = {
	load(url: string, options: BrowserLoadOptions): Promise<BrowserPage>;
	/** Fetches one captcha image and matches its letters on this device. */
	readCaptcha?(url: string, options: BrowserLoadOptions): Promise<CaptchaReading>;
	/** Opens the solve window, or focuses the open one. Resolves to whether one is open. */
	openSolveWindow?(url: string, judge: SolveJudge): Promise<boolean>;
	/** When the open solve window was opened, in epoch ms; null with none open. */
	solveWindowOpenedAt?(): number | null;
};

/** Why main publishes no browser in this launch: Chromium's sandbox is switched off. */
export type BrowserOff = 'no_sandbox';

type BrowserHolder = {
	[BROWSER_KEY]?: BrowserBridge;
	[OFF_KEY]?: BrowserOff;
	[LANE_KEY]?: Promise<void>;
};

/** Publishes main's browser; called before main imports the server handler. */
export function publishBrowserBridge(bridge: BrowserBridge): void {
	(globalThis as BrowserHolder)[BROWSER_KEY] = bridge;
}

/**
 * The published browser, or undefined where a bot wall stays recorded as blocked:
 * outside Electron (pnpm dev, browser e2e), and in a launch whose browser is off.
 */
export function readBrowserBridge(): BrowserBridge | undefined {
	return (globalThis as BrowserHolder)[BROWSER_KEY];
}

/** Publishes why there is no browser, in place of one; called before the same import. */
export function publishBrowserOff(reason: BrowserOff): void {
	(globalThis as BrowserHolder)[OFF_KEY] = reason;
}

/** Why main published no browser, or undefined when it did, and outside Electron. */
export function readBrowserOff(): BrowserOff | undefined {
	return (globalThis as BrowserHolder)[OFF_KEY];
}

/**
 * Runs fn holding the one browser, after every earlier caller has let go: one check's
 * whole browser phase (load, press, reload) runs before the next check's starts, in
 * the order they asked. Resolves or rejects with fn's result. fn's own failure, thrown
 * or rejected, still lets the next caller in. A fn that never settles holds the lane,
 * so each load inside it must carry its own time limit.
 */
export async function withBrowser<T>(fn: () => T | Promise<T>): Promise<T> {
	const holder = globalThis as BrowserHolder;
	// Taken and replaced before the first await, so the queue order is the call order.
	const ahead = holder[LANE_KEY] ?? Promise.resolve();
	let release!: () => void;
	holder[LANE_KEY] = new Promise<void>((resolve) => {
		release = resolve;
	});
	// Never rejects: each link is a plain promise resolved by its holder's finally.
	await ahead;
	try {
		return await fn();
	} finally {
		release();
	}
}
