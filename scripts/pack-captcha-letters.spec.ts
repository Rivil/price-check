import { spawnSync } from 'node:child_process';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import { packShapes, parseBytesRepr, readShapes, runCli, USAGE } from './pack-captcha-letters.ts';

// The real readdirSync, except where a test sets the order a folder is listed in.
vi.mock('node:fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs')>();
	return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

const SCRIPT = fileURLToPath(new URL('./pack-captcha-letters.ts', import.meta.url));
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** A repr of these bytes, every byte as \xNN. */
const repr = (bytes: Uint8Array) =>
	`b'${[...bytes].map((byte) => `\\x${byte.toString(16).padStart(2, '0')}`).join('')}'`;
const entry = (text: string) => repr(deflateSync(text));

/** Reads a blob back the way its format is documented, independently of the packer. */
function unpack(blob: string): string[] {
	const data = inflateSync(Buffer.from(blob, 'base64'));
	const shapes: string[] = [];
	for (let at = 0; at < data.length;) {
		const length = data.readUInt16BE(at);
		const bytes = data.subarray(at + 2, at + 2 + Math.ceil(length / 8));
		const bits = [...bytes].map((byte) => byte.toString(2).padStart(8, '0')).join('');
		expect(bits.length).toBe(Math.ceil(length / 8) * 8);
		expect(bits.slice(length)).toMatch(/^0*$/);
		shapes.push(bits.slice(0, length));
		at += 2 + bytes.length;
	}
	return shapes;
}

describe('bytes repr', () => {
	it.each([
		['\\n', String.raw`b'a\nb'`, [0x61, 0x0a, 0x62]],
		['\\r', String.raw`b'a\rb'`, [0x61, 0x0d, 0x62]],
		['\\t', String.raw`b'a\tb'`, [0x61, 0x09, 0x62]],
		['a backslash', String.raw`b'a\\b'`, [0x61, 0x5c, 0x62]],
		['a backslash, then a plain n', String.raw`b'\\n'`, [0x5c, 0x6e]],
		["\\'", String.raw`b'a\'b"'`, [0x61, 0x27, 0x62, 0x22]],
		['\\"', String.raw`b"a\"b"`, [0x61, 0x22, 0x62]],
		['\\xNN', String.raw`b'\x00\xff\x9c1'`, [0x00, 0xff, 0x9c, 0x31]],
		['double quotes as delimiter', String.raw`b"it's\x01"`, [0x69, 0x74, 0x27, 0x73, 0x01]],
		['the first and last printable characters', `b' ~'`, [0x20, 0x7e]],
		['an empty one', `b''`, []]
	])('decodes %s', (_name, text, bytes) => {
		expect([...parseBytesRepr(text)]).toEqual(bytes);
	});

	it.each([
		['no b', `'a'`],
		['another prefix', `r'a'`],
		['no quotes', 'bab'],
		['a letter as its quotes', 'ba1a'],
		['mismatched quotes', `b'a"`],
		['only an opening quote', `b'`],
		['a quote in the middle', `b'a'b'`],
		['an escaped closing quote', String.raw`b'a\'`],
		['an unknown escape', String.raw`b'\q'`],
		['an octal escape', String.raw`b'\0'`],
		['a short \\x', String.raw`b'\x9'`],
		['a \\x that is not hex', String.raw`b'\xzz'`],
		['a raw newline', `b'a\nb'`],
		['the last character before the printable ones', `b'\x1f'`],
		['the first character after the printable ones', `b'\x7f'`],
		['a non-ASCII character', `b'é'`]
	])('refuses %s', (_name, text) => {
		expect(() => parseBytesRepr(text)).toThrow();
	});
});

