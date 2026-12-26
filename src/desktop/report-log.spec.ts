// What the diagnostics hold (07-error-reporting c-11). Every path, name and product here
// is made up. "Re-opened" means a second log on the same file with the real fs: what the
// next launch would read.
//
// Failures are injected through the fs parameter, never with chmod: the specs also run on
// Windows, where chmod makes nothing unreadable.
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
import {
	allKeyPaths,
	checkEvent,
	errorEvent,
	REPORT_KEYS,
	type ReportContext,
	type ReportEvent
} from './report-event.ts';
import {
	createReportLog,
	type LogFileHandle,
	type LogFs,
	type ReportLogOptions
} from './report-log.ts';

const ORIGIN = 'http://127.0.0.1:4321';
const ID = '0f'.repeat(16);
const MARKER = 'marker';
const HEADER = { appVersion: '0.2.0', os: 'linux', arch: 'x64' };

let dir: string;
let file: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'apc-log-'));
	file = join(dir, 'report-log.json');
	warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	removeTempDir(dir);
});

const realFs: LogFs = { statSync, readFileSync, open, rename, rm };
const opened = (over: Partial<ReportLogOptions> = {}) =>
	createReportLog({ file, ...HEADER, ...over });
const isTemp = (path: string) => path.startsWith(`${file}.tmp-`);
const temps = () => readdirSync(dir).filter((name) => name.includes('.tmp-'));
const errorsIn = (log: { text(): string }): unknown[] => JSON.parse(log.text()).errors;
const logged = () => JSON.stringify(warn.mock.calls);

const context = (over: Partial<ReportContext> = {}): ReportContext => ({
	...HEADER,
	roots: { appRoot: '/home/jane/app', serverCwd: '/home/jane/app/build', pageOrigin: ORIGIN },
	eventId: ID,
	now: new Date('2026-01-02T03:04:05.678Z'),
	...over
});

/** An error with made-up frames and, if given, other properties. */
function thrown(frames: string[] = [], props: Record<string, unknown> = {}): Error {
	const error = new Error('boom');
	error.stack = ['Error: boom', ...frames].join('\n');
	return Object.assign(error, props);
}

const FRAMES = [
	'    at async Db.readRow [as read] (/home/jane/app/node_modules/some-db/lib/row.js:7:8)',
	'    at new Store (/home/jane/app/dist-desktop/main.js:120:15)',
	'    at Object.<anonymous> (/home/jane/app/src/routes/(app)/[id]/+page.svelte:1:1)',
	'    at async /home/jane/app/build/server/index.js:40:2'
];

type Failure = Parameters<typeof checkEvent>[0];

const FAILURE: Failure = {
	ok: false,
	watchId: 'w1',
	shop: 'amazon-uk',
	productId: 'B000TEST01',
	reason: 'blocked',
	stage: 'wall'
};

const anError = () =>
	errorEvent('main', thrown(FRAMES, { name: 'TypeError', code: 'ENOENT' }), context());

/** Events that tell themselves apart by the line of their one frame. */
const numbered = (line: number) =>
	errorEvent('main', thrown([`    at f (/home/jane/app/src/a.ts:${line}:1)`]), context());
const lineOf = (event: unknown) =>
	(event as ReportEvent).exception?.values[0].stacktrace?.frames[0].lineno;
const linesIn = (log: { text(): string }) => errorsIn(log).map(lineOf);
const range = (from: number, to: number) =>
	Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** The event as the diagnostics should hold it: whole, but for the id. */
function withoutId(event: ReportEvent): Record<string, unknown> {
	return Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'event_id'));
}

const contents = (errors: unknown) => JSON.stringify({ version: 1, errors });

