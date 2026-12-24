// The captcha that waits for the user, and the gate every check goes through in the
// desktop app. One lane per shop runs whole checks one at a time, so once a check
// meets a captcha the ones queued behind it find the wait and never reach the shop
// (c-6). Outside the desktop app nobody could solve it: checks run as they always
// did and no wait is ever written.
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import { readBrowserBridge } from '../browser-bridge.ts';
import type { Db } from '../db/client.ts';
import { captchaWait } from '../db/captcha-wait.schema.ts';
import { formatError } from '../error-log.ts';
import type { CheckFailure, CheckResult } from '../shops/types.ts';

/** How long after the last try, or the start of the wait, the next try is due. */
export const PROBE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type CaptchaWait = typeof captchaWait.$inferSelect;

/** What run() returns instead of a result while a captcha waits: nothing was called. */
export type CaptchaHeld = { held: true };

export type WaitListener = (wait: CaptchaWait) => unknown;

export type CaptchaGate = {
	/**
	 * Runs one whole check (claim, request, record) alone on the shop's lane, or
	 * returns `held` without calling fn while a captcha waits. A blocked result starts
	 * the wait before the next check is let in; pageUrlOf names the product page that
	 * is then opened for the user, never a short link. fn may return null when it
	 * found nothing to check. fn must not call the gate again: it holds the lane.
	 */
	run<T extends CheckResult | null>(
		shop: string,
		pageUrlOf: (result: CheckFailure) => string,
		fn: () => Promise<T>,
		now?: () => Date
	): Promise<T | CaptchaHeld>;
	/**
	 * The 24-hour try, the one way past a waiting captcha. Runs fn on the same lane if
	 * a wait exists and a try is due, stamped as made before fn starts; else returns
	 * null. Whatever fn finds, no wait is started here.
	 */
	probe<T>(shop: string, fn: () => Promise<T>, now?: () => Date): Promise<T | null>;
	/** The shop's waiting captcha, or null. */
	readWait(shop: string): Promise<CaptchaWait | null>;
	/** Ends the wait. With none there is nothing to do. */
	clearWait(shop: string): Promise<void>;
	/** Takes the try that is due, for one caller only; false when none is. */
	claimProbe(shop: string, now: Date): Promise<boolean>;
	/** Records that the user was told of the waiting captcha. */
	markNotified(shop: string, at: Date): Promise<void>;
	/** Sets the one listener, called once as each wait starts. It is not awaited. */
	onWait(listener: WaitListener | null): void;
};

export function isHeld(result: CheckResult | CaptchaHeld | null): result is CaptchaHeld {
	return result !== null && 'held' in result;
}

const gates = new WeakMap<Db, CaptchaGate>();

/** The database's gate. Every caller shares it, and with it the lanes. */
export function captchaGate(db: Db): CaptchaGate {
	let gate = gates.get(db);
	if (gate === undefined) {
		gate = createGate(db);
		gates.set(db, gate);
	}
	return gate;
}

function createGate(db: Db): CaptchaGate {
	/** Per shop, a promise that resolves when its last queued check lets go. */
	const lanes = new Map<string, Promise<void>>();
	/** Waits whose row could not be written yet. They hold checks all the same. */
	const unsaved = new Map<string, CaptchaWait>();
	let listener: WaitListener | null = null;

	async function onLane<T>(shop: string, fn: () => Promise<T>): Promise<T> {
		// Taken and replaced before the first await, so the queue order is the call order.
		const ahead = lanes.get(shop) ?? Promise.resolve();
		let release!: () => void;
		lanes.set(shop, new Promise<void>((resolve) => (release = resolve)));
		await ahead;
		try {
			return await fn();
		} finally {
			release();
		}
	}

	/** Writes the shop's unsaved wait, if it has one. Never rejects. */
	async function save(shop: string): Promise<void> {
		const wait = unsaved.get(shop);
		if (wait === undefined) return;
		try {
			await db.insert(captchaWait).values(wait).onConflictDoNothing();
			unsaved.delete(shop);
		} catch (error) {
			// Kept in memory, which still holds every check; the next one tries again.
			console.error(`[captcha] the wait could not be saved: ${formatError(error)}`);
		}
	}

	async function readWait(shop: string): Promise<CaptchaWait | null> {
		const wait = unsaved.get(shop);
		if (wait !== undefined) return { ...wait };
		const [row] = await db.select().from(captchaWait).where(eq(captchaWait.shop, shop));
		return row ?? null;
	}

	async function startWait(shop: string, pageUrl: string, startedAt: Date): Promise<void> {
		const wait: CaptchaWait = { shop, pageUrl, startedAt, lastTryAt: null, notifiedAt: null };
		unsaved.set(shop, wait);
		await save(shop);
		void tell({ ...wait });
	}

	/** Whatever the listener does, the check that met the captcha is unchanged. */
	async function tell(wait: CaptchaWait): Promise<void> {
		try {
			await listener?.(wait);
		} catch (error) {
			console.error(`[captcha] the wait listener failed: ${formatError(error)}`);
		}
	}

	async function claimProbe(shop: string, now: Date): Promise<boolean> {
		await save(shop);
		const last = sql`coalesce(${captchaWait.lastTryAt}, ${captchaWait.startedAt})`;
		// The clock was set back: counted from now, or no try would be due until the
		// clock had caught up.
		await db
			.update(captchaWait)
			.set({ lastTryAt: now })
			.where(and(eq(captchaWait.shop, shop), gt(last, now.getTime())));
		const claimed = await db
			.update(captchaWait)
			.set({ lastTryAt: now })
			.where(and(eq(captchaWait.shop, shop), lte(last, now.getTime() - PROBE_INTERVAL_MS)))
			.returning({ shop: captchaWait.shop });
		return claimed.length > 0;
	}

	return {
		async run(shop, pageUrlOf, fn, now = () => new Date()) {
			if (readBrowserBridge() === undefined) return fn();
			return onLane(shop, async () => {
				await save(shop);
				if ((await readWait(shop)) !== null) return { held: true };
				const result = await fn();
				if (result !== null && !result.ok && result.reason === 'blocked') {
					await startWait(shop, pageUrlOf(result), now());
				}
				return result;
			});
		},
		async probe(shop, fn, now = () => new Date()) {
			if (readBrowserBridge() === undefined) return null;
			return onLane(shop, async () => ((await claimProbe(shop, now())) ? fn() : null));
		},
		readWait,
		async clearWait(shop) {
			// Memory first: a save() started after this finds nothing to write back.
			unsaved.delete(shop);
			await db.delete(captchaWait).where(eq(captchaWait.shop, shop));
		},
		claimProbe,
		async markNotified(shop, at) {
			const wait = unsaved.get(shop);
			if (wait !== undefined) wait.notifiedAt = at;
			await db.update(captchaWait).set({ notifiedAt: at }).where(eq(captchaWait.shop, shop));
		},
		onWait(next) {
			listener = next;
		}
	};
}
