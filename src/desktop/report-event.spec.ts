// What a report can contain (07-error-reporting c-5, c-7, c-8, c-14). Every path, name
// and product here is made up.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADAPTER_STAGES } from '#lib/server/shops/types.ts';
import {
	allKeyPaths,
	checkEvent,
	errorEvent,
	REPORT_KEYS,
	REPORTED_KINDS,
	type ReportContext
} from './report-event.ts';
import { reportStreakKey } from './report-limits.ts';

const ORIGIN = 'http://127.0.0.1:4321';
const ID = '0123456789abcdef0123456789abcdef';

const context = (over: Partial<ReportContext> = {}): ReportContext => ({
	appVersion: '1.2.3',
	os: 'linux',
	arch: 'x64',
	roots: { appRoot: '/home/jane/app', serverCwd: '/home/jane/app/build', pageOrigin: ORIGIN },
	eventId: ID,
	now: new Date('2026-01-02T03:04:05.678Z'),
	...over
});

const FRAMES = [
	'    at readRow (/home/jane/app/node_modules/some-db/lib/row.js:7:8)',
	'    at recordCheck (/home/jane/app/dist-desktop/main.js:120:15)',
	'    at /home/jane/app/build/server/index.js:40:2'
];

/** An error with made-up frames and, if given, other properties. */
function thrown(message = 'boom', props: Record<string, unknown> = {}, frames = FRAMES): Error {
	const error = new Error(message);
	error.stack = [`Error: ${message}`, ...frames].join('\n');
	return Object.assign(error, props);
}

type Failure = Parameters<typeof checkEvent>[0];

const FAILURE: Failure = {
	ok: false,
	watchId: 'watch-marker',
	shop: 'amazon-uk',
	productId: 'B000TEST01',
	reason: 'blocked',
	stage: 'wall'
};

/** FAILURE with values its type doesn't allow. */
const failureWith = (over: Record<string, unknown>) => ({ ...FAILURE, ...over }) as Failure;

const typeOf = (error: unknown, source: Parameters<typeof errorEvent>[0] = 'main') =>
	errorEvent(source, error, context()).exception?.values[0].type;
const codeOf = (code: unknown) => errorEvent('main', thrown('x', { code }), context()).tags.code;

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('the whole event', () => {
	it('for an error', () => {
		expect(
			errorEvent(
				'server',
				thrown('boom', { name: 'TypeError', code: 'ERR_INVALID_URL' }),
				context()
			)
		).toStrictEqual({
			event_id: ID,
			timestamp: '2026-01-02T03:04:05.678Z',
			platform: 'node',
			level: 'error',
			release: 'price-check@1.2.3',
			fingerprint: ['error', 'server', 'TypeError', 'dist-desktop/main.js', 'recordCheck'],
			sdk: { name: 'price-check.node', settings: { infer_ip: 'never' } },
			tags: { source: 'server', code: 'ERR_INVALID_URL', os: 'linux', arch: 'x64' },
			exception: {
				values: [
					{
						type: 'TypeError',
						stacktrace: {
							// Oldest first, as Sentry wants them.
							frames: [
								{ filename: 'build/server/index.js', lineno: 40, colno: 2 },
								{
									filename: 'dist-desktop/main.js',
									function: 'recordCheck',
									lineno: 120,
									colno: 15
								},
								{
									filename: 'node_modules/some-db/lib/row.js',
									function: 'readRow',
									lineno: 7,
									colno: 8
								}
							]
						}
					}
				]
			}
		});
	});

	it('for a failed check', () => {
		expect(checkEvent(FAILURE, context({ os: 'win32', arch: 'arm64' }))).toStrictEqual({
			event_id: ID,
			timestamp: '2026-01-02T03:04:05.678Z',
			platform: 'node',
			level: 'error',
			release: 'price-check@1.2.3',
			fingerprint: ['check', 'amazon-uk', 'blocked', 'wall'],
			sdk: { name: 'price-check.node', settings: { infer_ip: 'never' } },
			tags: {
				kind: 'blocked',
				stage: 'wall',
				shop: 'amazon-uk',
				asin: 'B000TEST01',
				os: 'win32',
				arch: 'arm64'
			},
			// The kind again, as Sentry's title for the event.
			exception: { values: [{ type: 'blocked' }] }
		});
	});
});

