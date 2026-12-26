// Launches the real Electron app for the desktop e2e specs (spec c-1, c-5, c-8):
// Playwright's _electron on the repo root, whose package.json main is the built
// dist-desktop/main.js, against the built SvelteKit server in build/. Run
// `pnpm test:e2e:desktop`, which builds both first.
//
// Every launch is isolated: its own temp userData (PRICE_CHECK_USER_DATA), its own
// temp cwd and XDG_CONFIG_HOME, and an env built from an allowlist, never a
// process.env spread, so a developer's DATABASE_URL, key or ORIGIN can never reach
// the app and the developer's real userData is never opened. The scheduler is off
// (SCHEDULER_DISABLED=1) unless a spec asks for 'unsupported-only', which refuses to
// launch while the userData DB holds any watch a shop adapter would fetch (r-01).
//
// Notifications: a launch with notify: 'record' (or 'unsupported') sets
// PRICE_CHECK_E2E_NOTIFY, so the unpackaged app swaps Electron's Notification class
// for the seam's recorder (src/desktop/notify-seam.ts) on every OS: no notification
// daemon, no OS prompt. recordedNotifications and clickNotification reach it through
// electronApp.evaluate. Without the option the variable is unset and the real class
// is in use.
//
// Windows: the test process never opens a userData DB itself. A libsql handle in
// this process keeps the file locked after close(), so removing the temp dir fails
// with EPERM; seed-child.ts does the DB work in a process that has exited before
// any rmSync. And app.process() is Playwright's cmd wrapper there, so a kill takes
// the whole tree (taskkill /T /F), not just the wrapper.
//
// Error reports (07-error-reporting c-1, c-13, decision e2e_address_override): a launch
// with reportAddress sets PRICE_CHECK_REPORT_OVERRIDE, which points the unpackaged app
// at a fake report server. The launcher refuses any address that is not a report
// address on 127.0.0.1, so no test can send anywhere else. No test may consent in a
// build that carries the real address either, so before anything starts the launcher
// also refuses when PRICE_CHECK_REPORT_ADDRESS is set in its own environment (the
// suite's build would have baked it in) or when the bundle holds anything of the
// address's shape (REPORT_ADDRESS_SHAPE, tested as a boolean). Every refusal names
// the variable or the file and never the value: the CI log is public.
//
// The fallback browser (08-browser-fallback c-4, r-01): a launch with browserOrigin sets
// PRICE_CHECK_E2E_BROWSER_ORIGIN, so the unpackaged app's fallback browser loads only
// that origin and refuses every Amazon host (src/desktop/browser-seam.ts). The launcher
// refuses anything but exactly http://127.0.0.1:<port>, through the seam's own check,
// before anything starts. With it set, the launch also passes Chromium's
// --host-resolver-rules (HOST_RESOLVER_RULES), so every host but 127.0.0.1 resolves to
// NOTFOUND: a page's preconnect and DNS prefetch open connections that the policy's
// onBeforeRequest never sees, and those must not reach a real host either. Without
// browserOrigin neither the variable nor the switch is passed.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron, type ElectronApplication, type Page } from '@playwright/test';
import { defaultRegistry } from '../../src/lib/server/shops/index.ts';
import { DB_FILE_NAME, KEY_FILE_NAME } from '../../src/desktop/app-paths.ts';
import { BROWSER_TEST_ORIGIN_ENV, takeBrowserTestOrigin } from '../../src/desktop/browser-seam.ts';
import {
	E2E_NOTIFICATIONS_KEY,
	E2E_NOTIFY_ENV,
	type ShownNotification
} from '../../src/desktop/notify-seam.ts';
import {
	parseReportAddress,
	REPORT_ADDRESS_ENV,
	REPORT_ADDRESS_SHAPE,
	REPORT_OVERRIDE_ENV
} from '../../src/desktop/report-address.ts';

