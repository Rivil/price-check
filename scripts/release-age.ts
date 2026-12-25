// Refuses a pull request that adds a package version published less than 7 days ago (c-5).
// pnpm's own wait (pnpm-workspace.yaml, signing/.npmrc) only acts when pnpm resolves
// versions; a lockfile edited by hand, or written with the wait off, gets past it. So this
// compares both lockfiles, and the pnpm version both package.json files pin, with the base
// commit and asks the npm registry when each added name@version was published.
//
//   node scripts/release-age.ts <base commit>
//
// Fails on an added version that is
// - under 7 days old, unless that tree's own exception list names it, with a reason;
// - not on the registry, or without a publish date there;
// - not a plain registry package (a git or tarball address has no publish date);
// - locked with another integrity than the registry's, exception or not.
// configDependencies and devEngines.packageManager, which install packages no lockfile
// lists, are refused outright. Anything it cannot read (lockfile, settings, package.json,
// registry answer) fails too.
//
// Node built-ins only: .github/workflows/audit.yml runs it with no install.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TreeName } from './audit-shipped.ts';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const REGISTRY = 'https://registry.npmjs.org/';
const WEEK = 7 * 24 * 3_600_000;
/** Lookups at the same time. */
export const CONCURRENCY = 8;
const LOOKUP_TIMEOUT = 30_000;

const FILES: Record<
	TreeName,
	{ lockfile: string; settings: string; npmrc: string; manifest: string }
> = {
	root: {
		lockfile: 'pnpm-lock.yaml',
		settings: 'pnpm-workspace.yaml',
		npmrc: '.npmrc',
		manifest: 'package.json'
	},
	signing: {
		lockfile: 'signing/pnpm-lock.yaml',
		settings: 'signing/.npmrc',
		npmrc: 'signing/.npmrc',
		manifest: 'signing/package.json'
	}
};

/** A file's lines. YAML also ends a line at a lone carriage return, so one is refused. */
function linesOf(text: string): string[] {
	if (/\r(?!\n)/.test(text)) throw new Error('a carriage return without a line feed');
	return text.split(/\r?\n/);
}

