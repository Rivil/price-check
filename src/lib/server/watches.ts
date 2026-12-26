// The watchlist: add (one check, at add time), list, get, change the target,
// delete. The watches belong to the install (decision data_scope), one per product.
// In the desktop app the add's check goes through the captcha gate: while a captcha
// waits for the user, a full link is saved unchecked and a short link is refused (c-6).
// The same goes for an add whose check is not done in time: every add is answered
// within 60 seconds, however many checks are ahead of it (first-check.ts).
// A short link's check stops once the link has led to a product that is watched, or
// that a full link is adding: it doesn't ask for the product page again (c-11).
// Shop access is injected (identify + check), so nothing here can reach the network
// on its own (r-01).
import { and, desc, eq } from 'drizzle-orm';
import { parsePounds } from '../money.ts';
import { captchaGate, isHeld } from './captcha/wait.ts';
import { recordCheck } from './check-record.ts';
import type { Db } from './db/client.ts';
import { checkFailure, pricePoint, priceDropDelivery, watch } from './db/schema.ts';
import { createFirstChecks, type Begin, type FirstChecks } from './first-check.ts';
import { reportCheckSettled, type SettledCheck } from './report-bridge.ts';
import { canonicalAmazonUrl } from './shops/amazon/url.ts';
import { unsupported, type Identification } from './shops/registry.ts';
import type {
	CheckDeps,
	CheckFailure,
	CheckResult,
	FailedProduct,
	FailureReason,
	FoundProduct
} from './shops/types.ts';

export type Watch = typeof watch.$inferSelect;

export type WatchDeps = {
	/** Names the product without a request (ShopRegistry.identify). */
	identify(url: string): Identification;
	/**
	 * One live check (ShopRegistry.check bound to the rate-limited client). Given an
	 * onProduct only for a link that does not name its product, and never a mode: that is
	 * in the type so that one function can serve the scheduler too.
	 */
	check(url: string, options?: Pick<CheckDeps, 'mode' | 'onProduct'>): Promise<CheckResult>;
	now?: () => Date;
	newId?: () => string;
	/** Called once after a successful add check is stored (e.g. to alert); its failure never fails the add. */
	afterSuccess?: (watchId: string) => Promise<unknown>;
};

export type AddInput = { url: string; target: string };

/**
 * queued: saved before its first check was done, whether that check is still to come (no
 * lastCheckedAt) or already running (claimed). The add's time ran out, or it added a
 * product again whose watch was deleted while its first add was still ending.
 */
export type AddResult =
	| { ok: true; watch: Watch; queued?: true }
	| { ok: false; field: 'url' | 'target'; message: string; existingId?: string };

/** Why a saved watch has no first check yet, or null when it has one. */
export function uncheckedReason(
	added: Extract<AddResult, { ok: true }>
): 'captcha' | 'queue' | null {
	if (added.queued) return 'queue';
	// Only an add held by a waiting captcha is otherwise stored without a check.
	return added.watch.lastCheckedAt === null ? 'captcha' : null;
}

export const ALREADY_WATCHED = 'This product is already on your watchlist';
export const URL_REQUIRED = 'Paste an amazon.co.uk product link';
export const FULL_LINK_WHILE_WAITING =
	'Amazon is waiting for you to solve a captcha. Until then, paste the full product link: finding the product behind a short link needs a request to Amazon';
export const SHORT_LINK_TOO_LATE =
	'Other checks are taking too long to look this short link up. Try again in a few minutes, or paste the full product link';

/** Opened for a captcha met before a short link had named its product. */
const SHOP_HOME = 'https://www.amazon.co.uk/';

/**
 * Failures that mean the URL itself is wrong: only the user can fix them, so the
 * add is refused (decision add_failure_split). Any other failure is about the
 * page right now, and the watch is kept for a later check to recover.
 */
const REJECTED: ReadonlySet<FailureReason> = new Set<FailureReason>([
	'unsupported',
	'not_found',
	'variant_required'
]);