describe('exactly the allowlist', () => {
	it('every key path is in REPORT_KEYS, and every listed path occurs', () => {
		const paths = new Set([
			...allKeyPaths(errorEvent('main', thrown('boom', { code: 'ENOENT' }), context())),
			...allKeyPaths(checkEvent(FAILURE, context()))
		]);
		expect([...paths].sort()).toEqual([...REPORT_KEYS].sort());
	});

	it('a check event has these key paths and no others', () => {
		expect(allKeyPaths(checkEvent(FAILURE, context())).sort()).toEqual(
			REPORT_KEYS.filter(
				(path) => !/^tags\.(source|code)$|^exception\.values\[\]\.stacktrace/.test(path)
			).sort()
		);
	});

	it('allKeyPaths lists containers, array items and empty values', () => {
		expect(allKeyPaths({ a: { b: 1 }, c: [{ d: 1 }, { e: [[2]] }], f: {}, g: undefined })).toEqual([
			'a',
			'a.b',
			'c',
			'c[]',
			'c[].d',
			'c[].e',
			'c[].e[]',
			'c[].e[][]',
			'f',
			'g'
		]);
		expect(allKeyPaths(null)).toEqual([]);
		expect(allKeyPaths('text')).toEqual([]);
	});

	it('a key cannot pass for a nested path, and hidden keys and keys on arrays show', () => {
		expect(allKeyPaths({ 'tags.os': 1, 'fingerprint[]': 1 })).toEqual([
			'"tags.os"',
			'"fingerprint[]"'
		]);
		expect(allKeyPaths(JSON.parse('{"__proto__":{"x":1}}'))).toEqual(['__proto__', '__proto__.x']);
		expect(allKeyPaths(Object.defineProperty({}, 'hidden', { value: 1 }))).toEqual(['hidden']);
		expect(allKeyPaths({ a: Object.assign([1], { x1: 1, '1x': 1 }) })).toEqual([
			'a',
			'a[]',
			'a.x1',
			'a.1x'
		]);
		expect(allKeyPaths({ a: Array(11).fill(1), b: { 0: 1 } })).toEqual(['a', 'a[]', 'b', 'b.0']);
	});
});

