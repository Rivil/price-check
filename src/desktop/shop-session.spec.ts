import type { app, nativeImage, session } from 'electron';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAPTCHA_IMAGE_HOSTS } from '#lib/server/shops/amazon/wall.ts';
import {
	STATIC_HOSTS,
	createBrowserPolicy,
	type RequestCallbackResponse
} from './browser-policy.ts';
import type { CaptchaBitmap } from './captcha/solve.ts';
import {
	MAX_CAPTCHA_BYTES,
	MAX_CAPTCHA_HEIGHT,
	MAX_CAPTCHA_WIDTH,
	SHOP_PARTITION,
	createCaptchaReader,
	createShopSession,
	type ImageDecoder,
	type ShopSession,
	type ShopSessionDeps
} from './shop-session.ts';

// Compile-time only (pnpm check): the real Electron values must fit what main.ts passes.
type RealDeps = { fromPartition: typeof session.fromPartition; app: typeof app };
const realDepsFit = (deps: RealDeps): Omit<ShopSessionDeps, 'policy'> => deps;
const realDecoderFits = (decoder: typeof nativeImage): ImageDecoder => decoder;
void realDepsFit;
void realDecoderFits;

// Everything here runs on fakes: no Electron and no request (r-01). The policy is the
// real one with a loopback test origin, so its URLs are only ever parsed.
const TEST_ORIGIN = 'http://127.0.0.1:41999';
const IMAGE_URL = `${TEST_ORIGIN}/captcha/abc/Captcha_one.jpg`;
const PAGE_URL = `${TEST_ORIGIN}/dp/B000TEST01`;
const ANSWER = 'KRJNBY';
const UNREADABLE = { unreadable: true };
const STOPPED = { refused: 'stopped' };

const sample = (name: string): Buffer =>
	readFileSync(fileURLToPath(new URL(`./captcha/samples/${name}`, import.meta.url)));

/** The start of a PNG that declares this size. */
function png(width: number, height: number): Buffer<ArrayBuffer> {
	const bytes = Buffer.alloc(33);
	bytes.write('\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR', 'latin1');
	bytes.writeUInt32BE(width, 16);
	bytes.writeUInt32BE(height, 20);
	return bytes;
}

/** A JPEG frame header (SOF0) that declares this size. */
function frame(width: number, height: number): Buffer {
	const bytes = Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
	bytes.writeUInt16BE(height, 5);
	bytes.writeUInt16BE(width, 7);
	return bytes;
}

/** The start of a JPEG that declares this size, after a segment with a 10 x 10 thumbnail. */
function jpeg(width: number, height: number): Buffer<ArrayBuffer> {
	const thumbnail = frame(10, 10);
	return Buffer.concat([
		Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 2 + thumbnail.length]),
		thumbnail,
		frame(width, height)
	]);
}

/** A JPEG that starts with this segment: its marker, its length, then the content. */
const afterSegment = (marker: number, content: Buffer, rest: Buffer): Buffer =>
	Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, marker, 0, 2 + content.length]), content, rest]);

/** What a frame header holds after its marker and length: here, a size far too large. */
const HUGE_SIZE = frame(60_000, 60_000).subarray(4);

type BeforeRequest = (
	details: { url: string; resourceType: string },
	callback: (response: RequestCallbackResponse) => void
) => void;

type Setup = {
	/** What the image request gets: a response, or a promise the test holds. */
	respond?: (init: RequestInit) => Response | Promise<Response>;
	solve?: (image: CaptchaBitmap) => string | null;
	empty?: boolean;
};

function setup({
	respond = () => new Response(png(200, 70)),
	solve = () => ANSWER,
	empty = false
}: Setup = {}) {
	const policy = createBrowserPolicy({ testOrigin: TEST_ORIGIN });
	let beforeRequest: BeforeRequest | undefined;
	/** Whether the policy on the partition lets the image itself through. */
	const imageAllowed = (): boolean => {
		const callback = vi.fn<(response: RequestCallbackResponse) => void>();
		beforeRequest?.({ url: IMAGE_URL, resourceType: 'image' }, callback);
		return callback.mock.calls[0]?.[0].cancel === false;
	};
	const fetch = vi.fn(async (_url: string, init: RequestInit = {}) => respond(init));
	const shop: ShopSession = {
		webRequest: {
			onBeforeRequest: (listener: BeforeRequest) => {
				beforeRequest = listener;
			}
		},
		setPermissionRequestHandler: () => {},
		setPermissionCheckHandler: () => {},
		setDevicePermissionHandler: () => {},
		on: () => {},
		getUserAgent: () => 'Chrome/140.0.7339.41 Electron/45.0.0',
		setUserAgent: vi.fn(),
		fetch
	};
	const fromPartition = vi.fn(() => shop);
	const shopSession = createShopSession({
		fromPartition,
		app: { getName: () => 'price-check-app', getVersion: () => '0.2.3' },
		policy
	});
	const createFromBuffer = vi.fn<ImageDecoder['createFromBuffer']>(() => ({
		isEmpty: () => empty,
		getSize: () => ({ width: 2, height: 1 }),
		toBitmap: () => Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])
	}));
	const solver = vi.fn(solve);
	const read = createCaptchaReader({
		shopSession,
		policy,
		nativeImage: { createFromBuffer },
		solve: solver
	});
	const readImage = (signal = new AbortController().signal, url = IMAGE_URL) =>
		read(url, { signal, referer: PAGE_URL });
	return {
		shop,
		shopSession,
		fromPartition,
		fetch,
		createFromBuffer,
		solver,
		read,
		readImage,
		imageAllowed
	};
}

