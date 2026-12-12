// The baseline is a child process with no listener at all: the second child differs from
// it only by observeRejections, so any difference in what it prints or returns is ours.
// Both run plain Node in the mode Electron gives the main process. No Electron starts.
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { observeRejections } from './rejection-observer.ts';

const ROOT = join(import.meta.dirname, '../..');
const MODULE = join(import.meta.dirname, 'rejection-observer.ts');
const MODE = '--unhandled-rejections=warn-with-error-code';
const WARNING = 'UnhandledPromiseRejectionWarning';

const CHILD_TIMEOUT = 30_000;
const TEST_TIMEOUT = 70_000;

const LISTEN_FOR_WARNINGS = `
	let seen = 0;
	process.on('warning', (warning) => {
		const { name, message, code, detail, constructor, stack } = warning;
		process.stderr.write(JSON.stringify({
			name, message, code, detail, type: constructor.name, keys: Object.keys(warning),
			isError: warning instanceof Error, stack: ++seen === 2 ? stack : null
		}) + '\\n');
	});`;

/**
 * Each body runs in a timer, so a stack doesn't depend on how the child was started.
 * reject() remembers the reason, for comparing it with what onRejection was given.
 */
const SCENARIOS = {
	// The contract's reasons.
	'an Error': `reject(new Error('boom'));`,
	'an Error subclass with a code': `
		class ShopError extends Error { name = 'ShopError'; code = 'E_SHOP'; }
		reject(new ShopError('boom'));`,
	'a string': `reject('plain %s text');`,
	undefined: `reject(undefined);`,
	'two in a row': `reject(new Error('first')); reject(new Error('second'));`,
	'two, one after the other': `
		reject(new Error('first'));
		setTimeout(() => reject('second'), 5);`,

	// Other reasons Node has its own text for.
	null: `reject(null);`,
	'a Symbol': `reject(Symbol('tag'));`,
	'a number': `reject(-0);`,
	'a bigint': `reject(10n);`,
	'an empty string': `reject('');`,
	'a multi-line string': `reject('one\\ntwo');`,
	'an object': `reject({ a: 1 });`,
	'an object without a prototype': `reject(Object.create(null));`,
	'an array': `reject([1, 2]);`,
	'a class instance': `reject(new (class Shop {})());`,
	'an object with its own toString': `
		reject({ toString() { process.stderr.write('toString was called'); return 'x'; } });`,
	'a function': `reject(function load(a) { return a; });`,
	'a long function': `reject(function load() { return '${'x'.repeat(200)}'; });`,
	'a class': `reject(class Shop {});`,
	'an error with extra properties': `
		reject(Object.assign(new Error('boom', { cause: new Error('why') }), { extra: { a: 1 } }));`,
	'an error with a message of several lines': `reject(new Error('one\\ntwo'));`,

	// Reasons without a usable stack.
	'an object with a text stack': `reject({ stack: 'made up' });`,
	'an object with an empty stack': `reject({ stack: '' });`,
	'an error whose stack is undefined': `
		const error = new TypeError('boom'); error.stack = undefined; reject(error);`,
	'an object whose stack is an Error': `reject({ stack: new RangeError('inner') });`,
	'an object that inherits its stack': `reject(Object.create(new Error('boom')));`,
	'an object whose stack is a number': `reject({ stack: 5 });`,

	// Node takes the stack of an object only, so a function gets its source printed, its own
	// stack or not. An object without a prototype still counts as one.
	'a function with its own stack': `
		reject(Object.assign(function load(a) { return a; }, { stack: 'made up' }));`,
	'a function whose own stack is a number': `
		reject(Object.assign(function load(a) { return a; }, { stack: 5 }));`,
	'an object without a prototype, with its own stack': `
		reject(Object.assign(Object.create(null), { stack: 'made up' }));`,

	// Hostile reasons.
	'a throwing stack getter': `
		reject(Object.defineProperty(new Error('boom'), 'stack', {
			get() { throw new Error('from the getter'); }
		}));`,
	'a stack getter that throws the second time': `
		let reads = 0;
		reject(Object.defineProperty(new Error('boom'), 'stack', {
			get() { if (++reads > 1) throw new Error('from the getter'); return 'first read'; }
		}));`,
	'throwing name and message getters': `
		const error = new Error('boom'); error.stack = 1;
		const get = () => { throw new Error('from the getter'); };
		reject(Object.defineProperties(error, { name: { get }, message: { get } }));`,
	'a Proxy of an error': `reject(new Proxy(new Error('boom'), {}));`,
	'a Proxy whose every trap throws': `
		const trap = () => { throw new Error('from a trap'); };
		reject(new Proxy({}, new Proxy({}, { get: () => trap })));`,
	'a revoked Proxy': `
		const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); reject(proxy);`,

	// Node's other promise events.
	'handled at once': `reject('boom').catch(() => {});`,
	'handled later': `
		const promise = reject('boom');
		setTimeout(() => promise.catch(() => {}), 5);`,
	'handled later, with a listener for that': `
		process.on('rejectionHandled', (p) => process.stderr.write('handled ' + (p === promise)));
		const promise = reject('boom');
		setTimeout(() => promise.catch(() => {}), 5);`,

	// What a 'warning' listener is given. The first warning's own stack shows who emitted
	// it, so only the second's is compared.
	'a warning listener, an error': `${LISTEN_FOR_WARNINGS} reject(new Error('boom'));`,
	'a warning listener, a string': `${LISTEN_FOR_WARNINGS} reject('boom');`,
	// Same text as without the listener, but a stack that isn't Node's would show here.
	'a warning listener, a function whose own stack is a number': `${LISTEN_FOR_WARNINGS}
		reject(Object.assign(function load(a) { return a; }, { stack: 5 }));`,

	// What the process does with its exit code.
	'an exit code set before': `process.exitCode = 3; reject('boom');`,
	'an exit code set by a later shutdown': `
		reject('boom');
		setTimeout(() => { process.exitCode = 3; }, 5);`,
	'an exit code of 0 set by a later shutdown': `
		reject('boom');
		setTimeout(() => { process.exitCode = 0; }, 5);`,
	'a later process.exit with a code': `
		reject('boom');
		setTimeout(() => process.exit(4), 60);`
} as const;

