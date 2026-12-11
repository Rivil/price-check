import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import { ROOT, SIGNING_VARIABLES, builderConfig } from './package-desktop.ts';
import {
	SIGNING_DIR,
	loadBuilderFrom,
	parseSignArgs,
	runSignCli,
	signMac,
	signingPackagerFactory,
	type MacPackagerLike,
	type SignBuildOptions,
	type SignCliDeps,
	type SigningBuilder
} from './sign-mac.ts';
import { value } from './workflow-reader.ts';

const SIGN_MAC = join(ROOT, 'scripts', 'sign-mac.ts');
const APP = 'dist-packaged/mac-universal/Price Check.app';

/** Every signing variable set; APPLE_API_KEY names a file the fake fileSize knows. */
function signingEnv(): NodeJS.ProcessEnv {
	return {
		CSC_LINK: 'csc-link-value',
		CSC_KEY_PASSWORD: 'csc-password-value',
		APPLE_API_KEY: '/keys/AuthKey.p8',
		APPLE_API_KEY_ID: 'KEYID',
		APPLE_API_ISSUER: 'issuer-uuid'
	};
}

function fakeDeps(overrides: Partial<SignCliDeps> = {}) {
	const build = vi.fn(async (options: SignBuildOptions) => {
		void options;
		return ['dist-packaged/price-check-0.2.1-mac-universal.dmg'];
	});
	const MacPackager = vi.fn(function () {
		return { sign: vi.fn(async () => true), packMacTargets: vi.fn(async () => undefined) };
	}) as unknown as SigningBuilder['MacPackager'];
	const loadBuilder = vi.fn((fromDir: string): SigningBuilder => {
		void fromDir;
		return { build, MacPackager };
	});
	const out: string[] = [];
	const err: string[] = [];
	const deps: SignCliDeps = {
		loadBuilder,
		env: signingEnv(),
		root: ROOT,
		isDirectory: (path) => path === resolve(ROOT, APP),
		fileSize: (path) => (path === '/keys/AuthKey.p8' ? 300 : null),
		stdout: (line) => out.push(line),
		stderr: (line) => err.push(line),
		...overrides
	};
	return { deps, build, loadBuilder, MacPackager, out, err };
}

/** Every field signing/package.json may hold: a new one fails until it is reviewed here. */
const SIGNING_FIELDS = [
	'name',
	'private',
	'description',
	'packageManager',
	'dependencies',
	'//resolutions',
	'resolutions'
];

const unknownFields = (manifest: Record<string, unknown>) =>
	Object.keys(manifest).filter((field) => !SIGNING_FIELDS.includes(field));

/**
 * The resolutions whose value is not one plain x.y.z, ^x.y.z or ~x.y.z range. Matching
 * the allowed shape leaves no room for npm:, a URL, git, file:, link:, workspace: or a tag.
 */
const unplainRanges = (resolutions: Record<string, unknown>) =>
	Object.entries(resolutions)
		.filter(([, range]) => typeof range !== 'string' || !/^[~^]?\d+\.\d+\.\d+$/.test(range))
		.map(([selector]) => selector);

/** pnpm-workspace.yaml's overrides map; undefined when the key is missing. */
const workspaceOverrides = (text: string) => value(text.split(/\r?\n/), 'overrides', 0);

