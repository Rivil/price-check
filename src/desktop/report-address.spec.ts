// Pins where error reports may go (07-error-reporting c-12, c-13, decision
// e2e_address_override). Every address here is invented and joined at run time, so
// neither repo-hygiene.spec nor gitleaks finds one in this file.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	parseReportAddress,
	REPORT_ADDRESS_SHAPE,
	REPORT_OVERRIDE_ENV,
	resolveReportAddress
} from './report-address.ts';

const KEY = '0f'.repeat(16);
const OTHER_KEY = 'a1'.repeat(16);

type Parts = { scheme?: string; user?: string; host?: string; path?: string };

function address({ scheme = 'https', user = KEY, host = 'r.invalid', path = '/42' }: Parts = {}) {
	return [scheme, '://', user, '@', host, path].join('');
}

const BAKED = address();
const BAKED_PARSED = { endpoint: 'https://r.invalid/api/42/envelope/', key: KEY };
const OVERRIDE = address({ scheme: 'http', user: OTHER_KEY, host: '127.0.0.1:8123', path: '/7' });
const OVERRIDE_PARSED = { endpoint: 'http://127.0.0.1:8123/api/7/envelope/', key: OTHER_KEY };

/** Other spellings that URL parsing turns into 127.0.0.1 or [::1]. */
const RESPELLED_LOOPBACK = [
	'127.1',
	'0x7f.0.0.1',
	'0177.0.0.1',
	'2130706433',
	'127.0.0.1.',
	'%3127.0.0.1',
	'１27.0.0.1',
	'[0:0:0:0:0:0:0:1]',
	'[::0001]'
];

afterEach(() => {
	vi.restoreAllMocks();
});

describe('parseReportAddress', () => {
	it.each([
		['a plain address', BAKED, BAKED_PARSED.endpoint],
		['surrounding whitespace', ` \t${BAKED}\r\n`, BAKED_PARSED.endpoint],
		[
			'a port and a path prefix',
			address({ host: 'r.invalid:8443', path: '/a/b-1/42' }),
			'https://r.invalid:8443/a/b-1/api/42/envelope/'
		],
		[
			'a numeric prefix segment',
			address({ path: '/7/42' }),
			'https://r.invalid/7/api/42/envelope/'
		],
		[
			'http on 127.0.0.1',
			address({ scheme: 'http', host: '127.0.0.1:81' }),
			'http://127.0.0.1:81/api/42/envelope/'
		],
		[
			'http on [::1]',
			address({ scheme: 'http', host: '[::1]:81' }),
			'http://[::1]:81/api/42/envelope/'
		]
	])('accepts %s and returns the envelope URL without the key', (_name, text, endpoint) => {
		const parsed = parseReportAddress(text);
		expect(parsed).toEqual({ endpoint, key: KEY });
		expect(parsed?.endpoint).not.toContain(KEY);
	});

	it.each([
		['nothing', ''],
		['blanks', ' \n'],
		['a word', 'nonsense'],
		['two addresses', `${BAKED} ${BAKED}`],
		['text before it', `x${BAKED}`],
		['text after it', `${BAKED}x`],
		['http on a name', address({ scheme: 'http' })],
		['http on localhost', address({ scheme: 'http', host: 'localhost' })],
		['http on 0.0.0.0', address({ scheme: 'http', host: '0.0.0.0' })],
		['http on another 127/8 address', address({ scheme: 'http', host: '127.0.0.2' })],
		[
			'http on a name starting like loopback',
			address({ scheme: 'http', host: '127.0.0.1.example' })
		],
		['another scheme', address({ scheme: 'ftp' })],
		['a password', address({ user: `${KEY}:secret` })],
		['an empty password', address({ user: `${KEY}:` })],
		['no user', address({ user: '' })],
		['no project id', address({ path: '' })],
		['a bare slash', address({ path: '/' })],
		['a project id that is not a number', address({ path: '/42a' })],
		['a trailing slash', address({ path: '/42/' })],
		['a query', address({ path: '/42?a=1' })],
		['an empty query', address({ path: '/42?' })],
		['a hash', address({ path: '/42#a' })],
		['a port out of range', address({ host: 'r.invalid:99999' })],
		['an impossible IPv4 host', address({ host: '999.1.1.1' })],
		['an impossible IPv6 host', address({ host: '[1:2]' })],
		['a dot segment', address({ path: '/a/../42' })],
		['escaped slashes', BAKED.replaceAll('/', '\\/')],
		['escaped slashes after the scheme only', BAKED.replace('//', '\\/\\/')]
	])('refuses %s', (_name, text) => {
		expect(parseReportAddress(text)).toBeNull();
	});

	it.each([
		['31 characters', KEY.slice(1)],
		['33 characters', `${KEY}0`],
		['a letter past f', `${KEY.slice(1)}g`],
		['a percent-encoded character', `%30${KEY.slice(1)}`]
	])('refuses a key that is not 32 hex characters: %s', (_name, user) => {
		expect(parseReportAddress(address({ user }))).toBeNull();
	});

	it.each(RESPELLED_LOOPBACK)('refuses http on loopback spelled %s', (host) => {
		// Only meaningful while the URL parser really sees loopback here.
		const { hostname } = new URL(address({ scheme: 'http', host }));
		expect(['127.0.0.1', '[::1]']).toContain(hostname);
		expect(parseReportAddress(address({ scheme: 'http', host }))).toBeNull();
	});
});

