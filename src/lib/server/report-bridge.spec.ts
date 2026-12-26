import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import bridgeSource from './report-bridge.ts?raw';
import type { ReportBridge, SettledCheck } from './report-bridge.ts';

const KEY = Symbol.for('price-check.reports');

type Holder = { [KEY]?: unknown };

const FAILED: SettledCheck = {
	ok: false,
	watchId: 'w1',
	shop: 'amazon-uk',
	productId: 'B000000000',
	reason: 'blocked',
	stage: 'wall'
};

/** A fresh copy of the module, as each of the two bundles (server and main) holds one. */
async function freshBridge() {
	vi.resetModules();
	return import('./report-bridge.ts');
}

function fakeBridge(overrides: Partial<ReportBridge> = {}): ReportBridge {
	return {
		status: vi.fn(() => ({ available: true, answer: 'unset' as const })),
		setAnswer: vi.fn(async () => true),
		reportError: vi.fn(),
		checkSettled: vi.fn(),
		diagnostics: vi.fn(() => '{}'),
		...overrides
	};
}

function clear() {
	delete (globalThis as Holder)[KEY];
}

beforeEach(clear);
afterEach(clear);

describe('report-bridge', () => {
	it('two module instances share the published bridge', async () => {
		const main = await freshBridge();
		const server = await freshBridge();
		expect(server).not.toBe(main);
		const bridge = fakeBridge();

		main.publishReportBridge(bridge);

		expect(server.readReportBridge()).toBe(bridge);
		expect(main.readReportBridge()).toBe(bridge);
	});

	it('lives under the price-check.reports registry symbol', async () => {
		const { publishReportBridge } = await freshBridge();
		const bridge = fakeBridge();

		publishReportBridge(bridge);

		expect((globalThis as Holder)[KEY]).toBe(bridge);
	});

	it('reading before any publish returns undefined (not in Electron)', async () => {
		const { readReportBridge } = await freshBridge();

		expect(readReportBridge()).toBeUndefined();
	});

	it('a later publish replaces the earlier one', async () => {
		const { publishReportBridge, readReportBridge } = await freshBridge();
		const second = fakeBridge();

		publishReportBridge(fakeBridge());
		publishReportBridge(second);

		expect(readReportBridge()).toBe(second);
	});

	it('the helpers hand the published bridge exactly what they were given, before returning', async () => {
		const main = await freshBridge();
		const server = await freshBridge();
		const bridge = fakeBridge();
		main.publishReportBridge(bridge);
		const error = new Error('boom');

		server.reportError('scheduler', error);
		server.reportCheckSettled(FAILED);

		expect(vi.mocked(bridge.reportError).mock.calls).toEqual([['scheduler', error]]);
		expect(vi.mocked(bridge.reportError).mock.calls[0][1]).toBe(error);
		expect(vi.mocked(bridge.checkSettled).mock.calls).toEqual([[FAILED]]);
		// Called as methods, so a bridge that uses `this` works.
		expect(vi.mocked(bridge.reportError).mock.contexts[0]).toBe(bridge);
		expect(vi.mocked(bridge.checkSettled).mock.contexts[0]).toBe(bridge);
	});

	it('a settled check has no message, title or URL', () => {
		const named: SettledCheck[] = [
			FAILED,
			{ ok: true, watchId: 'w1' },
			{ ok: false, watchId: null, reason: 'parse_failed' }
		];
		const base = { ok: false, watchId: 'w1', reason: 'blocked' } as const;
		// @ts-expect-error a failure's message never reaches a report
		const message: SettledCheck = { ...base, message: 'x' };
		// @ts-expect-error nor does the watch's title
		const title: SettledCheck = { ...base, title: 'x' };
		// @ts-expect-error nor its URL
		const url: SettledCheck = { ...base, url: 'https://example.com' };
		// @ts-expect-error a passed check carries its watch id only
		const passed: SettledCheck = { ok: true, watchId: 'w1', title: 'x' };
		// @ts-expect-error a stage is a name from the closed list, never free text
		const stage: SettledCheck = { ...base, stage: 'anything' };
		expect([...named, message, title, url, passed, stage]).toHaveLength(8);
	});

	it('imports nothing but the shop types: main bundles it and refuses $app/* and libsql', () => {
		const imports = bridgeSource.match(/^\s*import\b[^;]*;/gm) ?? [];
		expect(imports).toHaveLength(1);
		expect(imports[0]).toMatch(/^import type \{[^}]*\} from '\.\/shops\/types\.ts';$/);
		expect(bridgeSource).not.toMatch(/\bimport\s*\(/);
		expect(bridgeSource).not.toMatch(/\brequire\s*\(/);
		expect(bridgeSource).not.toMatch(/^\s*export\b[^;]*\bfrom\s*['"]/m);
	});
});

describe('reporting never breaks its caller', () => {
	const fail = () => {
		throw new Error('bridge broke');
	};
	const reject = () => Promise.reject(new Error('bridge broke'));

	const bridges: [string, () => unknown][] = [
		['no bridge', () => undefined],
		['methods that throw', () => fakeBridge({ reportError: fail, checkSettled: fail })],
		[
			'getters that throw',
			() => Object.defineProperties({}, { reportError: { get: fail }, checkSettled: { get: fail } })
		],
		['a Proxy that throws', () => new Proxy({}, { get: fail })],
		['missing methods', () => ({})],
		[
			'methods that return a rejecting promise',
			() => fakeBridge({ reportError: reject, checkSettled: reject })
		],
		[
			'methods that return a promise that never settles',
			() => {
				const hang = () => new Promise<never>(() => {});
				return fakeBridge({ reportError: hang, checkSettled: hang });
			}
		]
	];

	const unhandled = vi.fn();
	beforeEach(() => {
		unhandled.mockClear();
		process.on('unhandledRejection', unhandled);
	});
	afterEach(() => {
		process.off('unhandledRejection', unhandled);
		vi.restoreAllMocks();
	});

	it.each(bridges)('%s', async (_name, build) => {
		const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
			vi.spyOn(console, level).mockImplementation(() => {})
		);
		const { reportError, reportCheckSettled } = await freshBridge();
		const bridge = build();
		if (bridge !== undefined) (globalThis as Holder)[KEY] = bridge;

		// undefined, not a promise: a producer has nothing to await, so nothing to wait for.
		expect(reportError('server', new Error('boom'))).toBeUndefined();
		expect(reportCheckSettled(FAILED)).toBeUndefined();

		// Node raises unhandledRejection once the microtasks are done, before setImmediate.
		await new Promise((resolve) => setImmediate(resolve));
		expect(unhandled).not.toHaveBeenCalled();
		// A bridge that fails on every check must not fill the log.
		for (const log of logs) expect(log).not.toHaveBeenCalled();
	});
});
