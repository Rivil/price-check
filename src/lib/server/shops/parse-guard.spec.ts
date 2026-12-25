import { afterEach, describe, expect, it, vi } from 'vitest';
import { Buffer } from 'node:buffer';
import { readdirSync, readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { parse } from 'node-html-parser';
import { MAX_PAGE_BYTES } from './http-client.ts';
import { PARSE_TIMEOUT_MS, PageTooLarge, ParseTimeout, guardedParse } from './parse-guard.ts';
import { failure } from './types.ts';

/** The deadline the timeout tests set, and how late past it ParseTimeout may arrive. */
const DEADLINE_MS = 50;
const MARGIN_MS = 500;

/**
 * How long a "runaway" loop spins before it gives up by itself. A guard that fails to
 * end it then makes the test fail on a returned 'escaped' after this long, instead of
 * leaving the vitest worker spinning: a synchronous loop can't be stopped by
 * vitest's own test timeout, which runs on the same thread.
 */
const ESCAPE_MS = 2500;

/** for(;;) with an escape hatch only a broken guard ever reaches. */
function runaway(): string {
	const stop = performance.now() + ESCAPE_MS;
	for (;;) {
		if (performance.now() > stop) return 'escaped';
	}
}

/**
 * node-html-parser is quadratic on a run of unclosed tags (SEC-30): this page is
 * about 150 KB, far under the cap, and takes seconds to parse unguarded.
 */
const PATHOLOGICAL = '<div>'.repeat(30_000);

/** Runs act and returns what it threw, so the error itself can be compared. */
function thrown(act: () => unknown): unknown {
	try {
		act();
	} catch (error) {
		return error;
	}
	throw new Error('expected a throw');
}

const FIXTURES_DIR = new URL('./amazon/fixtures/', import.meta.url);
const FIXTURE_PAGES = readdirSync(FIXTURES_DIR).filter((name) => name.endsWith('.html'));

afterEach(() => {
	vi.restoreAllMocks();
});

describe('guardedParse', () => {
	it('ends a runaway parse', () => {
		const started = performance.now();
		const error = thrown(() => guardedParse('<p>x</p>', runaway, { timeoutMs: DEADLINE_MS }));
		const elapsed = performance.now() - started;

		expect(error).toBeInstanceOf(ParseTimeout);
		expect((error as ParseTimeout).timeoutMs).toBe(DEADLINE_MS);
		expect(elapsed).toBeGreaterThanOrEqual(DEADLINE_MS - 5);
		expect(elapsed).toBeLessThan(DEADLINE_MS + MARGIN_MS);
	});

	it('ends a pathological page', () => {
		expect(Buffer.byteLength(PATHOLOGICAL)).toBeLessThan(MAX_PAGE_BYTES);

		const started = performance.now();
		const error = thrown(() => guardedParse(PATHOLOGICAL, parse, { timeoutMs: DEADLINE_MS }));

		expect(error).toBeInstanceOf(ParseTimeout);
		expect(performance.now() - started).toBeLessThan(DEADLINE_MS + MARGIN_MS);
	});

	it('ends a page that parses fast but is slow to read', () => {
		// Every nested box is searched for all the prices inside it.
		const page =
			'<div class="box">'.repeat(200) + '<i class="price"></i>'.repeat(4000) + '</div>'.repeat(200);
		const timeoutMs = 200;
		expect(guardedParse(page, (html) => parse(html).childNodes.length, { timeoutMs })).toBe(1);

		const started = performance.now();
		const error = thrown(() =>
			guardedParse(
				page,
				(html) => {
					const boxes = parse(html).querySelectorAll('.box');
					return boxes.map((box) => box.querySelectorAll('.price').length);
				},
				{ timeoutMs }
			)
		);

		expect(error).toBeInstanceOf(ParseTimeout);
		expect(performance.now() - started).toBeLessThan(timeoutMs + MARGIN_MS);
	});

	it('a timeout leaves the parser usable', () => {
		expect(() => guardedParse(PATHOLOGICAL, parse, { timeoutMs: DEADLINE_MS })).toThrow(
			ParseTimeout
		);
		expect(() => guardedParse('<p>x</p>', runaway, { timeoutMs: DEADLINE_MS })).toThrow(
			ParseTimeout
		);

		const text = guardedParse('<div><p id="price">£19.99</p></div>', (html) => {
			return parse(html).querySelector('#price')?.text;
		});
		expect(text).toBe('£19.99');
		expect(guardedParse('ok', (html) => html.toUpperCase(), { timeoutMs: DEADLINE_MS })).toBe('OK');
	});

	it('refuses before parsing', () => {
		const fn = vi.fn((html: string) => html.length);
		const over = 'a'.repeat(MAX_PAGE_BYTES + 1);

		const error = thrown(() => guardedParse(over, fn));

		expect(error).toBeInstanceOf(PageTooLarge);
		expect((error as PageTooLarge).maxBytes).toBe(MAX_PAGE_BYTES);
		expect(fn).not.toHaveBeenCalled();

		// Fewer UTF-16 code units than the cap, one UTF-8 byte over it.
		const multibyte = '£'.repeat(MAX_PAGE_BYTES / 2) + 'a';
		expect(multibyte.length).toBeLessThan(MAX_PAGE_BYTES);
		expect(() => guardedParse(multibyte, fn)).toThrow(PageTooLarge);
		expect(fn).not.toHaveBeenCalled();
	});

	it('cap boundary', () => {
		const fn = vi.fn((html: string) => html.length);
		const euros = Math.floor(MAX_PAGE_BYTES / 3);
		const pages = [
			'a'.repeat(MAX_PAGE_BYTES),
			'£'.repeat(MAX_PAGE_BYTES / 2),
			'€'.repeat(euros) + 'a'.repeat(MAX_PAGE_BYTES - euros * 3),
			'😀'.repeat(MAX_PAGE_BYTES / 4)
		];

		for (const page of pages) {
			expect(Buffer.byteLength(page, 'utf8')).toBe(MAX_PAGE_BYTES);
			expect(guardedParse(page, fn)).toBe(page.length);
		}
		expect(fn).toHaveBeenCalledTimes(pages.length);

		// A caller's own cap moves the boundary the same way.
		expect(guardedParse('££', fn, { maxBytes: 4 })).toBe(2);
		expect(() => guardedParse('££a', fn, { maxBytes: 4 })).toThrow(PageTooLarge);
	});

	it('fixtures pass', () => {
		expect(FIXTURE_PAGES.some((name) => name.startsWith('recorded-'))).toBe(true);
		expect(FIXTURE_PAGES.some((name) => name.startsWith('synthetic-'))).toBe(true);

		for (const name of FIXTURE_PAGES) {
			const html = readFileSync(new URL(name, FIXTURES_DIR), 'utf8');
			const root = guardedParse(html, parse);
			expect(root.childNodes.length, name).toBeGreaterThan(0);
		}
	});

	it('uses PARSE_TIMEOUT_MS by default', () => {
		expect(PARSE_TIMEOUT_MS).toBe(2000);
		const run = vi.spyOn(Script.prototype, 'runInNewContext');

		guardedParse('<p>x</p>', parse);

		expect(run).toHaveBeenCalledTimes(1);
		expect(run.mock.calls[0][1]).toMatchObject({ timeout: PARSE_TIMEOUT_MS });
	});

	it('other errors pass through', () => {
		const typeError = new TypeError('not a page');
		const error = thrown(() =>
			guardedParse('<p>x</p>', () => {
				throw typeError;
			})
		);
		expect(error).toBe(typeError);

		// Even an error carrying vm's timeout code is fn's own, not a ParseTimeout.
		const lookalike = Object.assign(new Error('nested'), { code: 'ERR_SCRIPT_EXECUTION_TIMEOUT' });
		expect(
			thrown(() =>
				guardedParse('<p>x</p>', () => {
					throw lookalike;
				})
			)
		).toBe(lookalike);

		// vm's own refusal of a bad limit is not a timeout either, and fn never runs.
		const fn = vi.fn(() => 1);
		const refusal = thrown(() => guardedParse('<p>x</p>', fn, { timeoutMs: 0 }));
		expect(refusal).not.toBeInstanceOf(ParseTimeout);
		expect(refusal).toMatchObject({ name: 'RangeError', code: 'ERR_OUT_OF_RANGE' });
		expect(fn).not.toHaveBeenCalled();
	});

	it('returns the value', () => {
		const result = failure('parse_failed', 'no price on the page', 'parse');
		expect(guardedParse('<p>x</p>', () => result)).toBe(result);

		const root = guardedParse('<p>x</p>', parse);
		expect(root.querySelector('p')?.text).toBe('x');
		expect(guardedParse('', () => undefined)).toBeUndefined();
	});
});
