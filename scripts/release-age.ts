// Refuses a pull request that adds a package version published less than 7 days ago (c-5).
// pnpm's own wait (pnpm-workspace.yaml, signing/.npmrc) only acts when pnpm resolves
// versions; a lockfile edited by hand, or written with the wait off, gets past it. So this
// compares both lockfiles with the base commit and asks the npm registry when each added
// name@version was published.
//
//   node scripts/release-age.ts <base commit>
//
// Fails on an added version that is
// - under 7 days old, unless that tree's own exception list names it, with a reason;
// - not on the registry, or without a publish date there;
// - not a plain registry package (a git or tarball address has no publish date).
// Anything it cannot read (lockfile, exception list, registry answer) fails too.
//
// Node built-ins only: .github/workflows/audit.yml runs it with no install.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TreeName } from './audit-shipped.ts';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const REGISTRY = 'https://registry.npmjs.org/';
const WEEK = 7 * 24 * 3_600_000;
/** Lookups at the same time. */
export const CONCURRENCY = 8;
const LOOKUP_TIMEOUT = 30_000;

const FILES: Record<TreeName, { lockfile: string; settings: string }> = {
	root: { lockfile: 'pnpm-lock.yaml', settings: 'pnpm-workspace.yaml' },
	signing: { lockfile: 'signing/pnpm-lock.yaml', settings: 'signing/.npmrc' }
};

/**
 * The exceptions in a settings file. Only the one-line form the files describe is read
 * (`name@version # reason`; YAML needs quotes round a scoped one, .npmrc takes none); any
 * other line that touches the list throws, so an entry can't hide from the reason check.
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
 * The `packages:` section of a pnpm lockfile, by name@version without peer suffixes.
 * Reads only the layout pnpm writes and throws on any other entry, or on a `snapshots:`
 * entry with no package, so none can be written in a form pnpm reads and this skips.
 */
export function lockedPackages(text: string): Map<string, Locked> {
	const out = new Map<string, Locked>();
	const sections: string[] = [];
	const snapshots: string[] = [];
	let current: Locked | undefined;
	const close = () => {
		if (current && current.resolution === '')
			throw new Error(`no resolution for ${current.name}@${current.version}`);
		current = undefined;
	};
	for (const line of text.split(/\r?\n/)) {
		if (line.trim() === '') continue;
		if (/^\S/.test(line)) {
			close();
			const key = /^(\w+):(?: .*)?$/.exec(line)?.[1];
			if (key === undefined || (key === 'packages' && line !== 'packages:'))
				throw new Error(`unreadable lockfile line: ${line}`);
			if (sections.includes(key)) throw new Error(`two ${key} sections in the lockfile`);
			sections.push(key);
			continue;
		}
		if (sections.at(-1) === 'snapshots') {
			if (line.startsWith('    ')) continue;
			// One without dependencies is written `name@version: {}`.
			const [name, version] = entryOf(line.replace(/: \{\}$/, ':'));
			snapshots.push(`${name}@${version}`);
			continue;
		}
		if (sections.at(-1) !== 'packages') continue;
		if (line.startsWith('    ')) {
			const resolution = /^ {4}resolution: (.+)$/.exec(line)?.[1];
			if (!current) throw new Error(`unreadable lockfile line: ${line.trim()}`);
			if (resolution !== undefined) current.resolution = resolution;
			continue;
		}
		close();
		const [name, version] = entryOf(line);
		current = { name, version, resolution: '' };
		out.set(`${name}@${version}`, current);
	}
	// A cut-off file has no snapshots section, which pnpm writes after the packages.
	for (const key of ['lockfileVersion', 'packages', 'snapshots'])
		if (!sections.includes(key)) throw new Error(`no ${key} in the lockfile`);
	for (const spec of snapshots)
		if (!out.has(spec)) throw new Error(`${spec} is in snapshots but not in packages`);
	return out;
}

/** One tree's files: the lockfile on the base (null if the base has none) and now. */
export type TreeFiles = { tree: TreeName; base: string | null; head: string; settings: string };

