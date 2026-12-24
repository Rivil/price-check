// Spec c-5: neither tree can move to a version published less than 7 days ago unless it
// is on that tree's written exception list. Two halves: pnpm's own wait, and the check of
// a pull request's lockfiles (scripts/release-age.ts, run by audit.yml).
//
// The first half runs the pinned pnpm on copies of the committed settings, because the setting's name and file are easy to get wrong and pnpm
// ignores a setting it doesn't know. The registry is a loopback server, and pnpm sees an
// empty home and user config, so a developer's own setting can't make this pass.
import { exec, execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import type { TreeName } from './audit-shipped.ts';
import {
	checkAges,
	CONCURRENCY,
	exceptions,
	lockedPackages,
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
	'just-over-a-week': 7 * DAY + HOUR
};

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

let work: string;
let server: Server;
let registry: string;
let pnpm: string;

beforeAll(async () => {
	work = mkdtempSync(join(tmpdir(), 'release-age-'));
	server = createServer((req, res) => {
		const name = decodeURIComponent((req.url ?? '/').slice(1));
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
				integrity: `sha512-${Buffer.alloc(64).toString('base64')}`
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
		['signing', "minimum-release-age-exclude[]='@a/b@1.0.0' # pnpm refuses quotes\n"]
	] as const)('refuses an entry it cannot read: %s %j', (tree, text) => {
		expect(() => exceptions(tree, text)).toThrow();
	});
});

/** A lockfile as pnpm writes it, with these `packages:` entries. */
function lockfile(specs: string[], resolution = '{integrity: sha512-AAAA==}'): string {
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
		...change[tree]
	}));
	const code = await checkAges(trees, (line) => lines.push(line), { registry, ...options });
	return { code, output: lines.join('\n') };
}

const json = (body: unknown) => (res: ServerResponse) => {
	res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

describe('added versions', () => {
	it('refuses 6 days 23 hours, takes 7 days 1 hour', async () => {
		const young = await check({ root: ['just-under-a-week@1.1.0'] });
		expect(young.output).toMatch(/FAIL root: just-under-a-week@1\.1\.0: published .* under 7 days/);
		expect(young.code).toBe(1);
		const old = await check({ root: ['just-over-a-week@1.1.0'] });
		expect(old.output).toBe('release-age: 1 added, 1 packages looked up, none too young');
		expect(old.code).toBe(0);
	});

	it('looks up nothing when no version is added, however young the ones already there', async () => {
		const same = lockfile(['fresh-a@1.1.0']);
		const { code, output } = await check({}, { root: { base: same, head: same } });
		expect(output).toContain('0 added, 0 packages looked up');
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
					json({ name, versions: { '1.0.0': {} }, time: { '1.0.0': '2020-01-01T00:00:00Z' } })(res);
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
	const versions = { '1.0.0': {} };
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
		['a pulled version', json({ name, versions: {}, time }), 'not on the registry']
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
		['no resolution', good.replace(/^ {4}resolution.*\n/m, '')]
	])('lockfile: %s', async (_, text) => {
		expect(text).not.toBe(good);
		for (const change of [{ head: text }, { base: text }]) {
			const { code, output } = await check({}, { signing: change });
			expect(output).toContain('FAIL signing: ');
			expect(code).toBe(1);
		}
	});

	it('a package from anywhere but the registry', async () => {
		const git = await check({ root: ['a@https://codeload.example.com/a/tar.gz/abc'] });
		expect(git.output).toContain('not a plain registry package');
		expect(git.code).toBe(1);
		// The same name@version, now fetched from another address.
		const tarball = '{integrity: sha512-AAAA==, tarball: https://example.com/a.tgz}';
		const moved = await check({}, { root: { head: lockfile([OLD], tarball) } });
		expect(moved.output).toContain('not a plain registry package');
		expect(moved.code).toBe(1);
	});

	it('an exception list it cannot read', async () => {
		const { code, output } = await check(
			{},
			{ root: { settings: 'minimumReleaseAgeExclude:\n  - "*"\n' } }
		);
		expect(output).toContain('FAIL root: not "name@version # reason"');
		expect(code).toBe(1);
	});

	it.each([[[]], [['no-such-commit']]])('the command with base %j', (args) => {
		// Both stop before any lookup, so this never reaches the real registry.
		const script = repoFile('scripts/release-age.ts');
		expect(() => execFileSync(process.execPath, [script, ...args], { stdio: 'pipe' })).toThrow();
	});
});

describe('reading the base commit', () => {
	it("takes both lockfiles from the commit, null where it has none, and today's settings", () => {
		const repo = mkdtempSync(join(work, 'git-'));
		// Without the caller's GIT_*, which in a git hook point at the real repo.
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
		put('pnpm-lock.yaml', 'root before');
		git('add', '.');
		git('commit', '-qm', 'one');
		put('signing/pnpm-lock.yaml', 'signing before');
		git('add', '.');
		git('commit', '-qm', 'two');
		put('pnpm-lock.yaml', 'root now');
		put('signing/pnpm-lock.yaml', 'signing now');
		put('pnpm-workspace.yaml', 'root settings');
		put('signing/.npmrc', 'signing settings');

		const root = { tree: 'root', base: 'root before', head: 'root now', settings: 'root settings' };
		const signing = { tree: 'signing', head: 'signing now', settings: 'signing settings' };
		expect(readTrees('HEAD', repo)).toEqual([root, { ...signing, base: 'signing before' }]);
		expect(readTrees('HEAD^1', repo)).toEqual([root, { ...signing, base: null }]);
		expect(() => readTrees('HEAD^2', repo)).toThrow();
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
