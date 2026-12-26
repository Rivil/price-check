import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import {
	Agent,
	request,
	type IncomingHttpHeaders,
	type OutgoingHttpHeaders,
	type ServerResponse
} from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	publishBrowserBridge,
	readBrowserBridge,
	readBrowserOff,
	type BrowserBridge
} from '#lib/server/browser-bridge.ts';
import { readNotifier, type DesktopNotifier } from '#lib/server/notify-bridge.ts';
import {
	publishReportBridge,
	readReportBridge,
	type ReportBridge
} from '#lib/server/report-bridge.ts';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import {
	loadAdapterHandler,
	startDesktopServer,
	type DesktopServer,
	type DesktopServerOptions
} from './server.ts';
import { SESSION_COOKIE, createSessionSecret } from './session-gate.ts';

type Seen = {
	url: string;
	headers: IncomingHttpHeaders;
	headersDistinct: NodeJS.Dict<string[]>;
	rawHeaders: string[];
};

const started: DesktopServer[] = [];

/** The secret every server here is started with, and the cookie that carries it. */
const SECRET = createSessionSecret();
const COOKIE = `${SESSION_COOKIE}=${SECRET}`;

afterEach(async () => {
	await Promise.all(started.splice(0).map((s) => s.close()));
});

/** A server whose handler records every request it is handed and answers 200 'ok'. */
async function startRecording(): Promise<{ server: DesktopServer; seen: Seen[] }> {
	const seen: Seen[] = [];
	const server = await startDesktopServer({
		secret: SECRET,
		handler: (req, res) => {
			seen.push({
				url: req.url ?? '',
				headers: { ...req.headers },
				headersDistinct: { ...req.headersDistinct },
				rawHeaders: [...req.rawHeaders]
			});
			res.end('ok');
		}
	});
	started.push(server);
	return { server, seen };
}

type Sent = {
	method?: string;
	path?: string;
	headers?: OutgoingHttpHeaders;
	setHost?: boolean;
	agent?: Agent;
	/** The Cookie header sent; COOKIE (this launch's secret) by default, null for none. */
	cookie?: string | null;
};

/** One request; the response's status, body and headers. */
function exchange(
	port: number,
	{ method = 'GET', path = '/', headers = {}, setHost = true, agent, cookie = COOKIE }: Sent = {}
): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
	const sent = cookie === null ? headers : { cookie, ...headers };
	return new Promise((resolve, reject) => {
		const req = request(
			{ host: '127.0.0.1', port, method, path, headers: sent, setHost, agent },
			(res) => {
				let body = '';
				res.setEncoding('utf8');
				res.on('data', (chunk: string) => (body += chunk));
				res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
			}
		);
		req.on('error', reject);
		req.end();
	});
}

async function send(port: number, sent: Sent = {}): Promise<{ status: number; body: string }> {
	const { status, body } = await exchange(port, sent);
	return { status, body };
}

/** Resolves with the connect error code, or 'connected' if the connection was accepted. */
function tryConnect(host: string, port: number): Promise<string> {
	return new Promise((resolve) => {
		const socket = connect({ host, port });
		socket.setTimeout(5_000, () => {
			socket.destroy();
			resolve('timeout');
		});
		socket.once('connect', () => {
			socket.destroy();
			resolve('connected');
		});
		socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
	});
}

const lanAddress = Object.values(networkInterfaces())
	.flat()
	.find((info) => info !== undefined && info.family === 'IPv4' && !info.internal)?.address;

describe('startDesktopServer: binding', () => {
	it('listens on 127.0.0.1 IPv4 with an OS-assigned port', async () => {
		const { server } = await startRecording();

		expect(server.server.address()).toEqual({
			address: '127.0.0.1',
			family: 'IPv4',
			port: server.port
		});
		expect(server.port).toBeGreaterThan(0);
		expect(server.origin).toBe(`http://127.0.0.1:${server.port}`);
	});

	it('gives two starts two different ports', async () => {
		const a = await startRecording();
		const b = await startRecording();

		expect(a.server.port).not.toBe(b.server.port);
	});

	it.skipIf(lanAddress === undefined)(
		'refuses connections on a non-loopback interface',
		async () => {
			const { server } = await startRecording();

			expect(await tryConnect(lanAddress as string, server.port)).toBe('ECONNREFUSED');
		}
	);
});

