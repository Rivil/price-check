import { Agent, createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RequestEvent } from '@sveltejs/kit';
import { getRequest, setResponse } from '@sveltejs/kit/node';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createLocalRequestHandle } from '#lib/server/local-request.ts';
import { publishReportBridge, type ReportBridge } from '#lib/server/report-bridge.ts';
import * as endpoint from './+server.ts';

const REPORTS_KEY = Symbol.for('price-check.reports');
const LIMIT = 16 * 1024;
/** adapter-node's own default, BODY_SIZE_LIMIT=512K. */
const ADAPTER_LIMIT = 512 * 1024;
/** Planted in every place whose text must stay out of the bridge and the console. */
const MARKER = 'planted-marker';

const FRAMES = [
	'    at go (http://127.0.0.1:4321/_app/immutable/chunks/a.js:1:2)',
	'    at async http://127.0.0.1:4321/_app/immutable/entry/start.js:3:4'
].join('\n');
const VALID = { name: 'TypeError', stack: FRAMES };

const reported = vi.fn<ReportBridge['reportError']>();
let logs: MockInstance[] = [];

beforeEach(() => {
	reported.mockReset();
	publishReportBridge({
		status: () => ({ available: true, answer: 'yes' }),
		setAnswer: async () => true,
		reportError: reported,
		checkSettled: () => {},
		diagnostics: () => ''
	});
	logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
		vi.spyOn(console, level).mockImplementation(() => {})
	);
});

afterEach(() => {
	delete (globalThis as { [REPORTS_KEY]?: unknown })[REPORTS_KEY];
	// Every test here, whatever else it is about: the endpoint has nothing to log.
	for (const log of logs) expect(log).not.toHaveBeenCalled();
	vi.restoreAllMocks();
});

/** Calls the endpoint itself; a string or bytes as the body, or a stream. */
async function post(body: BodyInit | null, headers: Record<string, string> = {}): Promise<number> {
	const request = new Request('http://127.0.0.1:4321/reports/page-error', {
		method: 'POST',
		body,
		headers,
		// Node wants it for a stream; TypeScript's DOM types don't have it.
		...{ duplex: 'half' }
	});
	const response = await endpoint.POST({ request } as Parameters<typeof endpoint.POST>[0]);
	expect(await response.text()).toBe('');
	return response.status;
}

const postJson = (value: unknown) => post(JSON.stringify(value));

/** A valid body of exactly `bytes` bytes, filled up with `unit`. */
function bodyOf(bytes: number, unit = 'x'): string {
	const left = bytes - Buffer.byteLength(JSON.stringify({ name: '', stack: FRAMES }));
	const size = Buffer.byteLength(unit);
	const name = unit.repeat(Math.floor(left / size)) + 'x'.repeat(left % size);
	const body = JSON.stringify({ name, stack: FRAMES });
	expect(Buffer.byteLength(body)).toBe(bytes);
	return body;
}

describe('what reaches the bridge', () => {
	it("is source 'page' and a plain Error with the name, the stack and no message", async () => {
		expect(await postJson(VALID)).toBe(204);

		expect(reported).toHaveBeenCalledTimes(1);
		const [source, error, ...rest] = reported.mock.calls[0];
		expect(source).toBe('page');
		expect(rest).toEqual([]);
		expect(error).toBeInstanceOf(Error);
		expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
		expect(error).toMatchObject({ name: 'TypeError', stack: FRAMES, message: '' });
		expect(Reflect.ownKeys(error as Error).sort()).toEqual(['message', 'name', 'stack']);
	});

	it('is nothing of an extra field', async () => {
		const extra = { message: MARKER, url: MARKER, title: MARKER, cause: MARKER, code: MARKER };
		expect(await postJson({ ...extra, ...VALID, nested: { extra } })).toBe(204);

		const error = reported.mock.calls[0][1] as Error;
		const all = Reflect.ownKeys(error).map((key) => String(Reflect.get(error, key)));
		expect(all.sort()).toEqual([FRAMES, '', 'TypeError'].sort());
	});

	it('leaves every other error as it was', async () => {
		const before = Object.getOwnPropertyDescriptors(Error.prototype);
		expect(await postJson({ name: 'Changed', stack: '' })).toBe(204);
		expect(Object.getOwnPropertyDescriptors(Error.prototype)).toEqual(before);
		expect(new Error('x').name).toBe('Error');
		expect(new Error('x').stack).not.toBe('');
	});

	it('is not touched by __proto__, constructor or prototype keys', async () => {
		const hostile = `{"name":"Error","stack":"","__proto__":{"polluted":1,"message":"${MARKER}"},"constructor":{"prototype":{"polluted":1}},"prototype":{"polluted":1}}`;
		expect(await post(hostile)).toBe(204);
		const error = reported.mock.calls[0][1] as Error;
		expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
		expect(error.message).toBe('');
		expect('polluted' in error).toBe(false);
		expect('polluted' in {}).toBe(false);

		// A name and stack that are only inherited don't count.
		expect(await post('{"__proto__":{"name":"Error","stack":""}}')).toBe(400);
		expect(reported).toHaveBeenCalledTimes(1);
	});
});