type Scenario = keyof typeof SCENARIOS;

/** What the child says about itself as it exits. */
type Report = {
	/** Its timer still ran after the rejections. */
	stillRunning: boolean;
	/** Uncaught exceptions, as text. */
	uncaught: string[];
	/** For each onRejection call, which rejected reason it was given; -1 is none of them. */
	calls: number[];
};
type Outcome = { stderr: string; exitCode: unknown; signal: unknown; report: Report };

/** 'none' is the baseline; the others say what onRejection does. */
type Observer = 'none' | 'records' | 'throws' | 'rejects';

const childSource = `
import { writeSync } from 'node:fs';

const [scenario, observer] = process.argv.slice(2);
const reasons = [];
const report = { stillRunning: false, uncaught: [], calls: [] };
// Unlike an 'uncaughtException' listener, the monitor changes nothing.
process.on('uncaughtExceptionMonitor', (error) => report.uncaught.push(String(error)));
// Synchronous: the process is ending.
process.on('exit', () => writeSync(1, JSON.stringify(report)));

function reject(reason) {
	reasons.push(reason);
	return Promise.reject(reason);
}
const onRejection = (reason) => {
	report.calls.push(reasons.findIndex((known) => Object.is(known, reason)));
	if (observer === 'throws') throw new Error('from onRejection');
	if (observer === 'rejects') return Promise.reject(new Error('from onRejection'));
};
const scenarios = {
${Object.entries(SCENARIOS)
	.map(([name, body]) => `${JSON.stringify(name)}: () => {${body}\n}`)
	.join(',\n')}
};

if (observer !== 'none') {
	const { observeRejections } = await import(${JSON.stringify(pathToFileURL(MODULE).href)});
	observeRejections(process, onRejection);
}
setTimeout(() => {
	setTimeout(() => { report.stillRunning = true; }, 30);
	scenarios[scenario]();
});
`;

let dir: string;
let child: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'rejection-observer-'));
	child = join(dir, 'child.mjs');
	writeFileSync(child, childSource);
});

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

