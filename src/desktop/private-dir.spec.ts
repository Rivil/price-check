// Real folders under a temp dir: the modes are the point, so nothing is faked. The
// umask is set to 022 for each test, whatever the shell running the suite uses.
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import { makeDirPrivate } from './private-dir.ts';

const modeOf = (path: string) => statSync(path).mode & 0o777;

let root: string;
let dir: string;
let previousUmask: number;

beforeEach(() => {
	previousUmask = process.umask(0o022);
	root = mkdtempSync(join(tmpdir(), 'apc-private-'));
	dir = join(root, 'price-check');
});

afterEach(() => {
	process.umask(previousUmask);
	removeTempDir(root);
});

/** The folder as v0.1.5 left it: 0755, with the user's files in it. */
function existingFolder(): void {
	mkdirSync(dir);
	writeFileSync(join(dir, 'price-check.db'), 'watches');
	writeFileSync(join(dir, 'alerts.key'), 'key', { mode: 0o600 });
}

describe.skipIf(process.platform === 'win32')('only the user can open the folder', () => {
	it.each(['darwin', 'linux'] as const)('only the user: a new folder on %s', (platform) => {
		makeDirPrivate(dir, platform);
		expect(modeOf(dir)).toBe(0o700);
	});

	it.each(['darwin', 'linux'] as const)(
		'only the user: an existing 0755 folder on %s, its files unchanged',
		(platform) => {
			existingFolder();
			expect(modeOf(dir)).toBe(0o755);

			makeDirPrivate(dir, platform);

			expect(modeOf(dir)).toBe(0o700);
			expect(readdirSync(dir).sort()).toEqual(['alerts.key', 'price-check.db']);
			expect(readFileSync(join(dir, 'price-check.db'), 'utf8')).toBe('watches');
			expect(readFileSync(join(dir, 'alerts.key'), 'utf8')).toBe('key');
			expect(modeOf(join(dir, 'price-check.db'))).toBe(0o644);
			expect(modeOf(join(dir, 'alerts.key'))).toBe(0o600);
		}
	);

	it('throws when the folder cannot be made', () => {
		writeFileSync(dir, 'a file where the folder should be');
		expect(() => makeDirPrivate(dir, 'linux')).toThrow(/EEXIST|ENOTDIR/);
	});
});

describe('Windows untouched', () => {
	it('Windows untouched: an existing folder keeps its mode', () => {
		existingFolder();
		const before = modeOf(dir);
		makeDirPrivate(dir, 'win32');
		expect(modeOf(dir)).toBe(before);
	});

	it('Windows untouched: a missing folder is left for the app to create', () => {
		makeDirPrivate(dir, 'win32');
		expect(existsSync(dir)).toBe(false);
	});
});