describe('startDesktopServer: Host check', () => {
	it.each(['/_app/immutable/chunks/x.js', '/health', '/'])(
		"answers 403 to Host 'evil.example' on %s without calling the handler",
		async (path) => {
			const { server, seen } = await startRecording();

			const res = await send(server.port, { path, headers: { host: 'evil.example' } });

			expect(res).toEqual({ status: 403, body: 'Forbidden' });
			expect(seen).toEqual([]);
		}
	);

	it('answers 403 to a request with no Host header without calling the handler', async () => {
		const { server, seen } = await startRecording();

		const res = await send(server.port, { setHost: false });

		expect(res).toEqual({ status: 403, body: 'Forbidden' });
		expect(seen).toEqual([]);
	});

	it.each(['127.0.0.1', 'localhost'])('hands Host %s:<port> to the handler', async (name) => {
		const { server, seen } = await startRecording();

		const res = await send(server.port, {
			path: '/_app/immutable/chunks/x.js',
			headers: { host: `${name}:${server.port}` }
		});

		expect(res).toEqual({ status: 200, body: 'ok' });
		expect(seen.map((s) => s.url)).toEqual(['/_app/immutable/chunks/x.js']);
	});
});

describe('startDesktopServer: session gate', () => {
	const gated: [string, string][] = [
		['GET', '/'],
		['GET', '/account/alerts/__data.json'],
		['GET', '/_app/immutable/chunks/x.js'],
		['POST', '/account/alerts?/save'],
		['POST', '/?/add'],
		['HEAD', '/health'],
		['GET', '/health/']
	];

	it.each(gated)(
		'answers %s %s without the cookie with 403 and never calls the handler',
		async (method, path) => {
			const { server, seen } = await startRecording();

			for (const cookie of [null, '', `${SESSION_COOKIE}=${createSessionSecret()}`]) {
				const res = await send(server.port, { method, path, cookie });
				// HEAD carries no body; the status is the refusal.
				const body = method === 'HEAD' ? '' : 'Forbidden';
				expect(res, `cookie ${cookie}`).toEqual({ status: 403, body });
			}
			expect(seen).toEqual([]);

			// Control: the same request with the launch's cookie reaches the handler.
			expect((await send(server.port, { method, path })).status).toBe(200);
			expect(seen.map((s) => s.url)).toEqual([path]);
		}
	);

	it('refuses exactly like the Host check, so a 403 tells nothing (no oracle)', async () => {
		const { server } = await startRecording();

		const host = await exchange(server.port, { headers: { host: 'evil.example' } });
		const gate = await exchange(server.port, { cookie: null });

		const shape = ({ status, body, headers }: Awaited<ReturnType<typeof exchange>>) => ({
			status,
			body,
			type: headers['content-type'],
			length: headers['content-length'],
			names: Object.keys(headers)
				.filter((name) => name !== 'date')
				.sort()
		});
		expect(shape(gate)).toEqual(shape(host));
		expect(gate.status).toBe(403);
	});

	it.each(['/health', '/health?x=1'])(
		"hands GET %s without the cookie to the handler, and gives back the handler's response",
		async (path) => {
			const { server, seen } = await startRecording();

			expect(await send(server.port, { path, cookie: null })).toEqual({ status: 200, body: 'ok' });
			expect(seen.map((s) => s.url)).toEqual([path]);
		}
	);

	it('fails closed: refuses to start with a missing or empty secret', async () => {
		const handler = vi.fn((_req: unknown, res: { end(body: string): void }) => res.end('ok'));
		const missing = { handler } as unknown as DesktopServerOptions;
		const undefinedSecret = { handler, secret: undefined } as unknown as DesktopServerOptions;

		await expect(startDesktopServer(missing)).rejects.toThrow('session secret is required');
		await expect(startDesktopServer(undefinedSecret)).rejects.toThrow('session secret is required');
		await expect(startDesktopServer({ handler, secret: '' })).rejects.toThrow(
			'session secret is required'
		);
		expect(handler).not.toHaveBeenCalled();
	});
});

