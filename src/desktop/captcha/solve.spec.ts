import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import * as zlib from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSolver, solveCaptcha, type CaptchaBitmap } from './solve.ts';

vi.mock('node:zlib', async (importOriginal) => {
	const real = await importOriginal<typeof import('node:zlib')>();
	return { ...real, inflateSync: vi.fn(real.inflateSync) };
});

const HEIGHT = 70;
const BLACK = [0, 0, 0];
const WHITE = [255, 255, 255];

/** Block letters drawn from squares of 5 x 4: 20 wide, but for the I. No column is empty. */
const GLYPHS: Record<string, string[]> = {
	A: ['####', '#..#', '####'],
	B: ['###.', '####', '##.#'],
	C: ['####', '#...', '####'],
	D: ['##..', '#.##', '###.'],
	E: ['####', '##..', '####'],
	F: ['####', '###.', '#...'],
	I: ['##', '##', '##']
};
const glyph = (letter: string): string[] =>
	GLYPHS[letter].flatMap((row) => {
		const wide = [...row].map((square) => square.repeat(5)).join('');
		return [wide, wide, wide, wide];
	});

/** letters.json's format, built from the glyphs independently of the solver. */
function pack(shapes: Record<string, string[][]>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(shapes).map(([letter, list]) => {
			const records = list.map((rows) => {
				const bits = rows.join('').replace(/#/g, '1').replace(/\./g, '0');
				const bytes = bits.match(/.{1,8}/g)!.map((byte) => Number.parseInt(byte.padEnd(8, '0'), 2));
				return Buffer.from([bits.length >> 8, bits.length & 255, ...bytes]);
			});
			return [letter, deflateSync(Buffer.concat(records)).toString('base64')];
		})
	);
}

const letters = pack(
	Object.fromEntries(Object.keys(GLYPHS).map((letter) => [letter, [glyph(letter)]]))
);
const solve = createSolver(letters);

type Canvas = CaptchaBitmap & { set(x: number, y: number, bgr: number[]): void };

function canvas(width = 200, height = HEIGHT, colour = WHITE): Canvas {
	const bgra = new Uint8Array(width * height * 4);
	const set = (x: number, y: number, bgr: number[]) => bgra.set([...bgr, 255], (y * width + x) * 4);
	// Only whole pixels are filled, so a size with a fraction still gives a drawable image.
	const [columns, rows] = [Math.floor(width), Math.floor(height)];
	for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) set(x, y, colour);
	return { width, height, bgra, set };
}

/** Draws a shape with its left edge at x; what runs over the right edge wraps round. */
function drawShape(image: Canvas, shape: string[], x: number, y: number, ink = BLACK): void {
	shape.forEach((row, dy) =>
		[...row].forEach((square, dx) => {
			if (square === '#') image.set((x + dx) % image.width, y + dy, ink);
		})
	);
}

const draw = (image: Canvas, letter: string, x: number, y: number, ink = BLACK): void =>
	drawShape(image, glyph(letter), x, y, ink);

/** A solid block, for a letter of any size. */
const block = (width: number, height: number): string[] =>
	Array.from({ length: height }, () => '#'.repeat(width));

/** The word, one letter every 30 pixels, each at its own height. */
function word(text: string, { left = 10, ink = BLACK, image = canvas() } = {}): Canvas {
	[...text].forEach((letter, i) => draw(image, letter, left + i * 30, 5 + i * 7, ink));
	return image;
}