describe('planted markers absent', () => {
	const MARKER = 'marker';
	const clean = (event: unknown) =>
		expect(JSON.stringify(event).toLowerCase()).not.toContain(MARKER);

	it('in the message, causes, own properties, name, code and aggregated errors', () => {
		const inner = thrown('marker-inner', { code: 'ERR_MARKER', name: 'MarkerError' });
		const cause = thrown('marker-cause', { cause: inner, path: '/home/marker/x' });
		const own = {
			cause,
			url: 'https://example.com/marker',
			path: '/home/marker/file',
			value: 'marker',
			kind: 'marker',
			stage: 'marker',
			shop: 'marker',
			productId: 'MARKER0001',
			user: { name: 'marker' },
			toJSON: () => 'marker'
		};
		const aggregate = Object.assign(new AggregateError([inner, cause], 'marker'), own);
		for (const source of ['main', 'server', 'page', 'scheduler', 'updater'] as const) {
			clean(errorEvent(source, thrown('marker one\nmarker two', own), context()));
			clean(errorEvent(source, thrown('x', { name: 'Marker', code: 'EMARKER' }), context()));
			clean(errorEvent(source, thrown('x', { name: 'marker Error', code: 'marker' }), context()));
			clean(errorEvent(source, aggregate, context()));
		}
	});

	it('in the stack header, also when the message has changed since', () => {
		const error = thrown('x');
		error.stack = ['MarkerError: marker in a header', '    at marker (marker:1:2)', ...FRAMES].join(
			'\n'
		);
		const event = errorEvent('main', error, context());
		clean(event);
		expect(event.exception?.values[0].stacktrace?.frames).toHaveLength(3);
	});

	it('in frames outside the app, and the home folder in those inside it', () => {
		const event = errorEvent(
			'main',
			thrown('x', {}, ['    at f (/home/marker/other/a.js:1:2)', ...FRAMES]),
			context()
		);
		clean(event);
		expect(JSON.stringify(event)).not.toContain('jane');
		expect(event.exception?.values[0].stacktrace?.frames).toHaveLength(3);
	});

	it('in a failed check', () => {
		const extra = { message: 'marker', title: 'marker', url: 'https://example.com/marker' };
		clean(checkEvent(failureWith(extra), context()));
		for (const key of ['reason', 'stage', 'shop', 'productId']) {
			clean(checkEvent(failureWith({ [key]: 'marker text' }), context()));
		}
	});

	it('in the context', () => {
		const bad = { appVersion: '1.2.3-marker', os: 'marker', arch: 'marker', eventId: 'marker' };
		const event = errorEvent('main', thrown(), context(bad));
		clean(event);
		expect(Object.keys(event)).not.toContain('release');
		expect(Object.keys(event)).not.toContain('event_id');
		expect(event.tags).toStrictEqual({ source: 'main' });
	});

	it('in a source that is not one of the five', () => {
		const event = errorEvent('marker' as 'main', thrown(), context());
		clean(event);
		expect(event.tags).not.toHaveProperty('source');
		expect(event.fingerprint.slice(0, 3)).toEqual(['error', 'unknown', 'Error']);
	});
});

it('asks for no IP address and names no user, host or request', () => {
	for (const event of [
		errorEvent('main', thrown(), context()),
		checkEvent(FAILURE, context())
	] as Record<string, unknown>[]) {
		expect(event.sdk).toStrictEqual({
			name: 'price-check.node',
			settings: { infer_ip: 'never' }
		});
		// Sentry infers the address by itself for 'javascript'.
		expect(event.platform).toBe('node');
		for (const key of ['user', 'server_name', 'request', 'message', 'extra', 'contexts']) {
			expect(event).not.toHaveProperty(key);
		}
		expect(JSON.stringify(event)).not.toContain('"value":');
	}
});

describe('no install or session identifier', () => {
	const other = 'f'.repeat(32);

	it('the same inputs give the same event, whatever the clock and the dice say', () => {
		const error = thrown('boom', { code: 'ENOENT' });
		vi.useFakeTimers({ now: new Date('2026-05-01T00:00:00Z') });
		vi.spyOn(Math, 'random').mockReturnValue(0.1);
		const first = [errorEvent('main', error, context()), checkEvent(FAILURE, context())];
		vi.setSystemTime(new Date('2027-06-02T01:01:01Z'));
		vi.spyOn(Math, 'random').mockReturnValue(0.9);
		const second = [errorEvent('main', error, context()), checkEvent(FAILURE, context())];
		expect(second).toStrictEqual(first);
	});

	it('two events for one error differ in the event id only', () => {
		const error = thrown();
		const first = errorEvent('main', error, context());
		const second = errorEvent('main', error, context({ eventId: other }));
		expect([first.event_id, second.event_id]).toEqual([ID, other]);
		expect({ ...second, event_id: ID }).toStrictEqual(first);
	});

	it('the watch id is not in a check event', () => {
		expect(checkEvent(FAILURE, context())).toStrictEqual(
			checkEvent({ ...FAILURE, watchId: null }, context())
		);
		expect(JSON.stringify(checkEvent(FAILURE, context()))).not.toContain('watch-marker');
	});

	it('takes only 32 lower-case hex digits as an event id', () => {
		for (const eventId of [ID.slice(1), `${ID}0`, ID.toUpperCase(), `${ID}\n`, 'g'.repeat(32)]) {
			expect(errorEvent('main', thrown(), context({ eventId })), eventId).not.toHaveProperty(
				'event_id'
			);
		}
	});

	it('leaves the timestamp out when the clock gives no date', () => {
		const event = errorEvent('main', thrown(), context({ now: new Date(Number.NaN) }));
		expect(event).not.toHaveProperty('timestamp');
	});
});

