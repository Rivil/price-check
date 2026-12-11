// Sends one error report to Sentry's envelope endpoint (07-error-reporting c-7, c-10,
// c-14, decision report_client). Written by hand, because Sentry's own SDK also sends
// sessions, crash dumps and console output.
//
// One call makes at most one request, and whatever goes wrong ends as 'dropped': no
// retry, no queue, nothing thrown and nothing logged (decision no_offline_queue).
// Consent and limits are not checked here. reporter.ts does that and is the only caller.
//
// Format: https://develop.sentry.dev/sdk/data-model/envelopes/
// Runs in the Electron main bundle (no $app/* imports, no electron import) and, in its
// spec, under Node type stripping: erasable syntax only.
import type { ReportAddress } from './report-address.ts';
import type { ReportEvent } from './report-event.ts';

/** The same name as the event's sdk.name. */
const CLIENT_NAME = 'price-check.node';

// The forms report-event.ts accepts for `release`. Any other suffix could hold a name
// (1.2.3-jane), and a comma would add a field to the auth header.
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-rc\.\d{1,3})?$/;

export type ReportClientOptions = {
	/** app.getVersion(). */
	appVersion: string;
	/** How long one send may take, from connecting to the answer's status. */
	timeoutMs?: number;
	/** For tests. */
	fetch?: typeof globalThis.fetch;
};

export type ReportClient = {
	/**
	 * Sends the event once. 'sent' means the server answered 2xx; anything else is
	 * 'dropped', at once when `signal` aborts. Never rejects.
	 */
	send(event: ReportEvent, signal: AbortSignal): Promise<'sent' | 'dropped'>;
};

export function createReportClient(
	address: ReportAddress,
	{ appVersion, timeoutMs = 10_000, fetch = globalThis.fetch }: ReportClientOptions
): ReportClient {
	const client = VERSION.test(appVersion) ? `${CLIENT_NAME}/${appVersion}` : CLIENT_NAME;

	return {
		async send(event, signal) {
			if (signal.aborted) return 'dropped';

			// Not AbortSignal.any(): the reporter keeps one signal for the life of the app,
			// and any() would leave an entry on it for every report.
			const controller = new AbortController();
			const abort = () => controller.abort();
			signal.addEventListener('abort', abort);
			// unref: a report under way must not hold up a quit.
			const timer = setTimeout(abort, timeoutMs).unref();
			try {
				const body = envelope(event);
				if (body === null) return 'dropped';
				// The DOM's RequestInit, which is the one in scope, has no duplex.
				const init: RequestInit & { duplex: 'half' } = {
					method: 'POST',
					// Every header Node would otherwise fill in, so that a later Node can't put
					// more in them. It also adds host and sec-fetch-mode, which can't be set.
					headers: {
						'content-type': 'application/x-sentry-envelope',
						'content-length': String(body.length),
						'x-sentry-auth': `Sentry sentry_version=7, sentry_client=${client}, sentry_key=${address.key}`,
						'user-agent': client,
						accept: '*/*',
						'accept-language': '*',
						'accept-encoding': 'identity',
						connection: 'close'
					},
					// A stream, because fetch repeats a request that is answered 421 when it has
					// the body's bytes to send again. fetch requires duplex with it.
					body: new Blob([body]).stream(),
					duplex: 'half',
					redirect: 'manual',
					credentials: 'omit',
					signal: controller.signal
				};
				const response = await fetch(address.endpoint, init);
				// Unread: only the status counts. This closes the connection. It can only fail
				// if the connection has failed already, which changes nothing.
				response.body?.cancel().catch(() => {});
				return response.ok ? 'sent' : 'dropped';
			} catch {
				// No network, a timeout, an abort, or an event or address that is no good. The
				// answer is the same for all of them. The error is not logged, because it can
				// quote the address or the event, and not reported, or it would cause another.
				return 'dropped';
			} finally {
				clearTimeout(timer);
				signal.removeEventListener('abort', abort);
			}
		}
	};
}

/**
 * The request body: envelope header, item header and event, a line each. JSON has no line
 * breaks of its own. Null for an event without an id, which the envelope header needs.
 */
function envelope(event: ReportEvent): Uint8Array<ArrayBuffer> | null {
	if (event.event_id === undefined) return null;
	const payload = JSON.stringify(event);
	const header = { event_id: event.event_id, sent_at: new Date().toISOString() };
	// byteLength also throws when stringify gave undefined, so that is never sent as text.
	const item = { type: 'event', length: Buffer.byteLength(payload) };
	return new TextEncoder().encode(`${JSON.stringify(header)}\n${JSON.stringify(item)}\n${payload}`);
}
