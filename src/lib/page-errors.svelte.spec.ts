// Every test runs page-errors.ts in an iframe of its own, with real errors. That gives it
// a fresh "page load", and the uncaught errors reach only the iframe's window: Vitest
// watches its own window for errors nobody expected, and stops failing the run for them as
// soon as anything there listens for 'error'. Nothing here may listen on that window.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const MODULE = new URL('./page-errors.ts', import.meta.url).href;
const HOOKS = new URL('../hooks.client.ts', import.meta.url).href;
/** Planted wherever private text could be. */
const MARKER = 'plantedmarker';
/** What the test code in the iframe says its file is: a script of a real build. */
const SCRIPT = `${location.origin}/_app/immutable/nodes/1.Ab-c_d.js`;

type PageWindow = Window &
	typeof globalThis & {
		report(error: unknown): void;
		hooks: { handleError(input: { kind: string; error: unknown }): unknown };
	};

/** A file in the browser's list of what the page has loaded. */
type Resource = {
	name: string;
	initiatorType?: string;
	responseStatus?: number;
	contentType?: string;
};

let frame: HTMLIFrameElement;
let bufferSize: MockInstance<Performance['setResourceTimingBufferSize']>;
let win: PageWindow;
const fetched = vi.fn<typeof fetch>();

beforeEach(async () => {
	frame = document.createElement('iframe');
	// Any file of this server will do as the document.
	frame.src = `${MODULE.split('?')[0]}?raw&watch=${MARKER}#${MARKER}`;
	const ready = new Promise((resolve) => frame.addEventListener('load', resolve));
	document.body.append(frame);
	await ready;
	win = frame.contentWindow as PageWindow;
	win.document.title = MARKER;
	win.document.body.textContent = MARKER;
	fetched.mockReset().mockImplementation(async () => new Response(null, { status: 204 }));
	win.fetch = fetched;
	bufferSize = vi.spyOn(win.performance, 'setResourceTimingBufferSize');
	await run(`import(${JSON.stringify(MODULE)}).then((module) => {
		window.report = module.report;
		module.installPageErrors();
	})`);
	loaded({ name: SCRIPT });
});

afterEach(() => {
	frame.remove();
});

/** Runs code in the iframe, as a script of the app's. */
const run = (code: string): unknown => win.eval(`${code}\n//# sourceURL=${SCRIPT}`);

/**
 * Adds files to the iframe's list of what it has loaded, since no build is served here. Each
 * is what the browser really lists for page-errors.ts itself, under another name.
 */
function loaded(...resources: Resource[]): void {
	const real = win.performance.getEntriesByType('resource');
	const imported = real.find(({ name }) => name === MODULE);
	expect(imported).toBeDefined();
	const added = resources.map((resource) => ({ ...imported?.toJSON(), ...resource }));
	win.performance.getEntriesByType = () => [...real, ...added];
}

/** Runs code in a task of its own and waits until the iframe has had its uncaught error. */
async function uncaught(code: string, type = 'error'): Promise<Event> {
	// Added after the module's listener, so it runs after it.
	const event = new Promise<Event>((resolve) =>
		win.addEventListener(type, resolve, { once: true })
	);
	run(`setTimeout(() => { ${code} })`);
	return event;
}

/** Lets everything already started in the iframe finish, its unhandled rejections included. */
async function settled(): Promise<void> {
	for (let i = 0; i < 3; i++) await new Promise((resolve) => win.setTimeout(resolve));
}

const bodies = () => fetched.mock.calls.map(([, init]) => String(init?.body));

/** The one body posted, parsed. */
function posted(): { name: string; stack: string } {
	expect(fetched).toHaveBeenCalledTimes(1);
	return JSON.parse(bodies()[0]);
}

/** Reports what the code in the iframe evaluates to, and gives the body. */
function reported(expression: string): { name: string; stack: string } {
	fetched.mockClear();
	win.report(run(`(${expression})`));
	return posted();
}

const FRAME = /^ {4}at http:\/\/[\w.:]+\/_app\/immutable\/nodes\/1\.Ab-c_d\.js:\d+:\d+$/;

function expectFrames(stack: string) {
	expect(stack).not.toBe('');
	for (const line of stack.split('\n')) expect(line).toMatch(FRAME);
}

