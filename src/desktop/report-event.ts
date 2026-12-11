// Builds the events an error report is made of (07-error-reporting c-5, c-7, c-8, c-14,
// decision allowlisted_events). This module is the whole of what a report can contain,
// and CONSENT_BODY in #lib/report-copy.ts is the promise about it: a new field here
// means changing that text first.
//
// Every event is a new object, written field by field. Nothing is copied from an input
// and then cleaned. Each value from outside is checked on its own (type, shape, length),
// and one that fails is left out. The shapes are narrower than "no odd characters",
// because a name or a phone number has none of those either.
//
// The event id and the time come from the caller: the same inputs give the same event.
// Runs in the Electron main bundle: no electron, no $app/* imports.
import { getSystemErrorMap } from 'node:util';
import type { ReportErrorSource, SettledCheck } from '#lib/server/report-bridge.ts';
import { ADAPTER_STAGES, type FailureReason } from '#lib/server/shops/types.ts';
import { reportFrames, type ReportFrame, type ReportRoots } from './report-frames.ts';

/** The only failure kinds that are ever reported (decision reported_failures). */
export const REPORTED_KINDS = [
	'blocked',
	'parse_failed',
	'fetch_failed'
] as const satisfies readonly FailureReason[];

/** What the caller knows and an error or a check doesn't. */
export type ReportContext = {
	/** app.getVersion(). */
	appVersion: string;
	/** process.platform. */
	os: string;
	/** process.arch. */
	arch: string;
	/** pageOrigin is only used for source 'page'. */
	roots: ReportRoots;
	/** 32 lower-case hex digits, random for every event. */
	eventId: string;
	now: Date;
};

type ReportTag = 'source' | 'kind' | 'stage' | 'shop' | 'asin' | 'code' | 'os' | 'arch';

type EventFrame = { filename: string; function?: string; lineno: number; colno: number };

type EventException = { type: string; stacktrace?: { frames: EventFrame[] } };

/**
 * An event as Sentry takes it. Optional fields are missing when their value failed its
 * check. An exception has no `value`: that is where the message would go.
 */
export type ReportEvent = {
	event_id?: string;
	timestamp?: string;
	platform: 'node';
	level: 'error';
	release?: string;
	fingerprint: string[];
	tags: Partial<Record<ReportTag, string>>;
	sdk: { name: string; settings: { infer_ip: 'never' } };
	exception?: { values: EventException[] };
};

/** Every key path an event can have, in allKeyPaths' notation. */
export const REPORT_KEYS: readonly string[] = [
	'event_id',
	'timestamp',
	'platform',
	'level',
	'release',
	'fingerprint',
	'fingerprint[]',
	'tags',
	'tags.source',
	'tags.kind',
	'tags.stage',
	'tags.shop',
	'tags.asin',
	'tags.code',
	'tags.os',
	'tags.arch',
	'sdk',
	'sdk.name',
	'sdk.settings',
	'sdk.settings.infer_ip',
	'exception',
	'exception.values',
	'exception.values[]',
	'exception.values[].type',
	'exception.values[].stacktrace',
	'exception.values[].stacktrace.frames',
	'exception.values[].stacktrace.frames[]',
	'exception.values[].stacktrace.frames[].filename',
	'exception.values[].stacktrace.frames[].function',
	'exception.values[].stacktrace.frames[].lineno',
	'exception.values[].stacktrace.frames[].colno'
];

/**
 * Every key path in `event`, each once: 'tags', 'tags.os', and 'x[]' for the items of an
 * array. Containers are listed too, so an empty object under a new key still shows. A key
 * that isn't a plain word is quoted, so a key "tags.os" can't pass for tags.os.
 */
export function allKeyPaths(event: unknown): string[] {
	const paths = new Set<string>();
	const visit = (value: unknown, path: string): void => {
		if (path !== '') paths.add(path);
		if (typeof value !== 'object' || value === null) return;
		for (const key of Reflect.ownKeys(value)) {
			const name = String(key);
			const child: unknown = Reflect.get(value, key);
			if (Array.isArray(value)) {
				if (name === 'length') continue;
				if (/^\d+$/.test(name)) {
					visit(child, `${path}[]`);
					continue;
				}
			}
			const step = /^\w+$/.test(name) ? name : JSON.stringify(name);
			visit(child, path === '' ? step : `${path}.${step}`);
		}
	};
	visit(event, '');
	return [...paths];
}