type ParsedTarget = { ok: true; pence: number | null } | { ok: false; message: string };

/** An empty target means "no target"; anything else must be a valid price. */
export function parseTarget(input: string): ParsedTarget {
	if (input.trim() === '') return { ok: true, pence: null };
	const parsed = parsePounds(input);
	return parsed.ok ? { ok: true, pence: parsed.pence } : parsed;
}

export async function addWatch(db: Db, input: AddInput, deps: WatchDeps): Promise<AddResult> {
	// The target is validated first: a bad one never costs a request.
	const target = parseTarget(input.target);
	if (!target.ok) return { ok: false, field: 'target', message: target.message };

	const url = input.url.trim();
	if (url === '') return { ok: false, field: 'url', message: URL_REQUIRED };

	const identity = deps.identify(url);
	if (identity.kind === 'unsupported') {
		return { ok: false, field: 'url', message: unsupported().message };
	}
	if (identity.kind === 'product') {
		const existing = await findWatched(db, identity.shop, identity.productId);
		if (existing !== null) return already(existing);
	}

	return firstAdd(db, deps, url, identity, target.pence);
}

type Claimed = Exclude<Identification, { kind: 'unsupported' }>;

/** An add whose first check has not ended, shared by every add of the same key. */
type OpenAdd = {
	identity: Claimed;
	targetPence: number | null;
	/**
	 * The add's one answer, from the moment it is being written: set by its check's
	 * result, by a waiting captcha or by the time limit, whichever is first.
	 */
	answer: Promise<AddResult> | null;
	/** Whether its request is out. Then a watch saved for it is claimed and gets its result. */
	running: boolean;
	/**
	 * Set when its short link led to a product a full link is adding: what that add tells
	 * it. Not its answer yet, because its own time limit still counts.
	 */
	joined: Promise<AddResult> | null;
};

type OpenAdds = { checks: FirstChecks<AddResult>; open: Map<string, OpenAdd> };

/**
 * The adds in progress, per database and WatchDeps: one add may take another's result
 * only if both would have made the same check. The app has one of each.
 */
const adding = new WeakMap<Db, WeakMap<WatchDeps, OpenAdds>>();

function openAdds(db: Db, deps: WatchDeps): OpenAdds {
	let byDeps = adding.get(db);
	if (byDeps === undefined) adding.set(db, (byDeps = new WeakMap()));
	let adds = byDeps.get(deps);
	if (adds === undefined) {
		adds = { checks: createFirstChecks(), open: new Map() };
		byDeps.set(deps, adds);
	}
	return adds;
}

const productKey = (shop: string, productId: string) => `product ${shop} ${productId}`;

/** Makes the add's first check, or joins the one already there for the same product or link. */
async function firstAdd(
	db: Db,
	deps: WatchDeps,
	url: string,
	identity: Claimed,
	targetPence: number | null
): Promise<AddResult> {
	const { checks, open } = openAdds(db, deps);
	const key =
		identity.kind === 'product' ? productKey(identity.shop, identity.productId) : `link ${url}`;
	const existing = open.get(key);
	// Answered already, though its check or its alert still runs.
	if (existing !== undefined && existing.answer !== null) {
		return joinAnswer(db, deps, existing, existing.answer, targetPence);
	}

	const add: OpenAdd = existing ?? {
		identity,
		targetPence,
		answer: null,
		running: false,
		joined: null
	};
	open.set(key, add);
	const close = () => {
		if (open.get(key) === add) open.delete(key);
	};

	const outcome = await checks.run(db, key, async (begin) => {
		try {
			return await checkAndAnswer(db, deps, url, add, begin);
		} finally {
			close();
		}
	});
	add.answer ??= outcome.late ? answerAtLimit(db, deps, add) : Promise.resolve(outcome.value);
	try {
		if (existing === undefined) return await add.answer;
		return await joinAnswer(db, deps, add, add.answer, targetPence);
	} finally {
		// A running check closes the add itself, when it ends.
		if (!outcome.late || !outcome.running) close();
	}
}

