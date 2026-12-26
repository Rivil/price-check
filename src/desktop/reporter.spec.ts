// That nothing is sent without a "yes", and what happens to each error and check
// (07-error-reporting c-1, c-3, c-4, c-5, c-9, c-10, c-11, c-13). Every path, name and
// product here is made up.
//
// Most of it runs on fakes, which can withdraw consent or fail at an exact point. The
// last two blocks use the real consent, limits, log and client against the fake report
// server on loopback.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReportErrorSource, SettledCheck } from '#lib/server/report-bridge.ts';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import { parseReportAddress } from './report-address.ts';
import { createReportClient, type ReportClient } from './report-client.ts';
import { createReportConsent, type ReportAnswer, type ReportConsent } from './report-consent.ts';
import { allKeyPaths, REPORT_KEYS, type ReportEvent } from './report-event.ts';
import { createReportLimits, reportStreakKey, type ReportLimits } from './report-limits.ts';
import { createReportLog, type ReportLog } from './report-log.ts';
import { createReporter, type ReporterContext } from './reporter.ts';
import { startReportServer, type ReportServerMode } from './testing/report-server.ts';

// Still random; a spy, so that a test can compare the ids with what it returned.
vi.mock('node:crypto', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:crypto')>();
	return { ...actual, randomBytes: vi.fn(actual.randomBytes) };
});

const ORIGIN = 'http://127.0.0.1:4321';
const NOW = new Date('2026-01-02T03:04:05.678Z');
const MARKER = 'marker-in-error-text';
const FAILED = '[desktop] an error report could not be made or sent';

const SOURCES: ReportErrorSource[] = ['main', 'server', 'page', 'scheduler', 'updater'];
const REPORTED = ['blocked', 'parse_failed', 'fetch_failed'] as const;
const NOT_REPORTED = ['unavailable', 'not_found', 'variant_required', 'unsupported'] as const;

type Failure = Extract<SettledCheck, { ok: false }>;

const failure = (over: Partial<Failure> = {}): Failure => ({
	ok: false,
	watchId: 'w1',
	shop: 'amazon-uk',
	productId: 'B000TEST01',
	reason: 'blocked',
	stage: 'wall',
	...over
});

/** An error with made-up frames. */
function thrown(...frames: string[]): Error {
	const error = new Error(MARKER);
	error.stack = [`Error: ${MARKER}`, ...frames].join('\n');
	return error;
}

const CONTEXT: ReporterContext = {
	appVersion: '0.2.0',
	os: 'linux',
	arch: 'x64',
	appRoot: '/opt/app/resources/app.asar',
	serverCwd: '/opt/app/resources/app.asar.unpacked',
	pageOrigin: () => ORIGIN,
	now: () => NOW
};

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** A consent that changes at once, with no file behind it. */
function fakeConsent(answer: ReportAnswer) {
	let current = answer;
	const listeners: (() => void)[] = [];
	return {
		answer: () => current,
		granted: vi.fn(() => current === 'yes'),
		set: vi.fn(async (next: 'yes' | 'no') => {
			const withdrawn = next === 'no' && current !== 'no';
			current = next;
			if (withdrawn) for (const listener of listeners) listener();
			return true;
		}),
		onWithdrawn: (listener: () => void) => void listeners.push(listener)
	} satisfies ReportConsent;
}

type Over = {
	answer?: ReportAnswer;
	client?: ReportClient | null;
	limits?: Partial<ReportLimits>;
	log?: Partial<ReportLog>;
	context?: Partial<ReporterContext>;
};

