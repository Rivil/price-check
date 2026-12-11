// Test-only: a fake report server on 127.0.0.1, for proving what the app sends and that
// it sends nothing without consent (07-error-reporting c-1, c-10). Shared by vitest and
// the desktop e2e, so it is plain Node with erasable syntax and imports neither.
//
// It records at the socket: a connection when it is accepted, and each byte before the
// HTTP parser sees it. What the parser refuses, merges or never finishes still shows.
//
// To assert on a number of connections, zero included:
//   1. let the app finish: await the send, the check or the quit that could report;
//   2. await server.settled();
//   3. read server.connections.length.
// No sleep is needed. settled() cannot know about a connection the app has yet to open,
// so step 1 matters. To search for a marker, use connections[].raw, not requests.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';

const HOST = '127.0.0.1';
const PROJECT = '1';
const ENVELOPE_PATH = `/api/${PROJECT}/envelope/`;

/** Where redirect mode points. A client that follows it shows up in requests. */
export const REPORT_REDIRECT_PATH = '/redirected';

/**
 * What the server does once it has read a whole request: answer 200, 429 with
 * Retry-After, 500 or 302 to REPORT_REDIRECT_PATH; never answer (hang); or close the
 * connection unanswered (drop).
 */
export type ReportServerMode = 'ok' | '429' | '500' | 'redirect' | 'hang' | 'drop';

export interface RecordedReportConnection {
	/** Every byte received so far, unparsed. Empty for a connection that sent nothing. */
	readonly raw: Buffer;
}

export interface RecordedReportRequest {
	readonly method: string;
	/** The request target as sent, query included. */
	readonly path: string;
	/** As Node parses them: lower case, duplicates merged. */
	readonly headers: IncomingHttpHeaders;
	/** Names and values in turn, with their casing and duplicates. */
	readonly rawHeaders: string[];
	/** The body received so far, without any chunked framing. */
	readonly body: Buffer;
	/** Whether the whole body arrived. */
	readonly complete: boolean;
}

export interface ReportServer {
	/** The client address to give the app. Its key is made for this server. */
	readonly address: string;
	/** Every TCP connection accepted, in order, whatever it sent. */
	readonly connections: readonly RecordedReportConnection[];
	/** Every request whose headers arrived, in order. */
	readonly requests: readonly RecordedReportRequest[];
	/**
	 * The event of each request's envelope, in order. Throws if anything received is not
	 * a complete envelope with exactly one event, so a broken client cannot go unseen.
	 */
	events(): Record<string, unknown>[];
	/** Resolves once every connection made before the call is in connections. */
	settled(): Promise<void>;
	/** Changes what happens to requests that begin after the call. */
	setMode(mode: ReportServerMode): void;
	/** Settles, stops listening and destroys open connections. Safe to call again. */
	close(): Promise<void>;
}

type Connection = RecordedReportConnection & {
	/** Whether a request was read from it. */
	requested: boolean;
	/** Whether the HTTP parser refused some of its bytes. */
	refused: boolean;
};

