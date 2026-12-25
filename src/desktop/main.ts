// The Electron main entry (spec c-1, c-7): the one module that imports electron's
// values (boundary.spec pins that). It wires the real Electron objects into the
// lifecycle and the window, tray, login-item, key and server modules; every
// decision lives in those modules, not here.
//
// Bundled by scripts/build-desktop.ts to dist-desktop/main.js (package.json main),
// so the app root is one level above this file at runtime, and the SvelteKit server
// is adapter-node's build/handler.js under it. The handler is imported at runtime by
// loadAdapterHandler, only after the desktop env and cwd are in place: a static
// import would run the server's module-level env reads against the user's shell.
//
// The desktop notifier is built here, before startup, and published on the notify
// bridge by loadAdapterHandler ahead of that import. Its clicks route to the window
// through runDesktop. The e2e seam reads PRICE_CHECK_E2E_NOTIFY from the user's env
// now, before loadAdapterHandler swaps process.env for the server's.
//
// The server runs in serverCwdFor(APP_ROOT): the repo root unpackaged, the
// app.asar.unpacked sibling packaged (chdir into app.asar would throw ENOTDIR). That
// folder holds only libsql's native binaries: migrate.ts reads drizzle/ back inside
// app.asar, and the handler and the tray icons are read from APP_ROOT.
//
// Updates (05-release c-5, c-6; decision update_flow) run only when app.isPackaged:
// the updater is built with the same notifier, its onReady shows the tray's 'Restart
// to update', and once startup has finished it starts checking and is published for
// the packaged e2e suite. An unpackaged run (pnpm dev, the e2e suite) builds no
// updater and publishes no handle. The feed comes only from app-update.yml.
// PRICE_CHECK_PREDECESSOR_PID (set by the version an update replaced) is read and
// removed now, before loadAdapterHandler swaps process.env for the server's.
// runDesktop gets process.platform and Electron's native autoUpdater (Squirrel.Mac):
// on macOS, quit waits for it to stage a handed-over update before exiting.
//
// The alerts key file is wrapped by Electron's safeStorage where it has a real OS
// backend (alerts-key.ts; 06-remediate-security c-24, c-25), so every launch hands
// it to loadOrCreateAlertsKey.
//
// The session gate (06-remediate-security c-3; decision session_secret): one secret
// is made per launch and held only in this module's memory, never in process.env or
// argv, where the server's env, a child process or a crash report could carry it. The
// server is started with it, and startServer awaits session.defaultSession.cookies.set
// for its cookie before resolving. runDesktop shows the window only once startServer
// has resolved, and every window uses the default session, so the window's first
// request already carries the cookie. A rejected cookies.set closes the server and
// fails startup: no window opens without the cookie.
//
// '[desktop] listening on http://127.0.0.1:<port>' is printed once the server is up
// and the cookie set: the desktop e2e harness reads it to find the per-launch port.
//
// Test-only output capture (05-release t-30): electron-updater starts the updated
// AppImage with stdio 'ignore', so the packaged update test cannot see what it printed
// or why it exited. When PRICE_CHECK_E2E_OUTPUT_CAPTURE names an absolute file, this
// process appends to it, as JSON lines, its start (ppid, argv), every stdout and
// stderr write, any uncaught error and its exit code (startOutputCapture);
// scripts/process-probe.ts reads them back. The variable is read and removed first
// thing, so the server's env never carries it, and put back only for the hand-over to
// the installer (withCaptureHandOver), so the version an update starts captures too.
// A packaged Electron drops NODE_OPTIONS but --max-http-header-size and --http-parser
// (Electron 45's environment-variables docs), so a --require preload cannot do this.
// Unset (every real launch), nothing is hooked and the updater is passed as is.
//
// Test-only control channel (06-remediate-security c-22, c-27; decision
// cli_inspect_fuse): the shipped app has the Node inspector fuse off, so the packaged
// e2e suites drive main through e2e-control.ts instead. PRICE_CHECK_E2E_CONTROL_DIR is
// read and removed with the capture variable, before loadAdapterHandler swaps
// process.env for the server's; set, the channel starts answering from this launch's
// objects (controlHandlers), and the variable is put back only for the hand-over to the
// installer (withControlHandOver). Its appGet reaches this launch's server with the
// session cookie, so the secret never leaves this process. Unset (every real launch),
// no channel starts at all.
// The version an update starts answers too on Linux, where electron-updater spawns it
// with this env. On Windows it does not: the NSIS installer inherits the variable but
// starts the app through Explorer (StartApp's ExecShellAsUser), so that version gets
// Explorer's env and starts no channel. The same holds for the capture and predecessor
// variables, which an installer-started version never sees on Windows.
//
// Error reports (07-error-reporting c-1, c-3, c-4, c-10, c-11, c-13): the report address
// is resolved with the other read-and-delete variables (report-address.ts), so the test
// override PRICE_CHECK_REPORT_OVERRIDE is gone from process.env before the server's env
// is built from it. A release build bakes the address in through an esbuild define, read
// here behind typeof so that vitest, which has no define, gets none. Without an address
// the client is null and nothing can be sent, but the consent, limits and log stores and
// the one reporter are built all the same: Settings and the startup error still save the
// diagnostics. They are built at module load, synchronously, and none of them throws, so
// a broken store cannot stop the app; the reporter reads serverOrigin for every event,
// because the server's port is only known later. loadAdapterHandler publishes it on the
// report bridge for the server.
//
// What main reports itself, as 'main': uncaught exceptions through the
// 'uncaughtExceptionMonitor' event, never an 'uncaughtException' listener, which would
// take Electron's own error dialog away; unhandled rejections through observeRejections,
// which keeps Electron's warning and exit code, and no other 'unhandledRejection'
// listener. The updater's errors go out as 'updater' (one error both emitted and thrown
// is sent once: the reporter drops a second sighting), and a request the server's handler
// fails as 'server'. A startup failure, early or late, is only recorded for the
// diagnostics, never sent, and its dialog offers to save them (startup-error.ts). Its
// message can hold the alerts key, so main logs a startup error, and any error met while
// starting up or showing one, by its type and a safe code only (loggedError).
//
// Quitting stops the reporter at the first 'before-quit', without waiting for any report.
// It does wait, before app.exit, for the last answer given to be written and for the
// recent errors to be on disk, both together at most REPORT_FILES_WAIT_MS: quitting right
// after "Don't send" must not leave an older 'yes' on disk. The shutdown order itself is
// runDesktop's, unchanged.
//
// The fallback browser (08-browser-fallback c-3, c-4, c-5, c-8): one fetcher is built at
// module load with Electron's BrowserWindow, its app (whose name and version the fetcher
// takes out of the user agent) and the browser policy, and is handed to the server as the
// browser bridge by loadAdapterHandler; quitting stops it through runDesktop's stopBrowser,
// before the scheduler. Building it makes nothing: the fetcher calls session.fromPartition
// for its own persist:shop-browser partition, and creates its hidden window, only on its
// first load, so a launch with no wall has neither, and the app's window is the only one.
// The app's session cookie is only ever set on session.defaultSession, never there.
//
// Its e2e seam (browser-seam.ts): PRICE_CHECK_E2E_BROWSER_ORIGIN is read and removed with
// the other read-and-delete variables, before loadAdapterHandler swaps process.env for the
// server's. A packaged app ignores it; unpackaged, its loopback origin replaces the Amazon
// hosts in the policy. A value the seam refuses fails startup: startServer throws it first,
// before the server's env is even built. Under the seam only, the policy also gets an
// onDecision hook that records every request the partition sees, cancelled ones included,
// as { url, resourceType, allowed }, in order, on the global the desktop e2e suite reads
// through electronApp.evaluate:
//   globalThis[Symbol.for('price-check.e2e-browser-requests')] -> BrowserRequestRecord[]
// A launch without the test origin has neither the hook nor the global. Also under the
// seam only, the server gets the fetcher behind a gate that holds every load until
// startServer knows the app's own origin: a test origin equal to it (the same 127.0.0.1
// port) fails startup, as a rejected cookie does, so the fallback browser can never load
// the app's own pages. The policy cannot refuse those itself: it does not know the app's
// origin. A startup that fails for any reason shuts the fetcher, so a load still waiting
// gets 'stopped'.
//
// The captcha parts (09-captcha-solving c-1, c-3, c-4): one shop session is shared by the
// fetcher, which also reads captcha images and matches them with captcha/solve.ts, and the
// solve window, where the user answers the ones the app could not. The browser bridge
// carries both. Neither makes anything here: the partition and each window are made on the
// first load, image read or openSolveWindow call. stopBrowser and a failed startup shut
// both.
// Under the seam, reading an image and opening the solve window wait behind the same gate
// as a load. The stored captcha page is always www.amazon.co.uk's, which the seam's policy
// refuses, so openSolveWindow opens the same path on the test origin, and the judge is
// given that origin's pages as www.amazon.co.uk's. load and readCaptcha are never mapped:
// under the seam an Amazon URL given to them is refused.
//
// Without Chromium's sandbox (10-release-v0-2 c-9) the app opens no Amazon page: when this
// launch has the no-sandbox switch, neither the fetcher nor the solve window is built, and
// the server is given the reason instead of a browser. Its plain checks run as they do
// outside Electron, and its pages say what is limited. The switch is the one thing to read:
// the AppImage's start script can pass it, and Electron adds it for
// ELECTRON_DISABLE_SANDBOX.
// It wins over the seam, whose variable is still removed but then does nothing.
import {
	app,
	autoUpdater,
	BrowserWindow,
	dialog,
	Menu,
	nativeImage,
	Notification,
	powerMonitor,
	safeStorage,
	session,
	shell,
	Tray
} from 'electron';
import electronUpdater from 'electron-updater';
import { appendFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserBridge } from '#lib/server/browser-bridge.ts';
import { formatError } from '#lib/server/error-log.ts';
import { readRuntime } from '#lib/server/runtime-bridge.ts';
import { loadOrCreateAlertsKey } from './alerts-key.ts';
import { appUserModelIdFor } from './app-id.ts';
import { desktopPaths, resolveUserDataDir, serverCwdFor } from './app-paths.ts';
import { createBrowserFetcher, type BrowserFetcher } from './browser-fetcher.ts';
import { createBrowserPolicy } from './browser-policy.ts';
import { takeBrowserTestOrigin } from './browser-seam.ts';
import { solveCaptcha } from './captcha/solve.ts';
import {
	E2E_CONTROL_ENV,
	startE2eControl,
	takeE2eControlDir,
	type AppGetResult,
	type E2eControlHandlers
} from './e2e-control.ts';
import {
	PREDECESSOR_PID_ENV,
	runDesktop,
	STARTUP_ERROR_TITLE,
	type LifecycleApp,
	type LifecycleUpdates
} from './lifecycle.ts';
import { createLoginItem } from './login-item.ts';
import { createNotifier } from './notifier.ts';
import { notificationClassFor } from './notify-seam.ts';
import { observeRejections } from './rejection-observer.ts';
import { resolveReportAddress } from './report-address.ts';
import { createReportClient } from './report-client.ts';
import { createReportConsent, type ReportConsent } from './report-consent.ts';
import { createReportLimits } from './report-limits.ts';
import { createReportLog } from './report-log.ts';
import { createReporter } from './reporter.ts';
import { serverEnv } from './server-env.ts';
import { loadAdapterHandler, startDesktopServer, type ServerBridges } from './server.ts';
import { cookieDetails, createSessionSecret, SESSION_COOKIE } from './session-gate.ts';
import { createShopSession, type ShopSessionDeps } from './shop-session.ts';
import { createSolveWindow, type SolveWindow } from './solve-window.ts';
import { DIAGNOSTICS_FILE_NAME, showStartupError } from './startup-error.ts';
import { createTray, type TrayHandle } from './tray.ts';
import {
	createUpdater,
	publishUpdaterHandle,
	type ExitMode,
	type UpdaterController
} from './updater.ts';
import { createWindowState, showWindow, type WindowState } from './window.ts';

