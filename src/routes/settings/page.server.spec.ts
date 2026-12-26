import { isActionFailure } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { REPORT_SETTINGS } from '#lib/report-copy.ts';
import {
	publishReportBridge,
	type ReportBridge,
	type ReportStatus
} from '#lib/server/report-bridge.ts';
import { actions, load } from './+page.server.ts';

const REPORTS_KEY = Symbol.for('price-check.reports');
const MARKER = 'planted-marker';

const bridge = {
	status: vi.fn<ReportBridge['status']>(),
	setAnswer: vi.fn<ReportBridge['setAnswer']>(),
	reportError: vi.fn<ReportBridge['reportError']>(),
	checkSettled: vi.fn<ReportBridge['checkSettled']>(),
	diagnostics: vi.fn<ReportBridge['diagnostics']>()
};
let logs: MockInstance[] = [];

/** What the bridge says now; a fake setAnswer changes it as the real one would. */
let current: ReportStatus;

const unpublish = () => {
	delete (globalThis as { [REPORTS_KEY]?: unknown })[REPORTS_KEY];
};

beforeEach(() => {
	current = { available: true, answer: 'unset' };
	for (const method of Object.values(bridge)) method.mockReset();
	bridge.status.mockImplementation(() => ({ ...current }));
	bridge.setAnswer.mockImplementation(async (answer) => {
		current.answer = answer;
		return true;
	});
	publishReportBridge(bridge);
	logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
		vi.spyOn(console, level).mockImplementation(() => {})
	);
});

afterEach(() => {
	unpublish();
	vi.restoreAllMocks();
});

const logged = () => JSON.stringify(logs.map((log) => log.mock.calls));

const loaded = () => load({} as Parameters<typeof load>[0]);

/** The action's result; a failure as plain {status, data}, so extra keys show too. */
async function post(body: BodyInit) {
	const request = new Request('http://127.0.0.1:4321/settings?/reports', { method: 'POST', body });
	const result = await actions.reports({ request } as Parameters<typeof actions.reports>[0]);
	return isActionFailure(result) ? { status: result.status, data: result.data } : result;
}
const answer = (value: string) => post(new URLSearchParams({ answer: value }));

const refused = (status: number) => ({ status, data: { message: REPORT_SETTINGS.saveFailed } });
const NOT_AVAILABLE = { status: 404, data: { message: REPORT_SETTINGS.unavailable } };

describe('settings load', () => {
	it.each([
		{ available: true, answer: 'unset' },
		{ available: true, answer: 'yes' },
		{ available: true, answer: 'no' },
		{ available: false, answer: 'unset' },
		{ available: false, answer: 'yes' }
	] as const)('passes on the status: %o', (status) => {
		current = { ...status };
		expect(loaded()).toStrictEqual({ ...status, diagnostics: true });
	});

	it('passes on nothing else a status might carry', () => {
		bridge.status.mockReturnValue({ ...current, extra: MARKER } as ReportStatus);
		expect(loaded()).toStrictEqual({ available: true, answer: 'unset', diagnostics: true });
	});

	it('without a bridge: nothing available, nothing to save', () => {
		unpublish();
		expect(loaded()).toStrictEqual({ available: false, answer: 'unset', diagnostics: false });
	});

	it('never builds the diagnostics or changes the answer', () => {
		void loaded();
		expect(bridge.diagnostics).not.toHaveBeenCalled();
		expect(bridge.setAnswer).not.toHaveBeenCalled();
	});
});

