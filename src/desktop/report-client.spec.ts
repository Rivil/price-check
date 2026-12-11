// What the report client sends, down to the header names, and that everything which goes
// wrong ends quietly as 'dropped' after at most one request (07-error-reporting c-7,
// c-10, c-14). Every server here is on loopback. The shared fake report server does most
// of it; a bare one stands in where that has no mode: other statuses, an answer without
// an end, and a TLS handshake that never finishes.
import { spawn } from 'node:child_process';
import { getEventListeners, once } from 'node:events';
import { createServer as createHttpServer, type RequestListener } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await Promise.all(closers.splice(0).map((close) => close()));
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
	});

	it('has these headers and no others', async () => {
		const server = await start();
		const address = addressOf(server);
		await clientOf(address).send(EVENT, neverAborted());

		// No Cookie, Referer or Origin, and nothing about the machine, its language or its
		// user. host is the report server. Node adds sec-fetch-mode and it can't be unset.
		expect(headersOf(server)).toStrictEqual({
			host: new URL(address.endpoint).host,
			connection: 'close',
			'content-type': 'application/x-sentry-envelope',
			'content-length': String(server.requests[0].body.length),
			'x-sentry-auth': `Sentry sentry_version=7, sentry_client=price-check.node/${VERSION}, sentry_key=${address.key}`,
			'user-agent': `price-check.node/${VERSION}`,
			accept: '*/*',
			'accept-language': '*',
			'accept-encoding': 'identity',
			'sec-fetch-mode': 'cors'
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
		const client = clientOf(address, {
			fetch: (...args) =>
				fetch(...args).catch((error) => {
					causes.push(error.cause?.code);
					throw error;
				})
		});
		await expect(client.send(EVENT, neverAborted())).resolves.toBe('dropped');
		// Once, and refused rather than timed out.
		expect(causes).toEqual(['ECONNREFUSED']);
	});

	// fetch itself repeats a request that is answered 421, and has steps of its own for 401
	// and 407. 303 is the one redirect it could follow without sending the body again.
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

	it('right after the call sends nothing', async () => {
		const server = await start();
		const controller = new AbortController();
		const sending = clientOf(addressOf(server)).send(EVENT, controller.signal);
		controller.abort();
		expect(await atOnce(sending)).toBe('dropped');
		await server.settled();
		expect(Buffer.concat(server.connections.map(({ raw }) => raw))).toHaveLength(0);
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
		// Far more than socket buffers hold, so it can't have left in one go.
		const big: ReportEvent = { ...EVENT, fingerprint: ['x'.repeat(30_000_000)] };
		const sending = clientOf(addressOf(server)).send(big, controller.signal);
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

describe('the timeout', () => {
	it('does not keep the process alive', async () => {
		// A fetch that never settles and holds nothing open, so only the timer could.
		const script = `
			const { createReportClient } = await import(process.argv[1]);
			const client = createReportClient(
				{ endpoint: 'http://127.0.0.1:9/', key: '${KEY}' },
				{ appVersion: '${VERSION}', timeoutMs: 60_000, fetch: () => new Promise(() => {}) }
			);
			client.send(${JSON.stringify(EVENT)}, new AbortController().signal);
			console.log('called');
		`;
		const module = new URL('./report-client.ts', import.meta.url).href;
		const child = spawn(process.execPath, ['--input-type=module', '-e', script, module], {
			stdio: ['ignore', 'pipe', 'pipe'],
			// Ends a child that would never exit; its exit code is then null.
			timeout: 4_000
		});
		let output = '';
		let errors = '';
		child.stdout.on('data', (chunk) => (output += chunk));
		child.stderr.on('data', (chunk) => (errors += chunk));
		const [code] = await once(child, 'close');
		expect({ code, output: output.trim() }, errors).toEqual({ code: 0, output: 'called' });
	});
});