describe('the stack', () => {
	it.each([
		['frames', FRAMES],
		['no stack', ''],
		['one frame', '    at go (native)']
	])('taken: %s', async (_name, stack) => {
		expect(await postJson({ name: 'Error', stack })).toBe(204);
		expect((reported.mock.calls[0][1] as Error).stack).toBe(stack);
	});

	const REAL = '    at f (http://127.0.0.1:4321/_app/immutable/chunks/a.js:1:2)';
	it.each([
		[
			'a header whose message has a line shaped like a frame of the app',
			`Error: one\n    at http://127.0.0.1:4321/_app/${MARKER}.js:1:2\n${REAL}`
		],
		['the same with a source path', `Error: one\n    at src/${MARKER}.ts:1:2\n${REAL}`],
		['a one-line header', `Error: ${MARKER}\n${REAL}`],
		['a header without a message', `Error\n${REAL}`],
		['a header alone', `Error: ${MARKER}`],
		['text after the frames', `${REAL}\nCaused by: ${MARKER}`],
		['text between the frames', `${REAL}\n${MARKER}\n${REAL}`],
		['three spaces', REAL.slice(1)],
		['five spaces', ` ${REAL}`],
		['a tab', REAL.replace('    ', '\t')],
		['no space after at', `    at${MARKER}`],
		['a newline at the end', `${REAL}\n`],
		['a newline at the start', `\n${REAL}`],
		['a newline alone', '\n'],
		['an empty line between', `${REAL}\n\n${REAL}`],
		['CRLF', `${REAL}\r\n${REAL}`],
		['CR', `${REAL}\r${MARKER}`],
		['U+2028', `${REAL}\u2028${MARKER}`],
		['U+2029', `${REAL}\u2029${MARKER}`]
	])('refused: %s', async (_name, stack) => {
		expect(await postJson({ name: 'Error', stack })).toBe(400);
		expect(reported).not.toHaveBeenCalled();
	});

	it('refused: a real stack of an error with a message like a frame', async () => {
		const error = new Error(`one\n    at http://127.0.0.1:4321/_app/${MARKER}.js:1:2`);
		expect(error.stack).toContain(MARKER);
		expect(await postJson({ name: error.name, stack: error.stack })).toBe(400);
		expect(reported).not.toHaveBeenCalled();
	});
});

