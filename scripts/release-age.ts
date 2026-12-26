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
// - locked with another integrity than the registry's, exception or not.
//
// The lockfile says what gets installed only if pnpm reads the same file the same way. So
// the lockfile, the settings and package.json may hold only what this repo uses, written the
// way pnpm writes it: LOCKFILE, SETTINGS, NPMRC and MANIFEST_KEYS below list all of it, and
// anything else fails. A new setting needs a line there. readTree() applies these rules
// without a network, and release-age.spec.ts runs it on this repo's own files.
//
// Node built-ins only: .github/workflows/audit.yml runs it with no install.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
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

/** A pattern for a whole text, never a part of one: every pattern for a value is built here. */
const whole = (source: string, flags = '') => new RegExp(`^(?:${source})$`, flags);
/** The form a value must have: this text, or this whole() pattern. */
type Form = string | RegExp;
const fits = (form: Form, value: string) =>
	typeof form === 'string' ? form === value : form.test(value);

/** Values as written, quotes included. */
type Value = string | string[] | Tree;
type Tree = Map<string, Value>;

/**
 * What one key of a YAML file may hold: a value on its own line, `- ` items or more keys.
 * Every line has to fit, so each form takes only values that end on their line.
 */
type Shape = {
	line?: Form;
	items?: Form;
	/** The shape of each key below this one; undefined if the key isn't allowed. */
	keys?: (key: string) => Shape | undefined;
	/** Takes a text of several lines, `|-` and deeper lines, as well as `line`. */
	block?: true;
};
type Keys = Required<Pick<Shape, 'keys'>>;

/** These keys and no others. */
const only = (shapes: Record<string, Shape>): Keys => ({
	keys: (key) => (Object.hasOwn(shapes, key) ? shapes[key] : undefined)
});
/** Any number of keys of one form. */
const each = (form: RegExp, shape: Shape): Keys => ({
	keys: (key) => (form.test(key) ? shape : undefined)
});

/** `key:` or `key: value`, the key plain or in single quotes. */
const KEY_LINE = whole(String.raw`(?:([\w.][^\s'"]*?)|'([^']+)'):(?: (.+))?`);
/** What stands on the key's line when a text of several lines follows. */
const BLOCK = whole(String.raw`\|2?[+-]?`);

/**
 * Reads a YAML file written in one plain form: two spaces a level, one key or item a line.
 * Throws, naming the key, on anything `shape` doesn't list and on a key given twice.
 * `comments` allows lines that are only a comment.
 */