/**
 * What an add is told when another add of the same product or link has this answer: that
 * the product is watched, or the same refusal. If the watch was deleted since, the
 * product is saved again. The new watch takes the add's place: a request still out
 * brings its result there, and with none out the scheduler checks it.
 */
async function joinAnswer(
	db: Db,
	deps: WatchDeps,
	add: OpenAdd,
	given: Promise<AddResult>,
	targetPence: number | null
): Promise<AddResult> {
	const answer = await given;
	const watchId = answer.ok ? answer.watch.id : answer.existingId;
	if (watchId === undefined) return answer;
	const kept = await getWatch(db, watchId);
	if (kept !== null) return already(kept);
	// Another add saw the same and has saved it again: this one joins that.
	if (add.answer !== null && add.answer !== given) {
		return joinAnswer(db, deps, add, add.answer, targetPence);
	}
	// The deleted watch names the product, which a short link does not.
	const product = answer.ok ? answer.watch : add.identity;
	add.answer = saveQueued(db, deps, product, targetPence, add.running);
	return add.answer;
}

/** Stops a short link's check at a product that needs none. Never leaves this module. */
const STOPPED = new Error('the product is already watched or being added');

/**
 * Looks up the product a short link led to. Rejects with STOPPED when it is watched or a
 * full link is adding it, with what this add is told left on it.
 */
async function stopIfKnown(
	db: Db,
	deps: WatchDeps,
	add: OpenAdd,
	{ shop, productId, canonicalUrl }: FoundProduct
): Promise<void> {
	const existing = await findWatched(db, shop, productId);
	if (existing !== null) {
		add.answer ??= Promise.resolve(already(existing));
		throw STOPPED;
	}
	if (!openAdds(db, deps).open.has(productKey(shop, productId))) return;
	// Joined at once, while the other add is surely there. Not when this add's own time
	// has run out: it was refused, and must not save anything.
	if (add.answer === null) {
		const identity: Claimed = { kind: 'product', shop, productId, canonicalUrl };
		add.joined = firstAdd(db, deps, canonicalUrl, identity, add.targetPence);
	}
	throw STOPPED;
}

/** The add's whole first check, through the captcha gate, up to its answer. */
async function checkAndAnswer(
	db: Db,
	deps: WatchDeps,
	url: string,
	add: OpenAdd,
	begin: Begin
): Promise<AddResult> {
	const { identity } = add;
	const turn = async (): Promise<CheckResult | null> => {
		// Its time ran out while it was queued.
		if (add.answer !== null) return null;
		if (identity.kind === 'product') {
			// Looked up again: a short link checked meanwhile may have led to this product.
			const existing = await findWatched(db, identity.shop, identity.productId);
			if (existing !== null) {
				add.answer ??= Promise.resolve(already(existing));
				return null;
			}
		}
		return begin(async () => {
			let result: CheckResult;
			add.running = true;
			try {
				result = await (identity.kind === 'product'
					? deps.check(url)
					: deps.check(url, {
							onProduct: (product) => stopIfKnown(db, deps, add, product)
						}));
			} catch (error) {
				// Nothing was found out, so there is nothing to record, report or tell the gate.
				if (error === STOPPED) return null;
				throw error;
			} finally {
				add.running = false;
			}
			await settle(db, deps, add, result);
			return result;
		});
	};

	if (identity.shop === null) {
		// Claiming the URL threw, and does so again in the check: no shop is ever asked.
		await turn();
	} else {
		const outcome = await captchaGate(db).run(
			identity.shop,
			(result) => pageToOpen(identity, result),
			turn,
			deps.now
		);
		if (isHeld(outcome)) add.answer ??= answerHeld(db, deps, add);
	}
	// Waited for only now, off the lane: the other add's check may be queued behind this one.
	if (add.joined !== null) {
		const told = await add.joined;
		add.answer ??= Promise.resolve(told);
	}
	// Never null here: every way out of the turn has set it, or the limit has.
	return add.answer!;
}