/** dist-desktop/main.js -> the repo (or packaged app) root. */
const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Where the server runs (app.asar.unpacked packaged); migrate.ts finds drizzle/ from it. */
const SERVER_CWD = serverCwdFor(APP_ROOT);
const HANDLER_URL = new URL('../build/handler.js', import.meta.url).href;
const ICON_DIR = join(APP_ROOT, 'src', 'desktop', 'assets');
/** How long a notification may go unreported before it counts as delivered. */
const NOTIFY_SETTLE_MS = 4_000;
/** The longest quitting waits for the last answer and the recent errors, together. */
export const REPORT_FILES_WAIT_MS = 1_000;

/** Why startup fails when the seam's test origin is the app server's own (see the header). */
export const BROWSER_ORIGIN_IS_APP_ORIGIN =
	"the fallback browser's test origin is the app's own origin: refused";

/** The release build's report address (REPORT_ADDRESS_DEFINE); undeclared under vitest. */
declare const __PRICE_CHECK_REPORT_ADDRESS__: string | undefined;

/** Test-only: names the output capture file (see the header). */
export const OUTPUT_CAPTURE_ENV = 'PRICE_CHECK_E2E_OUTPUT_CAPTURE';

/** The capture file OUTPUT_CAPTURE_ENV names, removed from `env`; null unless absolute. */
export function takeOutputCaptureFile(env: NodeJS.ProcessEnv): string | null {
	const file = env[OUTPUT_CAPTURE_ENV];
	delete env[OUTPUT_CAPTURE_ENV];
	return file !== undefined && isAbsolute(file) ? file : null;
}

