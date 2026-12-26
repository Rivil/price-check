// The reporting parts together, before main wires them up (07-error-reporting c-1, c-5,
// c-7, c-9, c-11, c-14): the real reporter, consent, limits, log and client, the real
// bridge, and the real places that report through it (handleError, the page endpoint,
// the scheduler, checkWatch and addWatch), against the fake report server on 127.0.0.1.
// Only clocks, temp folders and the shop check are faked. main and the updater are not
// wired yet (t-34), so their errors go to the reporter directly. Every path, name,
// product and marker here is made up.
//
// Counting. server.connections counts TCP connections accepted at the fake's listener,
// not requests. Every connect() made in this process is recorded as well, and afterEach
// fails a test that connected anywhere but a fake report server on 127.0.0.1, or to one
// after it was closed. So a report sent somewhere else, or late, does not go unseen.
//
// "Exactly N". A run awaits every place it triggered (handleError and the page endpoint
// return, the scheduler's stop() waits for its pass, checkWatch and addWatch resolve),
// then every send the reporter started, then server.settled(). The reporter has no timer,
// queue or retry, and each send opens one connection, so nothing can arrive after that;
// the watch still goes on to the end of the test, through the connect record above.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkWatch, type DueWatch } from '#lib/server/checks.ts';
import { watch } from '#lib/server/db/schema.ts';
import {
	publishReportBridge,
	type ReportErrorSource,
	type SettledCheck
} from '#lib/server/report-bridge.ts';
import { startScheduler, TICK_MS } from '#lib/server/scheduler.ts';
import { defaultRegistry } from '#lib/server/shops/index.ts';
import { crashed } from '#lib/server/shops/registry.ts';
import { clipMessage, failure, type CheckResult } from '#lib/server/shops/types.ts';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import { createTestDb, type TestDb } from '#lib/server/testing/test-db.ts';
import { addWatch } from '#lib/server/watches.ts';
import { handleError } from '../hooks.server.ts';
import * as pageErrors from '../routes/reports/page-error/+server.ts';
import { parseReportAddress } from './report-address.ts';
import { createReportClient } from './report-client.ts';
import { createReportConsent } from './report-consent.ts';
import { allKeyPaths, REPORT_KEYS } from './report-event.ts';
import { createReportLimits } from './report-limits.ts';
import { createReportLog, type ReportLog } from './report-log.ts';
import { createReporter, type Reporter } from './reporter.ts';
import { startReportServer, type ReportServer } from './testing/report-server.ts';

// handleError is the real hook. Importing its module would open the app's database and
// read the server's env, neither of which handleError uses.
vi.mock('$app/env', () => ({ building: false }));
vi.mock('$app/env/private', () => ({
	ALERTS_ENCRYPTION_KEY: '',
	CHECK_INTERVAL_HOURS: '',
	SCHEDULER_DISABLED: '1'
}));
vi.mock('#lib/server/db/index.ts', () => ({ db: undefined }));

const REPORTS_KEY = Symbol.for('price-check.reports');

const VERSION = '0.2.0';
const OS = 'darwin';
const ARCH = 'arm64';
const SHOP = 'amazon-uk';
const APP_ROOT = '/Applications/Price Check.app/Contents/Resources/app.asar';
const SERVER_CWD = `${APP_ROOT}.unpacked`;
// The app page's origin in these runs. Nothing listens there: the page endpoint is called
// in-process.
const ORIGIN = 'http://127.0.0.1:43117';
const DAY = Date.parse('2026-06-01T00:00:00.000Z');
const HOUR = 60 * 60 * 1000;

const SOURCES: ReportErrorSource[] = ['main', 'server', 'page', 'scheduler', 'updater'];

// t-13's lists (report-client.spec 'envelope headers are allowlisted' and 'has these
// headers and no others'). Not exported from there, so repeated.
const ENVELOPE_HEADER_KEYS = ['event_id', 'sent_at'];
const ITEM_HEADER_KEYS = ['type', 'length'];
const HTTP_HEADERS = [
	'host',
	'connection',
	'content-type',
	'content-length',
	'x-sentry-auth',
	'user-agent',
	'accept',
	'accept-language',
	'accept-encoding'
];

// ---------------------------------------------------------------------------------------
// Markers: obvious text planted wherever personal data could be. Each holds a space, a
// quote, a slash and a non-ASCII letter, so that its encoded forms differ from it, and
// starts with a plain token that still shows if only part of it is copied.

const PLACES = [
	'error message',
	'nested cause',
	'stack',
	'file path',
	'watch title',
	'watch URL',
	'watch image',
	'channel settings',
	'cookie',
	'process.env',
	'page text'
] as const;
type Place = (typeof PLACES)[number];