/** The answer while a captcha waits for the user: nothing was asked of the shop. */
async function answerHeld(db: Db, deps: WatchDeps, add: OpenAdd): Promise<AddResult> {
	// Naming a short link's product would take a request to the shop.
	if (add.identity.kind !== 'product') {
		return { ok: false, field: 'url', message: FULL_LINK_WHILE_WAITING };
	}
	// Never checked, so it is first in the pass that follows the captcha.
	return insert(db, deps, unchecked(add.identity, add.targetPence));
}

/** The answer when the time ran out first. */
function answerAtLimit(db: Db, deps: WatchDeps, add: OpenAdd): Promise<AddResult> {
	return saveQueued(db, deps, add.identity, add.targetPence, add.running);
}

/** A product's own columns: a watch has them, and so has a link that names its product. */
type Product = Pick<Watch, 'shop' | 'productId' | 'canonicalUrl'>;

/**
 * Saves a product with no result yet: left for the scheduler, or claimed for the check
 * still running, so that nothing else checks it meanwhile. A short link has no product
 * to save.
 */
async function saveQueued(
	db: Db,
	deps: WatchDeps,
	product: Product | Claimed,
	targetPence: number | null,
	running: boolean
): Promise<AddResult> {
	if (!('productId' in product)) {
		return { ok: false, field: 'url', message: SHORT_LINK_TOO_LATE };
	}
	const now = (deps.now ?? (() => new Date()))();
	const saved = await insert(db, deps, {
		...unchecked(product, targetPence),
		...(running ? { lastCheckedAt: now, checkStartedAt: now } : {})
	});
	return saved.ok ? { ...saved, queued: true } : saved;
}

/** A watch's first fields, before any check of it. */
function unchecked(
	{ shop, productId, canonicalUrl }: Product,
	targetPence: number | null
): Omit<typeof watch.$inferInsert, 'id'> {
	return { shop, productId, canonicalUrl, targetPence };
}

/** Answers the add with its check's result, or records a result that came too late for that. */
async function settle(db: Db, deps: WatchDeps, add: OpenAdd, result: CheckResult): Promise<void> {
	if (add.answer !== null) return settleLate(db, deps, add, await add.answer, result);
	add.answer = settleAdd(db, deps, add.identity, add.targetPence, result);
	const added = await add.answer;
	// After the answer is there: an alert that never ends must not cost the add its answer.
	if (added.ok && result.ok) await runAfterSuccess(deps.afterSuccess, added.watch.id);
}

/**
 * A result that came after the add was answered. It is recorded on the watch the limit
 * saved, whatever it is: the user was told the watch is kept. With no watch saved, the
 * refusal stands and nothing is kept. Reported as settleAdd would have.
 */
async function settleLate(
	db: Db,
	deps: WatchDeps,
	{ identity }: OpenAdd,
	answer: AddResult,
	result: CheckResult
): Promise<void> {
	if (answer.ok) {
		// Deleted meanwhile: nothing to record it on. A captcha it met still starts the wait.
		if ((await getWatch(db, answer.watch.id)) === null) return;
		await recordCheck(db, answer.watch.id, result, (deps.now ?? (() => new Date()))());
	}
	const watchId = answer.ok ? answer.watch.id : (answer.existingId ?? null);
	if (result.ok) {
		if (watchId !== null) reportSolved(watchId, result);
		if (answer.ok) await runAfterSuccess(deps.afterSuccess, answer.watch.id);
	} else if (answer.ok || watchId === null || result.captcha !== undefined) {
		// Not when another add's watch has the product: that add reports it.
		const named = identity.kind === 'product' ? identity : result.product;
		reportCheckSettled(failedAdd(watchId, named, result));
	}
}

/**
 * The page opened for the user when an add's check meets a captcha: the product's, or
 * the shop's home page when a short link never led to one. Never the short link itself.
 */
function pageToOpen(identity: Claimed, result: CheckFailure): string {
	if (identity.kind === 'product') return identity.canonicalUrl;
	return result.product === undefined ? SHOP_HOME : canonicalAmazonUrl(result.product.productId);
}