// resolve() drops the trailing separator fileURLToPath keeps for a directory URL. On
// Windows a trailing backslash breaks Playwright's shell quoting of the app path:
// Electron then shows a modal "cannot find app" box and the launch times out.
export const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SEED_CHILD = join(REPO_ROOT, 'e2e', 'desktop', 'seed-child.ts');
export const MAIN_JS = join(REPO_ROOT, 'dist-desktop', 'main.js');
export const HANDLER_JS = join(REPO_ROOT, 'build', 'handler.js');
export {
	BROWSER_TEST_ORIGIN_ENV,
	DB_FILE_NAME,
	E2E_NOTIFY_ENV,
	KEY_FILE_NAME,
	REPORT_ADDRESS_ENV,
	REPORT_OVERRIDE_ENV
};

/** The only variables taken from this process: enough to run Electron on every OS. */
export const INHERITED_ENV = [
	'PATH',
	'HOME',
	'SystemRoot',
	'TEMP',
	'TMP',
	'USERPROFILE',
	'APPDATA',
	'LOCALAPPDATA',
	'DISPLAY',
	'XAUTHORITY',
	'XDG_RUNTIME_DIR'
] as const;

/** The command line Electron gets: the app path, then any extra arguments. */
export function electronArgs(extra: string[] = []): string[] {
	return [REPO_ROOT, ...extra];
}

/**
 * Chromium switches every launch and relaunch adds after electronArgs. On macOS,
 * --use-mock-keychain gives safeStorage a test keychain (06-remediate-security
 * c-24): the alerts key is still wrapped, but the login keychain is never touched
 * and no access prompt can hang a run.
 */
export function platformSwitches(platform: NodeJS.Platform = process.platform): string[] {
	return platform === 'darwin' ? ['--use-mock-keychain'] : [];
}

/**
 * Chromium's host resolver rules for a launch with browserOrigin: every host resolves to
 * NOTFOUND except 127.0.0.1, so nothing a fixture page names can be connected to.
 */
export const HOST_RESOLVER_RULES = 'MAP * ~NOTFOUND , EXCLUDE 127.0.0.1';

/** The switches a launch with `browserOrigin` adds after platformSwitches; none without. */
export function browserSwitches(browserOrigin: string | undefined): string[] {
	return browserOrigin === undefined ? [] : [`--host-resolver-rules=${HOST_RESOLVER_RULES}`];
}

/**
 * The tree kill for `pid` on `platform`, or undefined where a plain SIGKILL to the
 * process is enough. On win32 the launched process is a cmd wrapper around Electron.
 */
export function treeKillCommand(
	pid: number | undefined,
	platform: NodeJS.Platform = process.platform
): { file: string; args: string[] } | undefined {
	if (platform !== 'win32' || pid === undefined) return undefined;
	return { file: 'taskkill', args: ['/pid', String(pid), '/T', '/F'] };
}

/**
 * Runs seed-child.ts in its own Node process and resolves with its stdout once it
 * has exited, so any DB handle it opened is gone with it.
 */
function runSeedChild(args: string[]): Promise<string> {
	return new Promise((done, fail) => {
		execFile(
			process.execPath,
			[SEED_CHILD, ...args],
			{ cwd: REPO_ROOT, windowsHide: true },
			(error, stdout, stderr) => {
				if (error) fail(new Error(`seed-child ${args[0]} failed: ${error.message}\n${stderr}`));
				else done(stdout);
			}
		);
	});
}

/** A watch row as the specs seed it. */
export type SeedWatch = {
	id: string;
	shop: string;
	productId: string;
	canonicalUrl: string;
	title?: string;
};

/**
 * Inserts `watches` into the userData DB from a child process, migrating it first
 * when `migrate` is set (a userData no app has opened yet).
 */
export async function insertWatches(
	userData: string,
	watches: SeedWatch[],
	{ migrate = false }: { migrate?: boolean } = {}
): Promise<void> {
	await runSeedChild(['insert', userData, JSON.stringify({ migrate, watches })]);
}