describe('a malformed body', () => {
	const bodies: [string, BodyInit | null][] = [
		['none', null],
		['empty', ''],
		['not JSON', MARKER],
		['cut-off JSON', `{"name":"${MARKER}","stack":"`],
		['two values', `${JSON.stringify(VALID)}${JSON.stringify(VALID)}`],
		['null', 'null'],
		['a string', JSON.stringify(MARKER)],
		['a number', '7'],
		['an array', JSON.stringify([VALID])],
		['an array of the two', JSON.stringify(['Error', FRAMES])],
		['an empty object', '{}'],
		['no name', JSON.stringify({ stack: FRAMES })],
		['no stack', JSON.stringify({ name: 'Error' })],
		['a name that is not a string', JSON.stringify({ name: [MARKER], stack: FRAMES })],
		['a null name', JSON.stringify({ name: null, stack: FRAMES })],
		['a stack that is not a string', JSON.stringify({ name: 'Error', stack: [FRAMES] })],
		['a null stack', JSON.stringify({ name: 'Error', stack: null })],
		['a stack that is an empty array', JSON.stringify({ name: 'Error', stack: [] })],
		[
			'invalid UTF-8',
			Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff]), Buffer.from('","stack":""}')])
		]
	];

	it.each(bodies)('%s', async (_name, body) => {
		expect(await post(body)).toBe(400);
		expect(reported).not.toHaveBeenCalled();
	});
});

describe('the 16 KB limit', () => {
	it('counts bytes: exactly 16 KB is taken, one more is not', async () => {
		expect(await post(bodyOf(LIMIT))).toBe(204);
		expect(await post(bodyOf(LIMIT, '€'))).toBe(204);
		expect(reported).toHaveBeenCalledTimes(2);

		expect(await post(bodyOf(LIMIT + 1))).toBe(413);
		const wide = bodyOf(LIMIT + 1, '€');
		expect(wide.length).toBeLessThan(LIMIT / 2);
		expect(await post(wide)).toBe(413);
		expect(reported).toHaveBeenCalledTimes(2);
	});

	it('comes before the body is looked at', async () => {
		expect(await post('x'.repeat(LIMIT + 1))).toBe(413);
	});

	it.each(['2', String(LIMIT * 10), 'nonsense'])(
		'does not believe a Content-Length of %s',
		async (length) => {
			expect(await post(bodyOf(LIMIT + 1), { 'content-length': length })).toBe(413);
			expect(await post(bodyOf(LIMIT), { 'content-length': length })).toBe(204);
		}
	);

	it('stops reading once over it, and does not cancel the body', async () => {
		let pulled = 0;
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulled += 1;
					controller.enqueue(new Uint8Array(1024).fill(0x20));
					if (pulled === 64) controller.close();
				},
				cancel
			},
			{ highWaterMark: 0 }
		);

		expect(await post(body)).toBe(413);
		expect(pulled).toBe(17);
		// Kit's cancel destroys the socket, and the answer with it.
		expect(cancel).not.toHaveBeenCalled();
	});
});

it('answers 204 without a bridge', async () => {
	delete (globalThis as { [REPORTS_KEY]?: unknown })[REPORTS_KEY];
	expect(await postJson(VALID)).toBe(204);
});

it('answers 204 when the bridge throws', async () => {
	reported.mockImplementation(() => {
		throw new Error(MARKER);
	});
	expect(await postJson(VALID)).toBe(204);
	expect(reported).toHaveBeenCalledTimes(1);
});

it('exports POST only, so Kit answers 405 to every other method', () => {
	expect(Object.keys(endpoint)).toEqual(['POST']);
});

