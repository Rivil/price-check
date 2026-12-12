// Sends the page's uncaught errors to the app's own server (07-error-reporting c-4, c-7),
// which hands them to main. The user was promised that an error's message never leaves
// the machine, and this is the last place that can tell the message from the frames:
// the server and main only see lines, and a message can hold lines shaped like frames.
//
// Two things keep it in. A stack is sent only if its header is there word for word, and
// empty otherwise. And no line of it is sent as it stands: what goes out is the address of
// a script this page has loaded, with a line and a column number.
//
// What was thrown can be anything, and everything on it is untrusted.

const ENDPOINT = '/reports/page-error';
const MAX_POSTS = 10;
// Frames are plain ASCII, so the JSON around them adds little: the endpoint takes 16 KB.
const MAX_STACK = 8 * 1024;
// The browser lists 250 loaded files by default, product images and data requests included,
// and then stops. A window can stay open for weeks.
const MAX_RESOURCES = 10_000;

// The names main takes for a page error (PAGE_ERROR_NAMES in src/desktop/report-event.ts).
// Code can put any text into error.name, so every other name is sent as Error.
const NAMES: readonly unknown[] = [
	'Error',
	'AggregateError',
	'EvalError',
	'RangeError',
	'ReferenceError',
	'SyntaxError',
	'TypeError',
	'URIError'
];

// The endpoint's own check. "." takes no line break of any kind.
const FRAME_LINE = /^ {4}at .*$/;

// Numbers up to 99,999. The build's largest script has about 48,000 characters in all, so
// no line or column of it comes near, and a phone number has more digits. A frame past the
// limit is dropped.
const LOCATION = /^(.+):([1-9]\d{0,4}):([1-9]\d{0,4})$/;

// A script's path in the build. No query or hash: text could be in those.
const SCRIPT_PATH = /^\/_app\/[\w./-]+\.js$/;

const seen = new WeakSet<WeakKey>();
// Every object, functions included. Not by typeof: document.all is one that says 'undefined'.
const isObject = (value: unknown): value is object => Object(value) === value;
let posts = 0;
let installed = false;

/** Reports every uncaught error and unhandled rejection from now on. */
export function installPageErrors(): void {
	if (installed) return;
	installed = true;
	// Not in the capture phase, where a failed image or script would arrive too. Neither
	// listener calls preventDefault: the browser still prints the error.
	window.addEventListener('error', (event) => {
		// Without an error it is a notice of the browser's (ResizeObserver), comes from another
		// origin's script ("Script error.") or is a plain event that has none. `throw null`
		// and `throw undefined` look the same and are lost.
		if (event.error != null) report(event.error);
	});
	window.addEventListener('unhandledrejection', (event) => report(event.reason));
	performance.setResourceTimingBufferSize(MAX_RESOURCES);
}

/**
 * Posts the error's name and frames, at most MAX_POSTS times per page load and once per
 * object. Text and other primitives have no identity, so each one counts. Never throws.
 */
export function report(error: unknown): void {
	void send(error);
}

/** Async so that whatever goes wrong, at once or later, ends in the one catch. */
async function send(error: unknown): Promise<void> {
	try {
		if (posts >= MAX_POSTS) return;
		if (isObject(error)) {
			if (seen.has(error)) return;
			seen.add(error);
		}
		posts += 1;
		await fetch(ENDPOINT, {
			method: 'POST',
			// The app's session cookie is needed.
			credentials: 'same-origin',
			// The post still goes out when the page is being left.
			keepalive: true,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(describe(error))
		});
	} catch {
		// Dropped on purpose, like an answer of 4xx or 5xx: passed on, it would be an
		// unhandled rejection, which is reported, and so on without end.
	}
}