describe('what is posted', () => {
	it('one thrown error, one post', async () => {
		await uncaught(`function load() { throw new TypeError('${MARKER}'); } load();`);
		const { name, stack } = posted();
		expect(name).toBe('TypeError');
		expectFrames(stack);
		expect(stack).not.toContain('load');
	});

	it('one rejected promise, one post', async () => {
		await uncaught(`Promise.reject(new RangeError('${MARKER}'))`, 'unhandledrejection');
		const { name, stack } = posted();
		expect(name).toBe('RangeError');
		expectFrames(stack);
	});

	it('one handleError call, one post', async () => {
		vi.spyOn(win.console, 'error').mockImplementation(() => {});
		await run(`import(${JSON.stringify(HOOKS)}).then((module) => { window.hooks = module; })`);
		const error = run(`new SyntaxError('${MARKER}')`);
		win.hooks.handleError({ kind: 'unknown', error });
		const { name, stack } = posted();
		expect(name).toBe('SyntaxError');
		expectFrames(stack);
	});

	it('the same error object is posted once, whoever sees it', async () => {
		await uncaught(`window.same = new Error('a'); throw window.same;`);
		await uncaught(`Promise.reject(window.same)`, 'unhandledrejection');
		win.report(run('window.same'));
		expect(fetched).toHaveBeenCalledTimes(1);

		win.report(run(`new Error('a')`));
		expect(fetched).toHaveBeenCalledTimes(2);
	});

	it.each([
		['error', `new Error('a')`],
		['plain object', `{}`],
		['function', `function () {}`],
		['array', `[]`]
	])('the same %s is posted once, whoever sees it', async (_kind, expression) => {
		run(`window.same = (${expression})`);
		await uncaught(`throw window.same`);
		await uncaught(`Promise.reject(window.same)`, 'unhandledrejection');
		win.report(run('window.same'));
		win.report(run('window.same'));
		expect(fetched).toHaveBeenCalledTimes(1);

		win.report(run(`(${expression})`));
		expect(fetched).toHaveBeenCalledTimes(2);
	});

	it('document.all is posted once: an object, though typeof calls it undefined', async () => {
		// Thrown, it is lost like null (event.error == null), so it comes as a rejection.
		await uncaught(`Promise.reject(document.all)`, 'unhandledrejection');
		win.report(run('document.all'));
		expect(fetched).toHaveBeenCalledTimes(1);
	});

	it('goes to our own endpoint, with the cookie, and outlives the page', () => {
		win.report(run(`new Error('a')`));
		expect(fetched).toHaveBeenCalledExactlyOnceWith('/reports/page-error', {
			method: 'POST',
			credentials: 'same-origin',
			keepalive: true,
			headers: { 'content-type': 'application/json' },
			body: expect.any(String)
		});
	});

	it('has a name and a stack, and nothing of the page', () => {
		const body = reported(`new Error('${MARKER}')`);
		expect(Object.keys(body)).toEqual(['name', 'stack']);
		expect(win.location.href).toContain(MARKER);
		expect(bodies()[0]).not.toContain(MARKER);
	});

	it('listens once, however often it is installed', async () => {
		await run(`import(${JSON.stringify(MODULE)}).then((module) => module.installPageErrors())`);
		await uncaught(`throw 'text'`);
		expect(fetched).toHaveBeenCalledTimes(1);
	});

	it('leaves the browser to print the error', async () => {
		expect((await uncaught(`throw new Error('a')`)).defaultPrevented).toBe(false);
		const rejection = await uncaught(`Promise.reject(new Error('a'))`, 'unhandledrejection');
		expect(rejection.defaultPrevented).toBe(false);
	});
});