describe('startDesktopServer: forwarded headers', () => {
	it.each([
		['https', 'https'],
		['https, http', 'https, http'],
		['two header lines', ['https', 'http']]
	])("rewrites a client X-Forwarded-Proto (%s) to exactly one 'http'", async (_label, value) => {
		const { server, seen } = await startRecording();

		await send(server.port, {
			headers: { 'x-forwarded-proto': value, 'x-forwarded-host': 'evil.example' }
		});

		expect(seen).toHaveLength(1);
		const [{ headers, rawHeaders }] = seen;
		expect(headers['x-forwarded-proto']).toBe('http');
		expect('x-forwarded-host' in headers).toBe(false);
		const rawNames = rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase());
		expect(rawNames.filter((n) => n === 'x-forwarded-proto')).toHaveLength(1);
		expect(rawNames).not.toContain('x-forwarded-host');
		expect(rawHeaders[rawNames.indexOf('x-forwarded-proto') * 2 + 1]).toBe('http');
	});

	it('rewrites rawHeaders: headersDistinct sees one http, other headers keep their values', async () => {
		const { server, seen } = await startRecording();

		await send(server.port, {
			headers: {
				'X-Forwarded-Proto': 'https',
				'X-Forwarded-Host': 'evil.example',
				'X-Test': '1'
			}
		});

		expect(seen).toHaveLength(1);
		const [{ headersDistinct, rawHeaders }] = seen;
		expect(headersDistinct['x-forwarded-proto']).toEqual(['http']);
		expect('x-forwarded-host' in headersDistinct).toBe(false);
		const rawPairs = new Map<string, string[]>();
		for (let i = 0; i < rawHeaders.length; i += 2) {
			const name = rawHeaders[i].toLowerCase();
			rawPairs.set(name, [...(rawPairs.get(name) ?? []), rawHeaders[i + 1]]);
		}
		expect(rawPairs.get('x-test')).toEqual(['1']);
		expect(rawPairs.get('host')).toEqual([`127.0.0.1:${server.port}`]);
	});

	// Node builds headersDistinct lazily from rawHeaders up to the parser's original
	// header count, so a rewrite that only swaps rawHeaders leaves it throwing or stale.
	it.each([
		[
			'client sent forwarded headers',
			{ 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'evil.example', 'X-Test': ['1', '2'] }
		],
		['client sent none', { 'X-Test': ['1', '2'] }]
	])('rewritten request headers stay consistent: %s', async (_label, headers) => {
		const { server, seen } = await startRecording();

		await send(server.port, { headers });

		expect(seen).toHaveLength(1);
		const [req] = seen;
		const fromRaw: Record<string, string[]> = {};
		for (let i = 0; i < req.rawHeaders.length; i += 2) {
			const name = req.rawHeaders[i].toLowerCase();
			(fromRaw[name] ??= []).push(req.rawHeaders[i + 1]);
		}
		expect(req.headersDistinct).toEqual(fromRaw);
		expect(req.headersDistinct['x-forwarded-proto']).toEqual(['http']);
		expect(req.headersDistinct['x-test']).toEqual(['1', '2']);
		expect(req.headers['x-forwarded-proto']).toBe('http');
		expect(req.headers['x-test']).toBe('1, 2');
		expect(Object.keys(req.headers).sort()).toEqual(Object.keys(fromRaw).sort());
	});

	it("sets X-Forwarded-Proto 'http' when the client sent none", async () => {
		const { server, seen } = await startRecording();

		await send(server.port);

		expect(seen[0].headers['x-forwarded-proto']).toBe('http');
	});
});