describe('the script', () => {
	let dir: string;
	let run = 0;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'pack-captcha-'));
	});
	afterAll(() => removeTempDir(dir));

	function folderOf(files: Record<string, unknown>) {
		const folder = join(dir, `run-${run++}`);
		mkdirSync(folder);
		for (const [name, content] of Object.entries(files)) {
			writeFileSync(join(folder, name), JSON.stringify(content));
		}
		return { folder, outfile: join(folder, 'out.packed') };
	}

	function pack(files: Record<string, unknown>) {
		const { folder, outfile } = folderOf(files);
		const result = spawnSync(process.execPath, [SCRIPT, folder, outfile], { encoding: 'utf8' });
		return { ...result, outfile };
	}

	/** runCli in this process, where a mutation run can see it. */
	function cli(argv: string[]) {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			return { status: runCli(argv), errors: error.mock.calls.flat() };
		} finally {
			log.mockRestore();
			error.mockRestore();
		}
	}

	function packHere(files: Record<string, unknown>) {
		const { folder, outfile } = folderOf(files);
		return { ...cli([folder, outfile]), outfile };
	}

	it('packs every shape so that it reads back bit for bit', () => {
		const shapes = ['1', '01', '10000000', '100000001', '0'.repeat(300) + '1'];
		const { status, outfile } = pack({ 'A.json': shapes.map(entry), 'B.json': [entry('111')] });
		expect(status).toBe(0);
		const packed = JSON.parse(readFileSync(outfile, 'utf8')) as Record<string, string>;
		expect(Object.keys(packed)).toEqual(['A', 'B']);
		expect(unpack(packed.A)).toEqual(shapes);
		expect(unpack(packed.B)).toEqual(['111']);
	});

	it.each([
		['does not inflate', repr(Buffer.from('not zlib'))],
		['is cut short', repr(deflateSync('0101'.repeat(50)).subarray(0, 8))],
		['holds a 2', entry('0121')],
		['holds a trailing newline', entry('01\n')],
		['is empty', entry('')],
		['is longer than a record can say', entry('1'.repeat(70_000))],
		['is not a repr', '0101'],
		['is not a string', 7]
	])('refuses bad data: an entry that %s', (_name, bad) => {
		const { status, stderr, outfile } = pack({
			'A.json': [entry('101')],
			'B.json': [entry('111'), bad]
		});
		expect(status).toBe(1);
		expect(stderr).toContain('B.json entry 1');
		expect(existsSync(outfile)).toBe(false);
	});

	it.each([
		['no letter files', {}],
		['a file named after two letters', { 'AB.json': [entry('1')] }],
		['a file named after a digit', { '1.json': [entry('1')] }],
		['a letter file with a second ending', { 'A.json.json': [entry('1')] }],
		['a file that is no list', { 'A.json': { a: 1 } }],
		['an empty list', { 'A.json': [] }]
	])('refuses bad data: %s', (_name, files) => {
		const { status, outfile } = packHere(files);
		expect(status).toBe(1);
		expect(existsSync(outfile)).toBe(false);
	});

	it('prints its usage without a folder', () => {
		const { status, stderr } = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
		expect(status).toBe(1);
		expect(stderr).toContain('usage:');
	});

	it('writes one line per letter, in letter order however the folder is listed', () => {
		vi.mocked(readdirSync).mockReturnValueOnce(['Z.json', 'A.json', 'M.json'] as never);
		const { status, outfile } = packHere({
			'A.json': [entry('1')],
			'M.json': [entry('01')],
			'Z.json': [entry('001')]
		});
		expect(status).toBe(0);
		const [a, m, z] = ['1', '01', '001'].map((bits) => packShapes([bits]));
		expect(readFileSync(outfile, 'utf8')).toBe(
			`{\n\t"A": "${a}",\n\t"M": "${m}",\n\t"Z": "${z}"\n}\n`
		);
	});

	it('passes over files that are not .json', () => {
		const { status, outfile } = packHere({ 'A.json': [entry('1')], 'README.txt': 'notes' });
		expect(status).toBe(0);
		expect(Object.keys(JSON.parse(readFileSync(outfile, 'utf8')))).toEqual(['A']);
	});

	it('answers a missing folder or a third argument with its usage, and packs nothing', () => {
		expect(cli([])).toEqual({ status: 1, errors: [USAGE] });
		const { folder, outfile } = folderOf({ 'A.json': [entry('1')] });
		expect(cli([folder, outfile, 'extra'])).toEqual({ status: 1, errors: [USAGE] });
		expect(existsSync(outfile)).toBe(false);
		expect(cli([folder, outfile])).toEqual({ status: 0, errors: [] });
		expect(existsSync(outfile)).toBe(true);
	});

	it('writes to src/desktop/captcha/letters.json beside its own folder by default', () => {
		// A copy, so that the default is inside the temp directory and not the repo's file.
		const root = join(dir, 'copy');
		const script = join(root, 'scripts/pack-captcha-letters.ts');
		const letters = join(root, 'src/desktop/captcha/letters.json');
		mkdirSync(dirname(script), { recursive: true });
		mkdirSync(dirname(letters), { recursive: true });
		copyFileSync(SCRIPT, script);
		const { folder } = folderOf({ 'A.json': [entry('101')] });
		const { status } = spawnSync(process.execPath, [script, folder], { encoding: 'utf8' });
		expect(status).toBe(0);
		expect(JSON.parse(readFileSync(letters, 'utf8'))).toEqual({ A: packShapes(['101']) });
	});

	it('does nothing when it is only imported', () => {
		const code = `await import(${JSON.stringify(pathToFileURL(SCRIPT).href)})`;
		const { status, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
			encoding: 'utf8'
		});
		expect(status).toBe(0);
		expect(stderr).not.toContain('usage:');
	});
});

it('takes only a plain string as an entry', () => {
	// JSON cannot hold a boxed string, so only a caller of readShapes can pass one.
	expect(() => readShapes({ A: [Object(entry('101'))] })).toThrow();
	expect(readShapes({ A: [entry('101')] }).get('A')).toEqual(['101']);
});

it('ambiguous shapes are dropped', () => {
	const shapes = readShapes({
		A: [entry('101'), entry('11')],
		B: [entry('101'), entry('01')],
		C: [entry('00'), entry('00')]
	});
	expect(Object.fromEntries(shapes)).toEqual({ A: ['11'], B: ['01'], C: ['00'] });
	expect(unpack(packShapes(shapes.get('A')!))).toEqual(['11']);
});

it('committed data', () => {
	const packed = JSON.parse(read('src/desktop/captcha/letters.json')) as Record<string, string>;
	expect(Object.keys(packed).join('')).toBe('ABCEFGHJKLMNPRTUXY');
	const shapes = Object.values(packed).flatMap(unpack);
	expect(shapes).toHaveLength(7715);
	expect(new Set(shapes).size).toBe(7715);
	const lengths = shapes.map((bits) => bits.length);
	expect(Math.min(...lengths)).toBe(176);
	expect(Math.max(...lengths)).toBe(1287);
});

it('licence kept', () => {
	const licence = read('src/desktop/assets/captcha-letters.LICENSE.txt').replace(/\s+/g, ' ');
	expect(licence).toContain('MIT License');
	expect(licence).toContain('Copyright (c) 2020 Anatolii Maliarov');
	expect(licence).toContain('https://github.com/a-maliarov/amazoncaptcha');
	expect(licence).toContain('Permission is hereby granted, free of charge, to any person');
	expect(licence).toContain(
		'The above copyright notice and this permission notice shall be included in all copies'
	);
	expect(licence).toContain('THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND');
});