/** Keeps or refuses the add by what its check found, and reports the check. */
async function settleAdd(
	db: Db,
	deps: WatchDeps,
	identity: Claimed,
	targetPence: number | null,
	result: CheckResult
): Promise<AddResult> {
	const checkedAt = (deps.now ?? (() => new Date()))();

	if (result.ok) {
		// A short link is only named by its check, so dedupe again here.
		const existing = await findWatched(db, result.shop, result.productId);
		if (existing !== null) {
			reportSolved(existing.id, result);
			return already(existing);
		}
		const added = await insert(
			db,
			deps,
			{
				shop: result.shop,
				productId: result.productId,
				canonicalUrl: result.canonicalUrl,
				title: result.title,
				imageUrl: result.imageUrl,
				pricePence: result.pricePence,
				targetPence,
				lastCheckedAt: checkedAt
			},
			{ result, checkedAt }
		);
		const watchId = added.ok ? added.watch.id : added.existingId;
		if (watchId !== undefined) reportSolved(watchId, result);
		return added;
	}

	// A failed check carries no product id, so only an identified URL can be kept
	// (decision identity_before_check): a short link that fails is refused. It is
	// still reported, before any watch exists; the reporter drops the kinds it skips.
	if (REJECTED.has(result.reason) || identity.kind !== 'product') {
		const named = identity.kind === 'product' ? identity : result.product;
		reportCheckSettled(failedAdd(null, named, result));
		return { ok: false, field: 'url', message: result.message };
	}
	const kept = await insert(
		db,
		deps,
		{
			shop: identity.shop,
			productId: identity.productId,
			canonicalUrl: identity.canonicalUrl,
			targetPence,
			lastCheckedAt: checkedAt,
			lastCheckReason: result.reason,
			lastCheckMessage: result.message
		},
		{ result, checkedAt }
	);
	// Reported under the new watch's id, so the scheduler failing the same way later
	// is the same streak. The loser of a product race keeps no watch and its check
	// is not reported: the winner's add reports that product. Only a captcha solved on
	// the way is the loser's own news, so then it is reported under the winner's watch.
	if (kept.ok || result.captcha !== undefined) {
		const watchId = kept.ok ? kept.watch.id : (kept.existingId ?? null);
		reportCheckSettled(failedAdd(watchId, identity, result));
	}
	return kept;
}

/**
 * A successful add is reported only when the app solved a captcha in it, under the
 * watch that has the product, new or not.
 */
function reportSolved(watchId: string, result: CheckResult): void {
	if (result.captcha === undefined) return;
	reportCheckSettled({ ok: true, watchId, captcha: result.captcha });
}

/**
 * The report of a failed first check. Built field by field, so the failure's
 * message and the watch's URL stay out. Without a product (a link that never led
 * to one) it has no shop or product id at all.
 */
function failedAdd(
	watchId: string | null,
	named: FailedProduct | undefined,
	result: CheckFailure
): SettledCheck {
	return {
		ok: false,
		watchId,
		...(named === undefined ? {} : { shop: named.shop, productId: named.productId }),
		reason: result.reason,
		stage: result.stage,
		...(result.captcha === undefined ? {} : { captcha: result.captcha })
	};
}

/** Every watch, newest first. */
export function listWatches(db: Db): Promise<Watch[]> {
	return db.select().from(watch).orderBy(desc(watch.createdAt), desc(watch.id));
}

/** The watch with this id, or null. */
export async function getWatch(db: Db, id: string): Promise<Watch | null> {
	const [row] = await db.select().from(watch).where(eq(watch.id, id));
	return row ?? null;
}

export type SetTargetResult =
	| { kind: 'updated'; targetPence: number | null }
	| { kind: 'invalid'; message: string }
	| { kind: 'not_found' };