describe('the header', () => {
	const frameLike = `    at ${MARKER} (${location.origin}/_app/x.js:1:2)`;
	const frameLikeFile = `    at ${location.origin}/_app/${MARKER}.js:1:2`;

	it.each([
		['one line', MARKER],
		['\\n', `a\n${MARKER}`],
		['\\r\\n', `a\r\n${MARKER}`],
		['\\r', `a\r${MARKER}`],
		['U+2028 and U+2029', `a\u2028${MARKER}\u2029${MARKER}`],
		['a line break at the end', `${MARKER}\n`],
		['several line breaks at the end', `${MARKER}\r\n\n\n`],
		['a line break at the start', `\n${MARKER}`],
		['": "', `a: ${MARKER}: b`],
		['a frame', frameLike],
		['frames with a function', `a\n${frameLike}\n${frameLike}`],
		['frames with a file', `a\n${frameLikeFile}`],
		['nothing but frames', `\n${frameLike}\n${frameLikeFile}`],
		['a frame and a line break', `a\n${frameLike}\n`],
		['a header of its own', `Error: ${MARKER}\n${frameLike}`]
	])('is cut off whole: a message with %s', (_name, message) => {
		const { stack } = reported(`new TypeError(${JSON.stringify(message)})`);
		expectFrames(stack);
		expect(bodies()[0]).not.toContain(MARKER);
	});

	it.each([
		['an empty message', `new Error('')`, 'Error'],
		['no message', `new TypeError()`, 'TypeError'],
		['a class without a name', `new (class ${MARKER} extends TypeError {})('a')`, 'TypeError'],
		[
			'a class with its own name',
			`new (class extends Error { constructor() { super('a'); this.name = '${MARKER}'; } })()`,
			'Error'
		],
		[
			'a name on the prototype',
			`(() => { class A extends Error {} A.prototype.name = '${MARKER}'; return new A('a'); })()`,
			'Error'
		],
		['a cause', `new Error('a', { cause: new Error('${MARKER}') })`, 'Error'],
		[
			'an AggregateError',
			`new AggregateError([new Error('${MARKER}')], 'a', { cause: '${MARKER}' })`,
			'AggregateError'
		]
	])('is cut off: %s', (_case, expression, name) => {
		const body = reported(expression);
		expect(body.name).toBe(name);
		expectFrames(body.stack);
		expect(bodies()[0]).not.toContain(MARKER);
	});

	// V8 may write the header when the stack is first read, so each of these reads it first.
	const changed = (message: string, change: string) =>
		`(() => { const error = new Error(${JSON.stringify(message)}); error.stack; ${change}; return error; })()`;

	it.each([
		['message replaced', changed(`a\n${frameLike}`, `error.message = 'b'`)],
		['message cleared', changed(`a\n${frameLike}`, `error.message = ''`)],
		['message made longer', changed(frameLike, `error.message += 'b'`)],
		['message cut inside a line', changed(`ab\n${frameLike}`, `error.message = 'a'`)],
		[
			'message cut before a line that is no frame',
			changed(`a\n${frameLike}\n${MARKER}`, `error.message = 'a'`)
		],
		[
			'message cut before frames, one with a \\r at its end',
			changed(`a\n${frameLike}\r\n${frameLike}`, `error.message = 'a'`)
		],
		['message no longer text', changed(frameLike, `error.message = { toString: () => 'a' }`)],
		['name replaced', changed(frameLike, `error.name = 'TypeError'`)],
		['name cleared', changed(frameLike, `error.name = ''`)],
		['name and message cleared', changed(frameLike, `error.name = error.message = ''`)],
		['stack replaced', changed('a', `error.stack = ${JSON.stringify(frameLike)}`)],
		['stack no longer text', changed('a', `error.stack = [${JSON.stringify(frameLike)}]`)],
		['stack removed', changed('a', `error.stack = undefined`)],
		['text after the frames', changed('a', `error.stack += '\\nCaused by: ${MARKER}'`)],
		[
			'message cleared, and a name that was always empty',
			`(() => { class A extends Error {} A.prototype.name = ''; const error = new A(${JSON.stringify(`\n${frameLike}`)}); error.stack; error.message = ''; return error; })()`
		],
		[
			'a function name with a line break',
			`({ 'a\\n${MARKER}': () => new Error('a') })['a\\n${MARKER}']()`
		]
	])('is not certain, so no stack: %s', (_name, expression) => {
		expect(reported(expression).stack).toBe('');
		expect(bodies()[0]).not.toContain(MARKER);
	});

	it('never lets a message through that changed before the stack was first read', () => {
		// This V8 has the message in the header from the start. One that puts it there at the
		// first read would give the frames of the error; that is just as safe, but look again.
		const error = `new Error(${JSON.stringify(`a\n${frameLike}\n${MARKER}`)})`;
		expect(reported(`Object.assign(${error}, { message: 'a' })`)).toEqual({
			name: 'Error',
			stack: ''
		});
	});

	// What is left has the form of a genuine stack.
	const cutBack = (line: string) => changed(`a\n${line}`, `error.message = 'a'`);

	it.each([
		['a function name', frameLike],
		['a file name', frameLikeFile],
		['a query', `    at ${SCRIPT}?${MARKER}:1:2`]
	])('a message cut back to just before a frame leaves nothing of it: %s', (_name, line) => {
		const { stack } = reported(cutBack(line));
		expectFrames(stack);
		// As many as the error itself has: the planted one is gone, not only its words.
		const own = reported(`(() => { return new Error('a'); })()`).stack;
		expect(stack.split('\n')).toHaveLength(own.split('\n').length);
		expect(stack).not.toContain(MARKER);
	});

	it.each([
		`    at ${MARKER} (${SCRIPT}:77:88)`,
		`    at async ${MARKER}.${MARKER} [as ${MARKER}] (${SCRIPT}:77:88)`,
		`    at ${MARKER} ${SCRIPT}:77:88`
	])('a message cut back to a frame in a loaded script leaves its location only: %s', (line) => {
		const [first, ...rest] = reported(cutBack(line)).stack.split('\n');
		expect(first).toBe(`    at ${SCRIPT}:77:88`);
		expectFrames(rest.join('\n'));
		expect(bodies()[0]).not.toContain(MARKER);
	});
});

