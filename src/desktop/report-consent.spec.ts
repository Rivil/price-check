// "Re-opened" means a second store on the same folder with the real fs: what the
// next launch (or a newer app version) would read.
//
// Failures are injected through the fs parameter, never with chmod: the specs also
// run on Windows, where chmod makes nothing unreadable. Files are told apart by
// path: the answer file itself, its folder, and '<file>.tmp-*' beside it.
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import { createReportConsent, type ConsentFileHandle, type ConsentFs } from './report-consent.ts';

const YES = '{"version":1,"answer":"yes"}';
const NO = '{"version":1,"answer":"no"}';
const MARKER = 'marker-in-error-text';

let dir: string;
let file: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'apc-consent-'));
	file = join(dir, 'report-consent.json');
	warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	removeTempDir(dir);
});

const realFs: ConsentFs = { readFileSync, open, rename, rm };
const reopened = () => createReportConsent(file);
const isTemp = (path: string) => path.startsWith(`${file}.tmp-`);
const temps = () => readdirSync(dir).filter((name) => name.includes('.tmp-'));

function fsError(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: ${MARKER} ${file}`), { code });
}

async function fail(code: string): Promise<never> {
	throw fsError(code);
}

/** realFs with some operations on an open temp file replaced. */
function withTempHandle(over: Partial<ConsentFileHandle>): ConsentFs {
	return {
		...realFs,
		open: async (path, flags, mode) => {
			const handle = await open(path, flags, mode);
			if (!isTemp(path)) return handle;
			return {
				writeFile: (data, encoding) => handle.writeFile(data, encoding),
				truncate: (length) => handle.truncate(length),
				sync: () => handle.sync(),
				...over,
				// Always the real close, so Windows can delete the folder afterwards.
				close: async () => {
					await handle.close();
					await over.close?.();
				}
			};
		}
	};
}

/** Every step at which writing an answer can fail. */
const failedWrites: [string, () => ConsentFs][] = [
	[
		'creating the temp file',
		() => ({
			...realFs,
			open: (path, flags, mode) => (isTemp(path) ? fail('EACCES') : open(path, flags, mode))
		})
	],
	['writing it', () => withTempHandle({ writeFile: () => fail('ENOSPC') })],
	['syncing it', () => withTempHandle({ sync: () => fail('EIO') })],
	['closing it', () => withTempHandle({ close: () => fail('EIO') })],
	['renaming it', () => ({ ...realFs, rename: () => fail('EPERM') })]
];

/** Deleting the answer file fails; temp files can still be deleted. */
const undeletable = (fs: ConsentFs): ConsentFs => ({
	...fs,
	rm: (path, options) => (path === file ? fail('EBUSY') : fs.rm(path, options))
});

/** Opening the answer file to empty it fails. */
const unopenable = (fs: ConsentFs): ConsentFs => ({
	...fs,
	open: (path, flags, mode) => (path === file ? fail('EACCES') : fs.open(path, flags, mode))
});

type Gate = { arrived: Promise<void>; arrive(): void; released: Promise<void>; release(): void };

function gate(): Gate {
	let arrive!: () => void;
	let release!: () => void;
	const arrived = new Promise<void>((done) => (arrive = done));
	const released = new Promise<void>((done) => (release = done));
	return { arrived, arrive, released, release };
}

/** realFs whose nth rename (from 1) waits at a gate before it happens. */
function heldRename(nth: number, held: Gate, after: ConsentFs['rename'] = rename): ConsentFs {
	let calls = 0;
	return {
		...realFs,
		rename: async (from, to) => {
			calls += 1;
			if (calls !== nth) return after(from, to);
			held.arrive();
			await held.released;
			return rename(from, to);
		}
	};
}

/**
 * Time for a 'no' that did not wait for the held 'yes' to finish first, so that the
 * 'yes' released afterwards would land on top of it. A correct store writes nothing.
 */
const timeToOvertake = () => new Promise((done) => setTimeout(done, 30));

describe('reading the answer', () => {
	it.each([
		['yes', YES, true],
		['no', NO, false]
	] as const)('reads a stored %s', (answer, contents, granted) => {
		writeFileSync(file, contents);

		expect(reopened().answer()).toBe(answer);
		expect(reopened().granted()).toBe(granted);
	});

	it.each([
		['empty', ''],
		['whitespace', ' \n'],
		['truncated', YES.slice(0, -1)],
		['cut inside the answer', YES.slice(0, -3)],
		['not JSON', 'yes'],
		['[]', '[]'],
		['a filled array', `[${YES}]`],
		['null', 'null'],
		['a string', '"yes"'],
		['true', 'true'],
		['no answer', '{"version":1}'],
		['answer YES', '{"version":1,"answer":"YES"}'],
		['answer true', '{"version":1,"answer":true}'],
		['answer in an array', '{"version":1,"answer":["yes"]}'],
		['answer unset', '{"version":1,"answer":"unset"}'],
		['no version', '{"answer":"yes"}'],
		['version 0', '{"version":0,"answer":"yes"}'],
		['version 2', '{"version":2,"answer":"yes"}'],
		['version "1"', '{"version":"1","answer":"yes"}']
	])('anything unreadable is not given: %s', (_, contents) => {
		writeFileSync(file, contents);

		expect(reopened().answer()).toBe('unset');
		expect(reopened().granted()).toBe(false);
	});

	it('anything unreadable is not given: missing file, missing folder', () => {
		expect(reopened().answer()).toBe('unset');
		expect(reopened().granted()).toBe(false);
		expect(createReportConsent(join(dir, 'gone', 'x.json')).answer()).toBe('unset');
	});

	it('anything unreadable is not given: a directory at the path, which set cannot replace', async () => {
		mkdirSync(file);
		const store = reopened();

		expect(store.answer()).toBe('unset');
		expect(await store.set('yes')).toBe(false);
		expect(store.granted()).toBe(false);
		expect(await store.set('no')).toBe(false);
		expect(store.answer()).toBe('no');
		expect(reopened().granted()).toBe(false);
	});

	it('anything unreadable is not given: a read that fails', () => {
		writeFileSync(file, YES);
		const readFails = () => {
			throw fsError('EACCES');
		};

		const store = createReportConsent(file, { ...realFs, readFileSync: readFails });

		expect(store.answer()).toBe('unset');
		expect(store.granted()).toBe(false);
	});

	it('a missing file is a normal first launch: nothing is logged', () => {
		reopened();
		createReportConsent(join(dir, 'gone', 'x.json'));

		expect(warn).not.toHaveBeenCalled();
	});

	it.each([YES, NO])('a valid file logs nothing: %s', (contents) => {
		writeFileSync(file, contents);
		reopened();

		expect(warn).not.toHaveBeenCalled();
	});

	it.each([
		['empty', ''],
		['broken JSON', MARKER],
		['truncated', `{"version":1,"answer":"${MARKER}`],
		['null', 'null'],
		['an array', `["${MARKER}"]`],
		['a string', `"${MARKER}"`],
		['another version', `{"version":"${MARKER}","answer":"yes"}`],
		['another answer', `{"version":1,"answer":"${MARKER}"}`]
	])('a file without a valid answer logs one fixed warning: %s', (_, contents) => {
		writeFileSync(file, contents);

		expect(reopened().answer()).toBe('unset');

		expect(warn.mock.calls).toEqual([
			['[desktop] the stored report answer is empty or not valid; it counts as not given']
		]);
	});

	it('a directory at the path logs one warning with its code', () => {
		mkdirSync(file);

		expect(reopened().answer()).toBe('unset');

		expect(warn.mock.calls).toEqual([
			[expect.stringMatching(/^\[desktop\] the report answer could not be read \(E[A-Z]+\)$/)]
		]);
	});

	it.each([
		['EACCES', 'EACCES'],
		['ERR_FS_EISDIR', 'ERR_FS_EISDIR'],
		['E2BIG', 'E2BIG'],
		[`EACCES ${MARKER}`, 'unknown'],
		[`EACCES\n${MARKER}`, 'unknown'],
		[MARKER, 'unknown'],
		['', 'unknown'],
		[undefined, 'unknown'],
		[13, 'unknown']
	])('a failed read with code %j logs one warning with %s only', (code, logged) => {
		const error = Object.assign(new Error(`${MARKER} ${file}`), { code, path: MARKER });
		const store = createReportConsent(file, {
			...realFs,
			readFileSync: () => {
				throw error;
			}
		});

		expect(store.answer()).toBe('unset');

		expect(warn.mock.calls).toEqual([
			[`[desktop] the report answer could not be read (${logged})`]
		]);
	});

	it('reads the file once: a later change on disk does not change the answer', () => {
		writeFileSync(file, NO);
		const store = reopened();

		writeFileSync(file, YES);

		expect(store.answer()).toBe('no');
		expect(store.granted()).toBe(false);
	});

	it('a leftover temp file is never read as an answer', async () => {
		writeFileSync(`${file}.tmp-1-abcdef`, YES);
		expect(reopened().answer()).toBe('unset');

		// The app stopped between writing a 'yes' and renaming it.
		const held = gate();
		const store = createReportConsent(file, heldRename(1, held));
		const saving = store.set('yes');
		await held.arrived;
		expect(temps()).toHaveLength(2);
		expect(reopened().answer()).toBe('unset');

		held.release();
		await saving;
	});
});

