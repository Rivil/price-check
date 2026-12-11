import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { publishReportBridge, type ReportBridge } from '#lib/server/report-bridge.ts';
import { load } from './+layout.server.ts';

const REPORTS_KEY = Symbol.for('price-check.reports');
const MARKER = 'planted-marker';

const bridge = {
	status: vi.fn<ReportBridge['status']>(),
	setAnswer: vi.fn<ReportBridge['setAnswer']>(),
	reportError: vi.fn<ReportBridge['reportError']>(),
	checkSettled: vi.fn<ReportBridge['checkSettled']>(),
	diagnostics: vi.fn<ReportBridge['diagnostics']>()
};
const setHeaders = vi.fn<(headers: Record<string, string>) => void>();
let logs: MockInstance[] = [];

const unpublish = () => {
	delete (globalThis as { [REPORTS_KEY]?: unknown })[REPORTS_KEY];
};

beforeEach(() => {
	for (const method of Object.values(bridge)) method.mockReset();
	setHeaders.mockReset();
	publishReportBridge(bridge);
	logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
		vi.spyOn(console, level).mockImplementation(() => {})
	);
});

afterEach(() => {
	unpublish();
	vi.restoreAllMocks();
});

const logged = () => logs.flatMap((log) => log.mock.calls);

// Nothing else on the event: a load that reads the URL, a cookie or a parent fails.
const loaded = () => load({ setHeaders } as unknown as Parameters<typeof load>[0]);

const ASK = { askForReports: true };
const DONT_ASK = { askForReports: false };

describe('root layout load', () => {
	it.each([
		[{ available: true, answer: 'unset' }, ASK],
		[{ available: true, answer: 'yes' }, DONT_ASK],
		[{ available: true, answer: 'no' }, DONT_ASK],
		[{ available: false, answer: 'unset' }, DONT_ASK],
		[{ available: false, answer: 'yes' }, DONT_ASK],
		[{ available: false, answer: 'no' }, DONT_ASK]
	] as const)('%o gives %o', (status, expected) => {
		bridge.status.mockReturnValue(status);
		// Not awaited: an answer that came later would hold up every page.
		expect(loaded()).toStrictEqual(expected);
	});

	it('does not ask without a bridge', () => {
		unpublish();
		expect(loaded()).toStrictEqual(DONT_ASK);
		expect(logged()).toStrictEqual([]);
	});

	it('reads the status anew each time', () => {
		bridge.status.mockReturnValueOnce({ available: true, answer: 'unset' });
		bridge.status.mockReturnValueOnce({ available: true, answer: 'no' });
		expect([loaded(), loaded()]).toStrictEqual([ASK, DONT_ASK]);
	});

	it('does nothing else with the bridge', () => {
		bridge.status.mockReturnValue({ available: true, answer: 'unset' });
		void loaded();
		expect(bridge.status).toHaveBeenCalledTimes(1);
		for (const name of ['setAnswer', 'reportError', 'checkSettled', 'diagnostics'] as const) {
			expect(bridge[name], name).not.toHaveBeenCalled();
		}
	});

	it('keeps a page that asks out of the cache, so that going back does not ask again', () => {
		bridge.status.mockReturnValue({ available: true, answer: 'unset' });
		void loaded();
		expect(setHeaders.mock.calls).toStrictEqual([[{ 'cache-control': 'no-store' }]]);
	});

	it.each([
		{ available: true, answer: 'no' },
		{ available: false, answer: 'unset' }
	] as const)('changes no header for a page that does not ask: %o', (status) => {
		bridge.status.mockReturnValue(status);
		void loaded();
		unpublish();
		void loaded();
		expect(setHeaders).not.toHaveBeenCalled();
	});

	it('still asks when Kit runs it twice in one request', () => {
		bridge.status.mockReturnValue({ available: true, answer: 'unset' });
		// What Kit's own setHeaders does the second time.
		setHeaders
			.mockImplementationOnce(() => {})
			.mockImplementationOnce(() => {
				throw new Error('"cache-control" header is already set');
			});
		expect([loaded(), loaded()]).toStrictEqual([ASK, ASK]);
	});

	it('a status() that throws counts as answered, and breaks no page', () => {
		bridge.status.mockImplementation(() => {
			throw new TypeError(MARKER);
		});

		expect(loaded()).toStrictEqual(DONT_ASK);

		// One line, by type and frames only, and no report: the reporter is what failed.
		expect(logged()).toHaveLength(1);
		expect(String(logged()[0])).toMatch(/^\[server\] the report answer was not read: TypeError\n/);
		expect(JSON.stringify(logged())).not.toContain(MARKER);
		expect(bridge.reportError).not.toHaveBeenCalled();
	});
});