function run(scenario: Scenario, observer: Observer, flags: string[] = []): Promise<Outcome> {
	return new Promise((resolve, reject) => {
		const started = execFile(
			process.execPath,
			[MODE, ...flags, child, scenario, observer],
			{
				cwd: dir,
				encoding: 'utf8',
				timeout: CHILD_TIMEOUT,
				// Whoever runs the tests may have set these; each changes what is printed.
				env: {
					...process.env,
					NODE_OPTIONS: '',
					NODE_NO_WARNINGS: '',
					NODE_REDIRECT_WARNINGS: ''
				}
			},
			(error, stdout, stderr) => {
				if (stdout === '') {
					reject(new Error(`the child did not report: ${stderr}`, { cause: error }));
					return;
				}
				resolve({
					// Only the pid and the rejection id may differ.
					stderr: stderr
						.replaceAll(`(node:${started.pid}) `, '(node:PID) ')
						.replace(/\(rejection id: \d+\)/g, '(rejection id: ID)'),
					exitCode: started.exitCode,
					signal: started.signalCode,
					report: JSON.parse(stdout) as Report
				});
			}
		);
	});
}

/** All that must not change. The calls are the one thing the module adds. */
function behaviour({ stderr, exitCode, signal, report }: Outcome) {
	const { stillRunning, uncaught } = report;
	return { stderr, exitCode, signal, stillRunning, uncaught };
}

const count = (text: string, part: string) => text.split(part).length - 1;

describe('the baseline, without a listener', () => {
	it(
		'prints two warnings, keeps running and exits 1',
		async () => {
			const { stderr, ...rest } = await run('an Error', 'none');
			const lines = stderr.split('\n');

			expect(rest).toStrictEqual({
				exitCode: 1,
				signal: null,
				report: { stillRunning: true, uncaught: [], calls: [] }
			});
			expect(count(stderr, `(node:PID) ${WARNING}: `)).toBe(2);
			expect(lines[0]).toBe(`(node:PID) ${WARNING}: Error: boom`);
			expect(lines[1]).toMatch(/^ {4}at .*child\.mjs:\d+:\d+\)$/);
			expect(lines.at(-2)).toMatch(
				/^\(node:PID\) \w+: Unhandled promise rejection\. .*\(rejection id: ID\)$/
			);
		},
		TEST_TIMEOUT
	);

	it('baseline checked for this Electron', () => {
		const { devDependencies } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
			devDependencies: Record<string, string>;
		};
		expect(
			devDependencies.electron,
			'Electron changed. Read again, at the new tag, the unhandled_rejections line in ' +
				'shell/browser/electron_browser_main_parts.cc and, in the Node version its DEPS names, ' +
				'lib/internal/process/promises.js. If rejection-observer.ts still matches, update this version.'
		).toBe('45.6.1');
	});
});

describe('same as without a listener', () => {
	it.each(Object.keys(SCENARIOS) as Scenario[])(
		'%s',
		async (scenario) => {
			const [baseline, observed] = await Promise.all([
				run(scenario, 'none'),
				run(scenario, 'records')
			]);

			expect(behaviour(observed)).toStrictEqual(behaviour(baseline));
			expect(observed.report.uncaught).toStrictEqual([]);
			expect(observed.report.stillRunning).toBe(true);

			// Every reason once, in order, as the very value that was rejected.
			const warned = count(baseline.stderr, '(rejection id: ID)\n');
			const handledLater = count(baseline.stderr, 'PromiseRejectionHandledWarning');
			expect(baseline.report.calls).toStrictEqual([]);
			expect(observed.report.calls).toStrictEqual(
				Array.from({ length: warned - handledLater }, (_, index) => index)
			);
		},
		TEST_TIMEOUT
	);

	it.each([['--no-warnings'], [`--disable-warning=${WARNING}`]])(
		'with %s',
		async (flag) => {
			const [baseline, observed] = await Promise.all([
				run('an Error', 'none', [flag]),
				run('an Error', 'records', [flag])
			]);

			expect(baseline.stderr).toBe('');
			expect(behaviour(observed)).toStrictEqual(behaviour(baseline));
			expect(observed.report.calls).toStrictEqual([0]);
		},
		TEST_TIMEOUT
	);

	it.each(['throws', 'rejects'] as const)(
		'when onRejection %s',
		async (observer) => {
			const [baseline, observed] = await Promise.all([
				run('two in a row', 'none'),
				run('two in a row', observer)
			]);

			expect(behaviour(observed)).toStrictEqual(behaviour(baseline));
			expect(observed.report.calls).toStrictEqual([0, 1]);
		},
		TEST_TIMEOUT
	);
});

