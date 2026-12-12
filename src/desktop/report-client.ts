// Sends one error report to Sentry's envelope endpoint (07-error-reporting c-7, c-10,
// c-14, decision report_client). Written by hand, because Sentry's own SDK also sends
// sessions, crash dumps and console output.
//
// One call opens at most one connection, closed when the call ends, and whatever goes
// wrong ends as 'dropped': no retry, no queue, nothing thrown and nothing logged (decision
// no_offline_queue). It doesn't use fetch: Node's opens another, empty connection after an
// abort or a timeout, and the server would see the IP address again after a "no".
//
// Consent and limits are not checked here. reporter.ts does that and is the only caller.
//
// Format: https://develop.sentry.dev/sdk/data-model/envelopes/
// Runs in the Electron main bundle (no $app/* imports, no electron import) and, in its
// spec, under Node type stripping: erasable syntax only.
import http from 'node:http';
import https from 'node:https';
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
};

type Result = 'sent' | 'dropped';

export type ReportClient = {
	/**
	 * Sends the event once. 'sent' means the server answered 2xx; anything else is
	 * 'dropped', at once when `signal` aborts. Never rejects.
	 */
	send(event: ReportEvent, signal: AbortSignal): Promise<Result>;
};

export function createReportClient(
	address: ReportAddress,
	{ appVersion, timeoutMs = 10_000 }: ReportClientOptions
): ReportClient {
	const client = VERSION.test(appVersion) ? `${CLIENT_NAME}/${appVersion}` : CLIENT_NAME;

	return {
		async send(event, signal) {
			try {
				const body = envelope(event);
				// After the event has been read, the last thing that runs code of others.
				if (body === null || signal.aborted) return 'dropped';
				const headers = {
					'content-type': 'application/x-sentry-envelope',
					'content-length': String(body.length),
					'x-sentry-auth': `Sentry sentry_version=7, sentry_client=${client}, sentry_key=${address.key}`,
					'user-agent': client,
					accept: '*/*',
					'accept-language': '*',
					'accept-encoding': 'identity',
					connection: 'close'
				};
				return await post(new URL(address.endpoint), headers, body, signal, timeoutMs);
			} catch {
				// An event or address that is no good. The error is not logged, because it can
				// quote either, and not reported, or it would cause another.
				return 'dropped';
			}
		}
	};
}

/**
 * Posts the body over a connection of its own. Settles at the answer's status, or as
 * 'dropped' at once on an abort, a timeout or any failure, and closes the connection.
 * Rejects only for a URL or header that can't be used, before connecting.
 */
function post(
	url: URL,
	headers: http.OutgoingHttpHeaders,
	body: Uint8Array,
	signal: AbortSignal,
	timeoutMs: number
): Promise<Result> {
	return new Promise((resolve) => {
		// Node would send these on in a header of their own.
		if (url.username || url.password) throw new Error('credentials in the endpoint');

		const { Agent, request: start } = url.protocol === 'https:' ? https : http;
		// What agent: false would make, but within reach: for a moment after the call only the
		// agent has the socket, and request.destroy() would let it connect first.
		// autoSelectFamily would open a connection per address of a host that has several.
		const agent = new Agent({ keepAlive: false, autoSelectFamily: false });
		const request = start(url, { method: 'POST', headers, agent });

		const end = (result: Result) => {
			clearTimeout(timer);
			signal.removeEventListener('abort', drop);
			agent.destroy();
			resolve(result);
		};
		const drop = () => end('dropped');

		signal.addEventListener('abort', drop);
		// unref: neither the timer nor a connection waiting for its answer keeps a Node process
		// alive. A name lookup, a connect or an unfinished write still can. A quit waits for
		// none of them, because it ends in app.exit(0) (lifecycle.ts).
		const timer = setTimeout(drop, timeoutMs).unref();
		request.on('socket', (socket) => socket.unref());
		// Stays on after the end, because closing the connection is an error to the request.
		request.on('error', drop);
		// Only the status counts. The rest of the answer is not read.
		request.on('response', ({ statusCode = 0 }) =>
			end(statusCode >= 200 && statusCode < 300 ? 'sent' : 'dropped')
		);
		request.end(body);
	});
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