const SOURCES = Object.keys({
	main: true,
	server: true,
	page: true,
	scheduler: true,
	updater: true
} satisfies Record<ReportErrorSource, true>);

// What the app is released for. Any other system is not named.
const SYSTEMS = ['darwin', 'win32', 'linux'];
const ARCHITECTURES = ['x64', 'arm64'];

// The two forms release-tag.ts lets through. Any other suffix could hold a name (1.2.3-jane).
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-rc\.\d{1,3})?$/;
const MAX_VERSION = 21;
const EVENT_ID = /^[\da-f]{32}$/;
const SHOP = /^[a-z\d]+(?:-[a-z\d]+)*$/;
const MAX_SHOP = 32;
const ASIN = /^[A-Z\d]{10}$/;

// The usual shape of an error class, not any identifier: a name that someone set to a
// user name or a token is one of those too. Four digits in a row are no class name
// either. The cost: an unusual name (Redirect, SomeWarning) is reported as Error.
const ERROR_NAME = /^(?!.*\d{4})(?:[A-Z][A-Za-z\d]*)?(?:Error|Exception)$/;
const MAX_ERROR_NAME = 50;
// The page's errors reach main through a request, so there only names JavaScript itself
// has are taken.
const PAGE_ERROR_NAMES = [
	'Error',
	'AggregateError',
	'EvalError',
	'RangeError',
	'ReferenceError',
	'SyntaxError',
	'TypeError',
	'URIError'
];

// ERR_ and SQLITE_ codes come from too many places to list. Each word starts with a
// letter and has at most three digits (HTTP2, TLSV1), which keeps out IP addresses and
// phone numbers. Known residual, here and in ERROR_NAME: code that builds a code or a
// class name out of a person's name (ERR_JANE, JaneError) gets it through.
// The tail starts with a digit, so a word can be read in one way only.
const PREFIXED_CODE = /^(?:ERR|SQLITE)(?:_[A-Z]+(?:\d{1,3}[A-Z]*)?)+$/;
const MAX_CODE = 64;
// EXXX is a list, not a pattern, because EDWARD and EMILY fit any pattern for it. It is
// Node's own list, plus the one code its DNS lookup makes up. The cost: a code that only
// a library uses (nodemailer's EAUTH) is left out.
const SYSTEM_CODES = [...getSystemErrorMap().values()]
	.map(([code]) => code)
	.filter((code) => code.startsWith('E'))
	.concat('ENOTFOUND');

const MAX_FILE = 256;

/**
 * The property's value, or undefined. Called once per property: a getter may answer
 * differently the second time, after the first answer passed the check.
 */
function read(source: unknown, key: string): unknown {
	try {
		return Reflect.get(source as object, key);
	} catch {
		// Not an object (anything can be thrown), a getter that throws, or a revoked Proxy.
		// The value is left out like any other that is no good, and whatever was caught
		// may hold personal data.
		return undefined;
	}
}

function matching(value: unknown, pattern: RegExp, max: number): string | undefined {
	return typeof value === 'string' && value.length <= max && pattern.test(value)
		? value
		: undefined;
}

function oneOf(value: unknown, list: readonly string[]): string | undefined {
	return list.find((item) => item === value);
}

/** Sets a field only when there is a value, so that no key is ever left undefined. */
function put<T, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
	if (value !== undefined) target[key] = value;
}

/** The fields both kinds of event have. */
function baseEvent(context: ReportContext, fingerprint: string[]): ReportEvent {
	const event: ReportEvent = {
		platform: 'node',
		level: 'error',
		fingerprint,
		tags: {},
		sdk: {
			// Not a "sentry." name, which is for Sentry's own.
			name: 'price-check.node',
			settings: { infer_ip: 'never' }
		}
	};
	put(event, 'event_id', matching(context.eventId, EVENT_ID, 32));
	const time = context.now.getTime();
	if (!Number.isNaN(time)) event.timestamp = new Date(time).toISOString();
	const version = matching(context.appVersion, VERSION, MAX_VERSION);
	if (version !== undefined) event.release = `price-check@${version}`;
	put(event.tags, 'os', oneOf(context.os, SYSTEMS));
	put(event.tags, 'arch', oneOf(context.arch, ARCHITECTURES));
	return event;
}

