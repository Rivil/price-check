// Pins spec c-1's toolchain: the Electron binary is installed by `pnpm install`, the
// build-script allowlist and the pins stay exact, the main bundle keeps `electron`
// external, inlines #lib/* and refuses server-only imports, and the desktop e2e
// suite has its own Playwright config that the web suite never collects. Spec 05's
// packaging toolchain is pinned too: electron-updater ships, the builder does not,
// and both darwin libsql binaries are installed for the universal app.
//
// Spec 07 c-12 and c-13: how the report address gets into a bundle, and that no output
// of the build ever holds it. Every address here is invented and joined at run time, so
// neither repo-hygiene.spec nor gitleaks finds one in this file.
import { spawnSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { PlaywrightTestConfig } from '@playwright/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import webConfig from '../playwright.config.ts';
import desktopConfig from '../playwright.desktop.config.ts';
import { REPORT_ADDRESS_DEFINE, REPORT_ADDRESS_ENV } from '../src/desktop/report-address.ts';
import {
	ADDRESS_STAND_IN,
	buildDesktop,
	DEFAULT_ENTRY,
	desktopBuildOptions,
	OUTFILE,
	ROOT,
	runCli,
	USAGE
} from './build-desktop.ts';

type PackageJson = {
	main?: string;
	scripts?: Record<string, string>;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	pnpm?: Record<string, unknown>;
};

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as PackageJson;

function unquote(value: string): string {
	const v = value.trim();
	if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0]) return v.slice(1, -1);
	return v;
}

/**
 * A top-level YAML sequence, block (`- x`) or flow (`[x, y]`) style. Null when the
 * key is missing, so a deleted allowlist fails rather than reading as empty.
 */