describe('startDesktopServer: handler failures', () => {
	it('answers 500 when the handler throws', async () => {
		const server = await startDesktopServer({
			secret: SECRET,
			handler: () => {
				throw new Error('boom');
			}
		});
		started.push(server);

		expect((await send(server.port)).status).toBe(500);
	});

	it('answers 500 when the handler returns a rejecting promise', async () => {
		const server = await startDesktopServer({
			secret: SECRET,
			handler: async () => {
				throw new Error('boom');
			}
		});
		started.push(server);

		expect(await send(server.port)).toEqual({ status: 500, body: 'Internal Server Error' });
	});

	it('leaves a handler that returns no promise to answer on its own, later', async () => {
		const server = await startDesktopServer({
			secret: SECRET,
			handler: (_req, res) => {
				setTimeout(() => res.end('late'), 20);
				return 'not a promise';
			}
		});
		started.push(server);

		expect(await send(server.port)).toEqual({ status: 200, body: 'late' });
	});

	it('destroys the response when the handler throws after sending headers', async () => {
		const server = await startDesktopServer({
			secret: SECRET,
			handler: (req, res) => {
				if (req.url === '/next') {
					res.end('ok');
					return;
				}
				res.writeHead(200, { 'content-type': 'text/plain' });
				res.write('partial');
				throw new Error('boom after headers');
			}
		});
		started.push(server);

		// The socket may close before or after the client parses the head: either a request
		// error (socket hang up) or a response that closes without completing is an abort.
		const first = await new Promise<string>((resolve) => {
			const options = {
				host: '127.0.0.1',
				port: server.port,
				agent: false,
				headers: { cookie: COOKIE }
			};
			const req = request(options, (res) => {
				res.on('error', () => {});
				res.on('close', () => resolve(res.complete ? 'complete' : 'aborted'));
				res.resume();
			});
			req.on('error', () => resolve('aborted'));
			req.end();
		});

		expect(first).toBe('aborted');
		expect(await send(server.port, { path: '/next' })).toEqual({ status: 200, body: 'ok' });
	});

	it('answers 404 when the handler calls next()', async () => {
		const server = await startDesktopServer({
			secret: SECRET,
			handler: (_req, _res, next) => next?.()
		});
		started.push(server);

		expect(await send(server.port)).toEqual({ status: 404, body: 'Not Found' });
	});
});