/** A reporter on fakes that allow everything, with consent unless told otherwise. */
function setup({ answer = 'yes', client, limits, log, context }: Over = {}) {
	const consent = fakeConsent(answer);
	const logged: ReportEvent[] = [];
	const sent: { event: ReportEvent; signal: AbortSignal }[] = [];
	const send = vi.fn<ReportClient['send']>(async (event, signal) => {
		sent.push({ event, signal });
		return 'sent';
	});
	const fakeLimits = {
		reserve: vi.fn(limits?.reserve ?? (() => true)),
		succeeded: vi.fn(limits?.succeeded ?? (() => undefined))
	};
	const reporter = createReporter({
		consent,
		limits: fakeLimits,
		log: {
			add: (event) => void logged.push(event),
			text: () => JSON.stringify(logged),
			flush: async () => undefined,
			...log
		},
		client: client === undefined ? { send } : client,
		context: { ...CONTEXT, ...context }
	});
	return { reporter, consent, limits: fakeLimits, logged, sent, send };
}

type Setup = ReturnType<typeof setup>;

/** Everything that can be reported, once each. */
const REPORTS: [string, (reporter: Setup['reporter']) => void][] = [
	...SOURCES.map((source): (typeof REPORTS)[number] => [
		`an error from ${source}`,
		(reporter) => reporter.reportError(source, thrown())
	]),
	...REPORTED.map((reason): (typeof REPORTS)[number] => [
		`a ${reason} check`,
		(reporter) => reporter.checkSettled(failure({ reason }))
	])
];

const framesOf = (event: ReportEvent) => event.exception?.values[0].stacktrace?.frames;

describe('no consent, no send', () => {
	it.each(REPORTS)('%s', async (_, report) => {
		const without: [string, Setup][] = [
			['unset', setup({ answer: 'unset' })],
			['no', setup({ answer: 'no' })],
			['withdrawn', setup({ answer: 'yes' })]
		];
		await without[2][1].reporter.setAnswer('no');
		for (const [state, { reporter, send, limits, logged }] of without) {
			report(reporter);
			expect(send, state).not.toHaveBeenCalled();
			expect(limits.reserve, state).not.toHaveBeenCalled();
			expect(logged, state).toHaveLength(1);
		}

		const withConsent = setup({ answer: 'unset' });
		await withConsent.reporter.setAnswer('yes');
		report(withConsent.reporter);
		expect(withConsent.send).toHaveBeenCalledOnce();
		expect(withConsent.limits.reserve).toHaveBeenCalledOnce();
	});

	it('never sends later what was recorded before the yes', async () => {
		const { reporter, sent, logged } = setup({ answer: 'unset' });
		const early = thrown();
		reporter.reportError('main', early);
		reporter.checkSettled(failure());
		await reporter.setAnswer('yes');
		expect(sent).toEqual([]);

		// Seen before the yes, so it happened before it, whoever passes it on now.
		reporter.reportError('server', early);
		expect(sent).toEqual([]);
		expect(logged).toHaveLength(2);

		reporter.reportError('updater', thrown());
		expect(sent.map(({ event }) => event.tags.source)).toEqual(['updater']);
	});
});