function yamlList(text: string, key: string): string[] | null {
	const lines = text.split(/\r?\n/);
	const at = lines.findIndex((l) => new RegExp(`^${key}\\s*:`).test(l));
	if (at < 0) return null;
	const inline = lines[at]
		.slice(lines[at].indexOf(':') + 1)
		.replace(/\s+#.*$/, '')
		.trim();
	if (inline) {
		const flow = /^\[(.*)\]$/.exec(inline);
		return flow ? flow[1].split(',').map(unquote).filter(Boolean) : [unquote(inline)];
	}
	const items: string[] = [];
	for (const line of lines.slice(at + 1)) {
		if (line.trim() === '' || line.trim().startsWith('#')) continue;
		const item = /^\s+-\s*(.*?)\s*(#.*)?$/.exec(line);
		if (!item) break;
		items.push(unquote(item[1]));
	}
	return items;
}

/** Bundles inline source as if it were a file at the repo root; nothing is written. */
async function bundle(contents: string): Promise<string> {
	const result = await buildDesktop({
		stdin: { contents, resolveDir: ROOT, sourcefile: 'fixture.ts', loader: 'ts' },
		write: false
	});
	const files = result.outputFiles ?? [];
	expect(files).toHaveLength(1);
	return files[0].text;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('electron toolchain', () => {
	it('allows install scripts for exactly electron and esbuild', () => {
		const workspace = readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8');
		expect(yamlList(workspace, 'onlyBuiltDependencies')).toEqual(['electron', 'esbuild']);
		expect(workspace).not.toMatch(/dangerouslyAllowAllBuilds\s*:\s*true/);
		expect(workspace).not.toMatch(/onlyBuiltDependenciesFile/);
		expect(pkg.pnpm?.onlyBuiltDependencies).toBeUndefined();
	});

	it('pins electron and esbuild to an exact x.y.z as devDependencies', () => {
		for (const name of ['electron', 'esbuild']) {
			expect(pkg.devDependencies?.[name], name).toMatch(/^\d+\.\d+\.\d+$/);
			expect(pkg.dependencies?.[name], name).toBeUndefined();
		}
	});

	it('fetches the electron binary on install', () => {
		// Electron 45 ships no postinstall of its own: without this, a fresh install has
		// no binary until something first requires 'electron' and downloads it then.
		expect(pkg.scripts?.postinstall).toBe('install-electron');
	});

	it('electron binary installed', () => {
		// The path index.js exports, computed without requiring it: a require would
		// download a missing binary on the spot and hide the gap.
		const dir = dirname(createRequire(import.meta.url).resolve('electron/package.json'));
		const pathTxt = join(dir, 'path.txt');
		expect(existsSync(pathTxt), pathTxt).toBe(true);
		const binary = join(dir, 'dist', readFileSync(pathTxt, 'utf8'));
		expect(existsSync(binary), binary).toBe(true);
		const version = readFileSync(join(dir, 'dist', 'version'), 'utf8')
			.trim()
			.replace(/^v/, '');
		expect(version).toBe(pkg.devDependencies?.electron);
	});
});

/**
 * A two-level YAML map's lists (`key:` then indented `sub: [..]` or `- x` items),
 * read by dedenting the block under `key` and handing it to yamlList. Null when the
 * key is missing.
 */
function yamlSubList(text: string, key: string, sub: string): string[] | null {
	const lines = text.split(/\r?\n/);
	const at = lines.findIndex((l) => new RegExp(`^${key}\\s*:\\s*(#.*)?$`).test(l));
	if (at < 0) return null;
	const end = lines.findIndex((l, i) => i > at && /^\S/.test(l) && !l.startsWith('#'));
	const block = lines.slice(at + 1, end < 0 ? undefined : end);
	const indent = Math.min(
		...block.filter((l) => l.trim() !== '').map((l) => /^\s*/.exec(l)?.[0].length ?? 0)
	);
	return yamlList(block.map((l) => l.slice(indent)).join('\n'), sub);
}

describe('packaging toolchain', () => {
	it('pins electron-updater to an exact x.y.z as a dependency', () => {
		// electron-builder packs only `dependencies` into the app: as a devDependency,
		// the packaged main.js would die on its bare import.
		expect(pkg.dependencies?.['electron-updater']).toMatch(/^\d+\.\d+\.\d+$/);
		expect(pkg.devDependencies?.['electron-updater']).toBeUndefined();
	});

	it('pins electron-builder and @electron/asar to an exact x.y.z as devDependencies', () => {
		for (const name of ['electron-builder', '@electron/asar']) {
			expect(pkg.devDependencies?.[name], name).toMatch(/^\d+\.\d+\.\d+$/);
			expect(pkg.dependencies?.[name], name).toBeUndefined();
		}
	});

	it('installs both cpus the universal mac app ships, for the host os and libc only', () => {
		const workspace = readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8');
		const supported = (sub: string) => yamlSubList(workspace, 'supportedArchitectures', sub);
		expect([...(supported('cpu') ?? [])].sort()).toEqual(['arm64', 'current', 'x64']);
		expect(supported('os')).toEqual(['current']);
		// musl builds would only bloat a glibc AppImage.
		expect(supported('libc')).toEqual(['current']);
		expect(pkg.pnpm?.supportedArchitectures).toBeUndefined();
	});

	it.skipIf(process.platform !== 'darwin')('both darwin libsql binaries installed', () => {
		// Resolved from libsql's own directory, as its loader does: a universal app
		// built with only the host's binary would fail to open its DB on the other arch.
		const root = createRequire(join(ROOT, 'package.json'));
		const libsql = createRequire(root.resolve('@libsql/client')).resolve('libsql');
		const fromLibsql = createRequire(join(dirname(libsql), 'package.json'));
		for (const arch of ['arm64', 'x64']) {
			const manifest = fromLibsql.resolve(`@libsql/darwin-${arch}/package.json`);
			expect(existsSync(join(dirname(manifest), 'index.node')), arch).toBe(true);
		}
	});
});

describe('desktop bundle', () => {
	it('builds the default entry to package.json main', () => {
		const options = desktopBuildOptions();
		expect(DEFAULT_ENTRY).toBe('src/desktop/main.ts');
		expect(OUTFILE).toBe('dist-desktop/main.js');
		expect(options.absWorkingDir).toBe(ROOT);
		expect(options.entryPoints).toEqual([DEFAULT_ENTRY]);
		expect(options.outfile).toBe(OUTFILE);
		expect(pkg.main).toBe(OUTFILE);
		expect(resolve(ROOT, pkg.main ?? '')).toBe(resolve(ROOT, options.outfile ?? ''));
		expect(options).toMatchObject({ bundle: true, format: 'esm', platform: 'node' });
		expect(pkg.scripts?.['build:desktop']).toBe('node scripts/build-desktop.ts');
	});

	it('keeps electron external and inlines #lib/*', async () => {
		const out = await bundle(
			[
				"import { app } from 'electron';",
				"import { isLoopbackHost } from '#lib/server/local-request.ts';",
				"console.log(app, isLoopbackHost('localhost'));"
			].join('\n')
		);
		expect(out).toMatch(/^import\s*\{[^}]*\bapp\b[^}]*\}\s*from\s*"electron";?$/m);
		// node_modules/electron/index.js, had it been inlined.
		expect(out).not.toContain('path.txt');
		expect(out).not.toContain('Downloading Electron binary');
		expect(out).not.toContain('#lib/');
		expect(out).toContain('function isLoopbackHost(');
		expect(out).not.toContain(ROOT);
		expect(out).not.toContain(ROOT.split('\\').join('/'));
	});

	it.each([
		['$app', '$app'],
		['$app/env', '$app/env'],
		['$app/env/private', '$app/env/private'],
		['libsql', 'libsql'],
		['libsql/web', 'libsql/web'],
		['@libsql/client', '@libsql/client'],
		['drizzle-orm/libsql', 'drizzle-orm/libsql'],
		['drizzle-orm/libsql/migrator', 'drizzle-orm/libsql/migrator'],
		// Reached through a #lib/* module, not the entry itself.
		['#lib/server/db/client.ts', '@libsql/client'],
		['#lib/server/db/index.ts', '$app/env']
	])('refuses %s, naming %s', async (imported, named) => {
		const failure = await bundle(`import * as m from '${imported}';\nconsole.log(m);`).then(
			() => null,
			(err: unknown) => err as { errors?: { text: string }[] }
		);
		expect(failure, 'the build succeeded').not.toBeNull();
		// The thrown message lists only the first few errors; the array has them all.
		expect(failure?.errors?.map((e) => e.text)).toContainEqual(
			expect.stringMatching(
				new RegExp(`^'${escape(named)}' is not allowed in the desktop main bundle`)
			)
		);
	});

	it('leaves other packages as bare imports', async () => {
		// The refusal is libsql's driver, not drizzle as a whole.
		const out = await bundle("import { sql } from 'drizzle-orm';\nconsole.log(sql);");
		expect(out).toMatch(/^import\s*\{\s*sql\s*\}\s*from\s*"drizzle-orm";?$/m);
	});

	it.each(['x-libsql/y', 'not-$app/env', '@scope/drizzle-orm/libsql'])(
		'leaves %s external: the refusal matches from the start of the path',
		async (imported) => {
			const out = await bundle(`import * as m from '${imported}';\nconsole.log(m);`);
			expect(out).toMatch(
				new RegExp(`^import\\s*\\*\\s*as\\s+\\w+\\s+from\\s*"${escape(imported)}";?$`, 'm')
			);
		}
	);

	it('real entry', async () => {
		const result = await buildDesktop({ entry: DEFAULT_ENTRY, write: false });
		const files = result.outputFiles ?? [];
		expect(files).toHaveLength(1);
		const out = files[0].text;
		expect(out).toMatch(/^import\s*\{[^}]*\bapp\b[^}]*\}\s*from\s*"electron";?$/m);
		expect(out).not.toContain('#lib/');
		expect(out).not.toContain('$app/');
		// The handler is named once, as the URL main hands to loadAdapterHandler's
		// dynamic import. A static import would run its env reads before main sets env.
		expect(out).toContain('"../build/handler.js"');
		const handlerSpecifier = /["'][^"'\n]*build\/handler\.js["']/.source;
		expect(out).not.toMatch(new RegExp(`^\\s*(import|export)\\b[^;]*?${handlerSpecifier}`, 'm'));
		expect(out).not.toMatch(new RegExp(`\\bimport\\s*\\(\\s*${handlerSpecifier}`));
		expect(out).toMatch(/\bimport\(\s*(\/\*[^*]*\*\/\s*)?moduleUrl\s*\)/);
	});

	it('is gitignored at /dist-desktop', () => {
		const lines = readFileSync(join(ROOT, '.gitignore'), 'utf8')
			.split(/\r?\n/)
			.map((l) => l.trim());
		const at = lines.findIndex((l) => l === '/dist-desktop' || l === '/dist-desktop/');
		expect(at).toBeGreaterThanOrEqual(0);
		expect(lines.slice(at + 1).filter((l) => /^!\/?dist-desktop/.test(l))).toEqual([]);
	});
});

