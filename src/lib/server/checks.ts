// Re-checking watches: applying a check's result, choosing which watches are due,
// claiming one before its fetch, "Check now", settling the checks a crash or hang
// left unfinished, and the price and failure history those checks build. In the
// desktop app every one goes through the captcha gate, so none reaches a shop whose
// captcha waits for the user, except the 24-hour try (tryWaiting). Shop access is
// injected (check), so nothing here can reach the network on its own (r-01).
import { and, asc, desc, eq, gt, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { union } from 'drizzle-orm/sqlite-core';
import { readBrowserBridge } from './browser-bridge.ts';
import { captchaGate, isHeld } from './captcha/wait.ts';
import type { Db } from './db/client.ts';
import { captchaWait, checkFailure, pricePoint, watch } from './db/schema.ts';
import { reportCheckSettled, type SettledCheck } from './report-bridge.ts';
import type { CheckFailure, CheckResult } from './shops/types.ts';
import { getWatch, runAfterSuccess } from './watches.ts';

export const DEFAULT_INTERVAL_HOURS = 6;
const HOUR_MS = 60 * 60 * 1000;

/** 'Check now' is refused this long after a watch's last check (decision manual_check_cooldown). */
export const CHECK_COOLDOWN_MS = 15 * 60 * 1000;
export const COOLDOWN_MESSAGE = 'Checked less than 15 minutes ago — try again later';
export const CAPTCHA_MESSAGE =
	'Amazon is waiting for you to solve a captcha — checks are paused until then';

export type CheckDeps = {
	/**
	 * One live check of a product URL (ShopRegistry.check bound to the shared client).
	 * mode is given only for the 24-hour try, and must reach the shop's adapter.
	 */
	check(url: string, options?: { mode?: 'probe' }): Promise<CheckResult>;
	now?: () => Date;
	newId?: () => string;
	/** Called once after a successful check is recorded (e.g. to alert); its failure never fails the check. */
	afterSuccess?: (watchId: string) => Promise<unknown>;
	/** Called once after a failed check is recorded (e.g. to alert); its failure is only logged. */
	afterFailure?: (watchId: string, result: CheckFailure) => Promise<unknown>;
};

/** The re-check interval in ms: CHECK_INTERVAL_HOURS, a whole number of hours from 1 to 168 (default 6). */
export function checkIntervalFromEnv(env: Record<string, string | undefined>): number {
	const raw = env.CHECK_INTERVAL_HOURS?.trim();
	if (raw === undefined || raw === '') return DEFAULT_INTERVAL_HOURS * HOUR_MS;
	const hours = /^\d+$/.test(raw) ? Number(raw) : NaN;
	if (!(hours >= 1 && hours <= 168)) {
		throw new Error(
			`CHECK_INTERVAL_HOURS must be a whole number of hours from 1 to 168, got "${raw}"`
		);
	}
	return hours * HOUR_MS;
}

/**
 * Applies one check's result to a watch. A success updates what the check saw,
 * clears the watch's current failure and appends a history point; a failure
 * records the reason, message and time on the watch and appends a failure row,
 * which also keeps the stage the check failed in, leaving the last known price
 * (failure_keeps_price). Either way the watch's claim (check_started_at) is
 * cleared in the same batch, so a check is never both recorded and still
 * unfinished. Rows are never cleared: a later success leaves the failures before
 * it in the history.
 *
 * Each write is one db.batch, never an interactive transaction: libsql 0.17
 * hands a transaction its own native connection and never closes it, so every
 * transaction would leave a connection open that closing the client cannot
 * reach. A batch runs all or nothing on the client's shared connection.
 */
export async function recordCheck(
	db: Db,
	watchId: string,
	result: CheckResult,
	checkedAt: Date,
	newId: () => string = () => crypto.randomUUID()
): Promise<void> {
	if (!result.ok) {
		await db.batch([
			db
				.update(watch)
				.set({
					lastCheckedAt: checkedAt,
					lastCheckReason: result.reason,
					lastCheckMessage: result.message,
					checkStartedAt: null
				})
				.where(eq(watch.id, watchId)),
			db.insert(checkFailure).values({
				id: newId(),
				watchId,
				reason: result.reason,
				message: result.message,
				checkedAt,
				stage: result.stage
			})
		]);
		return;
	}
	await db.batch([
		db
			.update(watch)
			.set({
				title: result.title,
				imageUrl: result.imageUrl,
				pricePence: result.pricePence,
				lastCheckedAt: checkedAt,
				lastCheckReason: null,
				lastCheckMessage: null,
				checkStartedAt: null
			})
			.where(eq(watch.id, watchId)),
		db.insert(pricePoint).values({ id: newId(), watchId, pricePence: result.pricePence, checkedAt })
	]);
}

/** A watch to check. Shop and product id are there for its error report. */
export type DueWatch = { id: string; shop: string; productId: string; canonicalUrl: string };

const DUE_COLUMNS = {
	id: watch.id,
	shop: watch.shop,
	productId: watch.productId,
	canonicalUrl: watch.canonicalUrl
};

/**
 * Whether a watch's last check is later than now: the computer's clock was set back.
 * Never while a check of it is running, whose claim was stamped before the change.
 */
function checkedInFuture(now: Date) {
	return and(gt(watch.lastCheckedAt, now), isNull(watch.checkStartedAt));
}

/**
 * Whether a watch is due at now: never checked, or last checked at least intervalMs
 * before, or in the future (see checkedInFuture). The claim stamps the present time, so
 * a clock set back costs one catch-up check, not one every pass. In the desktop app one
 * whose last check was blocked is due whatever its age, unless a check of it is running:
 * the gate holds it while its captcha waits, so it is checked by the first pass after the
 * captcha is gone (c-4, c-5).
 */
function dueAt(now: Date, intervalMs: number) {
	return or(
		isNull(watch.lastCheckedAt),
		lte(watch.lastCheckedAt, new Date(now.getTime() - intervalMs)),
		checkedInFuture(now),
		readBrowserBridge() === undefined
			? undefined
			: and(eq(watch.lastCheckReason, 'blocked'), isNull(watch.checkStartedAt))
	);
}

/**
 * Every watch that is due (see dueAt), never-checked first, then oldest-checked first.
 * A waiting captcha is not looked at here: checkDue finds it, and checks nothing.
 */
export function dueWatches(db: Db, now: Date, intervalMs: number): Promise<DueWatch[]> {
	return db
		.select(DUE_COLUMNS)
		.from(watch)
		.where(dueAt(now, intervalMs))
		.orderBy(sql`${watch.lastCheckedAt} IS NOT NULL`, asc(watch.lastCheckedAt), asc(watch.id));
}

/**
 * One scheduled check of a watch dueWatches listed. The watch is claimed first,
 * with one conditional UPDATE setting last_checked_at and check_started_at to now,
 * only while it is still due: between the listing and here a Check now may have
 * claimed it, and then no row comes back and no request is made (null). The
 * check is recorded at the claim's time, as Check now records its own. Claim, request
 * and record are one turn at the captcha gate; while a captcha waits, nothing is
 * claimed either (null).
 */
export async function checkDue(
	db: Db,
	due: DueWatch,
	intervalMs: number,
	deps: CheckDeps
): Promise<CheckResult | null> {
	const outcome = await captchaGate(db).run(
		due.shop,
		() => due.canonicalUrl,
		async () => {
			// Read here, not before the gate: the turn may come much later.
			const now = (deps.now ?? (() => new Date()))();
			const [claimed] = await db
				.update(watch)
				.set({ lastCheckedAt: now, checkStartedAt: now })
				.where(and(eq(watch.id, due.id), dueAt(now, intervalMs)))
				.returning(DUE_COLUMNS);
			if (claimed === undefined) return null;
			return checkWatch(db, claimed, { ...deps, now: () => now });
		},
		deps.now
	);
	return isHeld(outcome) ? null : outcome;
}

/**
 * One check of one watch, recorded like any other, then handed to error reports
 * before the alert hooks run. The report is never awaited: whatever the bridge
 * does, the check, its rows and its alerts are the same. The watch must already
 * be claimed (checkDue, checkNow): this does not claim it again, nor go through the gate.
 */
export async function checkWatch(db: Db, due: DueWatch, deps: CheckDeps): Promise<CheckResult> {
	const result = await deps.check(due.canonicalUrl);
	await settleCheck(db, due, result, (deps.now ?? (() => new Date()))(), deps);
	return result;
}

/** Records a check's result, reports it, then runs its alert hook. */
async function settleCheck(
	db: Db,
	due: DueWatch,
	result: CheckResult,
	checkedAt: Date,
	deps: CheckDeps
): Promise<void> {
	await recordCheck(db, due.id, result, checkedAt, deps.newId);
	reportCheckSettled(settledCheck(due, result));
	if (result.ok) await runAfterSuccess(deps.afterSuccess, due.id);
	else await runAfterFailure(deps.afterFailure, due.id, result);
}

/**
 * The shops whose captcha waits for the user, watched or not: a refused add can leave
 * a wait with no watch. Always none outside the desktop app.
 */
export async function waitingShops(db: Db): Promise<string[]> {
	if (readBrowserBridge() === undefined) return [];
	const shops = await union(
		db.select({ shop: watch.shop }).from(watch),
		db.select({ shop: captchaWait.shop }).from(captchaWait)
	);
	const waiting: string[] = [];
	for (const { shop } of shops) {
		// The gate, not the row: a wait that could not be saved holds checks too.
		if ((await captchaGate(db).readWait(shop)) !== null) waiting.push(shop);
	}
	return waiting;
}

/**
 * The one try every 24 hours while a shop's captcha waits (decision ignored_captcha):
 * the watch that met it, else the oldest-checked one, due or not. Only a result marked
 * 'gone' proves the captcha is no longer asked for, whether or not that product could be
 * read: it ends the wait and is recorded like any check. Any other result says nothing
 * new, so it is not recorded, reported or alerted. The watch is not claimed: the gate
 * stamps the try before its request, so a crash leaves nothing to settle and no second
 * try. Returns whether the wait was ended.
 */
export async function tryWaiting(db: Db, shop: string, deps: CheckDeps): Promise<boolean> {
	const gate = captchaGate(db);
	const wait = await gate.readWait(shop);
	if (wait === null) return false;
	const [target] = await db
		.select(DUE_COLUMNS)
		.from(watch)
		.where(eq(watch.shop, shop))
		.orderBy(
			sql`${watch.canonicalUrl} <> ${wait.pageUrl}`,
			sql`${watch.lastCheckedAt} IS NOT NULL`,
			asc(watch.lastCheckedAt),
			asc(watch.id)
		)
		.limit(1);
	if (target === undefined) return false;

	const now = deps.now ?? (() => new Date());
	const cleared = await gate.probe(
		shop,
		async () => {
			const startedAt = now();
			const result = await deps.check(target.canonicalUrl, { mode: 'probe' });
			if (result.captcha !== 'gone') return false;
			// Cleared first: whatever recording does, checks go on.
			await gate.clearWait(shop);
			await settleCheck(db, target, result, startedAt, deps);
			return true;
		},
		now
	);
	return cleared === true;
}

/**
 * What a report learns of a check. Built field by field: a spread CheckFailure
 * would carry its message, and the watch's title, URL and image stay out too.
 */
function settledCheck(due: DueWatch, result: CheckResult): SettledCheck {
	const captcha = result.captcha === undefined ? {} : { captcha: result.captcha };
	if (result.ok) return { ok: true, watchId: due.id, ...captcha };
	return {
		ok: false,
		watchId: due.id,
		shop: due.shop,
		productId: due.productId,
		reason: result.reason,
		stage: result.stage,
		...captcha
	};
}

/** Runs an afterFailure hook; whatever it does, the check's own result stands. */
async function runAfterFailure(
	hook: CheckDeps['afterFailure'],
	watchId: string,
	result: CheckFailure
): Promise<void> {
	if (hook === undefined) return;
	try {
		await hook(watchId, result);
	} catch (error) {
		// Only the error's type: its text could carry anything, an ntfy topic included.
		console.error(
			`[checks] after-failure hook for watch ${watchId} failed (${error instanceof Error ? error.name : 'error'})`
		);
	}
}

export type CheckNowResult =
	| { kind: 'checked'; result: CheckResult }
	| { kind: 'cooldown'; message: string }
	| { kind: 'captcha'; message: string }
	| { kind: 'not_found' };

/**
 * "Check now" on one watch, refused within the cooldown. The watch is claimed
 * with one conditional UPDATE before the fetch, setting last_checked_at and
 * check_started_at to the attempt time, so parallel calls cannot both pass the
 * cooldown and the scheduler does not see the watch as due while its fetch is in
 * flight. The claim stands whatever the fetch does: a failure is recorded at the
 * same time, and a check that throws still holds the cooldown. A last check in the
 * future counts as cooldown: after a clock set back, the scheduler does the catch-up
 * (see dueAt). The e2e seed relies on it to keep Check now off live shops (r-01). While
 * a captcha waits for the user the answer is 'captcha', cooldown or not, and nothing is
 * claimed.
 */
export async function checkNow(db: Db, watchId: string, deps: CheckDeps): Promise<CheckNowResult> {
	const target = await getWatch(db, watchId);
	if (target === null) return { kind: 'not_found' };
	const outcome = await captchaGate(db).run(
		target.shop,
		() => target.canonicalUrl,
		async () => {
			// Read here, not before the gate: the turn may come much later.
			const now = (deps.now ?? (() => new Date()))();
			const claimable = or(
				isNull(watch.lastCheckedAt),
				lte(watch.lastCheckedAt, new Date(now.getTime() - CHECK_COOLDOWN_MS))
			);
			const [claimed] = await db
				.update(watch)
				.set({ lastCheckedAt: now, checkStartedAt: now })
				.where(and(eq(watch.id, watchId), claimable))
				.returning(DUE_COLUMNS);
			if (claimed === undefined) return null;
			return checkWatch(db, claimed, { ...deps, now: () => now });
		},
		deps.now
	);
	if (isHeld(outcome)) return { kind: 'captcha', message: CAPTCHA_MESSAGE };
	if (outcome === null) {
		// Deleted since it was read, or still within the cooldown.
		if ((await getWatch(db, watchId)) === null) return { kind: 'not_found' };
		return { kind: 'cooldown', message: COOLDOWN_MESSAGE };
	}
	return { kind: 'checked', result: outcome };
}

/** What a check the app never saw finish is recorded as. */
export const UNFINISHED_MESSAGE = 'the check did not finish';

/**
 * Run once at launch, before the scheduler starts: every watch still claimed
 * (check_started_at set) had a check that crashed or hung the app, or was cut off
 * by a quit. Each gets one fetch_failed failure at the time it was claimed, with
 * no stage, and its last-check fields say so; its claim is cleared. Its
 * last_checked_at stays the claim's time, so it is not fetched again at once.
 * Nothing is sent: no alert and no error report, for a check whose outcome no one
 * saw. Returns how many were settled.
 */
export async function settleUnfinishedChecks(
	db: Db,
	newId: () => string = () => crypto.randomUUID()
): Promise<number> {
	// The read runs before the batch, outside it. That is safe because of the
	// claim: a claimed watch is written only by the check holding its claim, and
	// that check died with the last run. Launch settles before the scheduler starts
	// and before the first request (hooks.server.ts init), so no new check can
	// claim or record a watch between this read and the batch.
	const unfinished = await db
		.select({ id: watch.id, startedAt: watch.checkStartedAt })
		.from(watch)
		.where(isNotNull(watch.checkStartedAt));
	// One batch for every watch: each failure row lands with its watch's cleared
	// claim, or none do.
	const [first, ...rest] = unfinished.flatMap(({ id, startedAt }) => [
		db
			.update(watch)
			.set({
				lastCheckedAt: startedAt,
				lastCheckReason: 'fetch_failed',
				lastCheckMessage: UNFINISHED_MESSAGE,
				checkStartedAt: null
			})
			.where(eq(watch.id, id)),
		db.insert(checkFailure).values({
			id: newId(),
			watchId: id,
			reason: 'fetch_failed',
			message: UNFINISHED_MESSAGE,
			// Never null: only claimed watches were selected.
			checkedAt: startedAt!,
			// A check that never finished has no stage: the one null the
			// check_failure insert scan in checks.spec allows.
			stage: null
		})
	]);
	if (first === undefined) return 0;
	await db.batch([first, ...rest]);
	return unfinished.length;
}

export type HistoryPoint = { pricePence: number; checkedAt: Date };

/** A watch's price history, newest first; empty for an unknown watch. */
export function priceHistory(db: Db, watchId: string): Promise<HistoryPoint[]> {
	return db
		.select({ pricePence: pricePoint.pricePence, checkedAt: pricePoint.checkedAt })
		.from(pricePoint)
		.where(eq(pricePoint.watchId, watchId))
		.orderBy(desc(pricePoint.checkedAt), desc(pricePoint.id));
}

export type FailurePoint = { reason: string; message: string | null; checkedAt: Date };

/**
 * A watch's failed checks, newest first; empty for an unknown watch. The stage is
 * recorded but not listed, so failures from before stages were kept read the same.
 */
export function failureHistory(db: Db, watchId: string): Promise<FailurePoint[]> {
	return db
		.select({
			reason: checkFailure.reason,
			message: checkFailure.message,
			checkedAt: checkFailure.checkedAt
		})
		.from(checkFailure)
		.where(eq(checkFailure.watchId, watchId))
		.orderBy(desc(checkFailure.checkedAt), desc(checkFailure.id));
}