// The same over a real connection, through Kit's own request and response code (what
// adapter-node runs) and the local-request guard.
describe('over a connection', () => {
	let server: Server;
	let agent: Agent;
	let bodySizeLimit: number;
	/** What became of every call of the endpoint: Kit gives a rejection to handleError. */
	let outcomes: Promise<Response>[];

	beforeEach(async () => {
		bodySizeLimit = ADAPTER_LIMIT;
		outcomes = [];
		// One connection at most, so a second request shows what state the first left it in.
		agent = new Agent({ keepAlive: true, maxSockets: 1 });
		const handle = createLocalRequestHandle();
		server = createServer(async (req, res) => {
			const base = `http://${req.headers.host}`;
			const request = getRequest({ request: req, response: res, base, bodySizeLimit });
			const resolve = (event: RequestEvent) => {
				const outcome = Promise.resolve(
					endpoint.POST(event as Parameters<typeof endpoint.POST>[0])
				);
				outcomes.push(outcome);
				return outcome;
			};
			setResponse(res, await handle({ event: { request } as RequestEvent, resolve }));
		});
		await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	});

	afterEach(async () => {
		agent.destroy();
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	});

	const portOf = () => (server.address() as AddressInfo).port;

	/** A request that is still open, its answer, and the client port it went out from. */
	function open(headers: Record<string, string | number> = {}) {
		const port = portOf();
		const req = httpRequest({
			host: '127.0.0.1',
			port,
			agent,
			method: 'POST',
			path: '/reports/page-error',
			headers: { origin: `http://127.0.0.1:${port}`, ...headers }
		});
		const answer = new Promise<{ status: number; from: number | undefined }>((resolve, reject) => {
			req.on('error', reject);
			req.on('response', (res) => {
				const from = res.socket.localPort;
				res.resume();
				res.on('end', () => resolve({ status: res.statusCode ?? 0, from }));
			});
		});
		return { req, answer };
	}

	function send(body: string, headers: Record<string, string | number> = {}) {
		const { req, answer } = open(headers);
		req.end(body);
		return answer;
	}

	const declared = (body: string) => ({ 'content-length': Buffer.byteLength(body) });
	const chunked = { 'transfer-encoding': 'chunked' };

	it.each([
		['a Content-Length', declared],
		['a chunked body', () => chunked]
	])('holds the limit with %s, and the connection stays usable', async (_name, headersFor) => {
		const [fits, over] = [bodyOf(LIMIT), bodyOf(LIMIT + 1)];

		const refused = await send(over, headersFor(over));
		expect(refused).toEqual({ status: 413, from: expect.any(Number) });
		expect(await send(fits, headersFor(fits))).toEqual({ status: 204, from: refused.from });
		expect(reported).toHaveBeenCalledTimes(1);
	});

	it("answers 413, not an error, when adapter-node's own limit refuses the length", async () => {
		const over = 'x'.repeat(ADAPTER_LIMIT + 1);
		const refused = await send(over, declared(over));
		expect(refused).toEqual({ status: 413, from: expect.any(Number) });
		expect(await send(JSON.stringify(VALID))).toEqual({ status: 204, from: refused.from });
		expect((await Promise.all(outcomes)).map((r) => r.status)).toEqual([413, 204]);
	});

	it("answers 413, not an error, when adapter-node's own limit is the lower one", async () => {
		bodySizeLimit = 1024;
		const refused = await send(bodyOf(2048), chunked);
		expect(refused).toEqual({ status: 413, from: expect.any(Number) });
		expect(await send(JSON.stringify(VALID))).toEqual({ status: 204, from: refused.from });
		expect(reported).toHaveBeenCalledTimes(1);
	});

	it('answers 413 while the page is still sending', async () => {
		const { req, answer } = open(chunked);
		req.write('x'.repeat(LIMIT + 1));
		// The request isn't over: the answer can't have waited for the rest.
		const refused = await answer;
		expect(refused.status).toBe(413);
		req.end('x'.repeat(LIMIT * 4));
		// What was left is thrown away, not read as the next request.
		expect(await send(JSON.stringify(VALID))).toEqual({ status: 204, from: refused.from });
	});

	it('settles without an error when the page goes away while sending', async () => {
		const { req, answer } = open(chunked);
		const gone = expect(answer).rejects.toThrow();
		req.write('{"name":"');
		await vi.waitFor(() => expect(outcomes).toHaveLength(1));
		req.destroy();
		await gone;

		expect((await outcomes[0]).status).toBe(400);
		expect(reported).not.toHaveBeenCalled();
	});

	it.each(['application/json', 'text/plain', 'application/x-www-form-urlencoded'])(
		'is behind the local-request guard with %s',
		async (type) => {
			const body = JSON.stringify(VALID);
			const headers = { 'content-type': type };
			const other = { ...headers, origin: 'http://example.com' };
			expect((await send(body, other)).status).toBe(403);
			expect((await send(body, { ...headers, host: 'example.com' })).status).toBe(403);
			expect(outcomes).toEqual([]);

			expect((await send(body, headers)).status).toBe(204);
			expect(reported).toHaveBeenCalledTimes(1);
		}
	);
});