/** Starts a fake report server on an ephemeral port. Always close() it. */
export async function startReportServer(
	options: { mode?: ReportServerMode } = {}
): Promise<ReportServer> {
	let mode = options.mode ?? 'ok';
	const connections: Connection[] = [];
	const requests: RecordedReportRequest[] = [];
	const bySocket = new Map<Socket, Connection>();
	const probes = new Map<Socket, () => void>();

	// Without a Host header Node would answer 400 and never emit the request.
	const server = createServer({ requireHostHeader: false }, (req, res) => {
		const requestMode = mode;
		const chunks: Buffer[] = [];
		let complete = false;
		bySocket.get(req.socket)!.requested = true;
		requests.push({
			method: req.method!,
			path: req.url!,
			headers: req.headers,
			rawHeaders: req.rawHeaders,
			get body() {
				return Buffer.concat(chunks);
			},
			get complete() {
				return complete;
			}
		});
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			complete = true;
			// The target itself always answers 200, or a client that follows would loop.
			respond(req.url === REPORT_REDIRECT_PATH ? 'ok' : requestMode, res);
		});
	});
	// Node would answer 408 to a half-sent request; here it stays open, as it was sent.
	server.headersTimeout = 0;
	server.requestTimeout = 0;

	server.on('connection', (socket) => {
		for (const [probe, accepted] of probes) {
			// The probe's connect() has run by now, so its port is known. If either port
			// were not, the connection is counted: too many fails a test, too few hides a leak.
			if (socket.remotePort !== undefined && socket.remotePort === probe.localPort) {
				probes.delete(probe);
				probe.destroy();
				socket.destroy();
				accepted();
				return;
			}
		}
		const chunks: Buffer[] = [];
		const connection: Connection = {
			get raw() {
				return Buffer.concat(chunks);
			},
			requested: false,
			refused: false
		};
		connections.push(connection);
		bySocket.set(socket, connection);
		socket.once('close', () => bySocket.delete(socket));
		// Node's parser reads straight from the handle until a data listener is added after
		// it has attached, which is the case here. Prepended, so the bytes are recorded
		// before they are parsed.
		socket.prependListener('data', (chunk: Buffer) => chunks.push(chunk));
	});

	server.on('clientError', (error: NodeJS.ErrnoException, stream) => {
		const socket = stream as Socket;
		// The error goes no further: the bytes are recorded, and events() reports the
		// connection. Anything but a parser error (HPE_) is the client going away, which a
		// client that gives up on a hang is meant to do.
		if (!error.code?.startsWith('HPE_')) {
			socket.destroy();
			return;
		}
		const connection = bySocket.get(socket);
		if (connection) connection.refused = true;
		if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
	});

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, HOST, () => {
			server.off('error', reject);
			resolve();
		});
	});
	const { port } = server.address() as AddressInfo;
	const key = randomBytes(16).toString('hex');

	/**
	 * Connects to the server itself. Connections are accepted in the order they were
	 * made, so once this one is, so are all the earlier ones. It is never recorded.
	 */
	function probe(): Promise<void> {
		return new Promise((resolve, reject) => {
			const socket = connect(port, HOST);
			probes.set(socket, resolve);
			socket.once('error', (error) => {
				probes.delete(socket);
				reject(error);
			});
		});
	}

	async function shutDown(): Promise<void> {
		try {
			// A connection still queued would be reset by close() without being counted.
			await probe();
		} finally {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				for (const socket of bySocket.keys()) socket.destroy();
			});
		}
	}
	let closing: Promise<void> | undefined;

	return {
		address: `http://${key}@${HOST}:${port}/${PROJECT}`,
		connections,
		requests,
		events() {
			connections.forEach(({ raw, requested, refused }, i) => {
				if (refused || (raw.length > 0 && !requested)) {
					throw new Error(
						`report server: connection ${i + 1} sent ${raw.length} bytes that are not a complete HTTP request`
					);
				}
			});
			return requests.map(eventOf);
		},
		// Once close() is done nothing more is accepted, so the count is final.
		settled: () => closing ?? probe(),
		setMode(next) {
			mode = next;
		},
		close: () => (closing ??= shutDown())
	};
}

function respond(mode: ReportServerMode, res: ServerResponse): void {
	// One request per connection: on a reused one a second report would not raise
	// connections, and "no new connection" would pass while it was sent.
	res.setHeader('connection', 'close');
	switch (mode) {
		case 'ok':
			res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
			return;
		case '429':
			res.writeHead(429, { 'retry-after': '60' }).end('too many requests');
			return;
		case '500':
			res.writeHead(500).end('server error');
			return;
		case 'redirect':
			res.writeHead(302, { location: REPORT_REDIRECT_PATH }).end();
			return;
		case 'drop':
			res.socket?.destroy();
			return;
		case 'hang':
			return;
	}
}

const NEWLINE = 0x0a;

/** The event in a request's envelope: header line, item header line, event JSON. */
function eventOf(request: RecordedReportRequest, index: number): Record<string, unknown> {
	const { method, path, body, complete } = request;
	const fail = (problem: string, cause?: unknown): never => {
		throw new Error(`report server: request ${index + 1} (${method} ${path}): ${problem}`, {
			cause
		});
	};
	if (method !== 'POST' || path !== ENVELOPE_PATH) fail(`not sent to POST ${ENVELOPE_PATH}`);
	if (!complete) fail('the body is incomplete');

	const object = (bytes: Buffer, name: string): Record<string, unknown> => {
		let value: unknown;
		try {
			// fatal and ignoreBOM: bytes JSON does not allow are refused, not repaired.
			value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
		} catch (error) {
			return fail(`the ${name} is not JSON`, error);
		}
		if (typeof value !== 'object' || value === null || Array.isArray(value)) {
			return fail(`the ${name} is not a JSON object`);
		}
		return value as Record<string, unknown>;
	};
	let at = 0;
	const headerLine = (name: string): Record<string, unknown> => {
		const end = body.indexOf(NEWLINE, at);
		if (end === -1) fail(`the ${name} is not ended by a newline`);
		const line = body.subarray(at, end);
		at = end + 1;
		return object(line, name);
	};

	headerLine('envelope header');
	const { type, length } = headerLine('item header');
	if (type !== 'event') fail('the item type is not "event"');
	if (typeof length !== 'number' || !Number.isInteger(length) || length < 0) {
		return fail('the item length is not a byte count');
	}
	const rest = body.subarray(at);
	if (length > rest.length) fail(`the item length is ${length} but ${rest.length} bytes follow`);
	const after = rest.subarray(length);
	// Sentry allows one newline after the last item.
	if (after.length > 0 && !(after.length === 1 && after[0] === NEWLINE)) {
		fail(`${after.length} bytes after the event`);
	}
	return object(rest.subarray(0, length), 'event');
}
