// The in-process re-check scheduler (decisions in_process_scheduler, due_based_ticks):
// every tick runs one pass over the watches that are due, one check at a time.
// Nothing is scheduled per watch, so a restart loses nothing. While a captcha waits for
// the user, a pass checks nothing of that shop but the 24-hour try.
import {
	checkDue,
	checkIntervalFromEnv,
	dueWatches,
	tryWaiting,
	waitingShops,
	type CheckDeps,
	type DueWatch
} from './checks.ts';
import { liveAfterFailure, liveAfterSuccess } from './alerts/live.ts';
import type { Db } from './db/client.ts';
import { formatError } from './error-log.ts';
import { reportError } from './report-bridge.ts';

export const TICK_MS = 5 * 60 * 1000;

/** How long stop() waits for the pass in flight before giving up on it. */
export const STOP_DRAIN_MS = 5_000;

/**
 * How long after it opened the solve window holds off the 24-hour try, which would load
 * a page under the user's hands. No longer than that: a window left open and forgotten
 * must not stop price alerts (Michal, 2026-12-23).
 */
export const SOLVE_WINDOW_MS = 60 * 60 * 1000;

export type SchedulerDeps = {
	/**
	 * Run first in every pass, for captchas that wait for the user. True means one was
	 * found gone: the pass ends there, and another starts at once for the watches it had
	 * held. May throw: it is logged and the pass goes on.
	 */
	waits?: () => Promise<boolean>;
	/** The watches due at this moment, in the order to check them. */
	due(now: Date): Promise<DueWatch[]>;
	/** Checks and records one watch. May throw: that watch is logged and the pass goes on. */
	checkOne(watch: DueWatch): Promise<unknown>;
	now?: () => Date;
	log?: (message: string) => void;
	/** Given each error the scheduler logs: a check that threw or a pass that failed. A throw from it is dropped. */
	onError?: (error: unknown) => void;
};

/** What the running app may do with its scheduler: the desktop main process drives these. */
export type SchedulerControls = {
	/**
	 * Runs a pass now if none is running, else queues exactly one follow-up pass to
	 * run when the current one ends (an OS resume must not be lost to the overlap guard).
	 */
	requestPass(): void;
	/**
	 * Clears the interval, drops any queued follow-up and waits for the pass in flight,
	 * at most drainMs: quit closes the database next, so it must not run under a pass.
	 */
	stop(drainMs?: number): Promise<void>;
};

export type Scheduler = SchedulerControls & {
	/** Starts a pass unless one is already running or the scheduler is stopped; returns it, or null when skipped. */
	tick(): Promise<void> | null;
	/** Ticks now and then every tickMs, until stop(). */
	start(): void;
};

export function createScheduler(deps: SchedulerDeps, tickMs = TICK_MS): Scheduler {
	const now = deps.now ?? (() => new Date());
	const log = deps.log ?? ((message) => console.error(`[scheduler] ${message}`));
	let running: Promise<void> | null = null;
	let followUp = false;
	let stopped = false;
	let interval: ReturnType<typeof setInterval> | null = null;

	function failed(message: string, error: unknown) {
		log(`${message}: ${formatError(error)}`);
		try {
			deps.onError?.(error);
		} catch {
			// Dropped on purpose: the error itself is logged, and the pass must go on.
		}
	}

	async function waitsCleared(waits: () => Promise<boolean>): Promise<boolean> {
		try {
			return await waits();
		} catch (error) {
			failed('captcha try failed', error);
			return false;
		}
	}

	async function pass() {
		if (deps.waits !== undefined && (await waitsCleared(deps.waits))) {
			followUp = true;
			return;
		}
		for (const watch of await deps.due(now())) {
			try {
				await deps.checkOne(watch);
			} catch (error) {
				failed(`check of watch ${watch.id} failed`, error);
			}
		}
	}

	function tick() {
		// A slow pass (the client spaces requests by seconds) must not overlap the next.
		if (stopped || running !== null) return null;
		const current = pass()
			.catch((error) => failed('pass failed', error))
			.finally(() => {
				running = null;
				if (followUp) {
					followUp = false;
					void tick();
				}
			});
		running = current;
		return current;
	}

	return {
		tick,
		requestPass() {
			if (stopped) return;
			// One queued follow-up covers any number of requests: it reads the clock when it starts.
			if (tick() === null) followUp = true;
		},
		start() {
			void tick();
			interval = setInterval(() => void tick(), tickMs);
		},
		async stop(drainMs = STOP_DRAIN_MS) {
			stopped = true;
			followUp = false;
			if (interval !== null) clearInterval(interval);
			interval = null;
			const inFlight = running;
			if (inFlight === null) return;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const drained = await Promise.race([
				inFlight.then(() => true),
				new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), drainMs)))
			]);
			clearTimeout(timer);
			if (!drained) log(`stop: the pass in flight did not finish within ${drainMs}ms`);
		}
	};
}

