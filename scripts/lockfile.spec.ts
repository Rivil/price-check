// Pins spec c-12 (SEC-10): the root lockfile resolves the patched SvelteKit and
// adapter-node releases, and no peer drags an unpatched second copy back in.
// Also pins @electron/fuses as an exact devDependency: the fuse wire the released
// app is tested against (c-8) must not drift with a transitive bump.
// Holds tar, cross-spawn and ws above their advisories (c-18), tar and cross-spawn in
// signing/'s lockfile too: that tree installs beside the signing secrets. The shop page
// parser's domutils and css-what are held above theirs along the chain that ships.
//
// No YAML library (same reason as scripts/workflow-reader.ts: no new supply-chain
// dependency). It reads only the pnpm v9 lockfile shape: top-level sections at
// column 0, entries at 2, keys at 4, importer dependency fields at 6.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const lock = readFileSync(new URL('../pnpm-lock.yaml', import.meta.url), 'utf8');
const signingLock = readFileSync(new URL('../signing/pnpm-lock.yaml', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
	devDependencies?: Record<string, string>;
	dependencies?: Record<string, string>;
};

const unquote = (s: string) => s.trim().replace(/^'(.*)'$/, '$1');

/** The lines of a top-level section (`importers:`, `packages:`…), header excluded. */
function section(name: string, text = lock): string[] {
	const lines = text.split('\n');
	const start = lines.indexOf(`${name}:`);
	if (start < 0) throw new Error(`lockfile has no ${name}: section`);
	const end = lines.findIndex((l, i) => i > start && /^\S/.test(l));
	return lines.slice(start + 1, end < 0 ? undefined : end);
}

/** importers['.'] dependency name → resolved version, across every dependency kind. */
function rootResolved(): Map<string, string> {
	const out = new Map<string, string>();
	let inRoot = false;
	let name: string | undefined;
	for (const line of section('importers')) {
		const entry = /^ {2}(\S.*):\s*$/.exec(line);
		if (entry) {
			inRoot = unquote(entry[1]) === '.';
			continue;
		}
		if (!inRoot) continue;
		const dep = /^ {6}(\S.*):\s*$/.exec(line);
		if (dep) {
			name = unquote(dep[1]);
			continue;
		}
		const version = /^ {8}version:\s*(\S+)/.exec(line);
		if (version && name) out.set(name, unquote(version[1]));
	}
	return out;
}

/** Entry keys (`name@version(peers…)`) of a top-level section. */
const keys = (name: string, text = lock) =>
	section(name, text)
		.map((l) => /^ {2}(\S.*):(?:\s*\{\})?\s*$/.exec(l)?.[1])
		.filter((k): k is string => k !== undefined)
		.map(unquote);

/** A resolved version without its peer suffix: `6.0.1(@sveltejs/kit@…)` → `6.0.1`. */
const bare = (version: string) => version.replace(/\(.*$/, '');

/** x.y.z as numbers; throws on anything else so a prerelease can't slip through as "newer". */
function triple(version: string): [number, number, number] {
	const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
	if (!m) throw new Error(`not a plain x.y.z release: ${version}`);
	return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** a >= b on x.y.z. */
function atLeast(a: string, b: string): boolean {
	const [x, y] = [triple(a), triple(b)];
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
	return true;
}

const PATCHED = [
	['@sveltejs/kit', '3.1.1', '3.1.0'],
	['@sveltejs/adapter-node', '6.0.1', '6.0.0']
] as const;

/** Every version of a package in packages and snapshots, peer suffixes dropped. */
const versionsOf = (name: string, text: string) => [
	...new Set(
		[...keys('packages', text), ...keys('snapshots', text)]
			.map(bare)
			.filter((k) => k.startsWith(`${name}@`))
			.map((k) => k.slice(name.length + 1))
	)
];

/** The version a snapshot entry (`name@version`) depends on; throws when either is missing. */
function dependencyOf(entry: string, name: string, text = lock): string {
	let inEntry = false;
	let inDeps = false;
	for (const line of section('snapshots', text)) {
		if (/^ {2}\S/.test(line)) {
			inEntry = unquote(line.replace(/:(?:\s*\{\})?\s*$/, '')) === entry;
			inDeps = false;
		} else if (/^ {4}\S/.test(line)) {
			inDeps = line.trim() === 'dependencies:';
		} else if (inEntry && inDeps) {
			const dep = /^ {6}(\S.*?):\s+(\S+)\s*$/.exec(line);
			if (dep && unquote(dep[1]) === name) return unquote(dep[2]);
		}
	}
	throw new Error(`no ${entry} > ${name} in the lockfile's snapshots`);
}

/**
 * [package, first version clear of every known advisory], held on the copies css-select
 * brings to node-html-parser: they read shop pages and ship in the app. Not every copy,
 * as FLOORS does: an older domutils stays under the dev-only mailparser > html-to-text >
 * htmlparser2, which reads only our own test mail and never ships.
 */
const PARSER_FLOORS = [
	['domutils', '4.1.0'],
	['css-what', '8.1.0']
] as const;

/** [lockfile, its text, package, first version clear of every known advisory]. */
const FLOORS = [
	['pnpm-lock.yaml', lock, 'tar', '8.0.2'],
	['pnpm-lock.yaml', lock, 'cross-spawn', '7.1.1'],
	['pnpm-lock.yaml', lock, 'ws', '8.23.0'],
	['signing/pnpm-lock.yaml', signingLock, 'tar', '8.0.2'],
	['signing/pnpm-lock.yaml', signingLock, 'cross-spawn', '7.1.1']
] as const;

describe('pnpm-lock.yaml', () => {
	it('reads the root importer', () => {
		const root = rootResolved();
		expect(root.size).toBeGreaterThan(20);
		expect(root.has('vite')).toBe(true);
	});

	it.each(PATCHED)('kit and adapter-node at patched versions: %s >= %s', (name, floor) => {
		const resolved = rootResolved().get(name);
		expect(resolved, `${name} missing from importers['.']`).toBeDefined();
		const version = bare(resolved!);
		expect(atLeast(version, floor), `${name} resolves ${version}`).toBe(true);
	});

	it.each(PATCHED)('no unpatched copy of %s in packages or snapshots', (name, _floor, bad) => {
		const all = [...keys('packages'), ...keys('snapshots')];
		expect(all.some((k) => k.startsWith(`${name}@`))).toBe(true);
		expect(all.filter((k) => bare(k) === `${name}@${bad}`)).toEqual([]);
	});
});

describe('advisory floors', () => {
	it.each(FLOORS)('$0: every copy of $2 is >= $3', (_file, text, name, floor) => {
		const versions = versionsOf(name, text);
		expect(versions, `${name} not in the lockfile`).not.toEqual([]);
		expect(versions.filter((v) => !atLeast(v, floor))).toEqual([]);
	});

	it.each(PARSER_FLOORS)('node-html-parser > css-select > %s is >= %s', (name, floor) => {
		const parser = rootResolved().get('node-html-parser');
		expect(parser, "node-html-parser missing from importers['.']").toBeDefined();
		const select = dependencyOf(`node-html-parser@${parser}`, 'css-select');
		const version = bare(dependencyOf(`css-select@${select}`, name));
		expect(atLeast(version, floor), `${name} resolves ${version}`).toBe(true);
	});

	it('a missing link in a dependency chain throws', () => {
		const text = [
			'snapshots:',
			'',
			'  a@1.0.0:',
			'    dependencies:',
			"      '@x/b': 2.0.0",
			'    optionalDependencies:',
			'      c: 3.0.0',
			'',
			"  '@x/b@2.0.0': {}"
		].join('\n');
		expect(dependencyOf('a@1.0.0', '@x/b', text)).toBe('2.0.0');
		expect(() => dependencyOf('a@1.0.0', 'c', text)).toThrow('no a@1.0.0 > c');
		expect(() => dependencyOf('@x/b@2.0.0', 'c', text)).toThrow('no @x/b@2.0.0 > c');
		expect(() => dependencyOf('a@1.0.1', '@x/b', text)).toThrow('no a@1.0.1 > @x/b');
	});

	it('both lockfiles record the same overrides', () => {
		const overrides = (text: string) => section('overrides', text).filter((l) => l.trim() !== '');
		expect(overrides(lock)).not.toEqual([]);
		expect(overrides(signingLock)).toEqual(overrides(lock));
	});
});

describe('package.json', () => {
	it('@electron/fuses is an exact x.y.z devDependency', () => {
		const spec = pkg.devDependencies?.['@electron/fuses'];
		expect(spec, '@electron/fuses not in devDependencies').toBeDefined();
		expect(spec).toMatch(/^\d+\.\d+\.\d+$/);
	});
});
