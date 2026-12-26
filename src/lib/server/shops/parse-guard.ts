// A size cap and a time limit around parsing a shop page and everything read from the
// parsed page: some pages parse in milliseconds and take minutes to search, so a caller
// does all its reading inside fn and never returns the tree (spec c-6, SEC-30). Imported
// by the adapter:check CLI and Electron's main process as well as the server, so it
// runs under Node type stripping: node: builtins only, explicit .ts extensions,
// erasable syntax only.
//
// The parse is synchronous on the one thread that also runs the app, so a check
// after it can't stop a page that never finishes. vm's timeout can: a watchdog
// thread terminates the running JavaScript at the limit, including a function
// from this realm called from inside the new context, such as node-html-parser's
// parse. The context runs nothing but that call; it is not a sandbox.
import { Buffer } from 'node:buffer';
import { Script } from 'node:vm';
import { MAX_PAGE_BYTES } from './http-client.ts';

/** The longest a page's parse and all reading of the result may run together, in milliseconds. */
export const PARSE_TIMEOUT_MS = 2000;

export type GuardOptions = {
	/** The largest page parsed, in UTF-8 bytes; exactly this many is parsed. Default MAX_PAGE_BYTES. */
	maxBytes?: number;
	/** Default PARSE_TIMEOUT_MS. */
	timeoutMs?: number;
};

export class PageTooLarge extends Error {
	readonly bytes: number;
	readonly maxBytes: number;

	constructor(bytes: number, maxBytes: number) {
		super(`page is ${bytes} bytes, over the ${maxBytes} byte cap`);
		this.name = 'PageTooLarge';
		this.bytes = bytes;
		this.maxBytes = maxBytes;
	}
}

export class ParseTimeout extends Error {
	readonly timeoutMs: number;

	constructor(timeoutMs: number, options?: { cause?: unknown }) {
		super(`page parse ran past ${timeoutMs} ms`, options);
		this.name = 'ParseTimeout';
		this.timeoutMs = timeoutMs;
	}
}

/** Compiled once; each guarded parse runs it in a fresh context. */
const RUN = new Script('run()');

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * fn(html), refused with PageTooLarge before fn is called when html is over maxBytes,
 * and ended with ParseTimeout when it runs past timeoutMs. fn's own return value and
 * throws come back unchanged. fn must be synchronous: work it leaves to a promise
 * runs after the guard has returned, outside the limit.
 */
export function guardedParse<T>(
	html: string,
	fn: (html: string) => T,
	{ maxBytes = MAX_PAGE_BYTES, timeoutMs = PARSE_TIMEOUT_MS }: GuardOptions = {}
): T {
	const bytes = Buffer.byteLength(html, 'utf8');
	if (bytes > maxBytes) throw new PageTooLarge(bytes, maxBytes);

	// fn's result is caught here, in this realm, and handed back as the script's value,
	// so whatever runInNewContext throws is vm's own: a termination is not catchable by
	// this try, and fn's own error is never mistaken for the timeout, whatever its code.
	const run = (): Outcome<T> => {
		try {
			return { ok: true, value: fn(html) };
		} catch (error) {
			return { ok: false, error };
		}
	};

	let outcome: Outcome<T>;
	try {
		outcome = RUN.runInNewContext({ run }, { timeout: timeoutMs }) as Outcome<T>;
	} catch (error) {
		if ((error as { code?: unknown }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
			throw new ParseTimeout(timeoutMs, { cause: error });
		}
		throw error;
	}

	if (!outcome.ok) throw outcome.error;
	return outcome.value;
}