/** A body of this many bytes in 1 kB chunks, and how many of them were taken. */
function bodyOf(bytes: number) {
	const sent = { bytes: 0, cancelled: false };
	const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
		pull(controller) {
			const size = Math.min(1024, bytes - sent.bytes);
			const chunk = new Uint8Array(size);
			if (sent.bytes === 0) chunk.set(png(200, 70));
			sent.bytes += size;
			controller.enqueue(chunk);
			if (sent.bytes >= bytes) controller.close();
		},
		cancel() {
			sent.cancelled = true;
		}
	});
	return { sent, stream };
}

afterEach(() => {
	vi.restoreAllMocks();
});

it('one list of image hosts', () => {
	expect([...CAPTCHA_IMAGE_HOSTS].sort()).toEqual([...STATIC_HOSTS].sort());
});

describe('one shop session', () => {
	it('is made on the first call only, ready before anyone has it', () => {
		const h = setup();
		expect(h.fromPartition).not.toHaveBeenCalled();
		expect(h.shopSession()).toBe(h.shop);
		expect(h.imageAllowed()).toBe(false);
		expect(h.shop.setUserAgent).toHaveBeenCalledWith('Chrome/140.0.7339.41', 'en-GB,en');

		expect(h.shopSession()).toBe(h.shop);
		expect(h.fromPartition.mock.calls).toEqual([[SHOP_PARTITION]]);
		expect(h.shop.setUserAgent).toHaveBeenCalledTimes(1);
	});
});