describe('startDesktopServer: onError', () => {
	const boom = new Error('boom');
	const LOGGED = ['desktop server: request handler failed', boom];
	/** Errors that got out of the server: in the app, Electron's error dialog or a warning. */
	const escaped: unknown[] = [];
	const onEscaped = (error: unknown) => escaped.push(error);

	beforeEach(() => {
		escaped.length = 0;
		process.on('uncaughtException', onEscaped);
		process.on('unhandledRejection', onEscaped);
	});

	afterEach(() => {
		process.off('uncaughtException', onEscaped);
		process.off('unhandledRejection', onEscaped);
		vi.restoreAllMocks();
	});

	type Failure = [how: 'throws' | 'rejects', when: 'before' | 'after'];
	const failures: Failure[] = [
		['throws', 'before'],
		['rejects', 'before'],
		['throws', 'after'],
		['rejects', 'after']
	];

	/**
	 * Starts a server whose handler answers /ok and fails every other request with boom,
	 * `when` the headers are sent. `res()` is the response of the last request handled.
	 */
	async function startFailing(
		[how, when]: Failure,
		onError?: DesktopServerOptions['onError']
	): Promise<{ port: number; res: () => ServerResponse }> {
		let last!: ServerResponse;
		const server = await startDesktopServer({
			secret: SECRET,
			onError,
			handler: (req, res) => {
				last = res;
				if (req.url === '/ok') return void res.end('ok');
				if (when === 'after') {
					res.writeHead(200, { 'content-type': 'text/plain' });
					res.write('partial');
				}
				if (how === 'throws') throw boom;
				return Promise.reject(boom);
			}
		});
		started.push(server);
		return { port: server.port, res: () => last };
	}

	/** What the client sees of one request: status, body and headers but the date, or 'aborted'. */
	function seenByClient(port: number): Promise<unknown> {
		return new Promise((resolve) => {
			const options = { host: '127.0.0.1', port, agent: false, headers: { cookie: COOKIE } };
			const req = request(options, (res) => {
				let body = '';
				res.setEncoding('utf8');
				res.on('data', (chunk: string) => (body += chunk));
				// The cut connection, which 'close' below already tells apart.
				res.on('error', () => {});
				res.on('close', () => {
					const { complete, statusCode: status, headers } = res;
					resolve(complete ? { status, body, headers: { ...headers, date: null } } : 'aborted');
				});
			});
			// Cut before the head was parsed: the same abort, seen earlier.
			req.on('error', () => resolve('aborted'));
			req.end();
		});
	}

	it.each(failures)(
		'a handler that %s %s the headers are sent: logged, answered, then onError once with that error',
		async (...failure) => {
			const steps: string[] = [];
			const logged = vi.spyOn(console, 'error').mockImplementation(() => {
				steps.push('log');
			});
			const onError = vi.fn<(error: unknown) => void>(() => {
				const { writableEnded, destroyed, statusCode } = res();
				steps.push(`onError: ended ${writableEnded}, destroyed ${destroyed}, ${statusCode}`);
			});
			const { port, res } = await startFailing(failure, onError);

			await seenByClient(port);

			expect(steps).toEqual([
				'log',
				failure[1] === 'before'
					? 'onError: ended true, destroyed false, 500'
					: 'onError: ended false, destroyed true, 200'
			]);
			expect(onError).toHaveBeenCalledTimes(1);
			// The object itself: the reporter reads its stack and drops a second sighting of it.
			expect(onError.mock.calls[0]).toHaveLength(1);
			expect(onError.mock.calls[0][0]).toBe(boom);
			expect(logged.mock.calls).toEqual([LOGGED]);
		}
	);

	const broken: [string, () => unknown][] = [
		[
			'throws',
			() => {
				throw new Error('reporter broke');
			}
		],
		['returns a rejecting promise', () => Promise.reject(new Error('reporter broke'))],
		['never settles', () => new Promise(() => {})]
	];

	const brokenCases = broken.flatMap(([label, onError]) =>
		failures.map(([how, when]) => [label, how, when, onError] as const)
	);
	it.each(brokenCases)(
		'an onError that %s changes nothing when the handler %s %s the headers are sent',
		async (_label, how, when, onError) => {
			const failure: Failure = [how, when];
			const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
			const without = await startFailing(failure);
			const expected = await seenByClient(without.port);
			expect(expected).toEqual(
				failure[1] === 'before'
					? expect.objectContaining({ status: 500, body: 'Internal Server Error' })
					: 'aborted'
			);
			logged.mockClear();

			// Not vi.fn: it handles the rejection of a promise its function returns.
			let calls = 0;
			const { port } = await startFailing(failure, () => {
				calls++;
				return onError();
			});

			expect(await seenByClient(port)).toEqual(expected);
			expect(calls).toBe(1);
			expect(await send(port, { path: '/ok' })).toEqual({ status: 200, body: 'ok' });
			// Nothing of the broken onError is logged, only the handler's own failure.
			expect(logged.mock.calls).toEqual([LOGGED]);
			expect(escaped).toEqual([]);
		}
	);

	it('is not called for a request that is answered or refused', async () => {
		const onError = vi.fn();
		const server = await startDesktopServer({
			secret: SECRET,
			onError,
			handler: (req, res, next) => (req.url === '/ok' ? void res.end('ok') : next?.())
		});
		started.push(server);

		const statuses = [
			await send(server.port, { path: '/ok' }),
			await send(server.port, { path: '/missing' }),
			await send(server.port, { cookie: null }),
			await send(server.port, { headers: { host: 'evil.example' } })
		].map(({ status }) => status);

		expect(statuses).toEqual([200, 404, 403, 403]);
		expect(onError).not.toHaveBeenCalled();
	});
});

