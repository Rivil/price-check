// Pins the fallback browser's test-only fixture origin (spec c-4, rule r-01). Every
// host here is loopback, a documentation range (192.0.2.0/24) or under .invalid.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createBrowserPolicy } from './browser-policy.ts';
import {
	BROWSER_TEST_ORIGIN_ENV,
	BROWSER_TEST_ORIGIN_REFUSED,
	takeBrowserTestOrigin
} from './browser-seam.ts';

const ORIGIN = 'http://127.0.0.1:8123';

/** Exactly http://127.0.0.1:<port>, port 1-65535 as URL serialises it. */
const ACCEPTED = ['http://127.0.0.1:1', ORIGIN, 'http://127.0.0.1:65535'];

const REFUSED: [label: string, value: string][] = [
	['empty', ''],
	['not a URL', 'not a url'],
	['https', 'https://127.0.0.1:8123'],
	['another scheme', 'ws://127.0.0.1:8123'],
	['file', 'file:///tmp/fixture.html'],
	['a host name', 'http://shop.invalid:8123'],
	['localhost', 'http://localhost:8123'],
	['a non-loopback IP', 'http://192.0.2.7:8123'],
	['another loopback IP', 'http://127.0.0.2:8123'],
	['IPv6 loopback', 'http://[::1]:8123'],
	['short loopback spelling', 'http://127.1:8123'],
	['hex loopback spelling', 'http://0x7f.0.0.1:8123'],
	['integer loopback spelling', 'http://2130706433:8123'],
	['a trailing slash', 'http://127.0.0.1:8123/'],
	['a path', 'http://127.0.0.1:8123/dp/B000000000'],
	['a query', 'http://127.0.0.1:8123?x=1'],
	['a fragment', 'http://127.0.0.1:8123#x'],
	['userinfo', 'http://user@127.0.0.1:8123'],
	['no port', 'http://127.0.0.1'],
	['the default port', 'http://127.0.0.1:80'],
	['port 0', 'http://127.0.0.1:0'],
	['a port too large', 'http://127.0.0.1:65536'],
	['a leading-zero port', 'http://127.0.0.1:08123'],
	['upper-case scheme', 'HTTP://127.0.0.1:8123'],
	['padded', ` ${ORIGIN} `],
	['a trailing newline', `${ORIGIN}\n`]
];

function envWith(value: string | undefined): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { OTHER: 'kept' };
	if (value !== undefined) env[BROWSER_TEST_ORIGIN_ENV] = value;
	return env;
}

/** What takeBrowserTestOrigin threw, or a failure if it returned. */
function refusal(value: string): Error {
	try {
		takeBrowserTestOrigin(envWith(value), false);
	} catch (error) {
		return error as Error;
	}
	throw new Error('expected a refusal');
}

/** Whether t-8's policy accepts the value as its testOrigin. */
function policyAccepts(value: string): boolean {
	try {
		createBrowserPolicy({ testOrigin: value });
		return true;
	} catch {
		// The policy refuses a bad test origin by throwing: that is the answer here.
		return false;
	}
}

describe('takeBrowserTestOrigin', () => {
	it('reads the documented variable', () => {
		expect(BROWSER_TEST_ORIGIN_ENV).toBe('PRICE_CHECK_E2E_BROWSER_ORIGIN');
	});

	it('unset, gives no origin, packaged or not', () => {
		expect(takeBrowserTestOrigin(envWith(undefined), false)).toBeNull();
		expect(takeBrowserTestOrigin(envWith(undefined), true)).toBeNull();
	});

	describe('packaged ignores it', () => {
		it.each(ACCEPTED)('a packaged app gets no origin for %s', (value) => {
			expect(takeBrowserTestOrigin(envWith(value), true)).toBeNull();
		});

		it.each(REFUSED)('a packaged app neither uses nor refuses %s: no origin', (_l, value) => {
			expect(takeBrowserTestOrigin(envWith(value), true)).toBeNull();
		});
	});

	describe('removed from env', () => {
		const cases: [label: string, value: string, isPackaged: boolean][] = [
			['unpackaged, accepted', ORIGIN, false],
			['unpackaged, refused', 'http://shop.invalid:8123', false],
			['unpackaged, empty', '', false],
			['packaged, accepted', ORIGIN, true],
			['packaged, refused', 'http://shop.invalid:8123', true]
		];

		it.each(cases)(
			'%s: the variable is gone and nothing else is touched',
			(_l, value, packaged) => {
				const env = envWith(value);
				try {
					takeBrowserTestOrigin(env, packaged);
				} catch {
					// A refused value throws; this test is only about what is left in env.
				}
				expect(BROWSER_TEST_ORIGIN_ENV in env).toBe(false);
				expect(env).toEqual({ OTHER: 'kept' });
			}
		);
	});

	describe('loopback origin only', () => {
		it.each(ACCEPTED)('unpackaged, %s is returned exactly', (value) => {
			expect(takeBrowserTestOrigin(envWith(value), false)).toBe(value);
		});

		it.each(REFUSED)('unpackaged, %s is refused with a throw', (_l, value) => {
			expect(() => takeBrowserTestOrigin(envWith(value), false)).toThrow(Error);
		});

		it.each(REFUSED)('the refusal for %s names the variable, never the value', (_l, value) => {
			const error = refusal(value);
			expect(error.message).toBe(BROWSER_TEST_ORIGIN_REFUSED);
			expect(error.message).toContain(BROWSER_TEST_ORIGIN_ENV);
			expect(error.cause).toBeUndefined();
			if (value.trim() !== '') expect(error.message).not.toContain(value.trim());
		});

		it('the refusal carries no part of the value', () => {
			const marker = 'leak-marker-7f3a';
			const error = refusal(`http://${marker}.invalid:4321/${marker}`);
			expect(error.message).not.toContain(marker);
			expect(error.message).not.toContain('4321');
			expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(marker);
		});

		// The seam has no imports, so it cannot call t-8's parser; this keeps the two in
		// step: whatever the seam hands over, the policy accepts, and nothing else.
		it.each([...ACCEPTED.map((v): [string, string] => [v, v]), ...REFUSED])(
			'agrees with createBrowserPolicy on %s',
			(_l, value) => {
				let seamAccepts = true;
				try {
					takeBrowserTestOrigin(envWith(value), false);
				} catch {
					// A throw is the seam's refusal: compared with the policy's below.
					seamAccepts = false;
				}
				expect(seamAccepts).toBe(policyAccepts(value));
			}
		);
	});
});

describe('browser seam: module', () => {
	it('no imports: it never pulls electron or anything else into the bundle', () => {
		const source = readFileSync(new URL('./browser-seam.ts', import.meta.url), 'utf8');
		expect(source).not.toMatch(/^\s*import\b/m);
		expect(source).not.toMatch(/^\s*export\b[^;]*\bfrom\s*['"]/m);
		expect(source).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
	});
});