function marker(place: Place): string {
	const slug = place.replace(/\W+/g, '-');
	return `marker-${slug} "é/${slug}"`;
}

const encoded = (place: Place) => encodeURIComponent(marker(place));

/** The forms a leaked marker could take in the bytes sent or saved. */
function formsOf(value: string): [string, string][] {
	const json = JSON.stringify(value).slice(1, -1);
	const percent = encodeURIComponent(value);
	const forms: [string, string][] = [
		['plain', value],
		['its token', value.split(' ')[0]],
		['JSON-escaped', json],
		['JSON-escaped twice', JSON.stringify(JSON.stringify(value)).slice(1, -1)],
		[
			'\\u-escaped',
			json.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
		],
		['percent-encoded', percent],
		['percent-encoded in lower case', percent.replace(/%[\dA-F]{2}/g, (s) => s.toLowerCase())],
		['form-encoded', new URLSearchParams({ v: value }).toString().slice(2)],
		['URI-encoded', encodeURI(value)]
	];
	// Base64 of a longer text holds the marker's at one of three alignments, whole groups only.
	const bytes = Buffer.from(value);
	for (let skip = 0; skip < 3; skip++) {
		const part = bytes.subarray(skip);
		const base64 = part.subarray(0, part.length - (part.length % 3)).toString('base64');
		forms.push(
			[`base64 at offset ${skip}`, base64],
			[`base64url at offset ${skip}`, base64.replace(/\+/g, '-').replace(/\//g, '_')]
		);
	}
	return forms;
}

/** "<place> marker, <form>, in <where>" for each marker found. Never the text it was in. */
function leaks(haystacks: [string, string | Buffer][]): string[] {
	const found: string[] = [];
	for (const place of PLACES) {
		for (const [form, needle] of formsOf(marker(place))) {
			for (const [where, haystack] of haystacks) {
				if (Buffer.from(haystack).includes(needle))
					found.push(`${place} marker, ${form}, in ${where}`);
			}
		}
	}
	return found;
}

// ---------------------------------------------------------------------------------------
// Errors with the stacks a packaged app gives: absolute paths in main, paths relative to
// app.asar.unpacked with Kit's suffix on the server, URLs of the live origin in the page.
// Each also has frames that must be dropped.

/** An error whose stack has `frames` under the header its name and message give. */
function stacked<E extends Error>(error: E, frames: string[]): E {
	error.stack = [`${error.name}: ${error.message}`, ...frames.map((f) => `    at ${f}`)].join('\n');
	return error;
}

const outside = [
	`run (/Users/${marker('file path')}/Library/x.js:1:1)`,
	`${marker('stack')} (/opt/elsewhere/y.js:2:2)`
];

function mainError(): Error {
	const cause = new Error(marker('nested cause'), { cause: new Error(marker('nested cause')) });
	const error = new Error(`window failed: ${marker('error message')}`, { cause });
	Object.assign(error, { path: `/Users/${marker('file path')}/prices.db`, code: 'ENOENT' });
	return stacked(error, [
		`createWindow (file:///Applications/Price%20Check.app/Contents/Resources/app.asar/dist-desktop/main.js:812:11)`,
		`${APP_ROOT}/dist-desktop/main.js:900:3`,
		'process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
		...outside
	]);
}

function serverError(): Error {
	const cause = new Error(`ntfy settings ${JSON.stringify({ topic: marker('channel settings') })}`);
	const error = new TypeError(
		`Failed query: select * from watch\nparams: ${marker('error message')}`,
		{ cause }
	);
	return stacked(error, [
		'LibsqlSession.all (../app.asar/node_modules/.pnpm/drizzle-orm@0.44.0/node_modules/drizzle-orm/libsql/session.js:155:16)',
		'recordCheck (../app.asar/src/lib/server/checks.ts:60:9)',
		'load (../app.asar/build/server/chunks/_page.server.ts.js:20:5) [src/routes/watches/[id]/+page.server.ts]',
		'async ../app.asar/build/server/index.js:7:1',
		...outside
	]);
}

function schedulerError(): Error {
	return stacked(new Error(`pass failed: ${marker('error message')}`), [
		'Object.check (../app.asar/build/server/chunks/hooks.server.js:88:21)',
		'pass (../app.asar/build/server/chunks/scheduler.js:61:17)',
		...outside
	]);
}

function updaterError(): Error {
	const error = new Error(`no update info at ${marker('error message')}`);
	Object.assign(error, { code: 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' });
	return stacked(error, [
		`MacUpdater.getUpdateInfo (${APP_ROOT}/node_modules/electron-updater/out/AppUpdater.js:479:19)`,
		`checkForUpdates (${APP_ROOT}/dist-desktop/main.js:1500:4)`,
		...outside
	]);
}

// As the page posts it (t-40): frames only, no header.
const PAGE_STACK = [
	`    at render (${ORIGIN}/_app/immutable/nodes/2.js:3:18)`,
	`    at ${ORIGIN}/_app/immutable/chunks/app.js?text=${encoded('page text')}:7:9`,
	'    at other (https://shop.example/_app/immutable/chunks/other.js:1:2)',
	'    at port (http://127.0.0.1:9/_app/immutable/chunks/port.js:1:2)',
	`    at ${ORIGIN}/not-app/${encoded('page text')}.js:4:4`
].join('\n');

/** The frames each source's report must have: the app's own, innermost last. */
const FRAMES: Record<ReportErrorSource, string[]> = {
	main: ['dist-desktop/main.js', 'dist-desktop/main.js'],
	server: [
		'build/server/index.js',
		'build/server/chunks/_page.server.ts.js',
		'src/lib/server/checks.ts',
		'node_modules/.pnpm/drizzle-orm@0.44.0/node_modules/drizzle-orm/libsql/session.js'
	],
	page: ['_app/immutable/chunks/app.js', '_app/immutable/nodes/2.js'],
	scheduler: ['build/server/chunks/scheduler.js', 'build/server/chunks/hooks.server.js'],
	updater: ['dist-desktop/main.js', 'node_modules/electron-updater/out/AppUpdater.js']
};

// ---------------------------------------------------------------------------------------
// Watches and the faked shop check.

const productUrl = (asin: string) =>
	`https://www.amazon.co.uk/dp/${asin}?ref=${encoded('watch URL')}`;

/** The three reported kinds, and the stage each fails in here. */
const KINDS = [
	['blocked', 'wall'],
	['parse_failed', 'parse'],
	['fetch_failed', 'adapter']
] as const;
type Kind = (typeof KINDS)[number][0];

/** A failed check as the adapter makes it, quoting the URL and, for a crash, the error. */
function failedCheck(kind: Kind, url: string): CheckResult {
	if (kind === 'fetch_failed') {
		return crashed(new Error(`socket hang up, ${marker('error message')} ${url}`));
	}
	const stage = KINDS.find(([k]) => k === kind)![1];
	return failure(kind, clipMessage(`${kind} at ${url}`), stage);
}

function passedCheck(asin: string, url: string): CheckResult {
	return {
		ok: true,
		shop: SHOP,
		productId: asin,
		canonicalUrl: url,
		title: marker('watch title'),
		pricePence: 1999,
		imageUrl: `https://m.media-amazon.com/images/I/${encoded('watch image')}.jpg`
	};
}

/** A stored watch with markers in its title, URL and image. */
async function storeWatch(db: TestDb['db'], id: string, asin: string, lastCheckedAt: Date | null) {
	const due: DueWatch = { id, shop: SHOP, productId: asin, canonicalUrl: productUrl(asin) };
	await db.insert(watch).values({
		...due,
		title: marker('watch title'),
		imageUrl: `https://m.media-amazon.com/images/I/${encoded('watch image')}.jpg`,
		pricePence: 2499,
		lastCheckedAt
	});
	return due;
}

/** An alert hook failing as a delivery that quotes its channel's settings would. */
const failingAlert = async () => {
	throw new Error(`ntfy rejected topic ${marker('channel settings')}`);
};

// ---------------------------------------------------------------------------------------
// Connections, cleanup and runs.

/** Where each connect() made in this process went, in order: "host:port" or "pipe <path>". */
const connects: string[] = [];
/** The fake servers' ports, with the number of connects there were when each closed. */
const fakePorts = new Map<string, number | null>();
const cleanups: (() => unknown)[] = [];

function destinationOf(args: unknown[]): string {
	// net.connect passes [options, callback] as one array.
	const [first, second] = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
	if (typeof first === 'object' && first !== null) {
		const { host, port, path } = first as { host?: unknown; port?: unknown; path?: unknown };
		if (port === undefined && path !== undefined) return `pipe ${String(path)}`;
		return `${String(host ?? 'localhost')}:${String(port)}`;
	}
	if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
		return `${typeof second === 'string' ? second : 'localhost'}:${first}`;
	}
	return `pipe ${String(first)}`;
}

beforeEach(() => {
	connects.length = 0;
	fakePorts.clear();
	const connect = Socket.prototype.connect;
	vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (
		this: Socket,
		...args: unknown[]
	) {
		connects.push(destinationOf(args));
		return (connect as (...a: unknown[]) => Socket).apply(this, args);
	});
	// The places that report also log, and the consent and limits warn about their files.
	for (const level of ['warn', 'error'] as const) {
		vi.spyOn(console, level).mockImplementation(() => undefined);
	}
	vi.stubEnv('PRICE_CHECK_SPEC_MARKER', marker('process.env'));
});

afterEach(async () => {
	delete (globalThis as { [REPORTS_KEY]?: unknown })[REPORTS_KEY];
	const errors: unknown[] = [];
	for (const cleanup of cleanups.splice(0).reverse()) {
		try {
			await cleanup();
		} catch (error) {
			// Kept for after the rest is cleaned up, so one failure leaves nothing behind.
			errors.push(error);
		}
	}
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	if (errors.length > 0) throw errors[0];

	const stray = connects.filter((to) => {
		const port = /^127\.0\.0\.1:(\d+)$/.exec(to)?.[1];
		return port === undefined || !fakePorts.has(port);
	});
	expect(stray, 'connections to anything but a fake report server').toEqual([]);
	for (const [port, atClose] of fakePorts) {
		const late = connects.slice(atClose ?? connects.length).filter((to) => to.endsWith(`:${port}`));
		expect(late, `connections to fake server :${port} after it closed`).toEqual([]);
	}
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'report-sources-'));
	cleanups.push(() => removeTempDir(dir));
	return dir;
}

async function startServer(): Promise<ReportServer> {
	const server = await startReportServer();
	const port = new URL(server.address).port;
	fakePorts.set(port, null);
	cleanups.push(async () => {
		await server.close();
		fakePorts.set(port, connects.length);
	});
	return server;
}

/** Counts events, and waits for a count without polling. */
function counter(what: string) {
	let count = 0;
	const waiting: { target: number; resolve: () => void }[] = [];
	return {
		get count() {
			return count;
		},
		hit() {
			count += 1;
			for (const waiter of waiting.filter(({ target }) => target <= count)) waiter.resolve();
		},
		/** Resolves at `target`; rejects, naming the count, if that takes over 10 s of real time. */
		async reach(target: number): Promise<void> {
			if (count >= target) return;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					new Promise<void>((resolve) => waiting.push({ target, resolve })),
					new Promise((_, reject) => {
						timer = setTimeout(
							() => reject(new Error(`${what}: ${count} of ${target} after 10 s`)),
							10_000
						);
					})
				]);
			} finally {
				clearTimeout(timer);
			}
		}
	};
}

