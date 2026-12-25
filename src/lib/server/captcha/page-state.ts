// What the watchlist and the watch page share about a waiting captcha: whether to show
// the notice, and what its Solve captcha button does (09-captcha-solving c-3, c-5). Also
// whether to say that the app opens no Amazon pages in this launch.
import type { CaptchaState } from '../../watch-view.ts';
import { readBrowserBridge, readBrowserOff } from '../browser-bridge.ts';
import type { Db } from '../db/client.ts';
import { AMAZON_UK } from '../shops/amazon/adapter.ts';
import { openSolveWindow } from './solve-window.ts';
import { captchaGate } from './wait.ts';

export const NOT_OPENED_MESSAGE = 'The captcha window did not open. Try again.';

const isWaiting = async (db: Db) => (await captchaGate(db).readWait(AMAZON_UK)) !== null;

/** Whether main left the browser out because Chromium's sandbox is off (SandboxNotice). */
export const isSandboxOff = (): boolean => readBrowserOff() === 'no_sandbox';

/**
 * How the pages read a blocked watch. Without a browser, outside the desktop app or with
 * the sandbox off, no captcha waits, a wait stored by an earlier launch included.
 */
export async function captchaState(db: Db): Promise<CaptchaState> {
	const desktop = readBrowserBridge() !== undefined;
	return { desktop, captchaWaiting: desktop && (await isWaiting(db)) };
}

/**
 * The Solve captcha button: opens the window on the stored wait's page. Returns what to
 * tell the user, or null when there is nothing to say: the window is open, or the
 * captcha was solved since the page was shown, and the button goes with the reload.
 */
export async function solveCaptcha(db: Db): Promise<string | null> {
	if ((await openSolveWindow(db)) === null) return null;
	return (await captchaState(db)).captchaWaiting ? NOT_OPENED_MESSAGE : null;
}