describe('the frames', () => {
	const withStack = (lines: string[]) =>
		`Object.assign(new Error('a'), { stack: ${JSON.stringify(['Error: a', ...lines].join('\n'))} })`;
	const at = (place: string) => `    at ${place}`;
	const { origin } = location;

	it.each([
		['with a function', `a (${SCRIPT}:1:2)`],
		['with a method', `async Object.b [as c] (${SCRIPT}:1:2)`],
		['alone', `${SCRIPT}:1:2`],
		['alone and async', `async ${SCRIPT}:1:2`]
	])('are sent as their location: %s', (_name, place) => {
		expect(reported(withStack([at(place)])).stack).toBe(at(`${SCRIPT}:1:2`));
	});

	it.each([
		["the page's address", `${origin}/watches/1?q=${MARKER}:1:2`],
		["the page's address with a function", `a (${origin}/${MARKER}:1:2)`],
		['a script that is not loaded', `a (${origin}/_app/immutable/nodes/2.js:1:2)`],
		['a loaded script with a query', `a (${SCRIPT}?${MARKER}:1:2)`],
		['a loaded script with a hash', `a (${SCRIPT}#${MARKER}:1:2)`],
		['a loaded script with more after it', `a (${SCRIPT}:1:2)${MARKER}`],
		['a loaded script with a third number', `a (${SCRIPT}:1:2:3)`],
		['the start of its address', `a (${SCRIPT.slice(0, -1)}:1:2)`],
		['another origin', `a (https://${MARKER}.example.com/_app/immutable/nodes/1.Ab-c_d.js:1:2)`],
		['an eval in it', `eval (eval at ${MARKER} (${SCRIPT}:1:2), <anonymous>:1:2)`],
		['no place', 'new Promise (<anonymous>)'],
		['text', MARKER],
		['a line with six digits', `a (${SCRIPT}:100000:2)`],
		['a column with six digits', `a (${SCRIPT}:1:100000)`],
		['a long number', `a (${SCRIPT}:1:${'12'.repeat(6)})`],
		['line 0', `a (${SCRIPT}:0:2)`],
		['a column with a leading zero', `a (${SCRIPT}:1:02)`],
		['digits of another script', `a (${SCRIPT}:1:${String.fromCharCode(0x662)})`],
		['no column', `a (${SCRIPT}:1)`]
	])('are dropped without the others: %s', (_name, place) => {
		const { stack } = reported(withStack([at(place), at(`b (${SCRIPT}:99999:99999)`)]));
		expect(stack).toBe(at(`${SCRIPT}:99999:99999`));
	});

	const OTHER = `${origin}/_app/immutable/chunks/b.js`;

	it.each<[string, Resource]>([
		['imported', { name: OTHER }],
		['preloaded', { name: OTHER, initiatorType: 'other' }]
	])('count a script as loaded that was %s', (_name, resource) => {
		loaded(resource);
		expect(reported(withStack([at(`a (${OTHER}:1:2)`)])).stack).toBe(at(`${OTHER}:1:2`));
	});

	it.each<[string, Resource]>([
		['failed', { name: OTHER, responseStatus: 404 }],
		['has no status', { name: OTHER, responseStatus: 0 }],
		['is no JavaScript', { name: OTHER, contentType: 'text/html' }],
		['was only fetched', { name: OTHER, initiatorType: 'fetch' }],
		['was an image', { name: OTHER, initiatorType: 'img' }],
		['has a query', { name: `${OTHER}?${MARKER}` }],
		['is outside the build', { name: `${origin}/${MARKER}.js` }],
		['is from another origin', { name: OTHER.replace(origin, 'https://example.com') }],
		[
			'is from another port',
			{ name: OTHER.replace(/:\d/, (digit) => (digit === ':1' ? ':2' : ':1')) }
		],
		['has no script name', { name: `${origin}/_app/${MARKER}` }]
	])('do not count a file as a loaded script that %s', (_name, resource) => {
		loaded(resource);
		expect(reported(withStack([at(`a (${resource.name}:1:2)`)])).stack).toBe('');
	});

	it('are still found after the browser would have stopped listing files', () => {
		expect(bufferSize).toHaveBeenCalledExactlyOnceWith(10_000);
	});

	it('are none when the list cannot be read', () => {
		win.performance.getEntriesByType = () => {
			throw new Error(MARKER);
		};
		expect(reported(`new TypeError('a')`)).toEqual({ name: 'Error', stack: '' });
	});

	it('are at most 8 KB, in whole lines, innermost first', () => {
		const lines = Array.from({ length: 400 }, (_, i) => at(`${SCRIPT}:${i + 1}:1`));
		const { stack } = reported(withStack(lines));
		const kept = stack.split('\n');
		expect(kept).toEqual(lines.slice(0, kept.length));
		expect(new Blob([stack]).size).toBeLessThanOrEqual(8 * 1024);
		expect(new Blob([stack]).size).toBeGreaterThan(8 * 1024 - 200);
		expect(new Blob([bodies()[0]]).size).toBeLessThanOrEqual(16 * 1024);
	});
});