/** What crosses the bridge for a check, as the server bundle hands it to main. */
type Crossed = { keys: string[]; json: string };

/** One launch's stores and reporter, with the bridge published as main will publish it. */
type Stores = {
	reporter: Reporter;
	log: ReportLog;
	/** Every send the reporter started. */
	sends: Promise<string>[];
	crossed: Crossed[];
	/** Checks handed to the reporter, passed or failed. */
	settled: ReturnType<typeof counter>;
	files: { consent: string; limits: string; log: string };
};

type Run = Stores & { dir: string; server: ReportServer; db: TestDb['db']; now: () => Date };

function openStores(dir: string, server: ReportServer, now: () => Date): Stores {
	const files = {
		consent: join(dir, 'report-consent.json'),
		limits: join(dir, 'report-limits.json'),
		log: join(dir, 'report-log.json')
	};
	const client = createReportClient(parseReportAddress(server.address)!, { appVersion: VERSION });
	const sends: Promise<string>[] = [];
	const log = createReportLog({ file: files.log, appVersion: VERSION, os: OS, arch: ARCH });
	const reporter = createReporter({
		consent: createReportConsent(files.consent),
		limits: createReportLimits({ file: files.limits, appVersion: VERSION, now }),
		log,
		client: {
			// Passes each send through, keeping it so that a run can wait for it.
			send(event, signal) {
				const sent = client.send(event, signal);
				sends.push(sent);
				return sent;
			}
		},
		context: {
			appVersion: VERSION,
			os: OS,
			arch: ARCH,
			appRoot: APP_ROOT,
			serverCwd: SERVER_CWD,
			pageOrigin: () => ORIGIN,
			now
		}
	});
	cleanups.push(async () => {
		reporter.stop();
		await Promise.all(sends);
		await log.flush();
	});
	const crossed: Crossed[] = [];
	const settled = counter('checks handed to the reporter');
	publishReportBridge({
		...reporter,
		// Records what it is handed, then hands it on in the same turn.
		checkSettled(check: SettledCheck) {
			if (!check.ok) crossed.push({ keys: Object.keys(check).sort(), json: JSON.stringify(check) });
			reporter.checkSettled(check);
			settled.hit();
		}
	});
	return { reporter, log, sends, crossed, settled, files };
}