describe('solveCaptcha', () => {
	it('reads six drawn letters, wherever they stand', () => {
		expect(solve(word('ABCDEF'))).toBe('ABCDEF');
		expect(solve(word('FFDCBA', { left: 0 }))).toBe('FFDCBA');
	});

	it.each([
		['five letters', 'ABCDE'],
		['no seventh', 'ABCDEFA']
	])('all six or nothing: %s', (_name, text) => {
		const image = canvas(260);
		[...text].forEach((letter, i) => draw(image, letter, 10 + i * 30, 5));
		// Seven whole letters are not six with one wrapped round.
		expect(solve(image)).toBeNull();
	});

	it('all six or nothing: a narrow first letter has a part missing', () => {
		expect(solve(word('ABCDEI'))).toBe('ABCDEI');
		expect(solve(word('IABCDE'))).toBeNull();
	});

	it('all six or nothing: a first letter of the least width, and one column less', () => {
		// Both widths are on file, so only the width of the first letter can refuse one.
		const known = createSolver({ ...letters, ...pack({ G: [block(14, 12)], H: [block(13, 12)] }) });
		const firstIs = (width: number): Canvas => {
			const image = canvas();
			drawShape(image, block(width, 12), 10, 5);
			[...'ABCDE'].forEach((letter, i) => draw(image, letter, 40 + i * 30, 5));
			return image;
		};
		expect(known(firstIs(14))).toBe('GABCDE');
		expect(known(firstIs(13))).toBeNull();
		const last = word('ABCDE');
		drawShape(last, block(13, 12), 160, 5);
		expect(known(last)).toBe('ABCDEH');
	});

	it('all six or nothing: one flipped pixel in any letter', () => {
		for (let i = 0; i < 6; i++) {
			const image = word('ABCDEF');
			image.set(10 + i * 30, 5 + i * 7, WHITE);
			expect(solve(image), `letter ${i}`).toBeNull();
		}
		const speck = word('ABCDEF');
		speck.set(12, 40, BLACK);
		expect(solve(speck)).toBeNull();
	});

	it('threshold', () => {
		expect(solve(word('ABCDEF', { ink: [1, 1, 1] }))).toBe('ABCDEF');
		expect(solve(word('ABCDEF', { ink: [2, 2, 2] }))).toBeNull();
		const grey = word('ABCDEF');
		grey.set(12, 60, [2, 2, 2]);
		expect(solve(grey)).toBe('ABCDEF');
		grey.set(12, 60, [1, 1, 1]);
		expect(solve(grey)).toBeNull();
	});

	it('grey from bitmap', () => {
		// Blue weighs 0.114 and red 0.299: at 10, blue is grey 1 (ink) and red is grey 3.
		expect(solve(word('ABCDEF', { ink: [10, 0, 0] }))).toBe('ABCDEF');
		expect(solve(word('ABCDEF', { ink: [0, 0, 10] }))).toBeNull();
		expect(solve(word('ABCDEF', { ink: [0, 2, 0] }))).toBe('ABCDEF');
		expect(solve(word('ABCDEF', { ink: [0, 3, 0] }))).toBeNull();
		// Blue 13 is 1.48 and blue 14 is 1.60, which rounds up to grey 2.
		expect(solve(word('ABCDEF', { ink: [13, 0, 0] }))).toBe('ABCDEF');
		expect(solve(word('ABCDEF', { ink: [14, 0, 0] }))).toBeNull();
		expect(solve(word('ABCDEF', { ink: [255, 0, 0] }))).toBeNull();
	});

	it.each([
		['the greatest width', 400, 70, 'ABCDEF'],
		['one column more', 401, 70, null],
		['the greatest height', 200, 160, 'ABCDEF'],
		['one row more', 200, 161, null],
		['a fraction of a column', 200.5, 70, null],
		['a fraction of a row', 200, 70.5, null]
	])('size: %s', (_name, width, height, answer) => {
		// The same readable word each time, in as many bytes as the size asks for.
		const image = word('ABCDEF', { image: canvas(width, height) });
		expect(image.bgra).toHaveLength(width * height * 4);
		expect(solve(image)).toBe(answer);
	});

	it('size: an image one row high is read', () => {
		const widths = { A: 14, B: 15, C: 16, D: 17, E: 18, F: 19 };
		const shapes = Object.entries(widths).map(([letter, width]) => [letter, [block(width, 1)]]);
		const image = canvas(200, 1);
		Object.values(widths).forEach((width, i) => {
			drawShape(image, block(width, 1), 10 + i * 30, 0);
		});
		expect(createSolver(pack(Object.fromEntries(shapes)))(image)).toBe('ABCDEF');
	});

	it('wrapped: a last letter that runs over the edge', () => {
		// 8 of its 20 columns are at the right edge, the rest back at the left.
		const image = canvas();
		[...'ABCDEF'].forEach((letter, i) => draw(image, letter, 42 + i * 30, 5));
		expect(solve(image)).toBe('ABCDEF');
	});

	it("wrapped: a letter on file without the image's last column", () => {
		const cut = pack({
			...Object.fromEntries([...'ABCDE'].map((letter) => [letter, [glyph(letter)]])),
			F: [glyph('F').map((row) => row.slice(0, 7) + row.slice(8))]
		});
		const image = canvas();
		[...'ABCDEF'].forEach((letter, i) => draw(image, letter, 42 + i * 30, 5));
		expect(createSolver(cut)(image)).toBe('ABCDEF');
	});

	it('touching: two letters joined by one thin column', () => {
		const image = canvas();
		[...'ABCD'].forEach((letter, i) => draw(image, letter, 10 + i * 30, 5));
		draw(image, 'E', 130, 5);
		image.set(150, 10, BLACK);
		draw(image, 'F', 151, 9);
		expect(solve(image)).toBe('ABCDEF');
	});

	it('hostile images', () => {
		const started = performance.now();
		expect(solve(canvas())).toBeNull();
		expect(solve(canvas(200, HEIGHT, BLACK))).toBeNull();
		expect(solve(canvas(1, 1, BLACK))).toBeNull();
		// The largest that is read: six parts, two of them far wider than any letter.
		const wide = canvas(400, 160, BLACK);
		for (const x of [20, 200, 380]) for (let y = 0; y < 160; y++) wide.set(x, y, WHITE);
		expect(solve(wide)).toBeNull();
		// Six parts again, each past a record's 16-bit count of pixels.
		const huge = canvas(1000, 500, BLACK);
		for (const x of [20, 481, 942]) for (let y = 0; y < 500; y++) huge.set(x, y, WHITE);
		for (let x = 963; x < 1000; x++) for (let y = 0; y < 500; y++) huge.set(x, y, WHITE);
		expect(solve(huge)).toBeNull();
		const bgra = new Uint8Array(5000 * 5000 * 4);
		expect(solve({ width: 5000, height: 5000, bgra })).toBeNull();
		expect(performance.now() - started).toBeLessThan(1000);

		const good = word('ABCDEF');
		for (const wrong of [
			{ ...good, bgra: good.bgra.subarray(4) },
			{ ...good, bgra: new Uint8Array(0) },
			{ ...good, width: 100 },
			{ ...good, width: 0, height: 0, bgra: new Uint8Array(0) },
			{ ...good, width: 0, bgra: new Uint8Array(0) },
			{ ...good, height: 0, bgra: new Uint8Array(0) },
			{ ...good, width: -200, height: -HEIGHT },
			{ ...good, width: 0.5, height: 28_000 },
			{ ...good, width: Number.NaN }
		]) {
			expect(solve(wrong)).toBeNull();
		}
	});
});