/** A stream whose writes the capture records. */
export type CaptureStream = { write(chunk: string | Uint8Array, ...rest: unknown[]): boolean };

/** The slice of `process` startOutputCapture hooks. */
export type CaptureProcess = {
	pid: number;
	ppid: number;
	argv: readonly string[];
	stdout: CaptureStream;
	stderr: CaptureStream;
	on(event: 'uncaughtExceptionMonitor', listener: (error: Error, origin: string) => void): unknown;
	on(event: 'exit', listener: (code: number) => void): unknown;
};

/**
 * Appends this process's start, then every stdout and stderr write (still written
 * through), uncaught error and its exit, as one JSON line each, to `file`. Only
 * observes: the monitor event leaves Node's own uncaught handling as it was, and a
 * failed append is dropped (reporting it would print, and so append, again).
 */
export function startOutputCapture(
	file: string,
	proc: CaptureProcess,
	append: (file: string, line: string) => void = appendFileSync,
	now: () => Date = () => new Date()
): void {
	const record = (fields: Record<string, unknown>) => {
		try {
			append(file, `${JSON.stringify({ pid: proc.pid, at: now().toISOString(), ...fields })}\n`);
		} catch {
			// Never let a diagnostic aid fail the app.
		}
	};
	record({ kind: 'start', ppid: proc.ppid, argv: proc.argv });
	for (const kind of ['stdout', 'stderr'] as const) {
		const stream = proc[kind];
		const write = stream.write.bind(stream);
		stream.write = (chunk, ...rest) => {
			record({
				kind,
				text: typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
			});
			return write(chunk, ...rest);
		};
	}
	proc.on('uncaughtExceptionMonitor', (error, origin) => {
		record({
			kind: 'error',
			origin,
			text: error instanceof Error ? (error.stack ?? String(error)) : String(error)
		});
	});
	proc.on('exit', (code) => record({ kind: 'exit', code }));
}