describe('the name', () => {
	it.each([MARKER, `${MARKER}Error`, `TypeError\n${MARKER}`, '', 'SuppressedError'])(
		"%j is sent as Error: it isn't one main takes",
		(name) => {
			expect(
				reported(`Object.assign(new Error('a'), { name: ${JSON.stringify(name)} })`).name
			).toBe('Error');
		}
	);

	// PAGE_ERROR_NAMES in src/desktop/report-event.ts, which nothing here may import.
	it.each([
		'Error',
		'AggregateError',
		'EvalError',
		'RangeError',
		'ReferenceError',
		'SyntaxError',
		'TypeError',
		'URIError'
	])('%s is sent: main takes it', (name) => {
		expect(reported(`Object.assign(new Error('a'), { name: '${name}' })`).name).toBe(name);
	});
});

describe('a value that is not an error', () => {
	const BLANK = { name: 'Error', stack: '' };
	const fake = `{ name: 'TypeError', message: '${MARKER}', stack: 'TypeError: ${MARKER}\\n    at ${MARKER} (${SCRIPT}:1:2)' }`;

	it.each([
		['text', `'${MARKER}'`],
		['a number', '1'],
		['undefined', 'undefined'],
		['null', 'null'],
		['a registered symbol', `Symbol.for('${MARKER}')`],
		['a function', `function ${MARKER}() {}`],
		['an object like an error', fake],
		[
			'an object with the prototype of one',
			`Object.assign(Object.create(Error.prototype), ${fake})`
		],
		['a Proxy of an error', `new Proxy(new Error('${MARKER}'), {})`],
		[
			'a revoked Proxy',
			`(() => { const { proxy, revoke } = Proxy.revocable(new Error('${MARKER}'), {}); revoke(); return proxy; })()`
		]
	])('is posted without anything of it: %s', (_name, expression) => {
		expect(reported(expression)).toEqual(BLANK);
	});

	it('a DOMException is an error, but its name is not sent', () => {
		expect(reported(`new DOMException('${MARKER}', 'AbortError')`).name).toBe('Error');
		expect(bodies()[0]).not.toContain(MARKER);
	});

	it('thrown or rejected, it is posted once each time, for it has no identity', async () => {
		await uncaught(`throw '${MARKER}'`);
		await uncaught(`throw '${MARKER}'`);
		await uncaught(`Promise.reject()`, 'unhandledrejection');
		expect(bodies().map((body) => JSON.parse(body))).toEqual([BLANK, BLANK, BLANK]);
	});

	it.each([
		['text', `'a'`],
		['number', '1'],
		['bigint', '1n'],
		['boolean', 'true'],
		['symbol', `Symbol('a')`],
		['registered symbol', `Symbol.for('a')`],
		['null', 'null'],
		['undefined', 'undefined']
	])('the same %s is posted each time it is reported, up to 10', (_kind, expression) => {
		const value = run(`(${expression})`);
		for (let i = 0; i < 10; i++) win.report(value);
		expect(bodies().map((body) => JSON.parse(body))).toEqual(Array(10).fill(BLANK));
		win.report(value);
		expect(fetched).toHaveBeenCalledTimes(10);
	});

	it.each(['name', 'message', 'stack'])('a %s that throws when read', async (key) => {
		const getter = `{ get() { throw new Error('${MARKER}'); } }`;
		await uncaught(`throw Object.defineProperty(new Error('a'), '${key}', ${getter})`);
		await settled();
		expect(posted()).toEqual(BLANK);
	});

	it('every property is read once', () => {
		const { name, stack } = reported(`(() => {
			const error = new Error('a');
			window.reads = [];
			const once = (key, first) => Object.defineProperty(error, key, {
				get() {
					window.reads.push(key);
					return window.reads.filter((read) => read === key).length === 1 ? first : '${MARKER}';
				}
			});
			once('name', 'RangeError');
			once('message', 'b');
			once('stack', 'RangeError: b\\n    at c (${SCRIPT}:1:2)');
			return error;
		})()`);
		expect(run('window.reads.sort().join()')).toBe('message,name,stack');
		expect(name).toBe('RangeError');
		expect(stack).toBe(`    at ${SCRIPT}:1:2`);
	});
});