describe('a failed check', () => {
	it('carries each reported kind and every stage', () => {
		expect(REPORTED_KINDS).toEqual(['blocked', 'parse_failed', 'fetch_failed']);
		for (const reason of REPORTED_KINDS) {
			for (const stage of ADAPTER_STAGES) {
				const { tags, exception } = checkEvent({ ...FAILURE, reason, stage }, context());
				expect([tags.kind, tags.stage]).toEqual([reason, stage]);
				expect(exception).toStrictEqual({ values: [{ type: reason }] });
			}
		}
	});

	it('leaves out a kind that is never reported, and an unknown stage', () => {
		for (const reason of ['unavailable', 'not_found', 'variant_required', 'unsupported', 'other']) {
			const event = checkEvent(failureWith({ reason }), context());
			expect(event.tags, reason).not.toHaveProperty('kind');
			expect(event, reason).not.toHaveProperty('exception');
		}
		const event = checkEvent(failureWith({ reason: 'other', stage: 'other' }), context());
		expect(event.tags).not.toHaveProperty('stage');
		expect(event.fingerprint).toEqual(['check', 'amazon-uk', 'unknown', 'unknown']);
	});

	it.each([
		['lower case', 'b000test01'],
		['too short', 'B000TEST0'],
		['too long', 'B000TEST012'],
		['a space', 'B000 TEST1'],
		['a line break at the end', 'B000TEST01\n'],
		['not a string', ['B000TEST01']]
	])('leaves out a malformed asin: %s', (_, productId) => {
		const event = checkEvent(failureWith({ productId }), context());
		expect(event.tags).not.toHaveProperty('asin');
		expect(event.tags.shop).toBe('amazon-uk');
	});

	it.each([
		['upper case', 'Amazon'],
		['a host name', 'shop.example.com'],
		['a path', 'a/b'],
		['an underscore', 'a_b'],
		['a hyphen at the end', 'amazon-'],
		['empty', ''],
		['another script', 'amazon-é'],
		['33 characters', 'a'.repeat(33)],
		['not a string', ['amazon-uk']]
	])('leaves out a malformed shop: %s', (_, shop) => {
		const event = checkEvent(failureWith({ shop }), context());
		expect(event.tags).not.toHaveProperty('shop');
		expect(event.fingerprint).toEqual(['check', 'unknown', 'blocked', 'wall']);
	});

	it('keeps a shop of one or three words', () => {
		for (const shop of ['shop', 'shop-2-uk']) {
			expect(checkEvent({ ...FAILURE, shop }, context()).tags.shop).toBe(shop);
		}
	});

	it('has no shop or asin when the link never led to a product', () => {
		const event = checkEvent(
			{ ok: false, watchId: null, reason: 'fetch_failed', stage: 'short_link' },
			context()
		);
		expect(event.tags).toStrictEqual({
			kind: 'fetch_failed',
			stage: 'short_link',
			os: 'linux',
			arch: 'x64'
		});
	});

	it('is grouped by shop, kind and stage, not by product', () => {
		const print = (over: Partial<Failure>) =>
			checkEvent({ ...FAILURE, ...over } as Failure, context()).fingerprint;
		expect(print({ productId: 'B000TEST02' })).toEqual(print({}));
		expect(print({ shop: 'other' })).not.toEqual(print({}));
		expect(print({ reason: 'parse_failed' })).not.toEqual(print({}));
		expect(print({ stage: 'landing' })).not.toEqual(print({}));
	});

	it('browser stage is tagged', () => {
		const event = checkEvent({ ...FAILURE, stage: 'browser' }, context());
		expect(event.tags.stage).toBe('browser');
		expect(event.fingerprint).toEqual(['check', 'amazon-uk', 'blocked', 'browser']);
	});

	it.each(['captcha', 'captcha_solved'] as const)('%s stage is tagged, no new key', (stage) => {
		const event = checkEvent({ ...FAILURE, stage, captcha: 'solved' }, context());
		expect(event.tags.stage).toBe(stage);
		expect(event.fingerprint).toEqual(['check', 'amazon-uk', 'blocked', stage]);
		expect(allKeyPaths(event).filter((path) => !REPORT_KEYS.includes(path))).toEqual([]);
	});

	it('a wall and then the browser are two streaks of one watch, not one', () => {
		// The key as the reporter names it, from what the event tagged.
		const keyOf = (stage: Failure['stage']) => {
			const { tags } = checkEvent({ ...FAILURE, stage }, context());
			return reportStreakKey('watch-marker', tags.kind ?? 'unknown', tags.stage ?? 'unknown');
		};
		const keys = [keyOf('wall'), keyOf('browser')];
		expect(keys).toEqual(['watch-marker|blocked|wall', 'watch-marker|blocked|browser']);
		expect(new Set(keys).size).toBe(2);
	});
});

