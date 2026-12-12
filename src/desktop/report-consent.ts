// The answer to "Send error reports?" (07-error-reporting c-1, c-2, c-3, decision
// consent_storage): a small JSON file in userData, {"version":1,"answer":"yes"|"no"}.
// This is what decides whether anything is ever sent, so every failure ends in "not
// granted": a file that is missing or not exactly that shape reads as 'unset'.
//
// Order of events, which matters more here than the JSON:
// - 'no' counts in memory before set() returns, whatever the disk does. If it cannot
//   be written, the old file is deleted, or else emptied in place, so an earlier
//   'yes' does not come back at the next launch.
// - 'yes' counts only once it has been renamed into place, and only if no 'no' was
//   given in the meantime.
// - Writes run one at a time in call order, and a 'no' is always written. So when a
//   'no' arrives while a 'yes' is being renamed, the 'no' still lands after it.
//
// Files are written like alerts-key.ts writes a migrated key: 0600, fsynced to a
// private '.tmp-' file (never read as an answer), renamed over the old one, then the
// folder is synced where the OS allows it. As there, a failed rename is not retried
// on Windows, where a virus scanner can hold the file: 'no' has its fallbacks, and
// for 'yes' the user is told and can answer again. The folder must exist; the alerts
// key creates it at startup.
//
// Only fs error codes are logged: messages quote the path, and with it the user name.
// Runs in the Electron main bundle: no $app/* imports, no electron import.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

const VERSION = 1;
const FILE_MODE = 0o600;

/** 'unset': never answered, or the stored answer could not be read. */
export type ReportAnswer = 'unset' | 'yes' | 'no';

export type ConsentFileHandle = {
	writeFile(data: string, encoding: 'utf8'): Promise<unknown>;
	truncate(length: number): Promise<unknown>;
	sync(): Promise<unknown>;
	close(): Promise<unknown>;
};

/** The fs functions used here, so a test can make one of them fail or wait. */
export type ConsentFs = {
	readFileSync(file: string, encoding: 'utf8'): string;
	open(file: string, flags: string, mode?: number): Promise<ConsentFileHandle>;
	rename(from: string, to: string): Promise<unknown>;
	rm(file: string, options: { force: boolean }): Promise<unknown>;
};

export type ReportConsent = {
	answer(): ReportAnswer;
	/** True only for a 'yes' that is stored and has not been withdrawn. */
	granted(): boolean;
	/**
	 * Never rejects. True once the answer is on disk; false if it could not be saved,
	 * or if it was a 'yes' that a later 'no' overtook. A 'no' is in effect either way.
	 */
	set(answer: 'yes' | 'no'): Promise<boolean>;
	/**
	 * Calls `listener` synchronously inside set('no') whenever the answer was not
	 * already 'no', so also for a first 'no' from 'unset'. granted() is already false.
	 */
	onWithdrawn(listener: () => void): void;
};

/** A plain code like EACCES or ERR_FS_EISDIR, else 'unknown' (never a message). */
function safeCode(error: unknown): string {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === 'string' && /^E[A-Z0-9_]+$/.test(code) ? code : 'unknown';
}

/** The stored answer; 'unset' for anything else, logged unless there is no file yet. */
function readAnswer(file: string, fs: ConsentFs): ReportAnswer {
	let contents: string;
	try {
		contents = fs.readFileSync(file, 'utf8');
	} catch (error) {
		// No file is a normal first launch.
		if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
			console.warn(`[desktop] the report answer could not be read (${safeCode(error)})`);
		}
		return 'unset';
	}
	try {
		// Neither field exists on an array or a primitive, and null throws here.
		const { version, answer } = JSON.parse(contents) as { version?: unknown; answer?: unknown };
		if (version === VERSION && (answer === 'yes' || answer === 'no')) return answer;
	} catch {
		// Not JSON: logged below like any other bad contents, without the error, whose
		// message quotes the file.
	}
	// Empty is also what discardFile leaves when a 'no' could not be written.
	console.warn('[desktop] the stored report answer is empty or not valid; it counts as not given');
	return 'unset';
}

/** Makes a rename or delete durable on POSIX; Windows cannot open a folder for fsync. */
async function syncDir(dir: string, fs: ConsentFs): Promise<void> {
	if (process.platform === 'win32') return;
	try {
		const handle = await fs.open(dir, 'r');
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	} catch {
		// The change itself has happened; only a power cut right now could undo it, and
		// some filesystems cannot sync a folder at all.
	}
}