// The children can't show a failure inside this process, such as the order of the steps.
describe('the listener', () => {
	type Step = ['warning', string | Error, string?] | ['exit code', unknown] | ['report', unknown];

	function setup(onRejection: (reason: unknown) => void = () => {}) {
		const steps: Step[] = [];
		const proc = Object.assign(new EventEmitter(), {
			// Refuses what the real one refuses.
			emitWarning(warning: string | Error, name?: string) {
				if (typeof warning !== 'string' && !(warning instanceof Error)) throw new TypeError();
				steps.push(name === undefined ? ['warning', warning] : ['warning', warning, name]);
			}
		});
		Object.defineProperty(proc, 'exitCode', {
			set: (code: unknown) => void steps.push(['exit code', code])
		});
		observeRejections(proc as unknown as NodeJS.Process, (reason) => {
			steps.push(['report', reason]);
			onRejection(reason);
		});
		return { proc, steps, raise: (reason: unknown) => proc.emit('unhandledRejection', reason) };
	}
	const explanation = (id: number) =>
		expect.objectContaining({
			name: WARNING,
			message: expect.stringMatching(
				new RegExp(`^Unhandled promise rejection\\. .*\\(rejection id: ${id}\\)$`)
			)
		});

	it('is the only one added', () => {
		const { proc, steps } = setup();

		expect(proc.eventNames()).toStrictEqual(['unhandledRejection']);
		expect(proc.listenerCount('unhandledRejection')).toBe(1);
		expect(steps).toStrictEqual([]);
	});

	it('warns twice, then sets the exit code, then reports, with a running id', () => {
		const { steps, raise } = setup();
		const error = new Error('boom');
		raise(error);
		raise('text');

		expect(steps).toStrictEqual([
			['warning', error.stack, WARNING],
			['warning', explanation(1)],
			['exit code', 1],
			['report', error],
			['warning', 'text', WARNING],
			['warning', explanation(2)],
			['exit code', 1],
			['report', 'text']
		]);
		// The same object, not a copy.
		expect(steps[3][1]).toBe(error);
		expect((steps[1][1] as Error).stack).toBe(error.stack);
	});

	it('falls back to plain text for a stack it cannot read or use', () => {
		const unreadable = Object.defineProperty(new TypeError('boom'), 'stack', {
			get() {
				throw new Error('from the getter');
			}
		});
		const unusable = Object.assign(Object.create(null), { stack: 5 });

		for (const [reason, text] of [
			[unreadable, 'TypeError: boom'],
			[unusable, '[object Object]']
		]) {
			const { steps, raise } = setup();
			expect(() => raise(reason)).not.toThrow();
			expect(steps.slice(0, 3)).toStrictEqual([
				['warning', text, WARNING],
				['warning', explanation(1)],
				['exit code', 1]
			]);
			expect(steps[3][1]).toBe(reason);
		}
	});

	// Stryker can't change the module inside a child, so this pins in this process what the
	// 'a function with its own stack' children compare with Node: its source, never its own
	// stack, and the explanation keeps its own stack. Seen in Node 24.14.0; the children
	// compare with whichever Node runs the tests, not with Electron's 24.23.0.
	it('prints the source of a function with its own stack, as Node does', () => {
		for (const stack of ['made up', 5]) {
			const load = Object.assign(
				function load(a: unknown) {
					return a;
				},
				{ stack }
			);
			const { steps, raise } = setup();
			raise(load);

			expect(steps.slice(0, 3)).toStrictEqual([
				['warning', Function.prototype.toString.call(load), WARNING],
				['warning', explanation(1)],
				['exit code', 1]
			]);
			const warning = steps[1][1] as Error;
			expect(warning.stack).toBe(`${WARNING}: ${warning.message}`);
		}
	});

	it('swallows an error from onRejection', () => {
		const { steps, raise } = setup(() => {
			throw new Error('from onRejection');
		});

		expect(() => raise('text')).not.toThrow();
		expect(steps).toHaveLength(4);
	});
});