describe('the context', () => {
	it.each([
		['0.2.0', 'price-check@0.2.0'],
		['10.20.30', 'price-check@10.20.30'],
		['1.0.0-rc.12', 'price-check@1.0.0-rc.12']
	])('version %s is release %s', (appVersion, release) => {
		expect(errorEvent('main', thrown(), context({ appVersion })).release).toBe(release);
	});

	it.each(['1.2', '1.2.3.4', 'v1.2.3', '1.2.3-jane', '1.2.3-rc.jane', '1.2.3+jane', '07700.9.1'])(
		'version %s gives no release',
		(appVersion) => {
			expect(errorEvent('main', thrown(), context({ appVersion }))).not.toHaveProperty('release');
		}
	);

	it('names only the systems and processors the app is released for', () => {
		for (const os of ['darwin', 'win32', 'linux']) {
			expect(errorEvent('main', thrown(), context({ os })).tags.os).toBe(os);
		}
		for (const arch of ['x64', 'arm64']) {
			expect(errorEvent('main', thrown(), context({ arch })).tags.arch).toBe(arch);
		}
		for (const text of ['linux 6.1', 'Darwin', 'janes-mac', 'jane', '']) {
			const { tags } = errorEvent('main', thrown(), context({ os: text, arch: text }));
			expect(tags, text).toStrictEqual({ source: 'main' });
		}
	});
});

describe('the error type', () => {
	it.each(['Error', 'TypeError', 'AbortError', 'LibsqlError', 'Http2Error', 'Exception'])(
		'keeps %s',
		(name) => {
			expect(typeOf(thrown('x', { name }))).toBe(name);
		}
	);

	it.each([
		['a plain identifier', 'JaneSmith'],
		['a path', '/home/jane/Error'],
		['an address', 'jane@example.com'],
		['words', 'jane smith Error'],
		['lower case', 'janeError'],
		['a second line', 'Jane\nError'],
		['a line break at the end', 'TypeError\n'],
		['a phone number', 'Jane07700900123Error'],
		['too long', `${'A'.repeat(46)}Error`],
		['empty', ''],
		['an array', ['TypeError']],
		['an object', { toString: (): string => 'TypeError' }]
	])('is Error for %s', (_, name) => {
		expect(typeOf(thrown('x', { name }))).toBe('Error');
	});

	it('from the page, is one of JavaScript’s own or Error', () => {
		for (const { name } of [
			AggregateError,
			EvalError,
			RangeError,
			ReferenceError,
			SyntaxError,
			TypeError,
			URIError
		]) {
			expect(typeOf(thrown('x', { name }), 'page')).toBe(name);
		}
		expect(typeOf(thrown('x', { name: 'JaneError' }), 'page')).toBe('Error');
	});
});

