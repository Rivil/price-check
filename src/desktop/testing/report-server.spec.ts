// The fake report server is what later specs trust when they say "nothing was sent" or
// "no marker is in the bytes", so this checks it against raw sockets, not only fetch:
// what it missed or tidied up would be invisible to them.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	parseReportAddress,
	REPORT_OVERRIDE_ENV,
	resolveReportAddress
} from '../report-address.ts';
import {
	REPORT_REDIRECT_PATH,
	startReportServer,
	type ReportServer,
	type ReportServerMode
} from './report-server.ts';

const servers: ReportServer[] = [];
const clients: Socket[] = [];

async function start(mode?: ReportServerMode): Promise<ReportServer> {
	const server = await startReportServer({ mode });
	servers.push(server);
	return server;
}

afterEach(async () => {
	for (const client of clients.splice(0)) client.destroy();
	await Promise.all(servers.splice(0).map((server) => server.close()));
});

const endpointOf = (server: ReportServer) => parseReportAddress(server.address)!.endpoint;
const pathOf = (server: ReportServer) => new URL(endpointOf(server)).pathname;

/** A bare TCP connection, resolved once the client side is connected. */
async function dial(server: ReportServer): Promise<Socket> {
	const socket = connect(Number(new URL(endpointOf(server)).port), '127.0.0.1');
	clients.push(socket);
	await once(socket, 'connect');
	// The server may reset it (drop, close); the tests look at what the server recorded.
	socket.on('error', () => {});
	return socket;
}

/** Not once(): that rejects if the connection ends in a reset, which is also closed. */
const closed = (socket: Socket) =>
	new Promise<void>((resolve) => socket.once('close', () => resolve()));

/** Everything the server answers until it closes the connection. */
async function answer(socket: Socket): Promise<string> {
	const chunks: Buffer[] = [];
	socket.on('data', (chunk) => chunks.push(chunk));
	await closed(socket);
	return Buffer.concat(chunks).toString('latin1');
}

function post(
	server: ReportServer,
	body: string | Buffer<ArrayBuffer> = 'x',
	signal?: AbortSignal
) {
	return fetch(endpointOf(server), { method: 'POST', body, redirect: 'manual', signal });
}

/** Whether the promise is still pending after the server has had time to answer. */
async function stillPending(promise: Promise<unknown>): Promise<boolean> {
	const waited = Symbol();
	const timer = new Promise((resolve) => setTimeout(resolve, 100, waited));
	return (await Promise.race([promise, timer])) === waited;
}

describe('address', () => {
	it('is one the app accepts, also as the override, and leads to this server', async () => {
		const server = await start();
		const parsed = parseReportAddress(server.address);
		expect(parsed?.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/\d+\/envelope\/$/);
		expect(
			resolveReportAddress({
				baked: undefined,
				isPackaged: false,
				env: { [REPORT_OVERRIDE_ENV]: server.address }
			})
		).toEqual(parsed);

		expect((await post(server)).status).toBe(200);
		expect(server.requests.map((r) => r.path)).toEqual([pathOf(server)]);
	});

	it('has a new key for every server', async () => {
		const [a, b] = [await start(), await start()].map((s) => parseReportAddress(s.address)!.key);
		expect(a).not.toBe(b);
	});
});