/** A migrated DB in `userData` holding one watch per URL, written by a child process. */
export async function seedWatches(userData: string, urls: string[]): Promise<void> {
	const watches = urls.map((canonicalUrl, i) => ({
		id: `w${i}`,
		shop: 'e2e',
		productId: `p${i}`,
		canonicalUrl
	}));
	await insertWatches(userData, watches, { migrate: true });
}

/**
 * A migrated DB in `userData` holding `watch`, blocked by a captcha met just now, and the
 * wait for the user on its page, written by a child process. Launch it with the scheduler
 * off, and start no check in it once the captcha is solved: a check's plain request
 * would go to the live shop (r-01).
 */
export async function seedCaptchaWait(userData: string, watch: SeedWatch): Promise<void> {
	await runSeedChild(['captcha', userData, JSON.stringify({ watch })]);
}

/** Sets lastCheckedAt on the given watches, from a child process. */
export async function ageLastChecks(userData: string, ids: string[], at: Date): Promise<void> {
	await runSeedChild(['age', userData, JSON.stringify({ ids, at: at.getTime() })]);
}

/**
 * A v0.1.5 install in `userData`, written by a child process: a migrated DB with an
 * SMTP channel sealed under `key` (32 bytes), and alerts.key holding `key` as raw
 * base64, the form v0.1.5 wrote before keys were wrapped with safeStorage.
 */
export async function seedV015(
	userData: string,
	key: Buffer,
	smtp: Record<string, string>
): Promise<void> {
	await runSeedChild(['v015', userData, JSON.stringify({ key: key.toString('base64'), smtp })]);
}

/** Stored rows as JSON (dates as ISO strings, channel config still encrypted). */
export type DbSnapshot = {
	watches: Record<string, unknown>[];
	channels: Record<string, unknown>[];
	/** The captchas that wait for the user. */
	waits: Record<string, unknown>[];
};

/** Every watch, alert channel and waiting captcha in the userData DB, read by a child process. */
export async function dbSnapshot(userData: string): Promise<DbSnapshot> {
	return JSON.parse(await runSeedChild(['snapshot', userData])) as DbSnapshot;
}

/** Every watch URL in the userData DB, read by a child process; [] without a DB. */
export async function watchUrls(userData: string): Promise<string[]> {
	if (!existsSync(join(userData, DB_FILE_NAME))) return [];
	const urls: unknown = JSON.parse(await runSeedChild(['urls', userData]));
	if (!Array.isArray(urls) || !urls.every((url) => typeof url === 'string')) {
		throw new Error(`seed-child urls: not a string array: ${JSON.stringify(urls)}`);
	}
	return urls;
}

/** Printed by src/desktop/main.ts once its server is up. */
const LISTENING = /^\[desktop\] listening on (http:\/\/127\.0\.0\.1:(\d+))\s*$/m;

const DEFAULT_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 15_000;

/** A fresh temp dir, its path resolved (macOS /var is /private/var) so comparisons hold. */
export function makeTempDir(prefix: string): string {
	return realpathSync(mkdtempSync(join(tmpdir(), `price-check-e2e-${prefix}-`)));
}

export type SchedulerMode = 'disabled' | 'unsupported-only';

/** The notification seam's mode: 'record' shows nothing and records; 'unsupported' also fails isSupported(). */
export type NotifyMode = 'record' | 'unsupported';

export type DesktopEnvInput = {
	userData: string;
	/** XDG_CONFIG_HOME, so a Linux autostart entry could only land in a temp dir. */
	configHome: string;
	scheduler?: SchedulerMode;
	/** Unset by default: the app uses Electron's real Notification class. */
	notify?: NotifyMode;
	/**
	 * A PEM file the app's Node trusts on top of the system CAs (NODE_EXTRA_CA_CERTS),
	 * so a test SMTP server signed by the test CA verifies. Unset by default.
	 */
	caFile?: string;
	/**
	 * A fake report server's address on 127.0.0.1, set as REPORT_OVERRIDE_ENV. Unset by
	 * default: the app then has no report address and never asks.
	 */
	reportAddress?: string;
	/**
	 * The fallback browser's fixture origin, exactly http://127.0.0.1:<port>, set as
	 * BROWSER_TEST_ORIGIN_ENV. Unset by default: no browser load may then happen at all.
	 */
	browserOrigin?: string;
};