describe('report address', () => {
	const SCRIPT = join(ROOT, 'scripts', 'build-desktop.ts');
	const KEY = '0f'.repeat(16);
	const HOST = '127.0.0.1:48123';
	const ADDRESS = ['http', '://', KEY, '@', HOST, '/a-prefix/4242'].join('');
	/** No output may hold any of these, so a message cannot quote even a part. */
	const PARTS = [KEY, KEY.slice(0, 8), HOST, '127.0.0.1', '48123', 'a-prefix', '4242'];

	const D = REPORT_ADDRESS_DEFINE;
	const DECLARE = `declare const ${D}: string;\n`;
	/** Prints what the bundle holds; main.ts reads the define the same way. */
	const PRINTS = `${DECLARE}console.log(JSON.stringify(${D}));\n`;

	const NOT_SET = `build:desktop: ${REPORT_ADDRESS_ENV} is not set, and --require-address needs it\n`;
	const MALFORMED = `build:desktop: ${REPORT_ADDRESS_ENV} is set, but not to a valid report address\n`;

	let dir: string;
	let entry: string;
	let outfile: string;
	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), 'build-desktop-')));
		entry = join(dir, 'entry.ts');
		outfile = join(dir, 'out.mjs');
		writeFileSync(entry, PRINTS);
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function node(args: string[], address?: string) {
		const env = { ...process.env };
		delete env[REPORT_ADDRESS_ENV];
		if (address !== undefined) env[REPORT_ADDRESS_ENV] = address;
		const { status, stdout, stderr, error } = spawnSync(process.execPath, args, {
			encoding: 'utf8',
			cwd: dir,
			env
		});
		if (error) throw error;
		return { status, stdout, stderr };
	}
	/** The real CLI on the temp entry and outfile. */
	const cli = (flags: string[], address?: string) =>
		node([SCRIPT, entry, '--outfile', outfile, ...flags], address);
	const done = (suffix = '') => ({
		status: 0,
		stdout: `build:desktop: ${entry} -> ${outfile}${suffix}\n`,
		stderr: ''
	});
	const refused = (stderr: string) => ({ status: 1, stdout: '', stderr });
	/** The address as the built bundle sees it. */
	const baked = () => JSON.parse(node([outfile]).stdout) as unknown;

	function expectNoPart(run: { stdout: string; stderr: string }) {
		for (const part of PARTS) expect(run.stdout + run.stderr).not.toContain(part);
	}

	it('always sets the define, to an empty string without an address', () => {
		expect(desktopBuildOptions().define).toEqual({ [D]: '""' });
		expect(desktopBuildOptions({ address: ADDRESS }).define).toEqual({
			[D]: JSON.stringify(ADDRESS)
		});
	});

	it.each([
		['unset', undefined],
		['empty', ''],
		['blank', ' \t\r\n']
	])('a release build needs the address: %s', (_name, value) => {
		// An earlier build's bundle must not pass for this one's.
		writeFileSync(outfile, 'stale');
		expect(cli(['--require-address'], value)).toEqual(refused(NOT_SET));
		expect(existsSync(outfile)).toBe(false);

		// Control: the same build without the flag goes through, with no address.
		expect(cli([], value)).toEqual(done());
		expect(baked()).toBe('');
		const bundle = readFileSync(outfile, 'utf8');
		expect(bundle).not.toContain(D);
		expect(bundle).not.toContain('://');
	});

	it.each([
		['no project', ['http://', KEY, '@', HOST, '/a-prefix/']],
		['a short key', ['http://', KEY.slice(1), '@', HOST, '/4242']],
		['plain http off loopback', ['http://', KEY, '@48123.invalid/a-prefix/4242']],
		['text around it', ['a-prefix ', ADDRESS]],
		['two addresses', [ADDRESS, '\n', ADDRESS]],
		['only a key', [KEY]]
	])('names only the variable: %s', (_name, parts) => {
		for (const flags of [[], ['--require-address']]) {
			writeFileSync(outfile, 'stale');
			const run = cli(flags, parts.join(''));
			expect(run).toEqual(refused(MALFORMED));
			expectNoPart(run);
			expect(existsSync(outfile)).toBe(false);
		}
	});

	it('bakes in the trimmed address and prints none of it', () => {
		for (const flags of [[], ['--require-address']]) {
			rmSync(outfile, { force: true });
			const run = cli(flags, ` ${ADDRESS}\r\n`);
			expect(run).toEqual(done(', with a report address'));
			expectNoPart(run);
			expect(baked()).toBe(ADDRESS);
		}
		// Nothing else is written: a source map would be one more file to keep private.
		expect(readdirSync(dir).sort()).toEqual(['entry.ts', 'out.mjs']);
		expect(readFileSync(outfile, 'utf8')).not.toContain('sourceMappingURL');
	});

	// esbuild quotes a define's value in some of its messages.
	const WARNS = `${DECLARE}console.log(typeof process === ${D}, { [${D}]: 1, [${D}]: 2 });\n`;
	const FAILS = `${DECLARE}declare const require: (id: string) => unknown;\nrequire('./' + ${D});\n`;

	it("esbuild's own messages would quote the address", async () => {
		// Control for the next three tests: these entries do provoke it.
		const stdin = (contents: string) => ({ contents, resolveDir: dir, loader: 'ts' as const });
		const warned = await buildDesktop({ stdin: stdin(WARNS), write: false, address: ADDRESS });
		expect(warned.warnings.filter((w) => w.text.includes(ADDRESS))).toHaveLength(2);
		await expect(
			buildDesktop({ stdin: stdin(FAILS), write: false, address: ADDRESS })
		).rejects.toThrow(KEY);
	});

	it('never lets esbuild print with the address in, whatever log level is asked for', () => {
		expect(desktopBuildOptions({ logLevel: 'warning' }).logLevel).toBe('warning');
		expect(desktopBuildOptions({ logLevel: 'warning', address: ADDRESS }).logLevel).toBe('silent');
	});

	it('shows a warning without the address', () => {
		writeFileSync(entry, WARNS);
		const run = cli(['--require-address'], ADDRESS);
		expect(run).toMatchObject({ ...done(', with a report address'), stderr: expect.any(String) });
		expect(run.stderr).toContain(`will never evaluate to "${ADDRESS_STAND_IN}"`);
		expect(run.stderr).toContain(`Duplicate key "${ADDRESS_STAND_IN}"`);
		expectNoPart(run);
		const bundle = readFileSync(outfile, 'utf8');
		expect(bundle).toContain(ADDRESS);
		expect(bundle).not.toContain(ADDRESS_STAND_IN);
	});

	it('shows an error without the address, and leaves no bundle', () => {
		writeFileSync(entry, FAILS);
		writeFileSync(outfile, 'stale');
		const run = cli(['--require-address'], ADDRESS);
		expect(run).toMatchObject({ status: 1, stdout: '' });
		expect(run.stderr).toContain(`Could not resolve "./${ADDRESS_STAND_IN}"`);
		expectNoPart(run);
		expect(existsSync(outfile)).toBe(false);
	});

	it('withholds the details of an error that only the real address causes', () => {
		writeFileSync(entry, FAILS.replace('require(', `if (${D} !== '${ADDRESS_STAND_IN}') require(`));
		writeFileSync(outfile, 'stale');
		const run = cli(['--require-address'], ADDRESS);
		expect(run).toEqual(
			refused(
				`build:desktop: the build failed with ${REPORT_ADDRESS_ENV} filled in; esbuild's message is withheld because it can quote the value\n`
			)
		);
		expect(existsSync(outfile)).toBe(false);
	});

	it('a failing build without an address prints esbuild errors and leaves the old bundle', () => {
		writeFileSync(entry, "import './missing.ts';\n");
		writeFileSync(outfile, 'stale');
		const run = cli([]);
		expect(run).toMatchObject({ status: 1, stdout: '' });
		expect(run.stderr).toContain('Could not resolve "./missing.ts"');
		expect(readFileSync(outfile, 'utf8')).toBe('stale');
	});

	it.each([
		['--address=<value>', [`--address=${ADDRESS}`]],
		['--address <value>', ['--address', ADDRESS]],
		['--report-address=<value>', [`--report-address=${ADDRESS}`]],
		['--require-address=<value>', [`--require-address=${ADDRESS}`]],
		['--outfile=<value>', [`--outfile=${ADDRESS}`]],
		['VARIABLE=<value>', [`${REPORT_ADDRESS_ENV}=${ADDRESS}`]],
		['a second positional', [KEY]],
		['an unknown flag', ['--nope']]
	])('takes no address as an argument, and repeats none: %s', (_name, args) => {
		writeFileSync(outfile, 'stale');
		const run = cli(args);
		expect(run).toEqual(refused(`${USAGE}\n`));
		expectNoPart(run);
		expect(readFileSync(outfile, 'utf8')).toBe('stale');
	});

	it('refuses an address in place of the entry', () => {
		const run = node([SCRIPT, ADDRESS, '--outfile', outfile]);
		expect(run).toEqual(refused(`${USAGE}\n`));
		expect(existsSync(outfile)).toBe(false);
	});

	it('takes the flags before the entry too', () => {
		const run = node([SCRIPT, '--require-address', '--outfile', outfile, entry], ADDRESS);
		expect(run).toEqual(done(', with a report address'));
		expect(baked()).toBe(ADDRESS);
	});

	it('never deletes or overwrites its own entry', () => {
		const run = node([SCRIPT, entry, '--outfile', entry, '--require-address']);
		expect(run).toEqual(refused(`${USAGE}\n`));
		expect(readFileSync(entry, 'utf8')).toBe(PRINTS);
	});

	it('fails when the old bundle cannot be removed', () => {
		mkdirSync(outfile);
		const run = cli(['--require-address'], ADDRESS);
		expect(run).toMatchObject({ status: 1, stdout: '' });
		expect(run.stderr).toContain(`build:desktop: cannot replace ${outfile}: `);
		expectNoPart(run);
	});

	it('takes the variable out of the environment before esbuild starts', async () => {
		// esbuild runs as a child process, which would inherit it.
		const env = { [REPORT_ADDRESS_ENV]: ADDRESS, OTHER: 'kept' };
		expect(await runCli(['--nope'], env)).toBe(1);
		expect(env).toEqual({ OTHER: 'kept' });
	});
});

