// Lets main report an unhandled rejection without changing what the app does about it
// (07-error-reporting c-4).
//
// Electron runs the main process with --unhandled-rejections=warn-with-error-code. Node
// then prints two warnings, sets the exit code to 1 and carries on, but only while
// nothing listens for 'unhandledRejection'. A listener therefore has to do both itself.
// What follows mirrors emitUnhandledRejectionWarning and
// warnWithErrorCodeUnhandledRejectionsMode in Node's lib/internal/process/promises.js
// (v24.23.0, the Node in Electron 45.6.1) step by step, including how often it reads
// reason.stack. rejection-observer.spec compares the result with a process that has no
// listener.
//
// Two differences can't be avoided. Node numbers every rejection, also one handled in the
// same tick, and tells no one, so the id here can be lower than the one in Node's later
// "handled asynchronously" warning. And with --trace-warnings, the first warning's trace
// shows this file instead of Node's.
//
// Runs in the Electron main bundle (no electron import) and, in the spec, under Node type
// stripping: erasable syntax only.

const WARNING_NAME = 'UnhandledPromiseRejectionWarning';

/** Node's second warning, word for word. */
class UnhandledPromiseRejectionWarning extends Error {
	name = WARNING_NAME;

	constructor(id: number) {
		super(
			'Unhandled promise rejection. This error originated either by ' +
				'throwing inside of an async function without a catch block, ' +
				'or by rejecting a promise which was not handled with .catch(). ' +
				'To terminate the node process on unhandled promise ' +
				'rejection, use the CLI flag `--unhandled-rejections=strict` (see ' +
				'https://nodejs.org/api/cli.html#cli_unhandled_rejections_mode). ' +
				`(rejection id: ${id})`
		);
		// Like Node's, without frames: they would only show this file.
		this.stack = `${WARNING_NAME}: ${this.message}`;
	}
}

const NOT_A_SYMBOL = ' is not a symbol';

/**
 * The text Node prints for a reason without a stack, found without running any code of
 * the reason's: no toString, getter or Proxy trap.
 *
 * Node uses a V8 function that JavaScript can't call. V8 also uses it for the values it
 * quotes in its own errors, and Symbol.keyFor quotes whatever it is given that isn't a
 * symbol.
 */
function sideEffectFreeText(reason: unknown): string {
	if (reason === null || (typeof reason !== 'object' && typeof reason !== 'function')) {
		return String(reason);
	}
	try {
		Symbol.keyFor(reason as unknown as symbol);
	} catch (error) {
		// Always lands here; the error's message is the result.
		const { message } = error as Error;
		if (message.endsWith(NOT_A_SYMBOL)) return message.slice(0, -NOT_A_SYMBOL.length);
	}
	// Only if V8 words that error differently one day.
	return typeof reason;
}

function hasOwnStack(reason: unknown): reason is { stack: string } {
	return typeof reason === 'object' && reason !== null && Object.hasOwn(reason, 'stack');
}

/**
 * Calls onRejection with the reason of every unhandled rejection, after doing what the
 * process would have done without a listener. Call it once per process, and add no other
 * 'unhandledRejection' listener: each call would print the warnings again.
 */
export function observeRejections(
	proc: Pick<NodeJS.Process, 'on' | 'emitWarning' | 'exitCode'>,
	onRejection: (reason: unknown) => void
): void {
	let lastId = 0;

	proc.on('unhandledRejection', (reason: unknown) => {
		const warning = new UnhandledPromiseRejectionWarning(++lastId);
		try {
			if (hasOwnStack(reason)) {
				warning.stack = reason.stack;
				proc.emitWarning(reason.stack, WARNING_NAME);
			} else {
				proc.emitWarning(sideEffectFreeText(reason), WARNING_NAME);
			}
		} catch {
			// The reason's stack can't be read or isn't text. Its error says nothing about the
			// rejection, and thrown from here it would open Electron's error dialog. Node
			// falls back to the plain text too.
			proc.emitWarning(sideEffectFreeText(reason), WARNING_NAME);
		}
		proc.emitWarning(warning);
		proc.exitCode = 1;

		// In an async function, a throw and a rejected promise both end in the one catch.
		(async () => onRejection(reason))().catch(() => {
			// Dropped: reporting must never cause another error. Passed on, it would be a new
			// uncaught exception, or a new unhandled rejection that calls onRejection again,
			// without end.
		});
	});
}
