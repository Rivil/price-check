// pnpm build:desktop [entry] [--require-address] [--outfile <file>] — bundles the
// Electron main process (spec c-1).
//
// One ESM file, dist-desktop/main.js (package.json `main`), platform node. Our own
// code is inlined, #lib/* included: those subpath imports point at .ts files, which
// Electron cannot load. Bare package imports stay external: `electron` is provided by
// Electron at runtime, and the adapter's build/handler.js loads node_modules at runtime
// anyway. It also means esbuild never resolves into node_modules, so a stray Yarn PnP
// manifest in a parent directory cannot fail the build.
//
// Refused imports, wherever in the graph they appear:
// - $app/* — SvelteKit virtual modules; they only exist inside the Kit build.
// - @libsql/*, libsql, drizzle-orm/libsql — a second libsql client in main would hold
//   its own handle on the DB file (and lock it on Windows). The server bundle owns
//   the only one.
//
// The report address (07-error-reporting c-12, c-13, decision address_injection) comes
// from the environment variable REPORT_ADDRESS_ENV and nowhere else, and goes into the
// bundle through an esbuild define. The release log is public, so nothing here prints
// the value or any part of it. Without one the define is '' and the app cannot send; a
// release build passes --require-address, which makes that a failure.
//
// Runs under Node type stripping: erasable syntax only, no $app/* imports.
import {
	build,
	type BuildOptions,
	type BuildResult,
	type Plugin,
	type StdinOptions
} from 'esbuild';
import { rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
	parseReportAddress,
	REPORT_ADDRESS_DEFINE,
	REPORT_ADDRESS_ENV
} from '../src/desktop/report-address.ts';

/** Repo root: every relative path below resolves against it, whatever the cwd. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_ENTRY = 'src/desktop/main.ts';
/** Must equal package.json `main`; build-desktop.spec pins the two together. */
export const OUTFILE = 'dist-desktop/main.js';
/** What esbuild's messages show where the report address would be. */
export const ADDRESS_STAND_IN = 'https://report-address-withheld.invalid';
export const USAGE = `usage: pnpm build:desktop [entry] [--require-address] [--outfile <file>]
The report address is read from ${REPORT_ADDRESS_ENV} only, never from an argument.`;

// esbuild filters are Go regexps: no lookaround.
const REFUSED = /^(\$app(\/|$)|@libsql\/|libsql(\/|$)|drizzle-orm\/libsql(\/|$))/;

function reason(path: string): string {
	return path.startsWith('$app')
		? 'SvelteKit virtual modules exist only inside the Kit build'
		: 'the server bundle owns the only libsql client';
}

const refuseServerOnlyImports: Plugin = {
	name: 'desktop-import-boundary',
	setup(b) {
		b.onResolve({ filter: REFUSED }, (args) => ({
			errors: [
				{ text: `'${args.path}' is not allowed in the desktop main bundle: ${reason(args.path)}` }
			]
		}));
	}
};

export type DesktopBuildInput = {
	/** Entry file relative to the repo root; ignored when stdin is given. */
	entry?: string;
	/** Inline entry source (spec fixtures); set resolveDir to the repo root. */
	stdin?: StdinOptions;
	/** false keeps the bundle in memory (result.outputFiles). */
	write?: boolean;
	/** Relative to the repo root; OUTFILE by default. */
	outfile?: string;
	/** Ignored with an address: esbuild's messages can quote a define's value. */
	logLevel?: BuildOptions['logLevel'];
	/** The report address to bake in. A failed build's error can quote it: never print one. */
	address?: string;
};

export function desktopBuildOptions(input: DesktopBuildInput = {}): BuildOptions {
	return {
		absWorkingDir: ROOT,
		...(input.stdin ? { stdin: input.stdin } : { entryPoints: [input.entry ?? DEFAULT_ENTRY] }),
		outfile: input.outfile ?? OUTFILE,
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node24',
		packages: 'external',
		external: ['electron'],
		plugins: [refuseServerOnlyImports],
		// Always set, so main never meets an undeclared name.
		define: { [REPORT_ADDRESS_DEFINE]: JSON.stringify(input.address ?? '') },
		write: input.write ?? true,
		logLevel: input.address ? 'silent' : (input.logLevel ?? 'silent')
	};
}