/** The only two things that are sent. Each property is read once: a getter can change its answer. */
function describe(error: unknown): { name: string; stack: string } {
	const blank = { name: 'Error', stack: '' };
	try {
		// False for anything only made to look like an error, whose "stack" is any text, and
		// for a Proxy. A browser without isError sends no details, which only the web build
		// can meet, and nothing is reported from there.
		if (!Error.isError?.(error)) return blank;
		const { name, message, stack }: Record<'name' | 'message' | 'stack', unknown> = {
			name: error.name,
			message: error.message,
			stack: error.stack
		};
		return {
			name: NAMES.includes(name) ? (name as string) : 'Error',
			stack: frames(name, message, stack)
		};
	} catch {
		// A getter threw. What it threw may hold private text, and says nothing about the error.
		return blank;
	}
}

/**
 * Where the stack's frames are in the app's own scripts, one per line, or '' when it isn't
 * certain which lines are frames.
 *
 * V8 puts the message into the header when the error is made (some versions: when the
 * stack is first read). If the message was changed after that, the header doesn't match
 * and nothing is sent. A line after the header that isn't a frame means the same: V8 writes
 * none, so the text isn't all V8's.
 *
 * One case passes both checks: a message cut back to just before lines that are all shaped
 * like frames. What is left has the form of a genuine stack, and the ErrorEvent doesn't
 * help, because its text is made from the message as it is when the error is thrown. Then
 * scriptLocation is what keeps the text in. All that can be made up is which loaded script
 * a frame names, and a line and a column number within the limit.
 */
function frames(name: unknown, message: unknown, stack: unknown): string {
	if (typeof name !== 'string' || typeof message !== 'string' || typeof stack !== 'string') {
		return '';
	}
	// Without a name the message is the whole header, and clearing both would match any
	// message that starts with a line break.
	if (name === '') return '';
	const header = message === '' ? name : `${name}: ${message}`;
	if (!stack.startsWith(`${header}\n`)) return '';
	const lines = stack.slice(header.length + 1).split('\n');
	if (!lines.every((line) => FRAME_LINE.test(line))) return '';

	const scripts = loadedScripts();
	const kept: string[] = [];
	let size = 0;
	for (const line of lines) {
		const location = scriptLocation(line, scripts);
		if (location === null) continue;
		size += location.length + 1;
		if (size > MAX_STACK) break;
		kept.push(location);
	}
	return kept.join('\n');
}

/**
 * The frame rebuilt as its location alone, or null if it isn't in one of the scripts. The
 * function name is left out: the build minifies it, and it could be a word of a message.
 */
function scriptLocation(line: string, scripts: Set<string>): string | null {
	// "at fn (location)", or "at location" alone, which can have "async " in front.
	const where = line.endsWith(')')
		? line.slice(line.lastIndexOf('(') + 1, -1)
		: line.slice(line.lastIndexOf(' ') + 1);
	const parts = LOCATION.exec(where);
	if (parts === null || !scripts.has(parts[1])) return null;
	return `    at ${parts[1]}:${parts[2]}:${parts[3]}`;
}

/**
 * The addresses of the build's scripts that this page has loaded, by the browser's own
 * list. A script is on it before its first line runs, whether it was imported, preloaded
 * or came from the cache. So is a request that failed or brought something else, hence the
 * checks. One that is missing for any reason only costs its frames.
 */
function loadedScripts(): Set<string> {
	// TypeScript doesn't know contentType yet.
	const entries = performance.getEntriesByType('resource') as (PerformanceResourceTiming & {
		contentType?: string;
	})[];
	return new Set(
		entries
			.filter(
				({ name, initiatorType, responseStatus, contentType }) =>
					// 'other' is a preload. Not fetch or img: those run nothing.
					(initiatorType === 'script' || initiatorType === 'other') &&
					responseStatus === 200 &&
					contentType === 'text/javascript' &&
					name.startsWith(`${location.origin}/`) &&
					SCRIPT_PATH.test(name.slice(location.origin.length))
			)
			.map(({ name }) => name)
	);
}
