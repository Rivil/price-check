// Real captcha images, decoded by a real browser engine. Nothing is loaded over the
// network: the page is about:blank and the bytes are passed in (r-01).
import { readFileSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { solveCaptcha, type CaptchaBitmap } from './solve.ts';

let browser: Browser;
let page: Page;

beforeAll(async () => {
	browser = await chromium.launch({ headless: true });
	page = await browser.newPage();
}, 60_000);
afterAll(() => browser?.close());

/** The file's pixels, in the byte order Electron's nativeImage gives. */
async function decode(name: string): Promise<CaptchaBitmap> {
	const file = readFileSync(new URL(`./samples/${name}`, import.meta.url));
	const { width, height, rgba } = await page.evaluate(async (base64) => {
		const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
		const bitmap = await createImageBitmap(new Blob([bytes]), { colorSpaceConversion: 'none' });
		const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
		const context = canvas.getContext('2d')!;
		context.drawImage(bitmap, 0, 0);
		const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
		return { width: bitmap.width, height: bitmap.height, rgba: Array.from(data) };
	}, file.toString('base64'));
	const bgra = Uint8Array.from(rgba);
	for (let i = 0; i < bgra.length; i += 4) [bgra[i], bgra[i + 2]] = [bgra[i + 2], bgra[i]];
	return { width, height, bgra };
}

describe('recorded captcha images', () => {
	it.each([
		['notcorrupted.jpg', 'KRJNBY'],
		['corrupted.png', 'UGXGMM'],
		['corrupted_1.png', 'BPXHGH'],
		['corrupted_2.png', 'KMGMXE']
	])('%s reads %s', async (name, answer) => {
		const image = await decode(name);
		expect(image).toMatchObject({ width: 200, height: 70 });
		expect(solveCaptcha(image), name).toBe(answer);
	});

	it('never guesses', async () => {
		expect(solveCaptcha(await decode('notsolved.jpg'))).toBeNull();
	});

	// Its own time limit: it solves about 480 images, in half a second on a free machine but
	// in more than the default 5 s on a busy one.
	it('a changed pixel never gives another answer', { timeout: 30_000 }, async () => {
		const image = await decode('notcorrupted.jpg');
		const answers = new Set<string | null>();
		// Every 29th pixel, about 480 of them: 29 and 200 share no factor, so the walk goes
		// through every row and column.
		for (let at = 0; at < image.bgra.length; at += 29 * 4) {
			const bgra = image.bgra.slice();
			bgra.fill(bgra[at] <= 1 ? 255 : 0, at, at + 3);
			answers.add(solveCaptcha({ ...image, bgra }));
		}
		expect(answers).toEqual(new Set(['KRJNBY', null]));
	});
});