/**
 * Throws unless `origin` is exactly http://127.0.0.1:<port>, by the seam's own check, so
 * the launcher and the app accept the same values. The message never quotes the origin.
 */
export function assertLoopbackBrowserOrigin(origin: string): void {
	try {
		takeBrowserTestOrigin({ [BROWSER_TEST_ORIGIN_ENV]: origin }, false);
	} catch {
		throw new Error(
			`launchDesktop: refused, browserOrigin (${BROWSER_TEST_ORIGIN_ENV}) is not exactly http://127.0.0.1:<port>`
		);
	}
}

/**
 * Throws unless `address` is a report address whose reports go to 127.0.0.1. The app
 * would also take [::1]; the harness takes only the one host its fake server uses.
 * The message never quotes the address.
 */
export function assertLoopbackReportAddress(address: string): void {
	const parsed = parseReportAddress(address);
	if (parsed === null || new URL(parsed.endpoint).hostname !== '127.0.0.1') {
		throw new Error(
			`launchDesktop: refused, reportAddress (${REPORT_OVERRIDE_ENV}) is not a report address on 127.0.0.1`
		);
	}
}

/**
 * Throws, before anything starts, when a launch could run a build that carries a real
 * report address: REPORT_ADDRESS_ENV set in `env` at all, or `bundle` holding text of
 * the address's shape. A bundle that cannot be read is refused too. The messages name
 * the variable or the file, never what either holds.
 */
export function assertNoRealReportAddress(env: NodeJS.ProcessEnv, bundle: string): void {
	if (env[REPORT_ADDRESS_ENV] !== undefined) {
		throw new Error(
			`launchDesktop: refused, ${REPORT_ADDRESS_ENV} is set in this environment; unset it and rebuild`
		);
	}
	let text: string;
	try {
		text = readFileSync(bundle, 'utf8');
	} catch (error) {
		// The fs error quotes the path only, never the file's contents.
		const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'unknown';
		throw new Error(`launchDesktop: refused, ${bundle} could not be read (${code})`, {
			cause: error
		});
	}
	if (REPORT_ADDRESS_SHAPE.test(text)) {
		throw new Error(
			`launchDesktop: refused, ${bundle} holds a report address; rebuild it without ${REPORT_ADDRESS_ENV}`
		);
	}
}

/** The launched app's whole environment: the allowlist plus the harness's own settings. */
export function desktopEnv({
	userData,
	configHome,
	scheduler = 'disabled',
	notify,
	caFile,
	reportAddress,
	browserOrigin
}: DesktopEnvInput): Record<string, string> {
	if (reportAddress !== undefined) assertLoopbackReportAddress(reportAddress);
	if (browserOrigin !== undefined) assertLoopbackBrowserOrigin(browserOrigin);
	const env: Record<string, string> = {};
	for (const name of INHERITED_ENV) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	env.PRICE_CHECK_USER_DATA = userData;
	env.XDG_CONFIG_HOME = configHome;
	// A launched app must never check a real shop (r-01).
	if (scheduler !== 'unsupported-only') env.SCHEDULER_DISABLED = '1';
	if (notify !== undefined) env[E2E_NOTIFY_ENV] = notify;
	if (caFile !== undefined) env.NODE_EXTRA_CA_CERTS = caFile;
	if (reportAddress !== undefined) env[REPORT_OVERRIDE_ENV] = reportAddress;
	if (browserOrigin !== undefined) env[BROWSER_TEST_ORIGIN_ENV] = browserOrigin;
	return env;
}

