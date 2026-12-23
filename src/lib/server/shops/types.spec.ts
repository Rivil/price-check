import { describe, expect, it } from 'vitest';
import { ClientError, type ClientErrorKind } from './http-client.ts';
import {
	ADAPTER_STAGES,
	MAX_FAILURE_MESSAGE,
	clientErrorKind,
	clipMessage,
	failure,
	type AdapterStage,
	type CheckFailure,
	type FailureReason,
	type ShopClientErrorKind
} from './types.ts';

const REASONS: FailureReason[] = [
	'unsupported',
	'blocked',
	'unavailable',
	'variant_required',
	'parse_failed',
	'not_found',
	'fetch_failed'
];

describe('failure', () => {
	it('builds exactly ok, reason, message and stage', () => {
		for (const reason of REASONS) {
			expect(failure(reason, 'why', 'request')).toStrictEqual({
				ok: false,
				reason,
				message: 'why',
				stage: 'request'
			});
		}
	});

	it('carries the stage it is given', () => {
		expect(failure('blocked', 'why', 'wall')).toStrictEqual({
			ok: false,
			reason: 'blocked',
			message: 'why',
			stage: 'wall'
		});
		for (const stage of ADAPTER_STAGES) {
			expect(failure('fetch_failed', 'why', stage).stage).toBe(stage);
		}
	});

	it('missing stage: does not compile, and throws from JavaScript', () => {
		// @ts-expect-error a failure always says where it happened
		expect(() => failure('blocked', 'why')).toThrow('unknown adapter stage: undefined');
		// @ts-expect-error and so does one written without failure()
		const bare: CheckFailure = { ok: false, reason: 'blocked', message: 'why' };
		expect(bare).not.toHaveProperty('stage');
	});

	it('unknown stage: throws for anything outside the list', () => {
		for (const stage of ['nope', '', 'Wall', 'toString', '0']) {
			expect(() => failure('blocked', 'why', stage as AdapterStage)).toThrow(
				`unknown adapter stage: ${stage}`
			);
		}
	});

	it('stages are a closed list', () => {
		expect(ADAPTER_STAGES).toStrictEqual([
			'url',
			'short_link',
			'request',
			'wall',
			'landing',
			'offer',
			'parse',
			'adapter',
			'browser',
			'captcha',
			'captcha_solved'
		]);
	});

	it('browser stage: taken, and a near miss is not', () => {
		expect(failure('blocked', 'captcha in the browser', 'browser')).toStrictEqual({
			ok: false,
			reason: 'blocked',
			message: 'captcha in the browser',
			stage: 'browser'
		});
		for (const stage of ['browsr', 'Browser', 'browser ']) {
			expect(() => failure('blocked', 'why', stage as AdapterStage)).toThrow(
				`unknown adapter stage: ${stage}`
			);
		}
	});

	it('allows a product but never a price or any other key', () => {
		const base = { ok: false, reason: 'blocked', message: 'why', stage: 'wall' } as const;
		const named: CheckFailure = {
			...base,
			product: { shop: 'amazon-uk', productId: 'B000000000' }
		};
		// @ts-expect-error a failure never carries a price
		const priced: CheckFailure = { ...base, pricePence: 1 };
		// @ts-expect-error no key outside ok, reason, message, stage, product and captcha
		const titled: CheckFailure = { ...base, title: 'x' };
		const extra: CheckFailure = {
			...base,
			// @ts-expect-error a product is its shop and id only
			product: { shop: 'amazon-uk', productId: 'B000000000', title: 'x' }
		};
		const gone: CheckFailure = { ...base, captcha: 'gone' };
		// @ts-expect-error a captcha is 'solved' or 'gone', never free text
		const answered: CheckFailure = { ...base, captcha: 'ABCDEF' };
		expect([named, priced, titled, extra, gone, answered]).toHaveLength(6);
		expect(failure('blocked', 'why', 'wall')).not.toHaveProperty('product');
		expect(failure('blocked', 'why', 'captcha')).not.toHaveProperty('captcha');
	});

	it('rejects bad input', () => {
		expect(() => failure('nope' as FailureReason, 'why', 'wall')).toThrow(
			'unknown failure reason: nope'
		);
		expect(() => failure('blocked', '', 'wall')).toThrow('failure message must not be empty');
		expect(() => failure('blocked', ' \n\t ', 'wall')).toThrow('failure message must not be empty');
	});

	it('bounds the message length', () => {
		expect(MAX_FAILURE_MESSAGE).toBe(120);
		const longest = 'm'.repeat(120);
		expect(failure('fetch_failed', longest, 'request').message).toBe(longest);
		expect(() => failure('fetch_failed', 'm'.repeat(121), 'request')).toThrow(
			'failure message longer than 120 chars: '
		);
	});
});

describe('clipMessage', () => {
	it('collapses whitespace', () => {
		expect(clipMessage('  socket \n\t hang   up  ')).toBe('socket hang up');
		expect(clipMessage('  ')).toBe('unknown error');
		expect(clipMessage('')).toBe('unknown error');
	});

	it('clips to the failure bound', () => {
		const exact = 'c'.repeat(120);
		expect(clipMessage(exact)).toBe(exact);

		const clipped = clipMessage('c'.repeat(121));
		expect(clipped).toHaveLength(120);
		expect(clipped).toBe(`${'c'.repeat(119)}…`);
		// Whatever it returns is a valid failure message.
		expect(() => failure('fetch_failed', clipMessage('x '.repeat(500)), 'request')).not.toThrow();
	});
});

describe('clientErrorKind', () => {
	const KINDS: ShopClientErrorKind[] = ['timeout', 'network', 'too_large', 'redirect_refused'];

	it('reads every kind the real client rejects with', () => {
		// The two lists match both ways: svelte-check fails here if they drift apart.
		const same: [ClientErrorKind, ShopClientErrorKind] extends [
			ShopClientErrorKind,
			ClientErrorKind
		]
			? true
			: false = true;
		expect(same).toBe(true);
		for (const kind of KINDS) {
			expect(clientErrorKind(new ClientError(kind, 'why')), kind).toBe(kind);
		}
	});

	it('reads a fake that only carries the kind', () => {
		for (const kind of KINDS) {
			expect(clientErrorKind(Object.assign(new Error(kind), { kind })), kind).toBe(kind);
		}
	});

	it('is null for anything else', () => {
		for (const kind of ['other', 'Timeout', 'too-large', 'toString', '', 1, undefined]) {
			expect(clientErrorKind(Object.assign(new Error('x'), { kind })), String(kind)).toBeNull();
		}
		expect(clientErrorKind(new Error('plain'))).toBeNull();
		expect(clientErrorKind({ kind: 'too_large' })).toBeNull();
		expect(clientErrorKind('redirect_refused')).toBeNull();
	});
});
