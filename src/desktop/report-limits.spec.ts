// "Re-opened" means a second instance on the same folder with the real fs: what the
// next launch (or a newer app version) would read.
//
// Failures are injected through the fs parameter, never with chmod: the specs also
// run on Windows, where chmod makes nothing unreadable. fs calls on an open file are
// told apart by the descriptor openSync gave for a '<file>.tmp-*' path.
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import { createReportLimits, reportStreakKey, type LimitsFs } from './report-limits.ts';

const V1 = '0.2.0';
const V2 = '0.2.1';
const DAY1 = '2026-12-11';
const DAY2 = '2026-12-12';
const MARKER = 'marker-in-error-text';
const NOT_VALID =
	'[desktop] the stored report limits are empty or not valid; they start from nothing';

let dir: string;
let file: string;
let clock: Date;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'apc-limits-'));
	file = join(dir, 'report-limits.json');
	clock = new Date(`${DAY1}T12:00:00Z`);
	warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	removeTempDir(dir);
});

const realFs: LimitsFs = {
	readFileSync,
	openSync,
	writeFileSync,
	fsyncSync,
	closeSync,
	renameSync,
	rmSync
};
const reopened = (appVersion = V1, fs?: LimitsFs) =>
	createReportLimits({ file, appVersion, now: () => clock, fs });
const isTemp = (path: string) => path.startsWith(`${file}.tmp-`);
const temps = () => readdirSync(dir).filter((name) => name.includes('.tmp-'));
const stored = () => JSON.parse(readFileSync(file, 'utf8'));

const check = (watchId: string, kind = 'blocked', stage = 'fetch') => ({
	kind,
	streakKey: reportStreakKey(watchId, kind, stage)
});
const error = (kind: string) => ({ kind, streakKey: null });

/** A valid stored file with some fields replaced. */
const contents = (over: Record<string, unknown> = {}) =>
	JSON.stringify({
		version: 1,
		appVersion: V1,
		day: DAY1,
		total: 1,
		perKind: { blocked: 1 },
		streaks: ['w1|blocked|fetch'],
		...over
	});

function fail(code: string): never {
	throw Object.assign(new Error(`${code}: ${MARKER} ${file}`), { code });
}

/** realFs with a step on the open temp file replaced; the folder's is left alone. */
function onTemp(over: Partial<Pick<LimitsFs, 'writeFileSync' | 'fsyncSync' | 'closeSync'>>) {
	const open = new Set<number>();
	return {
		...realFs,
		openSync: (path, flags, mode) => {
			const fd = openSync(path, flags, mode);
			if (isTemp(path)) open.add(fd);
			return fd;
		},
		writeFileSync: (fd, data, encoding) =>
			(over.writeFileSync ?? writeFileSync)(fd, data, encoding),
		fsyncSync: (fd) => (open.has(fd) && over.fsyncSync ? over.fsyncSync(fd) : fsyncSync(fd)),
		closeSync: (fd) => {
			// Always the real close, so Windows can delete the folder afterwards.
			closeSync(fd);
			if (open.delete(fd)) over.closeSync?.(fd);
		}
	} satisfies LimitsFs;
}

/** Every step at which writing the file can fail. */
const failedWrites: [string, string, () => LimitsFs][] = [
	[
		'creating the temp file',
		'EACCES',
		() => ({
			...realFs,
			openSync: (path, flags, mode) => (isTemp(path) ? fail('EACCES') : openSync(path, flags, mode))
		})
	],
	['writing it', 'ENOSPC', () => onTemp({ writeFileSync: () => fail('ENOSPC') })],
	['syncing it', 'EIO', () => onTemp({ fsyncSync: () => fail('EIO') })],
	['closing it', 'EDQUOT', () => onTemp({ closeSync: () => fail('EDQUOT') })],
	['renaming it', 'EPERM', () => ({ ...realFs, renameSync: () => fail('EPERM') })]
];

