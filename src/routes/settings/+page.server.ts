// The answer about error reports (07-error-reporting c-3, c-13), read from and given to
// main through the bridge. The consent card posts to the action here too, and takes
// anything but a success as a failure.
import { fail } from '@sveltejs/kit';
import { REPORT_SETTINGS } from '#lib/report-copy.ts';
import { formatError } from '#lib/server/error-log.ts';
import { readReportBridge } from '#lib/server/report-bridge.ts';
import type { Actions, PageServerLoad } from './$types';

/** The one answer in the form, or null for anything but exactly yes or no. */
function answerOf(data: FormData): 'yes' | 'no' | null {
	const [answer, ...more] = data.getAll('answer');
	return more.length === 0 && (answer === 'yes' || answer === 'no') ? answer : null;
}

const saveFailed = (status: 400 | 500) => fail(status, { message: REPORT_SETTINGS.saveFailed });

export const load: PageServerLoad = () => {
	const bridge = readReportBridge();
	if (bridge === undefined) {
		return { available: false, answer: 'unset' as const, diagnostics: false };
	}
	const { available, answer } = bridge.status();
	// The diagnostics can be saved whatever the answer, and without a report address.
	return { available, answer, diagnostics: true };
};

export const actions: Actions = {
	reports: async ({ request }) => {
		const data = await request.formData();
		const bridge = readReportBridge();
		// Read after the body, so that `before` is the answer this one sets out to change.
		const before = bridge?.status();
		if (bridge === undefined || !before?.available) {
			return fail(404, { message: REPORT_SETTINGS.unavailable });
		}
		const answer = answerOf(data);
		if (answer === null) return saveFailed(400);

		try {
			if (await bridge.setAnswer(answer)) return { saved: true };
			// Also false for a "yes" that a later "no" overtook. That is no error: the page
			// shows the "no". If the answer was "no" all along, the save itself failed. So it
			// did for a "no", which counts at once and changes the answer by itself.
			const overtaken =
				answer === 'yes' && before.answer !== 'no' && bridge.status().answer === 'no';
			return overtaken ? { saved: false } : saveFailed(500);
		} catch (error) {
			// Logged without its message, and not reported: the user may just have said no.
			console.error(`[server] the report answer was not saved: ${formatError(error)}`);
			return saveFailed(500);
		}
	}
};
