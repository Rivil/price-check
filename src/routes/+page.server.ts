import { fail } from '@sveltejs/kit';
import { CHECK_INTERVAL_HOURS } from '$app/env/private';
import type { Actions, PageServerLoad } from './$types';
import { formatPence } from '#lib/money.ts';
import { liveAfterSuccess } from '#lib/server/alerts/live.ts';
import { captchaState, isSandboxOff, solveCaptcha } from '#lib/server/captcha/page-state.ts';
import { checkIntervalFromEnv } from '#lib/server/checks.ts';
import { db } from '#lib/server/db/index.ts';
import { checkUrl, defaultRegistry } from '#lib/server/shops/index.ts';
import { recentPrices } from '#lib/server/sparklines.ts';
import { addWatch, listWatches, uncheckedReason, type WatchDeps } from '#lib/server/watches.ts';
import { sparkline, type SparklinePoint } from '#lib/sparkline.ts';
import { checkStatus, toWatchView } from '#lib/watch-view.ts';

/** The live shop: offline identify, then one check through the shared rate-limited client. */
const shop: WatchDeps = {
	identify: (url) => defaultRegistry.identify(url),
	check: (url, options) => checkUrl(url, options),
	// A new watch already at or below its target alerts straight away.
	afterSuccess: (watchId) => liveAfterSuccess(db)(watchId)
};

/** What the form says about a watch saved before its first check was done, by the reason. */
const CHECKED_LATER = {
	captcha: 'It will be checked once the captcha is solved.',
	// Also said when the check has already begun: it may still be waiting inside the shop client.
	queue: 'It will be checked when its turn comes.'
} satisfies Record<NonNullable<ReturnType<typeof uncheckedReason>>, string>;

/** The sparkline's accessible name. It leaves out the title, which the card already says. */
function sparklineLabel(points: SparklinePoint[]): string {
	const prices = points.map((point) => point.pricePence);
	const low = formatPence(Math.min(...prices));
	const high = formatPence(Math.max(...prices));
	return `30-day prices, lowest ${low}, highest ${high}`;
}

export const load: PageServerLoad = async () => {
	const now = new Date();
	const intervalMs = checkIntervalFromEnv({ CHECK_INTERVAL_HOURS });
	const [watches, recent, captcha] = await Promise.all([
		listWatches(db),
		recentPrices(db, now),
		captchaState(db)
	]);
	const sandboxOff = isSandboxOff();
	return {
		captchaWaiting: captcha.captchaWaiting,
		sandboxOff,
		watches: watches.map((row) => {
			const points = recent.get(row.id) ?? [];
			return {
				// With the sandbox off the page loads no picture from Amazon (SandboxNotice).
				...toWatchView(sandboxOff ? { ...row, imageUrl: null } : row, captcha),
				status: checkStatus(row, now, intervalMs, captcha),
				sparkline: sparkline(points, now),
				sparklineLabel: points.length === 0 ? null : sparklineLabel(points)
			};
		})
	};
};

export const actions: Actions = {
	add: async ({ request }) => {
		const data = await request.formData();
		const url = String(data.get('url') ?? '');
		const target = String(data.get('target') ?? '');

		const result = await addWatch(db, { url, target }, shop);
		if (!result.ok) {
			return fail(400, { field: result.field, message: result.message, url, target });
		}
		const label = result.watch.title ?? result.watch.canonicalUrl;
		const reason = uncheckedReason(result);
		if (reason === null) return { added: label };
		return { saved: `Saved ${label}. ${CHECKED_LATER[reason]}` };
	},

	/** 'Solve captcha': the page it opens is the server's own; nothing posted is read. */
	solve: async () => {
		const message = await solveCaptcha(db);
		if (message !== null) return fail(503, { solveMessage: message });
		return { asked: true };
	}
};