describe('withdrawal stops a report being prepared', () => {
	it('while the event is built', () => {
		const { reporter, consent, send, limits, logged } = setup();
		const error = Object.defineProperty(thrown(), 'code', {
			get: () => void consent.set('no')
		});
		reporter.reportError('main', error);
		expect(logged).toHaveLength(1);
		expect(limits.reserve).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
	});

	it('while the limits are asked', () => {
		const { reporter, consent, send, limits } = setup({
			limits: { reserve: () => (void consent.set('no'), true) }
		});
		reporter.reportError('main', thrown());
		reporter.checkSettled(failure());
		expect(limits.reserve).toHaveBeenCalledOnce();
		expect(send).not.toHaveBeenCalled();
	});

	it('checks last thing before the send, in the same tick', () => {
		const order: string[] = [];
		const { reporter, consent } = setup({
			log: { add: () => void order.push('log') },
			limits: { reserve: () => (order.push('reserve'), true) },
			client: {
				send: async () => {
					order.push('send');
					return 'sent';
				}
			}
		});
		consent.granted.mockImplementation(() => {
			order.push('granted');
			return true;
		});
		reporter.reportError('main', thrown());
		// Read without awaiting: a send put off by even one microtask is not in the list.
		expect(order).toEqual(['log', 'granted', 'reserve', 'granted', 'send']);
	});

	it('aborts every send under way, and none that comes after a new yes', async () => {
		const signals: AbortSignal[] = [];
		const { reporter } = setup({
			client: { send: (_, signal) => (signals.push(signal), new Promise(() => undefined)) }
		});
		reporter.reportError('main', thrown());
		reporter.checkSettled(failure());
		expect(signals.map(({ aborted }) => aborted)).toEqual([false, false]);

		const no = reporter.setAnswer('no');
		// Before setAnswer's promise settles.
		expect(signals.map(({ aborted }) => aborted)).toEqual([true, true]);
		const yes = reporter.setAnswer('yes');
		await Promise.all([no, yes]);
		reporter.reportError('main', thrown());
		expect(signals.map(({ aborted }) => aborted)).toEqual([true, true, false]);

		await reporter.setAnswer('no');
		expect(signals[2].aborted).toBe(true);
	});

	it('a no before anything was sent does not abort the first send after a yes', async () => {
		const { reporter, sent } = setup({ answer: 'unset' });
		await reporter.setAnswer('no');
		await reporter.setAnswer('yes');
		reporter.reportError('main', thrown());
		expect(sent.map(({ signal }) => signal.aborted)).toEqual([false]);
	});
});

describe('reportError', () => {
	it('takes one error object once, whatever the source, and equal errors each', () => {
		const { reporter, sent, logged } = setup();
		const error = Object.freeze(thrown());
		reporter.reportError('updater', error);
		reporter.reportError('updater', error);
		reporter.reportError('main', error);
		expect(sent).toHaveLength(1);
		expect(logged).toHaveLength(1);

		const [first, second] = [thrown(), thrown()];
		expect(first).toStrictEqual(second);
		reporter.reportError('updater', first);
		reporter.reportError('updater', second);
		expect(sent).toHaveLength(3);
	});

	it('asks the limits for the source, without a streak', () => {
		const { reporter, limits } = setup();
		for (const source of SOURCES) reporter.reportError(source, thrown());
		expect(limits.reserve.mock.calls).toEqual(
			SOURCES.map((source) => [{ kind: source, streakKey: null }])
		);
	});

	it('sends nothing the limits refuse, but keeps it', () => {
		const { reporter, send, logged } = setup({ limits: { reserve: () => false } });
		reporter.reportError('main', thrown());
		reporter.checkSettled(failure());
		expect(send).not.toHaveBeenCalled();
		expect(logged).toHaveLength(2);
	});

	it('takes anything that can be thrown', () => {
		const { reporter, sent } = setup();
		const revoked = Proxy.revocable({}, {});
		revoked.revoke();
		const trap = () => {
			throw new Error(MARKER);
		};
		const hostile: unknown[] = [
			revoked.proxy,
			new Proxy(new Error(MARKER), { get: trap, has: trap, getPrototypeOf: trap, ownKeys: trap }),
			{
				get name() {
					return trap();
				},
				get stack() {
					return trap();
				}
			},
			Object.freeze({}),
			() => MARKER,
			Object.create(null)
		];
		const primitives = [undefined, null, MARKER, MARKER, 7, 7n, true, Symbol(MARKER)];
		for (const error of [...hostile, ...hostile, ...primitives]) {
			expect(reporter.reportError('main', error)).toBeUndefined();
		}
		// Each object once, although it came twice; primitives every time.
		expect(sent).toHaveLength(hostile.length + primitives.length);
		expect(JSON.stringify(sent)).not.toContain(MARKER);
		expect(warn).not.toHaveBeenCalled();
	});

	it('page frames use the live origin', () => {
		let origin: string | null = null;
		const { reporter, sent } = setup({ context: { pageOrigin: () => origin } });
		const frame = `    at http://127.0.0.1:4321/_app/immutable/chunks/CdNqyi1B.js:1:200`;
		reporter.reportError('page', thrown(frame));
		origin = ORIGIN;
		reporter.reportError('page', thrown(frame));
		reporter.reportError('main', thrown(frame));
		expect(sent.map(({ event }) => framesOf(event))).toEqual([
			undefined,
			[{ filename: '_app/immutable/chunks/CdNqyi1B.js', lineno: 1, colno: 200 }],
			undefined
		]);
	});

	it('reports without page frames when the origin cannot be read', () => {
		const { reporter, sent } = setup({
			context: {
				pageOrigin: () => {
					throw new Error(MARKER);
				}
			}
		});
		reporter.reportError('page', thrown(`    at ${ORIGIN}/_app/immutable/chunks/CdNqyi1B.js:1:2`));
		reporter.checkSettled(failure());
		expect(sent.map(({ event }) => framesOf(event))).toEqual([undefined, undefined]);
		expect(sent).toHaveLength(2);
	});

	it("keeps a packaged server error's frames", () => {
		const { reporter, sent } = setup();
		reporter.reportError(
			'server',
			thrown('    at load (../app.asar/src/routes/settings/+page.server.ts:3:4)')
		);
		expect(framesOf(sent[0].event)).toEqual([
			{ filename: 'src/routes/settings/+page.server.ts', function: 'load', lineno: 3, colno: 4 }
		]);
	});
});