const STATES = ['unset', 'no', 'withdrawn', 'missing', 'unreadable', 'corrupt'] as const;
type State = (typeof STATES)[number];
const YES = JSON.stringify({ version: 1, answer: 'yes' });

/**
 * A launch on fresh stores and a fresh database, with the consent file in `state`. 'yes'
 * is given through the reporter, as the Settings page gives it.
 */
async function open(state: State | 'yes', now?: () => Date): Promise<Run> {
	const dir = tempDir();
	const consent = join(dir, 'report-consent.json');
	if (state === 'no') writeFileSync(consent, JSON.stringify({ version: 1, answer: 'no' }));
	// Given at an earlier launch; withdrawn below, through the reporter.
	if (state === 'withdrawn') writeFileSync(consent, YES);
	// Given at an earlier launch, and the file lost since.
	if (state === 'missing') {
		writeFileSync(consent, YES);
		rmSync(consent);
	}
	// A folder, so that it can't be read on Windows either.
	if (state === 'unreadable') mkdirSync(consent);
	if (state === 'corrupt') writeFileSync(consent, YES.slice(0, -3));

	const server = await startServer();
	const testDb = await createTestDb();
	cleanups.push(() => testDb.dispose());
	const clock = now ?? (() => new Date(DAY + 8 * HOUR));
	const run = { dir, server, db: testDb.db, now: clock, ...openStores(dir, server, clock) };
	if (state === 'yes') expect(await run.reporter.setAnswer('yes')).toBe(true);
	if (state === 'withdrawn') expect(await run.reporter.setAnswer('no')).toBe(true);
	expect(run.reporter.status()).toEqual({
		available: true,
		answer: { yes: 'yes', no: 'no', withdrawn: 'no' }[state as string] ?? 'unset'
	});
	return run;
}