describe('every accepted address is detectable', () => {
	const schemes = ['http', 'https'];
	const hosts = [
		'reports.example.com',
		'r-1.invalid',
		'127.0.0.1',
		'192.0.2.7',
		'[::1]',
		'[2001:db8::7]'
	];
	const ports = ['', ':8443'];
	const prefixes = ['', '/one', '/one/2/th-r.e_e~'];
	const cases = [(s: string) => s, (s: string) => s.toUpperCase()];
	const table = schemes.flatMap((scheme) =>
		hosts.flatMap((host) =>
			ports.flatMap((port) =>
				prefixes.flatMap((prefix) =>
					cases.map((inCase) =>
						inCase(address({ scheme, host: host + port, path: `${prefix}/42` }))
					)
				)
			)
		)
	);
	const accepted = table.filter((text) => parseReportAddress(text) !== null);

	it('the parser accepts https everywhere and http on loopback only', () => {
		const loopback = /@(127\.0\.0\.1|\[::1\])[:/]/;
		expect(accepted).toEqual(table.filter((text) => /^https/i.test(text) || loopback.test(text)));
		expect(accepted).toHaveLength(96);
	});

	it.each([
		['alone', (a: string) => a],
		['in a line of text', (a: string) => `see ${a} for details`],
		['glued to other text', (a: string) => `x${a}x`],
		['in double quotes', (a: string) => `{"url":"${a}"}`],
		['in single quotes', (a: string) => `url='${a}'`],
		['in backticks', (a: string) => `\`${a}\``],
		['in angle brackets', (a: string) => `<${a}>`],
		['before a comma', (a: string) => `[${a}, 1]`],
		['before a full stop', (a: string) => `It is ${a}.`],
		['with a trailing slash', (a: string) => `${a}/`],
		['with more path', (a: string) => `${a}/envelope/?x=1`],
		['with a query', (a: string) => `${a}?x=1#y`],
		['on its own line', (a: string) => `one\r\n${a}\r\ntwo`],
		['with escaped slashes', (a: string) => `"${a.replaceAll('/', '\\/')}"`],
		['escaped twice', (a: string) => `"${a.replaceAll('/', '\\\\\\/')}"`],
		['in a string inside JSON', (a: string) => JSON.stringify(JSON.stringify({ a }))]
	])('found %s', (_name, wrap) => {
		// The http rows the parser refuses are found as well.
		expect(table.filter((text) => !REPORT_ADDRESS_SHAPE.test(wrap(text)))).toEqual([]);
	});
});

describe('REPORT_ADDRESS_SHAPE', () => {
	it('keeps no state between calls', () => {
		expect([1, 2, 3].map(() => REPORT_ADDRESS_SHAPE.test(BAKED))).toEqual([true, true, true]);
		expect(REPORT_ADDRESS_SHAPE.lastIndex).toBe(0);
	});

	it.each([
		['no key', address({ user: 'user' })],
		['no host', address({ host: '' })],
		['no project id', address({ path: '/about' })],
		['an ordinary link', 'https://example.com/a/42']
	])('does not match %s', (_name, text) => {
		expect(REPORT_ADDRESS_SHAPE.test(text)).toBe(false);
	});

	// Each is a near miss of a million characters or more. Linear matching takes
	// milliseconds; anything that backtracks over the line takes minutes.
	const start = address({ path: '' });
	it.each([
		['path segments', start + '/a'.repeat(500_000)],
		['one segment', `${start}/${'a'.repeat(1_000_000)}`],
		['digits', `${start}/${'1'.repeat(1_000_000)}`.replace('/1', '/a1')],
		['segments ending in a digit', start + '/a1'.repeat(400_000)],
		['backslashes', start + '\\'.repeat(1_000_000)],
		['a long host', address({ host: 'a.'.repeat(500_000), path: '' })],
		['a long IPv6 host', address({ host: `[${'1:'.repeat(500_000)}`, path: '' })],
		['repeated starts', `${start}/a/`.repeat(20_000)],
		['hex characters', 'https://' + KEY.repeat(32_000)]
	])('stays fast on a long line of %s', (_name, line) => {
		const before = performance.now();
		expect(REPORT_ADDRESS_SHAPE.test(line)).toBe(false);
		expect(performance.now() - before).toBeLessThan(2000);
	});
});

