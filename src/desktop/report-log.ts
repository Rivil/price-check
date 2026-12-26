// The errors behind the diagnostics file (07-error-reporting c-11): the last 50 report
// events, in memory and in a small JSON file in userData, so that those of a session that
// crashed can still be saved. They are kept whatever the consent, and nothing here makes a
// request.
//
// The user may hand the diagnostics to anyone, so they must never hold more than a report
// would, and the stored file could have been edited by anything. No rule about a value is
// repeated here. The named values of an entry go through report-event.ts's own builders
// once more (the frames as a stack made from them), and the entry is kept only if the
// result is equal to it. What is kept is that new event, never the entry. Events passed to
// add() take the same way, which also makes the copy.
//
// Known residual: text that has the shape of a genuine value (a function called JaneSmith,
// a file src/jane.ts) passes here as it does there.
//
// The event id is left out of the file as well as of text(): nothing needs it, and it
// would tie the diagnostics to a report on the server.
//
// Files are written like report-consent.ts writes the answer: 0600, fsynced to a private
// '.tmp-' file (never read back, so one that a crash leaves is only clutter), renamed over
// the old one, then the folder is synced where the OS allows it. Writes run behind add(),
// one at a time, each with the latest events. One that fails is tried again by the next
// add() or flush(). The folder must exist; the alerts key creates it at startup.
//
// Only fs error codes are logged: messages quote the path, and with it the user name.
// Runs in the Electron main bundle: no $app/* imports, no electron import.
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkEvent, errorEvent, type ReportContext, type ReportEvent } from './report-event.ts';

const VERSION = 1;
const FILE_MODE = 0o600;
const MAX_EVENTS = 50;
// 50 of the largest events there can be (30 frames with the longest names) take about
// 700 kB, so a larger file is not ours. Reading it would hold up the start of the app.
const MAX_BYTES = 1024 * 1024;

export type LogFileHandle = {
	writeFile(data: string, encoding: 'utf8'): Promise<unknown>;
	sync(): Promise<unknown>;
	close(): Promise<unknown>;
};

/** The fs functions used here, so a test can make one of them fail or wait. */
export type LogFs = {
	statSync(file: string): { size: number };
	readFileSync(file: string, encoding: 'utf8'): string;
	open(file: string, flags: string, mode?: number): Promise<LogFileHandle>;
	rename(from: string, to: string): Promise<unknown>;
	rm(file: string, options: { force: boolean }): Promise<unknown>;
};

export type ReportLogOptions = {
	file: string;
	appVersion: string;
	os: string;
	arch: string;
	fs?: LogFs;
};

export type ReportLog = {
	/**
	 * Keeps a copy of an event from report-event.ts; anything else is left out. Never
	 * throws, and never waits for the disk.
	 */
	add(event: ReportEvent): void;
	/**
	 * The diagnostics file: { appVersion, os, arch, errors }, newest error last. A value in
	 * the header that an event would not carry is missing here too.
	 */
	text(): string;
	/**
	 * Settles once the latest events are on disk, or could not be written. Never rejects.
	 * It has no time limit of its own: a disk that hangs holds it up.
	 */
	flush(): Promise<void>;
};

/** A plain code like EACCES or ERR_FS_EISDIR, else 'unknown' (as in report-consent.ts). */
function safeCode(error: unknown): string {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === 'string' && /^E[A-Z0-9_]+$/.test(code) ? code : 'unknown';
}

// Made-up places for the frames, which hold app-relative paths only. The builders take
// them off again. POSIX on every system.
const ROOT = '/app';
const PAGE_ORIGIN = 'http://page.invalid';
const ROOTS = { appRoot: ROOT, serverCwd: ROOT, pageOrigin: PAGE_ORIGIN };

/** What errorEvent reads of an error with this exception and code. */
function errorLike(exception: NonNullable<ReportEvent['exception']>, code: string | undefined) {
	const [{ type, stacktrace }] = exception.values;
	// An event has the innermost frame last, a stack has it first.
	const lines = [...(stacktrace?.frames ?? [])].reverse().map((frame) => {
		const root = frame.filename.startsWith('_app/') ? PAGE_ORIGIN : ROOT;
		const location = `${root}/${frame.filename}:${frame.lineno}:${frame.colno}`;
		return `    at ${frame.function === undefined ? location : `${frame.function} (${location})`}`;
	});
	// A header that matches the message, or the function names would not be trusted.
	return { name: type, code, message: '', stack: ['Error', ...lines].join('\n') };
}

/**
 * A new event with the same content as `entry` and no event id, or null if
 * report-event.ts could not have built `entry`.
 */
function rebuild(entry: unknown): ReportEvent | null {
	try {
		// Only claimed to be an event: whatever is something else throws below, or ends up
		// in a result that is not equal to the entry.
		const { event_id, timestamp, release, fingerprint, tags, exception } = entry as ReportEvent;
		const build = (eventId: string): ReportEvent => {
			const context: ReportContext = {
				appVersion: release?.replace('price-check@', '') ?? '',
				os: tags.os ?? '',
				arch: tags.arch ?? '',
				roots: ROOTS,
				eventId,
				now: new Date(timestamp ?? Number.NaN)
			};
			if (fingerprint[0] === 'check') {
				const { kind, stage, shop, asin } = tags;
				const failure = { ok: false, watchId: null, reason: kind, stage, shop, productId: asin };
				return checkEvent(failure as Parameters<typeof checkEvent>[0], context);
			}
			const source = tags.source as Parameters<typeof errorEvent>[0];
			return errorEvent(source, exception && errorLike(exception, tags.code), context);
		};
		return isDeepStrictEqual(entry, build(event_id ?? '')) ? build('') : null;
	} catch {
		// Not shaped like an event. The caller logs that, without the error, whose message
		// could quote the entry.
		return null;
	}
}