describe('what is no error of the app', () => {
	it.each([
		[
			"another origin's script",
			`new ErrorEvent('error', { message: 'Script error.', error: null })`
		],
		['a notice of the browser', `new ErrorEvent('error', { message: 'ResizeObserver ${MARKER}' })`],
		['a plain event', `new Event('error', { bubbles: true })`]
	])('%s is not posted', (_name, event) => {
		run(`window.dispatchEvent(${event})`);
		run(`document.body.dispatchEvent(${event})`);
		expect(fetched).not.toHaveBeenCalled();
	});

	it('an image that fails to load is not posted', async () => {
		const image = win.document.createElement('img');
		const failed = new Promise((resolve) => image.addEventListener('error', resolve));
		image.src = 'data:image/png;base64,AAAA';
		win.document.body.append(image);
		await failed;
		await settled();
		expect(fetched).not.toHaveBeenCalled();
	});
});

describe('a post that fails', () => {
	it.each<[string, () => void]>([
		['rejects', () => fetched.mockImplementation(() => Promise.reject(run(`new Error('a')`)))],
		[
			'throws',
			() =>
				fetched.mockImplementation(() => {
					throw run(`new Error('a')`);
				})
		],
		['answers 500', () => fetched.mockResolvedValue(new Response('no', { status: 500 }))],
		['answers 413', () => fetched.mockResolvedValue(new Response(null, { status: 413 }))]
	])('is dropped in silence: fetch %s', async (_name, prepare) => {
		prepare();
		const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
			vi.spyOn(win.console, level)
		);
		const others = vi.fn();
		win.addEventListener('unhandledrejection', others);
		await uncaught(`throw new Error('a')`);
		win.addEventListener('error', others);
		await settled();
		expect(fetched).toHaveBeenCalledTimes(1);
		expect(others).not.toHaveBeenCalled();
		for (const log of logs) expect(log).not.toHaveBeenCalled();
	});

	it('is dropped in silence: no fetch at all', async () => {
		const others = vi.fn();
		Object.assign(win, { fetch: undefined });
		win.addEventListener('unhandledrejection', others);
		expect(() => win.report(run(`new Error('a')`))).not.toThrow();
		await settled();
		expect(others).not.toHaveBeenCalled();
	});

	it('counts: 10 in one page load, text and errors together, delivered or not', async () => {
		fetched.mockImplementation(() => Promise.reject(run(`new Error('a')`)));
		for (let i = 0; i < 5; i++) {
			win.report(run(`new Error('a')`));
			win.report('a');
		}
		await settled();
		expect(fetched).toHaveBeenCalledTimes(10);
		await uncaught(`throw new Error('a')`);
		win.report('a');
		await settled();
		expect(fetched).toHaveBeenCalledTimes(10);
	});
});