describe('once per streak', () => {
	it('the same watch, kind and stage is reported once', () => {
		const limits = reopened();

		expect(limits.reserve(check('w1'))).toBe(true);
		expect(limits.reserve(check('w1'))).toBe(false);
	});

	it('also through a new instance on the same file, and on later days', () => {
		expect(reopened().reserve(check('w1'))).toBe(true);

		expect(reopened().reserve(check('w1'))).toBe(false);
		clock = new Date(`${DAY2}T12:00:00Z`);
		expect(reopened().reserve(check('w1'))).toBe(false);
		clock = new Date('2027-03-01T12:00:00Z');
		expect(reopened().reserve(check('w1'))).toBe(false);
	});

	it('another stage, kind or watch is another streak', () => {
		const limits = reopened();
		limits.reserve(check('w1', 'blocked', 'fetch'));

		expect(limits.reserve(check('w1', 'blocked', 'classify'))).toBe(true);
		expect(limits.reserve(check('w1', 'fetch_failed', 'fetch'))).toBe(true);
		expect(limits.reserve(check('w2', 'blocked', 'fetch'))).toBe(true);
	});

	it('a refused repeat does not use up the daily counts', () => {
		const limits = reopened();
		limits.reserve(check('w1'));
		for (let i = 0; i < 20; i++) limits.reserve(check('w1'));

		expect(stored()).toMatchObject({ total: 1, perKind: { blocked: 1 } });
	});

	it('without a streak key only the daily caps apply', () => {
		const limits = reopened();

		expect([1, 2, 3, 4].map(() => limits.reserve(error('main')))).toEqual([
			true,
			true,
			true,
			false
		]);
		expect(stored().streaks).toEqual([]);
	});
});

describe('a streak ends', () => {
	it('succeeded allows the next report, in this run and the next', () => {
		const limits = reopened();
		limits.reserve(check('w1'));
		limits.succeeded('w1');

		expect(stored().streaks).toEqual([]);
		expect(reopened().reserve(check('w1'))).toBe(true);
		expect(limits.reserve(check('w1'))).toBe(true);
	});

	it('succeeded clears every streak of that watch and no other', () => {
		const limits = reopened();
		limits.reserve(check('1', 'blocked', 'fetch'));
		limits.reserve(check('1', 'parse_failed', 'classify'));
		limits.reserve(check('11', 'blocked', 'fetch'));
		limits.reserve(check('21', 'fetch_failed', 'fetch'));

		limits.succeeded('1');

		expect(stored().streaks).toEqual(['11|blocked|fetch', '21|fetch_failed|fetch']);
		expect(limits.reserve(check('11', 'blocked', 'fetch'))).toBe(false);
		expect(limits.reserve(check('21', 'fetch_failed', 'fetch'))).toBe(false);
		expect(limits.reserve(check('1', 'blocked', 'fetch'))).toBe(true);
		expect(limits.reserve(check('1', 'parse_failed', 'classify'))).toBe(true);
	});

	it('watch ids are compared whole, even one that holds the separator', () => {
		writeFileSync(file, contents({ streaks: ['a|b|blocked|fetch', 'blocked|parse_failed|fetch'] }));
		const limits = reopened();

		for (const other of ['a', 'b', 'a|b|blocked', 'fetch', 'parse_failed', '', 'A|B']) {
			limits.succeeded(other);
		}
		expect(stored().streaks).toHaveLength(2);

		limits.succeeded('a|b');
		expect(stored().streaks).toEqual(['blocked|parse_failed|fetch']);
	});

	it('succeeded keeps the daily counts', () => {
		const limits = reopened();
		for (let i = 0; i < 3; i++) {
			expect(limits.reserve(check('w1'))).toBe(true);
			limits.succeeded('w1');
		}

		expect(limits.reserve(check('w1'))).toBe(false);
		expect(reopened().reserve(check('w1'))).toBe(false);
	});

	it('succeeded writes only when a streak was cleared', () => {
		const renames = vi.fn(renameSync);
		const limits = reopened(V1, { ...realFs, renameSync: renames });

		limits.succeeded('w1');
		expect(existsSync(file)).toBe(false);

		limits.reserve(check('w1'));
		expect(renames).toHaveBeenCalledTimes(1);
		limits.succeeded('w2');
		expect(renames).toHaveBeenCalledTimes(1);
		limits.succeeded('w1');
		expect(renames).toHaveBeenCalledTimes(2);
		limits.succeeded('w1');
		expect(renames).toHaveBeenCalledTimes(2);
	});

	it('a new app version clears all streaks and keeps the counts', () => {
		const old = reopened(V1);
		old.reserve(check('w1'));
		old.reserve(check('w2'));

		const updated = reopened(V2);
		expect(updated.reserve(check('w1'))).toBe(true);

		expect(stored()).toEqual({
			version: 1,
			appVersion: V2,
			day: DAY1,
			total: 3,
			perKind: { blocked: 3 },
			streaks: ['w1|blocked|fetch']
		});
		// The fourth blocked report of the day, whatever the version.
		expect(updated.reserve(check('w2'))).toBe(false);
		expect(reopened(V2).reserve(check('w2'))).toBe(false);
	});
});