function readYaml(file: string, text: string, shape: Keys, comments = false): Tree {
	if (text.includes('\t')) throw new Error(`${file}: a tab`);
	const lines = linesOf(text).filter((line) => line !== '' && !(comments && /^ *#/.test(line)));
	let at = 0;

	function refuse(path: string[], why: string): never {
		throw new Error(`${file}: ${[...path, why].join(': ')}`);
	}

	/** The lines from here on that start with this, without it. */
	function take(start: string): string[] {
		const taken: string[] = [];
		while (lines[at]?.startsWith(start)) taken.push(lines[at++].slice(start.length));
		return taken;
	}

	function readKeys({ keys }: Keys, indent: string, parents: string[]): Tree {
		const out: Tree = new Map();
		while (lines[at]?.startsWith(indent)) {
			const line = lines[at++].slice(indent.length);
			const m = KEY_LINE.exec(line);
			if (!m) refuse(parents, `unreadable line: ${line.trim()}`);
			const key = m[1] ?? m[2];
			const path = [...parents, key];
			const allowed = keys(key);
			if (!allowed) refuse(path, 'not allowed');
			if (out.has(key)) refuse(path, 'given twice');
			out.set(
				key,
				m[3] === undefined
					? readBelow(allowed, `${indent}  `, path)
					: readLine(m[3], allowed, `${indent}  `, path)
			);
		}
		return out;
	}

	/** What stands below a `key:` without a value. */
	function readBelow({ items, keys }: Shape, indent: string, path: string[]): Value {
		if (items && lines[at]?.startsWith(`${indent}- `)) {
			const found = take(`${indent}- `);
			const odd = found.find((item) => !fits(items, item));
			if (odd !== undefined) refuse(path, `unexpected item: ${odd}`);
			return found;
		}
		if (keys && lines[at]?.startsWith(indent)) return readKeys({ keys }, indent, path);
		refuse(path, 'no value');
	}

	function readLine(value: string, { line, block }: Shape, indent: string, path: string[]): string {
		if (block && BLOCK.test(value)) {
			// Without the 2, the first line sets the indent, so it can't have more.
			const [first] = take(indent);
			if (first === undefined || (first.startsWith(' ') && !value.includes('2')))
				refuse(path, 'unreadable text');
		} else if (line === undefined || !fits(line, value)) {
			refuse(path, `unexpected value: ${value}`);
		}
		return value;
	}

	return readKeys(shape, '', []);
}

/** A package name. No part starts with a dot: pnpm uses the name as a folder. */
const NAME = String.raw`(?:@\w[\w.-]*/)?\w[\w.-]*`;
const VERSION = String.raw`\d+\.\d+\.\d+[\w.+-]*`;
/** The peers a package was resolved with, `(name@version)(…)`, or a hash of them. */
const PEERS = String.raw`\([\w@./()+-]+\)`;

const PACKAGE_NAME = whole(NAME);
const NAME_ITEM = whole(`('?)${NAME}\\1`);
const WORD_ITEM = whole(String.raw`\w+`);
/** One line of text, plain or quoted, that YAML also ends there. */
const PLAIN = String.raw`[^\s\-?:,[\]{}#&*!|=>'"%@\x60](?!.*(?:: | #|[: ]$)).*`;
const TEXT = whole(String.raw`${PLAIN}|'(?:[^']|'')*'|"(?:[^"\\]|\\.)*"`);

/** A version range: never an address, a path, another package's name or a tag. */
const BOUND = String.raw`(?:[~^]|[<>]=?)?\d+(?:\.\d+){0,2}(?:-(?:[a-z]+\.)?\d+)?`;
const RANGE = String.raw`${BOUND}(?:(?: \|\|)? ${BOUND})*`;
const VERSION_RANGE = whole(RANGE);
const OVERRIDES: Shape = { keys: () => ({ line: whole(`(?!>)${RANGE}|'${RANGE}'`) }) };

/** An exception, `name@version # reason`. YAML needs quotes round a scoped one. */
const EXCEPTION = String.raw`(${NAME}@${VERSION})`;
const REASON = String.raw`(?: +#(.*)| *)`;
const YAML_EXCEPTION = whole(` *(['"]?)${EXCEPTION}\\1${REASON}`);
/** In .npmrc it takes none: pnpm would refuse the list. */
const NPMRC_EXCEPTION = whole(`minimum-release-age-exclude\\[\\]=( *)${EXCEPTION}${REASON}`);

/** Every setting pnpm-workspace.yaml may have: the ones this repo uses. */
const SETTINGS = only({
	onlyBuiltDependencies: { items: NAME_ITEM },
	minimumReleaseAge: { line: '10080' },
	minimumReleaseAgeExclude: { line: '[]', items: YAML_EXCEPTION },
	overrides: OVERRIDES,
	supportedArchitectures: only({
		os: { items: WORD_ITEM },
		cpu: { items: WORD_ITEM },
		libc: { items: WORD_ITEM }
	})
});

/** Every line each tree's .npmrc may have, besides comments. */
const NPMRC: Record<TreeName, Form[]> = {
	root: ['engine-strict=true'],
	signing: ['minimum-release-age=10080', NPMRC_EXCEPTION]
};

/**
 * The settings in a tree's .npmrc. Throws on any other; the message leaves the value out,
 * as in this file it can be a password.
 */
function npmrcLines(tree: TreeName, text: string): string[] {
	const lines = linesOf(text).filter((line) => !/^\s*(?:[#;]|$)/.test(line));
	for (const line of lines)
		if (!NPMRC[tree].some((allowed) => fits(allowed, line)))
			throw new Error(`.npmrc: ${line.split('=')[0].trim()}: not allowed, or not with this value`);
	return lines;
}

/** The exceptions in a tree's settings file, which may hold only the settings listed above. */
export function exceptions(tree: TreeName, text: string): { spec: string; reason: string }[] {
	let found: (RegExpExecArray | null)[];
	if (tree === 'root') {
		const settings = readYaml('pnpm-workspace.yaml', text, SETTINGS, true);
		const list = settings.get('minimumReleaseAgeExclude');
		found = Array.isArray(list) ? list.map((item) => YAML_EXCEPTION.exec(item)) : [];
	} else {
		found = npmrcLines(tree, text).map((line) => NPMRC_EXCEPTION.exec(line));
	}
	return found.flatMap((m) => (m ? [{ spec: m[2], reason: (m[3] ?? '').trim() }] : []));
}

const LOCKED = whole(`${NAME}@${VERSION}`);
const SNAPSHOT = whole(`(${NAME}@${VERSION})(?:${PEERS})?`);
/** A dependency's locked version, with the other package's name in front for an alias. */
const REFERENCE = whole(`('?)(?:${NAME}@)?${VERSION}(?:${PEERS})?\\1`);
const RESOLUTION = whole(String.raw`\{integrity: ([\w+/=-]+)\}`);
const PLATFORM = String.raw`(?:[\w-]+|'[^']*')`;
const PLATFORMS = whole(`\\[${PLATFORM}(?:, ${PLATFORM})*\\]`);
const ENGINE = String.raw`(?:\w[\w -]*|'[^']*'): (?:[\w^~<.][^,[\]{}'"#:]*|'[^']*')`;
const ENGINES = whole(`\\{${ENGINE}(?:, ${ENGINE})*\\}`);

const dependencies = (shape: Shape) => each(PACKAGE_NAME, shape);
const direct = dependencies(only({ specifier: { line: TEXT }, version: { line: REFERENCE } }));

/**
 * The lockfile pnpm 10 writes for a tree of registry packages with this repo's settings.
 * It writes other fields and sections only for something else, so they are left out: a
 * package's own `name` or `version`, which override its key, a tarball or git address,
 * patches, hooks, catalogs.
 */
const LOCKFILE = only({
	lockfileVersion: { line: "'9.0'" },
	settings: only({
		autoInstallPeers: { line: 'true' },
		excludeLinksFromLockfile: { line: 'false' }
	}),
	overrides: OVERRIDES,
	importers: only({
		'.': {
			line: '{}',
			...only({ dependencies: direct, devDependencies: direct, optionalDependencies: direct })
		}
	}),
	packages: each(
		LOCKED,
		only({
			resolution: { line: RESOLUTION },
			engines: { line: ENGINES },
			cpu: { line: PLATFORMS },
			os: { line: PLATFORMS },
			libc: { line: PLATFORMS },
			deprecated: { line: TEXT, block: true },
			hasBin: { line: 'true' },
			bundledDependencies: { line: whole(String.raw`true|false|\[\]`), items: NAME_ITEM },
			peerDependencies: dependencies({ line: TEXT }),
			peerDependenciesMeta: dependencies(only({ optional: { line: whole('true|false') } }))
		})
	),
	snapshots: each(SNAPSHOT, {
		line: '{}',
		...only({
			dependencies: dependencies({ line: REFERENCE }),
			optionalDependencies: dependencies({ line: REFERENCE }),
			transitivePeerDependencies: { items: NAME_ITEM },
			optional: { line: 'true' }
		})
	})
});

export type Locked = { name: string; version: string; integrity: string };

/** The packages a pnpm lockfile holds, by name@version. Throws on any line not in LOCKFILE. */
export function lockedPackages(text: string): Map<string, Locked> {
	const file = 'pnpm-lock.yaml';
	const lockfile = readYaml(file, text, LOCKFILE);
	// A cut-off file has no snapshots section, which pnpm writes after the packages.
	for (const key of ['lockfileVersion', 'packages', 'snapshots'])
		if (!lockfile.has(key)) throw new Error(`${file}: no ${key}`);
	const out = new Map<string, Locked>();
	for (const [spec, fields] of lockfile.get('packages') as Map<string, Tree>) {
		const at = spec.lastIndexOf('@');
		const [name, version] = [spec.slice(0, at), spec.slice(at + 1)];
		const resolution = fields.get('resolution');
		if (typeof resolution !== 'string') throw new Error(`${file}: no resolution for ${spec}`);
		out.set(spec, { name, version, integrity: resolution.replace(RESOLUTION, '$1') });
	}
	for (const key of (lockfile.get('snapshots') as Tree).keys()) {
		const spec = key.replace(SNAPSHOT, '$1');
		if (!out.has(spec)) throw new Error(`${file}: ${spec} is in snapshots but not in packages`);
	}
	return out;
}

/** One tree's files: lockfile and package.json on the base (null if it has none) and now. */
export type TreeFiles = {
	tree: TreeName;
	/** The name of everything in the tree's folder. */
	names: string[];
	/** What git tracks under its node_modules, or as node_modules: nothing, normally. */
	installed: string[];
	base: string | null;
	head: string;
	settings: string;
	/** The tree's .npmrc, empty if it has none. */
	npmrc: string;
	baseManifest: string | null;
	manifest: string;
};

/** What `head` locks that `base` doesn't, or with another integrity. */
function added({ base, head }: TreeFiles): Locked[] {
	const before = base === null ? new Map<string, Locked>() : lockedPackages(base);
	return [...lockedPackages(head)]
		.filter(([spec, locked]) => before.get(spec)?.integrity !== locked.integrity)
		.map(([, locked]) => locked);
}

/**
 * The names pnpm or corepack looks for, in any case: on macOS and Windows another spelling
 * opens the same file. With `u`, `i` also covers the two other letters that match k and s.
 */
const PACKAGE_FILE = whole(
	String.raw`(?:\.?pnpmfile|pnpm-lock|pnpm-workspace|package)\.[^]*|\.npmrc|\.corepack\.env|signing`,
	'iu'
);
/** A path in node_modules, or node_modules itself, which git can track as a link. */
const INSTALLED = whole('node_modules(?:/[^]*)?', 'iu');

/**
 * Throws on a package file the tree doesn't use, such as a hook file or a second lockfile,
 * and on committed packages: pnpm keeps those it finds installed without checking them.
 */
function refuseOtherFiles({ tree, names, installed }: TreeFiles): void {
	if (installed.length > 0) throw new Error(`${installed[0]}: installed packages not allowed`);
	const used = [...Object.values(FILES[tree]).map((path) => basename(path)), 'signing'];
	for (const name of names)
		if (PACKAGE_FILE.test(name) && !used.includes(name)) throw new Error(`${name}: not allowed`);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Every package.json key each tree uses. Some others change what is installed or where it
 * comes from: `pnpm`, `config`, `devEngines`.
 */
const MANIFEST_KEYS: Record<TreeName, string[]> = {
	root: [
		...['name', 'private', 'version', 'description', 'author', 'license', 'type', 'main'],
		...['packageManager', 'scripts', 'imports', 'dependencies', 'devDependencies']
	],
	signing: [
		...['name', 'private', 'description', 'packageManager', 'dependencies'],
		...['//resolutions', 'resolutions']
	]
};

function parseManifest(text: string): Record<string, unknown> {
	const doc: unknown = JSON.parse(text);
	if (!isObject(doc)) throw new Error('unreadable package.json');
	return doc;
}

/** Throws on a package.json key the tree doesn't use, or a resolution that is no range. */
function refuseOtherKeys(tree: TreeName, manifest: Record<string, unknown>): void {
	for (const key of Object.keys(manifest))
		if (!MANIFEST_KEYS[tree].includes(key)) throw new Error(`package.json: ${key}: not allowed`);
	const { resolutions = {} } = manifest;
	if (!isObject(resolutions)) throw new Error('package.json: unreadable resolutions');
	for (const [key, range] of Object.entries(resolutions))
		if (typeof range !== 'string' || !VERSION_RANGE.test(range))
			throw new Error(`package.json: resolutions: ${key}: not a version range`);
}

const PNPM_PIN = whole(String.raw`pnpm@(\d+\.\d+\.\d[\w.-]*)(?:\+(sha\d+)\.([\da-f]+))?`);

/**
 * The pnpm package.json pins, if the base has another `packageManager` or none. A hash after
 * the version is hex; the registry gives the same one in base64.
 */
function changedPnpm(
	{ packageManager }: Record<string, unknown>,
	baseManifest: string | null
): { version: string; integrity?: string } | undefined {
	const pin = typeof packageManager === 'string' && PNPM_PIN.exec(packageManager);
	if (!pin) throw new Error('packageManager is not "pnpm@version"');
	if (baseManifest !== null && parseManifest(baseManifest).packageManager === packageManager)
		return;
	const [, version, algorithm, hash] = pin;
	return {
		version,
		integrity: hash && `${algorithm}-${Buffer.from(hash, 'hex').toString('base64')}`
	};
}

/** A version to look up, with the integrity the pull request gives, if it does. */
type Added = { name: string; version: string; integrity?: string };

/**
 * Puts one tree's files through every rule that needs no registry, and throws at the first
 * one broken. Gives what the tree adds, and why each version on its exception list is there.
 */
export function readTree(files: TreeFiles): { adds: Added[]; reasons: Map<string, string> } {
	const { tree } = files;
	refuseOtherFiles(files);
	const reasons = new Map(exceptions(tree, files.settings).map((e) => [e.spec, e.reason]));
	npmrcLines(tree, files.npmrc);
	const manifest = parseManifest(files.manifest);
	refuseOtherKeys(tree, manifest);
	const pnpm = changedPnpm(manifest, files.baseManifest);
	return { adds: [...(pnpm ? [{ name: 'pnpm', ...pnpm }] : []), ...added(files)], reasons };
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
	const { message, cause } = error as Error;
	if (!(cause instanceof Error)) return message;
	const { code } = cause as NodeJS.ErrnoException;
	return `${message} (${code ?? cause.message})`;
}

/** When a version was published, from the registry's own date. */
function publishedAt({ date }: Release): number {
	const published = typeof date === 'string' ? Date.parse(date) : NaN;
	if (Number.isNaN(published)) throw new Error('no publish date');
	return published;
}

/** A version to look up in one tree: `reason` if it is excepted. */
type Wanted = Omit<Added, 'name'> & { tree: TreeName; reason?: string };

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
			const { adds, reasons } = readTree(files);
			total += adds.length;
			for (const { name, version, integrity } of adds) {
				const reason = reasons.get(`${name}@${version}`);
				if (reason) log(`release-age: note ${tree}: ${name}@${version}: excepted, ${reason}`);
				byName.set(name, [...(byName.get(name) ?? []), { tree, version, integrity, reason }]);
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
			env: Object.fromEntries(
				Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_'))
			),
			encoding: 'utf8',
			maxBuffer: 64 * 1024 * 1024,
			// Or git's messages would also go to this process's own stderr.
			stdio: 'pipe'
		});
	// An unknown commit throws here, so below only the file itself can be missing.
	const commit = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
	return (Object.keys(FILES) as TreeName[]).map((tree) => {
		const { lockfile, settings, npmrc, manifest } = FILES[tree];
		const onBase = (path: string) =>
			git('ls-tree', '--name-only', commit, '--', path) === ''
				? null
				: git('show', `${commit}:${path}`);
		const now = (path: string) => readFileSync(join(root, path), 'utf8');
		const dir = dirname(manifest);
		// Relative to `dir`, and with -z never quoted.
		const tracked = git('-C', dir, 'ls-files', '-z').split('\0');
		return {
			tree,
			names: readdirSync(join(root, dir)),
			installed: tracked.filter((path) => INSTALLED.test(path)),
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