describe('startDesktopServer: close with keep-alive', () => {
	it('closes within 1s with an idle keep-alive connection, then refuses connections', async () => {
		const server = await startDesktopServer({
			secret: SECRET,
			handler: (_req, res) => res.end('ok')
		});
		const agent = new Agent({ keepAlive: true });
		try {
			await send(server.port, { agent });
			// The socket is idle in the agent's pool, holding the connection open.
			expect(Object.values(agent.freeSockets).flat()).toHaveLength(1);

			const before = performance.now();
			await server.close();
			expect(performance.now() - before).toBeLessThan(1_000);

			expect(await tryConnect('127.0.0.1', server.port)).toBe('ECONNREFUSED');
		} finally {
			agent.destroy();
		}
	});

	it('closes within 1s while a response is still open (an event stream)', async () => {
		let opened!: () => void;
		const streaming = new Promise<void>((resolve) => (opened = resolve));
		const server = await startDesktopServer({
			secret: SECRET,
			handler: (_req, res) => {
				res.writeHead(200, { 'content-type': 'text/event-stream' });
				res.write(': open\n\n');
				opened();
			}
		});
		// An aborted response never emits 'end', so wait for the client socket's 'close'.
		const clientClosed = new Promise<void>((resolve) => {
			const options = { host: '127.0.0.1', port: server.port, headers: { cookie: COOKIE } };
			const req = request(options, (res) => res.resume());
			req.on('error', () => {});
			req.on('close', () => resolve());
			req.end();
		});
		await streaming;

		const before = performance.now();
		await server.close();
		expect(performance.now() - before).toBeLessThan(1_000);
		await clientClosed;
	});
});

type Recorded = { protocolHeader: string | null; cwd: string; notifierPublished: boolean };

const NOTIFIER_KEY = Symbol.for('price-check.notifier');
const notifier: DesktopNotifier = { show: async () => ({ ok: true }) };

const REPORTS_KEY = Symbol.for('price-check.reports');

function fakeReports(): ReportBridge {
	return {
		status: () => ({ available: true, answer: 'unset' }),
		setAnswer: async () => true,
		reportError: () => {},
		checkSettled: () => {},
		diagnostics: () => '{}'
	};
}

const BROWSER_KEY = Symbol.for('price-check.browser');
const BROWSER_OFF_KEY = Symbol.for('price-check.browser-off');

function fakeBrowser(): BrowserBridge {
	return { load: async () => ({ refused: 'stopped' }) };
}