describe('daily caps survive a restart', () => {
	it('three of one kind a day', () => {
		const first = reopened();
		expect(first.reserve(check('w1'))).toBe(true);
		expect(first.reserve(check('w2'))).toBe(true);

		const second = reopened();
		expect(second.reserve(check('w3'))).toBe(true);
		expect(second.reserve(check('w4'))).toBe(false);
		expect(reopened().reserve(check('w4'))).toBe(false);
		expect(reopened().reserve(check('w4', 'parse_failed'))).toBe(true);
	});

	it('ten in total a day', () => {
		const kinds = ['main', 'server', 'page', 'scheduler'];
		const sent = (limits: ReturnType<typeof reopened>, from: number, to: number) => {
			for (let i = from; i < to; i++) {
				expect(limits.reserve(error(kinds[i % kinds.length]))).toBe(true);
			}
		};
		sent(reopened(), 0, 5);
		const second = reopened();
		sent(second, 5, 10);

		expect(second.reserve(error('updater'))).toBe(false);
		expect(reopened().reserve(error('updater'))).toBe(false);
		expect(stored()).toMatchObject({ total: 10 });
	});

	it('a kind named like an object property is counted like any other', () => {
		for (const kind of ['constructor', '__proto__']) {
			expect([1, 2, 3, 4].map(() => reopened().reserve(error(kind)))).toEqual([
				true,
				true,
				true,
				false
			]);
		}
	});

	it('the day changes at midnight UTC', () => {
		clock = new Date(`${DAY1}T23:59:59.999Z`);
		const limits = reopened();
		for (let i = 0; i < 3; i++) limits.reserve(error('main'));
		expect(limits.reserve(error('main'))).toBe(false);

		clock = new Date(`${DAY2}T00:00:00Z`);
		expect(limits.reserve(error('main'))).toBe(true);
		expect(stored()).toMatchObject({ day: DAY2, total: 1, perKind: { main: 1 } });
	});

	it('a cap does not mark the streak', () => {
		const limits = reopened();
		for (const watch of ['w1', 'w2', 'w3']) limits.reserve(check(watch));
		expect(limits.reserve(check('w4'))).toBe(false);

		clock = new Date(`${DAY2}T12:00:00Z`);
		expect(limits.reserve(check('w4'))).toBe(true);
		expect(limits.reserve(check('w4'))).toBe(false);
		// The ones that were reported are still the same streaks.
		expect(limits.reserve(check('w1'))).toBe(false);
	});

	it('the total cap does not mark the streak either', () => {
		writeFileSync(file, contents({ total: 10, perKind: {}, streaks: [] }));
		expect(reopened().reserve(check('w4'))).toBe(false);

		clock = new Date(`${DAY2}T12:00:00Z`);
		expect(reopened().reserve(check('w4'))).toBe(true);
	});
});