/**
 * `updates` as is without a capture file; with one, each hand-over to the installer
 * first puts OUTPUT_CAPTURE_ENV back into `env`, which the installer inherits, and the
 * version it starts too except on Windows (see the header).
 */
export function withCaptureHandOver(
	updates: LifecycleUpdates,
	file: string | null,
	env: NodeJS.ProcessEnv
): LifecycleUpdates {
	if (file === null) return updates;
	return {
		pending: () => updates.pending(),
		installOnExit(mode) {
			env[OUTPUT_CAPTURE_ENV] = file;
			return updates.installOnExit(mode);
		}
	};
}

/**
 * `updates` as is without a control dir; with one, each hand-over to the installer
 * first puts E2E_CONTROL_ENV back into `env`, which the installer inherits. The version
 * it starts inherits it too, and answers on the same channel, except on Windows (see
 * the header).
 */
export function withControlHandOver<T extends LifecycleUpdates>(
	updates: T,
	dir: string | null,
	env: NodeJS.ProcessEnv
): T {
	if (dir === null) return updates;
	return {
		...updates,
		installOnExit(mode: ExitMode) {
			env[E2E_CONTROL_ENV] = dir;
			return updates.installOnExit(mode);
		}
	};
}

/** How long appGet waits for main's own server to answer in full. */
const APP_GET_TIMEOUT_MS = 30_000;

/** One GET of `origin` + `path` carrying the session cookie: status and body only. */
function appGet(origin: string, path: string, secret: string): Promise<AppGetResult> {
	return new Promise((done, fail) => {
		const outgoing = httpRequest(
			`${origin}${path}`,
			{ headers: { cookie: `${SESSION_COOKIE}=${secret}` }, agent: false },
			(res) => {
				const chunks: Buffer[] = [];
				res.on('data', (chunk: Buffer) => chunks.push(chunk));
				res.on('end', () =>
					done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
				);
				res.on('error', fail);
			}
		);
		outgoing.setTimeout(APP_GET_TIMEOUT_MS, () => outgoing.destroy(new Error('appGet timed out')));
		outgoing.on('error', fail);
		outgoing.end();
	});
}

/** Read and started before anything else here prints. */
const outputCapture = takeOutputCaptureFile(process.env);
if (outputCapture !== null) startOutputCapture(outputCapture, process);

/** Test-only: the control channel's directory (see the header); null on every real launch. */
const e2eControlDir = takeE2eControlDir(process.env);

/** Whether Chromium's sandbox is off in this launch (see the header). */
const sandboxOff = app.commandLine.hasSwitch('no-sandbox');

/** The seam's test origin (see the header), or the error it refused the value with. */
type BrowserTestOrigin = { origin: string | null; refusal: Error | null };

/** Reads and removes PRICE_CHECK_E2E_BROWSER_ORIGIN; a refusal is kept for startServer. */
function readBrowserTestOrigin(): BrowserTestOrigin {
	try {
		return { origin: takeBrowserTestOrigin(process.env, app.isPackaged), refusal: null };
	} catch (error) {
		return { origin: null, refusal: error instanceof Error ? error : new Error(String(error)) };
	}
}

