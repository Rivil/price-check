// Lets the user save the diagnostics a report would hold and pass them on themselves
// (07-error-reporting c-11, c-13). The text is main's, sent on as it is. The consent
// and whether this build has a report address are deliberately not asked: saving sends
// nothing. In the app, Electron asks where to save an attachment.
import { readReportBridge } from '#lib/server/report-bridge.ts';
import type { RequestHandler } from './$types';

const COMMON = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

export const GET: RequestHandler = () => {
	const bridge = readReportBridge();
	if (bridge === undefined) {
		return new Response('Not Found', {
			status: 404,
			headers: { ...COMMON, 'content-type': 'text/plain; charset=utf-8' }
		});
	}
	// Not caught: if this throws, the app has a fault, and handleError logs and reports
	// it without its message. The user gets Kit's 500, which doesn't quote it either.
	return new Response(bridge.diagnostics(), {
		headers: {
			...COMMON,
			'content-type': 'application/json',
			'content-disposition': 'attachment; filename="price-check-diagnostics.json"'
		}
	});
};