/**
 * Where an error belongs, the same in every version. That rules out the line number, the
 * hash in a page file's name (nodes/0.DILe1eZU.js, chunks/CdNqyi1B.js) and the page's
 * minified function names. The app's own frame comes before a dependency's, because one
 * library function fails for many callers.
 */
function placeOf(frames: ReportFrame[]): string[] {
	const frame = frames.find(({ file }) => !file.startsWith('node_modules/')) ?? frames[0];
	if (frame === undefined) return [];
	if (frame.file.startsWith('_app/')) {
		return [frame.file.replace(/\/(?:(\w+)\.)?[\w-]+\.js$/, '/$1')];
	}
	return frame.function === undefined ? [frame.file] : [frame.file, frame.function];
}

/**
 * The event for an unexpected error. `error` can be anything that was thrown, and nothing
 * it does when read makes this throw. Only its name, code, stack and message are read,
 * and the message only tells reportFrames where the stack's header ends.
 */
export function errorEvent(
	source: ReportErrorSource,
	error: unknown,
	context: ReportContext
): ReportEvent {
	const name = read(error, 'name');
	const type =
		(source === 'page'
			? oneOf(name, PAGE_ERROR_NAMES)
			: matching(name, ERROR_NAME, MAX_ERROR_NAME)) ?? 'Error';
	const code = read(error, 'code');
	const { appRoot, serverCwd, pageOrigin } = context.roots;
	const frames = reportFrames(
		read(error, 'stack'),
		{ appRoot, serverCwd, pageOrigin: source === 'page' ? pageOrigin : null },
		read(error, 'message')
	).filter(({ file }) => file.length <= MAX_FILE);

	const from = oneOf(source, SOURCES);
	const event = baseEvent(context, ['error', from ?? 'unknown', type, ...placeOf(frames)]);
	put(event.tags, 'source', from);
	put(event.tags, 'code', matching(code, PREFIXED_CODE, MAX_CODE) ?? oneOf(code, SYSTEM_CODES));

	const exception: EventException = { type };
	// Sentry takes no empty list, and wants the innermost frame last.
	if (frames.length > 0) exception.stacktrace = { frames: frames.map(eventFrame).reverse() };
	event.exception = { values: [exception] };
	return event;
}

function eventFrame(frame: ReportFrame): EventFrame {
	const out: EventFrame = { filename: frame.file, lineno: frame.line, colno: frame.column };
	put(out, 'function', frame.function);
	return out;
}

/**
 * The event for a failed check, and the only one that names a product. The watch id stays
 * out: it would tie the reports of one install together. The caller reports REPORTED_KINDS
 * only; any other kind is left out here.
 */
export function checkEvent(
	failure: Extract<SettledCheck, { ok: false }>,
	context: ReportContext
): ReportEvent {
	const kind = oneOf(read(failure, 'reason'), REPORTED_KINDS);
	const stage = oneOf(read(failure, 'stage'), ADAPTER_STAGES);
	const shop = matching(read(failure, 'shop'), SHOP, MAX_SHOP);
	const asin = matching(read(failure, 'productId'), ASIN, 10);

	// Not by product: a shop that changes its pages breaks all of them at once.
	const event = baseEvent(context, [
		'check',
		shop ?? 'unknown',
		kind ?? 'unknown',
		stage ?? 'unknown'
	]);
	put(event.tags, 'kind', kind);
	put(event.tags, 'stage', stage);
	put(event.tags, 'shop', shop);
	put(event.tags, 'asin', asin);
	// Sentry titles an event by its exception, and calls one without it unlabeled.
	if (kind !== undefined) event.exception = { values: [{ type: kind }] };
	return event;
}
