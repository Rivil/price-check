// Spec c-5: neither tree can move to a version published less than 7 days ago unless it
// is on that tree's written exception list. Two halves: pnpm's own wait, and the check of
// a pull request's lockfiles (scripts/release-age.ts, run by audit.yml).
//
// The first half runs the pinned pnpm on copies of the committed settings, because the
// setting's name and file are easy to get wrong and pnpm ignores a setting it doesn't know.
// The registry is a loopback server, and pnpm sees an empty home and user config, so a
// developer's own setting can't make this pass.
//
// audit.yml isn't a required check, so "this repo's own files" applies the second half's
// rules, all but the registry lookups, to the committed files here, in the required tests.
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
	readTree,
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
	'every-field': DAY,
	pnpm: DAY
};
/** What `every-field` says about itself: all that pnpm copies into a lockfile. */
const EVERY_FIELD = {
	engines: { node: '>=0.10 || ^8', npm: '20', 'odd key': '~1.2' },
	cpu: ['x64', '!arm'],
	os: ['!aix'],
	libc: ['glibc'],
	deprecated: 'two lines: "one"\n\n  and # another\n',
	bin: { 'every-field': 'cli.js' },
	bundledDependencies: ['fresh-b'],
	peerDependencies: { 'fresh-a': '>=1', '@scope/fresh': '1 || 2' },
	peerDependenciesMeta: { '@scope/fresh': { optional: true } },
	dependencies: { alias: 'npm:@scope/fresh@^1.0.0' },
	optionalDependencies: { 'just-over-a-week': '1.0.0' }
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
				[
					`minimumReleaseAgeExclude:${entries.length === 0 ? ' []' : ''}`,
					...entries.map((e) => `  - ${e}`),
					''
				].join('\n')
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

/** The format the last request asked for. */
let lastAccept: string | undefined;

let work: string;
let server: Server;
let registry: string;
let pnpm: string;

beforeAll(async () => {
	work = mkdtempSync(join(tmpdir(), 'release-age-'));
	server = createServer((req, res) => {
		const name = decodeURIComponent((req.url ?? '/').slice(1));
		asked.push(name);
		lastAccept = req.headers.accept;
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
			...(name === 'every-field' ? EVERY_FIELD : {}),
			// Never downloaded: --lockfile-only reads metadata alone. The address is npm's own
			// form, as pnpm would write any other into the lockfile.
			dist: {
				tarball: `${registry}${name}/-/${name.replace(/.*\//, '')}-${v}.tgz`,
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
): Promise<Run & { versions: Record<string, string>; lock: string }> {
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
	const lock = result.code === 0 ? readFileSync(join(repo, dir, 'pnpm-lock.yaml'), 'utf8') : '';
	// Also shows that the check reads what pnpm writes.
	if (lock !== '')
		for (const { name, version } of lockedPackages(lock).values()) versions[name] = version;
	return { ...result, versions, lock };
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
		[`${KEY} [x@1.0.0] # ${KEY}`, `unexpected value: [x@1.0.0] # ${KEY}`],
		[`${KEY}\n  [left-pad] # - a@1.0.0 # r`, 'no value'],
		[KEY, 'no value']
	])('refuses a list that is not in the plain form: %j', (text, message) => {
		expect(() => exceptions('root', `${text}\n`)).toThrow(`${KEY} ${message}`);
	});

	it.each(['root', 'signing'] as const)(
		'refuses a lone carriage return, even in a comment: %s',
		(tree) => {
			// Both readers skip the comment, but pnpm would read a second line in it.
			expect(() => exceptions(tree, '# a\rb\n')).toThrow('a carriage return without a line feed');
			expect(exceptions(tree, '# a\r\n# b\r\n')).toEqual([]);
		}
	);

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
			// Only a snapshot's key names the peers.
			`  ${key(spec.replace(/\(.*/, ''))}:`,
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
		names: [],
		installed: [],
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

	it('takes a version once it is exactly 7 days old', async () => {
		const now = Date.parse('2026-01-08T00:00:00Z');
		vi.useFakeTimers({ toFake: ['Date'], now });
		try {
			for (const [age, code] of [
				[7 * DAY, 0],
				[7 * DAY - 1, 1]
			]) {
				const time = { '1.0.0': new Date(now - age).toISOString() };
				answers.edge = json({ name: 'edge', versions: ONE_VERSION, time });
				expect((await check({ root: ['edge@1.0.0'] })).code, `${age}`).toBe(code);
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it('asks for the full metadata, which has the dates', async () => {
		await check({ root: ['just-over-a-week@1.1.0'] });
		expect(lastAccept).toBe('application/json');
	});

	it('sorts the refusals by tree', async () => {
		// The signing one is found first: it needs no lookup.
		const { output } = await check({ root: ['fresh-a@1.1.0'] }, { signing: { npmrc: 'a=b\n' } });
		const refused = output.split('\n').filter((line) => line.includes('FAIL'));
		expect(refused.map((line) => line.split(' ').slice(1, 4).join(' '))).toEqual([
			'FAIL root: fresh-a@1.1.0:',
			'FAIL signing: .npmrc:'
		]);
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
			expect(text).toContain('  minimatch@9: ^11.0.25');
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
		['lockfileVersion', good.replace(/^lockfileVersion.*\n/, ''), 'no lockfileVersion'],
		['packages', good.replace(/^packages:\n[^]*(?=^snapshots:)/m, ''), 'no packages'],
		['snapshots', good.slice(0, good.indexOf('snapshots:')), 'no snapshots'],
		['a resolution', good.replace(/^ {4}resolution.*\n/m, ''), `no resolution for ${OLD}`],
		[
			"a snapshot's package",
			`${good}  just-over-a-week@1.1.0(x@1.0.0): {}\n`,
			'just-over-a-week@1.1.0 is in snapshots but not in packages'
		]
	])('lockfile: says what is missing, %s', (_, text, message) => {
		expect(() => lockedPackages(text)).toThrow(new Error(`pnpm-lock.yaml: ${message}`));
	});

	describe('lockfile: only the form pnpm writes', () => {
		const inPackage = (...lines: string[]) =>
			good.replace("    engines: {node: '>=18'}", lines.join('\n'));
		const inSnapshot = (...lines: string[]) =>
			good.replace(`  ${OLD}: {}`, [`  ${OLD}:`, ...lines].join('\n'));
		const onTop = (...lines: string[]) => [...lines, good].join('\n');
		const PACKAGE = `pnpm-lock.yaml: packages: ${OLD}: `;
		const SNAPSHOT = `pnpm-lock.yaml: snapshots: ${OLD}: `;
		const OTHER = '    resolution: {integrity: sha512-AAAA==}';

		it.each([
			['version: 1.0.1', 'version: not allowed'],
			['name: fresh-a', 'name: not allowed'],
			['dependencies:', 'dependencies: not allowed'],
			['engines-x: {}', 'engines-x: not allowed'],
			['"version": 1.0.1', 'unreadable line: "version": 1.0.1'],
			['? version', 'unreadable line: ? version'],
			['version : 1.0.1', 'unreadable line: version : 1.0.1'],
			['<<: {version: 1.0.1}', 'unreadable line: <<: {version: 1.0.1}'],
			['!!str version: 1.0.1', 'unreadable line: !!str version: 1.0.1'],
			['&a cpu: [x64]', 'unreadable line: &a cpu: [x64]'],
			['# a comment', 'unreadable line: # a comment'],
			['...', 'unreadable line: ...'],
			['engines:', 'engines: no value'],
			['peerDependencies: {}', 'peerDependencies: unexpected value: {}'],
			['hasBin: false', 'hasBin: unexpected value: false']
		])('packages: refuses %j', (line, message) => {
			expect(() => lockedPackages(inPackage(`    ${line}`))).toThrow(PACKAGE + message);
		});

		it.each([
			['    version: 1.0.1', 'version: not allowed'],
			['    resolution: {}', 'resolution: not allowed'],
			['    id: a', 'id: not allowed'],
			['    optional: false', 'optional: unexpected value: false'],
			['    dependencies: {}', 'dependencies: unexpected value: {}'],
			['      a: 1', 'unreadable line: a: 1'],
			['    dependencies:\n      a: link:../a', 'dependencies: a: unexpected value: link:../a'],
			['    dependencies:\n      ..: 1.0.0', 'dependencies: ..: not allowed'],
			[
				'    transitivePeerDependencies:\n      - a: b',
				'transitivePeerDependencies: unexpected item: a: b'
			]
		])('snapshots: refuses %j', (lines, message) => {
			expect(() => lockedPackages(inSnapshot(lines))).toThrow(SNAPSHOT + message);
		});

		it.each([
			'resolution: {integrity: sha512-AAAA==}',
			"engines: {node: '1'}",
			'cpu: [x64]',
			'os: [linux]',
			'libc: [glibc]',
			'deprecated: x',
			'hasBin: true',
			'bundledDependencies: true',
			'peerDependencies:\n      a: 1.0.0',
			'peerDependenciesMeta:\n      a:\n        optional: true'
		])('packages: a field given twice, %j', (field) => {
			const key = field.split(':')[0];
			expect(() => lockedPackages(inPackage(`    ${field}`, `    ${field}`))).toThrow(
				`${PACKAGE}${key}: given twice`
			);
			// Quotes don't make it another key.
			const quoted = `    '${key}'${field.slice(key.length)}`;
			expect(() => lockedPackages(inPackage(`    ${field}`, quoted))).toThrow('given twice');
		});

		it.each([
			'optional: true',
			'dependencies:\n      a: 1.0.0',
			'optionalDependencies:\n      a: 1.0.0',
			'transitivePeerDependencies:\n      - a'
		])('snapshots: a field given twice, %j', (field) => {
			expect(() => lockedPackages(inSnapshot(`    ${field}`, `    ${field}`))).toThrow(
				`${SNAPSHOT}${field.split(':')[0]}: given twice`
			);
		});

		it.each([
			"'open",
			'"open',
			'"open\\"',
			"'closed' more",
			'"closed" more',
			'{open',
			'[open',
			'[a]',
			'{a: b}',
			'&a x',
			'*a',
			'!a x',
			'!!str x',
			'>',
			'>-',
			'|3',
			'|- x',
			'@a',
			'`a',
			'%a',
			'? a',
			'- a',
			', a',
			'# a',
			'a: b',
			'a # b',
			'a:',
			'a '
		])('a text that is not complete on its line: %j', (value) => {
			expect(() => lockedPackages(inPackage(`    deprecated: ${value}`, OTHER))).toThrow(
				`${PACKAGE}deprecated: unexpected value: ${value}`
			);
		});

		it.each([
			['resolution', "'open"],
			['engines', "{node: '>=18'"],
			['engines', "{node: '>=18'} x"],
			['engines', '{node: "18"}'],
			['cpu', '[x64'],
			['cpu', '[x64] # x'],
			['os', '|-'],
			['libc', '&a [glibc]'],
			['bundledDependencies', '[a'],
			// Text before or after a right value, for a pattern and for a fixed text.
			['resolution', `x {integrity: ${INTEGRITY}}`],
			['resolution', `{integrity: ${INTEGRITY}} x`],
			['cpu', 'x [x64]'],
			['cpu', '[x64] x'],
			['bundledDependencies', 'x true'],
			['bundledDependencies', 'false x'],
			['hasBin', 'x true'],
			['hasBin', 'true x']
		])('a value that is not complete on its line: %s: %s', (key, value) => {
			const text = key === 'resolution' ? good.replace(/( resolution: ).*/, `$1${value}`) : '';
			expect(() => lockedPackages(text || inPackage(`    ${key}: ${value}`))).toThrow(
				`${PACKAGE}${key}: unexpected value: ${value}`
			);
		});

		it.each([
			['a one-line value', ['deprecated: x', `  ${OTHER}`], 'unreadable line: resolution: '],
			[
				'a list',
				['bundledDependencies:', '      - a', `  ${OTHER}`],
				'unreadable line: resolution: '
			],
			[
				'a list, deeper',
				['bundledDependencies:', '      - a', `    ${OTHER}`],
				'unreadable line: resolution: '
			],
			['a shallower text', ['deprecated: |-', '     x'], 'deprecated: unreadable text'],
			['an empty text', ['deprecated: |-'], 'deprecated: unreadable text'],
			// Only this rule refuses the next one: without it, the text would pass.
			['a deeper first line', ['deprecated: |-', '       x'], 'deprecated: unreadable text']
		])('deeper lines that YAML reads another way: %s', (_, [first, ...lines], message) => {
			expect(() => lockedPackages(inPackage(`    ${first}`, ...lines))).toThrow(PACKAGE + message);
		});

		it('a key without a value at the end of the file', () => {
			expect(() => lockedPackages(inSnapshot('    dependencies:').trimEnd())).toThrow(
				`${SNAPSHOT}dependencies: no value`
			);
		});

		it('takes a project without dependencies', () => {
			const text = onTop('importers:', '  .: {}');
			expect([...lockedPackages(text).keys()]).toEqual([OLD]);
		});

		it('a text over several lines never sets a field', () => {
			const text = inPackage(
				'    deprecated: |2-',
				'       x',
				'',
				`  ${OTHER}`,
				'    hasBin: true'
			);
			expect(lockedPackages(text).get(OLD)?.integrity).toBe(INTEGRITY);
		});

		it.each([
			['before the first section', onTop('oops'), 'unreadable line: oops'],
			['after the last', `${good}\noops\n`, 'unreadable line: oops'],
			['a comment', onTop('# x'), 'unreadable line: # x'],
			['a document marker', onTop('---'), 'unreadable line: ---'],
			['a directive', onTop('%YAML 1.2'), 'unreadable line: %YAML 1.2'],
			['a byte order mark', `\uFEFF${good}`, 'unreadable line: '],
			['a merge marker', onTop('<<<<<<< a'), 'unreadable line: <<<<<<< a'],
			['a tab', good.replace('engines: ', 'engines:\t'), 'a tab'],
			['a line of spaces', onTop('  '), 'unreadable line: '],
			['an open quote', onTop('settings: "'), 'settings: unexpected value: "'],
			['an open bracket', onTop('settings: {'), 'settings: unexpected value: {'],
			['another section', onTop('catalogs:', '  a: b'), 'catalogs: not allowed'],
			['patches', onTop('patchedDependencies:', '  a: b'), 'patchedDependencies: not allowed'],
			['hooks', onTop('pnpmfileChecksum: a'), 'pnpmfileChecksum: not allowed'],
			['another setting', onTop('settings:', '  a: true'), 'settings: a: not allowed'],
			['another project', onTop('importers:', '  a: {}'), 'importers: a: not allowed'],
			[
				'another version',
				good.replace("'9.0'", "'6.0'"),
				"lockfileVersion: unexpected value: '6.0'"
			],
			[
				'an address as override',
				good.replace('^11.0.8', 'https://example.com/a.tgz'),
				'overrides: minimatch@9: unexpected value: https://example.com/a.tgz'
			],
			[
				'an open quote in the overrides',
				good.replace('^11.0.8', "'^11.0.8"),
				"overrides: minimatch@9: unexpected value: '^11.0.8"
			],
			[
				'peers in a package key',
				good.replace(`  ${OLD}:\n`, `  ${OLD}(a@1.0.0):\n`),
				`packages: ${OLD}(a@1.0.0): not allowed`
			],
			[
				'a patch in a snapshot key',
				good.replace(`  ${OLD}: {}`, `  ${OLD}(patch_hash=a): {}`),
				`snapshots: ${OLD}(patch_hash=a): not allowed`
			]
		])('the rest of the file: %s', (_, text, message) => {
			expect(() => lockedPackages(text)).toThrow(`pnpm-lock.yaml: ${message}`);
		});

		it.each([
			['specifier', "'^1.0.0"],
			['version', 'link:../a'],
			['version', 'file:a.tgz'],
			['version', 'https://example.com/a.tgz']
		])('a direct dependency: %s: %s', (key, value) => {
			const fields = { specifier: '^1.0.0', version: '1.0.0', [key]: value };
			const lines = Object.entries(fields).map(([k, v]) => `        ${k}: ${v}`);
			const text = onTop('importers:', '  .:', '    dependencies:', '      a:', ...lines);
			expect(() => lockedPackages(text)).toThrow(
				`importers: .: dependencies: a: ${key}: unexpected value: ${value}`
			);
		});

		it('fails the check, and names the tree, file and key', async () => {
			const head = inPackage('    version: 1.0.1');
			const { code, output } = await check({}, { root: { head } });
			expect(output).toContain(`FAIL root: ${PACKAGE}version: not allowed`);
			expect(code).toBe(1);
		});

		it.each(['root', 'signing'] as const)(
			'takes what pnpm writes for every field: %s',
			async (tree) => {
				const settings = TREES[tree].withExceptions(read(TREES[tree].settings), [
					'every-field@1.1.0 # a reason'
				]);
				const { lock, output } = await resolveIn(
					tree,
					{ 'every-field': '1.1.0', 'fresh-a': '^1.0.0', other: 'npm:fresh-b@1.0.0' },
					settings
				);
				const written = [
					"    engines: {node: '>=0.10 || ^8', npm: '20', odd key: ~1.2}",
					"    cpu: [x64, '!arm']",
					"    os: ['!aix']",
					'    libc: [glibc]',
					'    deprecated: |\n      two lines: "one"\n\n        and # another\n',
					'    hasBin: true',
					'    bundledDependencies:\n      - fresh-b',
					"    peerDependencies:\n      '@scope/fresh': 1 || 2\n      fresh-a: '>=1'",
					"    peerDependenciesMeta:\n      '@scope/fresh':\n        optional: true",
					"    dependencies:\n      alias: '@scope/fresh@1.0.0'",
					"    optionalDependencies:\n      '@scope/fresh': 1.0.0\n      just-over-a-week: 1.0.0",
					'        version: fresh-b@1.0.0'
				];
				for (const lines of written) expect(lock, output).toContain(lines);
				expect([...lockedPackages(lock).keys()].sort()).toEqual([
					'@scope/fresh@1.0.0',
					'every-field@1.1.0',
					'fresh-a@1.0.0',
					'fresh-b@1.0.0',
					'just-over-a-week@1.0.0'
				]);
			},
			PNPM_TIMEOUT
		);

		it.each([
			'    bundledDependencies: true',
			"    deprecated: 'it''s: # fine'",
			'    deprecated: "a \\"b\\" \\u0007"',
			"    deprecated: Use require('node:util').x#y instead, or [z]."
		])('takes %j', (line) => {
			expect([...lockedPackages(inPackage(line)).keys()]).toEqual([OLD]);
		});
	});

	describe('settings: only the ones in use', () => {
		const settings = (...lines: string[]) => `${read(TREES.root.settings)}\n${lines.join('\n')}\n`;

		it.each([
			['lockfileDir: other', 'lockfileDir: not allowed'],
			['gitBranchLockfile: true', 'gitBranchLockfile: not allowed'],
			['sharedWorkspaceLockfile: false', 'sharedWorkspaceLockfile: not allowed'],
			['packages:\n  - a', 'packages: not allowed'],
			['registries:\n  default: https://example.com/', 'registries: not allowed'],
			['configDependencies:\n  a: 1.0.0', 'configDependencies: not allowed'],
			['LockfileDir: other', 'LockfileDir: not allowed'],
			['lockfile-dir: other', 'lockfile-dir: not allowed'],
			["'lockfileDir': other", 'lockfileDir: not allowed'],
			['"lockfileDir": other', 'unreadable line: "lockfileDir": other'],
			['"lockfile\\u0044ir": other', 'unreadable line: "lockfile\\u0044ir": other'],
			['lockfileDir : other', 'unreadable line: lockfileDir : other'],
			['${A}: other', 'unreadable line: ${A}: other'],
			['minimumReleaseAge: 10080', 'minimumReleaseAge: given twice']
		])('pnpm-workspace.yaml: %j', async (lines, message) => {
			const change = { root: { settings: settings(lines) } };
			const { code, output } = await check({}, change);
			expect(output).toContain(`FAIL root: pnpm-workspace.yaml: ${message}`);
			expect(code).toBe(1);
		});

		it('pnpm-workspace.yaml: a platform that is not one word', () => {
			for (const item of ['a b', '!a', 'a # b'])
				expect(() => exceptions('root', `supportedArchitectures:\n  os:\n    - ${item}\n`)).toThrow(
					`supportedArchitectures: os: unexpected item: ${item}`
				);
		});

		it('pnpm-workspace.yaml: a shorter wait', () => {
			const text = read(TREES.root.settings).replace('Age: 10080', 'Age: 1');
			expect(() => exceptions('root', text)).toThrow('minimumReleaseAge: unexpected value: 1');
		});

		const ADDRESSES = [
			'https://example.com/a.tgz',
			'file:a.tgz',
			'link:../a',
			'git+ssh://example.com/a.git',
			'github:a/b',
			'a/b',
			'npm:a@1.0.0',
			'1.tgz',
			'1.0.0-a.tgz',
			'latest',
			'$a',
			'-'
		];
		const RANGES = ['1', '~8.0.2', '^7.1.1', '1.0.0-rc.1', '>=1.2 <3', '^1.0.0 || ^2.0.0'];
		const override = (range: string) =>
			`overrides:\n  a@1>b: ${/^[>$-]/.test(range) ? `'${range}'` : range}\n`;

		it('overrides: ranges only', () => {
			for (const range of RANGES) expect(exceptions('root', override(range)), range).toEqual([]);
			for (const address of ADDRESSES)
				expect(() => exceptions('root', override(address)), address).toThrow(
					'pnpm-workspace.yaml: overrides: a@1>b: unexpected value: '
				);
		});

		it('resolutions in signing/package.json: ranges only', async () => {
			const withRange = (range: unknown) => ({
				signing: { manifest: manifest('pnpm@1.0.0', { resolutions: { 'a@1>b': range } }) }
			});
			for (const range of RANGES) expect((await check({}, withRange(range))).code, range).toBe(0);
			for (const address of [...ADDRESSES, 1, { c: '1.0.0' }]) {
				const { code, output } = await check({}, withRange(address));
				expect(output).toContain(
					'FAIL signing: package.json: resolutions: a@1>b: not a version range'
				);
				expect(code).toBe(1);
			}
			const list = manifest('pnpm@1.0.0', { resolutions: ['a'] });
			expect((await check({}, { signing: { manifest: list } })).output).toContain(
				'unreadable resolutions'
			);
		});

		describe.each(['root', 'signing'] as const)('%s .npmrc', (tree) => {
			it.each([
				['lockfile-dir=other', 'lockfile-dir'],
				['  lockfile-dir = other', 'lockfile-dir'],
				['Lockfile-Dir=other', 'Lockfile-Dir'],
				['lockfileDir=other', 'lockfileDir'],
				['"lockfile-dir"=other', '"lockfile-dir"'],
				['electron_mirror=https://example.com/', 'electron_mirror'],
				['registry=https://example.com/', 'registry'],
				['@scope:registry=https://example.com/', '@scope:registry'],
				['config-dependencies[]=a@1.0.0', 'config-dependencies[]'],
				['${A}=other', '${A}'],
				['lockfile-dir', 'lockfile-dir'],
				['[section]', '[section]'],
				['engine-strict=false', 'engine-strict'],
				['engine-strict=true ; more', 'engine-strict'],
				['minimum-release-age=1', 'minimum-release-age']
			])('%j', async (line, key) => {
				// In signing/, .npmrc is also the settings file.
				for (const change of [{ npmrc: `${line}\n` }, { npmrc: `# a\n\n${line}\n` }]) {
					const { code, output } = await check({}, { [tree]: change });
					expect(output).toContain(`FAIL ${tree}: .npmrc: ${key}: not allowed`);
					expect(code).toBe(1);
				}
			});

			it('leaves the value out of the message', async () => {
				const { output } = await check({}, { [tree]: { npmrc: '//a/:_authToken=not-shown\n' } });
				expect(output).toContain('.npmrc: //a/:_authToken: not allowed');
				expect(output).not.toContain('not-shown');
			});

			it('takes its own settings and comments', async () => {
				const npmrc = `${read(tree === 'root' ? '.npmrc' : 'signing/.npmrc')}\n  ; lockfile-dir=a\n`;
				const { code, output } = await check({}, { [tree]: { npmrc } });
				expect(code, output).toBe(0);
			});
		});
	});

	describe.each(['root', 'signing'] as const)('files that change an install: %s', (tree) => {
		const own = ['.npmrc', 'package.json', 'pnpm-lock.yaml'];
		const others = [
			...['README.md', 'node_modules', 'signing', 'packages', 'pnpm-debug.log'],
			// Names that only hold one of the refused ones.
			...['my-package.json', 'x.pnpmfile.cjs', 'old-pnpm-lock.yaml', 'x-pnpm-workspace.yaml'],
			...['x.npmrc', '.npmrc.md', 'x.corepack.env', '.corepack.env.md'],
			...['old-signing', 'signing-notes.md']
		];

		it.each([
			'.pnpmfile.cjs',
			'.pnpmfile.mjs',
			'pnpmfile.js',
			'.PNPMFILE.cjs',
			'pnpm-lock.main.yaml',
			'PNPM-LOCK.yaml',
			'pnpm-workspace.yml',
			'Pnpm-Workspace.yaml',
			'pnpm-wor\u212Aspace.yaml',
			'package.json5',
			'package.yaml',
			'Package.json',
			'.NPMRC',
			'.corepack.env',
			'Signing'
		])('refuses %j', async (name) => {
			const { code, output } = await check({}, { [tree]: { names: [...own, name] } });
			expect(output).toContain(`FAIL ${tree}: ${name}: not allowed`);
			expect(code).toBe(1);
		});

		it('takes its own files; pnpm-workspace.yaml only in the root', async () => {
			const taken = await check({}, { [tree]: { names: [...own, ...others] } });
			expect(taken.code, taken.output).toBe(0);
			const names = [...own, 'pnpm-workspace.yaml'];
			const { code } = await check({}, { [tree]: { names } });
			expect(code).toBe(tree === 'root' ? 0 : 1);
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

			it.each<[string, string, string]>([
				['no packageManager', manifest(undefined), 'packageManager is not'],
				['not text', manifest(['pnpm@1.0.0']), 'packageManager is not'],
				['a range', manifest('pnpm@^1.0.0'), 'packageManager is not'],
				['an address', manifest('pnpm@https://example.com/p.tgz'), 'packageManager is not'],
				['another tool', manifest('xpnpm@1.0.0'), 'packageManager is not'],
				['text after it', manifest('pnpm@1.0.0 x'), 'packageManager is not'],
				['text after the hash', manifest('pnpm@1.0.0+sha512.0a x'), 'packageManager is not'],
				...[
					...['devEngines', 'pnpm', 'config', 'workspaces', 'bundledDependencies'],
					...['build', 'optionalDependencies', 'Config']
				].map((key): [string, string, string] => [
					`the key ${key}`,
					manifest('pnpm@1.0.0', { [key]: {} }),
					`package.json: ${key}: not allowed`
				]),
				[
					'an escaped key',
					'{"\\u0070npm": {}, "packageManager": "pnpm@1.0.0"}',
					'package.json: pnpm: not allowed'
				],
				['not an object', '[]', 'unreadable package.json'],
				['not JSON', '{', 'JSON']
			])('package.json: %s', async (_, text, message) => {
				const { code, output } = await check({}, { [tree]: { manifest: text } });
				expect(output).toContain(`FAIL ${tree}: `);
				expect(output).toContain(message);
				expect(code).toBe(1);
			});

			it('takes the package.json keys it uses, but not those of the other tree', async () => {
				const more = tree === 'root' ? { scripts: {}, imports: {} } : { resolutions: {} };
				const other = tree === 'root' ? { resolutions: {} } : { scripts: {} };
				const taken = { [tree]: { manifest: manifest('pnpm@1.0.0', more) } };
				expect((await check({}, taken)).code).toBe(0);
				const refused = { [tree]: { manifest: manifest('pnpm@1.0.0', other) } };
				expect((await check({}, refused)).code).toBe(1);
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

		it('takes a comment about it', () => {
			const text = 'minimumReleaseAge: 10080\n  # configDependencies: x\n';
			expect(exceptions('root', text)).toEqual([]);
		});
	});

	it('a package from anywhere but the registry', async () => {
		for (const spec of ['a@https://codeload.example.com/a/tar.gz/abc', 'fresh-a@latest']) {
			const { code, output } = await check({ root: [spec] });
			expect(output).toContain(`FAIL root: pnpm-lock.yaml: packages: ${spec}: not allowed`);
			expect(code).toBe(1);
		}
		for (const resolution of [
			// The same name@version, now fetched from another address.
			'{integrity: sha512-AAAA==, tarball: https://example.com/a.tgz}',
			`{integrity: ${INTEGRITY}, tarball: https://example.com/a.tgz}`,
			// The registry's integrity, but only in a comment after another address.
			`{tarball: https://example.com/a.tgz} # {integrity: ${INTEGRITY}}`,
			`{integrity: ${INTEGRITY}, integrity: sha512-AAAA==}`
		]) {
			const { code, output } = await check({}, { root: { head: lockfile([OLD], resolution) } });
			expect(output).toContain(`${OLD}: resolution: unexpected value: ${resolution}`);
			expect(code).toBe(1);
		}
	});

	it('an exception list it cannot read', async () => {
		const { code, output } = await check(
			{},
			{ root: { settings: 'minimumReleaseAgeExclude:\n  - "*"\n' } }
		);
		expect(output).toContain(
			'FAIL root: pnpm-workspace.yaml: minimumReleaseAgeExclude: unexpected item: "*"'
		);
		expect(code).toBe(1);
	});
});

describe("this repo's own files", () => {
	it('pass every rule that needs no registry', () => {
		const trees = readTrees('HEAD');
		expect(trees.map((files) => files.tree)).toEqual(['root', 'signing']);
		for (const files of trees) {
			// With no base, every package in the lockfile counts as added.
			const { adds } = readTree({ ...files, base: null, baseManifest: null });
			const names = adds.map((a) => a.name);
			expect(names).toContain('pnpm');
			expect(names).toContain('electron-builder');
			// It is the whole lockfile: each package has one resolution line.
			const { length } = files.head.match(/^ {4}resolution: /gm) ?? [];
			expect(adds).toHaveLength(length + 1);
			expect(files.names).toContain('package.json');
			expect(files.names.includes('pnpm-workspace.yaml')).toBe(files.tree === 'root');
		}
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

		const inRoot = ['.git', '.npmrc', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];
		const root = {
			tree: 'root',
			names: [...inRoot, 'signing'],
			installed: [],
			base: long,
			head: 'root now',
			settings: 'root settings',
			npmrc: 'root npmrc',
			baseManifest: 'root manifest before',
			manifest: 'root manifest'
		};
		const signing = {
			tree: 'signing',
			names: ['.npmrc', 'package.json', 'pnpm-lock.yaml'],
			installed: [],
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
		const names = root.names.filter((name) => name !== '.npmrc');
		expect(readTrees('HEAD', repo)).toEqual([{ ...root, names, npmrc: '' }, signing]);
		// As in a git hook, where these point at another repo.
		vi.stubEnv('GIT_DIR', join(repo, 'elsewhere'));
		try {
			expect(readTrees('HEAD', repo)).toEqual([{ ...root, names, npmrc: '' }, signing]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	/** A repo with one commit that has every file readTrees() needs. */
	function committedRepo() {
		const fixture = gitRepo();
		for (const path of ['pnpm-lock.yaml', 'package.json', 'pnpm-workspace.yaml'])
			fixture.put(path, 'a');
		for (const path of ['pnpm-lock.yaml', 'package.json', '.npmrc'])
			fixture.put(`signing/${path}`, 'a');
		fixture.git('add', '.');
		fixture.git('commit', '-qm', 'one');
		return fixture;
	}

	it("refuses a commit git doesn't know, and keeps git's message to itself", () => {
		const { repo } = committedRepo();
		const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
		try {
			expect(() => readTrees('no-such-commit', repo)).toThrow('no-such-commit^{commit}');
			expect(stderr).not.toHaveBeenCalled();
		} finally {
			stderr.mockRestore();
		}
	});

	it("gives git the caller's other variables", () => {
		const { repo, put } = committedRepo();
		// Git stops at a settings file it can't read, and finds this one through HOME.
		put('home/.gitconfig', '[');
		vi.stubEnv('HOME', join(repo, 'home'));
		try {
			expect(() => readTrees('HEAD', repo)).toThrow('config');
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('sees node_modules itself when it is committed, as a link would be', () => {
		const { repo, git, put } = committedRepo();
		put('node_modules', 'a');
		put('signing/node_modules', 'a');
		for (const name of ['node_modules_old', 'my_node_modules', 'src/node_modules/a'])
			put(name, 'a');
		git('add', '.');
		expect(readTrees('HEAD', repo).map((t) => t.installed)).toEqual([
			['node_modules'],
			['node_modules']
		]);
	});

	it.each(['Node_Modules/x/index.js', 'node_module\u017F/x/index.js'])(
		'sees committed packages in another spelling of the folder: %s',
		(path) => {
			const { repo, git } = committedRepo();
			// Only in git's index, so it works where the file system ignores case too.
			const blob = git('rev-parse', 'HEAD:package.json');
			for (const dir of ['', 'signing/'])
				git('update-index', '--add', '--cacheinfo', `100644,${blob},${dir}${path}`);
			expect(readTrees('HEAD', repo).map((t) => t.installed)).toEqual([[path], [path]]);
		}
	);

	it('sees committed packages, not installed ones, in each tree', async () => {
		const { repo, git, put } = committedRepo();
		put('node_modules/a/index.js', 'a');
		put('signing/node_modules/\u00E9/index.js', 'a');
		const installed = () => readTrees('HEAD', repo).map((t) => t.installed);
		expect(installed()).toEqual([[], []]);
		git('add', 'signing');
		expect(installed()).toEqual([[], ['node_modules/\u00E9/index.js']]);
		git('add', '.');
		expect(installed()).toEqual([['node_modules/a/index.js'], ['node_modules/\u00E9/index.js']]);

		const { code, output } = await check({}, { signing: { installed: ['node_modules/a'] } });
		expect(output).toContain('FAIL signing: node_modules/a: installed packages not allowed');
		expect(code).toBe(1);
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
