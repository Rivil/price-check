// The hand-off for the fallback browser, on report-bridge's pattern: the Electron main
// process publishes its hidden browser before it imports the server handler, and the
// Amazon adapter reads it on each check. Two bundles hold two copies of this module,
// so the bridge and the lane live on globalThis under registry symbols both copies
// resolve to the same keys. No imports at all: main bundles this file and refuses
// $app/* and libsql, and the server bundle must never pull in electron.

const BROWSER_KEY = Symbol.for('price-check.browser');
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

/** What main publishes: one hidden browser, loading one page at a time. */
export type BrowserBridge = {
	load(url: string, options: BrowserLoadOptions): Promise<BrowserPage>;
};

type BrowserHolder = { [BROWSER_KEY]?: BrowserBridge; [LANE_KEY]?: Promise<void> };

/** Publishes main's browser; called before main imports the server handler. */
export function publishBrowserBridge(bridge: BrowserBridge): void {
	(globalThis as BrowserHolder)[BROWSER_KEY] = bridge;
}

/**
 * The published browser, or undefined outside Electron (pnpm dev, browser e2e), where
 * a bot wall stays recorded as blocked.
 */
export function readBrowserBridge(): BrowserBridge | undefined {
	return (globalThis as BrowserHolder)[BROWSER_KEY];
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
