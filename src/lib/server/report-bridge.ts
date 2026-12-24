// The hand-off for error reports, on notify-bridge's pattern: the Electron main
// process publishes the reporter before it imports the server handler, and the
// server's checks, scheduler, routes and settings page read it. Two bundles hold two
// copies of this module, so the bridge lives on globalThis under a registry symbol
// both copies resolve to the same key. Only a type import, which leaves nothing at
// runtime: main bundles this file, and it refuses $app/* and libsql, and the server
// bundle must never pull in electron.
import type { AdapterStage, CaptchaOutcome, FailureReason } from './shops/types.ts';

const REPORTS_KEY = Symbol.for('price-check.reports');

/** Whether this build can send reports, and what the user answered. */
export type ReportStatus = { available: boolean; answer: 'unset' | 'yes' | 'no' };

/** Where an unexpected error came from. */
export type ReportErrorSource = 'main' | 'server' | 'page' | 'scheduler' | 'updater';

/**
 * A finished check. No message, title or URL on purpose: they can hold personal data.
 * Build it field by field: the compiler lets a spread CheckFailure through, message
 * included. shop and productId are missing when the link never led to a product,
 * watchId is null before the watch exists. captcha says what became of one, never what
 * it showed or what was answered.
 */
export type SettledCheck =
	| { ok: true; watchId: string; captcha?: CaptchaOutcome }
	| {
			ok: false;
			watchId: string | null;
			shop?: string;
			productId?: string;
			reason: FailureReason;
			stage?: AdapterStage;
			captcha?: CaptchaOutcome;
	  };

/** What main publishes. Consent, limits and sending are all on its side. */
export type ReportBridge = {
	status(): ReportStatus;
	/** Resolves to whether the answer was saved. */
	setAnswer(answer: 'yes' | 'no'): Promise<boolean>;
	reportError(source: ReportErrorSource, error: unknown): void;
	checkSettled(check: SettledCheck): void;
	/** The diagnostics file's text. */
	diagnostics(): string;
};

type ReportsHolder = { [REPORTS_KEY]?: ReportBridge };

/** Publishes main's reporter; called before main imports the server handler. */
export function publishReportBridge(bridge: ReportBridge): void {
	(globalThis as ReportsHolder)[REPORTS_KEY] = bridge;
}

/** The published bridge, or undefined outside Electron (pnpm dev, browser e2e). */
export function readReportBridge(): ReportBridge | undefined {
	return (globalThis as ReportsHolder)[REPORTS_KEY];
}

/** Reports an unexpected error. Does nothing without a bridge; never throws. */
export function reportError(source: ReportErrorSource, error: unknown): void {
	void guarded((bridge) => bridge.reportError(source, error));
}

/** Reports how a check ended. Does nothing without a bridge; never throws. */
export function reportCheckSettled(check: SettledCheck): void {
	void guarded((bridge) => bridge.checkSettled(check));
}

/**
 * Calls the bridge at once, inside the caller's turn. Async only for the await: a
 * method typed void may still return a promise, and its rejection has to land in the
 * catch too. The helpers drop the promise, so no caller waits on it.
 */
async function guarded(call: (bridge: ReportBridge) => unknown): Promise<void> {
	try {
		const bridge = readReportBridge();
		if (bridge) await call(bridge);
	} catch {
		// Dropped on purpose. The caller is a check or an error handler, which must carry
		// on as if reporting didn't exist. Reporting this failure would loop, and logging
		// it would add a line per check while the bridge is broken.
	}
}