/** The connections the fake has accepted once everything the run started has ended. */
async function delivered(run: Pick<Run, 'server' | 'sends'>): Promise<number> {
	await Promise.all(run.sends);
	await run.server.settled();
	// One send, one connection: a second would be a retry or a send outside the reporter.
	expect(run.server.connections.length, 'connections against sends').toBe(run.sends.length);
	// The connect record sees the client's connections too (and settled()'s own), so it is
	// watching where it should.
	const port = new URL(run.server.address).port;
	const seen = connects.filter((to) => to === `127.0.0.1:${port}`).length;
	expect(seen, 'connects recorded to the fake').toBeGreaterThan(run.server.connections.length);
	return run.server.connections.length;
}

async function postPageError(): Promise<number> {
	const request = new Request(`${ORIGIN}/reports/page-error`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			cookie: `session=${encoded('cookie')}; theme=${encoded('cookie')}`
		},
		body: JSON.stringify({
			name: 'TypeError',
			stack: PAGE_STACK,
			message: marker('page text'),
			text: marker('page text')
		})
	});
	const response = await pageErrors.POST({ request } as Parameters<typeof pageErrors.POST>[0]);
	return response.status;
}

/** Each error source once, through the place that reports it. */
async function errorsRun(run: Run): Promise<void> {
	// As main's handlers will (t-34).
	run.reporter.reportError('main', mainError());

	const request = new Request(`${ORIGIN}/watches/${encoded('watch URL')}`, {
		headers: { cookie: `session=${encoded('cookie')}` }
	});
	await handleError({
		kind: 'unknown',
		error: serverError(),
		event: { route: { id: '/watches/[id]' }, url: new URL(request.url), request },
		status: 500,
		message: 'Internal Error'
	} as never);

	expect(await postPageError(), 'page endpoint').toBe(204);

	// The scheduler the server starts, with one watch due, whose check throws.
	await storeWatch(run.db, 'w-scheduled', 'B0SCHED001', null);
	const scheduler = startScheduler({
		env: { CHECK_INTERVAL_HOURS: '1' },
		building: false,
		db: run.db,
		check: async () => {
			throw schedulerError();
		}
	});
	expect(scheduler, 'scheduler').not.toBeNull();
	// Waits for the pass that start() began.
	await scheduler!.stop();

	// As main's updater wiring will (t-34).
	run.reporter.reportError('updater', updaterError());
}

const SHORT_LINK = `https://amzn.eu/d/aBcDeF1?text=${encoded('watch URL')}`;
const SHORT_ASIN = 'B0SHORT001';

/** Each reported kind once through checkWatch and once through addWatch, on other watches. */
async function checksRun(run: Run): Promise<void> {
	for (const [i, [kind]] of KINDS.entries()) {
		const due = await storeWatch(run.db, `w-${kind}`, `B0CHECK00${i}`, null);
		await checkWatch(run.db, due, {
			check: async (url) => failedCheck(kind, url),
			now: run.now,
			afterFailure: failingAlert
		});
	}
	const deps = { identify: (url: string) => defaultRegistry.identify(url), now: run.now };
	// A short link that led to a product and was then blocked: reported without a watch.
	const short = await addWatch(
		run.db,
		{ url: SHORT_LINK, target: '' },
		{
			...deps,
			check: async (url) => ({
				...failure('blocked', clipMessage(`robot check after ${url}`), 'wall'),
				product: { shop: SHOP, productId: SHORT_ASIN }
			})
		}
	);
	expect(short.ok, 'short link add').toBe(false);
	for (const [i, kind] of (['parse_failed', 'fetch_failed'] as const).entries()) {
		const added = await addWatch(
			run.db,
			{ url: productUrl(`B0ADDED00${i}`), target: '5.00' },
			{
				...deps,
				check: async (url) => failedCheck(kind, url)
			}
		);
		expect(added.ok, `${kind} add keeps the watch`).toBe(true);
	}
}