describe('resolveReportAddress', () => {
	it('a packaged app ignores the override', () => {
		const env = { [REPORT_OVERRIDE_ENV]: OVERRIDE, KEPT: 'yes' };
		expect(resolveReportAddress({ baked: BAKED, isPackaged: true, env })).toEqual(BAKED_PARSED);
		expect(env).toEqual({ KEPT: 'yes' });
	});

	it('a packaged app without an address stays without one, override or not', () => {
		const env = { [REPORT_OVERRIDE_ENV]: OVERRIDE };
		expect(resolveReportAddress({ baked: '', isPackaged: true, env })).toBeNull();
		expect(env).toEqual({});
	});

	it.each([
		['127.0.0.1', OVERRIDE, OVERRIDE_PARSED],
		[
			'[::1]',
			address({ scheme: 'http', host: '[::1]:8123' }),
			{ endpoint: 'http://[::1]:8123/api/42/envelope/', key: KEY }
		]
	])('an unpackaged app uses an override on %s and removes it', (_host, override, parsed) => {
		const env = { [REPORT_OVERRIDE_ENV]: override, KEPT: 'yes' };
		expect(resolveReportAddress({ baked: BAKED, isPackaged: false, env })).toEqual(parsed);
		expect(env).toEqual({ KEPT: 'yes' });
	});

	// https throughout: http on these hosts is already refused by the parser, which
	// would hide a missing loopback check.
	describe('override is loopback only', () => {
		it.each([
			['localhost', address({ host: 'localhost:8123' })],
			['a name starting like loopback', address({ host: '127.0.0.1.example' })],
			['0.0.0.0', address({ host: '0.0.0.0:8123' })],
			['another 127/8 address', address({ host: '127.0.0.2' })],
			['a LAN address', address({ host: '192.168.1.10:8123' })],
			['a public name', address({ host: 'other.invalid' })],
			['the unspecified IPv6 address', address({ host: '[::]' })],
			['IPv4 loopback mapped to IPv6', address({ host: '[::ffff:127.0.0.1]' })],
			['a user part that looks like loopback', address({ user: '127.0.0.1' })],
			['a user and password that look like loopback', address({ user: '127.0.0.1:8123' })],
			['a second @ after loopback', address({ host: '127.0.0.1@r.invalid' })],
			['loopback in the path', address({ path: '/127.0.0.1/42' })],
			['loopback without a key', 'http://127.0.0.1:8123/42'],
			['a word', 'nonsense'],
			['an empty value', ''],
			['blanks', '  '],
			...RESPELLED_LOOPBACK.map((host) => [`loopback spelled ${host}`, address({ host })])
		])('%s gives null, not the baked address', (_name, override) => {
			const env = { [REPORT_OVERRIDE_ENV]: override, KEPT: 'yes' };
			expect(resolveReportAddress({ baked: BAKED, isPackaged: false, env })).toBeNull();
			expect(env).toEqual({ KEPT: 'yes' });
		});
	});

	it.each([true, false])(
		'without an override the baked address is used (packaged: %s)',
		(isPackaged) => {
			expect(resolveReportAddress({ baked: BAKED, isPackaged, env: {} })).toEqual(BAKED_PARSED);
		}
	);

	it.each([
		['undefined', undefined],
		['empty', ''],
		['http on a name', address({ scheme: 'http' })],
		['with a password', address({ user: `${KEY}:secret` })],
		['without a project id', address({ path: '/' })]
	])('a baked address that is %s gives null', (_name, baked) => {
		for (const isPackaged of [true, false])
			expect(resolveReportAddress({ baked, isPackaged, env: {} })).toBeNull();
	});

	it('nothing is thrown or logged, whatever the input', () => {
		const methods = ['debug', 'error', 'info', 'log', 'trace', 'warn'] as const;
		const logged = methods.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
		const written = [process.stdout, process.stderr].map((stream) => vi.spyOn(stream, 'write'));
		const inputs = [
			OVERRIDE,
			'nonsense',
			// These three match the pattern, and new URL() throws on them quoting the input.
			address({ host: 'r.invalid:99999' }),
			address({ host: '999.1.1.1' }),
			address({ host: '[1:2]' })
		];
		for (const text of inputs)
			for (const isPackaged of [true, false])
				expect(() =>
					resolveReportAddress({ baked: text, isPackaged, env: { [REPORT_OVERRIDE_ENV]: text } })
				).not.toThrow();
		for (const spy of [...logged, ...written]) expect(spy).not.toHaveBeenCalled();
	});
});