describe('the letter data', () => {
	beforeEach(() => {
		vi.mocked(zlib.inflateSync).mockClear();
	});

	it('damaged data makes every image unreadable', () => {
		const short = deflateSync(Buffer.from([1, 0, 255])).toString('base64');
		const oneByte = deflateSync(Buffer.from([1])).toString('base64');
		const huge = deflateSync(Buffer.alloc(2_000_000)).toString('base64');
		for (const [name, bad] of Object.entries({
			short,
			oneByte,
			huge,
			notDeflated: 'AAAA',
			empty: '',
			notText: 7 as unknown as string
		})) {
			expect(createSolver({ ...letters, Z: bad })(word('ABCDEF')), name).toBeNull();
		}
		expect(createSolver({ ...letters, AB: letters.A })(word('ABCDEF'))).toBeNull();
		expect(createSolver({})(word('ABCDEF'))).toBeNull();
	});

	it('lazy: importing inflates nothing, and it is inflated once', async () => {
		vi.resetModules();
		const { solveCaptcha: fresh } = await import('./solve.ts');
		expect(zlib.inflateSync).not.toHaveBeenCalled();
		// Unreadable without looking a letter up.
		fresh(canvas());
		expect(zlib.inflateSync).not.toHaveBeenCalled();

		fresh(word('ABCDEF'));
		expect(zlib.inflateSync).toHaveBeenCalledTimes(18);
		fresh(word('ABCDEF'));
		expect(zlib.inflateSync).toHaveBeenCalledTimes(18);
	});

	it('the shipped solver knows none of the drawn letters', () => {
		expect(solveCaptcha(word('ABCDEF'))).toBeNull();
	});
});

it('no new package', () => {
	const source = readFileSync(new URL('./solve.ts', import.meta.url), 'utf8');
	const imported = [...source.matchAll(/\bfrom '([^']+)'/g)].map((match) => match[1]);
	expect(imported).toEqual(['node:zlib', './letters.json']);
	expect(source).not.toMatch(/\b(?:require|import)\s*\(/);

	// Decision captcha_solver. A package added for something else is added here too.
	const manifest = JSON.parse(
		readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')
	) as { dependencies: Record<string, string> };
	expect(Object.keys(manifest.dependencies)).toEqual([
		'@libsql/client',
		'drizzle-orm',
		'electron-updater',
		'node-html-parser',
		'nodemailer'
	]);
});
