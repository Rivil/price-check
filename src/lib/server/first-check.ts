// The first checks of products being added, so that every add is answered in time and
// one product is never checked twice at once (c-3, c-11). In memory only: a restart
// ends the checks and the adds waiting on them alike. What a check does, and what is
// kept at the limit, is the caller's: no shop or database code here.
import { formatError } from './error-log.ts';

/** How long an add waits for its first check; the rest of its 60 seconds is for saving. */
export const ADD_ANSWER_MS = 50_000;

/**
 * Wraps the check itself, called when its turn comes. Runs check and passes on its
 * result, or returns null without calling it when the check was dropped at the limit.
 */
export type Begin = <R>(check: () => Promise<R>) => Promise<R | null>;

/**
 * The whole first check, its wait for a turn included. Called at once, so turns are
 * queued in the order of the calls. Whatever must not happen once the check is dropped
 * belongs inside begin.
 */
export type FirstCheckWork<T> = (begin: Begin) => Promise<T>;

/**
 * What a caller is told. joined: another caller's check was already there, and this
 * caller's own work was not called. When late, running tells the two cases apart: true,
 * the check had begun and goes on to its end; false, it was still queued, was dropped
 * and will never run.
 */
export type FirstCheckAnswer<T> = { joined: boolean } & (
	{ late: false; value: T } | { late: true; running: boolean }
);

export type FirstChecks<T> = {
	/**
	 * Runs work as the key's one first check, or joins the one already there. Answers
	 * with its outcome, or late ADD_ANSWER_MS after the first caller asked: at once for
	 * a caller who joins after that. Rejects as work does, unless that is after the
	 * limit; then it is only logged. The key is free again once its check has settled or
	 * been dropped.
	 */
	run(db: object, key: string, work: FirstCheckWork<T>): Promise<FirstCheckAnswer<T>>;
};

type Settled<T> = { late: false; value: T } | { late: true; running: boolean };

export function createFirstChecks<T>(): FirstChecks<T> {
	/** Per database and key, the answer every caller for that key shares. */
	const databases = new WeakMap<object, Map<string, Promise<Settled<T>>>>();

	function start(
		entries: Map<string, Promise<Settled<T>>>,
		key: string,
		work: FirstCheckWork<T>
	): Promise<Settled<T>> {
		let state: 'queued' | 'running' | 'dropped' = 'queued';
		let late = false;

		const begin: Begin = async (check) => {
			if (state === 'dropped') return null;
			state = 'running';
			return check();
		};

		const answer = new Promise<Settled<T>>((resolve, reject) => {
			/** A dropped check gave its key up at the limit: by now it may be another's. */
			const free = () => {
				if (state !== 'dropped') entries.delete(key);
			};
			const timer = setTimeout(() => {
				late = true;
				const running = state === 'running';
				if (!running) {
					free();
					state = 'dropped';
				}
				resolve({ late: true, running });
			}, ADD_ANSWER_MS);

			// Async, so that work throwing at once is a rejection like any other.
			(async () => work(begin))().then(
				(value) => {
					clearTimeout(timer);
					free();
					resolve({ late: false, value });
				},
				(error: unknown) => {
					clearTimeout(timer);
					free();
					if (late) {
						console.error(`[first-check] failed after its add was answered: ${formatError(error)}`);
					}
					reject(error);
				}
			);
		});
		entries.set(key, answer);
		return answer;
	}

	return {
		async run(db, key, work) {
			let entries = databases.get(db);
			if (entries === undefined) {
				entries = new Map();
				databases.set(db, entries);
			}
			const existing = entries.get(key);
			const answer = await (existing ?? start(entries, key, work));
			return { joined: existing !== undefined, ...answer };
		}
	};
}