export type StartOptions = {
	env: Record<string, string | undefined>;
	building: boolean;
	db: Db;
	/** One live check through the shared rate-limited client, passing on the try's mode. */
	check: CheckDeps['check'];
	/** When the open solve window was opened, in epoch ms; null with none open. */
	solveWindowOpenedAt?: () => number | null;
	/**
	 * Called once in every pass while a captcha waits for the user, to send a notice that
	 * was not shown yet. Not awaited: a slow notice must not hold up the checks.
	 */
	retryNotice?: () => unknown;
};

/** Whether a solve window opened at openedAt is still taken to be in use at now. */
function isBeingSolved(openedAt: number | null, now: number): boolean {
	// An opening in the future means the clock was set back: not counted, or the try
	// would stay off until the clock had caught up.
	return openedAt !== null && openedAt <= now && now - openedAt < SOLVE_WINDOW_MS;
}

/**
 * Starts the scheduler for the running server, or returns null when it must not
 * run: during a build, under Vitest, or with SCHEDULER_DISABLED=1 (e2e), so no
 * test can trigger a live check (r-01). An invalid CHECK_INTERVAL_HOURS throws.
 */
export function startScheduler({
	env,
	building,
	db,
	check,
	solveWindowOpenedAt = () => null,
	retryNotice
}: StartOptions): SchedulerControls | null {
	if (building || env.VITEST !== undefined || env.SCHEDULER_DISABLED === '1') return null;
	const intervalMs = checkIntervalFromEnv(env);
	// A scheduled check can send a price-drop or failed-check alert.
	const deps: CheckDeps = {
		check,
		afterSuccess: liveAfterSuccess(db),
		afterFailure: liveAfterFailure(db)
	};

	async function notify() {
		try {
			await retryNotice?.();
		} catch (error) {
			console.error(`[scheduler] captcha notice failed: ${formatError(error)}`);
		}
	}

	async function waits(): Promise<boolean> {
		const shops = await waitingShops(db);
		if (shops.length === 0) return false;
		let cleared = false;
		if (!isBeingSolved(solveWindowOpenedAt(), Date.now())) {
			for (const shop of shops) cleared = (await tryWaiting(db, shop, deps)) || cleared;
		}
		// Asked again: the try, or the user meanwhile, may have ended the wait.
		if ((await waitingShops(db)).length > 0) void notify();
		return cleared;
	}

	const scheduler = createScheduler({
		waits,
		due: (now) => dueWatches(db, now, intervalMs),
		// Each watch is claimed before its fetch, so one Check now took since the
		// listing is skipped, and so is every one while a captcha waits.
		checkOne: (watch) => checkDue(db, watch, intervalMs, deps),
		onError: (error) => reportError('scheduler', error)
	});
	scheduler.start();
	return { requestPass: scheduler.requestPass, stop: scheduler.stop };
}
