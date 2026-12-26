// The server's side of the solve window: which page it opens, and what each page the
// user reaches there means (09-captcha-solving c-3, c-4). Main owns the window itself
// and asks the judge below about every page it loads.
//
// Only a page that proves Amazon asks for no captcha ends the wait. The order then
// matters: the wait is deleted, a pass is asked for, and only then is the window told
// to close, so a window that closed by itself always means that checks go on.
import { parse } from 'node-html-parser';
import { readBrowserBridge, type SolveJudge, type SolveVerdict } from '../browser-bridge.ts';
import type { Db } from '../db/client.ts';
import { formatError } from '../error-log.ts';
import { readRuntime } from '../runtime-bridge.ts';
import { AMAZON_UK } from '../shops/amazon/adapter.ts';
import { provesNoCaptcha } from '../shops/amazon/classify.ts';
import { normaliseAmazonUrl } from '../shops/amazon/url.ts';
import { isRobotCheck } from '../shops/amazon/wall.ts';
import { guardedParse, type GuardOptions } from '../shops/parse-guard.ts';
import { captchaGate } from './wait.ts';

/** Where the app window goes when there is no solve window to look at. */
const WATCHLIST = '/';

type Seen = 'captcha' | 'product' | 'other';

/** What a page says about the captcha. Throws for one that cannot be parsed and read in time. */
function look(
	{ url, status, html }: Parameters<SolveJudge>[0],
	asin: string,
	guard: GuardOptions
): Seen {
	const read = (body: string): Seen => {
		const root = parse(body);
		if (isRobotCheck(root)) return 'captcha';
		return provesNoCaptcha({ url, status }, root, asin) ? 'product' : 'other';
	};
	return guardedParse(html, read, guard);
}

/** The judge of one solve window, opened for the captcha that pageUrl met. */
export function createSolveJudge(db: Db, pageUrl: string, guard: GuardOptions = {}): SolveJudge {
	const target = normaliseAmazonUrl(pageUrl);
	// Without a product, no 404 can be the requested product's own.
	const asin = target.kind === 'product' ? target.asin : '';
	/** The clearing under way or done: a page reported twice clears once. */
	let clearing: Promise<SolveVerdict> | null = null;
	/** Whether this run of other pages has had its one reload. */
	let reloaded = false;

	async function clear(): Promise<SolveVerdict> {
		try {
			await captchaGate(db).clearWait(AMAZON_UK);
		} catch (error) {
			// Checks are still held, so the window stays; its next page tries again.
			console.error(`[captcha] the solved wait could not be cleared: ${formatError(error)}`);
			clearing = null;
			return 'keep';
		}
		try {
			readRuntime().requestPass();
		} catch (error) {
			// The captcha is gone all the same; the next scheduled pass checks the watches.
			console.error(`[captcha] no pass after the solved captcha: ${formatError(error)}`);
		}
		return 'cleared';
	}

	return async (page) => {
		let seen: Seen;
		try {
			seen = look(page, asin, guard);
		} catch {
			// Too large or too slow to read, so it proves nothing. The user goes on in it.
			return 'keep';
		}
		if (seen === 'product') return (clearing ??= clear());
		if (seen === 'captcha') {
			// The next answer may again lead to a page that is not the product's.
			reloaded = false;
			return 'keep';
		}
		if (reloaded) return 'keep';
		reloaded = true;
		return 'reload';
	};
}

/**
 * Opens the window for the waiting captcha, or brings the open one to the front. The
 * page comes from the stored wait, never from the caller. Resolves to where the app
 * window should go instead: null when the solve window is open, else the watchlist,
 * also for a notification clicked after its captcha was solved. Never rejects.
 */
export async function openSolveWindow(db: Db): Promise<string | null> {
	try {
		const wait = await captchaGate(db).readWait(AMAZON_UK);
		if (wait === null) return WATCHLIST;
		const judge = createSolveJudge(db, wait.pageUrl);
		const opened = await readBrowserBridge()?.openSolveWindow?.(wait.pageUrl, judge);
		return opened === true ? null : WATCHLIST;
	} catch (error) {
		console.error(`[captcha] the solve window did not open: ${formatError(error)}`);
		return WATCHLIST;
	}
}