/** The check reports a checksRun makes, as kind/stage/shop/asin. */
const CHECK_REPORTS = [
	`blocked/wall/${SHOP}/B0CHECK000`,
	`parse_failed/parse/${SHOP}/B0CHECK001`,
	`fetch_failed/adapter/${SHOP}/B0CHECK002`,
	`blocked/wall/${SHOP}/${SHORT_ASIN}`,
	`parse_failed/parse/${SHOP}/B0ADDED000`,
	`fetch_failed/adapter/${SHOP}/B0ADDED001`
].sort();

type Tags = Record<string, string | undefined>;
const tagsOf = (event: Record<string, unknown>) => (event.tags ?? {}) as Tags;

function framesOf(event: Record<string, unknown>): string[] {
	const { exception } = event as {
		exception?: { values: { stacktrace?: { frames: { filename: string }[] } }[] };
	};
	return exception?.values[0]?.stacktrace?.frames.map(({ filename }) => filename) ?? [];
}

function checkSummary(event: Record<string, unknown>): string {
	const { kind, stage, shop, asin } = tagsOf(event);
	return `${kind}/${stage}/${shop}/${asin}`;
}

const entriesOf = (reporter: Reporter) =>
	(JSON.parse(reporter.diagnostics()) as { errors: unknown[] }).errors.length;

// ---------------------------------------------------------------------------------------

describe('nothing without consent', () => {
	it.each(STATES)(
		'%s: the errors and the checks open no connection, and with consent they arrive',
		async (state) => {
			const errors = await open(state);
			await errorsRun(errors);
			expect(await delivered(errors), `${state}: errors run`).toBe(0);
			// Every source did fire, and without consent nothing was counted either.
			expect(entriesOf(errors.reporter), `${state}: errors logged`).toBe(SOURCES.length);
			expect(existsSync(errors.files.limits), `${state}: errors counted`).toBe(false);

			const checks = await open(state);
			await checksRun(checks);
			expect(await delivered(checks), `${state}: checks run`).toBe(0);
			expect(entriesOf(checks.reporter), `${state}: checks logged`).toBe(CHECK_REPORTS.length);
			expect(existsSync(checks.files.limits), `${state}: checks counted`).toBe(false);

			// The same sources with consent, on fresh stores: the limits allow 10 a day, so the
			// 11 reports of both runs together would not all arrive (see 'the daily total holds').
			const errorsYes = await open('yes');
			await errorsRun(errorsYes);
			expect(await delivered(errorsYes), `${state}, paired with consent: errors run`).toBe(5);
			expect(
				errorsYes.server
					.events()
					.map((event) => tagsOf(event).source)
					.sort()
			).toEqual([...SOURCES].sort());

			const checksYes = await open('yes');
			await checksRun(checksYes);
			expect(await delivered(checksYes), `${state}, paired with consent: checks run`).toBe(6);
			expect(checksYes.server.events().map(checkSummary).sort()).toEqual(CHECK_REPORTS);
		},
		60_000
	);
});