/** Read in every launch, as reading it removes the variable. */
const givenTestOrigin = readBrowserTestOrigin();

/** Test-only: null on every real launch, in every packaged one and with the sandbox off. */
const browserTestOrigin: BrowserTestOrigin = sandboxOff
	? { origin: null, refusal: null }
	: givenTestOrigin;

/** Where error reports go, or null for a build that cannot send. Deletes the override. */
const reportAddress = resolveReportAddress({
	baked:
		typeof __PRICE_CHECK_REPORT_ADDRESS__ === 'string' ? __PRICE_CHECK_REPORT_ADDRESS__ : undefined,
	isPackaged: app.isPackaged,
	env: process.env
});

/** This launch's session secret (see the header): in memory only. */
const sessionSecret = createSessionSecret();

const paths = desktopPaths(
	resolveUserDataDir({
		appData: app.getPath('appData'),
		isPackaged: app.isPackaged,
		env: process.env
	})
);

const loginItem = createLoginItem({
	app,
	platform: process.platform,
	argv: process.argv,
	env: process.env,
	execPath: process.execPath,
	homeDir: homedir(),
	userData: paths.userData
});

const notifications = createNotifier({
	Notification: notificationClassFor({
		isPackaged: app.isPackaged,
		env: process.env,
		Notification
	}),
	settleMs: NOTIFY_SETTLE_MS
});

/** Test-only: where the e2e suite reads the fallback browser's requests (see the header). */
const E2E_BROWSER_REQUESTS_KEY = Symbol.for('price-check.e2e-browser-requests');

/** One request the fallback browser's partition saw, as the policy decided it. */
type BrowserRequestRecord = { url: string; resourceType: string; allowed: boolean };

/** Publishes an empty request record on globalThis; the hook returned appends to it. */
function publishBrowserRequests(): (url: string, resourceType: string, allowed: boolean) => void {
	const requests: BrowserRequestRecord[] = [];
	(globalThis as { [E2E_BROWSER_REQUESTS_KEY]?: BrowserRequestRecord[] })[
		E2E_BROWSER_REQUESTS_KEY
	] = requests;
	return (url, resourceType, allowed) => void requests.push({ url, resourceType, allowed });
}

/** The only two parts of the app that open Amazon pages. */
type ShopWindows = {
	/** The fallback browser: nothing of it exists until its first load (see the header). */
	browserFetcher: BrowserFetcher;
	/** Where the user answers a captcha: no window exists until the user asks for it. */
	solveWindow: SolveWindow;
};

function createShopWindows(testOrigin: string | null): ShopWindows {
	/** What the shop partition is made from; the policy is the one both windows are held to. */
	const shopDeps: ShopSessionDeps = {
		fromPartition: (partition) => session.fromPartition(partition),
		policy: createBrowserPolicy(
			testOrigin === null ? {} : { testOrigin, onDecision: publishBrowserRequests() }
		),
		app
	};
	const shopSession = createShopSession(shopDeps);
	return {
		browserFetcher: createBrowserFetcher({
			...shopDeps,
			BrowserWindow,
			shopSession,
			captcha: { nativeImage, solve: solveCaptcha }
		}),
		solveWindow: createSolveWindow({ BrowserWindow, shopSession, policy: shopDeps.policy })
	};
}

/** Null with the sandbox off: nothing in that launch can open an Amazon page. */
const shopWindows = sandboxOff ? null : createShopWindows(browserTestOrigin.origin);

/** Shuts both shop windows: neither loads or opens anything from then on. */
function stopShopWindows(): void {
	shopWindows?.browserFetcher.shutdown();
	shopWindows?.solveWindow.shutdown();
}

/** Releases the calls the gate holds; set before startServer can run. */
let releaseBrowser!: () => void;
const browserReleased = new Promise<void>((resolve) => (releaseBrowser = resolve));

/**
 * Ends the gate once startServer is done: with the app's origin, calls go ahead; with
 * null (startup failed, the test origin among the reasons), both windows are shut first,
 * so every call, held or later, is refused. Only the first call counts.
 */
function openBrowser(appOrigin: string | null): void {
	if (appOrigin === null) stopShopWindows();
	releaseBrowser();
}

/** Resolves once the gate is open, or once `signal` aborts: the fetcher then refuses. */
function browserGate(signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		void browserReleased.then(() => resolve());
		signal.addEventListener('abort', () => resolve(), { once: true });
	});
}