describe('checkSettled', () => {
	it.each(REPORTED)('sends and logs %s, with its streak', (reason) => {
		const { reporter, sent, logged, limits } = setup();
		reporter.checkSettled(failure({ reason, stage: 'parse' }));
		expect(sent.map(({ event }) => event.tags)).toEqual([
			{
				kind: reason,
				stage: 'parse',
				shop: 'amazon-uk',
				asin: 'B000TEST01',
				os: 'linux',
				arch: 'x64'
			}
		]);
		expect(logged).toHaveLength(1);
		expect(limits.reserve.mock.calls).toEqual([
			[{ kind: reason, streakKey: reportStreakKey('w1', reason, 'parse') }]
		]);
	});

	it.each(NOT_REPORTED)('neither sends nor logs %s', (reason) => {
		const { reporter, send, logged, limits } = setup();
		reporter.checkSettled(failure({ reason }));
		expect(send).not.toHaveBeenCalled();
		expect(logged).toEqual([]);
		expect(limits.reserve).not.toHaveBeenCalled();
		expect(limits.succeeded).not.toHaveBeenCalled();
	});

	it('has no streak without a watch, and one for a failure without a stage', () => {
		const { reporter, limits, sent } = setup();
		reporter.checkSettled(failure({ watchId: null, shop: undefined, productId: undefined }));
		reporter.checkSettled(failure({ stage: undefined }));
		expect(limits.reserve.mock.calls.map(([{ streakKey }]) => streakKey)).toEqual([
			null,
			reportStreakKey('w1', 'blocked', 'unknown')
		]);
		expect(sent).toHaveLength(2);
	});

	it('ends the streaks of a watch that passed, with or without consent', () => {
		for (const over of [{}, { answer: 'no' }, { client: null }] as Over[]) {
			const { reporter, limits, send, logged } = setup(over);
			reporter.checkSettled({ ok: true, watchId: 'w1' });
			expect(limits.succeeded.mock.calls).toEqual([['w1']]);
			expect(limits.reserve).not.toHaveBeenCalled();
			expect(send).not.toHaveBeenCalled();
			expect(logged).toEqual([]);
		}
	});
});