describe('saving the answer', () => {
	it.each([
		['yes', YES],
		['no', NO]
	] as const)('%s survives re-opening the store', async (answer, contents) => {
		expect(await reopened().set(answer)).toBe(true);

		expect(reopened().answer()).toBe(answer);
		expect(reopened().granted()).toBe(answer === 'yes');
		expect(readFileSync(file, 'utf8')).toBe(contents);
		expect(temps()).toEqual([]);
	});

	it('a later answer replaces an earlier one, both ways', async () => {
		const store = reopened();
		for (const answer of ['yes', 'no', 'yes', 'no'] as const) {
			expect(await store.set(answer)).toBe(true);
			expect(store.answer()).toBe(answer);
			expect(reopened().answer()).toBe(answer);
		}
	});

	it.skipIf(process.platform === 'win32')('creates the file with mode 0600', async () => {
		await reopened().set('yes');

		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	it('syncs the new file before renaming it', async () => {
		const steps: string[] = [];
		const fs = withTempHandle({ sync: async () => steps.push('sync') });
		const store = createReportConsent(file, {
			...fs,
			rename: async (from, to) => {
				steps.push('rename');
				await rename(from, to);
			}
		});

		await store.set('yes');

		expect(steps).toEqual(['sync', 'rename']);
	});

	it.each(['yes', 'no'] as const)(
		'a folder that cannot be synced does not undo a renamed %s',
		async (answer) => {
			const store = createReportConsent(file, {
				...realFs,
				open: (path, flags, mode) => (path === dir ? fail('EINVAL') : open(path, flags, mode))
			});

			expect(await store.set(answer)).toBe(true);
			expect(store.answer()).toBe(answer);
			expect(reopened().answer()).toBe(answer);
		}
	);

	it('anything but yes at runtime counts as no', async () => {
		writeFileSync(file, YES);
		const store = reopened();

		const saved = store.set('YES' as 'yes');

		expect(store.granted()).toBe(false);
		expect(await saved).toBe(true);
		expect(readFileSync(file, 'utf8')).toBe(NO);
	});
});

describe('a failed yes', () => {
	it.each(failedWrites)('%s: the answer stays unset', async (_, fs) => {
		const store = createReportConsent(file, fs());

		expect(await store.set('yes')).toBe(false);

		expect(store.answer()).toBe('unset');
		expect(store.granted()).toBe(false);
		expect(reopened().answer()).toBe('unset');
		expect(temps()).toEqual([]);
	});

	it.each(failedWrites)('%s: an earlier no stays', async (_, fs) => {
		writeFileSync(file, NO);
		const store = createReportConsent(file, fs());

		expect(await store.set('yes')).toBe(false);

		expect(store.answer()).toBe('no');
		expect(reopened().answer()).toBe('no');
	});

	it('does not block the next answer', async () => {
		let calls = 0;
		const store = createReportConsent(file, {
			...realFs,
			rename: (from, to) => (++calls === 1 ? fail('EPERM') : rename(from, to))
		});

		expect(await store.set('yes')).toBe(false);
		expect(await store.set('yes')).toBe(true);
		expect(store.granted()).toBe(true);
	});
});

describe('withdrawal', () => {
	it('withdrawal is immediate: not granted on the line after set', async () => {
		writeFileSync(file, YES);
		const store = reopened();
		expect(store.granted()).toBe(true);

		const saved = store.set('no');
		expect(store.granted()).toBe(false);
		expect(store.answer()).toBe('no');

		expect(await saved).toBe(true);
		expect(store.granted()).toBe(false);
		expect(reopened().answer()).toBe('no');
	});

	it.each(failedWrites)('%s fails: the old yes is deleted', async (_, fs) => {
		writeFileSync(file, YES);
		const store = createReportConsent(file, fs());

		expect(await store.set('no')).toBe(false);

		expect(store.answer()).toBe('no');
		expect(existsSync(file)).toBe(false);
		expect(reopened().granted()).toBe(false);
		expect(temps()).toEqual([]);
	});

	it.each(failedWrites)('%s and deleting fail: the old yes is emptied', async (_, fs) => {
		writeFileSync(file, YES);
		const store = createReportConsent(file, undeletable(fs()));

		expect(await store.set('no')).toBe(false);

		expect(store.answer()).toBe('no');
		expect(readFileSync(file, 'utf8')).toBe('');
		expect(reopened().answer()).toBe('unset');
	});

	it.each(failedWrites)('%s, deleting and emptying fail: off until restart', async (_, fs) => {
		writeFileSync(file, YES);
		const store = createReportConsent(file, unopenable(undeletable(fs())));

		expect(await store.set('no')).toBe(false);

		expect(store.answer()).toBe('no');
		expect(store.granted()).toBe(false);
	});
});

describe('last answer wins', () => {
	it('yes then no, not awaited', async () => {
		const store = reopened();

		const results = await Promise.all([store.set('yes'), store.set('no')]);

		expect(results).toEqual([false, true]);
		expect(store.answer()).toBe('no');
		expect(reopened().answer()).toBe('no');
		expect(temps()).toEqual([]);
	});

	it('no then yes, not awaited', async () => {
		const store = reopened();

		const results = await Promise.all([store.set('no'), store.set('yes')]);

		expect(results).toEqual([true, true]);
		expect(store.answer()).toBe('yes');
		expect(reopened().answer()).toBe('yes');
	});

	it.each([
		[['yes', 'no', 'yes'], 'yes'],
		[['no', 'yes', 'no'], 'no'],
		[['yes', 'yes'], 'yes'],
		[['yes', 'no', 'yes', 'no'], 'no']
	] as const)('%j ends as %s', async (answers, last) => {
		const store = reopened();

		await Promise.all(answers.map((answer) => store.set(answer)));

		expect(store.answer()).toBe(last);
		expect(reopened().answer()).toBe(last);
	});

	it('two yes calls in a row both succeed', async () => {
		const store = reopened();

		expect(await Promise.all([store.set('yes'), store.set('yes')])).toEqual([true, true]);
	});

	it('a no while yes is still being written: yes is never renamed into place', async () => {
		const held = gate();
		const slow = withTempHandle({
			sync: async () => {
				held.arrive();
				await held.released;
			}
		});
		const renamed: string[] = [];
		const store = createReportConsent(file, {
			...slow,
			rename: async (from, to) => {
				renamed.push(readFileSync(from, 'utf8'));
				await rename(from, to);
			}
		});

		const yes = store.set('yes');
		await held.arrived;
		const no = store.set('no');
		expect(store.answer()).toBe('no');
		held.release();

		expect(await yes).toBe(false);
		expect(store.granted()).toBe(false);
		expect(await no).toBe(true);
		expect(renamed).toEqual([NO]);
		expect(store.answer()).toBe('no');
		expect(reopened().answer()).toBe('no');
		expect(temps()).toEqual([]);
	});

	it('a no while yes is being renamed: the late rename never grants', async () => {
		const held = gate();
		const store = createReportConsent(file, heldRename(1, held));

		const yes = store.set('yes');
		await held.arrived;
		const no = store.set('no');
		await timeToOvertake();
		held.release();

		expect(await yes).toBe(false);
		expect(store.granted()).toBe(false);
		expect(await no).toBe(true);
		expect(store.answer()).toBe('no');
		expect(reopened().answer()).toBe('no');
	});

	it.each([
		['deleted', (fs: ConsentFs) => fs],
		['emptied', undeletable]
	] as const)('a late yes is on disk and the no cannot be written: it is %s', async (how, wrap) => {
		const held = gate();
		const store = createReportConsent(file, wrap(heldRename(1, held, () => fail('EPERM'))));

		const yes = store.set('yes');
		await held.arrived;
		const no = store.set('no');
		await timeToOvertake();
		held.release();

		expect(await yes).toBe(false);
		expect(await no).toBe(false);
		expect(store.answer()).toBe('no');
		expect(existsSync(file)).toBe(how === 'emptied');
		expect(reopened().granted()).toBe(false);
	});

	it('a late yes is on disk and nothing can remove it: still off in this run', async () => {
		const held = gate();
		const store = createReportConsent(
			file,
			unopenable(undeletable(heldRename(1, held, () => fail('EPERM'))))
		);

		const yes = store.set('yes');
		await held.arrived;
		const no = store.set('no');
		await timeToOvertake();
		held.release();

		expect(await Promise.all([yes, no])).toEqual([false, false]);
		expect(store.answer()).toBe('no');
	});

	it('a yes after a no in flight counts only once its own rename has succeeded', async () => {
		writeFileSync(file, YES);
		const first = gate();
		const second = gate();
		const inner = heldRename(1, second);
		let calls = 0;
		const store = createReportConsent(file, {
			...inner,
			rename: async (from, to) => {
				calls += 1;
				if (calls > 1) return inner.rename(from, to);
				first.arrive();
				await first.released;
				return rename(from, to);
			}
		});

		const no = store.set('no');
		await first.arrived;
		const yes = store.set('yes');
		expect(store.answer()).toBe('no');
		first.release();
		expect(await no).toBe(true);

		await second.arrived;
		expect(store.answer()).toBe('no');
		expect(reopened().answer()).toBe('no');
		second.release();

		expect(await yes).toBe(true);
		expect(store.answer()).toBe('yes');
		expect(reopened().answer()).toBe('yes');
	});

	it('a yes after a failed no is kept: the fallback never removes the newer file', async () => {
		writeFileSync(file, YES);
		let calls = 0;
		const store = createReportConsent(file, {
			...realFs,
			rename: (from, to) => (++calls === 1 ? fail('EPERM') : rename(from, to))
		});

		expect(await Promise.all([store.set('no'), store.set('yes')])).toEqual([false, true]);

		expect(store.answer()).toBe('yes');
		expect(reopened().answer()).toBe('yes');
	});
});

describe('onWithdrawn', () => {
	it('fires synchronously, after the answer is off, even if the write then fails', async () => {
		writeFileSync(file, YES);
		const store = createReportConsent(file, { ...realFs, rename: () => fail('EPERM') });
		const seen: boolean[] = [];
		store.onWithdrawn(() => seen.push(store.granted()));

		const saved = store.set('no');
		expect(seen).toEqual([false]);

		expect(await saved).toBe(false);
		expect(seen).toEqual([false]);
	});

	it('fires once per withdrawal: not for a repeated no, again after a new yes', async () => {
		writeFileSync(file, YES);
		const store = reopened();
		const listener = vi.fn();
		store.onWithdrawn(listener);

		await Promise.all([store.set('no'), store.set('no')]);
		expect(listener).toHaveBeenCalledTimes(1);

		await store.set('yes');
		expect(listener).toHaveBeenCalledTimes(1);
		await store.set('no');
		expect(listener).toHaveBeenCalledTimes(2);
	});

	it('a first no, from unset, fires too; a stored no said again does not', async () => {
		const store = reopened();
		const first = vi.fn();
		store.onWithdrawn(first);
		await store.set('no');
		expect(first).toHaveBeenCalledTimes(1);

		const later = reopened();
		const second = vi.fn();
		later.onWithdrawn(second);
		await later.set('no');
		expect(second).not.toHaveBeenCalled();
	});

	it('a throwing listener stops neither the withdrawal nor the other listeners', async () => {
		writeFileSync(file, YES);
		const store = reopened();
		const before = vi.fn();
		const after = vi.fn();
		store.onWithdrawn(before);
		store.onWithdrawn(() => {
			throw new Error(MARKER);
		});
		store.onWithdrawn(after);

		const saved = store.set('no');

		expect(store.granted()).toBe(false);
		expect(before).toHaveBeenCalledTimes(1);
		expect(after).toHaveBeenCalledTimes(1);
		expect(await saved).toBe(true);
		expect(reopened().answer()).toBe('no');
		expect(JSON.stringify(warn.mock.calls)).not.toContain(MARKER);
	});

	it('a listener that answers yes again is the later answer', async () => {
		writeFileSync(file, YES);
		const store = reopened();
		let again: Promise<boolean> | undefined;
		store.onWithdrawn(() => (again = store.set('yes')));

		const no = store.set('no');
		expect(store.granted()).toBe(false);

		expect(await Promise.all([no, again])).toEqual([true, true]);
		expect(store.answer()).toBe('yes');
		expect(reopened().answer()).toBe('yes');
	});
});

it('logs the error code and nothing else of the error', async () => {
	writeFileSync(file, YES);
	const fs = unopenable(undeletable({ ...realFs, rename: () => fail('EPERM') }));

	await createReportConsent(file, fs).set('no');

	const logged = JSON.stringify(warn.mock.calls);
	for (const code of ['EPERM', 'EBUSY', 'EACCES']) expect(logged).toContain(code);
	expect(logged).not.toContain(MARKER);
	expect(logged).not.toContain('report-consent.json');
});
