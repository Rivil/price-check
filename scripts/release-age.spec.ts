// Spec c-5: neither tree can move to a version published less than 7 days ago unless it
// is on that tree's written exception list. Two halves: pnpm's own wait, and the check of
// a pull request's lockfiles (scripts/release-age.ts, run by audit.yml).
//
// The first half runs the pinned pnpm on copies of the committed settings, because the setting's name and file are easy to get wrong and pnpm
// ignores a setting it doesn't know. The registry is a loopback server, and pnpm sees an
// empty home and user config, so a developer's own setting can't make this pass.
import { exec, execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import type { TreeName } from './audit-shipped.ts';
import {
	checkAges,
	CONCURRENCY,
	exceptions,
	lockedPackages,
	main,
	readTrees,
	type Options,
	type TreeFiles
} from './release-age.ts';
import { readWorkflow, steps } from './workflow-reader.ts';

/** pnpm takes about a second to start, several times that on a busy CI runner. */
const PNPM_TIMEOUT = 90_000;

const repoFile = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const read = (path: string) => readFileSync(repoFile(path), 'utf8');
const PINNED = (JSON.parse(read('package.json')) as { packageManager: string }).packageManager;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Each package has 1.0.0, 90 days old, and 1.1.0, this old. */
const AGE_OF_1_1_0: Record<string, number> = {
	'fresh-a': DAY,
	'fresh-b': DAY,
	'@scope/fresh': DAY,
	'just-under-a-week': 7 * DAY - HOUR,
	'just-over-a-week': 7 * DAY + HOUR,
	pnpm: DAY
};
/** The loopback registry's integrity for every version. */
const INTEGRITY = `sha512-${Buffer.alloc(64).toString('base64')}`;

const TREES = {
	root: {
		settings: 'pnpm-workspace.yaml',
		dir: '.',
		args: '',
		/** The settings file with these exception lines in place of its own list. */
		withExceptions: (text: string, entries: string[]) =>
			text.replace(
				/^minimumReleaseAgeExclude:.*\n(?: +.*\n)*/m,
				['minimumReleaseAgeExclude:', ...entries.map((e) => `  - ${e}`), ''].join('\n')
			)
	},
	signing: {
		settings: 'signing/.npmrc',
		dir: 'signing',
		args: '--dir signing --ignore-workspace',
		withExceptions: (text: string, entries: string[]) =>
			[
				...text.split('\n').filter((l) => !l.startsWith('minimum-release-age-exclude')),
				...entries.map((e) => `minimum-release-age-exclude[]=${e}`),
				''
			].join('\n')
	}
} as const;

/** Registry answers for the packages a test breaks on purpose. */
const answers: Record<string, (res: ServerResponse) => void> = {};
/** The names asked for, in order. */
const asked: string[] = [];

let work: string;
let server: Server;
let registry: string;
let pnpm: string;

beforeAll(async () => {
	work = mkdtempSync(join(tmpdir(), 'release-age-'));
	server = createServer((req, res) => {
		const name = decodeURIComponent((req.url ?? '/').slice(1));
		asked.push(name);
		if (Object.hasOwn(answers, name)) {
			answers[name](res);
			return;
		}
		if (!Object.hasOwn(AGE_OF_1_1_0, name)) {
			res.writeHead(404).end('{}');
			return;
		}
		const published = (age: number) => new Date(Date.now() - age).toISOString();
		const version = (v: string) => ({
			name,
			version: v,
			// Never downloaded: --lockfile-only reads metadata alone.
			dist: {
				tarball: `${registry}${name}/-/${v}.tgz`,
				integrity: INTEGRITY
			}
		});
		const time = { '1.0.0': published(90 * DAY), '1.1.0': published(AGE_OF_1_1_0[name]) };
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(
			JSON.stringify({
				name,
				'dist-tags': { latest: '1.1.0' },
				versions: { '1.0.0': version('1.0.0'), '1.1.0': version('1.1.0') },
				time: { created: time['1.0.0'], modified: time['1.1.0'], ...time }
			})
		);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	pnpm = await findPinnedPnpm();
}, PNPM_TIMEOUT);

afterAll(async () => {
	await new Promise((resolve) => server.close(resolve));
	await removeTempDir(work);
});

/** Only what a process needs to start, then an empty home and the loopback registry. */
function cleanEnv(home: string): NodeJS.ProcessEnv {
	const keep = /^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir)$/i;
	const emptyConfig = join(home, 'empty-npmrc');
	mkdirSync(home, { recursive: true });
	writeFileSync(emptyConfig, '');
	const xdg = ['CACHE', 'CONFIG', 'DATA', 'STATE'].map((k) => [`XDG_${k}_HOME`, join(home, k)]);
	return {
		...Object.fromEntries(Object.entries(process.env).filter(([k]) => keep.test(k))),
		...Object.fromEntries(xdg),
		HOME: home,
		USERPROFILE: home,
		APPDATA: join(home, 'AppData', 'Roaming'),
		LOCALAPPDATA: join(home, 'AppData', 'Local'),
		npm_config_userconfig: emptyConfig,
		npm_config_globalconfig: emptyConfig,
		npm_config_registry: registry,
		// Neither pnpm nor corepack may fetch another pnpm.
		npm_config_manage_package_manager_versions: 'false',
		COREPACK_ENABLE_NETWORK: '0',
		COREPACK_HOME: process.env.COREPACK_HOME ?? defaultCorepackHome()
	};
}

/** Where a `pnpm` that is corepack's shim finds the copy it already downloaded. */
function defaultCorepackHome(): string {
	const local = process.platform === 'win32' ? process.env.LOCALAPPDATA : undefined;
	const cache = process.env.XDG_CACHE_HOME ?? local ?? join(homedir(), '.cache');
	return join(cache, 'node', 'corepack');
}

type Run = { code: number; output: string };

function run(command: string, cwd: string, home: string): Promise<Run> {
	return new Promise((resolve) => {
		exec(command, { cwd, env: cleanEnv(home), timeout: PNPM_TIMEOUT }, (error, stdout, stderr) =>
			resolve({
				code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
				output: `${stdout}${stderr}`
			})
		);
	});
}

/** The pnpm running this suite (`pnpm test:unit`), else the one on PATH (`pnpm exec vitest`). */
async function findPinnedPnpm(): Promise<string> {
	const cwd = join(work, 'find');
	mkdirSync(cwd);
	writeFileSync(join(cwd, 'package.json'), JSON.stringify({ packageManager: PINNED }));
	const parent = process.env.npm_execpath;
	const candidates = [
		...(parent && /\.[cm]?js$/.test(parent) ? [`"${process.execPath}" "${parent}"`] : []),
		'pnpm'
	];
	const seen: string[] = [];
	for (const candidate of candidates) {
		const { output } = await run(`${candidate} --version`, cwd, join(work, 'find-home'));
		if (`pnpm@${output.trim()}` === PINNED.split('+')[0]) return candidate;
		seen.push(`${candidate}: ${output.trim()}`);
	}
	throw new Error(`no ${PINNED} to test with:\n${seen.join('\n')}`);
}

/**
 * Resolves `dependencies` in one tree of a fresh folder laid out like the repo, with the
 * committed settings; `settings` replaces that tree's own file, null leaves all of them out.
 */
async function resolveIn(
	tree: TreeName,
	dependencies: Record<string, string>,
	settings?: string | null
): Promise<Run & { versions: Record<string, string> }> {
	const { dir, args, settings: file } = TREES[tree];
	const repo = mkdtempSync(join(work, `${tree}-`));
	mkdirSync(join(repo, 'signing'));
	if (settings !== null) {
		for (const path of ['.npmrc', 'pnpm-workspace.yaml', 'signing/.npmrc'])
			copyFileSync(repoFile(path), join(repo, path));
		if (settings !== undefined) writeFileSync(join(repo, file), settings);
	}
	for (const at of ['.', 'signing'])
		writeFileSync(
			join(repo, at, 'package.json'),
			JSON.stringify({
				name: 'release-age-test',
				private: true,
				packageManager: PINNED,
				dependencies: at === dir ? dependencies : {}
			})
		);
	const result = await run(`${pnpm} install --lockfile-only ${args}`, repo, join(repo, 'home'));
	const versions: Record<string, string> = {};
	if (result.code === 0) {
		const lock = readFileSync(join(repo, dir, 'pnpm-lock.yaml'), 'utf8');
		for (const [, name, version] of lock.matchAll(/^ {2}'?(@?[^@'\s]+)@([\d.]+)'?:$/gm))
			versions[name] = version;
	}
	return { ...result, versions };
}

const TOO_YOUNG = 'ERR_PNPM_NO_MATURE_MATCHING_VERSION';

async function expectWaits(tree: TreeName) {
	const [range, exact] = await Promise.all([
		resolveIn(tree, {
			'fresh-a': '^1.0.0',
			'just-under-a-week': '^1.0.0',
			'just-over-a-week': '^1.0.0'
		}),
		resolveIn(tree, { 'fresh-a': '1.1.0' })
	]);
	expect(range.versions, range.output).toEqual({
		'fresh-a': '1.0.0',
		'just-under-a-week': '1.0.0',
		'just-over-a-week': '1.1.0'
	});
	expect(exact.code, exact.output).not.toBe(0);
	expect(exact.output).toContain(TOO_YOUNG);
}

describe('minimum release age', () => {
	it('root waits 7 days', () => expectWaits('root'), PNPM_TIMEOUT);

	it('signing waits 7 days', () => expectWaits('signing'), PNPM_TIMEOUT);

	it.each(['root', 'signing'] as const)(
		'exceptions only: %s',
		async (tree) => {
			const { settings, withExceptions } = TREES[tree];
			const scoped = tree === 'root' ? "'@scope/fresh@1.1.0'" : '@scope/fresh@1.1.0';
			const text = withExceptions(read(settings), [
				'fresh-a@1.1.0 # a reason',
				`${scoped} # a reason`
			]);
			expect(exceptions(tree, text).map((e) => e.spec)).toEqual([
				'fresh-a@1.1.0',
				'@scope/fresh@1.1.0'
			]);
			const [listed, unlisted] = await Promise.all([
				resolveIn(
					tree,
					{ 'fresh-a': '^1.0.0', '@scope/fresh': '1.1.0', 'fresh-b': '^1.0.0' },
					text
				),
				resolveIn(tree, { 'fresh-b': '1.1.0' }, text)
			]);
			expect(listed.versions, listed.output).toEqual({
				'fresh-a': '1.1.0',
				'@scope/fresh': '1.1.0',
				'fresh-b': '1.0.0'
			});
			expect(unlisted.code, unlisted.output).not.toBe(0);
			expect(unlisted.output).toContain(TOO_YOUNG);
		},
		PNPM_TIMEOUT
	);

	it.each(['root', 'signing'] as const)(
		'the test can fail: %s takes a day-old version with no settings',
		async (tree) => {
			const control = await resolveIn(tree, { 'fresh-a': '^1.0.0', 'fresh-b': '1.1.0' }, null);
			expect(control.versions, control.output).toEqual({ 'fresh-a': '1.1.0', 'fresh-b': '1.1.0' });
		},
		PNPM_TIMEOUT
	);
});

describe('exception lists', () => {
	it.each(['root', 'signing'] as const)('every exception says why: %s', (tree) => {
		const { settings, withExceptions } = TREES[tree];
		const committed = read(settings);
		const unexplained = (text: string) =>
			exceptions(tree, text)
				.filter((e) => e.reason === '')
				.map((e) => e.spec);
		expect(unexplained(committed)).toEqual([]);
		// The check itself: it sees an entry without a reason, or with an empty one.
		const entries = ['a@1.0.0 # needed', 'b@1.0.0', 'c@1.0.0 #'];
		expect(unexplained(withExceptions(committed, entries))).toEqual(['b@1.0.0', 'c@1.0.0']);
	});

	it.each([
		['root', 'minimumReleaseAgeExclude: [a@1.0.0]\n'],
		['root', 'minimumReleaseAgeExclude:\n  - a # every version\n'],
		['root', 'minimumReleaseAgeExclude:\n  - "*"\n'],
		['signing', 'minimum-release-age-exclude=a@1.0.0\n'],
		['signing', 'minimum-release-age-exclude[]=@scope/* # all of it\n'],
		['signing', "minimum-release-age-exclude[]='@a/b@1.0.0' # pnpm refuses quotes\n"],
		['signing', 'x-minimum-release-age-exclude[]=a@1.0.0 # another key\n'],
		['signing', 'minimum-release-age-exclude[]=x a@1.0.0 # text before\n'],
		['signing', 'minimum-release-age-exclude[]=a@1.0.0 x # text after\n'],
		['root', 'minimumReleaseAgeExclude:\n  - x a@1.0.0 # text before\n'],
		['root', 'minimumReleaseAgeExclude:\n  - a@1.0.0 x # text after\n'],
		['root', 'minimumReleaseAgeExclude:\n- a@1.0.0 # not indented\n'],
		['root', '"minimumReleaseAgeExclude":\n  - a@1.0.0 # quoted key\n'],
		['root', 'minimum-release-age-exclude:\n  - a@1.0.0 # other spelling\n'],
		['root', 'minimumReleaseAge:1 # no space\n'],
		['root', 'minimumReleaseAge: 1\rminimumReleaseAgeExclude:\n  - a@1.0.0 # x\n']
	] as const)('refuses an entry it cannot read: %s %j', (tree, text) => {
		expect(() => exceptions(tree, text)).toThrow();
	});

	const KEY = 'minimumReleaseAgeExclude:';
	it.each([
		[`${KEY} [x@1.0.0] # ${KEY}`, 'unreadable exception list: '],
		[`${KEY}\n  [left-pad] # - a@1.0.0 # r`, 'unreadable exception: ']
	])('refuses a list whose comment looks like the plain form: %j', (text, message) => {
		expect(() => exceptions('root', `${text}\n`)).toThrow(message + text.split('\n').at(-1));
	});

	it.each(['root', 'signing'] as const)('reads every version and spacing: %s', (tree) => {
		const text = TREES[tree].withExceptions(read(TREES[tree].settings), [
			'a@10.0.0 # x',
			'a@0.10.0 # x',
			'a@0.0.10-rc.1 # x',
			'  b@1.0.0  # two spaces  ',
			'c@1.0.0 #word'
		]);
		const expected = [
			{ spec: 'a@10.0.0', reason: 'x' },
			{ spec: 'a@0.10.0', reason: 'x' },
			{ spec: 'a@0.0.10-rc.1', reason: 'x' },
			{ spec: 'b@1.0.0', reason: 'two spaces' },
			{ spec: 'c@1.0.0', reason: 'word' }
		];
		expect(exceptions(tree, text)).toEqual(expected);
		expect(exceptions(tree, text.replaceAll('\n', '\r\n'))).toEqual(expected);
	});
});

/** A lockfile as pnpm writes it, with these `packages:` entries. */
function lockfile(specs: string[], resolution = `{integrity: ${INTEGRITY}}`): string {
	const key = (spec: string) => (spec.startsWith('@') ? `'${spec}'` : spec);
	return [
		"lockfileVersion: '9.0'",
		'',
		'overrides:',
		'  minimatch@9: ^11.0.8',
		'  cross-spawn@7: 7.1.1',
		'',
		'packages:',
		'',
		...specs.flatMap((spec) => [
			`  ${key(spec)}:`,
			`    resolution: ${resolution}`,
			"    engines: {node: '>=18'}",
			'    peerDependencies:',
			'      fresh-a: 1.1.0',
			''
		]),
		'snapshots:',
		'',
		...specs.flatMap((spec) => [`  ${key(spec)}: {}`, ''])
	].join('\n');
}

const OLD = 'just-over-a-week@1.0.0';

const manifest = (packageManager: unknown, more: object = {}) =>
	JSON.stringify({ name: 'release-age-test', packageManager, ...more });

/** Checks a pull request that adds these to a base with only OLD. */
async function check(
	adds: Partial<Record<TreeName, string[]>>,
	change: Partial<Record<TreeName, Partial<TreeFiles>>> = {},
	options: Options = {}
): Promise<{ code: number; output: string }> {
	const lines: string[] = [];
	const trees = (['root', 'signing'] as const).map((tree) => ({
		tree,
		base: lockfile([OLD]),
		head: lockfile([OLD, ...(adds[tree] ?? [])]),
		settings: TREES[tree].withExceptions(read(TREES[tree].settings), []),
		npmrc: '',
		baseManifest: manifest('pnpm@1.0.0'),
		manifest: manifest('pnpm@1.0.0'),
		...change[tree]
	}));
	const code = await checkAges(trees, (line) => lines.push(line), { registry, ...options });
	return { code, output: lines.join('\n') };
}

const ONE_VERSION = { '1.0.0': { dist: { integrity: INTEGRITY } } };

const json = (body: unknown) => (res: ServerResponse) => {
	res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

describe('added versions', () => {
	it('refuses 6 days 23 hours, takes 7 days 1 hour', async () => {
		const young = await check({ root: ['just-under-a-week@1.1.0'] });
		expect(young.output).toMatch(/FAIL root: just-under-a-week@1\.1\.0: published .* under 7 days/);
		expect(young.code).toBe(1);
		const old = await check({ root: ['just-over-a-week@1.1.0'] });
		expect(old.output).toBe(
			'release-age: looked up just-over-a-week\n' +
				'release-age: 1 added, 1 packages looked up, none too young'
		);
		expect(old.code).toBe(0);
	});

	it('looks up nothing when no version is added, however young the ones already there', async () => {
		const same = lockfile(['fresh-a@1.1.0']);
		const { code, output } = await check({}, { root: { base: same, head: same } });
		expect(output).toBe('release-age: 0 added, 0 packages looked up, none too young');
		expect(code).toBe(0);
	});

	it('names every package it looked up, and asks once for each', async () => {
		asked.length = 0;
		const { output } = await check({
			root: ['just-over-a-week@1.1.0', 'fresh-a@1.0.0', 'fresh-a@1.1.0'],
			signing: ['fresh-a@1.1.0', '@scope/fresh@1.0.0']
		});
		expect(output.split('\n')).toContain(
			'release-age: looked up @scope/fresh, fresh-a, just-over-a-week'
		);
		expect(asked.sort()).toEqual(['@scope/fresh', 'fresh-a', 'just-over-a-week']);
	});

	it('takes versions with longer numbers or a suffix', async () => {
		const list = ['10.0.0', '0.10.0', '0.0.10', '1.0.0-rc.1'];
		answers.numbers = json({
			name: 'numbers',
			versions: Object.fromEntries(list.map((v) => [v, { dist: { integrity: INTEGRITY } }])),
			time: Object.fromEntries(list.map((v) => [v, '2020-01-01T00:00:00Z']))
		});
		const { code, output } = await check({ root: list.map((v) => `numbers@${v}`) });
		expect(output).toContain('4 added, 1 packages looked up, none too young');
		expect(code).toBe(0);
	});

	it('sees a young version added only to the signing tree', async () => {
		const { code, output } = await check({ signing: ['fresh-a@1.1.0'] });
		expect(output).toContain('FAIL signing: fresh-a@1.1.0');
		expect(output).not.toContain('root:');
		expect(code).toBe(1);
	});

	it('checks every version of a tree whose lockfile is new', async () => {
		const { code, output } = await check(
			{ signing: ['fresh-a@1.1.0'] },
			{ signing: { base: null } }
		);
		expect(output).toContain('2 added');
		expect(output).toContain('FAIL signing: fresh-a@1.1.0');
		expect(code).toBe(1);
	});

	it.each(['root', 'signing'] as const)(
		'an exception excuses the version it names, in its own tree: %s',
		async (tree) => {
			const { settings, withExceptions } = TREES[tree];
			const scoped = tree === 'root' ? "'@scope/fresh@1.1.0'" : '@scope/fresh@1.1.0';
			const list = (...entries: string[]) => ({
				[tree]: { settings: withExceptions(read(settings), entries) }
			});
			const adds = ['fresh-a@1.1.0', '@scope/fresh@1.1.0'];
			const both = list('fresh-a@1.1.0 # a reason', `${scoped} # a reason`);

			const listed = await check({ [tree]: adds }, both);
			expect(listed.output).toContain(`note ${tree}: fresh-a@1.1.0: excepted, a reason`);
			expect(listed.code, listed.output).toBe(0);

			const otherVersion = await check(
				{ [tree]: adds },
				list('fresh-a@1.0.0 # x', `${scoped} # x`)
			);
			expect(otherVersion.output).toContain(`FAIL ${tree}: fresh-a@1.1.0`);
			expect(otherVersion.code).toBe(1);

			const noReason = await check({ [tree]: adds }, list('fresh-a@1.1.0', `${scoped} # x`));
			expect(noReason.output).toContain(`FAIL ${tree}: fresh-a@1.1.0`);
			expect(noReason.code).toBe(1);

			const other = tree === 'root' ? 'signing' : 'root';
			expect((await check({ [other]: adds }, both)).code).toBe(1);
		}
	);

	it('reads scoped names and peer suffixes', async () => {
		const specs = [
			'@scope/fresh@1.1.0(fresh-b@2.0.0)',
			'fresh-a@1.1.0(@x/y@1.0.0(z@2.0.0))(w@3.0.0)',
			'fresh-b@1.0.0-rc.1+build'
		];
		expect([...lockedPackages(lockfile(specs)).keys()]).toEqual([
			'@scope/fresh@1.1.0',
			'fresh-a@1.1.0',
			'fresh-b@1.0.0-rc.1+build'
		]);
		const { output } = await check({ root: specs.slice(0, 2) });
		expect(output).toContain('FAIL root: @scope/fresh@1.1.0: published');
		expect(output).toContain('FAIL root: fresh-a@1.1.0: published');
	});

	it('reads the packages section alone, not overrides', () => {
		expect([...lockedPackages(lockfile([OLD])).keys()]).toEqual([OLD]);
		for (const path of ['pnpm-lock.yaml', 'signing/pnpm-lock.yaml']) {
			const text = read(path);
			expect(text).toContain('  minimatch@9: ^11.0.8');
			const locked = lockedPackages(text);
			expect(locked.has('electron-builder@26.18.0')).toBe(true);
			expect([...locked.values()].filter((l) => !/^\d+\.\d+\.\d+/.test(l.version))).toEqual([]);
		}
	});

	it('looks up a limited number at a time', async () => {
		let open = 0;
		let most = 0;
		const names = Array.from({ length: 3 * CONCURRENCY }, (_, i) => `many-${i}`);
		for (const name of names)
			answers[name] = (res) => {
				most = Math.max(most, ++open);
				setTimeout(() => {
					open--;
					json({ name, versions: ONE_VERSION, time: { '1.0.0': '2020-01-01T00:00:00Z' } })(res);
				}, 20);
			};
		const { code, output } = await check({ root: names.map((name) => `${name}@1.0.0`) });
		expect(code, output).toBe(0);
		expect(most).toBeGreaterThan(1);
		expect(most).toBeLessThanOrEqual(CONCURRENCY);
	});
});

describe('fails closed', () => {
	const time = { '1.0.0': '2020-01-01T00:00:00Z' };
	const versions = ONE_VERSION;
	const name = 'broken';

	it('the control answer passes', async () => {
		answers[name] = json({ name, versions, time });
		expect((await check({ root: ['broken@1.0.0'] })).code).toBe(0);
	});

	it.each<[string, (res: ServerResponse) => void, string]>([
		['a server error', (res) => res.writeHead(500).end('{}'), 'answered 500'],
		['an unknown package', (res) => res.writeHead(404).end('{}'), 'answered 404'],
		[
			'a redirect',
			(res) => res.writeHead(302, { location: '/fresh-a' }).end(),
			'(unexpected redirect)'
		],
		['a dropped connection', (res) => res.destroy(), 'fetch failed (UND_ERR_SOCKET)'],
		['no answer in time', () => {}, 'timeout'],
		['not JSON', (res) => res.end('<html>'), 'broken@1.0.0: '],
		['null', json(null), 'unreadable registry answer'],
		['another package', json({ name: 'other', versions, time }), 'unreadable registry answer'],
		['no dates at all', json({ name, versions }), 'unreadable registry answer'],
		['a missing date', json({ name, versions, time: {} }), 'no publish date'],
		['a date that is not one', json({ name, versions, time: { '1.0.0': 'x' } }), 'no publish date'],
		['a numeric date', json({ name, versions, time: { '1.0.0': 0 } }), 'no publish date'],
		['a date to come', json({ name, versions, time: { '1.0.0': '2999-01-01' } }), 'under 7 days'],
		['a pulled version', json({ name, versions: {}, time }), 'not on the registry'],
		[
			'no integrity',
			json({ name, versions: { '1.0.0': { dist: { shasum: 'aa' } } }, time }),
			'no integrity on the registry'
		],
		['no dist', json({ name, versions: { '1.0.0': {} }, time }), 'no integrity on the registry'],
		[
			'a version that is not an object',
			json({ name, versions: { '1.0.0': null }, time }),
			'no integrity on the registry'
		]
	])('registry: %s', async (_, answer, message) => {
		answers[name] = answer;
		const { code, output } = await check({ root: ['broken@1.0.0'] }, {}, { timeout: 500 });
		expect(output).toContain('FAIL root: broken@1.0.0: ');
		expect(output).toContain(message);
		expect(code).toBe(1);
	});

	const good = lockfile([OLD]);
	it.each([
		['empty', ''],
		['not a lockfile', '<html>'],
		['no packages section', good.replace('packages:', 'parcels:')],
		['cut off', good.slice(0, good.indexOf('snapshots:'))],
		['two packages sections', `${good}\npackages:\n`],
		['a second document', `${good}\n---\n${good}`],
		['a quoted section name', good.replace('packages:', '"packages":')],
		['an inline section', good.replace('packages:', 'packages: {}')],
		['a key it cannot read', good.replace(`  ${OLD}:`, `  ? ${OLD}`)],
		[
			'an inline entry',
			good.replace(
				'snapshots:',
				'  fresh-a@1.1.0: {resolution: {integrity: sha512-AAAA==}}\n\nsnapshots:'
			)
		],
		['an odd indent', good.replace(`  ${OLD}:`, `   ${OLD}:`)],
		[
			'a snapshot with its own resolution and no package',
			`${good}  fresh-a@1.1.0:\n    resolution: {integrity: sha512-AAAA==}\n`
		],
		['a snapshot of another version', `${good}  just-over-a-week@1.1.0(x@1.0.0): {}\n`],
		['an inline snapshot', `${good}  ${OLD}(x@1.0.0): {resolution: {integrity: sha512-AAAA==}}\n`],
		['no resolution', good.replace(/^ {4}resolution.*\n/m, '')],
		[
			'a resolution one level too deep',
			good
				.replace(/^ {4}resolution.*\n/m, '')
				.replace('      fresh-a: 1.1.0', `      resolution: {integrity: ${INTEGRITY}}`)
		],
		['indented by 4', good.replace(/^ +/gm, '$&$&')],
		['an inline snapshots section', good.replace('snapshots:', 'snapshots: {}')],
		[
			'a lone carriage return',
			good.replace('fresh-a: 1.1.0', 'fresh-a: 1.1.0\r  fresh-b@1.0.0:\r    resolution: {}')
		],
		[
			'a resolution in the text of another field',
			good.replace('    resolution: ', '    deprecated: x    resolution: ')
		],
		[
			'two entries for one version',
			good.replace(
				'snapshots:',
				`  ${OLD}(x@1.0.0):\n    resolution: {integrity: ${INTEGRITY}}\n\nsnapshots:`
			)
		]
	])('lockfile: %s', async (_, text) => {
		expect(text).not.toBe(good);
		for (const change of [{ head: text }, { base: text }]) {
			const { code, output } = await check({}, { signing: change });
			expect(output).toContain('FAIL signing: ');
			expect(code).toBe(1);
		}
	});

	it.each([
		['before the first section', `oops\n${good}`],
		['after the last', `${good}\noops\n`],
		['starting like a section', good.replace('overrides:', 'over rides:')],
		['ending like a section', good.replace('overrides:', '-overrides:')],
		['a field with no package', good.replace('packages:\n', 'packages:\n    cpu: [x64]\n')],
		['a field with no snapshot', good.replace('snapshots:\n', 'snapshots:\n    optional: true\n')]
	])('lockfile: a line that is no section, %s', (_, text) => {
		expect(() => lockedPackages(text)).toThrow('unreadable lockfile line: ');
	});

	describe('unknown field', () => {
		const field = (line: string) => good.replace("    engines: {node: '>=18'}", line);
		it.each([
			'    version: 1.0.1',
			'    "version": 1.0.1',
			'    ? version',
			'    version : 1.0.1',
			'    name: fresh-a',
			'    <<: {version: 1.0.1}',
			'    dependencies:',
			'    engines:',
			'    engines-x: {}',
			'    peerDependencies: {}',
			'    \tversion: 1.0.1',
			'    version: 9.9.9 #    hasBin: true'
		])('in packages: %j', (line) => {
			expect(() => lockedPackages(field(line))).toThrow(
				`unknown field in packages, ${OLD}: ${line.trim()}`
			);
		});

		it.each([
			'    version: 1.0.1',
			'    resolution: {}',
			'    optional: false',
			'    dependencies: {}',
			'      a: 1',
			'    version: 9.9.9 #    optional: true'
		])('in snapshots: %j', (line) => {
			const text = good.replace(`  ${OLD}: {}`, `  ${OLD}:\n${line}`);
			expect(() => lockedPackages(text)).toThrow(
				`unknown field in snapshots, ${OLD}: ${line.trim()}`
			);
		});

		it('fails the check, and names the line', async () => {
			const { code, output } = await check({}, { root: { head: field('    version: 1.0.1') } });
			expect(output).toContain(`FAIL root: unknown field in packages, ${OLD}: version: 1.0.1`);
			expect(code).toBe(1);
		});

		it('takes every field pnpm writes', () => {
			const fields = [
				"    engines: {node: '>=18'}",
				'    cpu: [x64]',
				'    os: [linux]',
				'    libc: [glibc]',
				'    deprecated: |-',
				'      two',
				'      lines',
				'    hasBin: true',
				'    bundledDependencies:',
				'      - fresh-b',
				'    peerDependenciesMeta:',
				'      fresh-a:',
				'        optional: true'
			];
			const snapshot = [
				`  ${OLD}:`,
				'    dependencies:',
				'      fresh-a: 1.1.0',
				'    optionalDependencies:',
				'      fresh-b: 1.0.0',
				'    transitivePeerDependencies:',
				'      - fresh-a',
				'    optional: true'
			];
			const text = field(fields.join('\n')).replace(`  ${OLD}: {}`, snapshot.join('\n'));
			expect([...lockedPackages(text).keys()]).toEqual([OLD]);
			expect([...lockedPackages(field('    bundledDependencies: true')).keys()]).toEqual([OLD]);
		});
	});

	describe('integrity must match', () => {
		const swapped = '{integrity: sha512-AAAA==}';

		it('in an added version', async () => {
			const head = lockfile([OLD]).replace(
				'snapshots:',
				`  fresh-b@1.0.0:\n    resolution: ${swapped}\n\nsnapshots:`
			);
			const { code, output } = await check({}, { signing: { head } });
			expect(output).toContain("FAIL signing: fresh-b@1.0.0: the integrity is not the registry's");
			expect(code).toBe(1);
		});

		it('in a version the base already had', async () => {
			const { code, output } = await check({}, { root: { head: lockfile([OLD], swapped) } });
			expect(output).toContain(`FAIL root: ${OLD}: the integrity is not the registry's`);
			expect(code).toBe(1);
		});

		it('in an excepted version', async () => {
			const settings = TREES.root.withExceptions(read(TREES.root.settings), [
				'fresh-a@1.1.0 # a reason'
			]);
			const head = lockfile(['fresh-a@1.1.0'], swapped);
			const { code, output } = await check({}, { root: { head, settings } });
			expect(output).toContain("FAIL root: fresh-a@1.1.0: the integrity is not the registry's");
			expect(output).toContain('1 refused');
			expect(code).toBe(1);
		});
	});

	describe('pinned outside the lockfile', () => {
		const YOUNG = manifest('pnpm@1.1.0');
		/** INTEGRITY as packageManager writes it. */
		const HASH = `sha512.${'0'.repeat(128)}`;

		describe.each(['root', 'signing'] as const)('%s', (tree) => {
			it('a young pnpm, unless excepted', async () => {
				for (const baseManifest of [manifest('pnpm@1.0.0'), manifest(undefined), null]) {
					const { code, output } = await check({}, { [tree]: { baseManifest, manifest: YOUNG } });
					expect(output).toContain(`FAIL ${tree}: pnpm@1.1.0: published`);
					expect(output).toContain('release-age: 1 added, 1 packages looked up');
					expect(code).toBe(1);
				}
				const { settings: file, withExceptions } = TREES[tree];
				const settings = withExceptions(read(file), ['pnpm@1.1.0 # a reason']);
				const excepted = await check({}, { [tree]: { manifest: YOUNG, settings } });
				expect(excepted.output).toContain(`note ${tree}: pnpm@1.1.0: excepted, a reason`);
				expect(excepted.code).toBe(0);
			});

			it('takes an old pnpm, with its hash or without, and one the base has', async () => {
				const older = { baseManifest: YOUNG, manifest: manifest(`pnpm@1.0.0+${HASH}`) };
				const changed = await check({}, { [tree]: older });
				expect(changed.output).toContain('looked up pnpm\n');
				expect(changed.code).toBe(0);
				const plain = { baseManifest: null, manifest: manifest('pnpm@1.0.0') };
				expect((await check({}, { [tree]: plain })).code).toBe(0);
				const same = manifest('pnpm@1.1.0+sha224.0a1b');
				const unchanged = await check({}, { [tree]: { baseManifest: same, manifest: same } });
				expect(unchanged.output).toContain('0 added');
				expect(unchanged.code).toBe(0);
			});

			it.each(['sha512.0a1b', 'sha224.0a1b'])(
				'another hash for the same pnpm: %s',
				async (hash) => {
					const text = manifest(`pnpm@1.0.0+${hash}`);
					for (const base of ['pnpm@1.0.0', `pnpm@1.0.0+${HASH}`]) {
						const change = { baseManifest: manifest(base), manifest: text };
						const { code, output } = await check({}, { [tree]: change });
						expect(output).toContain(
							`FAIL ${tree}: pnpm@1.0.0: the integrity is not the registry's`
						);
						expect(code).toBe(1);
					}
				}
			);

			it('configDependencies in .npmrc', async () => {
				for (const key of [
					'config-dependencies[]',
					'  config-dependencies[]',
					'configDependencies'
				]) {
					const npmrc = `engine-strict=true\n${key}=a@1.0.0\n`;
					const { code, output } = await check({}, { [tree]: { npmrc } });
					expect(output).toContain(`FAIL ${tree}: configDependencies is not allowed: ${key}`);
					expect(code).toBe(1);
				}
			});

			it.each<[string, string, string]>([
				['no packageManager', manifest(undefined), 'packageManager is not'],
				['not text', manifest(['pnpm@1.0.0']), 'packageManager is not'],
				['a range', manifest('pnpm@^1.0.0'), 'packageManager is not'],
				['an address', manifest('pnpm@https://example.com/p.tgz'), 'packageManager is not'],
				['another tool', manifest('xpnpm@1.0.0'), 'packageManager is not'],
				['text after it', manifest('pnpm@1.0.0 x'), 'packageManager is not'],
				['text after the hash', manifest('pnpm@1.0.0+sha512.0a x'), 'packageManager is not'],
				[
					'devEngines',
					manifest('pnpm@1.0.0', { devEngines: { packageManager: { name: 'pnpm' } } }),
					'devEngines.packageManager is not allowed'
				],
				[
					'configDependencies',
					manifest('pnpm@1.0.0', { pnpm: { configDependencies: {} } }),
					'configDependencies is not allowed'
				],
				['not an object', '[]', 'unreadable package.json'],
				['not JSON', '{', 'JSON']
			])('package.json: %s', async (_, text, message) => {
				const { code, output } = await check({}, { [tree]: { manifest: text } });
				expect(output).toContain(`FAIL ${tree}: `);
				expect(output).toContain(message);
				expect(code).toBe(1);
			});

			it('takes other pnpm settings and engines in package.json', async () => {
				const more = { pnpm: { overrides: {} }, devEngines: { runtime: { name: 'node' } } };
				const text = manifest('pnpm@1.0.0', more);
				expect((await check({}, { [tree]: { manifest: text } })).code).toBe(0);
			});

			it('reads pnpm versions with longer numbers', async () => {
				const list = ['10.0.0', '0.10.0', '0.0.10-rc.1'];
				for (const version of list) {
					const text = manifest(`pnpm@${version}+sha512.0a`);
					const same = { baseManifest: text, manifest: text };
					const { code, output } = await check({}, { [tree]: same });
					expect(code, output).toBe(0);
				}
			});
		});

		const entry = "  a: '1.0.0+sha512-AAAA=='\n";
		it.each([
			`configDependencies:\n${entry}`,
			`"configDependencies":\n${entry}`,
			`'configDependencies':\n${entry}`,
			`"config\\u0044ependencies":\n${entry}`,
			`? configDependencies\n:\n${entry}`,
			`? "config\\u0044ependencies"\n:\n${entry}`,
			`configDependencies : {a: 1.0.0}\n`,
			`"config\\u0044ependencies" : {a: 1.0.0}\n`,
			`!!str "config\\u0044ependencies": {a: 1.0.0}\n`,
			`&x "config\\u0044ependencies": {a: 1.0.0}\n`,
			`{"config\\u0044ependencies": {a: 1.0.0}}\n`,
			`  "config\\u0044ependencies": {a: 1.0.0}\n`,
			`\uFEFF"config\\u0044ependencies": {a: 1.0.0}\n`,
			`a: 1\r"config\\u0044ependencies": {a: 1.0.0}\n`,
			`<<: {"config\\u0044ependencies": {a: 1.0.0}}\n`,
			`a: 1\n---\n"config\\u0044ependencies": {a: 1.0.0}\n`
		])('configDependencies in pnpm-workspace.yaml: %j', async (settings) => {
			const { code, output } = await check({}, { root: { settings } });
			expect(output).toContain('FAIL root: ');
			expect(code).toBe(1);
		});

		it('configDependencies in the signing settings', async () => {
			const { code, output } = await check(
				{},
				{ signing: { settings: 'config-dependencies[]=a@1.0.0\n' } }
			);
			expect(output).toContain('FAIL signing: configDependencies is not allowed');
			expect(code).toBe(1);
		});

		it('takes a comment about it', async () => {
			expect(exceptions('root', 'a: 1\n# configDependencies\n')).toEqual([]);
			const npmrc = '# config-dependencies\n  ; config-dependencies\n';
			expect((await check({}, { root: { npmrc }, signing: { npmrc } })).code).toBe(0);
		});
	});

	it('a package from anywhere but the registry', async () => {
		const git = await check({ root: ['a@https://codeload.example.com/a/tar.gz/abc'] });
		expect(git.output).toContain('not a plain registry package');
		expect(git.code).toBe(1);
		const named = await check({ root: ['fresh-a@latest'] });
		expect(named.output).toContain('fresh-a@latest: not a plain registry package');
		// The same name@version, now fetched from another address.
		const tarball = '{integrity: sha512-AAAA==, tarball: https://example.com/a.tgz}';
		const moved = await check({}, { root: { head: lockfile([OLD], tarball) } });
		expect(moved.output).toContain('not a plain registry package');
		expect(moved.code).toBe(1);
		// The registry's integrity, but only in a comment after another address.
		const commented = `{tarball: https://example.com/a.tgz} # {integrity: ${INTEGRITY}}`;
		const hidden = await check({}, { root: { head: lockfile([OLD], commented) } });
		expect(hidden.output).toContain(`FAIL root: ${OLD}: not a plain registry package`);
		expect(hidden.code).toBe(1);
	});

	it('an exception list it cannot read', async () => {
		const { code, output } = await check(
			{},
			{ root: { settings: 'minimumReleaseAgeExclude:\n  - "*"\n' } }
		);
		expect(output).toContain('FAIL root: not "name@version # reason"');
		expect(code).toBe(1);
	});
});

/** An empty git repo, away from the caller's GIT_*, which in a git hook point at the real one. */
function gitRepo() {
	const repo = mkdtempSync(join(work, 'git-'));
	const env = {
		...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))),
		GIT_CONFIG_GLOBAL: join(repo, 'no-config'),
		GIT_CONFIG_NOSYSTEM: '1'
	};
	const git = (...args: string[]) =>
		execFileSync(
			'git',
			['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args],
			{ cwd: repo, env, encoding: 'utf8' }
		).trim();
	const put = (path: string, text: string) => {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), text);
	};
	git('init', '-q');
	return { repo, env, git, put };
}

