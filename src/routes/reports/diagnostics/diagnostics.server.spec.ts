import type { RequestEvent } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createLocalRequestHandle } from '#lib/server/local-request.ts';
import {
	publishReportBridge,
	type ReportBridge,
	type ReportStatus
} from '#lib/server/report-bridge.ts';
import * as endpoint from './+server.ts';

const REPORTS_KEY = Symbol.for('price-check.reports');
const TEXT = '{\n\t"events": []\n}\n';

const bridge = {
	status: vi.fn<ReportBridge['status']>(),
	setAnswer: vi.fn<ReportBridge['setAnswer']>(),
	reportError: vi.fn<ReportBridge['reportError']>(),
	checkSettled: vi.fn<ReportBridge['checkSettled']>(),
	diagnostics: vi.fn<ReportBridge['diagnostics']>()
};
let logs: MockInstance[] = [];
let fetched: MockInstance;

beforeEach(() => {
	for (const method of Object.values(bridge)) method.mockReset();
	bridge.status.mockReturnValue({ available: true, answer: 'yes' });
	bridge.diagnostics.mockReturnValue(TEXT);
	publishReportBridge(bridge);
	fetched = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no request expected'));
	logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
		vi.spyOn(console, level).mockImplementation(() => {})
	);
});

afterEach(() => {
	delete (globalThis as { [REPORTS_KEY]?: unknown })[REPORTS_KEY];
	// Every test here, whatever else it is about: the endpoint reads the text and does
	// nothing else.
	for (const log of logs) expect(log).not.toHaveBeenCalled();
	expect(fetched).not.toHaveBeenCalled();
	expect(bridge.status).not.toHaveBeenCalled();
	expect(bridge.setAnswer).not.toHaveBeenCalled();
	expect(bridge.reportError).not.toHaveBeenCalled();
	expect(bridge.checkSettled).not.toHaveBeenCalled();
	vi.restoreAllMocks();
});

/** The endpoint's answer, behind the hook every response passes through. */
async function get(): Promise<Response> {
	const request = new Request('http://127.0.0.1:4321/reports/diagnostics', {
		headers: { host: '127.0.0.1:4321' }
	});
	return createLocalRequestHandle()({
		event: { request } as RequestEvent,
		resolve: async (event) => endpoint.GET(event as Parameters<typeof endpoint.GET>[0])
	});
}

const bytes = async (response: Response) => Buffer.from(await response.arrayBuffer());

it('is a JSON attachment that is neither stored nor sniffed, each header once', async () => {
	const response = await get();
	expect(response.status).toBe(200);
	// A header set twice would read "a, a".
	expect(Object.fromEntries(response.headers)).toEqual({
		'cache-control': 'no-store',
		'content-disposition': 'attachment; filename="price-check-diagnostics.json"',
		'content-type': 'application/json',
		'x-content-type-options': 'nosniff',
		'x-frame-options': 'DENY'
	});
});

describe("the body is the bridge's text, byte for byte", () => {
	it.each([
		['as main lays it out', TEXT],
		['non-ASCII', '{"name":"Größe – 価格 🛒    "}'],
		['a byte order mark and CRLF', '﻿{}\r\n'],
		['repeated keys, odd spacing and escapes', ' { "a":1.0,"a" : 1e2, "b":"\\u00fc\\/" }  '],
		['not JSON', 'not {json'],
		['empty', '']
	])('%s', async (_name, text) => {
		bridge.diagnostics.mockReturnValue(text);
		const response = await get();
		expect(response.status).toBe(200);
		expect(await bytes(response)).toEqual(Buffer.from(text, 'utf8'));
		expect(bridge.diagnostics).toHaveBeenCalledTimes(1);
	});

	it('is read anew for every request', async () => {
		expect(await (await get()).text()).toBe(TEXT);
		bridge.diagnostics.mockReturnValue('{"later":true}');
		expect(await (await get()).text()).toBe('{"later":true}');
	});
});

// afterEach checks that the status isn't even read.
it.each<ReportStatus>([
	{ available: true, answer: 'yes' },
	{ available: true, answer: 'no' },
	{ available: true, answer: 'unset' },
	{ available: false, answer: 'yes' },
	{ available: false, answer: 'no' },
	{ available: false, answer: 'unset' }
])('whatever the consent: available $available, answer $answer', async (status) => {
	bridge.status.mockReturnValue(status);
	const response = await get();
	expect(response.status).toBe(200);
	expect(response.headers.get('content-disposition')).toMatch(/^attachment;/);
	expect(await response.text()).toBe(TEXT);
});

it('is a plain 404 without a bridge', async () => {
	delete (globalThis as { [REPORTS_KEY]?: unknown })[REPORTS_KEY];
	// Returned, not thrown: get() would reject.
	const response = await get();
	expect(response.status).toBe(404);
	expect(Object.fromEntries(response.headers)).toEqual({
		'cache-control': 'no-store',
		'content-type': 'text/plain; charset=utf-8',
		'x-content-type-options': 'nosniff',
		'x-frame-options': 'DENY'
	});
	expect(await response.text()).toBe('Not Found');
});

it("leaves a failing diagnostics() to Kit's error handling", async () => {
	const failure = new Error('planted-marker');
	bridge.diagnostics.mockImplementation(() => {
		throw failure;
	});
	// The same error, unanswered and unlogged here: handleError logs its type and frames,
	// reports it once, and Kit answers 500 'Internal Error' (hooks.server.spec.ts).
	await expect(get()).rejects.toBe(failure);
});

it('exports GET only, so Kit answers HEAD from it and 405 to every other method', () => {
	expect(Object.keys(endpoint)).toEqual(['GET']);
});