/** Throws on a configDependencies line, in either file's spelling; comments may name it. */
function refuseConfigDependencies(line: string): void {
	if (/^\s*(?![#;\s]).*config-?dependencies/i.test(line))
		throw new Error(`configDependencies is not allowed: ${line}`);
}

/**
 * The exceptions in a settings file. Only the one-line form the files describe is read
 * (`name@version # reason`; YAML needs quotes round a scoped one, .npmrc takes none); any
 * other line that touches the list throws, so an entry can't hide from the reason check.
 * So does configDependencies, and a top-level YAML line that isn't a plain `key:`.
 */
export function exceptions(tree: TreeName, text: string): { spec: string; reason: string }[] {
	const out: { spec: string; reason: string }[] = [];
	const add = (entry: string) => {
		const m = /^(['"]?)((?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+[\w.+-]*)\1(?:\s+#\s*(.*))?$/.exec(
			entry.trim()
		);
		if (!m || (tree === 'signing' && m[1]))
			throw new Error(`not "name@version # reason": ${entry}`);
		out.push({ spec: m[2], reason: (m[3] ?? '').trim() });
	};
	let key: string | undefined;
	for (const line of linesOf(text)) {
		if (/^\s*(#|$)/.test(line)) continue;
		refuseConfigDependencies(line);
		if (tree === 'signing') {
			const entry = /^minimum-release-age-exclude\[\]=(.*)$/.exec(line);
			if (entry) add(entry[1]);
			else if (/exclude/i.test(line)) throw new Error(`unreadable exception: ${line}`);
			continue;
		}
		if (/^\S/.test(line)) {
			key = /^([\w-]+):(?: .*)?$/.exec(line)?.[1];
			if (key === undefined) throw new Error(`unreadable setting: ${line}`);
			if (/release-?age-?exclude/i.test(key) && !/^minimumReleaseAgeExclude:( \[\])?$/.test(line))
				throw new Error(`unreadable exception list: ${line}`);
		} else if (key === undefined) {
			throw new Error(`unreadable setting: ${line}`);
		} else if (key === 'minimumReleaseAgeExclude') {
			const entry = /^\s+- (.*)$/.exec(line);
			if (!entry) throw new Error(`unreadable exception: ${line}`);
			add(entry[1]);
		}
	}
	return out;
}

export type Locked = { name: string; version: string; resolution: string };

/**
 * Name and version from an entry's own line, `  name@version(peers):`. A version that is
 * not a number (a git or tarball address) stays as written.
 */
function entryOf(line: string): [name: string, version: string] {
	const m = /^ {2}(['"]?)((?:@[\w.-]+\/)?[\w.-]+)@([^\s()'"]+)(?:\(.*\))?\1:$/.exec(line);
	if (!m) throw new Error(`unreadable lockfile entry: ${line.trim()}`);
	return [m[2], m[3]];
}

/**
 * The lines pnpm 10 writes inside an entry of each section. `name` and `version` are left
 * out: it writes them only for a package that isn't from the registry, and they would
 * override the entry's own key.
 */
const FIELDS = {
	packages:
		/^ {4}(?:(?:resolution|engines|cpu|os|libc|deprecated|hasBin|bundledDependencies): .+|(?:bundledDependencies|peerDependencies|peerDependenciesMeta):)$/,
	snapshots:
		/^ {4}(?:optional: true|(?:dependencies|optionalDependencies|transitivePeerDependencies):)$/
};

/**
 * The `packages:` section of a pnpm lockfile, by name@version without peer suffixes.
 * Reads only the layout pnpm writes and throws on any other entry or field, on a second
 * entry for one version, or on a `snapshots:` entry with no package, so none can be written
 * in a form pnpm reads and this skips.
 */
export function lockedPackages(text: string): Map<string, Locked> {
	const out = new Map<string, Locked>();
	const sections: string[] = [];
	const snapshots: string[] = [];
	let current: Locked | undefined;
	/** The entry being read, in either section; its deeper lines need a field above them. */
	let entry = { spec: '', hasField: false };
	const close = () => {
		if (current && current.resolution === '')
			throw new Error(`no resolution for ${current.name}@${current.version}`);
		current = undefined;
	};
	for (const line of linesOf(text)) {
		if (line.trim() === '') continue;
		if (/^\S/.test(line)) {
			close();
			const key = /^(\w+):(?: .*)?$/.exec(line)?.[1];
			if (key === undefined || (Object.hasOwn(FIELDS, key) && line !== `${key}:`))
				throw new Error(`unreadable lockfile line: ${line}`);
			if (sections.includes(key)) throw new Error(`two ${key} sections in the lockfile`);
			sections.push(key);
			entry = { spec: '', hasField: false };
			continue;
		}
		const section = sections.at(-1);
		if (section !== 'packages' && section !== 'snapshots') continue;
		if (line.startsWith('    ')) {
			if (entry.spec === '') throw new Error(`unreadable lockfile line: ${line.trim()}`);
			if (entry.hasField && line.startsWith('     ')) continue;
			if (!FIELDS[section].test(line))
				throw new Error(`unknown field in ${section}, ${entry.spec}: ${line.trim()}`);
			entry.hasField = true;
			const resolution = /^ {4}resolution: (.+)$/.exec(line)?.[1];
			if (current && resolution !== undefined) current.resolution = resolution;
			continue;
		}
		close();
		// A snapshot without dependencies is written `name@version: {}`.
		const [name, version] = entryOf(section === 'snapshots' ? line.replace(/: \{\}$/, ':') : line);
		const spec = `${name}@${version}`;
		entry = { spec, hasField: false };
		if (section === 'snapshots') {
			snapshots.push(spec);
			continue;
		}
		if (out.has(spec)) throw new Error(`two entries for ${spec} in the lockfile`);
		current = { name, version, resolution: '' };
		out.set(spec, current);
	}
	// A cut-off file has no snapshots section, which pnpm writes after the packages.
	for (const key of ['lockfileVersion', 'packages', 'snapshots'])
		if (!sections.includes(key)) throw new Error(`no ${key} in the lockfile`);
	for (const spec of snapshots)
		if (!out.has(spec)) throw new Error(`${spec} is in snapshots but not in packages`);
	return out;
}

/** One tree's files: lockfile and package.json on the base (null if it has none) and now. */
export type TreeFiles = {
	tree: TreeName;
	base: string | null;
	head: string;
	settings: string;
	/** The tree's .npmrc, empty if it has none. */
	npmrc: string;
	baseManifest: string | null;
	manifest: string;
};

/** What `head` locks that `base` doesn't, or takes from somewhere else. */
function added({ base, head }: TreeFiles): Locked[] {
	const before = base === null ? new Map<string, Locked>() : lockedPackages(base);
	return [...lockedPackages(head)]
		.filter(([spec, locked]) => before.get(spec)?.resolution !== locked.resolution)
		.map(([, locked]) => locked);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The pnpm package.json pins, if the base has another `packageManager` or none. A hash after
 * the version is hex; the registry gives the same one in base64.
 */
function changedPnpm({
	baseManifest,
	manifest
}: TreeFiles): { version: string; integrity?: string } | undefined {
	const parse = (text: string) => {
		const doc: unknown = JSON.parse(text);
		if (!isObject(doc)) throw new Error('unreadable package.json');
		return doc;
	};
	const now = parse(manifest);
	if (isObject(now.pnpm) && Object.hasOwn(now.pnpm, 'configDependencies'))
		throw new Error('configDependencies is not allowed in package.json');
	// The CI step that installs pnpm takes this one before packageManager.
	if (isObject(now.devEngines) && Object.hasOwn(now.devEngines, 'packageManager'))
		throw new Error('devEngines.packageManager is not allowed; use packageManager');
	const { packageManager } = now;
	const pin =
		typeof packageManager === 'string' &&
		/^pnpm@(\d+\.\d+\.\d+[\w.-]*)(?:\+(sha\d+)\.([\da-f]+))?$/.exec(packageManager);
	if (!pin) throw new Error('packageManager is not "pnpm@version"');
	if (baseManifest !== null && parse(baseManifest).packageManager === packageManager) return;
	const [, version, algorithm, hash] = pin;
	return {
		version,
		integrity: hash && `${algorithm}-${Buffer.from(hash, 'hex').toString('base64')}`
	};
}

type Release = { date: unknown; integrity: string };

/** Asks the registry about one package; the result gives a version's date and integrity. */
async function lookUp(
	name: string,
	registry: string,
	timeout: number
): Promise<(version: string) => Release> {
	// The short metadata format has no dates, so this takes the full one.
	const response = await fetch(new URL(name.replace('/', '%2F'), registry), {
		headers: { accept: 'application/json' },
		redirect: 'error',
		signal: AbortSignal.timeout(timeout)
	});
	if (!response.ok) throw new Error(`the registry answered ${response.status}`);
	const doc: unknown = await response.json();
	if (!isObject(doc) || doc.name !== name || !isObject(doc.versions) || !isObject(doc.time))
		throw new Error('unreadable registry answer');
	const { versions, time } = doc;
	return (version) => {
		// A pulled version keeps its date but leaves the list.
		if (!Object.hasOwn(versions, version)) throw new Error('not on the registry');
		const release = versions[version];
		const dist = isObject(release) ? release.dist : undefined;
		if (!isObject(dist) || typeof dist.integrity !== 'string')
			throw new Error('no integrity on the registry');
		return {
			date: Object.hasOwn(time, version) ? time[version] : undefined,
			integrity: dist.integrity
		};
	};
}

/** An error's message, with why: fetch says only "fetch failed" and keeps the rest in cause. */
function messageOf(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	if (!(error.cause instanceof Error)) return error.message;
	const { code } = error.cause as NodeJS.ErrnoException;
	return `${error.message} (${code ?? error.cause.message})`;
}

/** When a version was published, from the registry's own date. */
function publishedAt({ date }: Release): number {
	const published = typeof date === 'string' ? Date.parse(date) : NaN;
	if (Number.isNaN(published)) throw new Error('no publish date');
	return published;
}

/** A version to look up: `integrity` if the pull request gives one, `reason` if it is excepted. */
type Wanted = { tree: TreeName; version: string; integrity?: string; reason?: string };

export type Options = { registry?: string; timeout?: number };

/** Checks what each tree adds: 0 when every added version may be used, 1 otherwise. */
export async function checkAges(
	trees: TreeFiles[],
	log: (line: string) => void,
	{ registry = REGISTRY, timeout = LOOKUP_TIMEOUT }: Options = {}
): Promise<number> {
	const problems: string[] = [];
	const byName = new Map<string, Wanted[]>();
	let total = 0;
	for (const files of trees) {
		const { tree } = files;
		try {
			const excused = new Map(exceptions(tree, files.settings).map((e) => [e.spec, e.reason]));
			const want = (name: string, version: string, integrity?: string) => {
				const reason = excused.get(`${name}@${version}`);
				if (reason) log(`release-age: note ${tree}: ${name}@${version}: excepted, ${reason}`);
				byName.set(name, [...(byName.get(name) ?? []), { tree, version, integrity, reason }]);
			};
			linesOf(files.npmrc).forEach(refuseConfigDependencies);
			const pnpm = changedPnpm(files);
			if (pnpm !== undefined) {
				total++;
				want('pnpm', pnpm.version, pnpm.integrity);
			}
			for (const { name, version, resolution } of added(files)) {
				total++;
				const integrity = /^\{integrity: ([\w+/=-]+)\}$/.exec(resolution)?.[1];
				if (!/^\d+\.\d+\.\d+[\w.+-]*$/.test(version) || integrity === undefined)
					problems.push(`${tree}: ${name}@${version}: not a plain registry package`);
				else want(name, version, integrity);
			}
		} catch (error) {
			problems.push(`${tree}: ${messageOf(error)}`);
		}
	}

	const queue = byName.entries();
	const worker = async () => {
		for (const [name, wanted] of queue) {
			let releaseOf: (version: string) => Release;
			try {
				releaseOf = await lookUp(name, registry, timeout);
			} catch (error) {
				releaseOf = () => {
					throw error;
				};
			}
			for (const { tree, version, integrity, reason } of wanted) {
				const refuse = (why: string) => problems.push(`${tree}: ${name}@${version}: ${why}`);
				try {
					const release = releaseOf(version);
					if (integrity !== undefined && integrity !== release.integrity)
						refuse("the integrity is not the registry's");
					if (reason) continue;
					const published = publishedAt(release);
					if (Date.now() - published < WEEK)
						refuse(`published ${new Date(published).toISOString()}, under 7 days ago`);
				} catch (error) {
					refuse(messageOf(error));
				}
			}
		}
	};
	await Promise.all(Array.from({ length: CONCURRENCY }, worker));

	if (byName.size > 0) log(`release-age: looked up ${[...byName.keys()].sort().join(', ')}`);
	for (const problem of problems.sort()) log(`release-age: FAIL ${problem}`);
	log(
		`release-age: ${total} added, ${byName.size} packages looked up, ${problems.length === 0 ? 'none too young' : `${problems.length} refused`}`
	);
	return problems.length === 0 ? 0 : 1;
}

/** Both trees' files, from the commit `base` and from the working tree. */
export function readTrees(base: string, root = ROOT): TreeFiles[] {
	const git = (...args: string[]) =>
		execFileSync('git', args, {
			cwd: root,
			// Without GIT_*, which in a git hook can point at another repo.
			env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))),
			encoding: 'utf8',
			maxBuffer: 64 * 1024 * 1024,
			stdio: ['ignore', 'pipe', 'pipe']
		});
	// An unknown commit throws here, so below only the file itself can be missing.
	const commit = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
	return (Object.keys(FILES) as TreeName[]).map((tree) => {
		const { lockfile, settings, npmrc, manifest } = FILES[tree];
		const onBase = (path: string) =>
			git('ls-tree', '--name-only', commit, '--', path).trim() === ''
				? null
				: git('show', `${commit}:${path}`);
		const now = (path: string) => readFileSync(join(root, path), 'utf8');
		return {
			tree,
			base: onBase(lockfile),
			head: now(lockfile),
			settings: now(settings),
			npmrc: existsSync(join(root, npmrc)) ? now(npmrc) : '',
			baseManifest: onBase(manifest),
			manifest: now(manifest)
		};
	});
}

/** The command: its arguments, and where its output goes. Resolves to the exit code. */
export async function main(
	args: string[],
	log: (line: string) => void,
	root = ROOT
): Promise<number> {
	const [base] = args;
	if (!base) {
		log('usage: node scripts/release-age.ts <base commit>');
		return 1;
	}
	return checkAges(readTrees(base, root), log);
}

// import.meta.main is missing on Node < 24.2; fall back to argv.
const isEntry =
	import.meta.main ??
	(process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntry) process.exitCode = await main(process.argv.slice(2), (line) => console.log(line));