describe('captcha reader', () => {
	it('gives the solver the decoded pixels, and its answer back', async () => {
		const h = setup();
		await expect(h.readImage()).resolves.toEqual({ answer: ANSWER });
		expect(h.solver.mock.calls).toEqual([
			[{ width: 2, height: 1, bgra: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]) }]
		]);
	});

	it('one request: this URL, no redirect followed, nothing cached on disk', async () => {
		const h = setup();
		await h.readImage();
		expect(h.fetch).toHaveBeenCalledTimes(1);
		const [url, init] = h.fetch.mock.calls[0];
		expect(url).toBe(IMAGE_URL);
		expect(init).toMatchObject({
			redirect: 'error',
			cache: 'no-store',
			headers: { Referer: PAGE_URL }
		});
	});

	it.each([
		[
			'only the origin of a page on another origin',
			'https://www.amazon.co.uk/dp/B000TEST01?ref=private',
			{ Referer: 'https://www.amazon.co.uk/' }
		],
		['the whole URL of a page on its own origin', PAGE_URL, { Referer: PAGE_URL }],
		['no referer when none is given', undefined, {}],
		['no referer when it does not parse', 'www.amazon.co.uk/dp/B000TEST01', {}]
	])('sends %s', async (_name, referer, headers) => {
		const h = setup();
		const { signal } = new AbortController();
		await expect(h.read(IMAGE_URL, { signal, referer })).resolves.toEqual({ answer: ANSWER });
		expect(h.fetch).toHaveBeenCalledTimes(1);
		expect(h.fetch.mock.calls[0][1]?.headers).toStrictEqual(headers);
	});

	it('requests nothing for a URL the policy does not grant', async () => {
		const h = setup();
		const elsewhere = 'http://127.0.0.1:41998/captcha/one.jpg';
		await expect(h.readImage(undefined, elsewhere)).resolves.toEqual({ refused: 'off_site' });
		expect(h.fetch).not.toHaveBeenCalled();
	});

	describe('grant released', () => {
		it('lets the image through while it is read', async () => {
			let during: boolean | undefined;
			const h = setup({
				respond: () => {
					during = h.imageAllowed();
					return new Response(png(200, 70));
				}
			});
			await h.readImage();
			expect(during).toBe(true);
		});

		// These fakes never use the grant up, so only a release can end it.
		it('after a success', async () => {
			const h = setup();
			await expect(h.readImage()).resolves.toEqual({ answer: ANSWER });
			expect(h.imageAllowed()).toBe(false);
		});

		it('after a rejection', async () => {
			const h = setup({ respond: () => Promise.reject(new Error('net::ERR_FAILED')) });
			await expect(h.readImage()).resolves.toEqual(UNREADABLE);
			expect(h.imageAllowed()).toBe(false);
		});

		it('after an abort, even when the request never ends', async () => {
			const h = setup({ respond: () => new Promise<Response>(() => {}) });
			const controller = new AbortController();
			const reading = h.readImage(controller.signal);
			controller.abort();
			await expect(reading).resolves.toEqual(STOPPED);
			expect(h.fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
			expect(h.imageAllowed()).toBe(false);
		});
	});

	describe('refuses', () => {
		/** Refused before the decoder or the solver sees anything. */
		const expectUnseen = async (h: ReturnType<typeof setup>): Promise<void> => {
			await expect(h.readImage()).resolves.toEqual(UNREADABLE);
			expect(h.createFromBuffer).not.toHaveBeenCalled();
			expect(h.solver).not.toHaveBeenCalled();
		};

		it('a body over 256 kB, without reading the rest', async () => {
			expect(MAX_CAPTCHA_BYTES).toBe(256 * 1024);
			const { sent, stream } = bodyOf(MAX_CAPTCHA_BYTES * 4);
			await expectUnseen(setup({ respond: () => new Response(stream) }));
			expect(sent.cancelled).toBe(true);
			expect(sent.bytes).toBeLessThan(MAX_CAPTCHA_BYTES * 2);
		});

		it('one byte over, but not exactly 256 kB', async () => {
			const over = bodyOf(MAX_CAPTCHA_BYTES + 1).stream;
			await expectUnseen(setup({ respond: () => new Response(over) }));
			const exact = bodyOf(MAX_CAPTCHA_BYTES).stream;
			const h = setup({ respond: () => new Response(exact) });
			await expect(h.readImage()).resolves.toEqual({ answer: ANSWER });
		});

		it.each([
			['nothing', Buffer.alloc(0)],
			['a GIF', Buffer.from('GIF89a\xc8\0\x46\0'.padEnd(64, '\0'), 'latin1')],
			['a web page', Buffer.from('<html><body>Sorry</body></html>'.padEnd(64))],
			['a PNG cut off in its header', png(200, 70).subarray(0, 20)],
			['a PNG with another chunk first', Buffer.from(png(200, 70)).fill('tEXt', 12, 16)],
			['a JPEG with no frame header', jpeg(200, 70).subarray(0, 19)],
			['a JPEG whose image data comes first', afterSegment(0xda, Buffer.alloc(0), frame(200, 70))],
			['a JPEG that ends first', afterSegment(0xd9, Buffer.alloc(0), frame(200, 70))],
			[
				'a JPEG with no marker where a segment should start',
				afterSegment(0xe1, Buffer.alloc(0), Buffer.from(frame(200, 70)).fill(0, 0, 1))
			],
			[
				'neither format, with a JPEG frame header where a JPEG has one',
				Buffer.concat([Buffer.from('GI'), frame(200, 70)])
			]
		])('%s', async (_name, bytes) => {
			await expectUnseen(setup({ respond: () => new Response(new Uint8Array(bytes)) }));
		});

		it.each([301, 403, 404, 500, 503])('a %i answer', async (status) => {
			await expectUnseen(setup({ respond: () => new Response(png(200, 70), { status }) }));
		});

		it('a 206 answer', async () => {
			await expectUnseen(setup({ respond: () => new Response(png(200, 70), { status: 206 }) }));
		});

		it('an answer with no body', async () => {
			await expectUnseen(setup({ respond: () => new Response(null) }));
		});

		it('an empty decode', async () => {
			const h = setup({ empty: true });
			await expect(h.readImage()).resolves.toEqual(UNREADABLE);
			expect(h.solver).not.toHaveBeenCalled();
		});
	});

	describe('both formats', () => {
		it.each(['notcorrupted.jpg', 'notsolved.jpg', 'corrupted.png', 'corrupted_1.png'])(
			'passes %s to the decoder whole',
			async (name) => {
				const bytes = sample(name);
				const h = setup({ respond: () => new Response(new Uint8Array(bytes)) });
				await expect(h.readImage()).resolves.toEqual({ answer: ANSWER });
				expect(h.createFromBuffer).toHaveBeenCalledTimes(1);
				expect(bytes.equals(h.createFromBuffer.mock.calls[0][0])).toBe(true);
			}
		);

		it.each([
			['C4, a table', 0xc4],
			['C8, reserved', 0xc8],
			['CC, a table', 0xcc],
			['BF, below every frame header', 0xbf]
		])('measures a JPEG by its frame header, not by a segment %s', async (_name, marker) => {
			const reading = (size: Buffer, header: Buffer) => {
				const bytes = new Uint8Array(afterSegment(marker, size, header));
				return setup({ respond: () => new Response(bytes) }).readImage();
			};
			await expect(reading(HUGE_SIZE, frame(200, 70))).resolves.toEqual({ answer: ANSWER });
			const small = frame(200, 70).subarray(4);
			await expect(reading(small, frame(60_000, 60_000))).resolves.toEqual(UNREADABLE);
		});

		it('measures a JPEG by CF, the last frame header there is', async () => {
			const header = Buffer.from(frame(200, 70)).fill(0xcf, 1, 2);
			const bytes = new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xd8]), header]));
			const h = setup({ respond: () => new Response(bytes) });
			await expect(h.readImage()).resolves.toEqual({ answer: ANSWER });
		});

		it('measures a JPEG whose bytes end with the size', async () => {
			const bytes = new Uint8Array(jpeg(200, 70).subarray(0, -4));
			const h = setup({ respond: () => new Response(bytes) });
			await expect(h.readImage()).resolves.toEqual({ answer: ANSWER });
		});

		it.each([
			['PNG', png],
			['JPEG', jpeg]
		])('holds a %s to the same declared size', async (_name, image) => {
			const reads = async (width: number, height: number) => {
				const bytes = new Uint8Array(image(width, height));
				const h = setup({ respond: () => new Response(bytes) });
				const reading = await h.readImage();
				const seen = h.createFromBuffer.mock.calls.length + h.solver.mock.calls.length;
				return { reading, seen };
			};
			expect(await reads(MAX_CAPTCHA_WIDTH, MAX_CAPTCHA_HEIGHT)).toEqual({
				reading: { answer: ANSWER },
				seen: 2
			});
			const refused = { reading: UNREADABLE, seen: 0 };
			expect(await reads(MAX_CAPTCHA_WIDTH + 1, 70)).toEqual(refused);
			expect(await reads(200, MAX_CAPTCHA_HEIGHT + 1)).toEqual(refused);
			expect(await reads(60_000, 60_000)).toEqual(refused);
		});
	});

	describe('stopped is not unreadable', () => {
		it('requests nothing when already stopped', async () => {
			const h = setup();
			await expect(h.readImage(AbortSignal.abort())).resolves.toEqual(STOPPED);
			expect(h.fetch).not.toHaveBeenCalled();
		});

		it('when the stop makes the request fail', async () => {
			const h = setup({
				respond: ({ signal }) =>
					new Promise<Response>((_resolve, reject) => {
						signal?.addEventListener('abort', () => reject(new Error('aborted')));
					})
			});
			const controller = new AbortController();
			const reading = h.readImage(controller.signal);
			controller.abort();
			await expect(reading).resolves.toEqual(STOPPED);
		});

		it('when the stop comes in the middle of the body', async () => {
			const controller = new AbortController();
			const h = setup({
				respond: () => new Response(new ReadableStream({ pull: () => controller.abort() }))
			});
			await expect(h.readImage(controller.signal)).resolves.toEqual(STOPPED);
			expect(h.solver).not.toHaveBeenCalled();
		});

		it('when the stop comes as the image is matched', async () => {
			const controller = new AbortController();
			const h = setup({
				solve: () => {
					controller.abort();
					return ANSWER;
				}
			});
			await expect(h.readImage(controller.signal)).resolves.toEqual(STOPPED);
		});
	});

	describe('unreadable', () => {
		it('when the solver gives null', async () => {
			await expect(setup({ solve: () => null }).readImage()).resolves.toEqual(UNREADABLE);
		});

		it('when the solver throws', async () => {
			const h = setup({
				solve: () => {
					throw new Error(ANSWER);
				}
			});
			await expect(h.readImage()).resolves.toEqual(UNREADABLE);
		});
	});

	it('no URL in errors, and nothing logged', async () => {
		const written = [
			...(['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
				vi.spyOn(console, level).mockImplementation(() => {})
			),
			vi.spyOn(process.stdout, 'write').mockReturnValue(true),
			vi.spyOn(process.stderr, 'write').mockReturnValue(true)
		];
		const secret = new Error(`net::ERR_FAILED loading '${IMAGE_URL}' ${ANSWER}`);
		const outcomes = [
			await setup({ respond: () => Promise.reject(secret) }).readImage(),
			await setup({
				solve: () => {
					throw secret;
				}
			}).readImage(),
			await setup({ respond: () => new Response(IMAGE_URL, { status: 404 }) }).readImage()
		];
		await setup().readImage();
		const lines = written.flatMap((spy) => spy.mock.calls);
		vi.restoreAllMocks();

		// Nothing but the fixed outcome: no message, no cause, no URL.
		expect(outcomes).toEqual([UNREADABLE, UNREADABLE, UNREADABLE]);
		expect(lines).toEqual([]);
	});
});