/** What `head` locks that `base` doesn't, or takes from somewhere else. */
function added({ base, head }: TreeFiles): Locked[] {
	const before = base === null ? new Map<string, Locked>() : lockedPackages(base);
	return [...lockedPackages(head)]
		.filter(([spec, locked]) => before.get(spec)?.resolution !== locked.resolution)
		.map(([, locked]) => locked);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** Asks the registry about one package; the result says when a version was published. */
async function lookUp(
	name: string,
	registry: string,
	timeout: number
): Promise<(version: string) => number> {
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
		const date = Object.hasOwn(time, version) ? time[version] : undefined;
		const published = typeof date === 'string' ? Date.parse(date) : NaN;
		if (Number.isNaN(published)) throw new Error('no publish date');
		return published;
	};
}

/** An error's message, with why: fetch says only "fetch failed" and keeps the rest in cause. */
function messageOf(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	if (!(error.cause instanceof Error)) return error.message;
	const { code } = error.cause as NodeJS.ErrnoException;
	return `${error.message} (${code ?? error.cause.message})`;
}

export type Options = { registry?: string; timeout?: number };

/** Checks what each tree adds: 0 when every added version may be used, 1 otherwise. */
export async function checkAges(
	trees: TreeFiles[],
	log: (line: string) => void,
	{ registry = REGISTRY, timeout = LOOKUP_TIMEOUT }: Options = {}
): Promise<number> {
	const problems: string[] = [];
	const byName = new Map<string, { tree: TreeName; version: string }[]>();
	let total = 0;
	for (const files of trees) {
		const { tree } = files;
		try {
			const excused = new Map(exceptions(tree, files.settings).map((e) => [e.spec, e.reason]));
			for (const { name, version, resolution } of added(files)) {
				total++;
				const spec = `${name}@${version}`;
				const reason = excused.get(spec);
				if (
					!/^\d+\.\d+\.\d+[\w.+-]*$/.test(version) ||
					!/^\{integrity: [\w+/=-]+\}$/.test(resolution)
				)
					problems.push(`${tree}: ${spec}: not a plain registry package`);
				else if (reason) log(`release-age: note ${tree}: ${spec}: excepted, ${reason}`);
				else byName.set(name, [...(byName.get(name) ?? []), { tree, version }]);
			}
		} catch (error) {
			problems.push(`${tree}: ${messageOf(error)}`);
		}
	}

	const queue = byName.entries();
	const worker = async () => {
		for (const [name, wanted] of queue) {
			let publishedAt: (version: string) => number;
			try {
				publishedAt = await lookUp(name, registry, timeout);
			} catch (error) {
				publishedAt = () => {
					throw error;
				};
			}
			for (const { tree, version } of wanted) {
				try {
					const published = publishedAt(version);
					if (Date.now() - published < WEEK)
						problems.push(
							`${tree}: ${name}@${version}: published ${new Date(published).toISOString()}, under 7 days ago`
						);
				} catch (error) {
					problems.push(`${tree}: ${name}@${version}: ${messageOf(error)}`);
				}
			}
		}
	};
	await Promise.all(Array.from({ length: CONCURRENCY }, worker));

	for (const problem of problems.sort()) log(`release-age: FAIL ${problem}`);
	log(
		`release-age: ${total} added, ${byName.size} packages looked up, ${problems.length === 0 ? 'none too young' : `${problems.length} refused`}`
	);
	return problems.length === 0 ? 0 : 1;
}

/** Both trees' files: lockfiles from the commit `base` and from the working tree. */
export function readTrees(base: string, root = ROOT): TreeFiles[] {
	const git = (...args: string[]) =>
		execFileSync('git', args, {
			cwd: root,
			encoding: 'utf8',
			maxBuffer: 64 * 1024 * 1024,
			stdio: ['ignore', 'pipe', 'pipe']
		});
	// An unknown commit throws here, so below only the file itself can be missing.
	const commit = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
	return (Object.keys(FILES) as TreeName[]).map((tree) => {
		const { lockfile, settings } = FILES[tree];
		const onBase = git('ls-tree', '--name-only', commit, '--', lockfile).trim() !== '';
		return {
			tree,
			base: onBase ? git('show', `${commit}:${lockfile}`) : null,
			head: readFileSync(join(root, lockfile), 'utf8'),
			settings: readFileSync(join(root, settings), 'utf8')
		};
	});
}

// import.meta.main is missing on Node < 24.2; fall back to argv.
const isEntry =
	import.meta.main ??
	(process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntry) {
	const [base] = process.argv.slice(2);
	if (!base) {
		console.error('usage: node scripts/release-age.ts <base commit>');
		process.exitCode = 1;
	} else process.exitCode = await checkAges(readTrees(base), (line) => console.log(line));
}
