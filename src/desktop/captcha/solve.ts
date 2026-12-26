// Reads the letters in Amazon's type-the-characters captcha image, on this device and
// with no package (decision captcha_solver). The method and the letter shapes are those
// of the MIT-licensed amazoncaptcha project
// (https://github.com/a-maliarov/amazoncaptcha); its licence is in
// ../assets/captcha-letters.LICENSE.txt.
//
// The letters are pure black on a patterned background, so everything not black is
// dropped, the image is split where a column has no ink, and each letter's pixels are
// looked up exactly in letters.json (see scripts/pack-captcha-letters.ts for its
// format). A shape that is not there, even by one pixel, makes the whole image
// unreadable: it is all six letters or null, never a guess.
//
// Pure: takes pixels, returns letters. Runs in Electron's main process, so neither the
// image nor its pixels reach the server bundle. It never throws and never logs.
import { inflateSync } from 'node:zlib';
import packedLetters from './letters.json';

/** Decoded pixels, four bytes each in the order Electron's toBitmap gives: B, G, R, A. */
export type CaptchaBitmap = { width: number; height: number; bgra: Uint8Array };

export type CaptchaSolver = (image: CaptchaBitmap) => string | null;

const LETTERS = 6;
/** The brightest grey that counts as ink. */
const MAX_INK = 1;
/** A run of ink wider than this is two letters that touch. */
const MAX_LETTER_WIDTH = 33;
/** A narrower first letter means that part of it is missing. */
const MIN_FIRST_WIDTH = 14;
/** How far from either end of a run two touching letters can meet. */
const JOIN_MARGIN = 5;
/**
 * Amazon's image is 200 x 70; anything past this is not a captcha and is not read. Even
 * a part as big as the whole image then fits a record's 16-bit count of pixels.
 */
const MAX_WIDTH = 400;
const MAX_HEIGHT = 160;
/** letters.json inflates to about 0.7 MB in all, so one letter never needs this. */
const MAX_LETTER_DATA = 1_000_000;

/** Ink by column, then row: columns are what letters are split by. */
type Column = boolean[];

/** Pillow's 'L' conversion, which the letter shapes were made with. */
function isInk(blue: number, green: number, red: number): boolean {
	return (red * 19595 + green * 38470 + blue * 7471 + 0x8000) >> 16 <= MAX_INK;
}

function readColumns({ width, height, bgra }: CaptchaBitmap): Column[] | null {
	if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
	if (width < 1 || height < 1 || width > MAX_WIDTH || height > MAX_HEIGHT) return null;
	if (bgra.length !== width * height * 4) return null;
	return Array.from({ length: width }, (_, x) =>
		Array.from({ length: height }, (_, y) => {
			const at = (y * width + x) * 4;
			return isInk(bgra[at], bgra[at + 1], bgra[at + 2]);
		})
	);
}

const inkIn = (column: Column) => column.filter(Boolean).length;

/** Splits the columns into letters: at every gap, and where two letters touch. */
function splitLetters(columns: Column[]): Column[][] {
	const letters: Column[][] = [];
	let start = 0;
	while (start < columns.length) {
		if (inkIn(columns[start]) === 0) {
			start += 1;
			continue;
		}
		let end = start;
		while (end < columns.length && inkIn(columns[end]) > 0) end += 1;
		const run = columns.slice(start, end);
		start = end;
		if (run.length <= MAX_LETTER_WIDTH) {
			letters.push(run);
			continue;
		}
		// The thinnest column is the join, and belongs to neither letter.
		const inside = run.slice(JOIN_MARGIN, -JOIN_MARGIN).map(inkIn);
		const join = JOIN_MARGIN + inside.indexOf(Math.min(...inside));
		letters.push(run.slice(0, join), run.slice(join + 1));
	}
	return letters;
}

/**
 * The six letters' columns, or null when there are not six. A seventh part means that
 * the last letter runs off the right edge and back in at the left.
 */
function sixLetters(columns: Column[]): Column[][] | null {
	const parts = splitLetters(columns);
	if (parts.length === LETTERS + 1) {
		const [wrapped, ...rest] = parts;
		return [...rest.slice(0, -1), [...rest[LETTERS - 1], ...wrapped]];
	}
	if (parts.length !== LETTERS || parts[0].length < MIN_FIRST_WIDTH) return null;
	return parts;
}

/** One letter as a letters.json record: bit count, then its rows with the white trimmed. */
function recordOf(letter: Column[]): string {
	const inked = letter.filter((column) => inkIn(column) > 0);
	const top = Math.min(...inked.map((column) => column.indexOf(true)));
	const bottom = Math.max(...inked.map((column) => column.lastIndexOf(true)));
	const first = letter.indexOf(inked[0]);
	const last = letter.lastIndexOf(inked[inked.length - 1]);
	const width = last - first + 1;

	const bits = width * (bottom - top + 1);
	const record = Buffer.alloc(2 + Math.ceil(bits / 8));
	record.writeUInt16BE(bits);
	for (let bit = 0; bit < bits; bit++) {
		if (letter[first + (bit % width)][top + Math.floor(bit / width)]) {
			record[2 + (bit >> 3)] |= 0x80 >> (bit & 7);
		}
	}
	return record.toString('latin1');
}

/** Every known shape's record and its letter. Throws on damaged data. */
function readLetters(packed: Record<string, string>): Map<string, string> {
	const shapes = new Map<string, string>();
	for (const [letter, blob] of Object.entries(packed)) {
		if (!/^[A-Z]$/.test(letter)) throw new Error('not a letter');
		const data = inflateSync(Buffer.from(blob, 'base64'), { maxOutputLength: MAX_LETTER_DATA });
		for (let at = 0; at < data.length;) {
			const end = at + 2 + Math.ceil(data.readUInt16BE(at) / 8);
			if (end > data.length) throw new Error('cut-off letter data');
			shapes.set(data.toString('latin1', at, end), letter);
			at = end;
		}
	}
	return shapes;
}

/** A solver over this letter data, which is read on the first image, not before. */
export function createSolver(packed: Record<string, string>): CaptchaSolver {
	let shapes: Map<string, string> | undefined;

	const knownShapes = (): Map<string, string> => {
		if (shapes === undefined) {
			try {
				shapes = readLetters(packed);
			} catch {
				// Damaged data knows no shape, so every image is unreadable and the captcha
				// goes to the user.
				shapes = new Map();
			}
		}
		return shapes;
	};

	const read = (columns: Column[]): string | null => {
		const letters = sixLetters(columns);
		if (letters === null) return null;
		const known = knownShapes();
		const answer = letters.map((letter) => known.get(recordOf(letter)));
		return answer.includes(undefined) ? null : answer.join('');
	};

	return (image) => {
		const columns = readColumns(image);
		if (columns === null) return null;
		// amazoncaptcha never looks at the image's last column, so a letter that runs over
		// the edge is on file without it.
		return read(columns) ?? read(columns.slice(0, -1));
	};
}

/** The six letters in the image, or null when any of them cannot be read. */
export const solveCaptcha: CaptchaSolver = createSolver(packedLetters);