describe('signing toolchain', () => {
	const signing = JSON.parse(readFileSync(join(SIGNING_DIR, 'package.json'), 'utf8')) as Record<
		string,
		unknown
	>;
	const root = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
		devDependencies: Record<string, string>;
	};

	it('holds electron-builder only, pinned to the root devDependency, with no scripts', () => {
		expect(signing.dependencies).toEqual({
			'electron-builder': root.devDependencies['electron-builder']
		});
		expect(root.devDependencies['electron-builder']).toMatch(/^\d+\.\d+\.\d+$/);
		for (const field of [
			'devDependencies',
			'optionalDependencies',
			'peerDependencies',
			'bundledDependencies',
			'scripts',
			'pnpm',
			'workspaces'
		]) {
			expect(signing, field).not.toHaveProperty(field);
		}
	});

	it('holds no field outside the allowlist', () => {
		expect(unknownFields(signing)).toEqual([]);
	});

	it.each(['overrides', 'pnpm', 'scripts', 'optionalDependencies', 'bundleDependencies'])(
		'reports an added %s field',
		(field) => {
			expect(unknownFields({ ...signing, [field]: {} })).toEqual([field]);
		}
	);

	// resolutions decides what installs beside the signing secrets, so it may hold only
	// the security pins the root tree has too.
	describe('resolutions', () => {
		const resolutions = signing.resolutions as Record<string, string>;
		const workspace = readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8');

		it("equal pnpm-workspace.yaml's overrides", () => {
			const overrides = workspaceOverrides(workspace);
			expect(overrides).toBeDefined();
			expect(resolutions).toEqual(overrides);
		});

		it('differ once either side gains, loses or changes an entry', () => {
			const [first, ...rest] = Object.entries(resolutions);
			for (const drifted of [
				{ ...resolutions, 'electron-builder>semver': '7.7.4' },
				Object.fromEntries(rest),
				{ ...resolutions, [first[0]]: '7.5.22' }
			]) {
				expect(drifted).not.toEqual(workspaceOverrides(workspace));
			}
			const added = workspace.replace(/^overrides:\r?\n/m, '$&  semver: 7.7.4\n');
			expect(workspaceOverrides(added)).toEqual({ ...resolutions, semver: '7.7.4' });
			expect(workspaceOverrides(workspace.replace(/^overrides:/m, 'other:'))).toBeUndefined();
		});

		it('are all plain semver ranges', () => {
			expect(unplainRanges(resolutions)).toEqual([]);
		});

		it.each([
			'npm:evil@8.0.5',
			'https://example.com/tar.tgz',
			'git+ssh://git@example.com/a/tar.git',
			'github:a/tar',
			'a/tar',
			'file:../tar',
			'link:../tar',
			'workspace:*',
			'latest',
			'*',
			'-',
			''
		])('reports %j as not a plain range', (range) => {
			expect(unplainRanges({ ...resolutions, 'app-builder-lib>tar': range })).toEqual([
				'app-builder-lib>tar'
			]);
		});
	});

	it('has its own lockfile whose only importer is electron-builder', () => {
		const lock = readFileSync(join(SIGNING_DIR, 'pnpm-lock.yaml'), 'utf8');
		const importers = /\nimporters:\n([\s\S]*?)\npackages:\n/.exec(lock)?.[1];
		expect(importers, 'importers section').toBeDefined();
		const version = root.devDependencies['electron-builder'];
		expect(importers!.trim().split('\n')).toEqual([
			'.:',
			'    dependencies:',
			'      electron-builder:',
			`        specifier: ${version}`,
			expect.stringMatching(new RegExp(`^        version: ${version.replace(/\./g, '\\.')}(\\(|$)`))
		]);
	});
});

/** The static imports of a module, with whether each is type-only. */
function staticImports(file: string): { specifier: string; typeOnly: boolean }[] {
	const source = ts.createSourceFile(
		file,
		readFileSync(file, 'utf8'),
		ts.ScriptTarget.Latest,
		true
	);
	const found: { specifier: string; typeOnly: boolean }[] = [];
	for (const node of source.statements) {
		if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
			found.push({
				specifier: node.moduleSpecifier.text,
				typeOnly: node.importClause?.isTypeOnly === true
			});
		} else if (
			ts.isExportDeclaration(node) &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			found.push({ specifier: node.moduleSpecifier.text, typeOnly: node.isTypeOnly });
		}
	}
	return found;
}

/** A repo-relative path with '/' separators on every OS (Windows gives '\\'). */
const repoPath = (file: string) => relative(ROOT, file).split(sep).join('/');

