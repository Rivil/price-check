// How a stored watch reads on a page: one view shape for the watchlist and the
// watch page, built on the server so dates render the same for every viewer.
import { formatPence } from './money.ts';

export type WatchRow = {
	id: string;
	canonicalUrl: string;
	title: string | null;
	imageUrl: string | null;
	pricePence: number | null;
	targetPence: number | null;
	lastCheckedAt: Date | null;
	lastCheckReason: string | null;
	lastCheckMessage: string | null;
};

/**
 * Whether this is the desktop app, and whether a captcha waits for the user there. In
 * the desktop app a watch reads as blocked only while one does (c-5). Left out, or
 * outside the desktop app, a stored 'blocked' always reads as blocked.
 */
export type CaptchaState = { desktop: boolean; captchaWaiting: boolean };

const NO_CAPTCHA_STATE: CaptchaState = { desktop: false, captchaWaiting: false };

export type WatchView = {
	id: string;
	/** The product title, or its canonical URL until a check has named it. */
	label: string;
	canonicalUrl: string;
	imageUrl: string | null;
	price: string | null;
	target: string | null;
	checkedAt: string | null;
	/** Set when the last check failed, so that the price is only the last known one. */
	failure: { reason: string; label: string; message: string } | null;
	/** The latest check succeeded with a price at or below a set target. */
	atOrBelowTarget: boolean;
};

const REASON_LABELS: Record<string, string> = {
	blocked: 'Blocked by Amazon',
	unavailable: 'Currently unavailable',
	parse_failed: "Couldn't read the page",
	fetch_failed: "Couldn't reach Amazon",
	not_found: 'Page not found',
	variant_required: 'Pick a size or colour',
	unsupported: 'Unsupported link'
};

/** A stored 'blocked' whose captcha is gone: the next pass checks the watch again. */
const WAITING_LABEL = 'Waiting for its next check';
const PAUSED = 'checks are paused until the captcha is solved';

/** A 5-minute tick at ~6s spacing takes about 30 minutes to clear 300 due watches. */
export const OVERDUE_GRACE_MS = 60 * 60 * 1000;

const CHECKED_AT = new Intl.DateTimeFormat('en-GB', {
	dateStyle: 'medium',
	timeStyle: 'short',
	timeZone: 'Europe/London'
});

/** '1 Nov 2026, 09:30' in UK time. */
export function formatCheckedAt(at: Date): string {
	return CHECKED_AT.format(at);
}

/** A failure reason as a person reads it; an unknown reason stays as stored. */
export function failureLabel(reason: string): string {
	return REASON_LABELS[reason] ?? reason;
}

/** Whether this watch's last check met a captcha that no longer waits for the user. */
function isCaptchaGone(reason: string | null, { desktop, captchaWaiting }: CaptchaState): boolean {
	return desktop && !captchaWaiting && reason === 'blocked';
}

export type CheckStatus = {
	text: string;
	overdue: boolean;
	failed: boolean;
	/** When the scheduler next counts this watch as due; null before its first check. */
	nextDueAt: Date | null;
};

/**
 * What a card says about its checks. Next due is the scheduler's own sum (dueWatches):
 * a last check in the future, left by a clock set back, is due now. A check only reads
 * as overdue past the grace (decision overdue_grace). While a captcha waits, a due watch
 * is paused, not overdue; once it is gone, a blocked watch is due at once.
 */
export function checkStatus(
	row: Pick<WatchRow, 'lastCheckedAt' | 'lastCheckReason'>,
	now: Date,
	intervalMs: number,
	captcha: CaptchaState = NO_CAPTCHA_STATE
): CheckStatus {
	const { lastCheckedAt, lastCheckReason: reason } = row;
	const checked = lastCheckedAt && `Checked ${formatCheckedAt(lastCheckedAt)}`;
	if (isCaptchaGone(reason, captcha)) {
		const text = checked === null ? WAITING_LABEL : `${WAITING_LABEL} · ${checked}`;
		return { text, overdue: false, failed: false, nextDueAt: now };
	}

	const nextDueAt =
		lastCheckedAt &&
		(lastCheckedAt.getTime() > now.getTime()
			? now
			: new Date(lastCheckedAt.getTime() + intervalMs));
	const held = captcha.desktop && captcha.captchaWaiting;
	const paused =
		held && (nextDueAt === null || reason === 'blocked' || now.getTime() >= nextDueAt.getTime());
	const overdue =
		!paused && nextDueAt !== null && now.getTime() > nextDueAt.getTime() + OVERDUE_GRACE_MS;

	let schedule = 'Not checked yet';
	if (paused) {
		schedule = `${checked ?? schedule} · ${PAUSED}`;
	} else if (nextDueAt) {
		const next = overdue ? 'next check overdue, was due' : 'next check due';
		schedule = `${checked} · ${next} ${formatCheckedAt(nextDueAt)}`;
	}

	return {
		text: reason === null ? schedule : `Last check failed: ${failureLabel(reason)} · ${schedule}`,
		overdue,
		failed: reason !== null,
		nextDueAt
	};
}

/** True only for a successful latest check whose price is at or below a set target. */
export function isAtOrBelowTarget(
	row: Pick<WatchRow, 'pricePence' | 'targetPence' | 'lastCheckReason'>
): boolean {
	return (
		row.lastCheckReason === null &&
		row.pricePence !== null &&
		row.targetPence !== null &&
		row.pricePence <= row.targetPence
	);
}

/** The view's failure. The label of a captcha that is gone never says blocked. */
function failureOf(row: WatchRow, captcha: CaptchaState): WatchView['failure'] {
	const reason = row.lastCheckReason;
	if (reason === null) return null;
	if (isCaptchaGone(reason, captcha)) {
		return { reason: 'waiting', label: WAITING_LABEL, message: '' };
	}
	return { reason, label: failureLabel(reason), message: row.lastCheckMessage ?? '' };
}

export function toWatchView(row: WatchRow, captcha: CaptchaState = NO_CAPTCHA_STATE): WatchView {
	return {
		id: row.id,
		label: row.title ?? row.canonicalUrl,
		canonicalUrl: row.canonicalUrl,
		imageUrl: row.imageUrl,
		price: row.pricePence === null ? null : formatPence(row.pricePence),
		target: row.targetPence === null ? null : formatPence(row.targetPence),
		checkedAt: row.lastCheckedAt === null ? null : formatCheckedAt(row.lastCheckedAt),
		failure: failureOf(row, captcha),
		atOrBelowTarget: isAtOrBelowTarget(row)
	};
}