/** The browser bridge of a real launch: the fetcher's calls and the solve window's. */
function shopBrowser({ browserFetcher, solveWindow }: ShopWindows): BrowserBridge {
	return {
		load: browserFetcher.load,
		readCaptcha: browserFetcher.readCaptcha,
		openSolveWindow: solveWindow.openSolveWindow,
		solveWindowOpenedAt: solveWindow.solveWindowOpenedAt
	};
}

/** The origin of every captcha page the server stores. */
const AMAZON_ORIGIN = 'https://www.amazon.co.uk';

/** `url` on origin `to` when it is on `from`, else as it is. */
function movedOrigin(url: string, from: string, to: string): string {
	const parsed = URL.parse(url);
	if (parsed === null || parsed.origin !== from) return url;
	return `${to}${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** The same calls behind the gate, the solve window's on `testOrigin` (see the header). */
function underSeam(windows: ShopWindows, testOrigin: string): BrowserBridge {
	const { browserFetcher, solveWindow } = windows;
	const { readCaptcha } = browserFetcher;
	return {
		...shopBrowser(windows),
		async load(url, options) {
			await browserGate(options.signal);
			return browserFetcher.load(url, options);
		},
		readCaptcha:
			readCaptcha &&
			(async (url, options) => {
				await browserGate(options.signal);
				return readCaptcha(url, options);
			}),
		async openSolveWindow(url, judge) {
			await browserReleased;
			return solveWindow.openSolveWindow(movedOrigin(url, AMAZON_ORIGIN, testOrigin), (page) =>
				judge({ ...page, url: movedOrigin(page.url, testOrigin, AMAZON_ORIGIN) })
			);
		}
	};
}

/**
 * What the server is given: the calls themselves, or under the seam behind the gate; with
 * the sandbox off, only the reason there are none.
 */
function serverBrowser(): Pick<ServerBridges, 'browser' | 'browserOff'> {
	if (shopWindows === null) return { browserOff: 'no_sandbox' };
	const { origin } = browserTestOrigin;
	return { browser: origin === null ? shopBrowser(shopWindows) : underSeam(shopWindows, origin) };
}

let windowState: WindowState | null = null;
let tray: TrayHandle<Menu> | null = null;
/** The tray's 'Restart to update' action, as runDesktop handed it to createTray. */
let restartToUpdate: (() => void) | null = null;
/** The server's origin once it is up and the cookie set; null before. */
let serverOrigin: string | null = null;

const appVersion = app.getVersion();

const reportLog = createReportLog({
	file: paths.reportLogFile,
	appVersion,
	os: process.platform,
	arch: process.arch
});

const reportConsent = createReportConsent(paths.reportConsentFile);
/** What the last answer given in this launch resolves to once written: quit waits for it. */
let answerWritten: Promise<unknown> = Promise.resolve();
/** The consent store, keeping the promise of each set() for quit. */
const trackedConsent: ReportConsent = {
	...reportConsent,
	set(answer) {
		const written = reportConsent.set(answer);
		answerWritten = written;
		return written;
	}
};

/** The one reporter (see the header); its client is null without an address. */
const reporter = createReporter({
	consent: trackedConsent,
	limits: createReportLimits({ file: paths.reportLimitsFile, appVersion, now: () => new Date() }),
	log: reportLog,
	client: reportAddress === null ? null : createReportClient(reportAddress, { appVersion }),
	context: {
		appVersion,
		os: process.platform,
		arch: process.arch,
		appRoot: APP_ROOT,
		serverCwd: SERVER_CWD,
		pageOrigin: () => serverOrigin,
		now: () => new Date()
	}
});

// Only observers: Electron's own handling of both stays as it is (see the header).
process.on('uncaughtExceptionMonitor', (error) => reporter.reportError('main', error));
observeRejections(process, (reason) => reporter.reportError('main', reason));

/** Settles once the report files are written, or REPORT_FILES_WAIT_MS after quitting began. */
let reportFilesSaved: Promise<void> | null = null;

/** Stops the reporter and starts waiting for the report files, once. Never rejects. */
function finishReporting(): Promise<void> {
	reportFilesSaved ??= new Promise<void>((resolve) => {
		reporter.stop();
		const timer = setTimeout(resolve, REPORT_FILES_WAIT_MS);
		void Promise.allSettled([answerWritten, reportLog.flush()]).then(() => {
			clearTimeout(timer);
			resolve();
		});
	});
	return reportFilesSaved;
}

// Registered before runDesktop's own, which does not wait for it: only exit does.
app.on('before-quit', () => void finishReporting());

/** Electron's app as runDesktop drives it; exit waits for the report files first. */
const lifecycleApp: LifecycleApp = {
	setPath: app.setPath.bind(app),
	requestSingleInstanceLock: app.requestSingleInstanceLock.bind(app),
	setAppUserModelId: app.setAppUserModelId.bind(app),
	whenReady: app.whenReady.bind(app),
	on: app.on.bind(app),
	quit: app.quit.bind(app),
	exit(exitCode) {
		void finishReporting().then(() => app.exit(exitCode));
	}
};

/**
 * A plain code like EACCES or ERR_FS_EISDIR, else 'unknown' (as in report-consent.ts).
 * Never throws: anything can be thrown, a getter that throws included.
 */
function safeCode(error: unknown): string {
	try {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		return typeof code === 'string' && /^E[A-Z0-9_]+$/.test(code) ? code : 'unknown';
	} catch {
		return 'unknown';
	}
}

/**
 * A startup error for the log: its type and a safe code. Never its message, which can
 * hold the alerts key, nor its stack, which repeats the message and holds paths.
 */
function loggedError(error: unknown): string {
	const [type] = formatError(error).split('\n', 1);
	return `${type}, code ${safeCode(error)}`;
}

/** Where the startup error's save dialog starts: in Documents, else wherever the OS picks. */
function diagnosticsDefaultPath(): string {
	try {
		return join(app.getPath('documents'), DIAGNOSTICS_FILE_NAME);
	} catch {
		return DIAGNOSTICS_FILE_NAME;
	}
}

/**
 * Shows a startup error with the offer to save the diagnostics. The dialog only says that
 * saving failed, so why is logged here, as a code: a message would quote the path.
 */
function showStartupDialog(title: string, content: string): void {
	showStartupError({
		dialog,
		title,
		content,
		diagnostics() {
			try {
				return reporter.diagnostics();
			} catch (error) {
				console.error(`desktop startup: preparing the diagnostics failed (${safeCode(error)})`);
				throw error;
			}
		},
		defaultPath: diagnosticsDefaultPath(),
		writeFile(file, text) {
			try {
				writeFileSync(file, text, 'utf8');
			} catch (error) {
				console.error(`desktop startup: saving the diagnostics failed (${safeCode(error)})`);
				throw error;
			}
		},
		ready: app.isReady()
	});
}

/** The process an update replaced, read before the server's env replaces process.env. */
const predecessorPid = parsePid(process.env[PREDECESSOR_PID_ENV]);
delete process.env[PREDECESSOR_PID_ENV];

function parsePid(raw: string | undefined): number | null {
	if (raw === undefined || !/^[1-9]\d*$/.test(raw)) return null;
	const pid = Number(raw);
	return Number.isSafeInteger(pid) && pid !== process.pid ? pid : null;
}

/** Signal 0 only probes: ESRCH means gone; EPERM means alive but not ours. */
function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/** Packaged only: reading electronUpdater.autoUpdater builds the platform updater. */
const updater: UpdaterController | null = app.isPackaged
	? withControlHandOver(
			createUpdater({
				autoUpdater: electronUpdater.autoUpdater,
				isPackaged: app.isPackaged,
				appVersion: app.getVersion(),
				notifier: notifications.notifier,
				onReady: () => tray?.setUpdateReady(true),
				timers: { setInterval, clearInterval },
				log: {
					info: (message) => console.log(`[updater] ${message}`),
					error(message, error) {
						console.error(`[updater] ${message}`, error ?? '');
						if (error !== undefined) reporter.reportError('updater', error);
					}
				}
			}),
			e2eControlDir,
			process.env
		)
	: null;

/** The updater, for a control command; throws when this launch built none. */
function requireUpdater(): UpdaterController {
	if (updater === null) throw new Error('no updater');
	return updater;
}

/** The control channel's commands (e2e-control.ts) over this launch's objects. */
function controlHandlers(secret: string): E2eControlHandlers {
	return {
		pid: () => process.pid,
		info: () => ({
			version: app.getVersion(),
			isPackaged: app.isPackaged,
			userData: app.getPath('userData'),
			platform: process.platform,
			arch: process.arch,
			origin: serverOrigin ?? '',
			argv: [...process.argv],
			execArgv: [...process.execArgv]
		}),
		quit: () => app.quit(),
		loginItemOff: () => loginItem.setEnabled(false),
		updaterStatus: () => requireUpdater().status(),
		async updaterCheckNow() {
			const checked = requireUpdater();
			await checked.checkNow();
			return checked.status();
		},
		updaterRestart() {
			if (restartToUpdate === null) throw new Error('no tray restart action');
			restartToUpdate();
		},
		keyBackend: () => ({
			available: safeStorage.isEncryptionAvailable(),
			backend: process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : null
		}),
		appGet(path) {
			if (serverOrigin === null) return Promise.reject(new Error('the server is not up'));
			return appGet(serverOrigin, path, secret);
		},
		sessionSecret: () => secret
	};
}

if (e2eControlDir !== null) {
	startE2eControl(e2eControlDir, controlHandlers(sessionSecret), { pid: process.pid });
}

/** macOS: the app menu carries Quit (Cmd+Q), and Edit keeps copy and paste working in forms. */
function installAppMenu(): void {
	if (process.platform !== 'darwin') return;
	Menu.setApplicationMenu(
		Menu.buildFromTemplate([
			{
				label: app.name,
				submenu: [
					{ role: 'about' },
					{ type: 'separator' },
					{ role: 'hide' },
					{ role: 'hideOthers' },
					{ role: 'unhide' },
					{ type: 'separator' },
					{ role: 'quit' }
				]
			},
			{ role: 'editMenu' },
			{ role: 'windowMenu' }
		])
	);
}

runDesktop({
	app: lifecycleApp,
	powerMonitor,
	// Only startup failures use it: they get the offer to save the diagnostics.
	dialog: { showErrorBox: showStartupDialog },
	// Recorded for the diagnostics, never sent; not logged (see the header).
	onStartupFailure: (error) => reporter.recordOnly(error),
	paths,
	// Called after app ready, when safeStorage can report its backend (SEC-15).
	loadKey: (keyFile) => loadOrCreateAlertsKey(keyFile, { safeStorage, platform: process.platform }),
	async startServer(key) {
		/** Set once the server is up with its cookie: the fallback browser may then load. */
		let appOrigin: string | null = null;
		try {
			if (browserTestOrigin.refusal !== null) throw browserTestOrigin.refusal;
			if (sandboxOff) {
				console.log("[desktop] Chromium's sandbox is off: no Amazon page is opened in a browser");
			}
			const env = serverEnv(process.env, { dbFile: paths.dbFile, key });
			const handler = await loadAdapterHandler(env, HANDLER_URL, SERVER_CWD, {
				notifier: notifications.notifier,
				reports: reporter,
				...serverBrowser()
			});
			const server = await startDesktopServer({
				handler,
				secret: sessionSecret,
				onError: (error) => reporter.reportError('server', error)
			});
			try {
				// Canonical origins both (browser-seam.ts, server.ts): a plain string compare.
				if (browserTestOrigin.origin === server.origin) {
					throw new Error(BROWSER_ORIGIN_IS_APP_ORIGIN);
				}
				// Before resolving: runDesktop creates the first window only after this.
				await session.defaultSession.cookies.set(cookieDetails(server.origin, sessionSecret));
			} catch (error) {
				await server.close().catch((closeError: unknown) => {
					console.error(`desktop startup: closing the server failed (${loggedError(closeError)})`);
				});
				throw error;
			}
			appOrigin = server.origin;
			serverOrigin = server.origin;
			console.log(`[desktop] listening on ${server.origin}`);
			return server;
		} finally {
			openBrowser(appOrigin);
		}
	},
	readRuntime,
	createTray: (actions) => {
		restartToUpdate = actions.restartToUpdate;
		tray = createTray(
			{ Tray, Menu, platform: process.platform },
			{ ...actions, loginItem, iconDir: ICON_DIR }
		);
		return tray;
	},
	showWindow(origin, path) {
		windowState ??= createWindowState({ BrowserWindow, shell }, origin);
		showWindow(windowState, path);
	},
	appUserModelId: appUserModelIdFor({
		platform: process.platform,
		isPackaged: app.isPackaged,
		execPath: process.execPath
	}),
	notifications,
	loginItem,
	stopBrowser: stopShopWindows,
	platform: process.platform,
	...(updater ? { updates: withCaptureHandOver(updater, outputCapture, process.env) } : {}),
	nativeUpdater: autoUpdater,
	predecessorPid,
	isProcessAlive
}).then(
	(outcome) => {
		if (outcome !== 'started') return;
		installAppMenu();
		if (app.isPackaged && updater && restartToUpdate) {
			updater.start();
			publishUpdaterHandle({
				status: () => updater.status(),
				restart: restartToUpdate,
				checkNow: () => updater.checkNow()
			});
		}
	},
	(error: unknown) => {
		// A step after the server started threw (the tray, the window): exit rather
		// than linger without a way back, holding the lock against every relaunch.
		console.error(`desktop startup failed (${loggedError(error)})`);
		reporter.recordOnly(error);
		try {
			showStartupDialog(
				STARTUP_ERROR_TITLE,
				error instanceof Error ? error.message : String(error)
			);
		} catch (boxError) {
			console.error(`desktop startup: showing the error failed (${loggedError(boxError)})`);
		}
		lifecycleApp.exit(1);
	}
);