describe('settings reports action', () => {
	it.each(['yes', 'no'] as const)('saves %s once', async (value) => {
		await expect(answer(value)).resolves.toStrictEqual({ saved: true });
		expect(bridge.setAnswer.mock.calls).toStrictEqual([[value]]);
	});

	it('waits for the save', async () => {
		const held = Promise.withResolvers<boolean>();
		bridge.setAnswer.mockReturnValue(held.promise);
		let settled = false;
		const result = answer('no').finally(() => (settled = true));
		await vi.waitFor(() => expect(bridge.setAnswer).toHaveBeenCalled());
		await new Promise((done) => setTimeout(done));
		expect(settled).toBe(false);
		held.resolve(true);
		await expect(result).resolves.toStrictEqual({ saved: true });
	});

	const file = new FormData();
	file.set('answer', new File(['yes'], MARKER));
	const invalid: [string, BodyInit][] = [
		['empty', new URLSearchParams({ answer: '' })],
		['upper case', new URLSearchParams({ answer: 'YES' })],
		['padded', new URLSearchParams({ answer: ' yes' })],
		['another word', new URLSearchParams({ answer: 'maybe' })],
		['missing', new URLSearchParams({ other: 'yes' })],
		['given twice', new URLSearchParams('answer=no&answer=yes')],
		['the same twice', new URLSearchParams('answer=yes&answer=yes')],
		['a file', file],
		['private text', new URLSearchParams({ answer: MARKER })]
	];
	it.each(invalid)('refuses an answer that is %s', async (_, body) => {
		const result = await post(body);

		expect(result).toStrictEqual(refused(400));
		expect(bridge.setAnswer).not.toHaveBeenCalled();
		expect(JSON.stringify(result)).not.toContain(MARKER);
		expect(logged()).not.toContain(MARKER);
	});

	it('a body that cannot be read changes nothing', async () => {
		// What adapter-node does with one over its limit: the stream fails.
		const tooLarge = new Error('Content-length exceeds the limit');
		const request = { formData: () => Promise.reject(tooLarge) } as unknown as Request;

		await expect(
			(async () => actions.reports({ request } as Parameters<typeof actions.reports>[0]))()
		).rejects.toBe(tooLarge);
		expect(bridge.setAnswer).not.toHaveBeenCalled();
	});

	describe('when setAnswer gives false', () => {
		/** Gives false, with the answer changed to `after` while it ran. */
		const failing = (before: ReportStatus['answer'], after: ReportStatus['answer']) => {
			current.answer = before;
			bridge.setAnswer.mockImplementation(async () => {
				await Promise.resolve();
				current.answer = after;
				return false;
			});
		};

		it.each([
			['yes', 'unset', 'unset'],
			['yes', 'yes', 'yes'],
			// Already "no" before: nothing overtook it, the save failed.
			['yes', 'no', 'no'],
			// A "no" counts at once, stored or not, so the change is its own.
			['no', 'yes', 'no'],
			['no', 'unset', 'no'],
			['no', 'no', 'no']
		] as const)('%s, from %s to %s, is a failed save', async (value, before, after) => {
			failing(before, after);
			await expect(answer(value)).resolves.toStrictEqual(refused(500));
		});

		it.each(['unset', 'yes'] as const)(
			'a yes overtaken by a no, from %s, is no error and not a save',
			async (before) => {
				failing(before, 'no');
				await expect(answer('yes')).resolves.toStrictEqual({ saved: false });
			}
		);

		it('compares with the answer from when the post was read, not from when it came', async () => {
			// A "no" that lands while the body is still coming is older than this "yes".
			current.answer = 'yes';
			const request = {
				formData: async () => {
					current.answer = 'no';
					const data = new FormData();
					data.set('answer', 'yes');
					return data;
				}
			} as unknown as Request;
			bridge.setAnswer.mockResolvedValue(false);

			const result = await actions.reports({ request } as Parameters<typeof actions.reports>[0]);
			expect(result).toMatchObject(refused(500));
		});
	});

	it.each([
		[
			'throws',
			() => {
				throw new Error(MARKER);
			}
		],
		['rejects', () => Promise.reject(new Error(MARKER))]
	])('a setAnswer that %s is a failed save', async (_, fail) => {
		bridge.setAnswer.mockImplementation(fail);

		const result = await answer('no');

		expect(result).toStrictEqual(refused(500));
		// Logged by type and frames only, and not reported: the user may just have refused.
		expect(logged()).toContain('[server] the report answer was not saved: Error');
		expect(logged()).not.toContain(MARKER);
		expect(bridge.reportError).not.toHaveBeenCalled();
	});

	it.each(['yes', 'no'])('without a bridge, %s is refused as not available', async (value) => {
		unpublish();
		await expect(answer(value)).resolves.toStrictEqual(NOT_AVAILABLE);
	});

	it.each(['yes', 'no'])('without a report address, %s is refused too', async (value) => {
		current = { available: false, answer: 'unset' };
		await expect(answer(value)).resolves.toStrictEqual(NOT_AVAILABLE);
		expect(bridge.setAnswer).not.toHaveBeenCalled();
	});
});
