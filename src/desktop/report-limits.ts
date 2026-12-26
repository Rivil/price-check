// Flood limits for error reports (07-error-reporting c-9, c-10). A watch stuck behind
// a shop's robot check fails every few hours, for weeks, on every user's machine, so:
// - the same watch failing the same way in the same stage (a streak) is reported once,
//   until that watch succeeds or the app version changes;
// - at most 3 reports per failure kind or error source, and 10 in total, go out per
//   UTC day.
//
// Both are kept in a small JSON file in userData, because an app that restarts often
// would otherwise start over each time. reserve() has that file on disk before it
// returns true, which is why everything here is synchronous: a limit that would not
// survive a restart is not a limit. Every failure ends in "don't send": a write that
// fails, a clock that gives no date, and a file that is there but cannot be read (its
// limits are unknown, not absent). Only a file that is missing or holds something else
// starts from nothing; waiting for that one to get better would block forever.
//
// What was reserved stays counted and marked if the delivery then fails (decision
// no_offline_queue).
//
// Files are written like report-consent.ts writes the answer: 0600, fsynced to a
// private '.tmp-' file (never read back), renamed over the old one, then the folder is
// synced where the OS allows it. A rename that fails, as on Windows while a virus
// scanner holds the file, is not retried: that report is not sent, and the next
// failure tries again. The folder must exist; the alerts key creates it at startup.
//
// Only fs error codes are logged: messages quote the path, and with it the user name.
// Runs in the Electron main bundle: no $app/* imports, no electron import.
import { randomBytes } from 'node:crypto';
import {
	closeSync,
	fsyncSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { dirname } from 'node:path';

const VERSION = 1;
const FILE_MODE = 0o600;
const MAX_PER_KIND = 3;
const MAX_PER_DAY = 10;
const MAX_STREAKS = 500;

/** The fs functions used here, so a test can make one of them fail. */
export type LimitsFs = {
	readFileSync(file: string, encoding: 'utf8'): string;
	openSync(file: string, flags: string, mode?: number): number;
	writeFileSync(fd: number, data: string, encoding: 'utf8'): void;
	fsyncSync(fd: number): void;
	closeSync(fd: number): void;
	renameSync(from: string, to: string): void;
	rmSync(file: string, options: { force: boolean }): void;
};

export type ReportLimitsOptions = {
	file: string;
	appVersion: string;
	now: () => Date;
	fs?: LimitsFs;
};

export type Reservation = {
	/** The failure kind for a check; the source (main, server, page...) for an error. */
	kind: string;
	/** From reportStreakKey; null for an error and for a check without a watch. */
	streakKey: string | null;
};

export type ReportLimits = {
	/**
	 * Call directly before a send, and send only on true: the report is then counted
	 * and its streak marked, on disk. Never throws. A refusal changes nothing, so a
	 * failure refused by a daily cap can still be reported on a later day.
	 */
	reserve(reservation: Reservation): boolean;
	/** Ends every streak of that watch. Call after each passing check. Never throws. */
	succeeded(watchId: string): void;
};

type State = {
	/** The UTC date the counts are for. */
	day: string;
	total: number;
	perKind: Map<string, number>;
	/** Streak keys, the one marked longest ago first. */
	streaks: Set<string>;
};

/** Names a streak. `kind` and `stage` come from closed lists, so they hold no '|'. */
export function reportStreakKey(watchId: string, kind: string, stage: string): string {
	return `${watchId}|${kind}|${stage}`;
}

/** The whole watch id in a streak key, so that watch 1 is never taken for watch 11. */
function watchOf(streakKey: string): string {
	return streakKey.split('|').slice(0, -2).join('|');
}

/** A plain code like EACCES or ERR_FS_EISDIR, else 'unknown' (as in report-consent.ts). */
function safeCode(error: unknown): string {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === 'string' && /^E[A-Z0-9_]+$/.test(code) ? code : 'unknown';
}

/** Today's UTC date, or null when the clock gives none. */
function utcDay(now: () => Date): string | null {
	try {
		return now().toISOString().slice(0, 10);
	} catch {
		// An invalid date throws here. Without a day there is no daily cap to check, so
		// the caller refuses; there is nothing to log that would help.
		return null;
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** False for NaN (stored as null), negatives, fractions and anything past 2^53. */
const isCount = (value: unknown): value is number =>
	Number.isSafeInteger(value) && Number(value) >= 0;

const emptyState = (): State => ({ day: '', total: 0, perKind: new Map(), streaks: new Set() });

/**
 * The state in a file's contents, or null unless every field is valid: one bad field
 * means something else wrote the file, so none of it is trusted. A stored day needs no
 * check beyond its type, because the counts of any day but today are ignored.
 */
function parseState(contents: string, appVersion: string): State | null {
	let stored: unknown;
	try {
		stored = JSON.parse(contents);
	} catch {
		// Not JSON: the caller logs it like any other bad contents, without the error,
		// whose message quotes the file.
		return null;
	}
	if (!isRecord(stored) || stored.version !== VERSION) return null;
	const { appVersion: storedVersion, day, total, perKind, streaks } = stored;
	if (typeof storedVersion !== 'string' || typeof day !== 'string') return null;
	if (!isCount(total) || !isRecord(perKind) || !Array.isArray(streaks)) return null;
	const kinds = Object.entries(perKind);
	if (!kinds.every((entry): entry is [string, number] => isCount(entry[1]))) return null;
	if (!streaks.every((key) => typeof key === 'string')) return null;
	return {
		day,
		total,
		perKind: new Map(kinds),
		// A new version may have fixed the failure, so each one may be reported again.
		streaks: new Set(storedVersion === appVersion ? streaks.slice(-MAX_STREAKS) : [])
	};
}

/** Makes the rename durable on POSIX; Windows cannot open a folder for fsync. */
function syncDir(dir: string, fs: LimitsFs): void {
	if (process.platform === 'win32') return;
	try {
		const fd = fs.openSync(dir, 'r');
		try {
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		// The rename itself has happened; only a power cut right now could undo it, and
		// some filesystems cannot sync a folder at all.
	}
}

/** Replaces `file`. Throws the fs error on failure, with the old file untouched. */
function replaceFile(file: string, contents: string, fs: LimitsFs): void {
	const temp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
	try {
		const fd = fs.openSync(temp, 'wx', FILE_MODE);
		try {
			fs.writeFileSync(fd, contents, 'utf8');
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(temp, file);
	} catch (error) {
		try {
			fs.rmSync(temp, { force: true });
		} catch {
			// Only clutter: a temp file is never read. The write's own error, thrown
			// below, is the one that matters.
		}
		throw error;
	}
	syncDir(dirname(file), fs);
}

const defaultFs: LimitsFs = {
	readFileSync,
	openSync,
	writeFileSync,
	fsyncSync,
	closeSync,
	renameSync,
	rmSync
};

/** Opens the stored limits. Reads the file now; never throws. */
export function createReportLimits({
	file,
	appVersion,
	now,
	fs = defaultFs
}: ReportLimitsOptions): ReportLimits {
	let loaded: State | null = null;
	let readFailureLogged = false;

	/** The state, or null while the file is there but cannot be read: try again later. */
	function load(): State | null {
		if (loaded !== null) return loaded;
		let contents: string;
		try {
			contents = fs.readFileSync(file, 'utf8');
		} catch (error) {
			// No file is normal until the first report.
			if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
				return (loaded = emptyState());
			}
			// Once: this runs again on every check while the file stays unreadable.
			if (!readFailureLogged) {
				readFailureLogged = true;
				console.warn(
					`[desktop] the report limits could not be read (${safeCode(error)}); ` +
						'no report is sent until they can'
				);
			}
			return null;
		}
		loaded = parseState(contents, appVersion);
		if (loaded === null) {
			console.warn(
				'[desktop] the stored report limits are empty or not valid; they start from nothing'
			);
			loaded = emptyState();
		}
		return loaded;
	}

	/** True once `state` is on disk. */
	function save({ day, total, perKind, streaks }: State): boolean {
		const contents = JSON.stringify({
			version: VERSION,
			appVersion,
			day,
			total,
			perKind: Object.fromEntries(perKind),
			streaks: [...streaks]
		});
		try {
			replaceFile(file, contents, fs);
			return true;
		} catch (error) {
			console.warn(`[desktop] the report limits could not be saved (${safeCode(error)})`);
			return false;
		}
	}

	load();

	return {
		reserve({ kind, streakKey }) {
			const state = load();
			const today = utcDay(now);
			if (state === null || today === null) return false;
			if (streakKey !== null && state.streaks.has(streakKey)) return false;
			// Any other day, a later one too: after a clock that ran ahead is corrected,
			// waiting for the stored day to pass could block for years.
			const sameDay = state.day === today;
			const total = sameDay ? state.total : 0;
			const perKind = new Map(sameDay ? state.perKind : []);
			const ofKind = perKind.get(kind) ?? 0;
			if (total >= MAX_PER_DAY || ofKind >= MAX_PER_KIND) return false;
			perKind.set(kind, ofKind + 1);
			const marked = streakKey === null ? [] : [streakKey];
			const next: State = {
				day: today,
				total: total + 1,
				perKind,
				streaks: new Set([...state.streaks, ...marked].slice(-MAX_STREAKS))
			};
			// Kept in memory only once it is saved, so a refused report is not counted.
			if (!save(next)) return false;
			loaded = next;
			return true;
		},
		succeeded(watchId) {
			const state = load();
			// Unreadable: the streak, if there is one, stays. That is one report fewer.
			if (state === null) return;
			const streaks = new Set([...state.streaks].filter((key) => watchOf(key) !== watchId));
			// Nearly every passing check ends here, without touching the disk.
			if (streaks.size === state.streaks.size) return;
			// Cleared in memory even if the write fails (save logs it): the watch did
			// recover, so its next failure is news. The next write that works saves this
			// too; if the app restarts before one, the old streak is back, which only
			// means one report fewer.
			loaded = { ...state, streaks };
			save(loaded);
		}
	};
}