describe('the error code', () => {
	it.each([
		'ENOENT',
		'EACCES',
		'ENOTFOUND',
		'EAI_AGAIN',
		'ERR_HTTP2_STREAM_ERROR',
		'ERR_TLSV1_ALERT',
		'ERR_A123',
		'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
		'SQLITE_BUSY',
		'SQLITE_CONSTRAINT_UNIQUE'
	])('keeps %s', (code) => {
		expect(codeOf(code)).toBe(code);
	});

	it.each([
		['a name that starts with E', 'EDWARD'],
		['any other word', 'JANE'],
		['an address', 'ERR_192_168_1_20'],
		['a number', 'ERR_A07700900123'],
		['four digits', 'ERR_A1234'],
		['two numbers in one word', 'ERR_A1B2'],
		['lower case', 'ERR_jane'],
		['a prefix alone', 'ERR_'],
		['something before the prefix', 'JANE_ERR_X'],
		['a system code of another form', 'UNKNOWN'],
		['more text after it', 'ENOENT /home/jane'],
		['a line break at the end', 'ERR_INVALID_URL\n'],
		['65 characters', `ERR_${'A'.repeat(61)}`],
		['a number value', 42],
		['an array', ['ENOENT']]
	])('leaves out %s', (_, code) => {
		expect(codeOf(code)).toBeUndefined();
	});

	it('is checked in no time, whatever it is', () => {
		// A pattern that can split a word in two ways tries every combination of the twelve:
		// about a quarter of a second for each code, against microseconds. The limit is far
		// from both, so a slow machine doesn't matter.
		const code = `ERR${'_AAAA'.repeat(12)}!`;
		expect(code).toHaveLength(64);
		const start = performance.now();
		for (let i = 0; i < 50; i++) expect(codeOf(code)).toBeUndefined();
		expect(performance.now() - start).toBeLessThan(2000);
	}, 120_000);
});

describe('frames', () => {
	const PAGE = ['    at t (http://127.0.0.1:4321/_app/immutable/nodes/0.DILe1eZU.js:1:200)'];
	const framesOf = (source: 'page' | 'main', frames: string[]) =>
		errorEvent(source, thrown('x', {}, frames), context()).exception?.values[0];

	it('uses the page origin for page errors only', () => {
		expect(framesOf('page', PAGE)?.stacktrace?.frames).toStrictEqual([
			{ filename: '_app/immutable/nodes/0.DILe1eZU.js', function: 't', lineno: 1, colno: 200 }
		]);
		expect(framesOf('main', PAGE)).toStrictEqual({ type: 'Error' });
	});

	it('has no stacktrace rather than an empty one', () => {
		expect(framesOf('main', ['    at f (node:fs:1:2)'])).toStrictEqual({ type: 'Error' });
	});

	it('drops a frame whose path is too long', () => {
		const at = (length: number) =>
			`    at f (/home/jane/app/src/${'a'.repeat(length - 'src/.ts'.length)}.ts:1:2)`;
		const kept = framesOf('main', [at(257), at(256)])?.stacktrace?.frames;
		expect(kept?.map(({ filename }) => filename.length)).toEqual([256]);
	});
});