export function buildDesktop(input: DesktopBuildInput = {}): Promise<BuildResult> {
	return build(desktopBuildOptions(input));
}

type CliArgs = { entry: string; outfile: string; requireAddress: boolean };

/** Null for anything but the documented arguments. */
function parseCliArgs(argv: string[]): CliArgs | null {
	// An address given as the entry or the outfile would be printed as a path.
	if (argv.some((arg) => arg.includes('://'))) return null;
	let parsed;
	try {
		parsed = parseArgs({
			args: argv,
			allowPositionals: true,
			options: { 'require-address': { type: 'boolean' }, outfile: { type: 'string' } }
		});
	} catch {
		// Dropped: its message quotes the argument, which may be an address. The caller
		// prints the usage instead.
		return null;
	}
	const { values, positionals } = parsed;
	if (positionals.length > 1) return null;
	const entry = positionals[0] ?? DEFAULT_ENTRY;
	const outfile = values.outfile ?? OUTFILE;
	// runCli may delete the outfile.
	if (resolve(ROOT, entry) === resolve(ROOT, outfile)) return null;
	return { entry, outfile, requireAddress: values['require-address'] ?? false };
}

/** Builds and returns the exit code. Takes the address out of env. */
export async function runCli(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
	// A secret often ends in a newline; parseReportAddress judges the trimmed text too.
	const address = (env[REPORT_ADDRESS_ENV] ?? '').trim();
	// esbuild is a child process, which would inherit it.
	delete env[REPORT_ADDRESS_ENV];

	const args = parseCliArgs(argv);
	if (!args) {
		console.error(USAGE);
		return 1;
	}
	const { entry, outfile, requireAddress } = args;

	if (requireAddress || address) {
		// If this build fails, an earlier bundle, with another address or none, must not be
		// packaged as its result. A build that has nothing to do with the address leaves the
		// old bundle when it fails, as it always has.
		try {
			rmSync(resolve(ROOT, outfile), { force: true });
		} catch (err) {
			console.error(`build:desktop: cannot replace ${outfile}: ${(err as Error).message}`);
			return 1;
		}
	}
	if (requireAddress && !address) {
		console.error(
			`build:desktop: ${REPORT_ADDRESS_ENV} is not set, and --require-address needs it`
		);
		return 1;
	}
	if (address && !parseReportAddress(address)) {
		console.error(`build:desktop: ${REPORT_ADDRESS_ENV} is set, but not to a valid report address`);
		return 1;
	}

	try {
		// 'warning' prints esbuild's own diagnostics, errors included. They can quote a
		// define's value ("will never evaluate to ..."), so with an address this pass has a
		// stand-in and writes nothing, and the pass that has the address prints nothing.
		await build({
			...desktopBuildOptions({
				entry,
				outfile,
				address: address && ADDRESS_STAND_IN,
				write: !address
			}),
			logLevel: 'warning'
		});
	} catch {
		// Dropped: esbuild prints its own errors at this log level.
		return 1;
	}
	if (address) {
		try {
			await buildDesktop({ entry, outfile, address });
		} catch {
			// Dropped, and the user is told so: this error can quote the address.
			console.error(
				`build:desktop: the build failed with ${REPORT_ADDRESS_ENV} filled in; esbuild's message is withheld because it can quote the value`
			);
			return 1;
		}
	}
	console.log(`build:desktop: ${entry} -> ${outfile}${address ? ', with a report address' : ''}`);
	return 0;
}

// import.meta.main is missing on Node < 24.2; fall back to argv.
const isEntry =
	import.meta.main ??
	(process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntry) process.exitCode = await runCli(process.argv.slice(2), process.env);