describe('a captcha', () => {
	const passed: SettledCheck = { ok: true, watchId: 'w1', captcha: 'solved' };
	// The product can still be unavailable once the captcha is out of the way.
	const unavailable = failure({ reason: 'unavailable', stage: 'offer', captcha: 'solved' });

	it('solved is recorded, whatever the answer, and says nothing more', () => {
		for (const answer of ['unset', 'yes', 'no'] as const) {
			for (const check of [passed, unavailable]) {
				const { reporter, logged } = setup({ answer });
				reporter.checkSettled(check);
				expect(logged.map(({ tags }) => tags)).toEqual([
					{ kind: 'blocked', stage: 'captcha_solved', os: 'linux', arch: 'x64' }
				]);
				expect(allKeyPaths(logged[0]).filter((path) => !REPORT_KEYS.includes(path))).toEqual([]);
			}
		}
	});

	it('solved is never sent, counted or made a streak', () => {
		const { reporter, send, limits } = setup();
		reporter.checkSettled(passed);
		reporter.checkSettled(unavailable);
		expect(send).not.toHaveBeenCalled();
		expect(limits.reserve).not.toHaveBeenCalled();
		// The check that passed still ends its watch's streaks.
		expect(limits.succeeded.mock.calls).toEqual([['w1']]);
	});

	it('solved, then a reported failure: both are recorded, only the failure is sent', () => {
		const { reporter, sent, logged, limits } = setup();
		reporter.checkSettled(failure({ reason: 'parse_failed', stage: 'parse', captcha: 'solved' }));
		expect(logged.map(({ tags }) => tags.stage)).toEqual(['captcha_solved', 'parse']);
		expect(sent.map(({ event }) => event.tags.stage)).toEqual(['parse']);
		expect(limits.reserve.mock.calls).toEqual([
			[{ kind: 'parse_failed', streakKey: reportStreakKey('w1', 'parse_failed', 'parse') }]
		]);
	});

	it('gone is not solved', () => {
		const { reporter, send, logged, limits } = setup();
		reporter.checkSettled({ ok: true, watchId: 'w1', captcha: 'gone' });
		reporter.checkSettled(failure({ reason: 'unavailable', stage: 'offer', captcha: 'gone' }));
		expect(logged).toEqual([]);
		expect(send).not.toHaveBeenCalled();
		expect(limits.succeeded.mock.calls).toEqual([['w1']]);
	});

	it('handed to the user is reported like any blocked check', () => {
		const { reporter, sent, logged } = setup();
		reporter.checkSettled(failure({ stage: 'captcha' }));
		expect(sent.map(({ event }) => event.tags.stage)).toEqual(['captcha']);
		expect(logged).toHaveLength(1);
	});
});

describe('event ids', () => {
	it('are 32 digits straight from the random generator, new for every event', () => {
		vi.mocked(randomBytes).mockClear();
		const { reporter, sent } = setup();
		// The same error text, check, clock and machine every time.
		for (let i = 0; i < 20; i++) {
			reporter.reportError('main', thrown());
			reporter.checkSettled(failure());
		}
		const ids = sent.map(({ event }) => event.event_id);
		expect(new Set(ids).size).toBe(40);
		for (const id of ids) expect(id).toMatch(/^[\da-f]{32}$/);

		const random = vi.mocked(randomBytes);
		expect(random.mock.calls).toEqual(ids.map(() => [16]));
		const made = random.mock.results.map(({ value }) =>
			(value as unknown as Buffer).toString('hex')
		);
		expect(ids).toEqual(made);
	});
});

