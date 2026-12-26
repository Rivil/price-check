// Takes the page's uncaught errors and hands them to main through the report bridge
// (07-error-reporting c-4, c-7). Main decides whether anything is sent, and builds the
// report. The body is untrusted and can hold personal data: none of it is logged, and
// nothing but the name and the stack goes on. Every answer is returned, never thrown, so
// that no bad body becomes an unexpected server error of its own.
import { reportError } from '#lib/server/report-bridge.ts';
import type { RequestHandler } from './$types';

const MAX_BODY = 16 * 1024;

// A line of a stack's frames. "." takes no line break of any kind, so one that split()
// leaves in (the \r of \r\n, U+2028) can't carry text behind it.
const FRAME_LINE = /^ {4}at .*$/;

export const POST: RequestHandler = async ({ request }) => {
	const body = await readBody(request.body);
	if (typeof body === 'number') return answer(body);
	const error = pageError(body);
	if (error === null) return answer(400);
	reportError('page', error);
	return answer(204);
};

const answer = (status: 204 | 400 | 413) => new Response(null, { status });

/**
 * The whole body, or the status to refuse it with. Counts what arrives: Content-Length
 * can be missing or wrong. Over the limit it stops reading but doesn't cancel the body:
 * that would destroy the connection before the answer is sent. Kit discards what is
 * left once the answer is out.
 */
async function readBody(body: Request['body']): Promise<Uint8Array | 400 | 413> {
	if (body === null) return 400;
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return Buffer.concat(chunks);
			size += value.byteLength;
			if (size > MAX_BODY) return 413;
			chunks.push(value);
		}
	} catch (error) {
		// Not passed on: it isn't a fault of the app. Either adapter-node's own limit
		// (BODY_SIZE_LIMIT, 512 KB by default) was hit, which it checks against
		// Content-Length before the first read, or the page went away while sending.
		return (error as { status?: unknown } | null)?.status === 413 ? 413 : 400;
	}
}

/**
 * The page's error, rebuilt from its name and stack, or null if the body is anything else.
 * Other fields are ignored.
 *
 * The stack has to be frames only. With its "Name: message" header, main couldn't tell a
 * line of the message from a frame, because the message itself is never posted.
 */
function pageError(body: Uint8Array): Error | null {
	let data: unknown;
	try {
		data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
	} catch {
		// Dropped on purpose: the parser's message quotes the body.
		return null;
	}
	const { name, stack } = (data ?? {}) as { name?: unknown; stack?: unknown };
	if (typeof name !== 'string' || typeof stack !== 'string') return null;
	if (stack !== '' && !stack.split('\n').every((line) => FRAME_LINE.test(line))) return null;

	const error = new Error('');
	error.name = name;
	error.stack = stack;
	return error;
}
