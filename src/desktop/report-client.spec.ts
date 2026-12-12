// What the report client sends, down to the header names, and that everything which goes
// wrong ends quietly as 'dropped' after at most one connection (07-error-reporting c-3,
// c-7, c-10, c-14). Every server here is on loopback. The shared fake report server does
// most of it; a bare one stands in where that has no mode: other statuses, TLS, and an
// answer, a handshake or a body that stops halfway.
import { spawn } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import dns from 'node:dns';
import { getEventListeners, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer, type RequestListener } from 'node:http';
import {
	createServer as createTcpServer,
	type AddressInfo,
	type Server,
	type Socket
} from 'node:net';
import tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseReportAddress, type ReportAddress } from './report-address.ts';
import { createReportClient, type ReportClientOptions } from './report-client.ts';
import type { ReportEvent } from './report-event.ts';
import {
	REPORT_REDIRECT_PATH,
	startReportServer,
	type ReportServer,
	type ReportServerMode
} from './testing/report-server.ts';

const VERSION = '1.2.3';
const EVENT_ID = '0123456789abcdef0123456789abcdef';
const KEY = 'fedcba9876543210fedcba9876543210';

const EVENT: ReportEvent = {
	event_id: EVENT_ID,
	timestamp: '2026-01-02T03:04:05.678Z',
	platform: 'node',
	level: 'error',
	release: `price-check@${VERSION}`,
	fingerprint: ['error', 'main', 'TypeError'],
	tags: { source: 'main', os: 'linux', arch: 'x64' },
	sdk: { name: 'price-check.node', settings: { infer_ip: 'never' } },
	exception: { values: [{ type: 'TypeError' }] }
};

const closers: (() => Promise<void>)[] = [];

async function start(mode?: ReportServerMode): Promise<ReportServer> {
	const server = await startReportServer({ mode });
	closers.push(() => server.close());
	return server;
}

// Whatever a test does to a send, no error of it may end up here.
const unhandled = vi.fn();

beforeEach(() => {
	unhandled.mockClear();
	process.on('uncaughtException', unhandled);
	process.on('unhandledRejection', unhandled);
});

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await Promise.all(closers.splice(0).map((close) => close()));
	process.off('uncaughtException', unhandled);
	process.off('unhandledRejection', unhandled);
	expect(unhandled.mock.calls).toEqual([]);
});

const addressOf = (server: ReportServer) => parseReportAddress(server.address)!;

const clientOf = (address: ReportAddress, options: Partial<ReportClientOptions> = {}) =>
	createReportClient(address, { appVersion: VERSION, ...options });

const neverAborted = () => new AbortController().signal;

/** Listens on loopback and returns an address there, for what the fake server can't do. */
async function listen(server: Server, protocol = 'http'): Promise<ReportAddress> {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	closers.push(() => new Promise((resolve) => server.close(() => resolve())));
	const { port } = server.address() as AddressInfo;
	return { endpoint: `${protocol}://127.0.0.1:${port}/api/1/envelope/`, key: KEY };
}

async function answering(listener: RequestListener) {
	const paths: string[] = [];
	const server = createHttpServer((req, res) => {
		paths.push(req.url!);
		req.resume().once('end', () => listener(req, res));
	});
	const address = await listen(server);
	return { address, paths, server };
}

