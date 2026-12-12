// The built server with a fake report bridge, for report-consent.e2e.ts: started by
// node-server.ts through its `entry` option, in place of build/index.js. It does what the
// Electron main process does (src/desktop/main.ts): publish a bridge, then import the
// server. The app itself has no part in the test.
//
// The answer is kept by the app's own store (report-consent.ts), so all a page can notice
// is as in src/desktop/reporter.ts: a "no" counts at once, even if it can't be stored; a
// "yes" counts only once it is stored, and not if a "no" overtook it; without a report
// address nothing can be answered. It differs from the real reporter in this:
// - It sends nothing, has no limits, and drops no repeated error: every call is recorded.
// - It refuses an argument the bridge's types don't allow. The real one is lenient.
// - diagnostics() is a fixed text, not the errors reported so far.
// - With REPORT_FAKE_HOLD_YES, storing an answer waits for the first "no".
//
// Plain Node type stripping: explicit .ts imports, no $app/*.
import { appendFileSync, readFileSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { inspect } from 'node:util';
import { createReportConsent } from '../src/desktop/report-consent.ts';
import { publishReportBridge, type ReportErrorSource } from '../src/lib/server/report-bridge.ts';

const SOURCES: readonly ReportErrorSource[] = ['main', 'server', 'page', 'scheduler', 'updater'];
const CHECK_KEYS = ['ok', 'watchId', 'shop', 'productId', 'reason', 'stage'];

function required(name: string): string {
	const value = process.env[name];
	if (value === undefined) throw new Error(`report-bridge-entry: ${name} is not set`);
	return value;
}

/** '1' in a build with a report address, '0' in one without. */
const available = required('REPORT_FAKE_AVAILABLE') === '1';
/** Where the answer is kept, so that it survives a restart. */
const answerFile = required('REPORT_FAKE_ANSWER_FILE');
/** Every call, one JSON object per line. */
const callsFile = required('REPORT_FAKE_CALLS_FILE');
/** A copy of all that the server prints. */
const outputFile = required('REPORT_FAKE_OUTPUT_FILE');
const diagnostics = required('REPORT_FAKE_DIAGNOSTICS');
/** An answer to store before the server starts; without it, the kept one counts. */
const startAnswer = process.env.REPORT_FAKE_ANSWER;
const holdYes = process.env.REPORT_FAKE_HOLD_YES === '1';

for (const stream of [process.stdout, process.stderr]) {
	const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
	stream.write = (chunk: string | Uint8Array, ...rest: unknown[]) => {
		appendFileSync(outputFile, chunk);
		return write(chunk, ...rest);
	};
}

function record(call: Record<string, unknown>): void {
	appendFileSync(callsFile, `${JSON.stringify(call)}\n`);
}

/** The spec fails on any such record, because the server may well swallow the error. */
function refuse(method: string, invalid: string): never {
	record({ method, invalid });
	throw new TypeError(`report-bridge-entry: ${method}: ${invalid}`);
}

const refused = Promise.withResolvers<void>();
const consent = createReportConsent(answerFile, {
	readFileSync,
	open,
	rm,
	rename: async (from, to) => {
		if (holdYes) await refused.promise;
		await rename(from, to);
	}
});
consent.onWithdrawn(() => refused.resolve());

if (startAnswer !== undefined) {
	if (startAnswer !== 'yes' && startAnswer !== 'no') {
		throw new Error('report-bridge-entry: REPORT_FAKE_ANSWER is neither yes nor no');
	}
	if (!(await consent.set(startAnswer))) {
		throw new Error('report-bridge-entry: the starting answer could not be stored');
	}
}

publishReportBridge({
	status() {
		const status = { available, answer: consent.answer() };
		record({ method: 'status', ...status });
		return status;
	},
	async setAnswer(answer: unknown) {
		if (answer !== 'yes' && answer !== 'no') refuse('setAnswer', inspect(answer));
		record({ method: 'setAnswer', answer });
		return available && consent.set(answer);
	},
	reportError(source, error: unknown) {
		if (!SOURCES.includes(source)) refuse('reportError', inspect(source));
		const { name, message, stack } = error instanceof Error ? error : {};
		// `all` has every other property and the cause too: a message must not hide in them.
		const all = inspect(error, { depth: null, showHidden: true });
		record({ method: 'reportError', source, name, message, stack, all });
	},
	checkSettled(check) {
		const unknown = Object.keys(check).filter((key) => !CHECK_KEYS.includes(key));
		if (typeof check.ok !== 'boolean' || unknown.length > 0) {
			refuse('checkSettled', inspect(check));
		}
		record({ method: 'checkSettled', check });
	},
	diagnostics() {
		record({ method: 'diagnostics' });
		return diagnostics;
	}
});

await import(new URL('../build/index.js', import.meta.url).href);