/** The header's values, checked as they are for an event. */
function headerOf({ appVersion, os, arch }: ReportLogOptions) {
	const context = { appVersion, os, arch, roots: ROOTS, eventId: '', now: new Date(0) };
	const { release, tags } = errorEvent('main', null, context);
	return {
		...(release === undefined ? {} : { appVersion }),
		...(tags.os === undefined ? {} : { os: tags.os }),
		...(tags.arch === undefined ? {} : { arch: tags.arch })
	};
}

/** The list in a file's contents, or null if there is none. */
function parseEntries(contents: string): unknown[] | null {
	try {
		const stored = JSON.parse(contents) as { version?: unknown; errors?: unknown };
		// Neither field exists on an array or a primitive, and null throws here.
		if (stored.version === VERSION && Array.isArray(stored.errors)) return stored.errors;
	} catch {
		// Not JSON: logged by the caller like any other bad contents, without the error,
		// whose message quotes the file.
	}
	return null;
}

/** The stored events that are still good; none if there is no such file. Never throws. */
function readEvents(file: string, fs: LogFs): ReportEvent[] {
	let contents: string;
	try {
		if (fs.statSync(file).size > MAX_BYTES) {
			console.warn('[desktop] the stored recent errors are too large; they start from nothing');
			return [];
		}
		contents = fs.readFileSync(file, 'utf8');
	} catch (error) {
		// No file is normal until the first error.
		if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
			console.warn(`[desktop] the recent errors could not be read (${safeCode(error)})`);
		}
		return [];
	}
	const entries = parseEntries(contents);
	if (entries === null) {
		console.warn(
			'[desktop] the stored recent errors are empty or not valid; they start from nothing'
		);
		return [];
	}
	// Cut first: this app never stores more, and it bounds the work.
	const newest = entries.slice(-MAX_EVENTS);
	const events = newest.map(rebuild).filter((event) => event !== null);
	if (events.length < newest.length) {
		console.warn('[desktop] some stored recent errors are not valid and were left out');
	}
	return events;
}

/** Makes the rename durable on POSIX; Windows cannot open a folder for fsync. */
async function syncDir(dir: string, fs: LogFs): Promise<void> {
	if (process.platform === 'win32') return;
	try {
		const handle = await fs.open(dir, 'r');
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	} catch {
		// The rename itself has happened; only a power cut right now could undo it, and
		// some filesystems cannot sync a folder at all.
	}
}

/** Replaces `file`. Throws the fs error on failure, with the old file untouched. */
async function replaceFile(file: string, contents: string, fs: LogFs): Promise<void> {
	const temp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
	try {
		const handle = await fs.open(temp, 'wx', FILE_MODE);
		try {
			await handle.writeFile(contents, 'utf8');
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fs.rename(temp, file);
	} catch (error) {
		try {
			await fs.rm(temp, { force: true });
		} catch {
			// Only clutter: a temp file is never read. The write's own error, thrown below,
			// is the one that matters.
		}
		throw error;
	}
	await syncDir(dirname(file), fs);
}

/** Opens the stored events. Reads the file once, now; never throws. */
export function createReportLog(options: ReportLogOptions): ReportLog {
	const { file, fs = { statSync, readFileSync, open, rename, rm } } = options;
	const header = headerOf(options);
	// Replaced by a new list on every change, so comparing lists tells what is saved.
	let events = readEvents(file, fs);
	let saved = events;
	let writing: Promise<void> | null = null;
	let failureLogged = false;

	/** Writes until the latest events were written or failed to be. Never rejects. */
	async function writeLatest(): Promise<void> {
		let latest: ReportEvent[];
		do {
			latest = events;
			try {
				await replaceFile(file, JSON.stringify({ version: VERSION, errors: latest }), fs);
				saved = latest;
				failureLogged = false;
			} catch (error) {
				// Once until a write works again: a full disk must not add a line per error.
				if (!failureLogged) {
					failureLogged = true;
					console.warn(`[desktop] the recent errors could not be saved (${safeCode(error)})`);
				}
			}
		} while (latest !== events);
		writing = null;
	}

	/** Joins the write that is running, which ends with the latest events, or starts one. */
	const write = (): Promise<void> => (writing ??= writeLatest());

	return {
		add(event) {
			const copy = rebuild(event);
			if (copy === null) {
				console.warn('[desktop] something that is not a report event was not kept');
				return;
			}
			events = [...events, copy].slice(-MAX_EVENTS);
			void write();
		},
		text: () => JSON.stringify({ ...header, errors: events }, null, 2),
		async flush() {
			// While a write runs, what it writes is not saved yet, so this waits for it.
			if (saved !== events) await write();
		}
	};
}