describe('loadAdapterHandler: env, cwd and bridges before import', () => {
	const originalCwd = process.cwd();
	const originalEnv = { ...process.env };
	const moduleUrl = new URL('./testing/fake-handler.ts', import.meta.url).href;
	let appRoot: string;

	beforeEach(() => {
		appRoot = mkdtempSync(join(tmpdir(), 'desktop-server-'));
		// Each test imports fake-handler afresh, so its top-level reads see that test's state.
		vi.resetModules();
	});

	afterEach(() => {
		process.chdir(originalCwd);
		for (const name of Object.keys(process.env)) {
			if (!(name in originalEnv)) delete process.env[name];
		}
		Object.assign(process.env, originalEnv);
		delete (globalThis as { [NOTIFIER_KEY]?: DesktopNotifier })[NOTIFIER_KEY];
		delete (globalThis as { [REPORTS_KEY]?: ReportBridge })[REPORTS_KEY];
		delete (globalThis as { [BROWSER_KEY]?: BrowserBridge })[BROWSER_KEY];
		delete (globalThis as { [BROWSER_OFF_KEY]?: unknown })[BROWSER_OFF_KEY];
		removeTempDir(appRoot);
	});

	/** What fake-handler read at its import, fetched through a server running it. */
	async function recordedBy(handler: Awaited<ReturnType<typeof loadAdapterHandler>>) {
		const server = await startDesktopServer({ secret: SECRET, handler });
		started.push(server);
		return JSON.parse((await send(server.port)).body) as Recorded;
	}

	it('assigns env and chdirs to appRoot before importing the handler module', async () => {
		process.env.PROTOCOL_HEADER = 'x-evil-proto';
		process.env.HOST_HEADER = 'x-evil-host';

		const handler = await loadAdapterHandler(
			{ PROTOCOL_HEADER: 'x-forwarded-proto', PATH: process.env.PATH ?? '' },
			moduleUrl,
			appRoot,
			{ notifier }
		);

		expect('HOST_HEADER' in process.env).toBe(false);
		const recorded = await recordedBy(handler);
		expect(recorded.protocolHeader).toBe('x-forwarded-proto');
		// realpath both: macOS tmpdir is a /var -> /private/var symlink.
		expect(realpathSync(recorded.cwd)).toBe(realpathSync(appRoot));
	});

	it('publishes the notifier before importing the handler module (notifier before import)', async () => {
		expect(readNotifier()).toBeUndefined();

		const handler = await loadAdapterHandler({ PATH: process.env.PATH ?? '' }, moduleUrl, appRoot, {
			notifier
		});

		// The server's startup registers the desktop driver only if it sees a notifier.
		expect((await recordedBy(handler)).notifierPublished).toBe(true);
		expect(readNotifier()).toBe(notifier);
	});

	it('reports bridge is published first', async () => {
		// A handler module that records, at import time, the bridge it saw. It looks the
		// symbol up itself, as the server bundle's own copy of report-bridge.ts does.
		const reportsModule = join(appRoot, 'reports-handler.mjs');
		writeFileSync(
			reportsModule,
			`globalThis.__reportsSeenAtImport = globalThis[Symbol.for('price-check.reports')] ?? null;
export function handler(_req, res) { res.end('ok'); }
`
		);
		const seen = globalThis as { __reportsSeenAtImport?: ReportBridge | null };
		delete seen.__reportsSeenAtImport;
		expect(readReportBridge()).toBeUndefined();
		const reports = fakeReports();

		await loadAdapterHandler(
			{ PATH: process.env.PATH ?? '' },
			pathToFileURL(reportsModule).href,
			appRoot,
			{ notifier, reports }
		);

		// The server's startup can already fail in ways worth reporting.
		expect(seen.__reportsSeenAtImport).toBe(reports);
		expect(readReportBridge()).toBe(reports);
		expect(readNotifier()).toBe(notifier);
		delete seen.__reportsSeenAtImport;
	});

	it.each([
		['left out', { notifier }],
		['undefined', { notifier, reports: undefined }]
	])('publishes no reports bridge when reports is %s', async (_label, bridges) => {
		const load = () =>
			loadAdapterHandler({ PATH: process.env.PATH ?? '' }, moduleUrl, appRoot, bridges);

		await load();
		expect(readReportBridge()).toBeUndefined();
		expect(REPORTS_KEY in globalThis).toBe(false);

		// One published earlier in this process is left alone, as a notifier is.
		const earlier = fakeReports();
		publishReportBridge(earlier);
		await load();
		expect(readReportBridge()).toBe(earlier);
	});

	it('browser bridge: published when given one', async () => {
		expect(readBrowserBridge()).toBeUndefined();
		const browser = fakeBrowser();

		await loadAdapterHandler({ PATH: process.env.PATH ?? '' }, moduleUrl, appRoot, {
			notifier,
			browser
		});

		expect(readBrowserBridge()).toBe(browser);
		expect(readBrowserOff()).toBeUndefined();
		expect(readNotifier()).toBe(notifier);
	});

	it.each([
		['left out', { notifier }],
		['undefined', { notifier, browser: undefined }]
	])('browser bridge: none published when browser is %s', async (_label, bridges) => {
		const load = () =>
			loadAdapterHandler({ PATH: process.env.PATH ?? '' }, moduleUrl, appRoot, bridges);

		// Outside Electron (c-5): no browser, so a bot wall stays recorded as blocked.
		await load();
		expect(readBrowserBridge()).toBeUndefined();
		expect(BROWSER_KEY in globalThis).toBe(false);

		// One published earlier in this process is left alone, as a reports bridge is.
		const earlier = fakeBrowser();
		publishBrowserBridge(earlier);
		await load();
		expect(readBrowserBridge()).toBe(earlier);
	});

	it('browser off: the reason is published before the import, and no browser is', async () => {
		const offModule = join(appRoot, 'off-handler.mjs');
		writeFileSync(
			offModule,
			`globalThis.__offSeenAtImport = globalThis[Symbol.for('price-check.browser-off')] ?? null;
export function handler(_req, res) { res.end('ok'); }
`
		);
		const seen = globalThis as { __offSeenAtImport?: string | null };
		delete seen.__offSeenAtImport;

		await loadAdapterHandler(
			{ PATH: process.env.PATH ?? '' },
			pathToFileURL(offModule).href,
			appRoot,
			{ notifier, browser: fakeBrowser(), browserOff: 'no_sandbox' }
		);

		expect(seen.__offSeenAtImport).toBe('no_sandbox');
		expect(readBrowserOff()).toBe('no_sandbox');
		// Even when handed one.
		expect(readBrowserBridge()).toBeUndefined();
		expect(BROWSER_KEY in globalThis).toBe(false);
		delete seen.__offSeenAtImport;
	});

	it('bridges before import: the browser bridge is there at module load', async () => {
		// A handler module that records, at import time, the browser it saw. It looks the
		// symbol up itself, as the server bundle's own copy of browser-bridge.ts does.
		const browserModule = join(appRoot, 'browser-handler.mjs');
		writeFileSync(
			browserModule,
			`globalThis.__browserSeenAtImport = globalThis[Symbol.for('price-check.browser')] ?? null;
export function handler(_req, res) { res.end('ok'); }
`
		);
		const seen = globalThis as { __browserSeenAtImport?: BrowserBridge | null };
		delete seen.__browserSeenAtImport;
		const browser = fakeBrowser();
		const reports = fakeReports();

		await loadAdapterHandler(
			{ PATH: process.env.PATH ?? '' },
			pathToFileURL(browserModule).href,
			appRoot,
			{ notifier, reports, browser }
		);

		expect(seen.__browserSeenAtImport).toBe(browser);
		expect(readBrowserBridge()).toBe(browser);
		expect(readReportBridge()).toBe(reports);
		delete seen.__browserSeenAtImport;
	});

	it('key gone after load', async () => {
		// A handler module that records, at import time, the key it saw.
		const keyModule = join(appRoot, 'key-handler.mjs');
		writeFileSync(
			keyModule,
			`globalThis.__keySeenAtImport = process.env.ALERTS_ENCRYPTION_KEY ?? null;
export function handler(_req, res) { res.end('ok'); }
`
		);
		const seen = globalThis as { __keySeenAtImport?: string | null };
		delete seen.__keySeenAtImport;

		const handler = await loadAdapterHandler(
			{ ALERTS_ENCRYPTION_KEY: 'a2V5LWZvci10ZXN0', PATH: process.env.PATH ?? '' },
			pathToFileURL(keyModule).href,
			appRoot,
			{ notifier }
		);

		expect(typeof handler).toBe('function');
		expect(seen.__keySeenAtImport).toBe('a2V5LWZvci10ZXN0');
		expect('ALERTS_ENCRYPTION_KEY' in process.env).toBe(false);
		// Only the key goes: the rest of the server's env stays for adapter-node.
		expect(process.env.PATH).toBe(originalEnv.PATH ?? '');
		delete seen.__keySeenAtImport;
	});

	it('key gone after a handler module that throws on import', async () => {
		const throwing = join(appRoot, 'throwing-handler.mjs');
		writeFileSync(throwing, `throw new Error('init failed');\n`);

		await expect(
			loadAdapterHandler(
				{ ALERTS_ENCRYPTION_KEY: 'a2V5LWZvci10ZXN0', PATH: process.env.PATH ?? '' },
				pathToFileURL(throwing).href,
				appRoot,
				{ notifier }
			)
		).rejects.toThrow('init failed');
		expect('ALERTS_ENCRYPTION_KEY' in process.env).toBe(false);
	});

	it('key gone after a module without a handler export', async () => {
		const noHandlerUrl = new URL('./app-paths.ts', import.meta.url).href;
		await expect(
			loadAdapterHandler(
				{ ALERTS_ENCRYPTION_KEY: 'a2V5LWZvci10ZXN0', PATH: process.env.PATH ?? '' },
				noHandlerUrl,
				appRoot,
				{ notifier }
			)
		).rejects.toThrow('does not export a handler function');
		expect('ALERTS_ENCRYPTION_KEY' in process.env).toBe(false);
	});

	it('rejects a module without a handler export', async () => {
		const noHandlerUrl = new URL('./app-paths.ts', import.meta.url).href;

		await expect(
			loadAdapterHandler({ ...originalEnv } as Record<string, string>, noHandlerUrl, appRoot, {
				notifier
			})
		).rejects.toThrow('does not export a handler function');
	});
});