describe('connections', () => {
	it('counts a connection that sends nothing and closes at once', async () => {
		const server = await start();
		await server.settled();
		expect(server.connections).toHaveLength(0);

		(await dial(server)).destroy();
		await server.settled();
		expect(server.connections).toHaveLength(1);
		expect(server.connections[0].raw).toHaveLength(0);
		expect(server.requests).toEqual([]);
		expect(server.events()).toEqual([]);
	});

	it('settled() waits for every connection already made, and counts none of its own', async () => {
		const server = await start();
		// The server accepts only about one a turn, so most of these are still queued.
		await Promise.all(Array.from({ length: 40 }, () => dial(server)));
		await Promise.all([server.settled(), server.settled(), server.settled()]);
		expect(server.connections).toHaveLength(40);

		await server.settled();
		expect(server.connections).toHaveLength(40);
	});

	it('close() counts what was still queued, and settled() works after it', async () => {
		const server = await start();
		await Promise.all(Array.from({ length: 40 }, () => dial(server)));
		await server.close();
		expect(server.connections).toHaveLength(40);
		await server.settled();
		expect(server.connections).toHaveLength(40);
	});

	it('opens one connection per request, so a reused one cannot hide a report', async () => {
		const server = await start();
		for (const mode of ['ok', '429', '500', 'redirect'] as const) {
			server.setMode(mode);
			await (await post(server)).text();
		}
		expect(server.requests).toHaveLength(4);
		expect(server.connections).toHaveLength(4);
	});

	it('records a half-sent request as far as it came', async () => {
		const server = await start();
		const socket = await dial(server);
		const half = 'POST /api/1/envelope/ HTTP/1.1\r\nX-Marker: pla';
		socket.write(half);
		await vi.waitFor(() => expect(server.connections[0]?.raw.toString()).toBe(half));
		expect(server.requests).toEqual([]);
		expect(() => server.events()).toThrow(/connection 1 .*not a complete HTTP request/);

		socket.write('nted');
		await vi.waitFor(() => expect(server.connections[0].raw.toString()).toBe(`${half}nted`));
	});

	it('records bytes that are not HTTP, answers 400 and reports them in events()', async () => {
		const server = await start();
		const socket = await dial(server);
		const reply = answer(socket);
		socket.write('\x16\x03\x01 not http');
		expect(await reply).toMatch(/^HTTP\/1\.1 400 /);
		expect(server.connections.map((c) => c.raw.toString('latin1'))).toEqual([
			'\x16\x03\x01 not http'
		]);
		expect(server.requests).toEqual([]);
		expect(() => server.events()).toThrow(/connection 1 .*not a complete HTTP request/);
	});

	it('reports bytes after a good request, which no request holds', async () => {
		const server = await start();
		const socket = await dial(server);
		const sent = `${envelopeRequest(server, envelope({ a: 1 }))}trailing`;
		const reply = answer(socket);
		socket.write(sent);
		await reply;
		expect(server.requests).toHaveLength(1);
		expect(server.connections[0].raw.toString()).toBe(sent);
		expect(() => server.events()).toThrow(/connection 1 .*not a complete HTTP request/);
	});
});