/**
 * Replaces `file` with one holding `answer`, unless `stillWanted` is false by the
 * time it is written. Throws the fs error on failure; no temp file is left behind.
 */
async function replaceFile(
	file: string,
	answer: 'yes' | 'no',
	fs: ConsentFs,
	stillWanted: () => boolean
): Promise<boolean> {
	const temp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
	try {
		const handle = await fs.open(temp, 'wx', FILE_MODE);
		try {
			await handle.writeFile(JSON.stringify({ version: VERSION, answer }), 'utf8');
			await handle.sync();
		} finally {
			await handle.close();
		}
		if (stillWanted()) {
			await fs.rename(temp, file);
			return true;
		}
	} catch (error) {
		await removeTemp(temp, fs);
		throw error;
	}
	await removeTemp(temp, fs);
	return false;
}

/** A temp file that cannot be removed is only clutter: it is never read. */
async function removeTemp(temp: string, fs: ConsentFs): Promise<void> {
	await fs.rm(temp, { force: true }).catch(() => undefined);
}

/** Gets rid of a stored 'yes' that could not be replaced: deleted, or else emptied. */
async function discardFile(file: string, fs: ConsentFs): Promise<void> {
	try {
		await fs.rm(file, { force: true });
		return;
	} catch (error) {
		console.warn(`[desktop] the old report answer could not be deleted (${safeCode(error)})`);
	}
	try {
		const handle = await fs.open(file, 'r+');
		try {
			await handle.truncate(0);
			await handle.sync();
		} finally {
			await handle.close();
		}
	} catch (error) {
		console.warn(`[desktop] the old report answer could not be emptied (${safeCode(error)})`);
	}
}

/** Opens the stored answer. Reads the file once, now; never throws. */
export function createReportConsent(
	file: string,
	fs: ConsentFs = { readFileSync, open, rename, rm }
): ReportConsent {
	const dir = dirname(file);
	const listeners: (() => void)[] = [];
	let current = readAnswer(file, fs);
	// How often 'no' was given: a 'yes' is overtaken if this has moved since its call.
	let refusals = 0;
	let lastWrite: Promise<unknown> = Promise.resolve();

	/** Runs `write` after every earlier one. `write` must not reject. */
	function enqueue(write: () => Promise<boolean>): Promise<boolean> {
		const result = lastWrite.then(write);
		lastWrite = result;
		return result;
	}

	async function storeYes(refusalsAtCall: number): Promise<boolean> {
		const stillWanted = () => refusals === refusalsAtCall;
		try {
			if (!(await replaceFile(file, 'yes', fs, stillWanted))) return false;
		} catch (error) {
			console.warn(`[desktop] the report answer could not be saved (${safeCode(error)})`);
			return false;
		}
		// Overtaken during the rename: the file says 'yes', but that 'no' is queued
		// behind this write and replaces or removes it.
		if (!stillWanted()) return false;
		current = 'yes';
		await syncDir(dir, fs);
		return true;
	}

	async function storeNo(): Promise<boolean> {
		let saved = true;
		try {
			await replaceFile(file, 'no', fs, () => true);
		} catch (error) {
			console.warn(`[desktop] the report answer could not be saved (${safeCode(error)})`);
			saved = false;
			await discardFile(file, fs);
		}
		await syncDir(dir, fs);
		return saved;
	}

	function withdraw(): void {
		const changed = current !== 'no';
		current = 'no';
		refusals += 1;
		if (!changed) return;
		for (const listener of [...listeners]) {
			try {
				listener();
			} catch {
				// Its text is not logged: it could hold anything a report was built from.
				console.warn('[desktop] a listener for withdrawn report consent failed');
			}
		}
	}

	return {
		answer: () => current,
		granted: () => current === 'yes',
		set(answer) {
			// Anything but a 'yes' is a 'no', should an unchecked value get this far.
			if (answer === 'yes') {
				const refusalsAtCall = refusals;
				return enqueue(() => storeYes(refusalsAtCall));
			}
			// Queued before the listeners run, so a 'yes' given by one of them is later.
			const stored = enqueue(storeNo);
			withdraw();
			return stored;
		},
		onWithdrawn(listener) {
			listeners.push(listener);
		}
	};
}