describe('an error is grouped by source, type and place', () => {
	const print = (frames: string[], source: 'main' | 'server' | 'page' = 'main', name = 'Error') =>
		errorEvent(source, thrown('x', { name }, frames), context()).fingerprint;
	const at = (place: string) => `    at save (/home/jane/app/${place})`;
	const page = (file: string, fn: string) =>
		`    at ${fn} (http://127.0.0.1:4321/_app/immutable/${file}:1:2)`;

	it('not by line, column or message', () => {
		const first = print([at('dist-desktop/main.js:10:5')]);
		expect(first).toEqual(['error', 'main', 'Error', 'dist-desktop/main.js', 'save']);
		expect(print([at('dist-desktop/main.js:99:7')])).toEqual(first);
		expect(
			errorEvent('main', thrown('y', {}, [at('dist-desktop/main.js:10:5')]), context()).fingerprint
		).toEqual(first);
		expect(print([at('dist-desktop/main.js:10:5')], 'server')).not.toEqual(first);
		expect(print([at('dist-desktop/main.js:10:5')], 'main', 'TypeError')).not.toEqual(first);
		expect(print([at('build/index.js:10:5')])).not.toEqual(first);
	});

	it('by the dependency’s frame only when there is no other', () => {
		expect(print([at('node_modules/x/a.js:1:2'), at('build/index.js:1:2')])[3]).toBe(
			'build/index.js'
		);
		expect(print([at('node_modules/x/a.js:1:2')])[3]).toBe('node_modules/x/a.js');
		expect(print([])).toEqual(['error', 'main', 'Error']);
	});

	it('by the file alone when the frame has no function name', () => {
		expect(print(['    at /home/jane/app/build/index.js:1:2'])).toEqual([
			'error',
			'main',
			'Error',
			'build/index.js'
		]);
	});

	it('not by what changes in a page file with every build', () => {
		const first = print([page('nodes/0.DILe1eZU.js', 't')], 'page');
		expect(first).toEqual(['error', 'page', 'Error', '_app/immutable/nodes/0']);
		expect(print([page('nodes/0.B-_x12ab.js', 'n')], 'page')).toEqual(first);
		expect(print([page('nodes/1.DILe1eZU.js', 't')], 'page')).not.toEqual(first);
		expect(print([page('entry/start.D-agF_kQ.js', 't')], 'page')[3]).toBe(
			'_app/immutable/entry/start'
		);
		expect(print([page('chunks/CdNqyi1B.js', 't')], 'page')).toEqual(
			print([page('chunks/DUf4CHOO.js', 'n')], 'page')
		);
	});
});

describe('anything can be thrown', () => {
	const throwing = (key: string) =>
		Object.defineProperty(thrown('x', { code: 'ENOENT' }), key, {
			get() {
				throw new Error('marker');
			}
		});
	const revoked = () => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		return proxy;
	};

	it.each([
		['undefined', undefined],
		['null', null],
		['a string', 'marker text'],
		['a number', 42],
		['a symbol', Symbol('marker')],
		['a function', () => 'marker'],
		['a frozen object', Object.freeze({ name: 'marker', message: 'marker' })],
		['an object without a prototype', Object.create(null)],
		['a throwing name getter', throwing('name')],
		['a throwing code getter', throwing('code')],
		['a throwing stack getter', throwing('stack')],
		['a throwing message getter', throwing('message')],
		['a revoked Proxy', revoked()],
		[
			'a Proxy whose every trap throws',
			new Proxy(
				{},
				new Proxy(
					{},
					{
						get() {
							throw new Error('marker');
						}
					}
				)
			)
		]
	])('%s gives an event within the allowlist', (_, error) => {
		const event = errorEvent('main', error, context());
		expect(event.exception?.values[0].type).toBe('Error');
		expect(JSON.stringify(event)).not.toContain('marker');
		expect(allKeyPaths(event).filter((path) => !REPORT_KEYS.includes(path))).toEqual([]);
	});

	it('one unreadable property costs only itself', () => {
		const event = errorEvent('main', throwing('name'), context());
		expect(event.tags.code).toBe('ENOENT');
		expect(event.exception?.values[0].stacktrace?.frames).toHaveLength(3);
	});

	it('reads name, code, stack and message once each, and nothing else', () => {
		const reads: string[] = [];
		const good: Record<string, unknown> = {
			name: 'TypeError',
			code: 'ENOENT',
			stack: thrown().stack,
			message: 'boom'
		};
		// The second answer to any question is one that must not be sent.
		const error = new Proxy(thrown(), {
			get(_, key) {
				const seen = reads.includes(String(key));
				reads.push(String(key));
				return seen ? 'marker' : good[String(key)];
			}
		});
		const event = errorEvent('main', error, context());
		expect(reads.sort()).toEqual(['code', 'message', 'name', 'stack']);
		expect(event.exception?.values[0].type).toBe('TypeError');
		expect(event.tags.code).toBe('ENOENT');
		expect(JSON.stringify(event)).not.toContain('marker');
	});
});
