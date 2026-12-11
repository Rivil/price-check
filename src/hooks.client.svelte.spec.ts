import type { ClientCaughtError } from '@sveltejs/kit/hooks';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import kitManifestWriter from '../node_modules/@sveltejs/kit/src/core/sync/write_client_manifest.js?raw';
import { installPageErrors, report } from '#lib/page-errors.ts';
import { handleError } from './hooks.client.ts';

// Mocked, so that nothing listens for errors on Vitest's own window, which would stop it
// from failing the run for an unexpected one. Installing fails here for every test.
vi.mock('#lib/page-errors.ts', () => ({
	installPageErrors: vi.fn(() => {
		throw new Error('not installed');
	}),
	report: vi.fn()
}));

const KIT_DEFAULT = `(({ kind, error }) => { if (kind === 'unknown') { console.error(error); } })`;

let log: MockInstance<typeof console.error>;

beforeEach(() => {
	vi.mocked(report).mockReset();
	log = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

const call = (caught: { kind: string; error: unknown }) =>
	handleError({
		...(caught as ClientCaughtError),
		event: { params: {}, route: { id: '/' }, url: new URL(location.href) }
	} as Parameters<typeof handleError>[0]);

it('starts the app when the listeners cannot be installed', () => {
	expect(installPageErrors).toHaveBeenCalledTimes(1);
	expect(handleError).toBeTypeOf('function');
});

describe("keeps Kit's default logging", () => {
	it.each([new Error('a'), 'text', null, undefined])(
		"kind 'unknown' logs exactly the error, reports it and returns nothing: %s",
		(error) => {
			expect(call({ kind: 'unknown', error })).toBeUndefined();
			expect(log.mock.calls).toStrictEqual([[error]]);
			expect(log.mock.calls[0][0]).toBe(error);
			expect(vi.mocked(report).mock.calls).toStrictEqual([[error]]);
			expect(log.mock.invocationCallOrder[0]).toBeLessThan(
				vi.mocked(report).mock.invocationCallOrder[0]
			);
		}
	);

	it.each(['app', 'framework', 'other'])("kind '%s' logs and reports nothing", (kind) => {
		expect(call({ kind, error: { status: 404, message: 'Not Found' } })).toBeUndefined();
		expect(log).not.toHaveBeenCalled();
		expect(report).not.toHaveBeenCalled();
	});

	it('logs, and does not throw, when report throws', () => {
		vi.mocked(report).mockImplementation(() => {
			throw new Error('report');
		});
		const error = new Error('a');
		expect(() => call({ kind: 'unknown', error })).not.toThrow();
		expect(log.mock.calls).toStrictEqual([[error]]);
	});

	it("Kit's generated default is still the one handleError repeats", () => {
		expect(
			kitManifestWriter.includes(KIT_DEFAULT),
			'Kit changed its default handleError. Review src/hooks.client.ts against write_client_manifest.js, then update KIT_DEFAULT.'
		).toBe(true);
	});
});
