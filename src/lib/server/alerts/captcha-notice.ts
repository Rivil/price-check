// The one desktop notification that a captcha waits for the user (09-captcha-solving
// c-2, c-3). It is not a routed alert: it goes out whenever the Desktop channel is on,
// whatever its two boxes say, since a waiting captcha stops every price alert (decision
// captcha_notice_switch). alerts.ts keeps the desktop's own failed-check alert out of
// its way.
//
// The text is fixed: it names no product, address or anything from the page (c-7).
import { and, eq } from 'drizzle-orm';
import { readBrowserBridge } from '../browser-bridge.ts';
import { captchaGate } from '../captcha/wait.ts';
import type { Db } from '../db/client.ts';
import { notifyChannel } from '../db/schema.ts';
import { formatError } from '../error-log.ts';
import type { DesktopNotice, DesktopNotifier } from '../notify-bridge.ts';
import { AMAZON_UK } from '../shops/amazon/adapter.ts';

export const CAPTCHA_NOTICE_TITLE = 'Amazon needs you to solve a captcha';
export const CAPTCHA_NOTICE_BODY =
	'Price checks are paused until you do. Click here to open the captcha.';

/** The send under way per database: a call that overlaps it joins it. */
const sending = new WeakMap<Db, Promise<void>>();

async function desktopIsOn(db: Db): Promise<boolean> {
	const rows = await db
		.select({ kind: notifyChannel.kind })
		.from(notifyChannel)
		.where(and(eq(notifyChannel.kind, 'desktop'), eq(notifyChannel.enabled, true)));
	return rows.length > 0;
}

/** Whether the OS accepted the notice. Never rejects. */
async function show(notifier: DesktopNotifier, notice: DesktopNotice): Promise<boolean> {
	try {
		const result = await notifier.show(notice);
		if (result.ok) return true;
		console.error(`[captcha] the notice was not shown: ${result.reason}`);
	} catch (error) {
		console.error(`[captcha] the notice was not shown: ${formatError(error)}`);
	}
	return false;
}

async function send(
	db: Db,
	notifier: DesktopNotifier,
	openCaptcha: () => Promise<string | null>
): Promise<void> {
	// No browser, so no window to solve it in: the wait stays, for a launch that has one.
	if (readBrowserBridge() === undefined) return;
	const gate = captchaGate(db);
	let wait = await gate.readWait(AMAZON_UK);
	while (wait !== null && wait.notifiedAt === null && (await desktopIsOn(db))) {
		const shown = await show(notifier, {
			title: CAPTCHA_NOTICE_TITLE,
			body: CAPTCHA_NOTICE_BODY,
			clickPath: () => openCaptcha()
		});
		// Read again: a captcha solved while the notice was on its way may have been
		// followed by a new one, which is owed its own notice and must not be marked.
		const current = await gate.readWait(AMAZON_UK);
		if (current?.startedAt.getTime() === wait.startedAt.getTime()) {
			if (shown) await gate.markNotified(AMAZON_UK, new Date());
			return;
		}
		wait = current;
	}
}

/**
 * Tells the user about the waiting captcha, unless they were told already, nothing
 * waits, the Desktop channel is off or there is no browser to solve it in. Safe to call
 * at any time and as often as wanted: a notice that was not shown, or whose showing could
 * not be saved, is sent by the next call. A click, and nothing else, calls openCaptcha,
 * which resolves to where the app window goes, or null to leave it as it is. Never rejects.
 */
export function sendCaptchaNotice(
	db: Db,
	notifier: DesktopNotifier,
	openCaptcha: () => Promise<string | null>
): Promise<void> {
	const underWay = sending.get(db);
	if (underWay !== undefined) return underWay;
	const current = send(db, notifier, openCaptcha)
		.catch((error) => console.error(`[captcha] the notice failed: ${formatError(error)}`))
		.finally(() => sending.delete(db));
	sending.set(db, current);
	return current;
}