describe('reading the base commit', () => {
	it("takes both trees' files from the commit, null where it has none, and today's", () => {
		const { repo, git, put } = gitRepo();
		// Longer than Node's own 1 MiB limit on a child's output.
		const long = 'root before\n'.repeat(100_000);
		put('pnpm-lock.yaml', long);
		git('add', '.');
		git('commit', '-qm', 'one');
		put('signing/pnpm-lock.yaml', 'signing before');
		put('package.json', 'root manifest before');
		put('signing/package.json', 'signing manifest before');
		git('add', '.');
		git('commit', '-qm', 'two');
		put('pnpm-lock.yaml', 'root now');
		put('signing/pnpm-lock.yaml', 'signing now');
		put('pnpm-workspace.yaml', 'root settings');
		put('signing/.npmrc', 'signing settings');
		put('.npmrc', 'root npmrc');
		put('package.json', 'root manifest');
		put('signing/package.json', 'signing manifest');

		const root = {
			tree: 'root',
			base: long,
			head: 'root now',
			settings: 'root settings',
			npmrc: 'root npmrc',
			baseManifest: 'root manifest before',
			manifest: 'root manifest'
		};
		const signing = {
			tree: 'signing',
			base: 'signing before',
			head: 'signing now',
			settings: 'signing settings',
			npmrc: 'signing settings',
			baseManifest: 'signing manifest before',
			manifest: 'signing manifest'
		};
		expect(readTrees('HEAD', repo)).toEqual([root, signing]);
		expect(readTrees('HEAD^1', repo)).toEqual([
			{ ...root, baseManifest: null },
			{ ...signing, base: null, baseManifest: null }
		]);
		expect(() => readTrees('HEAD^2', repo)).toThrow();
		rmSync(join(repo, '.npmrc'));
		expect(readTrees('HEAD', repo)).toEqual([{ ...root, npmrc: '' }, signing]);
		// As in a git hook, where these point at another repo.
		vi.stubEnv('GIT_DIR', join(repo, 'elsewhere'));
		try {
			expect(readTrees('HEAD', repo)).toEqual([{ ...root, npmrc: '' }, signing]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('reads this repo by default', () => {
		expect(readTrees('HEAD').map((t) => t.head)).toEqual([
			read('pnpm-lock.yaml'),
			read('signing/pnpm-lock.yaml')
		]);
	});
});

describe('the command', () => {
	const FILES = ['', 'signing/'].flatMap((dir) => [`${dir}pnpm-lock.yaml`, `${dir}package.json`]);

	/** A repo with a copy of the script and today's files, all committed. */
	function repoWithScript() {
		const fixture = gitRepo();
		for (const path of [
			...FILES,
			'pnpm-workspace.yaml',
			'.npmrc',
			'signing/.npmrc',
			'scripts/release-age.ts'
		])
			fixture.put(path, read(path));
		fixture.git('add', '.');
		fixture.git('commit', '-qm', 'one');
		const node = (...args: string[]) => {
			const { repo: cwd, env } = fixture;
			const { status, stdout, stderr } = spawnSync(process.execPath, args, {
				cwd,
				env,
				encoding: 'utf8'
			});
			return { status, stdout, stderr };
		};
		return { ...fixture, node };
	}

	const NOTHING = 'release-age: 0 added, 0 packages looked up, none too young';

	it("the command succeeds on today's files with nothing added", () => {
		const { node } = repoWithScript();
		const { status, stdout, stderr } = node('scripts/release-age.ts', 'HEAD');
		expect(stdout, stderr).toBe(`${NOTHING}\n`);
		expect(status).toBe(0);
	});

	// None of these gets to a lookup, so they never reach the real registry.
	it('fails without a base, or with one git does not know', () => {
		const { node } = repoWithScript();
		const none = node('scripts/release-age.ts');
		expect(none.stdout).toBe('usage: node scripts/release-age.ts <base commit>\n');
		expect(none.status).toBe(1);
		const unknown = node('scripts/release-age.ts', 'no-such-commit');
		expect(unknown.stdout).toBe('');
		expect(unknown.status).toBe(1);
	});

	it('does nothing when imported', () => {
		const { node } = repoWithScript();
		const { status, stdout, stderr } = node(
			'--input-type=module',
			'-e',
			"await import('./scripts/release-age.ts')"
		);
		expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: '', stderr: '' });
	});

	it('main gives the exit code and the output', async () => {
		const { repo } = repoWithScript();
		const lines: string[] = [];
		const log = (line: string) => lines.push(line);
		expect(await main(['HEAD'], log, repo)).toBe(0);
		expect(await main([], log, repo)).toBe(1);
		expect(lines).toEqual([NOTHING, 'usage: node scripts/release-age.ts <base commit>']);
	});

	describe('with a stand-in for fetch', () => {
		afterEach(() => vi.unstubAllGlobals());

		it('asks the npm registry', async () => {
			const urls: string[] = [];
			vi.stubGlobal('fetch', (url: URL) => {
				urls.push(url.href);
				return Promise.resolve(new Response('{}', { status: 404 }));
			});
			const { code } = await check({ root: ['@scope/fresh@1.0.0'] }, {}, { registry: undefined });
			expect(urls).toEqual(['https://registry.npmjs.org/@scope%2Ffresh']);
			expect(code).toBe(1);
		});
	});
});

describe('audit.yml', () => {
	const workflow = readWorkflow(read('.github/workflows/audit.yml'), 'audit.yml');
	const list = steps(workflow.job('audit'));

	it('checks lockfile changes on pull requests, and only there', () => {
		expect(workflow.triggers().pull_request.paths).toEqual(
			expect.arrayContaining([
				'pnpm-lock.yaml',
				'signing/**',
				'scripts/release-age.ts',
				'.github/workflows/audit.yml'
			])
		);
		const [step, ...more] = list.filter((s) => s.run.join('\n').includes('release-age'));
		expect(more).toEqual([]);
		expect(step.run).toEqual(["node scripts/release-age.ts 'HEAD^1'"]);
		// Also after a failed audit; never on a schedule or by hand, which have no base.
		expect(step.get('if')).toBe("${{ !cancelled() && github.event_name == 'pull_request' }}");
		expect(step.get('continue-on-error')).toBeUndefined();
	});

	it("checks out the pull request's merge commit with its base, HEAD^1", () => {
		const [checkout] = list.filter((s) => s.get('uses')?.startsWith('actions/checkout@'));
		expect(checkout.get('fetch-depth')).toBe('2');
		// Any other ref would make HEAD^1 something else than the base.
		expect(checkout.get('ref')).toBeUndefined();
	});

	it('installs nothing', () => {
		const script = list.flatMap((s) => s.run).join('\n');
		expect(script).not.toMatch(/\b(install|i|ci|add|dlx|exec|npx|npm)\b/);
		expect(list.map((s) => s.get('run_install'))).not.toContain('true');
	});
});