function fsError(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: ${MARKER} ${file}`), { code });
}

async function fail(code: string): Promise<never> {
	throw fsError(code);
}

/** realFs with some operations on an open temp file replaced. */
function withTempHandle(over: Partial<LogFileHandle>): LogFs {
	return {
		...realFs,
		open: async (path, flags, mode) => {
			const handle = await open(path, flags, mode);
			if (!isTemp(path)) return handle;
			return {
				writeFile: (data, encoding) => handle.writeFile(data, encoding),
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

/** Every step at which writing the file can fail. */
const failedWrites: [string, string, () => LogFs][] = [
	[
		'creating the temp file',
		'EACCES',
		() => ({
			...realFs,
			open: (path, flags, mode) => (isTemp(path) ? fail('EACCES') : open(path, flags, mode))
		})
	],
	['writing it', 'ENOSPC', () => withTempHandle({ writeFile: () => fail('ENOSPC') })],
	['syncing it', 'EIO', () => withTempHandle({ sync: () => fail('EIO') })],
	['closing it', 'EDQUOT', () => withTempHandle({ close: () => fail('EDQUOT') })],
	['renaming it', 'EPERM', () => ({ ...realFs, rename: () => fail('EPERM') })],
	[
		'an fs that throws at once',
		'EBADF',
		() => ({
			...realFs,
			open: () => {
				throw fsError('EBADF');
			}
		})
	]
];

describe('same fields as a report', () => {
	const ASAR = 'C:\\Users\\jane\\Price Check\\resources\\app.asar';
	const windows = {
		os: 'win32',
		roots: { appRoot: ASAR, serverCwd: `${ASAR}.unpacked`, pageOrigin: ORIGIN }
	};
	const page = '    at t (http://127.0.0.1:4321/_app/immutable/nodes/0.DILe1eZU.js:1:200)';
	const events: [string, ReportEvent][] = [
		['an error', anError()],
		[
			'a server error on Windows',
			errorEvent(
				'server',
				thrown(
					[
						`    at f (file:///C:/Users/jane/Price%20Check/resources/app.asar/build/a.js:1:2)`,
						`    at g (../app.asar/src/b.ts:3:4) [${ASAR}]`
					],
					{ code: 'ERR_INVALID_URL' }
				),
				context(windows)
			)
		],
		['a page error', errorEvent('page', thrown([page, page]), context())],
		['an error without frames', errorEvent('updater', thrown(), context())],
		['something else thrown', errorEvent('scheduler', null, context())],
		[
			'more frames than are kept',
			errorEvent(
				'main',
				thrown(range(1, 40).map((n) => `    at /home/jane/app/src/a.ts:${n}:1`)),
				context()
			)
		],
		[
			'an error of this process',
			errorEvent(
				'main',
				new RangeError('boom'),
				context({ roots: { appRoot: process.cwd(), serverCwd: process.cwd() } })
			)
		],
		['a check', checkEvent(FAILURE, context())],
		[
			'a check without a product',
			checkEvent(
				{ ok: false, watchId: null, reason: 'fetch_failed', stage: 'short_link' },
				context()
			)
		],
		[
			'a check without a stage',
			checkEvent({ ok: false, watchId: null, reason: 'parse_failed' }, context())
		],
		[
			'an event whose context was no good',
			errorEvent(
				'main',
				thrown(FRAMES),
				context({ appVersion: 'x', os: 'x', arch: 'x', eventId: 'x', now: new Date(NaN) })
			)
		],
		['a release candidate', checkEvent(FAILURE, context({ appVersion: '1.0.0-rc.1' }))]
	];

	it.each(events)('%s, now and after a restart', async (_, event) => {
		const log = opened();
		log.add(event);

		expect(errorsIn(log)).toStrictEqual([withoutId(event)]);
		await log.flush();
		expect(errorsIn(opened())).toStrictEqual([withoutId(event)]);
		expect(warn).not.toHaveBeenCalled();
	});

	const stages = ['browser', 'captcha', 'captcha_solved'] as const;
	it.each(stages)('keeps the %s stage, now and after a restart', async (stage) => {
		const event = checkEvent({ ...FAILURE, stage }, context());
		const log = opened();
		log.add(event);
		await log.flush();

		for (const [entry] of [errorsIn(log), errorsIn(opened())] as ReportEvent[][]) {
			expect(entry.tags.stage).toBe(stage);
			expect(entry.fingerprint).toEqual(['check', 'amazon-uk', 'blocked', stage]);
			expect(entry).toStrictEqual(withoutId(event));
		}
		expect(warn).not.toHaveBeenCalled();
	});

	it('every key of a report but the event id, and no other', () => {
		const log = opened();
		for (const [, event] of events) log.add(event);

		const paths = new Set(errorsIn(log).flatMap(allKeyPaths));
		expect([...paths].sort()).toEqual(REPORT_KEYS.filter((path) => path !== 'event_id').sort());
	});

	it('the events above do have the frames they are meant to test', () => {
		const frames = events.map(
			([, event]) => event.exception?.values[0].stacktrace?.frames.length ?? 0
		);
		expect(frames.slice(0, 6)).toEqual([4, 2, 2, 0, 0, 30]);
		expect(frames[6]).toBeGreaterThan(0);
	});

	it('no event id in the file either', async () => {
		const log = opened();
		log.add(anError());
		await log.flush();

		expect(readFileSync(file, 'utf8')).not.toContain(ID);
		expect(readFileSync(file, 'utf8')).not.toContain('event_id');
	});

	it('an event changed by its owner after add() does not change', () => {
		const log = opened();
		const event = anError();
		const before = structuredClone(event);
		log.add(event);
		event.tags.shop = MARKER;
		event.fingerprint.push(MARKER);
		event.exception!.values[0].stacktrace!.frames[0].filename = MARKER;
		Object.assign(event, { message: MARKER });

		expect(errorsIn(log)).toStrictEqual([withoutId(before)]);
	});
});

