// Decides what happens to each error and each failed check (07-error-reporting c-1, c-3,
// c-4, c-5, c-9, c-10, c-11, c-13). This is the consent boundary: the only caller of
// client.send in the app. Nothing leaves the machine unless the answer is "yes" at the
// moment of sending.
//
// Every report is built and logged for the diagnostics file, whatever the answer. Then it
// is sent only if there is an address, consent, and room in the limits, and consent still
// stands directly before the send. That last check and the send must stay next to each
// other with no await between them.
//
// - Consent covers what happens from then on. Nothing is kept to be sent later, and an
//   error seen before the "yes" stays unsent if it turns up again after it.
// - Withdrawing aborts what is under way. Each "yes" starts with a fresh signal.
// - The limits count a report before it is sent, on disk. One that is then dropped stays
//   counted, and its streak stays marked: that watch is not reported for the same failure
//   until it recovers or the app is updated (decision no_offline_queue).
// - A captcha the app solved is no failure. It is only logged for the diagnostics
//   (09-captcha-solving c-7) and never gets to the limits or the client.
//
// Reporting must never cause an error or another report. Nothing here throws into a
// caller, waits or retries. No error's text is logged.
//
// Runs in the Electron main bundle: no $app/* imports, no electron import.
import { randomBytes } from 'node:crypto';
import type { ReportBridge } from '#lib/server/report-bridge.ts';
import type { ReportClient } from './report-client.ts';
import type { ReportConsent } from './report-consent.ts';
import {
	checkEvent,
	errorEvent,
	REPORTED_KINDS,
	type ReportContext,
	type ReportEvent
} from './report-event.ts';
import { reportStreakKey, type ReportLimits, type Reservation } from './report-limits.ts';
import type { ReportLog } from './report-log.ts';

export type ReporterContext = {
	/** app.getVersion(). */
	appVersion: string;
	/** process.platform. */
	os: string;
	/** process.arch. */
	arch: string;
	/** As in ReportRoots (report-frames.ts). */
	appRoot: string;
	serverCwd: string;
	/**
	 * The app page's origin, or null before the server has a port. Read for every event,
	 * because the reporter exists first.
	 */
	pageOrigin(): string | null;
	now(): Date;
};

export type ReporterOptions = {
	consent: ReportConsent;
	limits: ReportLimits;
	log: ReportLog;
	/** Null in a build without a report address, which never sends. */
	client: ReportClient | null;
	context: ReporterContext;
};

export type Reporter = ReportBridge & {
	/** Keeps an error for the diagnostics and never sends it. For startup failures. */
	recordOnly(error: unknown): void;
	/** Aborts what is being sent and sends nothing more. Waits for nothing. */
	stop(): void;
};

export function createReporter({
	consent,
	limits,
	log,
	client,
	context
}: ReporterOptions): Reporter {
	// By object, not by text: two errors that read the same are two errors.
	const seen = new WeakSet<object>();
	let sending = new AbortController();
	let stopped = false;
	let failureLogged = false;

	consent.onWithdrawn(() => {
		const withdrawn = sending;
		// Replaced now, not at the next "yes", so that no later send can get the old one.
		sending = new AbortController();
		withdrawn.abort();
	});

	/**
	 * Logs that a report was lost, without the error, whose text could be anything. Once per
	 * run: should this line itself cause an error that is reported, the next failure must not
	 * write another.
	 */
	function dropped(): void {
		if (failureLogged) return;
		failureLogged = true;
		console.warn('[desktop] an error report could not be made or sent');
	}

	function guarded(report: () => void): void {
		try {
			report();
		} catch {
			// Not the caller's problem, and not to be reported: that could go on forever.
			dropped();
		}
	}

	/**
	 * True for an error object that was here before. The updater both emits and rejects with
	 * one error, and a server error can surface twice. Primitives can't be told apart.
	 */
	function isRepeat(error: unknown): boolean {
		if (typeof error !== 'function' && (typeof error !== 'object' || error === null)) return false;
		if (seen.has(error)) return true;
		seen.add(error);
		return false;
	}

	function pageOrigin(): string | null {
		try {
			return context.pageOrigin();
		} catch {
			// Treated as not known yet: the report only loses its page frames.
			return null;
		}
	}

	function eventContext(): ReportContext {
		const { appVersion, os, arch, appRoot, serverCwd } = context;
		return {
			appVersion,
			os,
			arch,
			// The builder uses the origin for page errors only.
			roots: { appRoot, serverCwd, pageOrigin: pageOrigin() },
			// Only random, so it says nothing about the machine or other reports.
			eventId: randomBytes(16).toString('hex'),
			now: context.now()
		};
	}

	function trySend(event: ReportEvent, reservation: Reservation): void {
		// Before the limits, so that without consent nothing is counted.
		if (client === null || stopped || !consent.granted()) return;
		if (!limits.reserve(reservation)) return;
		// Asked again, because anything may have run since. Keep these two lines together.
		if (!consent.granted()) return;
		client.send(event, sending.signal).catch(dropped);
	}

	return {
		status: () => ({ available: client !== null, answer: consent.answer() }),
		// A "no" counts before this returns: consent.set is called in the caller's turn.
		setAnswer: async (answer) => client !== null && consent.set(answer),
		reportError(source, error) {
			guarded(() => {
				if (isRepeat(error)) return;
				const event = errorEvent(source, error, eventContext());
				log.add(event);
				trySend(event, { kind: source, streakKey: null });
			});
		},
		checkSettled(check) {
			// Guarded on its own: if this fails, the check's own outcome still counts.
			guarded(() => {
				if (check.captcha !== 'solved') return;
				// Without shop or product: the entry says that a captcha was solved, no more.
				const event = checkEvent(
					{ ok: false, watchId: null, reason: 'blocked', stage: 'captcha_solved' },
					eventContext()
				);
				log.add(event);
			});
			guarded(() => {
				if (check.ok) {
					// Without consent too. It only ever removes a mark, and a watch that recovered
					// in the meantime must be reported again after a later "yes".
					limits.succeeded(check.watchId);
					return;
				}
				const kind = REPORTED_KINDS.find((reported) => reported === check.reason);
				if (kind === undefined) return;
				const event = checkEvent(check, eventContext());
				log.add(event);
				const { watchId, stage = 'unknown' } = check;
				const streakKey = watchId === null ? null : reportStreakKey(watchId, kind, stage);
				trySend(event, { kind, streakKey });
			});
		},
		// Not guarded: the user asked for this file, and has to be told if it fails.
		diagnostics: () => log.text(),
		recordOnly(error) {
			guarded(() => {
				// Marked as seen too, so that it isn't sent if it is also reported.
				if (isRepeat(error)) return;
				log.add(errorEvent('main', error, eventContext()));
			});
		},
		stop() {
			stopped = true;
			sending.abort();
		}
	};
}