describe('runs without the project install', () => {
	it('statically imports only node:*, relative files and types, all the way down', () => {
		const seen = new Set<string>();
		const violations: string[] = [];
		const visit = (file: string) => {
			if (seen.has(file)) return;
			seen.add(file);
			for (const { specifier, typeOnly } of staticImports(file)) {
				if (typeOnly || specifier.startsWith('node:')) continue;
				if (specifier.startsWith('./') || specifier.startsWith('../')) {
					visit(resolve(dirname(file), specifier));
					continue;
				}
				violations.push(`${repoPath(file)} imports ${specifier}`);
			}
		};
		visit(SIGN_MAC);
		expect([...seen].map(repoPath).sort()).toEqual([
			'scripts/package-desktop.ts',
			'scripts/sign-mac.ts',
			'src/desktop/app-id.ts'
		]);
		expect(violations).toEqual([]);
	});

	it("never calls packageDesktop or package-desktop's CLI (their builder import)", () => {
		const source = readFileSync(SIGN_MAC, 'utf8');
		expect(source).not.toMatch(/\bpackageDesktop\b/);
		expect(source).not.toMatch(/\brunCli\b/);
		expect(source).not.toMatch(/\bimport\s*\(/);
	});
});

describe('signMac', () => {
	it('builds the signed release from the prepackaged app with the signing toolchain', async () => {
		const { deps, build, loadBuilder, MacPackager } = fakeDeps();

		await signMac({ version: '0.2.1', app: APP }, deps);

		expect(loadBuilder).toHaveBeenCalledExactlyOnceWith(SIGNING_DIR);
		expect(build).toHaveBeenCalledOnce();
		const options = build.mock.calls[0][0];
		expect(options).toMatchObject({
			mac: [],
			prepackaged: resolve(ROOT, APP),
			publish: 'never',
			projectDir: ROOT
		});
		expect(options.config).toEqual(builderConfig({ version: '0.2.1', sign: true }));
		expect(typeof options.platformPackagerFactory).toBe('function');
		// The factory is built on the signing toolchain's MacPackager.
		options.platformPackagerFactory({}, { name: 'mac' });
		expect(MacPackager).toHaveBeenCalledOnce();
		expect(deps.env.CSC_IDENTITY_AUTO_DISCOVERY).toBe('true');
	});

	it('refuses missing signing variables, naming only the names', async () => {
		for (const name of SIGNING_VARIABLES) {
			const env = signingEnv();
			delete env[name];
			const { deps, build, loadBuilder, err } = fakeDeps({ env });

			expect(await runSignCli(['--version', '0.2.1', '--app', APP], deps), name).toBe(1);

			expect(build, name).not.toHaveBeenCalled();
			expect(loadBuilder, name).not.toHaveBeenCalled();
			expect(err, name).toHaveLength(1);
			expect(err[0], name).toContain(name);
			for (const value of Object.values(signingEnv())) {
				if (value !== undefined) expect(err[0], name).not.toContain(value);
			}
			for (const other of SIGNING_VARIABLES.filter((n) => n !== name)) {
				expect(err[0], `${name}: ${other}`).not.toMatch(new RegExp(`\\b${other}\\b(?! \\()`));
			}
		}
	});

	it('refuses an --app that is not an existing .app directory', async () => {
		for (const app of [
			'dist-packaged/missing.app',
			'dist-packaged/mac-universal',
			APP + '/Contents'
		]) {
			const { deps, build, loadBuilder, err } = fakeDeps();
			expect(await runSignCli(['--version', '0.2.1', '--app', app], deps), app).toBe(1);
			expect(build, app).not.toHaveBeenCalled();
			expect(loadBuilder, app).not.toHaveBeenCalled();
			expect(err[0], app).toContain('--app must be an existing .app directory');
		}
	});

	it('refuses an existing directory not named .app', async () => {
		const { deps, build, loadBuilder, err } = fakeDeps({ isDirectory: () => true });
		const app = 'dist-packaged/mac-universal';
		expect(await runSignCli(['--version', '0.2.1', '--app', app], deps)).toBe(1);
		expect(err).toEqual([`sign:mac: --app must be an existing .app directory, got '${app}'`]);
		expect(loadBuilder).not.toHaveBeenCalled();
		expect(build).not.toHaveBeenCalled();
	});

	it('takes exactly --version and --app', () => {
		expect(parseSignArgs(['--version', '0.2.1', '--app', APP])).toEqual({
			version: '0.2.1',
			app: APP
		});
		expect(() => parseSignArgs(['--app', APP])).toThrow('--version');
		expect(() => parseSignArgs(['--version', '0.2.1'])).toThrow('--app');
		expect(() => parseSignArgs(['--version', '0.2.1', '--app', APP, '--sign'])).toThrow();
		expect(() => parseSignArgs(['--version', '0.2.1', '--app', APP, '--feed-url', 'x'])).toThrow();
	});

	it('reports a builder failure as exit 1', async () => {
		const { deps, err } = fakeDeps({
			loadBuilder: () => ({
				build: async () => {
					throw new Error('notarisation rejected');
				},
				MacPackager: vi.fn() as unknown as SigningBuilder['MacPackager']
			})
		});
		expect(await runSignCli(['--version', '0.2.1', '--app', APP], deps)).toBe(1);
		expect(err).toEqual(['sign:mac: notarisation rejected']);
	});
});

describe('loadBuilderFrom', () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'sign-mac-builder-'));
	});

	afterEach(() => removeTempDir(dir));

	it("loads the given directory's own electron-builder, not its parent's", () => {
		const signing = join(dir, 'signing');
		for (const [root, owner] of [
			[dir, 'project'],
			[signing, 'signing']
		]) {
			const pkg = join(root, 'node_modules', 'electron-builder');
			mkdirSync(pkg, { recursive: true });
			writeFileSync(join(pkg, 'index.js'), `module.exports = { owner: '${owner}' };\n`);
		}
		expect(loadBuilderFrom(signing)).toEqual({ owner: 'signing' });
	});
});