describe('what a report holds', () => {
	/** A consented errors run and a consented checks run, each on fresh stores. */
	async function bothRuns() {
		const errors = await open('yes');
		await errorsRun(errors);
		expect(await delivered(errors), 'errors run').toBe(5);
		const checks = await open('yes');
		await checksRun(checks);
		expect(await delivered(checks), 'checks run').toBe(6);
		return [errors, checks] as const;
	}

	it('no marker leaves: not in the bytes sent, the diagnostics or what crosses the bridge', async () => {
		const runs = await bothRuns();
		const haystacks: [string, string | Buffer][] = [];
		for (const [name, run] of [
			['errors run', runs[0]],
			['checks run', runs[1]]
		] as const) {
			run.server.connections.forEach(({ raw }, i) => {
				haystacks.push([`${name}, request ${i + 1} (line, headers and body)`, raw]);
			});
			haystacks.push([`${name}, diagnostics text`, run.reporter.diagnostics()]);
			// What a crashed session would leave for the diagnostics.
			await run.log.flush();
			haystacks.push([`${name}, saved errors file`, readFileSync(run.files.log)]);
			run.crossed.forEach(({ json }, i) => {
				haystacks.push([`${name}, check ${i + 1} on the bridge`, json]);
			});
		}
		// 11 requests, 2 texts, 2 files and the 6 checks: nothing was left out of the search.
		expect(haystacks).toHaveLength(21);
		expect(leaks(haystacks)).toEqual([]);
		// Built field by field in checks.ts and watches.ts, never spread from a failure.
		for (const { keys } of runs[1].crossed) {
			expect(keys, 'fields of a check on the bridge').toEqual(
				expect.arrayContaining(['ok', 'reason', 'stage', 'watchId'])
			);
			expect(
				keys.filter(
					(key) => !['ok', 'watchId', 'shop', 'productId', 'reason', 'stage'].includes(key)
				),
				'fields of a check on the bridge'
			).toEqual([]);
		}
	}, 30_000);

	it('has only REPORT_KEYS, the envelope headers t-13 allows, and every field of a check', async () => {
		const runs = await bothRuns();
		for (const run of runs) {
			const events = run.server.events();
			for (const event of events) {
				const name = tagsOf(event).source ?? checkSummary(event);
				expect(
					allKeyPaths(event).filter((path) => !REPORT_KEYS.includes(path)),
					name
				).toEqual([]);
			}
			for (const [i, { body, rawHeaders }] of run.server.requests.entries()) {
				const [envelope, item] = body.toString('utf8').split('\n');
				expect(
					Object.keys(JSON.parse(envelope)).sort(),
					`request ${i + 1}: envelope header`
				).toEqual([...ENVELOPE_HEADER_KEYS].sort());
				expect(Object.keys(JSON.parse(item)).sort(), `request ${i + 1}: item header`).toEqual(
					[...ITEM_HEADER_KEYS].sort()
				);
				const names = rawHeaders.filter((_, n) => n % 2 === 0).map((h) => h.toLowerCase());
				expect(names.sort(), `request ${i + 1}: HTTP headers`).toEqual([...HTTP_HEADERS].sort());
			}
		}
		for (const event of runs[1].server.events()) {
			expect(event, checkSummary(event)).toMatchObject({
				release: `price-check@${VERSION}`,
				tags: {
					kind: expect.any(String),
					stage: expect.any(String),
					shop: SHOP,
					asin: expect.stringMatching(/^[A-Z\d]{10}$/),
					os: OS,
					arch: ARCH
				}
			});
		}
		for (const event of runs[0].server.events()) {
			expect(event, tagsOf(event).source).toMatchObject({
				release: `price-check@${VERSION}`,
				tags: { os: OS, arch: ARCH }
			});
		}
	}, 30_000);

	it("keeps the page's _app frames and the server's src and build frames, and no other", async () => {
		const run = await open('yes');
		await errorsRun(run);
		expect(await delivered(run)).toBe(5);
		const frames = Object.fromEntries(
			run.server.events().map((event) => [tagsOf(event).source, framesOf(event)])
		);
		expect(frames).toEqual(FRAMES);
		expect(frames.page.every((file: string) => file.startsWith('_app/'))).toBe(true);
		expect(frames.server.some((file: string) => /^(?:src|build)\//.test(file))).toBe(true);
	}, 30_000);

	it('names the shop and ASIN of a short link that resolved and was then blocked, and not of one that never resolved', async () => {
		const run = await open('yes');
		const deps = { identify: (url: string) => defaultRegistry.identify(url), now: run.now };
		await addWatch(
			run.db,
			{ url: SHORT_LINK, target: '' },
			{
				...deps,
				check: async () => ({
					...failure('blocked', 'robot check after the short link', 'wall'),
					product: { shop: SHOP, productId: SHORT_ASIN }
				})
			}
		);
		await addWatch(
			run.db,
			{ url: 'https://amzn.eu/d/gHiJkL2', target: '' },
			{
				...deps,
				check: async () => failure('fetch_failed', 'the short link timed out', 'short_link')
			}
		);
		expect(await delivered(run)).toBe(2);
		const tags = run.server.events().map(tagsOf);
		expect(tags).toContainEqual(
			expect.objectContaining({ kind: 'blocked', stage: 'wall', shop: SHOP, asin: SHORT_ASIN })
		);
		const unresolved = tags.find(({ stage }) => stage === 'short_link');
		expect(unresolved).toMatchObject({ kind: 'fetch_failed' });
		expect(unresolved).not.toHaveProperty('shop');
		expect(unresolved).not.toHaveProperty('asin');
	}, 30_000);
});

describe('limits', () => {
	it('reports a watch failing the same way all day once, and not again after reopening the stores', async () => {
		let now = DAY;
		const clock = () => new Date(now);
		const run = await open('yes', clock);
		const due = await storeWatch(run.db, 'w-stuck', 'B0STUCK001', null);
		const check = (result: 'pass' | 'fail') => ({
			check: async (url: string) =>
				result === 'pass' ? passedCheck(due.productId, url) : failedCheck('blocked', url),
			now: clock
		});
		for (let hour = 1; hour < 24; hour += 4) {
			now = DAY + hour * HOUR;
			await checkWatch(run.db, due, check('fail'));
		}
		expect(await delivered(run), 'a day of one failure').toBe(1);

		// The next launch: new stores on the same files.
		run.reporter.stop();
		await run.log.flush();
		const next = openStores(run.dir, run.server, clock);
		expect(next.reporter.status().answer).toBe('yes');
		// Both launches' sends, read when it is called.
		const both = () => ({ server: run.server, sends: run.sends.concat(next.sends) });
		now = DAY + 23.5 * HOUR;
		await checkWatch(run.db, due, check('fail'));
		expect(await delivered(both()), 'the same failure after reopening').toBe(1);

		// The same steps once the watch has recovered do arrive.
		await checkWatch(run.db, due, check('pass'));
		await checkWatch(run.db, due, check('fail'));
		expect(await delivered(both()), 'the failure after a recovery').toBe(2);
		expect(run.server.events().map(checkSummary)).toEqual([
			`blocked/wall/${SHOP}/B0STUCK001`,
			`blocked/wall/${SHOP}/B0STUCK001`
		]);
	}, 30_000);

	it('the daily total holds: both sets on one limits file deliver 10, also after a restart', async () => {
		const run = await open('yes');
		await errorsRun(run);
		await checksRun(run);
		expect(await delivered(run), 'both sets on one store').toBe(10);
		// All 11 were made and kept for the diagnostics; the 11th was not sent.
		expect(entriesOf(run.reporter)).toBe(SOURCES.length + CHECK_REPORTS.length);

		run.reporter.stop();
		await run.log.flush();
		const next = openStores(run.dir, run.server, run.now);
		next.reporter.reportError('main', mainError());
		expect(next.sends, 'a send after the restart').toEqual([]);
		expect(await delivered(run), 'after a restart').toBe(10);
	}, 30_000);
});

describe('quiet hour', () => {
	it('quiet hour: an hour of passing checks with consent opens no connection, a failing check after it does', async () => {
		const start = DAY + 9 * HOUR;
		// The clock is faked below; the reporter and limits read it too.
		const run = await open('yes', () => new Date());
		const watches: DueWatch[] = [];
		for (let i = 0; i < 12; i++) {
			// One due at each tick of the hour.
			const last = new Date(start - HOUR + i * TICK_MS);
			watches.push(
				await storeWatch(run.db, `w-${i}`, `B0QUIET0${String(i).padStart(2, '0')}`, last)
			);
		}
		const failing = new Set<string>();

		// Only the clock and the scheduler's interval are faked. setTimeout, setImmediate and
		// the microtask queue stay real, so the database, the sockets, the fake server and
		// the client's own timeout run as they do in the app.
		vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: start });
		const scheduler = startScheduler({
			env: { CHECK_INTERVAL_HOURS: '1' },
			building: false,
			db: run.db,
			check: async (url) => {
				const { id, productId } = watches.find(({ canonicalUrl }) => canonicalUrl === url)!;
				return failing.has(id) ? failedCheck('blocked', url) : passedCheck(productId, url);
			}
		});
		expect(scheduler).not.toBeNull();
		cleanups.push(() => scheduler!.stop());

		/**
		 * Moves to the next tick and waits until its check has reached the reporter. A tick
		 * that comes while the last pass is still at its final queries is skipped (the
		 * scheduler's overlap guard); the pass asked for here then runs right after it, so
		 * each watch is still checked at its own tick. With nothing due it does nothing.
		 */
		async function nextTick(checks: number) {
			await vi.advanceTimersByTimeAsync(TICK_MS);
			scheduler!.requestPass();
			await run.settled.reach(checks);
		}

		// t = 0 is the pass start() runs, then a tick every 5 minutes up to t = 60.
		await run.settled.reach(1);
		for (let tick = 1; tick <= 12; tick++) await nextTick(tick + 1);
		expect(run.settled.count, 'checks in the hour').toBe(13);
		expect(Date.now() - start).toBe(HOUR);
		// Every check has been handed to the reporter, which sends in that same turn.
		expect(await delivered(run), 'an hour of passing checks').toBe(0);

		failing.add('w-1');
		await nextTick(14);
		await scheduler!.stop();
		expect(await delivered(run), 'the failing check after the hour').toBe(1);
		expect(run.server.events().map(checkSummary)).toEqual([`blocked/wall/${SHOP}/B0QUIET001`]);
	}, 60_000);
});