describe('requests', () => {
	it('keeps the bytes as sent: request line, header casing, duplicates and body', async () => {
		const server = await start();
		const socket = await dial(server);
		const reply = answer(socket);
		// No Host header: Node would refuse this one before any request event.
		const head =
			'POST /a/../b?q=%41 HTTP/1.1\r\nX-oDD: 1\r\nx-Odd:  2\r\nCookie: a\r\nCookie: b\r\n';
		const parts = [head, 'Content-Length: 4\r\n\r\n', 'b\xff', '\x00y'];
		for (const part of parts) {
			socket.write(part, 'latin1');
			// Separate packets, so the record has to join several reads.
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(await reply).toMatch(/^HTTP\/1\.1 200 /);

		expect(server.connections.map((c) => c.raw.toString('latin1'))).toEqual([parts.join('')]);
		expect(server.requests).toHaveLength(1);
		const [request] = server.requests;
		expect(request.method).toBe('POST');
		expect(request.path).toBe('/a/../b?q=%41');
		expect(request.headers).toMatchObject({ 'x-odd': '1, 2', cookie: 'a; b' });
		expect(request.rawHeaders).toEqual([
			'X-oDD',
			'1',
			'x-Odd',
			'2',
			'Cookie',
			'a',
			'Cookie',
			'b',
			'Content-Length',
			'4'
		]);
		expect(request.complete).toBe(true);
		expect(request.body).toEqual(Buffer.from([0x62, 0xff, 0x00, 0x79]));
	});

	it.each([
		['non-ASCII text', Buffer.from('Zażółć 価格 🛒 é\r\n\n')],
		['every byte value', Buffer.from(Array.from({ length: 256 }, (_, i) => i))],
		['an empty body', Buffer.alloc(0)],
		['a body of many packets', Buffer.alloc(600_000, 'Ł€\n')]
	])('records %s byte for byte', async (_name, body) => {
		const server = await start();
		expect((await post(server, body)).status).toBe(200);
		// equals, not toEqual: a failure must not print 600 kB.
		expect(server.requests[0].body.equals(body)).toBe(true);
		const { raw } = server.connections[0];
		expect(raw.subarray(raw.length - body.length).equals(body)).toBe(true);
		expect(raw.toString('latin1')).toMatch(/^POST \/api\/1\/envelope\/ HTTP\/1\.1\r\n/);
	});

	it('shows a request whose body was cut off, marked incomplete', async () => {
		const server = await start();
		const socket = await dial(server);
		socket.write(`POST ${pathOf(server)} HTTP/1.1\r\nContent-Length: 10\r\n\r\nhalf`);
		await vi.waitFor(() => expect(server.requests[0]?.body.toString()).toBe('half'));
		expect(server.requests[0].complete).toBe(false);
		expect(() => server.events()).toThrow(/request 1 .*body is incomplete/);

		socket.destroy();
		await server.close();
		expect(server.requests).toHaveLength(1);
		expect(server.requests[0].complete).toBe(false);
	});
});

describe('modes', () => {
	it.each([
		['ok', 200],
		['429', 429],
		['500', 500]
	] as const)('%s answers %i', async (mode, status) => {
		const server = await start(mode);
		const response = await post(server);
		expect(response.status).toBe(status);
		expect(response.headers.get('retry-after')).toBe(mode === '429' ? '60' : null);
		expect(response.headers.get('location')).toBeNull();
		expect(server.requests).toHaveLength(1);
	});

	it('redirect answers 302, and the target is seen only if it is requested', async () => {
		const server = await start('redirect');
		const response = await post(server);
		expect(response.status).toBe(302);
		const target = new URL(response.headers.get('location')!, endpointOf(server));
		expect(target.origin).toBe(new URL(endpointOf(server)).origin);
		expect(target.pathname).toBe(REPORT_REDIRECT_PATH);
		const hits = () => server.requests.filter((r) => r.path === REPORT_REDIRECT_PATH);
		expect(hits()).toHaveLength(0);

		const followed = await fetch(endpointOf(server), { method: 'POST', body: 'x' });
		expect(followed.status).toBe(200);
		expect(hits()).toHaveLength(1);
		expect(server.requests).toHaveLength(3);
		expect(server.connections).toHaveLength(3);
	});

	it('hang takes the request and never answers', async () => {
		const server = await start('hang');
		const socket = await dial(server);
		const reply = answer(socket);
		socket.write(envelopeRequest(server, envelope({ a: 1 })));
		await vi.waitFor(() => expect(server.events()).toEqual([{ a: 1 }]));
		expect(await stillPending(reply)).toBe(true);
		expect(socket.bytesRead).toBe(0);
		expect(socket.destroyed).toBe(false);
	});

	it('drop takes the whole request and closes the connection unanswered', async () => {
		const server = await start('drop');
		const socket = await dial(server);
		const reply = answer(socket);
		socket.write(envelopeRequest(server, envelope({ a: 1 })));
		expect(await reply).toBe('');
		expect(server.events()).toEqual([{ a: 1 }]);

		await expect(post(server)).rejects.toThrow('fetch failed');
		expect(server.requests).toHaveLength(2);
	});

	it('setMode applies to the next request, not to one already begun', async () => {
		const server = await start();
		const socket = await dial(server);
		const reply = answer(socket);
		socket.write(`POST ${pathOf(server)} HTTP/1.1\r\nContent-Length: 2\r\n\r\na`);
		await vi.waitFor(() => expect(server.requests).toHaveLength(1));

		server.setMode('500');
		expect((await post(server)).status).toBe(500);
		socket.write('b');
		expect(await reply).toMatch(/^HTTP\/1\.1 200 /);
	});
});

const json = JSON.stringify;

/** The three-line envelope the client sends, with any part replaced. */
function envelope(
	event: unknown,
	{ header = '{"event_id":"0"}', payload = json(event), item = '', end = '' } = {}
): string {
	const itemHeader = item || json({ type: 'event', length: Buffer.byteLength(payload) });
	return `${header}\n${itemHeader}\n${payload}${end}`;
}

function envelopeRequest(server: ReportServer, body: string): string {
	return `POST ${pathOf(server)} HTTP/1.1\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

describe('events()', () => {
	it('returns the event of each envelope, in order, whatever the answer was', async () => {
		const server = await start();
		const first = { text: 'Zażółć 🛒 ', nested: { n: 1 } };
		// Line breaks inside the payload: only the byte length says where it ends.
		const second = { a: [1, 2], b: 'c' };
		await post(server, envelope(first));
		server.setMode('500');
		await post(server, envelope(second, { payload: json(second, null, 2), end: '\n' }));
		expect(server.events()).toEqual([first, second]);
	});

	it.each([
		['an empty body', '', /envelope header is not ended by a newline/],
		['a header that is not JSON', envelope({}, { header: 'nope' }), /envelope header is not JSON/],
		[
			'a header that is no object',
			envelope({}, { header: '[]' }),
			/envelope header is not a JSON o/
		],
		['no item', '{}\n', /item header is not ended by a newline/],
		['an item header that is not JSON', envelope({}, { item: '{' }), /item header is not JSON/],
		['an item that is null', envelope({}, { item: 'null' }), /item header is not a JSON object/],
		[
			'an item that is not an event',
			envelope({}, { item: '{"type":"session","length":2}' }),
			/item type is not "event"/
		],
		['no length', envelope({}, { item: '{"type":"event"}' }), /length is not a byte count/],
		[
			'a negative length',
			envelope({}, { item: '{"type":"event","length":-1}' }),
			/length is not a byte count/
		],
		[
			'a length past the end',
			envelope({}, { item: '{"type":"event","length":3}' }),
			/length is 3 but 2 bytes follow/
		],
		[
			'a length in characters, not bytes',
			envelope({}, { payload: '{"a":"é"}', item: '{"type":"event","length":9}' }),
			/1 bytes after the event/
		],
		[
			'a second item',
			envelope({}, { end: '\n{"type":"event","length":2}\n{}' }),
			/bytes after the/
		],
		['a blank fourth line', envelope({}, { end: '\n\n' }), /2 bytes after the event/],
		['an event that is not JSON', envelope({}, { payload: '{a' }), /event is not JSON/],
		['an event that is no object', envelope({}, { payload: '"a"' }), /event is not a JSON object/]
	])('names the problem with %s', async (_name, body, problem) => {
		const server = await start();
		await post(server, envelope({ fine: true }));
		await post(server, body);
		expect(() => server.events()).toThrow(problem);
		expect(() => server.events()).toThrow(
			/^report server: request 2 \(POST \/api\/1\/envelope\/\)/
		);
	});

	it('refuses text that is not UTF-8 instead of repairing it', async () => {
		const server = await start();
		// 9 bytes as sent: 0xff on its own, which UTF-8 does not allow.
		const item = '{"type":"event","length":9}';
		await post(server, Buffer.from(envelope({}, { payload: '{"a":"\xff"}', item }), 'latin1'));
		expect(() => server.events()).toThrow(/event is not JSON/);
	});

	it.each([
		['another path', 'POST', '/api/1/store/'],
		['another method', 'PUT', '/api/1/envelope/']
	])('refuses an envelope sent to %s', async (_name, method, path) => {
		const server = await start();
		await fetch(new URL(path, endpointOf(server)), { method, body: envelope({}) });
		expect(() => server.events()).toThrow(`request 1 (${method} ${path}): not sent to POST `);
	});
});

describe('close()', () => {
	it('resolves with a hanging request, a half-sent one and an idle connection open', async () => {
		const server = await start('hang');
		const hanging = expect(post(server)).rejects.toThrow('fetch failed');
		const half = await dial(server);
		half.write('POST / HT');
		const idle = await dial(server);
		const bothClosed = Promise.all([closed(half), closed(idle)]);
		await vi.waitFor(() => {
			expect(server.requests).toHaveLength(1);
			expect(server.connections.filter((c) => c.raw.length > 0)).toHaveLength(2);
		});

		await server.close();
		await hanging;
		await bothClosed;
		expect(server.connections).toHaveLength(3);
		await expect(post(server)).rejects.toThrow('fetch failed');
	});

	it('is safe to call twice, at once or later', async () => {
		const server = await start();
		await Promise.all([server.close(), server.close()]);
		await expect(server.close()).resolves.toBeUndefined();
	});

	// Also proves the helper loads in plain Node, as Playwright needs.
	it('leaves nothing that keeps the process alive', async () => {
		const script = `
			const { startReportServer } = await import(process.argv[1]);
			const { connect } = await import('node:net');
			const server = await startReportServer({ mode: 'hang' });
			const socket = connect(Number(new URL(server.address).port), '127.0.0.1');
			// close() may reset it; the parent looks only at the exit and the count.
			socket.on('error', () => {});
			socket.write('POST / HTTP/1.1\\r\\nContent-Length: 0\\r\\n\\r\\n');
			while (server.requests.length === 0) await new Promise((r) => setTimeout(r, 5));
			await server.settled();
			await server.close();
			await server.close();
			console.log('closed ' + server.connections.length);
		`;
		const module = new URL('./report-server.ts', import.meta.url).href;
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
		expect({ code, output: output.trim() }, errors).toEqual({ code: 0, output: 'closed 1' });
	});
});