describe('the clock', () => {
	it('jumping back a day neither throws nor blocks, and keeps the streaks', () => {
		clock = new Date('2031-01-01T00:00:00Z');
		const limits = reopened();
		limits.reserve(check('w1'));
		limits.reserve(check('w2'));
		limits.reserve(check('w3'));

		clock = new Date(`${DAY1}T12:00:00Z`);
		expect(limits.reserve(check('w4'))).toBe(true);
		expect(limits.reserve(check('w1'))).toBe(false);
		expect(stored()).toMatchObject({ day: DAY1, total: 1 });
	});

	it.each([
		['an invalid date', () => new Date(NaN)],
		['not a date', () => undefined as unknown as Date],
		[
			'a clock that throws',
			() => {
				throw new Error(MARKER);
			}
		]
	])('%s refuses without throwing or writing', (_, now) => {
		const limits = createReportLimits({ file, appVersion: V1, now });

		expect(limits.reserve(error('main'))).toBe(false);
		expect(() => limits.succeeded('w1')).not.toThrow();
		expect(existsSync(file)).toBe(false);
	});
});

describe('saving before true', () => {
	it('the file holds the new count and streak when reserve returns', () => {
		const limits = reopened();

		expect(limits.reserve(check('w1'))).toBe(true);
		expect(stored()).toEqual({
			version: 1,
			appVersion: V1,
			day: DAY1,
			total: 1,
			perKind: { blocked: 1 },
			streaks: ['w1|blocked|fetch']
		});
		expect(limits.reserve(check('w2', 'parse_failed', 'classify'))).toBe(true);
		expect(stored()).toMatchObject({
			total: 2,
			perKind: { blocked: 1, parse_failed: 1 },
			streaks: ['w1|blocked|fetch', 'w2|parse_failed|classify']
		});
		expect(temps()).toEqual([]);
		expect(warn).not.toHaveBeenCalled();
	});

	it('syncs the new file before renaming it', () => {
		const steps: string[] = [];
		const fs = onTemp({
			fsyncSync: (fd) => {
				fsyncSync(fd);
				steps.push('sync');
			}
		});
		const limits = reopened(V1, {
			...fs,
			renameSync: (from, to) => {
				steps.push('rename');
				renameSync(from, to);
			}
		});

		limits.reserve(check('w1'));

		expect(steps).toEqual(['sync', 'rename']);
	});

	it.skipIf(process.platform === 'win32')('creates the file with mode 0600', () => {
		reopened().reserve(check('w1'));

		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	it.each(failedWrites)('%s fails: refused, and nothing is counted', (_, code, fs) => {
		reopened().reserve(check('w1'));
		const before = readFileSync(file, 'utf8');
		const limits = reopened(V1, fs());

		expect(limits.reserve(check('w2'))).toBe(false);

		expect(readFileSync(file, 'utf8')).toBe(before);
		expect(temps()).toEqual([]);
		expect(warn.mock.calls).toEqual([[`[desktop] the report limits could not be saved (${code})`]]);
	});

	it('a failed write is not remembered: the failure is reported once the disk works', () => {
		let broken = true;
		const limits = reopened(V1, {
			...realFs,
			renameSync: (from, to) => (broken ? fail('EPERM') : renameSync(from, to))
		});
		for (let i = 0; i < 12; i++) expect(limits.reserve(check('w1'))).toBe(false);

		broken = false;
		expect(limits.reserve(check('w1'))).toBe(true);
		expect(stored()).toMatchObject({ total: 1 });
	});

	it('a missing folder refuses', () => {
		const gone = join(dir, 'gone', 'report-limits.json');

		expect(
			createReportLimits({ file: gone, appVersion: V1, now: () => clock }).reserve(error('main'))
		).toBe(false);
	});

	it('a temp file that cannot be removed changes nothing else', () => {
		const limits = reopened(V1, {
			...realFs,
			renameSync: () => fail('EPERM'),
			rmSync: () => fail('EBUSY')
		});

		expect(limits.reserve(check('w1'))).toBe(false);
		expect(temps()).toHaveLength(1);
		// The leftover holds a marked streak, but is never read.
		expect(reopened().reserve(check('w1'))).toBe(true);
	});

	it('a folder that cannot be synced does not undo a finished rename', () => {
		const limits = reopened(V1, {
			...realFs,
			openSync: (path, flags, mode) => (path === dir ? fail('EINVAL') : openSync(path, flags, mode))
		});

		expect(limits.reserve(check('w1'))).toBe(true);
		expect(reopened().reserve(check('w1'))).toBe(false);
	});

	it.each(failedWrites)(
		'%s fails in succeeded: the streak is over in this run, and back after a restart',
		(_, code, fs) => {
			reopened().reserve(check('w1'));
			const failing = fs();
			let broken = true;
			const working = { ...realFs };
			const pick = <K extends keyof LimitsFs>(name: K): LimitsFs[K] =>
				((...args: never[]) =>
					((broken ? failing : working)[name] as (...a: never[]) => unknown)(
						...args
					)) as LimitsFs[K];
			const limits = reopened(V1, {
				readFileSync: pick('readFileSync'),
				openSync: pick('openSync'),
				writeFileSync: pick('writeFileSync'),
				fsyncSync: pick('fsyncSync'),
				closeSync: pick('closeSync'),
				renameSync: pick('renameSync'),
				rmSync: pick('rmSync')
			});

			expect(() => limits.succeeded('w1')).not.toThrow();

			expect(warn.mock.calls).toEqual([
				[`[desktop] the report limits could not be saved (${code})`]
			]);
			expect(reopened().reserve(check('w1'))).toBe(false);
			// The next write that works carries the cleared streak with it.
			broken = false;
			expect(limits.reserve(error('main'))).toBe(true);
			expect(stored().streaks).toEqual([]);
			expect(limits.reserve(check('w1'))).toBe(true);
		}
	);
});

describe('reading the file', () => {
	it('a missing file is a normal first launch: nothing is logged', () => {
		reopened();

		expect(warn).not.toHaveBeenCalled();
	});

	it.each([
		['empty', ''],
		['not JSON', MARKER],
		['truncated', contents().slice(0, -5)],
		['null', 'null'],
		['a number', '7'],
		['an array', `[${contents()}]`],
		['another version', contents({ version: 2 })],
		['no version', contents({ version: undefined })],
		['appVersion a number', contents({ appVersion: 2 })],
		['no appVersion', contents({ appVersion: undefined })],
		['day a number', contents({ day: 20261211 })],
		['no day', contents({ day: undefined })],
		['total a string', contents({ total: '1' })],
		['total null (a stored NaN)', contents({ total: null })],
		['no total', contents({ total: undefined })],
		['total negative', contents({ total: -100 })],
		['total a fraction', contents({ total: 0.5 })],
		['total infinite', contents().replace('"total":1', '"total":1e999')],
		['perKind null', contents({ perKind: null })],
		['perKind an array', contents({ perKind: [1] })],
		['no perKind', contents({ perKind: undefined })],
		['a kind count negative', contents({ perKind: { blocked: -100 } })],
		['a kind count a string', contents({ perKind: { blocked: '1' } })],
		['a kind count null', contents({ perKind: { blocked: null } })],
		['one bad kind count of two', contents({ perKind: { blocked: 1, main: 1.5 } })],
		['streaks an object', contents({ streaks: {} })],
		['streaks a string', contents({ streaks: 'w1|blocked|fetch' })],
		['no streaks', contents({ streaks: undefined })],
		['a streak not a string', contents({ streaks: ['w1|blocked|fetch', 1] })]
	])('a corrupt file starts empty, with one fixed warning: %s', (_, text) => {
		writeFileSync(file, text);

		const limits = reopened();

		expect(warn.mock.calls).toEqual([[NOT_VALID]]);
		// Exactly a fresh file's behaviour: neither blocked nor unlimited.
		expect(['w1', 'w2', 'w3', 'w4', 'w1'].map((watch) => limits.reserve(check(watch)))).toEqual([
			true,
			true,
			true,
			false,
			false
		]);
		expect(stored()).toMatchObject({ day: DAY1, total: 3, perKind: { blocked: 3 } });
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it.each([
		['total', { total: Number.MAX_SAFE_INTEGER, perKind: {} }],
		['a kind', { total: 0, perKind: { blocked: Number.MAX_SAFE_INTEGER } }]
	])('a huge count for %s blocks that day only', (_, counts) => {
		writeFileSync(file, contents({ ...counts, streaks: [] }));
		const limits = reopened();
		expect(limits.reserve(check('w1'))).toBe(false);

		clock = new Date(`${DAY2}T12:00:00Z`);
		expect(limits.reserve(check('w1'))).toBe(true);
		expect(stored()).toMatchObject({ total: 1, perKind: { blocked: 1 } });
	});

	it.each(['', 'tomorrow', '9999-12-31'])('counts stored for day %j do not block today', (day) => {
		writeFileSync(file, contents({ day, total: 10, perKind: { blocked: 3 }, streaks: [] }));

		expect(reopened().reserve(check('w1'))).toBe(true);
	});

	it('a file that exists but cannot be read refuses, and is read again next time', () => {
		reopened().reserve(check('w1'));
		const before = readFileSync(file, 'utf8');
		let broken = true;
		const limits = reopened(V1, {
			...realFs,
			readFileSync: (path, encoding) => (broken ? fail('EBUSY') : readFileSync(path, encoding))
		});

		expect(limits.reserve(check('w1'))).toBe(false);
		expect(limits.reserve(check('w2'))).toBe(false);
		limits.succeeded('w9');
		expect(readFileSync(file, 'utf8')).toBe(before);
		// Once, although succeeded runs after every passing check.
		expect(warn.mock.calls).toEqual([
			['[desktop] the report limits could not be read (EBUSY); no report is sent until they can']
		]);

		broken = false;
		expect(limits.reserve(check('w1'))).toBe(false);
		expect(limits.reserve(check('w2'))).toBe(true);
		expect(stored()).toMatchObject({ total: 2 });
	});

	it('a directory at the path refuses', () => {
		mkdirSync(file);
		const limits = reopened();

		expect(limits.reserve(error('main'))).toBe(false);
		expect(() => limits.succeeded('w1')).not.toThrow();
		expect(warn.mock.calls).toEqual([[expect.stringMatching(/could not be read \(E[A-Z]+\);/)]]);
	});

	it.each([
		['ERR_FS_EISDIR', 'ERR_FS_EISDIR'],
		[`EACCES ${MARKER}`, 'unknown'],
		[`EACCES\n${MARKER}`, 'unknown'],
		[MARKER, 'unknown'],
		[undefined, 'unknown'],
		[13, 'unknown']
	])('an error with code %j is logged as %s only', (code, logged) => {
		reopened(V1, {
			...realFs,
			readFileSync: () => {
				throw Object.assign(new Error(`${MARKER} ${file}`), { code, path: MARKER });
			}
		});

		expect(warn.mock.calls).toEqual([
			[
				`[desktop] the report limits could not be read (${logged}); no report is sent until they can`
			]
		]);
	});
});

describe('at most 500 streaks', () => {
	const keys = (count: number) => Array.from({ length: count }, (_, i) => `w${i}|blocked|fetch`);

	it('the 501st drops the oldest', () => {
		writeFileSync(file, contents({ total: 0, perKind: {}, streaks: keys(499) }));
		const limits = reopened();

		expect(limits.reserve(check('new1'))).toBe(true);
		expect(stored().streaks).toHaveLength(500);
		expect(stored().streaks[0]).toBe('w0|blocked|fetch');

		expect(limits.reserve(check('new2'))).toBe(true);
		expect(stored().streaks).toHaveLength(500);
		expect(stored().streaks[0]).toBe('w1|blocked|fetch');
		expect(stored().streaks.at(-1)).toBe('new2|blocked|fetch');
		expect(limits.reserve(check('w1'))).toBe(false);
		expect(limits.reserve(check('w0'))).toBe(true);
	});

	it('a longer stored list keeps its newest 500', () => {
		writeFileSync(file, contents({ streaks: keys(600) }));

		reopened().succeeded('w599');

		expect(stored().streaks).toEqual(keys(600).slice(100, 599));
	});
});