describe('as a process', () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'sign-mac-'));
	});

	afterEach(() => removeTempDir(dir));

	/** Runs the script with `env` alone: no variable of this process reaches it. */
	function spawnSign(args: string[], env: NodeJS.ProcessEnv = {}) {
		const proc = spawnSync(process.execPath, [SIGN_MAC, ...args], { encoding: 'utf8', env });
		return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr };
	}

	/** Every signing variable set to a placeholder, to get past the missing-variable check. */
	function placeholders(): NodeJS.ProcessEnv {
		const key = join(dir, 'placeholder.p8');
		writeFileSync(key, 'not a key');
		return {
			...Object.fromEntries(SIGNING_VARIABLES.map((name) => [name, 'placeholder'])),
			APPLE_API_KEY: key
		};
	}

	it('exits 1 without the signing variables, naming them', () => {
		const { status, stdout, stderr } = spawnSign(['--version', '0.2.1', '--app', APP]);
		expect(stderr).toContain(
			`sign:mac: signing needs ${SIGNING_VARIABLES.join(', ')}; nothing was built`
		);
		expect(stdout).toBe('');
		expect(status).toBe(1);
	});

	it('exits 1 on an unknown option', () => {
		const { status, stderr } = spawnSign(['--nope']);
		expect(stderr).toMatch(/^sign:mac: Unknown option '--nope'/m);
		expect(status).toBe(1);
	});

	// Both pass a version builderConfig refuses. It is checked after --app and before
	// build(), so whichever check fails, neither run can reach a signing call.
	it('exits 1 on an --app that does not exist', () => {
		const app = join(dir, 'Missing.app');
		const { status, stderr } = spawnSign(['--version', 'bad', '--app', app], placeholders());
		expect(stderr).toContain(`sign:mac: --app must be an existing .app directory, got '${app}'`);
		expect(status).toBe(1);
	}, 30_000);

	it('takes an existing .app directory, then exits 1 on a bad version', () => {
		const app = join(dir, 'Price Check.app');
		mkdirSync(app);
		const { status, stdout, stderr } = spawnSign(
			['--version', 'bad', '--app', app],
			placeholders()
		);
		expect(stderr).toMatch(/^sign:mac: version must be MAJOR\.MINOR\.PATCH .*, got 'bad'/m);
		expect(stdout).toBe('');
		expect(status).toBe(1);
	}, 30_000);

	it('runs nothing when imported', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			vi.resetModules();
			await import('./sign-mac.ts');
			expect(error).not.toHaveBeenCalled();
		} finally {
			error.mockRestore();
		}
	});
});

describe('signingPackagerFactory', () => {
	function fakePackager(signed: boolean) {
		const calls: string[] = [];
		class FakeMacPackager implements MacPackagerLike {
			constructor(readonly info: unknown) {}
			async sign(appPath: string) {
				calls.push(`sign ${appPath}`);
				return signed;
			}
			async packMacTargets(_o: string, _a: unknown, _t: unknown, prepackaged: string) {
				calls.push(`pack ${prepackaged}`);
				return undefined;
			}
		}
		return { FakeMacPackager, calls };
	}

	it('signs the prepackaged app before packing its targets', async () => {
		const { FakeMacPackager, calls } = fakePackager(true);
		const packager = signingPackagerFactory(FakeMacPackager)({ info: 1 }, { name: 'mac' });
		await packager.packMacTargets('out', 'universal', [], '/x/Price Check.app', {});
		expect(calls).toEqual(['sign /x/Price Check.app', 'pack /x/Price Check.app']);
	});

	it('never packs an app that sign() did not sign', async () => {
		const { FakeMacPackager, calls } = fakePackager(false);
		const packager = signingPackagerFactory(FakeMacPackager)({}, { name: 'mac' });
		await expect(
			packager.packMacTargets('out', 'universal', [], '/x/Price Check.app', {})
		).rejects.toThrow('signed nothing');
		expect(calls).toEqual(['sign /x/Price Check.app']);
	});

	it('refuses any platform but mac', () => {
		const { FakeMacPackager } = fakePackager(true);
		for (const name of ['windows', 'linux']) {
			expect(() => signingPackagerFactory(FakeMacPackager)({}, { name })).toThrow('macOS only');
		}
	});
});