/** Counts the connections to a bare server and leaves the rest to `onConnection`. */
async function accepting(onConnection: (socket: Socket) => void, protocol?: string) {
	const sockets: Socket[] = [];
	const server = createTcpServer((socket) => {
		sockets.push(socket);
		// The client going away, which is what these tests are about.
		socket.on('error', () => {});
		onConnection(socket);
	});
	const address = await listen(server, protocol);
	closers.push(async () => sockets.forEach((socket) => socket.destroy()));
	return { address, sockets };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The address under a made-up host name, for lookUp() to resolve. */
const named = ({ endpoint, key }: ReportAddress): ReportAddress => ({
	endpoint: endpoint.replace('127.0.0.1', 'reports.test'),
	key
});

/** Resolves every host name to these addresses, once `ready`. */
function lookUp(addresses: string[], ready = Promise.resolve()) {
	const found = addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
	const fake = (
		_: string,
		{ all }: { all?: boolean },
		callback: (error: null, ...answer: unknown[]) => void
	) => {
		// Not awaited: the answer goes to the callback, and `ready` never rejects.
		void ready.then(() =>
			all ? callback(null, found) : callback(null, found[0].address, found[0].family)
		);
	};
	return vi.spyOn(dns, 'lookup').mockImplementation(fake as unknown as typeof dns.lookup);
}

// Far more than socket buffers hold, so it can't leave in one go.
const BIG: ReportEvent = { ...EVENT, fingerprint: ['x'.repeat(30_000_000)] };

/** What the promise settles with before the event loop turns, so without any waiting. */
const atOnce = (promise: Promise<unknown>) =>
	Promise.race([promise, new Promise((resolve) => setImmediate(resolve, 'still pending'))]);

/** Headers by lower-case name, refusing duplicates, which Node would merge. */
function headersOf(server: ReportServer): Record<string, string> {
	const { rawHeaders } = server.requests[0];
	const headers: Record<string, string> = {};
	for (let i = 0; i < rawHeaders.length; i += 2) {
		const name = rawHeaders[i].toLowerCase();
		expect(headers, 'sent twice').not.toHaveProperty([name]);
		headers[name] = rawHeaders[i + 1];
	}
	return headers;
}

describe('what is sent', () => {
	it('is one request with the event, unchanged', async () => {
		const server = await start();
		await expect(clientOf(addressOf(server)).send(EVENT, neverAborted())).resolves.toBe('sent');
		await server.settled();
		expect(server.connections).toHaveLength(1);
		expect(server.events()).toEqual([EVENT]);
	});

	it('measures the event in UTF-8 bytes', async () => {
		const server = await start();
		const event: ReportEvent = {
			...EVENT,
			// Two, three and four bytes a character, a line break, and half a surrogate pair.
			tags: { ...EVENT.tags, shop: 'é€\u{1f6d2}\r\n \ud800' }
		};
		await clientOf(addressOf(server)).send(event, neverAborted());

		const [, item, payload] = server.requests[0].body.toString('utf8').split('\n');
		const { length } = JSON.parse(item);
		expect(length).toBe(Buffer.byteLength(JSON.stringify(event)));
		expect(length).toBe(Buffer.byteLength(payload));
		expect(length).toBeGreaterThan(payload.length);
		expect(server.events()).toEqual([event]);
	});

	it('envelope headers are allowlisted', async () => {
		const server = await start();
		vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-04T05:06:07.089Z') });
		await clientOf(addressOf(server)).send(EVENT, neverAborted());

		const lines = server.requests[0].body.toString('utf8').split('\n');
		expect(lines).toHaveLength(3);
		expect(JSON.parse(lines[0])).toStrictEqual({
			event_id: EVENT_ID,
			sent_at: '2026-03-04T05:06:07.089Z'
		});
		expect(JSON.parse(lines[1])).toStrictEqual({
			type: 'event',
			length: Buffer.byteLength(lines[2])
		});
		expect(lines[2]).toBe(JSON.stringify(EVENT));
	});

	it('has these headers and no others', async () => {
		const server = await start();
		const address = addressOf(server);
		await clientOf(address).send(EVENT, neverAborted());

		// No Cookie, Referer or Origin, and nothing about the machine, its language or its
		// user. host is the report server.
		expect(headersOf(server)).toStrictEqual({
			host: new URL(address.endpoint).host,
			connection: 'close',
			'content-type': 'application/x-sentry-envelope',
			'content-length': String(server.requests[0].body.length),
			'x-sentry-auth': `Sentry sentry_version=7, sentry_client=price-check.node/${VERSION}, sentry_key=${address.key}`,
			'user-agent': `price-check.node/${VERSION}`,
			accept: '*/*',
			'accept-language': '*',
			'accept-encoding': 'identity'
		});
	});

	it.each([
		['1.2.3-rc.4', 'price-check.node/1.2.3-rc.4'],
		['1.2.3-jane', 'price-check.node'],
		['1.2.3, sentry_key=x', 'price-check.node'],
		['', 'price-check.node']
	])('names the version %j as %j', async (appVersion, name) => {
		const server = await start();
		const result = await clientOf(addressOf(server), { appVersion }).send(EVENT, neverAborted());
		expect(result).toBe('sent');
		expect(headersOf(server)['user-agent']).toBe(name);
		expect(headersOf(server)['x-sentry-auth']).toContain(` sentry_client=${name}, `);
	});

	it('has the key in the X-Sentry-Auth header only', async () => {
		const server = await start();
		const address = addressOf(server);
		await clientOf(address).send(EVENT, neverAborted());

		const { path, body } = server.requests[0];
		expect(path).toBe('/api/1/envelope/');
		expect(body.includes(address.key)).toBe(false);
		const lines = server.connections[0].raw.toString('latin1').split('\r\n');
		expect(lines.filter((line) => line.includes(address.key))).toEqual([
			expect.stringMatching(/^x-sentry-auth: /i)
		]);
	});
});

describe('dropped without a retry', () => {
	it.each<ReportServerMode>(['429', '500', 'drop', 'redirect'])('%s', async (mode) => {
		const server = await start(mode);
		const client = clientOf(addressOf(server));
		await expect(client.send(EVENT, neverAborted())).resolves.toBe('dropped');
		await server.settled();
		expect(server.connections).toHaveLength(1);
		expect(server.requests.map(({ path }) => path)).toEqual(['/api/1/envelope/']);
		// The request was a good one, so it is the answer that made it 'dropped'.
		expect(server.events()).toEqual([EVENT]);
	});

	it('never requests the redirect target', async () => {
		const server = await start('redirect');
		await clientOf(addressOf(server)).send(EVENT, neverAborted());
		await server.settled();
		expect(server.requests).toHaveLength(1);
		expect(server.requests.map(({ path }) => path)).not.toContain(REPORT_REDIRECT_PATH);
	});

	it('a hang past the timeout', async () => {
		const server = await start('hang');
		const client = clientOf(addressOf(server), { timeoutMs: 200 });
		await expect(client.send(EVENT, neverAborted())).resolves.toBe('dropped');
		await server.settled();
		expect(server.connections).toHaveLength(1);
		expect(server.requests).toHaveLength(1);
	});

	it('a refused port', async () => {
		// A port that was just in use by this test is free once its server is closed.
		const server = await startReportServer();
		const address = addressOf(server);
		await server.close();

		const causes: unknown[] = [];
		const watch = (message: unknown) =>
			(message as { socket: Socket }).socket.once('error', (error: NodeJS.ErrnoException) =>
				causes.push(error.code)
			);
		subscribe('net.client.socket', watch);
		try {
			await expect(clientOf(address).send(EVENT, neverAborted())).resolves.toBe('dropped');
		} finally {
			unsubscribe('net.client.socket', watch);
		}
		// Once, and refused rather than timed out.
		expect(causes).toEqual(['ECONNREFUSED']);
	});

	// Among them each status that some client answers with a second request.
	it.each([300, 301, 303, 304, 307, 308, 400, 401, 403, 404, 407, 408, 413, 421, 502, 503])(
		'status %i',
		async (status) => {
			const { address, paths } = await answering((_, res) => {
				res.writeHead(status, {
					connection: 'close',
					location: '/elsewhere',
					'retry-after': '0',
					'www-authenticate': 'Basic',
					'proxy-authenticate': 'Basic'
				});
				res.end();
			});
			await expect(clientOf(address).send(EVENT, neverAborted())).resolves.toBe('dropped');
			expect(paths).toEqual(['/api/1/envelope/']);
		}
	);

	it.each([200, 202, 204])('but status %i is sent', async (status) => {
		const { address, paths } = await answering((_, res) => res.writeHead(status).end());
		await expect(clientOf(address).send(EVENT, neverAborted())).resolves.toBe('sent');
		expect(paths).toHaveLength(1);
	});
});

describe('the answer', () => {
	it.each([
		[200, 'sent'],
		[500, 'dropped']
	])('is not read: status %i with a body that never ends', async (status, result) => {
		const { address, server } = await answering((_, res) => {
			res.writeHead(status);
			res.write('x');
		});
		const closed = new Promise<void>((resolve) =>
			server.once('connection', (socket) => socket.once('close', () => resolve()))
		);
		await expect(clientOf(address).send(EVENT, neverAborted())).resolves.toBe(result);
		// Left open, it would hold a socket for as long as the server likes.
		await closed;
	});
});

describe('one connection only', () => {
	const STAGES = [
		'the lookup',
		'the TLS handshake',
		'the body',
		'the wait for an answer',
		'the answer'
	] as const;

	/**
	 * A server, and an event for it, with which a send gets as far as `stage` and no
	 * further. `release` then lets the lookup finish.
	 */
	async function holdAt(stage: (typeof STAGES)[number]) {
		let arrive!: () => void;
		const reached = new Promise<void>((resolve) => (arrive = resolve));
		let release!: () => void;
		const released = new Promise<void>((resolve) => (release = resolve));
		let raw = '';
		const { address, sockets } = await accepting(
			(socket) => {
				// Unread, the client's hello gets no answer.
				if (stage === 'the TLS handshake') return arrive();
				socket.on('data', (chunk) => {
					raw += chunk.toString('latin1');
					if (stage === 'the body') {
						if (raw.includes('\r\n\r\n')) {
							socket.pause();
							arrive();
						}
					} else if (raw.endsWith(JSON.stringify(EVENT))) {
						if (stage === 'the answer') socket.write('HTTP/1.1 200 OK\r\nx-cut: of');
						arrive();
					}
				});
			},
			stage === 'the TLS handshake' ? 'https' : 'http'
		);
		const event = stage === 'the body' ? BIG : EVENT;
		if (stage !== 'the lookup') return { address, event, sockets, reached, release };
		const lookup = lookUp(['127.0.0.1'], released);
		const asked = vi.waitFor(() => expect(lookup).toHaveBeenCalled());
		return { address: named(address), event, sockets, reached: asked, release };
	}

	// One that ended during the lookup must not connect once that is done.
	const expected = STAGES.map((stage) => [stage, 'dropped', stage === 'the lookup' ? 0 : 1]);

	it('after an abort', async () => {
		const ends = STAGES.map(async (stage) => {
			const { address, event, sockets, reached, release } = await holdAt(stage);
			const controller = new AbortController();
			const sending = clientOf(address).send(event, controller.signal);
			await reached;
			// For what the server sent to get to the client.
			await wait(50);
			controller.abort();
			const result = await sending;
			release();
			await wait(1_000);
			return [stage, result, sockets.length];
		});
		expect(await Promise.all(ends)).toEqual(expected);
	});

	it('after a timeout', async () => {
		const ends = STAGES.map(async (stage) => {
			const { address, event, sockets, reached, release } = await holdAt(stage);
			const sending = clientOf(address, { timeoutMs: 1_000 }).send(event, neverAborted());
			const first = await Promise.race([reached.then(() => 'reached'), sending]);
			expect(first, stage).toBe('reached');
			const result = await sending;
			release();
			await wait(1_000);
			return [stage, result, sockets.length];
		});
		expect(await Promise.all(ends)).toEqual(expected);
	});

	// Many at once, because whether a connection slips out is a matter of timing.
	it.each(['http', 'https'])('after an abort around the connect, over %s', async (protocol) => {
		// They only accept. What the client sends is of no interest here.
		const servers = await Promise.all(
			Array.from({ length: 40 }, () => accepting(() => {}, protocol))
		);
		const ends = servers.map(async ({ address, sockets }, i) => {
			const controller = new AbortController();
			const sending = clientOf(address).send(EVENT, controller.signal);
			const before = i % 2 === 0;
			// The others are connecting by then, so the server may or may not see them.
			if (!before) await new Promise<void>((resolve) => process.nextTick(resolve));
			controller.abort();
			const result = await sending;
			await wait(1_000);
			return { before, result, connections: sockets.length };
		});
		for (const { before, result, connections } of await Promise.all(ends)) {
			expect(result).toBe('dropped');
			expect(connections).toBeLessThanOrEqual(before ? 0 : 1);
		}
	});

	const status = (line: string, headers = '') =>
		`HTTP/1.1 ${line}\r\nlocation: /elsewhere\r\nretry-after: 0\r\n${headers}\r\n`;
	const ANSWERS: [string, 'sent' | 'dropped'][] = [
		[status('200 OK', 'content-length: 0\r\n'), 'sent'],
		[status('204 No Content'), 'sent'],
		[status('103 Early Hints') + status('200 OK'), 'sent'],
		// Keeping the connection open is the server's offer, not to be taken up.
		[status('200 OK', 'connection: keep-alive\r\ncontent-length: 0\r\n'), 'sent'],
		...[
			'101 Switching Protocols',
			'301 Moved Permanently',
			'302 Found',
			'303 See Other',
			'307 Temporary Redirect',
			'308 Permanent Redirect',
			'401 Unauthorized',
			'407 Proxy Authentication Required',
			'408 Request Timeout',
			'421 Misdirected Request',
			'429 Too Many Requests',
			'500 Internal Server Error',
			'502 Bad Gateway',
			'503 Service Unavailable'
		].map((line): [string, 'dropped'] => [status(line, 'content-length: 0\r\n'), 'dropped']),
		// Cut off: in the body, in the headers, in the first line, and before it.
		[status('200 OK', 'content-length: 9\r\n') + 'x', 'sent'],
		[status('500 Internal Server Error', 'content-length: 9\r\n') + 'x', 'dropped'],
		['HTTP/1.1 200 OK\r\nx-cut: of', 'dropped'],
		['HTTP/1.1 2', 'dropped'],
		['', 'dropped'],
		['no HTTP\r\n\r\n', 'dropped']
	];

	it.each(['closed', 'reset'])('whatever the answer, if the connection is then %s', async (how) => {
		const ends = ANSWERS.map(async ([answer]) => {
			let raw = '';
			const { address, sockets } = await accepting((socket) =>
				socket.on('data', (chunk) => {
					raw += chunk.toString('latin1');
					if (!raw.endsWith(JSON.stringify(EVENT))) return;
					if (how === 'closed') return socket.end(answer);
					// Later, or the reset would overtake the answer.
					socket.write(answer, () => setTimeout(() => socket.resetAndDestroy(), 100));
				})
			);
			const result = await clientOf(address).send(EVENT, neverAborted());
			await wait(1_000);
			return [answer, result, sockets.length, raw.split('POST ').length - 1];
		});
		expect(await Promise.all(ends)).toEqual(ANSWERS.map((expected) => [...expected, 1, 1]));
	});

	it('after a reset before the request', async () => {
		const { address, sockets } = await accepting((socket) => socket.resetAndDestroy());
		await expect(clientOf(address).send(EVENT, neverAborted())).resolves.toBe('dropped');
		await wait(1_000);
		expect(sockets).toHaveLength(1);
	});

	it('for a host with several addresses', async () => {
		const { address, sockets } = await accepting((socket) => socket.end(status('200 OK')));
		// Nothing listens on the first. Node can go on to the next one by itself.
		lookUp(['::1', '127.0.0.1']);
		await expect(clientOf(named(address)).send(EVENT, neverAborted())).resolves.toBe('dropped');
		expect(sockets).toHaveLength(0);

		lookUp(['127.0.0.1', '::1']);
		await expect(clientOf(named(address)).send(EVENT, neverAborted())).resolves.toBe('sent');
		expect(sockets).toHaveLength(1);
	});
});

// The test certificates of the SMTP tests: for localhost and 127.0.0.1, one from a test
// CA and one from nobody.
describe('over TLS', () => {
	const pem = (name: string) =>
		readFileSync(new URL(`../lib/server/testing/fixtures/smtp-test-${name}`, import.meta.url));
	const trusted = tls.getCACertificates('default');

	beforeEach(() => tls.setDefaultCACertificates([pem('ca.pem')]));
	afterEach(() => tls.setDefaultCACertificates(trusted));

	const same = (address: ReportAddress) => address;
	const cases = [
		{ name: 'trusted', cert: 'localhost', change: same, sends: true },
		{ name: 'not trusted', cert: 'untrusted', change: same, sends: false },
		{ name: 'for another name', cert: 'localhost', change: named, sends: false }
	];
	const versions = ['TLSv1.2', 'TLSv1.3'] as const;
	it.each(versions.flatMap((version) => cases.map((row) => ({ ...row, version }))))(
		'a certificate that is $name over $version',
		async ({ cert, change, sends, version }) => {
			lookUp(['127.0.0.1']);
			let received = '';
			const server = tls.createServer({
				key: pem(`${cert}.key`),
				cert: pem(`${cert}.pem`),
				minVersion: version,
				maxVersion: version
			});
			server.on('secureConnection', (socket) => {
				// The client closes as soon as it has the status, which can arrive as a reset.
				socket.on('error', () => {});
				socket.on('data', (chunk) => {
					received += chunk.toString('latin1');
					if (received.endsWith(JSON.stringify(EVENT))) socket.end('HTTP/1.1 200 OK\r\n\r\n');
				});
			});
			let connections = 0;
			const closed = new Promise<void>((resolve) =>
				server.on('connection', (socket: Socket) => {
					connections++;
					socket.once('close', () => resolve());
				})
			);
			const address = change(await listen(server, 'https'));

			await expect(clientOf(address).send(EVENT, neverAborted())).resolves.toBe(
				sends ? 'sent' : 'dropped'
			);
			// Nothing can arrive any more.
			await closed;
			expect(received.split('\r\n')[0]).toBe(sends ? 'POST /api/1/envelope/ HTTP/1.1' : '');
			expect(connections).toBe(1);
		}
	);
});

describe('aborting', () => {
	it('before the send opens no connection', async () => {
		const server = await start();
		const client = clientOf(addressOf(server));
		expect(await atOnce(client.send(EVENT, AbortSignal.abort()))).toBe('dropped');
		await server.settled();
		expect(server.connections).toHaveLength(0);

		// The same send with a live signal does arrive.
		await expect(client.send(EVENT, neverAborted())).resolves.toBe('sent');
		await server.settled();
		expect(server.connections).toHaveLength(1);
	});

	it('while the event is read opens no connection', async () => {
		const server = await start();
		const controller = new AbortController();
		const event = {
			...EVENT,
			get tags() {
				controller.abort();
				return EVENT.tags;
			}
		};
		await expect(clientOf(addressOf(server)).send(event, controller.signal)).resolves.toBe(
			'dropped'
		);
		await server.settled();
		expect(server.connections).toHaveLength(0);
	});

	it('right after the call opens no connection', async () => {
		const server = await start();
		const controller = new AbortController();
		const sending = clientOf(addressOf(server)).send(EVENT, controller.signal);
		controller.abort();
		expect(await atOnce(sending)).toBe('dropped');
		await server.settled();
		expect(server.connections).toHaveLength(0);
	});

	it('while connecting settles at once', async () => {
		// The server accepts and then says nothing, so the TLS handshake never ends.
		const server = createTcpServer();
		const address = await listen(server, 'https');
		const accepted = once(server, 'connection');
		const controller = new AbortController();
		const sending = clientOf(address).send(EVENT, controller.signal);
		const [socket] = await accepted;
		closers.unshift(async () => socket.destroy());

		controller.abort();
		expect(await atOnce(sending)).toBe('dropped');
	});

	it('while the body is being sent settles at once', async () => {
		const server = await start();
		const controller = new AbortController();
		const sending = clientOf(addressOf(server)).send(BIG, controller.signal);
		let settled = false;
		void sending.then(() => (settled = true));
		// Not vi.waitFor(), which looks so rarely that the whole body could be through.
		while (server.requests.length === 0 && !settled) {
			await new Promise((resolve) => setImmediate(resolve));
		}

		controller.abort();
		expect(await atOnce(sending)).toBe('dropped');
		await server.settled();
		expect(server.requests).toHaveLength(1);
		expect(server.requests[0].complete).toBe(false);
	});

	it('while waiting for the answer settles at once', async () => {
		const server = await start('hang');
		const controller = new AbortController();
		const sending = clientOf(addressOf(server)).send(EVENT, controller.signal);
		await vi.waitFor(() => expect(server.requests[0]?.complete).toBe(true));
		expect(await atOnce(sending)).toBe('still pending');

		controller.abort();
		expect(await atOnce(sending)).toBe('dropped');
		await server.settled();
		expect(server.connections).toHaveLength(1);
	});
});

// The reporter keeps one signal for as long as the app runs.
describe("the caller's signal", () => {
	const listeners = (signal: AbortSignal) => getEventListeners(signal, 'abort').length;

	it.each<[ReportServerMode, string]>([
		['ok', 'sent'],
		['500', 'dropped'],
		['drop', 'dropped'],
		['hang', 'dropped']
	])('keeps no listener after %s', async (mode, result) => {
		const server = await start(mode);
		const signal = neverAborted();
		const client = clientOf(addressOf(server), { timeoutMs: mode === 'hang' ? 200 : undefined });
		const sending = client.send(EVENT, signal);
		// One of our own: what AbortSignal.any() leaves on a signal can't be counted.
		expect(listeners(signal)).toBe(1);
		await expect(sending).resolves.toBe(result);
		expect(listeners(signal)).toBe(0);
	});

	it('keeps no listener after an event that cannot be sent', async () => {
		const server = await start();
		const signal = neverAborted();
		await clientOf(addressOf(server)).send(null as unknown as ReportEvent, signal);
		expect(listeners(signal)).toBe(0);
	});
});

describe('bad input is dropped, with nothing thrown or logged', () => {
	function watchOutput() {
		const spies = [
			...(['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((name) =>
				vi.spyOn(console, name).mockImplementation(() => {})
			),
			vi.spyOn(process.stdout, 'write').mockReturnValue(true),
			vi.spyOn(process.stderr, 'write').mockReturnValue(true),
			vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
		];
		return () => spies.flatMap((spy) => spy.mock.calls);
	}

	const circular: Record<string, unknown> = { ...EVENT };
	circular.self = circular;
	const events: [string, unknown][] = [
		['circular', circular],
		['with a BigInt', { ...EVENT, level: 1n }],
		[
			'that throws when read',
			Object.defineProperty({ ...EVENT }, 'tags', {
				enumerable: true,
				get() {
					throw new Error('read');
				}
			})
		],
		['that is no JSON', { ...EVENT, toJSON: () => undefined }],
		['without an id', { ...EVENT, event_id: undefined }],
		['missing', undefined]
	];
	it.each(events)('an event %s', async (_, event) => {
		const server = await start();
		const output = watchOutput();
		const sending = clientOf(addressOf(server)).send(event as ReportEvent, neverAborted());
		await expect(sending).resolves.toBe('dropped');
		await server.settled();
		expect(server.connections).toHaveLength(0);
		expect(output()).toEqual([]);
	});

	const addresses: [string, (good: ReportAddress) => unknown][] = [
		['missing', () => null],
		['empty', () => ({})],
		['with an endpoint that is no URL', (good) => ({ ...good, endpoint: 'nowhere' })],
		['of another scheme', (good) => ({ ...good, endpoint: 'ftp://127.0.0.1/' })],
		[
			'with the key in the endpoint',
			({ endpoint, key }) => ({ endpoint: endpoint.replace('://', `://${key}@`), key })
		],
		['with a line break in the key', (good) => ({ ...good, key: `${KEY}\r\nx: y` })]
	];
	it.each(addresses)('an address %s', async (_, change) => {
		const server = await start();
		const output = watchOutput();
		const client = clientOf(change(addressOf(server)) as ReportAddress);
		await expect(client.send(EVENT, neverAborted())).resolves.toBe('dropped');
		await server.settled();
		expect(server.connections).toHaveLength(0);
		expect(output()).toEqual([]);
	});

	it('nor is anything logged when the delivery fails', async () => {
		const server = await start('drop');
		const output = watchOutput();
		await clientOf(addressOf(server)).send(EVENT, neverAborted());
		expect(output()).toEqual([]);
	});
});

describe('a send under way', () => {
	// Neither its timer nor its connection. The child is busy until its input ends, so that
	// the send gets that far; from then on only the send could keep it.
	it.each<[string, string, string]>([
		['during the TLS handshake', 'https', ''],
		['waiting for an answer', 'http', ''],
		['during the answer', 'http', 'HTTP/1.1 200 OK\r\nx-cut: of']
	])('does not keep the process alive %s', async (_, protocol, answer) => {
		let arrive!: () => void;
		const reached = new Promise<void>((resolve) => (arrive = resolve));
		const { address, sockets } = await accepting((socket) => {
			socket.once('data', () => {
				if (answer) socket.write(answer);
				arrive();
			});
		}, protocol);
		const script = `
			const [module, address] = process.argv.slice(1);
			const { createReportClient } = await import(module);
			const client = createReportClient(JSON.parse(address), {
				appVersion: '${VERSION}',
				timeoutMs: 60_000
			});
			client.send(${JSON.stringify(EVENT)}, new AbortController().signal).then(console.log);
			process.stdin.on('end', () => console.log('done'));
			process.stdin.resume();
		`;
		const module = new URL('./report-client.ts', import.meta.url).href;
		const child = spawn(
			process.execPath,
			['--input-type=module', '-e', script, module, JSON.stringify(address)],
			// Ends a child that would never exit; its exit code is then null.
			{ stdio: 'pipe', timeout: 4_000 }
		);
		let output = '';
		let errors = '';
		child.stdout.on('data', (chunk) => (output += chunk));
		child.stderr.on('data', (chunk) => (errors += chunk));
		const closed = once(child, 'close');
		await Promise.race([reached, closed]);
		child.stdin.end();
		const [code] = await closed;
		// Still pending at the exit, or its result would be there too.
		expect({ code, output: output.trim() }, errors).toEqual({ code: 0, output: 'done' });
		expect(sockets).toHaveLength(1);
	});
});