type FileMatcher = (file: string) => boolean;
// Playwright's own matcher (lib/util is an exported entry), so the check below
// collects exactly as `playwright test` would, not as a hand-rolled glob guesses.
const { createFileMatcher } = createRequire(import.meta.url)('playwright/lib/util') as {
	createFileMatcher(patterns: string | RegExp | (string | RegExp)[]): FileMatcher;
};
/** Playwright's default testMatch. */
const DEFAULT_TEST_MATCH = '**/*.@(spec|test).?(c|m)[jt]s?(x)';

/** Whether `playwright test --config <config>` would collect `file` (repo-relative). */
function collects(config: PlaywrightTestConfig, file: string): boolean {
	const abs = join(ROOT, file);
	const testDir = resolve(ROOT, config.testDir ?? '.');
	const rel = relative(testDir, abs);
	if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return false;
	const match = createFileMatcher(config.testMatch ?? DEFAULT_TEST_MATCH);
	const ignore = createFileMatcher(config.testIgnore ?? []);
	return match(abs) && !ignore(abs);
}

describe('playwright config split', () => {
	const desktopSpecs = readdirSync(join(ROOT, 'e2e', 'desktop'))
		.filter((name) => name.endsWith('.e2e.ts'))
		.map((name) => `e2e/desktop/${name}`);

	it('the default config never collects e2e/desktop', () => {
		expect(desktopSpecs).toContain('e2e/desktop/harness.e2e.ts');
		for (const file of [...desktopSpecs, 'e2e/desktop/nested/later.e2e.ts']) {
			expect(collects(webConfig, file), file).toBe(false);
		}
		// Control: the web suite is still collected.
		for (const file of ['e2e/harness.e2e.ts', 'e2e/a11y.e2e.ts']) {
			expect(collects(webConfig, file), file).toBe(true);
		}
	});

	it('the desktop config runs serially with no web server', () => {
		expect(desktopConfig.webServer).toBeUndefined();
		expect(desktopConfig.workers).toBe(1);
		expect(desktopConfig.retries ?? 0).toBe(0);
	});

	it('the desktop config collects only e2e/desktop', () => {
		expect(resolve(ROOT, desktopConfig.testDir ?? '.')).toBe(join(ROOT, 'e2e', 'desktop'));
		for (const file of desktopSpecs) expect(collects(desktopConfig, file), file).toBe(true);
		for (const file of [
			'e2e/harness.e2e.ts',
			'e2e/a11y.e2e.ts',
			'src/desktop/x.e2e.ts',
			'e2e/desktop/launch.ts'
		]) {
			expect(collects(desktopConfig, file), file).toBe(false);
		}
	});

	it('test:e2e:desktop builds both bundles, then runs the desktop config', () => {
		const steps = (pkg.scripts?.['test:e2e:desktop'] ?? '').split('&&').map((s) => s.trim());
		expect(steps).toEqual([
			'vite build',
			'node scripts/build-desktop.ts',
			'playwright test --config playwright.desktop.config.ts'
		]);
		expect(pkg.scripts?.['test:e2e']).toBe('playwright test');
	});
});