/**
 * Throws unless every watch in the userData DB is a URL no shop adapter claims, so
 * a scheduler pass can only record 'unsupported' failures, never fetch (r-01). A
 * userData with no DB yet holds no watches.
 */
export async function assertOnlyUnsupportedWatches(userData: string): Promise<void> {
	const urls = await watchUrls(userData);
	const fetchable = urls.filter((url) => defaultRegistry.identify(url).kind !== 'unsupported');
	if (fetchable.length > 0) {
		throw new Error(
			`launchDesktop: scheduler 'unsupported-only' refused, the DB holds shop URLs: ${fetchable.join(', ')}`
		);
	}
}

export type LaunchOptions = {
	/** Defaults to a fresh temp dir, removed on close. A given dir is left in place. */
	userData?: string;
	/** Defaults to a fresh temp dir, removed on close. A given dir is left in place. */
	cwd?: string;
	/** Extra command-line arguments, e.g. '--login-launch'. */
	args?: string[];
	scheduler?: SchedulerMode;
	/** Swaps in the notification recorder (see the header); unset uses the real class. */
	notify?: NotifyMode;
	/** How long to wait for the listening line. */
	timeoutMs?: number;
	/** Extra CA PEM file for the app's TLS (see DesktopEnvInput.caFile). */
	caFile?: string;
	/** A fake report server on 127.0.0.1 (see DesktopEnvInput.reportAddress). */
	reportAddress?: string;
	/** The fallback browser's fixture origin on 127.0.0.1 (see DesktopEnvInput.browserOrigin). */
	browserOrigin?: string;
	/**
	 * The bundle the report address check reads; MAIN_JS by default. Electron always runs
	 * MAIN_JS (package.json main): only harness.e2e sets this, to a temp copy built with
	 * an address, to prove that the check refuses one.
	 */
	bundle?: string;
};

export type DesktopApp = {
	app: ElectronApplication;
	userData: string;
	cwd: string;
	/** http://127.0.0.1:<port>, from the listening line. */
	origin: string;
	port: number;
	/** The environment the app was launched with. */
	env: Record<string, string>;
	/** The arguments handed to electron.launch, before platformSwitches. */
	args: string[];
	/** The switches handed to electron.launch after args: platformSwitches, then browserSwitches. */
	switches: string[];
	/** Everything the app wrote to stdout and stderr so far. */
	output(): string;
	/** CSP violations every window has reported so far, as '<directive> <blocked URI>'. */
	cspViolations(): string[];
	/** Forgets the violations seen so far: for a spec that causes them on purpose. */
	clearCspViolations(): void;
	/**
	 * Quits through the app (Playwright's close calls app.quit()), waits for the
	 * process to exit and removes the temp dirs this launch created. Kills the
	 * process and throws if it outlives the deadline. Then throws if any window
	 * reported a CSP violation, so every desktop test gates on zero (c-23). Safe to
	 * call twice.
	 */
	close(): Promise<void>;
};

function collectOutput(child: ChildProcess): () => string {
	let text = '';
	const append = (chunk: Buffer | string) => {
		text += chunk.toString();
	};
	child.stdout?.on('data', append);
	child.stderr?.on('data', append);
	return () => text;
}

const tail = (text: string) => text.split(/\r?\n/).slice(-40).join('\n');

/** Resolves with the origin and port once `output` shows the listening line. */
function waitForListening(
	child: ChildProcess,
	output: () => string,
	timeoutMs: number
): Promise<{ origin: string; port: number }> {
	return new Promise((done, fail) => {
		const check = () => {
			const match = LISTENING.exec(output());
			if (!match) return;
			cleanup();
			done({ origin: match[1], port: Number(match[2]) });
		};
		const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
			cleanup();
			fail(
				new Error(
					`launchDesktop: the app exited (code ${code}, signal ${signal}) before listening:\n${tail(output())}`
				)
			);
		};
		const timer = setTimeout(() => {
			cleanup();
			fail(new Error(`launchDesktop: no listening line after ${timeoutMs}ms:\n${tail(output())}`));
		}, timeoutMs);
		const cleanup = () => {
			clearTimeout(timer);
			child.stdout?.off('data', check);
			child.stderr?.off('data', check);
			child.off('exit', onExit);
		};
		child.stdout?.on('data', check);
		child.stderr?.on('data', check);
		child.once('exit', onExit);
		check();
	});
}

