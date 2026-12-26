// Whether to ask about error reports (07-error-reporting c-2, c-13). This runs for every
// page and error page, so it reads the bridge and nothing else: no database, no waiting,
// and no way to fail. An error here would leave the user with Kit's bare fallback page.
import { formatError } from '#lib/server/error-log.ts';
import { readReportBridge } from '#lib/server/report-bridge.ts';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = ({ setHeaders }) => {
	const askForReports = unanswered();
	if (askForReports) {
		try {
			// Without it, going back can show the stored page, and ask again after the answer.
			setHeaders({ 'cache-control': 'no-store' });
		} catch {
			// Dropped on purpose: it is already set. When a page fails to render, Kit runs this
			// load a second time in the same request, for the error page.
		}
	}
	return { askForReports };
};

function unanswered(): boolean {
	try {
		const status = readReportBridge()?.status();
		return status?.available === true && status.answer === 'unset';
	} catch (error) {
		// Logged without its message, and not reported: what failed is the reporter itself.
		console.error(`[server] the report answer was not read: ${formatError(error)}`);
		return false;
	}
}
