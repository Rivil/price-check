// Applying a check's result to its watch. On its own so that both checks.ts and
// watches.ts can use it: checks.ts imports watches.ts, so watches.ts cannot import it.
import { eq } from 'drizzle-orm';
import type { Db } from './db/client.ts';
import { checkFailure, pricePoint, watch } from './db/schema.ts';
import type { CheckResult } from './shops/types.ts';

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