describe('the text', () => {
	it('with no events is valid, indented JSON with an empty list', () => {
		expect(opened().text()).toBe(
			'{\n  "appVersion": "0.2.0",\n  "os": "linux",\n  "arch": "x64",\n  "errors": []\n}'
		);
		expect(warn).not.toHaveBeenCalled();
	});

	it('has the newest event last', () => {
		const log = opened();
		for (const line of [3, 1, 2]) log.add(numbered(line));

		expect(linesIn(log)).toEqual([3, 1, 2]);
	});

	it.each([
		['appVersion', '1.2.3-marker'],
		['appVersion', ''],
		['os', 'marker'],
		['arch', 'marker']
	])('leaves out a header value an event would not have: %s %j', (key, value) => {
		const expected = Object.entries({ ...HEADER, errors: [] }).filter(([name]) => name !== key);

		expect(JSON.parse(opened({ [key]: value }).text())).toStrictEqual(Object.fromEntries(expected));
	});
});

describe('a damaged file adds nothing', () => {
	const GOOD = withoutId(checkEvent(FAILURE, context()));

	type Entry = Record<string, unknown> & {
		tags: Record<string, unknown>;
		sdk: Record<string, unknown>;
		fingerprint: unknown[];
		exception: { values: Record<string, unknown>[] };
	};
	type Frame = Record<string, unknown>;
	const framesOf = (entry: Entry) =>
		(entry.exception.values[0].stacktrace as { frames: Frame[] }).frames;

	/** Each takes a stored error and changes one thing in it. */
	const edits: [string, (entry: Entry) => unknown][] = [
		['a message', (e) => (e.message = MARKER)],
		['a user', (e) => (e.user = { name: MARKER })],
		['a path as the exception value', (e) => (e.exception.values[0].value = '/home/marker/x')],
		['another tag', (e) => (e.tags.title = MARKER)],
		['another sdk field', (e) => (e.sdk.version = MARKER)],
		['another frame field', (e) => (framesOf(e)[0].abs_path = MARKER)],
		['another field beside the frames', (e) => (e.exception.values[0].module = MARKER)],
		['another level', (e) => (e.level = MARKER)],
		['another platform', (e) => (e.platform = MARKER)],
		['another sdk name', (e) => (e.sdk.name = MARKER)],
		['an sdk setting', (e) => (e.sdk.settings = { infer_ip: MARKER })],
		['a path as the event id', (e) => (e.event_id = '/home/marker')],
		['a path as the time', (e) => (e.timestamp = '/home/marker')],
		['a date with more text', (e) => (e.timestamp = '2026-01-02 (marker)')],
		['a name in the release', (e) => (e.release = 'price-check@1.2.3-marker')],
		['another release', (e) => (e.release = 'marker@1.2.3')],
		['a path as the type', (e) => (e.exception.values[0].type = '/home/marker')],
		['a name as the type', (e) => (e.exception.values[0].type = 'Marker marker')],
		['a name as the code', (e) => (e.tags.code = 'EMARKER')],
		['a path as the code', (e) => (e.tags.code = '/home/marker')],
		['a name as the source', (e) => (e.tags.source = MARKER)],
		['a name as the os', (e) => (e.tags.os = MARKER)],
		['a name as the arch', (e) => (e.tags.arch = MARKER)],
		['a shop on an error', (e) => (e.tags.shop = MARKER)],
		['an asin on an error', (e) => (e.tags.asin = 'MARKER0001')],
		['a text in the fingerprint', (e) => (e.fingerprint[4] = MARKER)],
		['one more text in the fingerprint', (e) => e.fingerprint.push(MARKER)],
		['a home folder as a file', (e) => (framesOf(e)[0].filename = '/home/marker/a.js')],
		['a file climbing out', (e) => (framesOf(e)[0].filename = 'src/../../marker/a.js')],
		['a file climbing about inside', (e) => (framesOf(e)[0].filename = 'src/marker/../a.js')],
		['a file that is not code', (e) => (framesOf(e)[0].filename = 'src/marker.txt')],
		['a page file on a main error', (e) => (framesOf(e)[0].filename = '_app/marker.js')],
		['a URL as a file', (e) => (framesOf(e)[0].filename = 'https://example.com/marker.js')],
		['a sentence as a function', (e) => (framesOf(e)[0].function = 'marker was here')],
		['a path as a function', (e) => (framesOf(e)[0].function = '/home/marker')],
		[
			'a second frame in a function',
			(e) => (framesOf(e)[0].function = 'f (/a/src/marker.js:1:2)\n    at g')
		],
		['a text as a line', (e) => (framesOf(e)[0].lineno = MARKER)],
		['a line in quotes', (e) => (framesOf(e)[0].lineno = '40')],
		['a fraction as a column', (e) => (framesOf(e)[0].colno = 1.5)],
		['a file in an array', (e) => (framesOf(e)[0].filename = [framesOf(e)[0].filename])],
		['an object as a file', (e) => (framesOf(e)[0].filename = { marker: 1 })],
		['a frame that is a text', (e) => ((framesOf(e) as unknown[])[0] = MARKER)],
		['a text for the frames', (e) => (e.exception.values[0].stacktrace = { frames: MARKER })],
		['a second exception', (e) => e.exception.values.push({ type: 'Error', value: MARKER })],
		['an array for the tags', (e) => Object.assign(e, { tags: [MARKER] })],
		['a text for the tags', (e) => Object.assign(e, { tags: MARKER })],
		['null for the tags', (e) => Object.assign(e, { tags: null })],
		['an object for the fingerprint', (e) => Object.assign(e, { fingerprint: { 0: MARKER } })],
		['an object for the exceptions', (e) => Object.assign(e.exception, { values: { 0: MARKER } })],
		['no tags', (e) => Reflect.deleteProperty(e, 'tags')],
		['no sdk', (e) => Reflect.deleteProperty(e, 'sdk')]
	];

	const anEntry = () => JSON.parse(JSON.stringify(withoutId(anError()))) as Entry;

	/** Only GOOD is left of a file that also holds `bad`, before and after it. */
	function expectOnlyGood(stored: string): void {
		writeFileSync(file, stored);
		const text = opened().text();
		expect(text.toLowerCase()).not.toContain(MARKER);
		expect(JSON.parse(text)).toStrictEqual({ ...HEADER, errors: [GOOD] });
	}

	it('the entry the next tests edit is kept when it is not edited', () => {
		writeFileSync(file, contents([anEntry()]));
		expect(errorsIn(opened())).toStrictEqual([anEntry()]);
	});

	it.each(edits)('%s in an error', (_, edit) => {
		const entry = anEntry();
		edit(entry);
		expectOnlyGood(contents([entry, GOOD, entry]));
		expect(warn).toHaveBeenCalledTimes(1);
		expect(logged()).not.toContain(MARKER);
	});

	it.each([
		['the kind', { kind: MARKER }],
		['the stage', { stage: MARKER }],
		['the shop', { shop: 'Marker Shop' }],
		// Well formed, but the fingerprint then names another one.
		['only the shop', { shop: MARKER }],
		['the asin', { asin: 'marker0001' }],
		['a code', { code: 'ERR_MARKER' }]
	])('text as %s in a check', (_, tags) => {
		const entry = { ...GOOD, tags: { ...(GOOD.tags as object), ...tags } };
		expectOnlyGood(contents([entry, GOOD]));
	});

	it.each([
		['__proto__', `{"__proto__":{"message":"${MARKER}"},`],
		['constructor', `{"constructor":{"prototype":{"message":"${MARKER}"}},`],
		['toJSON', `{"toJSON":"${MARKER}",`]
	])('a %s key', (_, start) => {
		const good = JSON.stringify(GOOD);
		expectOnlyGood(`{"version":1,"errors":[${good.replace('{', start)},${good}]}`);
		const tags = good.replace('"tags":{', `"tags":${start}`);
		expectOnlyGood(`{"version":1,"errors":[${tags},${good}]}`);
		expect(({} as Record<string, unknown>).message).toBeUndefined();
	});

	it('the first of two equal keys', () => {
		const good = JSON.stringify(GOOD);
		const twice = good.replace('"tags":', `"tags":{"shop":"${MARKER}"},"tags":`);
		expect(twice).toContain(MARKER);
		expectOnlyGood(`{"version":1,"errors":"${MARKER}","errors":[${twice}]}`);
		// The other way round the last one counts, and it does not fit.
		const last = good.replace(/}$/, `,"level":"${MARKER}"}`);
		expectOnlyGood(`{"version":1,"errors":[${last},${good}]}`);
	});

	it('more keys beside the list', () => {
		expectOnlyGood(
			JSON.stringify({
				version: 1,
				message: MARKER,
				appVersion: MARKER,
				os: MARKER,
				errors: [GOOD]
			})
		);
	});

	it.each([
		['null', null],
		['a text', MARKER],
		['a number', 7],
		['an array', [MARKER]],
		['an event in an array', [GOOD]],
		['an empty object', {}]
	])('an entry that is %s', (_, entry) => {
		expectOnlyGood(contents([entry, GOOD, entry]));
	});

	it('bytes that are not UTF-8', () => {
		const good = Buffer.from(JSON.stringify(GOOD));
		const bad = Buffer.from(JSON.stringify(GOOD).replace('B000TEST01', 'B000TEST0~'));
		bad[bad.indexOf('~')] = 0xff;
		const parts = ['{"version":1,"errors":[', bad, ',', good, ']}'];
		writeFileSync(file, Buffer.concat(parts.map((part) => Buffer.from(part as string))));

		expect(errorsIn(opened())).toStrictEqual([GOOD]);
	});

	const nested = (depth: number) => `${'['.repeat(depth)}"${MARKER}"${']'.repeat(depth)}`;

	it('deep nesting', () => {
		const good = JSON.stringify(GOOD);
		const deep = good.replace('"tags":', `"x":${nested(100_000)},"tags":`);
		const deepTag = good.replace('"shop":"amazon-uk"', `"shop":${nested(100_000)}`);
		expectOnlyGood(`{"version":1,"errors":[${deep},${deepTag},${nested(100_000)},${good}]}`);
	});

	it('10,000 entries: the newest 50 count', () => {
		const line = (n: number) => withoutId(numbered(n));
		const small = range(1, 10_000).map(() => MARKER);
		expectOnlyGood(contents([...small, GOOD]));

		writeFileSync(file, contents([...small, ...range(1, 60).map(line)]));
		expect(linesIn(opened())).toEqual(range(11, 60));
	});

	it.each([
		['empty', ''],
		['not JSON', MARKER],
		['cut off', contents([{ message: MARKER }]).slice(0, -3)],
		['with a byte order mark', `\uFEFF${contents([GOOD])}`],
		['null', 'null'],
		['a list', JSON.stringify([GOOD])],
		['a text', `"${MARKER}"`],
		['without a version', JSON.stringify({ errors: [GOOD] })],
		['of another version', JSON.stringify({ version: 2, errors: [GOOD] })],
		['with no list', '{"version":1}'],
		['with a text for the list', contents(MARKER)],
		['with an object for the list', contents({ 0: GOOD, length: 1 })]
	])('a file that is %s counts as empty, and the next event replaces it', async (_, stored) => {
		writeFileSync(file, stored);
		const log = opened();

		expect(errorsIn(log)).toEqual([]);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(logged()).not.toContain(MARKER);
		log.add(numbered(1));
		await log.flush();
		expect(linesIn(opened())).toEqual([1]);
	});

	it('a huge file is not read', () => {
		const readFile = vi.fn(readFileSync as LogFs['readFileSync']);
		const fs = { ...realFs, readFileSync: readFile };
		const padded = (size: number) => contents([GOOD]).padEnd(size, ' ');

		writeFileSync(file, padded(1024 * 1024));
		expect(errorsIn(opened({ fs }))).toStrictEqual([GOOD]);
		expect(readFile).toHaveBeenCalledTimes(1);

		writeFileSync(file, padded(1024 * 1024 + 1));
		expect(errorsIn(opened({ fs }))).toEqual([]);
		expect(readFile).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it('50 of the largest events are never too large to read back', async () => {
		const max = Number.MAX_SAFE_INTEGER;
		const name = 'f'.repeat(100);
		const path = `src/${'a'.repeat(249)}.ts`;
		const frame = `    at ${name} (/home/jane/app/${path}:${max}:${max})`;
		const error = thrown(Array(30).fill(frame), {
			name: `${'A'.repeat(45)}Error`,
			code: `ERR_${'A'.repeat(60)}`
		});
		const event = errorEvent('scheduler', error, context({ appVersion: '1000.1000.1000-rc.100' }));
		expect(event.exception?.values[0].stacktrace?.frames[0]).toStrictEqual({
			filename: path,
			function: name,
			lineno: max,
			colno: max
		});
		const log = opened();
		for (let i = 0; i < 50; i++) log.add(event);
		await log.flush();

		expect(errorsIn(opened())).toHaveLength(50);
	});

	it('nor does something else passed to add()', () => {
		const log = opened();
		const revoked = Proxy.revocable({}, {});
		revoked.revoke();
		const getter = Object.defineProperty({ ...anError() }, 'tags', {
			get() {
				throw new Error(MARKER);
			}
		});
		const bad = [null, MARKER, {}, { ...anError(), message: MARKER }, revoked.proxy, getter];
		for (const event of bad) expect(() => log.add(event as ReportEvent)).not.toThrow();

		expect(errorsIn(log)).toEqual([]);
		expect(warn).toHaveBeenCalledTimes(bad.length);
		expect(logged()).not.toContain(MARKER);
	});
});

describe('the last 50 events', () => {
	it('the 51st pushes out the oldest, also in the file', async () => {
		const log = opened();
		for (const line of range(1, 50)) log.add(numbered(line));
		expect(linesIn(log)).toEqual(range(1, 50));

		log.add(numbered(51));

		expect(linesIn(log)).toEqual(range(2, 51));
		await log.flush();
		expect(linesIn(opened())).toEqual(range(2, 51));
	});

	it('survive flush() and re-opening, and new ones come after them', async () => {
		const first = opened();
		first.add(numbered(1));
		await first.flush();
		const second = opened();
		second.add(numbered(2));
		await second.flush();

		expect(linesIn(opened())).toEqual([1, 2]);
		expect(temps()).toEqual([]);
	});

	it('are written without a flush()', async () => {
		opened().add(numbered(1));

		await vi.waitFor(() => expect(linesIn(opened())).toEqual([1]));
		await vi.waitFor(() => expect(temps()).toEqual([]));
	});

	it('opening, text() and a flush() with nothing new write no file', async () => {
		const log = opened();
		log.text();
		await log.flush();

		expect(readdirSync(dir)).toEqual([]);
	});

	it('what a crash left half written is neither read nor in the way', async () => {
		const first = opened();
		first.add(numbered(1));
		await first.flush();
		const left = `${file}.tmp-${process.pid}-0123456789ab`;
		writeFileSync(left, contents([withoutId(numbered(9))]).slice(0, -9));

		const log = opened();
		expect(linesIn(log)).toEqual([1]);
		log.add(numbered(2));
		await log.flush();
		expect(linesIn(opened())).toEqual([1, 2]);
	});

	it.skipIf(process.platform === 'win32')('the file is private to the user', async () => {
		writeFileSync(file, contents([]), { mode: 0o644 });
		const log = opened();
		log.add(numbered(1));
		await log.flush();

		expect(statSync(file).mode & 0o777).toBe(0o600);
	});
});

describe('one write at a time', () => {
	type Gate = { arrived: Promise<void>; arrive(): void; released: Promise<void>; release(): void };

	function gate(): Gate {
		let arrive!: () => void;
		let release!: () => void;
		const arrived = new Promise<void>((done) => (arrive = done));
		const released = new Promise<void>((done) => (release = done));
		return { arrived, arrive, released, release };
	}

	it('events added during a write go out in one more, with the latest state', async () => {
		const held = gate();
		const renamed: unknown[][] = [];
		let running = 0;
		const log = opened({
			fs: {
				...realFs,
				rename: async (from, to) => {
					running += 1;
					expect(running).toBe(1);
					const stored = JSON.parse(readFileSync(from, 'utf8')) as { errors: unknown[] };
					renamed.push(stored.errors.map(lineOf));
					if (renamed.length === 1) {
						held.arrive();
						await held.released;
					}
					await rename(from, to);
					running -= 1;
				}
			}
		});

		log.add(numbered(1));
		await held.arrived;
		for (const line of [2, 3, 4]) log.add(numbered(line));
		// Not held up by the disk.
		expect(linesIn(log)).toEqual([1, 2, 3, 4]);
		const flushed = log.flush();
		held.release();
		await flushed;

		expect(renamed).toEqual([[1], [1, 2, 3, 4]]);
		expect(linesIn(opened())).toEqual([1, 2, 3, 4]);
		expect(temps()).toEqual([]);
	});

	it('flush() waits for the write that is running', async () => {
		const held = gate();
		const log = opened({
			fs: withTempHandle({
				close: async () => {
					held.arrive();
					await held.released;
				}
			})
		});
		log.add(numbered(1));
		await held.arrived;
		let settled = false;
		const flushed = log.flush().then(() => (settled = true));
		await new Promise((done) => setTimeout(done, 30));
		expect(settled).toBe(false);
		held.release();
		await flushed;

		expect(linesIn(opened())).toEqual([1]);
	});
});

describe('when the disk fails', () => {
	it.each(failedWrites)('%s: add and flush go on from memory', async (_, code, fs) => {
		const before = contents([withoutId(numbered(1))]);
		writeFileSync(file, before);
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		try {
			const log = opened({ fs: fs() });
			for (const line of [2, 3]) expect(() => log.add(numbered(line))).not.toThrow();
			expect(linesIn(log)).toEqual([1, 2, 3]);
			await expect(log.flush()).resolves.toBeUndefined();
			await expect(log.flush()).resolves.toBeUndefined();
			log.add(numbered(4));
			await log.flush();

			expect(linesIn(log)).toEqual([1, 2, 3, 4]);
			// Node reports an unhandled rejection once the microtasks are done.
			await new Promise((done) => setImmediate(done));
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off('unhandledRejection', unhandled);
		}

		expect(readFileSync(file, 'utf8')).toBe(before);
		expect(temps()).toEqual([]);
		// Once for all of them: a full disk must not add a line for every error.
		expect(warn.mock.calls).toEqual([[`[desktop] the recent errors could not be saved (${code})`]]);
	});

	it('a temp file that cannot be deleted changes nothing either', async () => {
		const log = opened({
			fs: { ...realFs, rename: () => fail('EPERM'), rm: () => fail('EBUSY') }
		});
		log.add(numbered(1));
		await expect(log.flush()).resolves.toBeUndefined();

		expect(linesIn(log)).toEqual([1]);
		expect(logged()).toContain('(EPERM)');
		expect(logged()).not.toContain(MARKER);
	});

	it('a folder that cannot be synced is no failure', async () => {
		const log = opened({
			fs: {
				...realFs,
				open: (path, flags, mode) => (path === dir ? fail('EPERM') : open(path, flags, mode))
			}
		});
		log.add(numbered(1));
		await log.flush();

		expect(linesIn(opened())).toEqual([1]);
		expect(warn).not.toHaveBeenCalled();
	});

	it('flush() tries a failed write once more, and a later failure is logged again', async () => {
		let failing = true;
		const log = opened({
			fs: { ...realFs, rename: (from, to) => (failing ? fail('EPERM') : rename(from, to)) }
		});
		log.add(numbered(1));
		await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
		expect(existsSync(file)).toBe(false);

		failing = false;
		await log.flush();
		expect(linesIn(opened())).toEqual([1]);

		failing = true;
		log.add(numbered(2));
		await log.flush();
		expect(warn).toHaveBeenCalledTimes(2);
	});

	it.each([
		['an error code', 'EACCES', '(EACCES)'],
		['a path as the code', '/home/marker', '(unknown)']
	])('a file that cannot be read counts as empty: %s', (_, code, shown) => {
		writeFileSync(file, contents([withoutId(numbered(1))]));
		const readFails = () => {
			throw fsError(code);
		};
		const log = opened({ fs: { ...realFs, readFileSync: readFails } });

		expect(errorsIn(log)).toEqual([]);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(logged()).toContain(shown);
		expect(logged()).not.toContain(MARKER);
	});

	it('a missing file or folder is normal, and a folder in its place is not', async () => {
		opened();
		const gone = opened({ file: join(dir, 'gone', 'x.json') });
		expect(warn).not.toHaveBeenCalled();
		gone.add(numbered(1));
		await gone.flush();
		expect(linesIn(gone)).toEqual([1]);
		expect(logged()).toContain('(ENOENT)');

		mkdirSync(file);
		const log = opened();
		log.add(numbered(1));
		await log.flush();
		expect(linesIn(log)).toEqual([1]);
		expect(temps()).toEqual([]);
	});
});