/** Changes (or, with an empty input, clears) a watch's target. */
export async function setTarget(db: Db, id: string, input: string): Promise<SetTargetResult> {
	const target = parseTarget(input);
	if (!target.ok) return { kind: 'invalid', message: target.message };
	const own = await getWatch(db, id);
	if (own === null) return { kind: 'not_found' };
	// A real change re-arms the price-drop alert on every channel (its delivery rows
	// go); re-saving the same target leaves them, so one drop never alerts twice.
	const changed = own.targetPence !== target.pence;
	await db.update(watch).set({ targetPence: target.pence }).where(eq(watch.id, id));
	if (changed) await db.delete(priceDropDelivery).where(eq(priceDropDelivery.watchId, id));
	return { kind: 'updated', targetPence: target.pence };
}

/** Runs an afterSuccess hook; whatever it does, the check it follows has succeeded. */
export async function runAfterSuccess(
	hook: ((watchId: string) => Promise<unknown>) | undefined,
	watchId: string
): Promise<void> {
	if (hook === undefined) return;
	try {
		await hook(watchId);
	} catch (error) {
		// Only the error's type: a hook's error text could carry anything, an ntfy topic
		// included, and topics are never logged (decision topic_is_secret).
		console.error(
			`[checks] after-success hook for watch ${watchId} failed (${error instanceof Error ? error.name : 'error'})`
		);
	}
}

/** Deletes a watch; false when there is no such watch. */
export async function deleteWatch(db: Db, id: string): Promise<boolean> {
	const deleted = await db.delete(watch).where(eq(watch.id, id)).returning({ id: watch.id });
	return deleted.length > 0;
}

async function findWatched(db: Db, shop: string, productId: string): Promise<Watch | null> {
	const [row] = await db
		.select()
		.from(watch)
		.where(and(eq(watch.shop, shop), eq(watch.productId, productId)));
	return row ?? null;
}

function already(existing: Watch): AddResult {
	return { ok: false, field: 'url', message: ALREADY_WATCHED, existingId: existing.id };
}

/** Stores the watch, with its first check's history row unless it was not checked. */
async function insert(
	db: Db,
	deps: WatchDeps,
	fields: Omit<typeof watch.$inferInsert, 'id'>,
	checked?: { result: CheckResult; checkedAt: Date }
): Promise<AddResult> {
	// The id is drawn only once an insert is certain: a duplicate never costs one.
	const values = { ...fields, id: (deps.newId ?? (() => crypto.randomUUID()))() };
	try {
		if (checked === undefined) {
			const [row] = await db.insert(watch).values(values).returning();
			return { ok: true, watch: row };
		}
		const { result, checkedAt } = checked;
		// The add's own check is the watch's first history entry (scheduled-checks c-5),
		// a price or a failure: the two land together or not at all. A batch, not an
		// interactive transaction: libsql runs a batch on its shared connection in one
		// go, so two adds at once queue up, where a second transaction would open a
		// connection of its own and fail with SQLITE_BUSY.
		const first = { id: crypto.randomUUID(), watchId: values.id, checkedAt };
		const history = result.ok
			? db.insert(pricePoint).values({ ...first, pricePence: result.pricePence })
			: db.insert(checkFailure).values({
					...first,
					reason: result.reason,
					message: result.message,
					stage: result.stage
				});
		const [[row]] = await db.batch([db.insert(watch).values(values).returning(), history]);
		return { ok: true, watch: row };
	} catch (error) {
		// Two adds of the same product racing past the lookup: the product's unique
		// index decides, and the loser is told it is already watched. Any other
		// failure (an id collision included) is not a race and propagates.
		if (!isProductRace(error)) throw error;
		const existing = await findWatched(db, values.shop, values.productId);
		if (existing === null) throw error;
		return already(existing);
	}
}

/** SQLite's message for the watch_product_uq index, anywhere in the cause chain. */
const PRODUCT_RACE = /UNIQUE constraint failed: watch\.shop, watch\.product_id/;

function isProductRace(error: unknown): boolean {
	for (let e: unknown = error; e instanceof Error; e = e.cause) {
		if (PRODUCT_RACE.test(e.message)) return true;
	}
	return false;
}