describe('never causes another report', () => {
	const boom = (): never => {
		throw new Error(MARKER);
	};
	const cases: [string, Over, number][] = [
		['the builder', { context: { now: boom } }, 0],
		['the log', { log: { add: boom } }, 0],
		['the limits', { limits: { reserve: boom, succeeded: boom } }, 0],
		['the client', { client: { send: vi.fn(boom) } }, 1],
		['a send that rejects', { client: { send: vi.fn(async () => boom()) } }, 1]
	];

	it.each(cases)('when %s fails', async (_, over, sendsPerReport) => {
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		try {
			const { reporter, send: fakeSend } = setup(over);
			const send = over.client ? vi.mocked(over.client.send) : fakeSend;
			const error = thrown();
			expect(reporter.reportError('main', error)).toBeUndefined();
			expect(reporter.reportError('main', error)).toBeUndefined();
			expect(reporter.checkSettled(failure())).toBeUndefined();
			expect(reporter.checkSettled({ ok: true, watchId: 'w1' })).toBeUndefined();
			expect(reporter.recordOnly(thrown())).toBeUndefined();
			expect(reporter.stop()).toBeUndefined();
			// Node tells of an unhandled rejection once the microtasks are done.
			await new Promise((resolve) => setImmediate(resolve));
			expect(send).toHaveBeenCalledTimes(2 * sendsPerReport);
			expect(unhandled).not.toHaveBeenCalled();
			// One fixed line, so a fault that comes back with every error can't flood the log.
			expect(warn.mock.calls).toEqual([[FAILED]]);
		} finally {
			process.off('unhandledRejection', unhandled);
		}
	});

	it('stays quiet when a report is merely dropped', async () => {
		const send = vi.fn(async () => 'dropped' as const);
		const { reporter } = setup({ client: { send } });
		reporter.reportError('main', thrown());
		await new Promise((resolve) => setImmediate(resolve));
		expect(send).toHaveBeenCalledOnce();
		expect(warn).not.toHaveBeenCalled();
	});
});

describe('without an address', () => {
	it('is not available, sends nothing, saves no answer and still logs', async () => {
		const { reporter, consent, limits, logged } = setup({ client: null });
		expect(reporter.status()).toEqual({ available: false, answer: 'yes' });
		await expect(reporter.setAnswer('no')).resolves.toBe(false);
		expect(consent.set).not.toHaveBeenCalled();
		for (const [, report] of REPORTS) report(reporter);
		expect(limits.reserve).not.toHaveBeenCalled();
		expect(logged).toHaveLength(REPORTS.length);
		expect(reporter.diagnostics()).toBe(JSON.stringify(logged));
	});
});

describe('the answer', () => {
	it('is passed on both ways', async () => {
		const { reporter, consent } = setup({ answer: 'unset' });
		expect(reporter.status()).toEqual({ available: true, answer: 'unset' });
		await expect(reporter.setAnswer('yes')).resolves.toBe(true);
		expect(reporter.status()).toEqual({ available: true, answer: 'yes' });
		consent.set.mockResolvedValueOnce(false);
		await expect(reporter.setAnswer('no')).resolves.toBe(false);
	});
});

describe('recordOnly', () => {
	it('logs as main without sending, also when the error is reported later', () => {
		const { reporter, send, limits, logged } = setup();
		const error = thrown();
		reporter.recordOnly(error);
		reporter.recordOnly(error);
		reporter.reportError('main', error);
		expect(logged.map(({ tags }) => tags.source)).toEqual(['main']);
		expect(limits.reserve).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
	});
});

describe('stop', () => {
	it('aborts a hanging send that nobody waited for, and only logs from then on', async () => {
		const signals: AbortSignal[] = [];
		const { reporter, limits, logged } = setup({
			client: { send: (_, signal) => (signals.push(signal), new Promise(() => undefined)) }
		});
		expect(reporter.reportError('main', thrown())).toBeUndefined();
		expect(reporter.checkSettled(failure())).toBeUndefined();
		expect(signals.map(({ aborted }) => aborted)).toEqual([false, false]);

		expect(reporter.stop()).toBeUndefined();
		expect(signals.map(({ aborted }) => aborted)).toEqual([true, true]);
		reporter.stop();

		// Answering again must not start it again either.
		await reporter.setAnswer('no');
		await reporter.setAnswer('yes');
		for (const [, report] of REPORTS) report(reporter);
		expect(signals).toHaveLength(2);
		expect(limits.reserve).toHaveBeenCalledTimes(2);
		expect(logged).toHaveLength(2 + REPORTS.length);
	});
});

