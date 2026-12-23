// Pins spec c-12 (SEC-10): the root lockfile resolves the patched SvelteKit and
// adapter-node releases, and no peer drags an unpatched second copy back in.
// Also pins @electron/fuses as an exact devDependency: the fuse wire the released
// app is tested against (c-8) must not drift with a transitive bump.
// Holds tar, cross-spawn, ws and plist above their advisories (c-18), all but ws in
// signing/'s lockfile too: that tree installs beside the signing secrets. The shop page
// parser's domutils and css-what are held above theirs along the chain that ships.
// The plist pin is two majors past what the packaging tools ask for and ESM only, so
// each tool's own require('plist') is run here too.
//
// No YAML library (same reason as scripts/workflow-reader.ts: no new supply-chain
// dependency). It reads only the pnpm v9 lockfile shape: top-level sections at
// column 0, entries at 2, keys at 4, importer dependency fields at 6.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const lock = readFileSync(new URL('../pnpm-lock.yaml', import.meta.url), 'utf8');
const signingLock = readFileSync(new URL('../signing/pnpm-lock.yaml', import.meta.url), 'utf8');
const workspace = readFileSync(new URL('../pnpm-workspace.yaml', import.meta.url), 'utf8');
const signingPkg = JSON.parse(
	readFileSync(new URL('../signing/package.json', import.meta.url), 'utf8')
) as { resolutions?: Record<string, string> };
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
	['signing/pnpm-lock.yaml', signingLock, 'cross-spawn', '7.1.1'],
	['pnpm-lock.yaml', lock, 'plist', '5.0.1'],
	['signing/pnpm-lock.yaml', signingLock, 'plist', '5.0.1']
] as const;