function exited(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((done) => child.once('exit', () => done()));
}

/** Kills `child` and everything it started (see treeKillCommand), then waits for its exit. */
async function killTree(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const tree = treeKillCommand(child.pid);
	if (tree) {
		await new Promise<void>((done) => {
			// A failed taskkill falls through to the plain kill below.
			execFile(tree.file, tree.args, { windowsHide: true }, () => done());
		});
	}
	if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
	await exited(child);
}

function assertBuilt(): void {
	for (const file of [MAIN_JS, HANDLER_JS]) {
		if (!existsSync(file)) {
			throw new Error(`launchDesktop: ${file} is missing; run pnpm test:e2e:desktop (it builds)`);
		}
	}
}

/** What a window's CSP listener logs: this marker, the directive and the blocked URI. */
export const CSP_VIOLATION_MARKER = '[e2e-csp-violation]';
/** Chromium's own console line for a CSP violation. */
const NATIVE_CSP = /Content Security Policy|Refused to (?:load|execute|apply|connect|frame|run)/;

/**
 * Logs every securitypolicyviolation in the document through the console, once per
 * document however often it is installed (the init script and the live-window
 * install below can both reach the first page).
 */
export const CSP_LISTENER = `(() => {
	if (window.__e2eCspListener) return;
	window.__e2eCspListener = true;
	document.addEventListener('securitypolicyviolation', (event) => {
		console.warn(${JSON.stringify(CSP_VIOLATION_MARKER)} + ' ' + event.effectiveDirective + ' ' + event.blockedURI);
	}, true);
})();`;

export type CspRecord = { violations: string[]; native: string[] };

/**
 * Records CSP violations from every window, from the first page on: an init script
 * for each new document, the listener added to any window already open, and a
 * console matcher for Chromium's own violation lines in case a listener missed one.
 */
async function recordCsp(app: ElectronApplication): Promise<CspRecord> {
	const record: CspRecord = { violations: [], native: [] };
	await app.context().addInitScript({ content: CSP_LISTENER });
	const attach = (page: Page) => {
		recordCspConsole(page, record);
		// A window that loaded before the init script was registered.
		page.evaluate(CSP_LISTENER).catch(() => {
			// The page closed or navigated mid-install: its next document gets the init script.
		});
	};
	app.on('window', attach);
	for (const page of app.windows()) attach(page);
	return record;
}

/** Adds `page`'s CSP console lines (the listener's and Chromium's own) to `record`. */
export function recordCspConsole(page: Page, record: CspRecord): void {
	page.on('console', (message) => {
		const text = message.text();
		if (text.startsWith(CSP_VIOLATION_MARKER)) {
			record.violations.push(text.slice(CSP_VIOLATION_MARKER.length).trim());
		} else if (NATIVE_CSP.test(text)) {
			record.native.push(text);
		}
	});
}

/** Throws naming every CSP violation a launch recorded. */
function assertNoCspViolations(record: CspRecord): void {
	// A native line with no listener record means the listener missed it: still a failure.
	const seen = record.violations.length > 0 ? record.violations : record.native;
	if (seen.length > 0) {
		throw new Error(`launchDesktop: CSP violation(s) in the app's windows:\n${seen.join('\n')}`);
	}
}

