// Pins spec c-7: the container/server deployment artefacts are gone and nothing
// tracked still points at them. Also pins 06 c-17: raw /dross-secure findings under
// .dross/security/ are ignored and never tracked in this public repo. And 07 c-12: no
// tracked file holds a report address.
import { execFileSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REPORT_ADDRESS_SHAPE } from '../src/desktop/report-address.ts';

const here = dirname(fileURLToPath(import.meta.url));

/** Repo root as git sees it; undefined outside a git work tree (Stryker sandbox). */
function gitRoot(): string | undefined {
	try {
		return execFileSync('git', ['rev-parse', '--show-toplevel'], {
			cwd: here,
			encoding: 'utf8'
		}).trim();
	} catch {
		return undefined;
	}
}

const git = gitRoot();
/** Repo root; falls back to this spec's parent when git can't say. */
const root = git ?? join(here, '..');

/** Tracked files via git; a plain walk when git lists nothing (gitignored sandbox). */
function trackedFiles(): string[] {
	let files: string[];
	try {
		// -z: without it git quotes a non-ASCII name, and the scans skip it as missing.
		files = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' })
			.split('\0')
			.filter(Boolean);
	} catch {
		files = [];
	}
	if (files.length) return files;
	const skip = new Set(['.git', 'node_modules', '.svelte-kit', 'build', '.stryker-tmp', 'reports']);
	const walk = (dir: string): string[] =>
		readdirSync(dir).flatMap((name) => {
			if (skip.has(name)) return [];
			const path = join(dir, name);
			return statSync(path).isDirectory()
				? walk(path)
				: [relative(root, path).split(sep).join('/')];
		});
	return walk(root);
}

// Built from fragments so this file never matches its own scan.
const REMOVED = [
	['Docker', 'file'],
	['com', 'pose.yaml'],
	['.docker', 'ignore'],
	['scripts/image', '-smoke.sh']
].map((p) => p.join(''));
const FORBIDDEN = [
	['Docker', 'file'],
	['com', 'pose.yaml'],
	['.docker', 'ignore'],
	['image', '-smoke'],
	['docker', ' compose']
].map((p) => p.join(''));
const EXEMPT = [
	/^\.dross\//,
	/^pnpm-lock\.yaml$/,
	/^src\/lib\/server\/shops\/.*\/fixtures\//,
	/^scripts\/repo-hygiene\.spec\.ts$/,
	/^scripts\/readme\.spec\.ts$/
];

describe('repo hygiene', () => {
	it('docker files removed', () => {
		for (const path of REMOVED) expect(existsSync(join(root, path)), path).toBe(false);
	});

	it('scans the tree: the file list is not empty', () => {
		const files = trackedFiles();
		expect(files.length).toBeGreaterThan(50);
		expect(files).toContain('package.json');
	});

	it('no references to the removed artefacts in any tracked file', () => {
		const hits: string[] = [];
		for (const file of trackedFiles()) {
			if (EXEMPT.some((re) => re.test(file))) continue;
			const path = join(root, file);
			if (!existsSync(path)) continue;
			const lines = readFileSync(path, 'utf8').split('\n');
			lines.forEach((line, i) => {
				const lower = line.toLowerCase();
				for (const word of FORBIDDEN)
					if (lower.includes(word.toLowerCase())) hits.push(`${file}:${i + 1}: ${word}`);
			});
		}
		expect(hits).toEqual([]);
	});
});

describe('audit findings', () => {
	// A made-up path inside the folder: check-ignore needs no file on disk.
	const probe = '.dross/security/x/report.md';

	it('audit findings ignored: .gitignore lists .dross/security/ and git honours it', () => {
		const lines = readFileSync(join(root, '.gitignore'), 'utf8').split('\n');
		expect(lines).toContain('.dross/security/');
		// In git, the rule must also win: no later !-negation may re-include the folder.
		// check-ignore exits 0 when ignored, 1 when not; execFileSync throws on non-zero.
		if (git)
			expect(() => execFileSync('git', ['-C', git, 'check-ignore', '-q', probe])).not.toThrow();
	});

	it.skipIf(!git)('nothing under .dross/security/ is tracked', () => {
		const tracked = execFileSync('git', ['-C', git!, 'ls-files', '--', '.dross/security/'], {
			encoding: 'utf8'
		})
			.split('\n')
			.filter(Boolean);
		expect(tracked).toEqual([]);
	});
});

/**
 * Fails if any of `files` (relative to `dir`) holds a report address. It names the
 * files only: CI logs are public, so a failure must not print what it found.
 */
function expectNoReportAddress(dir: string, files: string[]): void {
	const hits = files.filter((file) => {
		const path = join(dir, file);
		// Tracked but deleted in the work tree: nothing to read.
		return existsSync(path) && REPORT_ADDRESS_SHAPE.test(readFileSync(path, 'utf8'));
	});
	expect(hits, 'tracked files holding a report address').toEqual([]);
}

describe('report address', () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'repo-hygiene-'));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	// No exemptions, unlike the scan above: .dross, fixtures and this file included.
	it('no report address tracked', () => {
		expectNoReportAddress(root, trackedFiles());
	});

	it.skipIf(!git)('the scan covers .dross, the workflows and the docs', () => {
		const files = trackedFiles();
		for (const file of ['.dross/rules.toml', '.github/workflows/ci.yml', 'README.md'])
			expect(files).toContain(file);
	});

	// Built from parts, so this file never matches its own scan.
	const key = '0f'.repeat(16);
	const host = 'planted.invalid';
	const sample = (path: string) => ['https://', key, '@', host, path].join('');

	it.each([
		['.dross/phases/x/plan.toml', `why = "${sample('/42')}"`],
		['.github/workflows/x.yml', `  ADDRESS: ${sample('/42')}`],
		['docs/prefixed.md', `Reports go to ${sample('/some/prefix/42')}.`],
		['data/escaped.json', `{"a":"${sample('/42').replaceAll('/', '\\/')}"}`],
		['fixtures/minified.html', `${'<a href="/x/1">'.repeat(50_000)}${sample('/42')}`],
		['bin/blob.png', `\x89PNG\0\0${sample('/42')}\0`]
	])('an address in %s fails the scan, which names the file and not the match', (file, text) => {
		mkdirSync(dirname(join(dir, file)), { recursive: true });
		writeFileSync(join(dir, file), text);
		writeFileSync(join(dir, 'clean.txt'), 'https://example.com/a/42');

		let message = '';
		try {
			expectNoReportAddress(dir, ['clean.txt', file, 'deleted.txt']);
		} catch (error) {
			// The failure is what this test is about; its text is checked below.
			message = String(error) + JSON.stringify(error);
		}
		expect(message).toContain(file);
		expect(message).not.toContain('clean.txt');
		expect(message).not.toContain(key);
		expect(message).not.toContain(host);
	});
});
