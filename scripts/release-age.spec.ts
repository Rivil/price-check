// Spec c-5: neither tree can move to a version published less than 7 days ago unless it
// is on that tree's written exception list. Runs the pinned pnpm on copies of the
// committed settings, because the setting's name and file are easy to get wrong and pnpm
// ignores a setting it doesn't know. The registry is a loopback server, and pnpm sees an
// empty home and user config, so a developer's own setting can't make this pass.
import { exec } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';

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
type Tree = keyof typeof TREES;

/**
 * The exceptions in a settings file. Only the one-line form the files describe is read
 * (`name@version # reason`; YAML needs quotes round a scoped one, .npmrc takes none); any
 * other line that touches the list throws, so an entry can't hide from the reason check.
 */
function exceptions(tree: Tree, text: string): { spec: string; reason: string }[] {
	const out: { spec: string; reason: string }[] = [];
	const add = (entry: string) => {
		const m = /^(['"]?)((?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+[\w.+-]*)\1(?:\s+#\s*(.*))?$/.exec(
			entry.trim()
		);
		if (!m || (tree === 'signing' && m[1]))
			throw new Error(`not "name@version # reason": ${entry}`);
		out.push({ spec: m[2], reason: (m[3] ?? '').trim() });
	};
	let inList = false;
	for (const line of text.split('\n')) {
		if (/^\s*(#|$)/.test(line)) continue;
		if (tree === 'signing') {
			const entry = /^minimum-release-age-exclude\[\]=(.*)$/.exec(line);
			if (entry) add(entry[1]);
			else if (/exclude/i.test(line)) throw new Error(`unreadable exception: ${line}`);
			continue;
		}
		if (/^\S/.test(line)) {
			inList = line === 'minimumReleaseAgeExclude:';
			if (!inList && /release-?age-?exclude/i.test(line) && !/: \[\]$/.test(line))
				throw new Error(`unreadable exception list: ${line}`);
		} else if (inList) {
			const entry = /^\s+- (.*)$/.exec(line);
			if (!entry) throw new Error(`unreadable exception: ${line}`);
			add(entry[1]);
		}
	}
	return out;
}

let work: string;
let server: Server;
let registry: string;
let pnpm: string;

beforeAll(async () => {
	work = mkdtempSync(join(tmpdir(), 'release-age-'));
	server = createServer((req, res) => {
		const name = decodeURIComponent((req.url ?? '/').slice(1));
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
	tree: Tree,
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

async function expectWaits(tree: Tree) {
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