/** `name: value` lines of a top-level map, comments and blank lines skipped. */
const pins = (name: string, text: string) =>
	Object.fromEntries(
		section(name, text)
			.map((l) => /^ {2}([^\s#].*?):\s+(\S+)\s*$/.exec(l))
			.filter((m) => m !== null)
			.map((m) => [unquote(m[1]), unquote(m[2])])
	);

/** Every snapshot entry (`name@version`, peer suffix dropped) that depends on a package. */
const dependentsOf = (name: string, text: string) =>
	keys('snapshots', text)
		.filter((entry) => {
			try {
				return dependencyOf(entry, name, text) !== '';
			} catch {
				// dependencyOf throws when the entry has no such dependency.
				return false;
			}
		})
		.map(bare)
		.sort();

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

	it('pnpm-workspace.yaml and signing/package.json pin the same versions', () => {
		const root = pins('overrides', workspace);
		expect(root).toHaveProperty('plist');
		expect(signingPkg.resolutions).toEqual(root);
		expect(pins('overrides', lock)).toEqual(root);
	});
});

type Plist = { parse(xml: string): unknown; build(value: unknown): string };

/** The require() a package's own code gets, reached through the tools that bring it. */
const requireFrom = (...chain: string[]) =>
	chain.reduce(
		(require, name) => createRequire(require.resolve(`${name}/package.json`)),
		createRequire(new URL('../package.json', import.meta.url))
	);

/** [package, how the root tree reaches it, its modules that load plist]. */
const PLIST_CONSUMERS = [
	['app-builder-lib', ['electron-builder', 'app-builder-lib'], ['./out/util/plist.js']],
	[
		'@electron/osx-sign',
		['electron-builder', 'app-builder-lib', '@electron/osx-sign'],
		[
			'./dist/cjs/sign.js',
			'./dist/cjs/util-entitlements.js',
			'./dist/cjs/util-provisioning-profiles.js'
		]
	],
	[
		'@electron/universal',
		['electron-builder', 'app-builder-lib', '@electron/universal'],
		['./dist/cjs/index.js']
	]
] as const;

const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <!-- a comment -->
    <key>CFBundleName</key><string>Price &amp; Check</string>
    <key>LSMinimumSystemVersion</key><string></string>
    <key>LSUIElement</key><false/>
    <key>NSHighResolutionCapable</key><true/>
    <key>Count</key><integer>3</integer>
    <key>Ratio</key><real>1.5</real>
    <key>Built</key><date>2026-01-02T03:04:05Z</date>
    <key>Blob</key><data>AQID</data>
    <key>CFBundleURLTypes</key><array><dict><key>Empty</key><array/></dict></array>
  </dict>
</plist>
`;
const PLAIN_INFO = {
	CFBundleName: 'Price & Check',
	LSMinimumSystemVersion: '',
	LSUIElement: false,
	NSHighResolutionCapable: true,
	Count: 3,
	Ratio: 1.5,
	CFBundleURLTypes: [{ Empty: [] }]
};
const INFO = {
	...PLAIN_INFO,
	Built: new Date('2026-01-02T03:04:05Z'),
	Blob: new Uint8Array([1, 2, 3])
};

// Run from the root tree: signing/ is not installed in the test jobs. Both lockfiles must
// name the same consumers at the same versions, so what holds here holds there.
describe('plist consumers', () => {
	it('are the same known packages in both lockfiles', () => {
		const consumers = dependentsOf('plist', lock);
		expect(consumers.map((k) => k.slice(0, k.lastIndexOf('@')))).toEqual(
			PLIST_CONSUMERS.map(([name]) => name).sort()
		);
		expect(dependentsOf('plist', signingLock)).toEqual(consumers);
		expect(versionsOf('plist', signingLock)).toEqual(versionsOf('plist', lock));
	});

	it.each(PLIST_CONSUMERS)('%s loads the pinned plist and round-trips', (name, chain, modules) => {
		const require = requireFrom(...chain);
		const own = require('./package.json') as { version: string };
		expect(dependentsOf('plist', lock)).toContain(`${name}@${own.version}`);
		const entry = require.resolve('plist');
		const installed = JSON.parse(readFileSync(join(entry, '../../package.json'), 'utf8')) as {
			version: string;
		};
		expect(versionsOf('plist', lock)).toEqual([installed.version]);

		for (const file of modules) expect(() => require(file) as unknown).not.toThrow();

		// The consumers' compiled imports: `import { parse }` and `import * as plist` read the
		// module itself, `import plist` its default when it is flagged __esModule, else the module.
		const named = require('plist') as Plist & { __esModule?: boolean; default?: Plist };
		const byDefault = named.__esModule ? named.default : named;
		for (const plist of [named, byDefault]) {
			expect(plist?.parse(INFO_PLIST)).toEqual(INFO);
			expect(plist?.parse(plist.build(INFO))).toEqual(INFO);
		}
	});

	it("app-builder-lib's own file helpers read and write a plist", async () => {
		const { parsePlistFile, savePlistFile } = requireFrom(
			'electron-builder',
			'app-builder-lib'
		)('./out/util/plist.js') as {
			parsePlistFile(file: string): Promise<unknown>;
			savePlistFile(file: string, value: unknown): Promise<void>;
		};
		const dir = mkdtempSync(join(tmpdir(), 'plist-'));
		try {
			const file = join(dir, 'Info.plist');
			writeFileSync(file, INFO_PLIST);
			expect(await parsePlistFile(file)).toEqual(INFO);
			// Its key sort turns dates and data into plain objects before plist sees them.
			await savePlistFile(file, PLAIN_INFO);
			expect(await parsePlistFile(file)).toEqual(PLAIN_INFO);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('the entitlements the release signs with parse', () => {
		const file = fileURLToPath(
			new URL('../build-resources/entitlements.mac.plist', import.meta.url)
		);
		const plist = requireFrom(
			'electron-builder',
			'app-builder-lib',
			'@electron/osx-sign'
		)('plist') as Plist;
		expect(plist.parse(readFileSync(file, 'utf8'))).toMatchObject({
			'com.apple.security.cs.allow-jit': true
		});
	});
});

describe('package.json', () => {
	it('@electron/fuses is an exact x.y.z devDependency', () => {
		const spec = pkg.devDependencies?.['@electron/fuses'];
		expect(spec, '@electron/fuses not in devDependencies').toBeDefined();
		expect(spec).toMatch(/^\d+\.\d+\.\d+$/);
	});
});