describe('with the real parts', () => {
	let dir: string;
	const closers: (() => Promise<void>)[] = [];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'apc-reporter-'));
	});

	afterEach(async () => {
		await Promise.all(closers.splice(0).map((close) => close()));
		removeTempDir(dir);
	});

	async function start(mode?: ReportServerMode) {
		const server = await startReportServer({ mode });
		closers.push(() => server.close());
		const { appVersion, os, arch, now } = CONTEXT;
		const real = createReportClient(parseReportAddress(server.address)!, { appVersion });
		const sends: Promise<string>[] = [];
		const log = createReportLog({ file: join(dir, 'log.json'), appVersion, os, arch });
		closers.push(() => log.flush());
		const reporter = createReporter({
			consent: createReportConsent(join(dir, 'consent.json')),
			limits: createReportLimits({ file: join(dir, 'limits.json'), appVersion, now }),
			log,
			client: {
				send(event, signal) {
					const result = real.send(event, signal);
					sends.push(result);
					return result;
				}
			},
			context: CONTEXT
		});
		/** The number of connections once every send has ended. */
		const connections = async () => {
			await Promise.all(sends);
			await server.settled();
			return server.connections.length;
		};
		const everything = () => {
			for (const [, report] of REPORTS) report(reporter);
		};
		return { server, reporter, sends, connections, everything };
	}

	it('opens no connection before the yes, one for one error after it, none after a no', async () => {
		const { server, reporter, connections, everything } = await start();
		everything();
		expect(await connections()).toBe(0);
		expect(existsSync(join(dir, 'limits.json'))).toBe(false);

		expect(await reporter.setAnswer('yes')).toBe(true);
		expect(await connections()).toBe(0);
		reporter.reportError('server', thrown('    at load (../app.asar/src/hooks.server.ts:3:4)'));
		expect(await connections()).toBe(1);
		const [event] = server.events();
		expect(event).toMatchObject({
			event_id: expect.stringMatching(/^[\da-f]{32}$/),
			tags: { source: 'server' },
			exception: {
				values: [{ stacktrace: { frames: [{ filename: 'src/hooks.server.ts' }] } }]
			}
		});
		expect(server.connections[0].raw.includes(MARKER)).toBe(false);

		const no = reporter.setAnswer('no');
		// Before the no is on disk, and after.
		everything();
		expect(await no).toBe(true);
		everything();
		expect(await connections()).toBe(1);

		const { errors } = JSON.parse(reporter.diagnostics());
		expect(errors).toHaveLength(3 * REPORTS.length + 1);
		expect(reporter.diagnostics()).not.toContain(event.event_id);
	});

	it('sends nothing on a yes that was not saved or was overtaken by a no', async () => {
		// A folder where the file belongs makes the rename fail on every system.
		mkdirSync(join(dir, 'consent.json', 'in-the-way'), { recursive: true });
		const unsaved = await start();
		const failed = unsaved.reporter.setAnswer('yes');
		unsaved.everything();
		expect(await failed).toBe(false);
		unsaved.everything();
		expect(await unsaved.connections()).toBe(0);

		removeTempDir(dir);
		mkdirSync(dir);
		const overtaken = await start();
		const yes = overtaken.reporter.setAnswer('yes');
		const no = overtaken.reporter.setAnswer('no');
		overtaken.everything();
		expect(await Promise.all([yes, no])).toEqual([false, true]);
		overtaken.everything();
		expect(await overtaken.connections()).toBe(0);

		// The same steps with a yes that holds do arrive.
		expect(await overtaken.reporter.setAnswer('yes')).toBe(true);
		overtaken.everything();
		expect(await overtaken.connections()).toBe(REPORTS.length);
	});

	it('cuts off a send under way when consent is withdrawn', async () => {
		const { server, reporter, sends } = await start('hang');
		await reporter.setAnswer('yes');
		reporter.reportError('main', thrown());
		await vi.waitFor(() => expect(server.requests.map((r) => r.complete)).toEqual([true]));
		await reporter.setAnswer('no');
		expect(await Promise.all(sends)).toEqual(['dropped']);
		// Another connection, even an empty one, would show the server the IP address again.
		// Node's fetch opened one shortly after an abort.
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		await server.settled();
		expect(server.requests).toHaveLength(1);
		expect(server.connections).toHaveLength(1);
	});

	it('reports a watch again that recovered while there was no consent', async () => {
		const { reporter, connections } = await start();
		await reporter.setAnswer('yes');
		reporter.checkSettled(failure());
		reporter.checkSettled(failure());
		expect(await connections()).toBe(1);

		await reporter.setAnswer('no');
		reporter.checkSettled({ ok: true, watchId: 'w1' });
		await reporter.setAnswer('yes');
		reporter.checkSettled(failure());
		expect(await connections()).toBe(2);
	});

	it('counts a report that was not delivered, and does not try it again', async () => {
		const { server, reporter, connections } = await start('500');
		await reporter.setAnswer('yes');
		reporter.checkSettled(failure());
		expect(await connections()).toBe(1);
		server.setMode('ok');
		reporter.checkSettled(failure());
		expect(await connections()).toBe(1);
		expect(JSON.parse(readFileSync(join(dir, 'limits.json'), 'utf8'))).toMatchObject({
			total: 1,
			perKind: { blocked: 1 },
			streaks: [reportStreakKey('w1', 'blocked', 'wall')]
		});
	});

	it('closes the connection of a send under way when stopped, not only at the exit', async () => {
		let arrive!: () => void;
		const requested = new Promise<void>((resolve) => (arrive = resolve));
		let hangUp!: () => void;
		const disconnected = new Promise<void>((resolve) => (hangUp = resolve));
		// Never answers. Not the shared server, which does not tell when a connection closes.
		const server = createServer((req, res) => {
			res.once('close', hangUp);
			req.resume().once('end', arrive);
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		closers.push(() => new Promise((resolve) => server.close(() => resolve())));
		const { port } = server.address() as AddressInfo;
		const address = `http://${randomBytes(16).toString('hex')}@127.0.0.1:${port}/1`;
		writeFileSync(join(dir, 'consent.json'), '{"version":1,"answer":"yes"}');
		const script = `
			const [base, dir, address] = process.argv.slice(1);
			const load = (name) => import(new URL(name, base).href);
			const { createReporter } = await load('reporter.ts');
			const { createReportConsent } = await load('report-consent.ts');
			const { createReportLimits } = await load('report-limits.ts');
			const { createReportLog } = await load('report-log.ts');
			const { createReportClient } = await load('report-client.ts');
			const { parseReportAddress } = await load('report-address.ts');
			const app = { appVersion: '0.2.0', os: 'linux', arch: 'x64' };
			const now = () => new Date();
			const reporter = createReporter({
				consent: createReportConsent(dir + '/consent.json'),
				limits: createReportLimits({ file: dir + '/limits.json', now, ...app }),
				log: createReportLog({ file: dir + '/log.json', ...app }),
				client: createReportClient(parseReportAddress(address), app),
				context: { ...app, appRoot: '/opt/app', serverCwd: '/opt/app', pageOrigin: () => null, now }
			});
			reporter.reportError('main', new Error('x'));
			// Its open input keeps the process running after the stop.
			process.stdin.once('data', () => {
				reporter.stop();
				console.log('stopped');
			});
		`;
		const base = new URL('./', import.meta.url).href;
		const child = spawn(
			process.execPath,
			['--input-type=module', '-e', script, base, dir, address],
			// Ends a child whose send is still under way, well before the client's own timeout of
			// 10 seconds would end it. The exit code is then null.
			{ stdio: 'pipe', timeout: 4_000 }
		);
		let output = '';
		let errors = '';
		child.stdout.on('data', (chunk) => (output += chunk));
		child.stderr.on('data', (chunk) => (errors += chunk));
		const closed = once(child, 'close');
		// Each also ends with the child, so that one that fails shows its errors below.
		await Promise.race([requested, closed]);
		child.stdin.write('stop');
		await Promise.race([disconnected, closed]);
		child.stdin.end();
		const [code] = await closed;
		expect({ code, output: output.trim() }, errors).toEqual({ code: 0, output: 'stopped' });
	});
});