/** Launches the app and waits until its server is listening. */
export async function launchDesktop(options: LaunchOptions = {}): Promise<DesktopApp> {
	assertBuilt();
	// Before any dir is made or anything starts (see the header).
	assertNoRealReportAddress(process.env, options.bundle ?? MAIN_JS);
	if (options.reportAddress !== undefined) assertLoopbackReportAddress(options.reportAddress);
	if (options.browserOrigin !== undefined) assertLoopbackBrowserOrigin(options.browserOrigin);
	const scheduler = options.scheduler ?? 'disabled';
	const owned: string[] = [];
	const own = (prefix: string) => {
		const dir = makeTempDir(prefix);
		owned.push(dir);
		return dir;
	};
	const removeOwned = () => {
		for (const dir of owned) rmSync(dir, { recursive: true, force: true });
	};

	let app: ElectronApplication | undefined;
	try {
		const userData = options.userData ?? own('userdata');
		const cwd = options.cwd ?? own('cwd');
		const configHome = own('xdg-config');
		// Before anything starts: a refused launch must never reach Electron.
		if (scheduler === 'unsupported-only') await assertOnlyUnsupportedWatches(userData);
		const env = desktopEnv({
			userData,
			configHome,
			scheduler,
			notify: options.notify,
			caFile: options.caFile,
			reportAddress: options.reportAddress,
			browserOrigin: options.browserOrigin
		});
		const args = electronArgs(options.args);
		const switches = [...platformSwitches(), ...browserSwitches(options.browserOrigin)];

		app = await _electron.launch({
			args: [...args, ...switches],
			cwd,
			env,
			// Keep Chromium's sandbox on Linux too: Playwright would otherwise add --no-sandbox.
			chromiumSandbox: true,
			timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS
		});
		const child = app.process();
		const output = collectOutput(child);
		const csp = await recordCsp(app);
		const { origin, port } = await waitForListening(
			child,
			output,
			options.timeoutMs ?? DEFAULT_TIMEOUT_MS
		);

		const launched = app;
		let closing: Promise<void> | undefined;
		const close = () => {
			closing ??= (async () => {
				try {
					await quit(launched, child, output);
				} finally {
					removeOwned();
				}
				assertNoCspViolations(csp);
			})();
			return closing;
		};
		return {
			app: launched,
			userData,
			cwd,
			origin,
			port,
			env,
			args,
			switches,
			output,
			close,
			cspViolations: () => [...csp.violations],
			clearCspViolations: () => {
				csp.violations.length = 0;
				csp.native.length = 0;
			}
		};
	} catch (error) {
		if (app) await killTree(app.process());
		removeOwned();
		throw error;
	}
}

/**
 * `child` is the process captured at launch: once it has exited (a spec quit the app
 * itself), Playwright may have disposed `app`, and app.process() then throws on
 * Windows, so a gone process is left as it is.
 */
async function quit(
	app: ElectronApplication,
	child: ChildProcess,
	output: () => string
): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<'timeout'>((done) => {
		timer = setTimeout(() => done('timeout'), CLOSE_TIMEOUT_MS);
	});
	const outcome = await Promise.race([app.close().then(() => 'closed' as const), deadline]);
	clearTimeout(timer);
	if (outcome === 'timeout') {
		await killTree(child);
		throw new Error(
			`launchDesktop: the app did not quit within ${CLOSE_TIMEOUT_MS}ms:\n${tail(output())}`
		);
	}
	await exited(child);
}

/** The seam's registry key, passed into evaluate: a Symbol cannot cross into it. */
const NOTIFICATIONS_KEY = E2E_NOTIFICATIONS_KEY.description ?? '';

/**
 * Every notification the app has shown so far, in order, as the seam recorded them.
 * Throws if the recorder is not installed (a launch without notify: 'record').
 */
export async function recordedNotifications(
	app: ElectronApplication
): Promise<ShownNotification[]> {
	return app.evaluate((_electron, key) => {
		const records = (globalThis as Record<symbol, { shown: ShownNotification[] } | undefined>)[
			Symbol.for(key)
		];
		if (!records) throw new Error('no e2e notification recorder: launch with notify set');
		return records.shown.map(({ title, body }) => ({ title, body }));
	}, NOTIFICATIONS_KEY);
}

