// node scripts/pack-captcha-letters.ts <training_data folder> [outfile]
//
// One-off: repacks the letter shapes of the MIT-licensed amazoncaptcha project
// (https://github.com/a-maliarov/amazoncaptcha, amazoncaptcha/training_data) into
// src/desktop/captcha/letters.json. The build never runs it; the result is committed,
// and its licence sits in src/desktop/assets/captcha-letters.LICENSE.txt.
//
// Upstream keeps one <LETTER>.json per letter: a list of Python bytes reprs, each a
// zlib stream of '0' and '1' characters (1 = ink), row by row with the white trimmed.
// The reprs are parsed here by hand and never evaluated.
//
// Output: { "<LETTER>": base64(deflate(records)) }, where a record is the bit count as
// a big-endian uint16, then the bits packed eight to a byte, first bit highest, the
// last byte padded with zeros.
//
// Any entry that cannot be read stops the run with nothing written. A shape filed
// under two letters is dropped from both, because it cannot tell them apart.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

const DEFAULT_OUTFILE = fileURLToPath(
	new URL('../src/desktop/captcha/letters.json', import.meta.url)
);
export const USAGE = 'usage: node scripts/pack-captcha-letters.ts <training_data folder> [outfile]';

/** The most bits a record's uint16 length can hold. */
const MAX_BITS = 0xffff;

const ESCAPES: Record<string, number> = {
	n: 0x0a,
	r: 0x0d,
	t: 0x09,
	'\\': 0x5c,
	"'": 0x27,
	'"': 0x22
};

/** The bytes a Python bytes repr (b'...' or b"...") stands for. Throws on anything else. */
export function parseBytesRepr(repr: string): Buffer {
	const quote = repr[1];
	if (
		repr.length < 3 ||
		repr[0] !== 'b' ||
		(quote !== "'" && quote !== '"') ||
		repr.at(-1) !== quote
	) {
		throw new Error('not a bytes repr');
	}
	const end = repr.length - 1;
	const bytes: number[] = [];
	for (let i = 2; i < end; i++) {
		const char = repr[i];
		if (char === quote) throw new Error('unescaped quote in a bytes repr');
		if (char !== '\\') {
			const code = repr.charCodeAt(i);
			if (code < 0x20 || code > 0x7e) throw new Error('unprintable character in a bytes repr');
			bytes.push(code);
			continue;
		}
		// The closing quote is never part of an escape.
		if (++i >= end) throw new Error('cut-off escape in a bytes repr');
		const escape = repr[i];
		if (escape === 'x') {
			const hex = repr.slice(i + 1, Math.min(i + 3, end));
			if (!/^[0-9a-f]{2}$/i.test(hex)) throw new Error('bad \\x escape in a bytes repr');
			bytes.push(Number.parseInt(hex, 16));
			i += 2;
		} else if (Object.hasOwn(ESCAPES, escape)) {
			bytes.push(ESCAPES[escape]);
		} else {
			throw new Error('unknown escape in a bytes repr');
		}
	}
	return Buffer.from(bytes);
}

/** One upstream entry as its string of 0s and 1s. */
function shapeOf(entry: unknown): string {
	if (typeof entry !== 'string') throw new Error('not a string');
	const bits = inflateSync(parseBytesRepr(entry), { maxOutputLength: MAX_BITS }).toString('latin1');
	if (!/^[01]+$/.test(bits)) throw new Error('not all 0 and 1');
	return bits;
}

/** Each letter's distinct shapes, without any shape that two letters share. */
export function readShapes(entries: Record<string, unknown[]>): Map<string, string[]> {
	const owners = new Map<string, Set<string>>();
	for (const [letter, list] of Object.entries(entries)) {
		list.forEach((entry, index) => {
			let bits: string;
			try {
				bits = shapeOf(entry);
			} catch (cause) {
				throw new Error(`${letter}.json entry ${index}: ${(cause as Error).message}`, { cause });
			}
			owners.set(bits, (owners.get(bits) ?? new Set()).add(letter));
		});
	}
	const shapes = new Map<string, string[]>(Object.keys(entries).map((letter) => [letter, []]));
	for (const [bits, letters] of owners) {
		if (letters.size === 1) for (const letter of letters) shapes.get(letter)!.push(bits);
	}
	return shapes;
}

/** One letter's shapes as the blob letters.json holds. */
export function packShapes(shapes: string[]): string {
	const records = shapes.map((bits) => {
		const record = Buffer.alloc(2 + Math.ceil(bits.length / 8));
		record.writeUInt16BE(bits.length);
		for (let i = 0; i < bits.length; i++) {
			if (bits[i] === '1') record[2 + (i >> 3)] |= 0x80 >> (i & 7);
		}
		return record;
	});
	return deflateSync(Buffer.concat(records), { level: 9 }).toString('base64');
}

function readFolder(folder: string): Record<string, unknown[]> {
	const files = readdirSync(folder)
		.filter((name) => name.endsWith('.json'))
		.sort();
	if (files.length === 0) throw new Error('no letter files in that folder');
	return Object.fromEntries(
		files.map((name) => {
			if (!/^[A-Z]\.json$/.test(name)) throw new Error(`${name} is not a letter file`);
			const list: unknown = JSON.parse(readFileSync(join(folder, name), 'utf8'));
			if (!Array.isArray(list) || list.length === 0) throw new Error(`${name} is not a list`);
			return [name[0], list as unknown[]];
		})
	);
}

/** Packs the folder and returns the exit code. Writes only once every entry was read. */
export function runCli(argv: string[]): number {
	const [folder, outfile = DEFAULT_OUTFILE, ...rest] = argv;
	if (!folder || rest.length > 0) {
		console.error(USAGE);
		return 1;
	}
	try {
		const shapes = readShapes(readFolder(folder));
		const packed = Object.fromEntries(
			[...shapes].map(([letter, list]) => [letter, packShapes(list)])
		);
		writeFileSync(outfile, `${JSON.stringify(packed, null, '\t')}\n`);
		const count = [...shapes.values()].reduce((sum, list) => sum + list.length, 0);
		console.log(`packed ${count} shapes of ${shapes.size} letters`);
		return 0;
	} catch (error) {
		console.error(`nothing written: ${(error as Error).message}`);
		return 1;
	}
}

const isEntry =
	import.meta.main ??
	(process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntry) process.exitCode = runCli(process.argv.slice(2));