/** Clicks the index-th shown notification, as the user clicking it in the OS would. */
export async function clickNotification(app: ElectronApplication, index: number): Promise<void> {
	await app.evaluate(
		async (_electron, { key, index }) => {
			const records = (
				globalThis as Record<symbol, { click(i: number): Promise<void> } | undefined>
			)[Symbol.for(key)];
			if (!records) throw new Error('no e2e notification recorder: launch with notify set');
			await records.click(index);
		},
		{ key: NOTIFICATIONS_KEY, index }
	);
}

/** Whether the seam's recorder global exists in the app's main process. */
export async function hasNotificationRecorder(app: ElectronApplication): Promise<boolean> {
	return app.evaluate(
		(_electron, key) => (globalThis as Record<symbol, unknown>)[Symbol.for(key)] !== undefined,
		NOTIFICATIONS_KEY
	);
}

export type SecondInstance = {
	child: ChildProcess;
	/** Resolves when the process exits. */
	exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	output(): string;
	/** Kills it if still running and waits for the exit. */
	kill(): Promise<void>;
};

/**
 * Starts the app again on `first`'s userData, env and switches, outside Playwright, as a
 * user relaunching it would. The single-instance lock should make it exit at once.
 */
export function spawnSecondInstance(first: DesktopApp, args: string[] = []): SecondInstance {
	assertBuilt();
	const binary = createRequire(import.meta.url)('electron') as string;
	const child = spawn(binary, [...electronArgs(args), ...first.switches], {
		cwd: first.cwd,
		env: first.env,
		stdio: ['ignore', 'pipe', 'pipe']
	});
	const output = collectOutput(child);
	const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
		child.once('exit', (code, signal) => done({ code, signal }));
	});
	return {
		child,
		exit,
		output,
		async kill() {
			if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
			await exit;
		}
	};
}

export type RawResponse = {
	status: number;
	headers: Record<string, string | string[] | undefined>;
	body: string;
};

export type RawRequest = {
	method?: string;
	path?: string;
	/** Sent as given, Host included: nothing is derived from the URL. */
	headers?: Record<string, string>;
	body?: string;
	/**
	 * Fail once this long has passed without the whole response, and destroy the
	 * request: a server that accepts but never answers would otherwise hold the caller
	 * until its test times out. Unset waits as long as the server takes.
	 */
	timeoutMs?: number;
};

/**
 * One request over plain node:http to 127.0.0.1:<port>, with full control of the
 * Host and Origin headers, as a foreign client or a rebinding page would send them.
 */
export function rawRequest(port: number, req: RawRequest = {}): Promise<RawResponse> {
	return new Promise((resolveResponse, rejectResponse) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const done = (response: RawResponse) => {
			clearTimeout(timer);
			resolveResponse(response);
		};
		const fail = (error: unknown) => {
			clearTimeout(timer);
			rejectResponse(error);
		};
		const outgoing = request(
			{
				host: '127.0.0.1',
				port,
				method: req.method ?? 'GET',
				path: req.path ?? '/',
				headers: req.headers,
				setHost: req.headers?.host === undefined && req.headers?.Host === undefined,
				agent: false
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on('data', (chunk: Buffer) => chunks.push(chunk));
				res.on('end', () =>
					done({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString('utf8')
					})
				);
				res.on('error', fail);
			}
		);
		outgoing.on('error', fail);
		if (req.timeoutMs !== undefined) {
			const ms = req.timeoutMs;
			timer = setTimeout(() => {
				const error = new Error(
					`rawRequest: no complete response from 127.0.0.1:${port}${req.path ?? '/'} within ${ms}ms`
				);
				// Rejected here, not left to the 'error' events destroy() emits: which stream
				// gets one depends on whether the response had begun.
				fail(error);
				outgoing.destroy(error);
			}, ms);
		}
		if (req.body !== undefined) outgoing.write(req.body);
		outgoing.end();
	});
}
