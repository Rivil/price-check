// Pins main.ts's test-only output capture (05-release t-30, c-5). electron-updater
// starts the updated AppImage with stdio 'ignore', so the packaged update test reads
// what it printed and how it ended from a file PRICE_CHECK_E2E_OUTPUT_CAPTURE names.
// The variable is taken out of process.env before the server's env is built from it,
// and put back only for the hand-over to the installer, so the version an update
// starts captures too. What the capture writes must parse with the reader the test
// uses (scripts/process-probe.ts), and an unset variable must leave the updater as is.
//
// It also pins the session gate's wiring (06-remediate-security c-3): the secret is
// made in main and handed to the server and the cookie in memory only, and the window
// is created and loaded only after session.defaultSession.cookies.set has resolved.
// Those tests run main's own startServer and showWindow through the real runDesktop,
// with fakes for everything around them, and read the order off one call log.
//
// And the error reports' wiring (07-error-reporting c-1, c-3, c-4, c-10, c-11, c-13):
// main's, the updater's, the server's and the page's errors reach a fake report server
// on loopback once each with consent and never without; a packaged app ignores the test
// override; neither a broken store nor a server that hangs changes startup or quitting;
// quitting waits, at most REPORT_FILES_WAIT_MS, for the last answer and the recent
// errors; a startup failure is offered in the diagnostics and never sent, and a failed
// save of it is told as one; an updater log line without an error sends nothing; a sent
// event carries main's own app version, OS and architecture; the limits and the answer
// hold across two launches on one userData, the answer across an update too. The reporter,
// its stores and its client are the real ones, on a temp userData. Only the consent and
// log stores' file system can be swapped, to hold a write.
//
// And the fallback browser's wiring (08-browser-fallback c-3, c-4, c-5, c-8): one fetcher,
// built at load with Electron's app, makes no window and no partition until its first
// load, and then only persist:shop-browser, never the default session where the app's
// cookie is; the server is given it, quitting stops it, and the seam's variable is gone
// from process.env and the server's env. Packaged, the variable is ignored. Only under the
// seam is there a request record; a test origin the seam refuses, or one equal to the app
// server's own origin, fails startup, and under the seam no load starts before the app's
// origin is known. The fetcher and the policy are the real ones, over a fake partition.
//
// And the captcha parts' wiring (09-captcha-solving c-1, c-3, c-4): the bridge also reads
// captcha images, with the real matcher, and opens the solve window; both windows share one
// partition, neither is made at launch, and quitting stops both. Under the seam only, the
// gate holds both calls too, and the solve window alone has www.amazon.co.uk mapped to the
// test origin and back. The solve window is the real one.
//
// And a launch with Chromium's sandbox off (10-release-v0-2 c-9): with the no-sandbox
// switch the app starts, but builds neither the fetcher nor the solve window and gives the
// server the reason instead of a browser, whatever the platform and the seam's variable.
//
// main.ts value-imports Electron and starts the app at module load, so Electron,
// electron-updater, the tray and the server's loading are mocked: the import builds
// nothing real. Every import goes through importMain, which keeps main's process-wide
// error listeners off the real process and hands them to the test. main's own call to
// runDesktop only records its deps, unless launchMain has it run the real one.
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReportBridge } from '#lib/server/report-bridge.ts';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import { parseCaptureRecords } from '../../scripts/process-probe.ts';
import { APP_ID } from './app-id.ts';
import { REPORT_CONSENT_FILE_NAME, REPORT_LOG_FILE_NAME } from './app-paths.ts';
import type {
	BrowserBridge,
	BrowserPage,
	CaptchaReading,
	SolveJudge
} from '#lib/server/browser-bridge.ts';
import type { BrowserFetcher, BrowserFetcherDeps } from './browser-fetcher.ts';
import type { BrowserPolicyOptions } from './browser-policy.ts';
import { BROWSER_TEST_ORIGIN_ENV, BROWSER_TEST_ORIGIN_REFUSED } from './browser-seam.ts';
import type { DesktopOutcome, LifecycleDeps, LifecycleUpdates } from './lifecycle.ts';
import type { CaptureProcess } from './main.ts';
import mainRaw from './main.ts?raw';
import { REPORT_ADDRESS_DEFINE, REPORT_OVERRIDE_ENV } from './report-address.ts';
import type { ConsentFs } from './report-consent.ts';
import type { ReportEvent } from './report-event.ts';
import type { LogFs } from './report-log.ts';
import type { DesktopServerOptions, ServerBridges } from './server.ts';
import { cookieDetails, SESSION_COOKIE, type SessionCookieDetails } from './session-gate.ts';
import { DIAGNOSTICS_FILE_NAME } from './startup-error.ts';
import {
	startReportServer,
	type ReportServer,
	type ReportServerMode
} from './testing/report-server.ts';
import type { UpdaterHandle } from './updater.ts';

/** The fake Session fromPartition gives: what the fetcher and the policy did to it. */
type FakePartition = {
	name: string;
	/** Every onBeforeRequest listener the policy installed. */
	requestListeners: ((
		details: { url: string; resourceType: string },
		callback: (response: { cancel: boolean }) => void
	) => void)[];
	/** The user agent the fetcher set, '' before. */
	userAgent: string;
	/** Every cookie set on this partition: the app's must never be one. */
	cookies: unknown[];
	/** Every URL session.fetch was asked for. */
	fetched: string[];
};

/** One window constructed: its options, whether it was destroyed, what its page loaded. */
type FakeWindowRecord = {
	options: unknown;
	destroyed: boolean;
	/** Every URL webContents.loadURL was given. */
	loads: string[];
	/** The main frame lands on `url` and finishes loading, as after the user's submit. */
	land(url: string): void;
};

/** Shared with the mock factories, which vitest hoists above everything else. */
const h = vi.hoisted(() => ({
	/** Every gate-relevant call, in the order it happened. */
	log: [] as string[],
	/** Each deps object main handed runDesktop, one per import of main.ts. */
	deps: [] as unknown[],
	realRunDesktop: null as ((deps: never) => Promise<string>) | null,
	/** Runs main's call to runDesktop; unset, the call only records its deps. */
	runDesktop: null as ((deps: unknown) => Promise<unknown>) | null,
	/** What main's call to runDesktop returned, one per import. */
	outcomes: [] as Promise<unknown>[],
	serverOptions: [] as unknown[],
	handlerEnvs: [] as Record<string, string>[],
	/** What main handed loadAdapterHandler besides the env. */
	bridges: [] as unknown[],
	cookieDetails: [] as unknown[],
	/** What the next cookies.set returns. */
	setCookie: (() => Promise.resolve()) as () => Promise<void>,
	/** The handler loadAdapterHandler returns. Set, the server is the real one. */
	handler: null as ((req: unknown, res: unknown) => unknown) | null,
	/** The real servers started, closed after each test. */
	servers: [] as { origin: string; close(): Promise<void> }[],
	isPackaged: false,
	/** The switches app.commandLine has, without their dashes. */
	switches: [] as string[],
	/** What app.getVersion() answers. */
	appVersion: '0.2.2',
	appData: '',
	documents: '',
	/** Every app.on listener, in the order it was added: main's own and runDesktop's. */
	appListeners: [] as [string, (...args: never[]) => void][],
	/** When app.exit was called, from performance.now(). */
	exits: [] as number[],
	/** Runs as app.exit is called. */
	atExit: null as (() => void) | null,
	/** The buttons the startup error's message box answers with, in turn; then Quit. */
	choices: [] as number[],
	/** What each message box showed below its title. */
	messageDetails: [] as string[],
	/** The file name the save dialog answers with, in the Documents folder; null cancels. */
	saveAs: null as string | null,
	saveDialogs: [] as unknown[],
	autoUpdater: {} as unknown,
	/** Thrown by createTray: a step after the server started fails. */
	trayError: null as Error | null,
	/** What main handed each createTray. */
	trays: [] as unknown[][],
	/** How often an application menu was set. */
	appMenus: 0,
	/** What main handed each loadOrCreateAlertsKey, and the key it resolves to. */
	keyCalls: [] as unknown[][],
	key: Buffer.alloc(32, 9),
	/** Thrown by both error boxes of the dialog. */
	boxError: null as Error | null,
	/** What closing the fake server rejects with. */
	closeError: null as Error | null,
	/** The fs the consent and log stores get; unset, their own. */
	consentFs: undefined as unknown,
	logFs: undefined as unknown,
	/** True while observeRejections runs. */
	inObserver: false,
	/** The process each observeRejections call got. */
	observed: [] as unknown[],
	/** The log main handed each createUpdater. */
	updaterLogs: [] as { error(message: string, error?: unknown): void }[],
	/** What main handed each createBrowserPolicy, and each createBrowserFetcher. */
	policyOptions: [] as (BrowserPolicyOptions | undefined)[],
	fetcherDeps: [] as BrowserFetcherDeps[],
	/** The fetcher each createBrowserFetcher returned: shutdown() logs 'browser.shutdown'. */
	fetchers: [] as BrowserFetcher[],
	/** Every partition session.fromPartition made. */
	partitions: [] as FakePartition[],
	/** Every window constructed. */
	windows: [] as FakeWindowRecord[]
}));

const ORIGIN = 'http://127.0.0.1:43210';

/** What every fake page reads as; the fake partition's default user agent. */
const FAKE_HTML = '<html><body><span id="productTitle">A product</span></body></html>';
const FAKE_USER_AGENT =
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) price-check-app/0.2.2 Chrome/140.0.0.0 Electron/39.0.0 Safari/537.36';

vi.mock('electron', () => {
	const fake = {};
	type ContentsListener = (...args: unknown[]) => void;
	/** Enough of a WebContents for the app window and for one fetcher load. */
	class FakeContents {
		private readonly listeners = new Map<string, ContentsListener[]>();
		private url = '';
		constructor(
			private readonly owner: FakeWindowRecord,
			readonly id: number
		) {}
		setWindowOpenHandler() {}
		on(event: string, listener: ContentsListener) {
			this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
			return this;
		}
		setAudioMuted() {}
		async loadURL(url: string) {
			this.owner.loads.push(url);
			this.land(url);
		}
		/** Lands on `url` with a 200, as a main-frame did-navigate reports it, and finishes. */
		land(url: string) {
			this.url = url;
			for (const listener of this.listeners.get('did-navigate') ?? []) listener({}, url, 200);
			for (const listener of this.listeners.get('did-finish-load') ?? []) listener();
		}
		getURL() {
			return this.url;
		}
		stop() {}
		isDestroyed() {
			return this.owner.destroyed;
		}
		async executeJavaScriptInIsolatedWorld() {
			return { html: FAKE_HTML };
		}
	}
	class FakeWindow {
		private readonly record: FakeWindowRecord;
		webContents: FakeContents;
		constructor(options?: { webPreferences?: { partition?: string } }) {
			const partition = options?.webPreferences?.partition;
			h.log.push(partition === undefined ? 'BrowserWindow' : `BrowserWindow ${partition}`);
			this.record = {
				options,
				destroyed: false,
				loads: [],
				land: (url) => this.webContents.land(url)
			};
			h.windows.push(this.record);
			this.webContents = new FakeContents(this.record, h.windows.length);
		}
		destroy() {
			this.record.destroyed = true;
		}
		loadURL(url: string) {
			h.log.push(`loadURL ${url}`);
			return Promise.resolve();
		}
		on() {
			return this;
		}
		isDestroyed() {
			return this.record.destroyed;
		}
		isMinimized() {
			return false;
		}
		restore() {}
		show() {}
		focus() {}
	}
	const app = {
		name: 'Price Check',
		getName: () => 'price-check-app',
		commandLine: { hasSwitch: (name: string) => h.switches.includes(name) },
		get isPackaged() {
			return h.isPackaged;
		},
		getPath: (name: string) => (name === 'documents' ? h.documents : h.appData),
		getVersion: () => h.appVersion,
		isReady: () => true,
		setPath() {},
		requestSingleInstanceLock: () => true,
		setAppUserModelId() {},
		whenReady: async () => {},
		on(event: string, listener: (...args: never[]) => void) {
			h.appListeners.push([event, listener]);
			return app;
		},
		quit() {},
		exit(code?: number) {
			h.atExit?.();
			h.exits.push(performance.now());
			h.log.push(`exit ${code}`);
		}
	};
	return {
		app,
		autoUpdater: fake,
		BrowserWindow: FakeWindow,
		dialog: {
			showErrorBox: () => {
				h.log.push('showErrorBox');
				if (h.boxError) throw h.boxError;
			},
			showMessageBoxSync: (options: { detail: string }) => {
				h.log.push('showMessageBoxSync');
				if (h.boxError) throw h.boxError;
				h.messageDetails.push(options.detail);
				return h.choices.shift() ?? 0;
			},
			showSaveDialogSync: (options: unknown) => {
				h.saveDialogs.push(options);
				return h.saveAs === null ? '' : `${h.documents}/${h.saveAs}`;
			}
		},
		Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => void h.appMenus++ },
		nativeImage: {
			// Decodes everything to a blank captcha, which the real matcher cannot read.
			createFromBuffer: () => ({
				isEmpty: () => false,
				getSize: () => ({ width: 200, height: 70 }),
				toBitmap: () => Buffer.alloc(200 * 70 * 4, 0xff)
			})
		},
		Notification: { isSupported: () => false },
		powerMonitor: fake,
		// Objects of their own, so that a test can tell them from the other fakes.
		safeStorage: { isEncryptionAvailable: () => false },
		session: {
			fromPartition(name: string) {
				h.log.push(`fromPartition ${name}`);
				const partition: FakePartition = {
					name,
					requestListeners: [],
					userAgent: '',
					cookies: [],
					fetched: []
				};
				h.partitions.push(partition);
				return {
					webRequest: {
						onBeforeRequest: (listener: FakePartition['requestListeners'][number]) =>
							void partition.requestListeners.push(listener)
					},
					setPermissionRequestHandler() {},
					setPermissionCheckHandler() {},
					setDevicePermissionHandler() {},
					on() {},
					getUserAgent: () => FAKE_USER_AGENT,
					setUserAgent(userAgent: string) {
						partition.userAgent = userAgent;
					},
					/** Answers with the start of a PNG that declares a captcha's size. */
					async fetch(url: string) {
						partition.fetched.push(url);
						const png = Buffer.alloc(33);
						png.write('\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR', 'latin1');
						png.writeUInt32BE(200, 16);
						png.writeUInt32BE(70, 20);
						return new Response(png);
					},
					cookies: {
						set(details: unknown) {
							partition.cookies.push(details);
							return Promise.resolve();
						}
					}
				};
			},
			// Cookies only: a policy or a fetcher that used it would throw.
			defaultSession: {
				cookies: {
					set(details: unknown) {
						h.log.push('cookies.set');
						h.cookieDetails.push(details);
						return h.setCookie();
					}
				}
			}
		},
		shell: fake,
		Tray: class FakeTray {}
	};
});
vi.mock('electron-updater', () => ({
	default: {
		get autoUpdater() {
			return h.autoUpdater;
		}
	}
}));
vi.mock('./lifecycle.ts', async (importOriginal) => {
	const real = await importOriginal<typeof import('./lifecycle.ts')>();
	h.realRunDesktop = real.runDesktop as never;
	return {
		...real,
		runDesktop: (deps: unknown) => {
			h.deps.push(deps);
			const outcome = h.runDesktop ? h.runDesktop(deps) : new Promise(() => {});
			h.outcomes.push(outcome);
			return outcome;
		}
	};
});
vi.mock('./server.ts', async (importOriginal) => {
	const real = await importOriginal<typeof import('./server.ts')>();
	const { publishReportBridge } = await import('#lib/server/report-bridge.ts');
	return {
		...real,
		loadAdapterHandler: async (
			env: Record<string, string>,
			_moduleUrl: string,
			_appRoot: string,
			bridges: ServerBridges
		) => {
			h.log.push('loadAdapterHandler');
			h.handlerEnvs.push({ ...env });
			h.bridges.push(bridges);
			// As the real one does, so that the page's endpoint finds the reporter.
			if (bridges.reports) publishReportBridge(bridges.reports);
			return h.handler ?? (() => {});
		},
		startDesktopServer: async (options: DesktopServerOptions) => {
			h.log.push('startDesktopServer');
			h.serverOptions.push(options);
			if (h.handler) {
				const server = await real.startDesktopServer(options);
				h.servers.push(server);
				return server;
			}
			return {
				server: {},
				port: 43210,
				origin: 'http://127.0.0.1:43210',
				close: async () => {
					h.log.push('server.close');
					if (h.closeError) throw h.closeError;
				}
			};
		}
	};
});
vi.mock('./browser-policy.ts', async (importOriginal) => {
	const real = await importOriginal<typeof import('./browser-policy.ts')>();
	return {
		...real,
		createBrowserPolicy: (options?: BrowserPolicyOptions) => {
			h.policyOptions.push(options);
			return real.createBrowserPolicy(options);
		}
	};
});
vi.mock('./browser-fetcher.ts', async (importOriginal) => {
	const real = await importOriginal<typeof import('./browser-fetcher.ts')>();
	return {
		...real,
		createBrowserFetcher: (deps: BrowserFetcherDeps) => {
			h.fetcherDeps.push(deps);
			const fetcher = real.createBrowserFetcher(deps);
			const recorded: BrowserFetcher = {
				...fetcher,
				shutdown() {
					h.log.push('browser.shutdown');
					fetcher.shutdown();
				}
			};
			h.fetchers.push(recorded);
			return recorded;
		}
	};
});
vi.mock('./tray.ts', () => ({
	createTray: (...args: unknown[]) => {
		h.trays.push(args);
		if (h.trayError) throw h.trayError;
		return { setUpdateReady() {} };
	}
}));
vi.mock('./alerts-key.ts', () => ({
	loadOrCreateAlertsKey: async (...args: unknown[]) => {
		h.keyCalls.push(args);
		return h.key;
	}
}));
vi.mock('./updater.ts', async (importOriginal) => {
	const real = await importOriginal<typeof import('./updater.ts')>();
	return {
		...real,
		createUpdater: (input: Parameters<typeof real.createUpdater>[0]) => {
			h.updaterLogs.push(input.log);
			return real.createUpdater(input);
		}
	};
});
vi.mock('./rejection-observer.ts', async (importOriginal) => {
	const real = await importOriginal<typeof import('./rejection-observer.ts')>();
	return {
		observeRejections: (...args: Parameters<typeof real.observeRejections>) => {
			h.observed.push(args[0]);
			h.inObserver = true;
			try {
				real.observeRejections(...args);
			} finally {
				h.inObserver = false;
			}
		}
	};
});
vi.mock('./report-consent.ts', async (importOriginal) => {
	const real = await importOriginal<typeof import('./report-consent.ts')>();
	return {
		...real,
		createReportConsent: (file: string) =>
			real.createReportConsent(file, h.consentFs as ConsentFs | undefined)
	};
});
vi.mock('./report-log.ts', async (importOriginal) => {
	const real = await importOriginal<typeof import('./report-log.ts')>();
	return {
		...real,
		createReportLog: (options: Parameters<typeof real.createReportLog>[0]) =>
			real.createReportLog(h.logFs ? { ...options, fs: h.logFs as LogFs } : options)
	};
});

/** What each test made, undone after it, last first. */
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Listener = (...args: never[]) => void;

/** The process events main may only observe (see the header of main.ts). */
const PROCESS_ERRORS = new Set([
	'uncaughtException',
	'uncaughtExceptionMonitor',
	'unhandledRejection'
]);
const LISTEN = ['on', 'addListener', 'prependListener', 'once', 'prependOnceListener'] as const;

/** A listener main added to the process for one of PROCESS_ERRORS. */
type Registration = {
	method: (typeof LISTEN)[number];
	event: string;
	listener: Listener;
	/** Added from inside observeRejections. */
	inObserver: boolean;
};

type MainSetup = {
	packaged?: boolean;
	/** PRICE_CHECK_REPORT_OVERRIDE. */
	override?: string;
	/** The release build's address, as the esbuild define would give it. */
	baked?: string;
	/** The answer stored before the launch. */
	answer?: 'yes' | 'no';
	/** Runs on the new userData before the import. */
	prepare?(userData: string): void;
	/** For launchMain: the alerts key, else a fixed one. */
	loadKey?: () => Promise<Buffer>;
	/** What app.getVersion() answers, else 0.2.2. */
	appVersion?: string;
	/** A userData an earlier import made: the next launch of the same install. */
	userData?: string;
	/** process.platform and process.arch while main loads, else the real ones. */
	platform?: NodeJS.Platform;
	arch?: NodeJS.Architecture;
	/** PRICE_CHECK_E2E_BROWSER_ORIGIN while main loads, else unset. */
	browserOrigin?: string;
	/** The command line's switches, else none. */
	switches?: string[];
};

type Imported = {
	main: typeof import('./main.ts');
	registrations: Registration[];
	userData: string;
};

/** Sets an env variable for this test only. */
function setEnv(name: string, value: string | undefined): void {
	const before = process.env[name];
	cleanups.push(() => {
		if (before === undefined) delete process.env[name];
		else process.env[name] = before;
	});
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

/**
 * Imports main.ts afresh, a new launch, on a new temp userData. Main's listeners for the
 * process's error events are kept from the real process and returned; any other
 * registration goes through.
 */
async function importMain(setup: MainSetup = {}): Promise<Imported> {
	for (const list of [h.log, h.serverOptions, h.handlerEnvs, h.bridges, h.cookieDetails]) {
		list.length = 0;
	}
	for (const list of [h.policyOptions, h.fetcherDeps, h.fetchers, h.partitions, h.windows]) {
		list.length = 0;
	}
	h.appListeners.length = 0;
	h.exits.length = 0;
	h.observed.length = 0;
	h.trays.length = 0;
	h.keyCalls.length = 0;
	h.appMenus = 0;

	// A reused userData is <root>/appData/price-check, and its root goes with the import
	// that made it.
	const root =
		setup.userData === undefined
			? mkdtempSync(join(tmpdir(), 'main-spec-'))
			: dirname(dirname(setup.userData));
	if (setup.userData === undefined) cleanups.push(() => removeTempDir(root));
	h.appData = join(root, 'appData');
	h.documents = join(root, 'Documents');
	const userData = join(h.appData, 'price-check');
	mkdirSync(userData, { recursive: true });
	mkdirSync(h.documents, { recursive: true });
	h.isPackaged = setup.packaged ?? false;
	h.switches = setup.switches ?? [];
	h.appVersion = setup.appVersion ?? '0.2.2';
	// Unpackaged, main reads it; packaged, it is ignored and lands in the same folder.
	setEnv('PRICE_CHECK_USER_DATA', userData);
	setEnv(REPORT_OVERRIDE_ENV, setup.override);
	setEnv(BROWSER_TEST_ORIGIN_ENV, setup.browserOrigin);
	const holder = globalThis as Record<string, unknown>;
	// An earlier launch's record must not pass for this one's.
	delete holder[BROWSER_REQUESTS_KEY as never];
	if (setup.baked !== undefined) {
		holder[REPORT_ADDRESS_DEFINE] = setup.baked;
		cleanups.push(() => delete holder[REPORT_ADDRESS_DEFINE]);
	}
	if (setup.answer !== undefined) {
		writeFileSync(
			join(userData, REPORT_CONSENT_FILE_NAME),
			JSON.stringify({ version: 1, answer: setup.answer })
		);
	}
	setup.prepare?.(userData);
	cleanups.push(() => {
		delete holder[Symbol.for('price-check.reports') as never];
		delete holder[Symbol.for('price-check.updater') as never];
		delete holder[BROWSER_REQUESTS_KEY as never];
	});

	const registrations: Registration[] = [];
	const spies = LISTEN.map((method) => {
		const real = process[method].bind(process) as (...args: unknown[]) => unknown;
		return vi.spyOn(process, method).mockImplementation(((event: unknown, listener: Listener) => {
			if (typeof event === 'string' && PROCESS_ERRORS.has(event)) {
				registrations.push({ method, event, listener, inObserver: h.inObserver });
				return process;
			}
			return real(event, listener);
		}) as never);
	});
	// Only for the load itself: main reads both once, at module load.
	const restoreProcess = [
		overrideProcess('platform', setup.platform),
		overrideProcess('arch', setup.arch)
	];
	// The updater's interval (packaged only), captured at load, then never run. A clock
	// pinClock set stays where it is, through the load and after it.
	const pinnedAt = clockPinned ? Date.now() : null;
	vi.useFakeTimers(
		pinnedAt === null
			? { toFake: ['setInterval', 'clearInterval'] }
			: { toFake: ['setInterval', 'clearInterval', 'Date'], now: pinnedAt }
	);
	try {
		vi.resetModules();
		const main = await import('./main.ts');
		return { main, registrations, userData };
	} finally {
		vi.useRealTimers();
		if (pinnedAt !== null) vi.useFakeTimers({ toFake: ['Date'], now: pinnedAt });
		for (const spy of spies) spy.mockRestore();
		for (const restore of restoreProcess) restore();
	}
}

/** Where main publishes the fallback browser's request record, under the seam only. */
const BROWSER_REQUESTS_KEY = Symbol.for('price-check.e2e-browser-requests');

/** True while a test has pinned the clock: importMain then keeps it pinned. */
let clockPinned = false;

/**
 * Stops Date at `at` for this test, and moves it there again if already stopped. Only
 * Date is faked: timers and promises run for real.
 */
function pinClock(at: string): void {
	if (!clockPinned) {
		vi.useFakeTimers({ toFake: ['Date'] });
		clockPinned = true;
		cleanups.push(() => {
			vi.useRealTimers();
			clockPinned = false;
		});
	}
	vi.setSystemTime(new Date(at));
}

/** Gives process[name] `value` until the returned function puts the real one back. */
function overrideProcess(name: 'platform' | 'arch', value: string | undefined): () => void {
	if (value === undefined) return () => {};
	const real = Object.getOwnPropertyDescriptor(process, name);
	Object.defineProperty(process, name, { value, configurable: true, enumerable: true });
	return () => {
		if (real) Object.defineProperty(process, name, real);
		else delete (process as unknown as Record<string, unknown>)[name];
	};
}

// Without the shop windows, so that a break in how a real launch builds them fails the
// tests about it by name: thrown here, it would stop the whole file from loading.
const {
	main: {
		OUTPUT_CAPTURE_ENV,
		REPORT_FILES_WAIT_MS,
		startOutputCapture,
		takeOutputCaptureFile,
		withCaptureHandOver,
		withControlHandOver
	}
} = await importMain({ switches: ['no-sandbox'] });

/** The control channel's variable (e2e-control.ts E2E_CONTROL_ENV), as the harness sets it. */
const CONTROL_ENV = 'PRICE_CHECK_E2E_CONTROL_DIR';
const CONTROL_DIR = '/tmp/control/launch-1';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const mainSource = readFileSync(join(HERE, 'main.ts'), 'utf8');

const FILE = '/tmp/capture/output-capture.jsonl';
const AT = new Date('2026-11-18T09:00:00.000Z');

/** A process slice whose streams record what reached them, and its listeners by event. */
function fakeProcess() {
	const written = { stdout: [] as unknown[][], stderr: [] as unknown[][] };
	const listeners = new Map<string, Listener>();
	const proc: CaptureProcess = {
		pid: 4242,
		ppid: 4200,
		argv: ['/tmp/.mount_price/price-check', '--flag'],
		stdout: {
			write: (...args) => {
				written.stdout.push(args);
				return true;
			}
		},
		stderr: {
			write: (...args) => {
				written.stderr.push(args);
				return false;
			}
		},
		on(event: string, listener: Listener) {
			listeners.set(event, listener);
			return proc;
		}
	};
	return { proc, written, listeners };
}

/** startOutputCapture over a fake process, its appended lines kept in order. */
function captured() {
	const fake = fakeProcess();
	const lines: string[] = [];
	startOutputCapture(
		FILE,
		fake.proc,
		(file, line) => {
			expect(file).toBe(FILE);
			lines.push(line);
		},
		() => AT
	);
	return { ...fake, lines };
}

describe('takeOutputCaptureFile', () => {
	it('returns the absolute file the variable names and removes it from the env', () => {
		const env: NodeJS.ProcessEnv = { [OUTPUT_CAPTURE_ENV]: FILE, PATH: '/usr/bin' };
		expect(takeOutputCaptureFile(env)).toBe(FILE);
		expect(env).toEqual({ PATH: '/usr/bin' });
	});

	it('takes a relative or empty value as no file, and still removes it', () => {
		for (const value of ['capture.jsonl', '']) {
			const env: NodeJS.ProcessEnv = { [OUTPUT_CAPTURE_ENV]: value };
			expect(takeOutputCaptureFile(env), value).toBeNull();
			expect(OUTPUT_CAPTURE_ENV in env).toBe(false);
		}
	});

	it('is null when the variable is unset', () => {
		expect(takeOutputCaptureFile({})).toBeNull();
	});
});

describe('startOutputCapture', () => {
	it('appends the start, each write, an uncaught error and the exit, each one JSON line', () => {
		const { proc, lines, listeners } = captured();
		proc.stdout.write('[desktop] listening on http://127.0.0.1:4000\n');
		proc.stderr.write(new TextEncoder().encode('lost the lock\n'));
		const error = new Error('boom');
		(listeners.get('uncaughtExceptionMonitor') as (e: Error, o: string) => void)(
			error,
			'unhandledRejection'
		);
		(listeners.get('exit') as (code: number) => void)(3);

		expect(lines.every((line) => line.endsWith('\n') && !line.slice(0, -1).includes('\n'))).toBe(
			true
		);
		expect(parseCaptureRecords(lines.join(''))).toEqual([
			{ pid: 4242, at: AT, kind: 'start', ppid: 4200, argv: proc.argv },
			{
				pid: 4242,
				at: AT,
				kind: 'stdout',
				text: '[desktop] listening on http://127.0.0.1:4000\n'
			},
			{ pid: 4242, at: AT, kind: 'stderr', text: 'lost the lock\n' },
			{ pid: 4242, at: AT, kind: 'error', origin: 'unhandledRejection', text: error.stack },
			{ pid: 4242, at: AT, kind: 'exit', code: 3 }
		]);
	});

	it('still writes every chunk through, with its arguments and result', () => {
		const { proc, written } = captured();
		const done = () => {};
		expect(proc.stdout.write('out', 'utf8', done)).toBe(true);
		const bytes = new Uint8Array([104, 105]);
		expect(proc.stderr.write(bytes)).toBe(false);
		expect(written.stdout).toEqual([['out', 'utf8', done]]);
		expect(written.stderr).toEqual([[bytes]]);
	});

	it('watches uncaught errors only through the monitor, never as a handler', () => {
		const { listeners } = captured();
		expect([...listeners.keys()].sort()).toEqual(['exit', 'uncaughtExceptionMonitor']);
	});

	it('never throws when the append fails, and the writes still go through', () => {
		const { proc, written } = fakeProcess();
		expect(() =>
			startOutputCapture(FILE, proc, () => {
				throw new Error('ENOENT');
			})
		).not.toThrow();
		expect(proc.stdout.write('still printed')).toBe(true);
		expect(written.stdout).toEqual([['still printed']]);
	});
});

describe('withCaptureHandOver', () => {
	it('passes the updater as is when there is no capture file', () => {
		const given: LifecycleUpdates = { pending: () => true, installOnExit: () => true };
		const env: NodeJS.ProcessEnv = {};
		expect(withCaptureHandOver(given, null, env)).toBe(given);
		expect(env).toEqual({});
	});

	it('puts the variable back into the env before handing over to the installer', () => {
		const env: NodeJS.ProcessEnv = {};
		/** The variable as the installer's spawn would read it, at each hand-over. */
		const seen: (string | undefined)[] = [];
		const installOnExit = vi.fn<LifecycleUpdates['installOnExit']>(() => {
			seen.push(env[OUTPUT_CAPTURE_ENV]);
			return false;
		});
		const wrapped = withCaptureHandOver({ pending: () => true, installOnExit }, FILE, env);
		expect(wrapped.pending()).toBe(true);
		expect(env[OUTPUT_CAPTURE_ENV]).toBeUndefined();
		expect(wrapped.installOnExit('restart')).toBe(false);
		expect(installOnExit).toHaveBeenCalledWith('restart');
		expect(seen).toEqual([FILE]);
	});
});

describe('withControlHandOver', () => {
	it('passes the updater as is when there is no control dir', () => {
		const given: LifecycleUpdates = { pending: () => true, installOnExit: () => true };
		const env: NodeJS.ProcessEnv = {};
		expect(withControlHandOver(given, null, env)).toBe(given);
		expect(env).toEqual({});
	});

	it('puts the variable back into the env before handing over to the installer', () => {
		const env: NodeJS.ProcessEnv = {};
		/** The variable as the installer's spawn would read it, at each hand-over. */
		const seen: (string | undefined)[] = [];
		const installOnExit = vi.fn<LifecycleUpdates['installOnExit']>(() => {
			seen.push(env[CONTROL_ENV]);
			return true;
		});
		const wrapped = withControlHandOver({ pending: () => false, installOnExit }, CONTROL_DIR, env);
		expect(wrapped.pending()).toBe(false);
		expect(env[CONTROL_ENV]).toBeUndefined();
		expect(wrapped.installOnExit('quit')).toBe(true);
		expect(installOnExit).toHaveBeenCalledWith('quit');
		expect(seen).toEqual([CONTROL_DIR]);
	});
});

describe('main.ts wiring of the capture', () => {
	it('takes the capture file from process.env and starts it before anything else runs', () => {
		const take = mainSource.indexOf('takeOutputCaptureFile(process.env)');
		const start = mainSource.indexOf('startOutputCapture(outputCapture, process)');
		expect(take).toBeGreaterThan(-1);
		expect(start).toBeGreaterThan(take);
		for (const later of ['desktopPaths(', 'createLoginItem(', 'createUpdater(', 'runDesktop(']) {
			expect(mainSource.indexOf(later), later).toBeGreaterThan(start);
		}
	});

	it('hands runDesktop the updater through withCaptureHandOver, with the same env', () => {
		expect(mainSource).toMatch(
			/updates:\s*withCaptureHandOver\(\s*updater,\s*outputCapture,\s*process\.env\s*\)/
		);
	});

	it('names the same variable as the packaged update test', () => {
		const launcher = readFileSync(join(ROOT, 'e2e', 'packaged', 'launch-packaged.ts'), 'utf8');
		expect(launcher).toContain(`export const OUTPUT_CAPTURE_ENV = '${OUTPUT_CAPTURE_ENV}';`);
	});
});

/** A promise and the function that settles it, logging when it resolves. */
function deferredCookie() {
	let release!: () => void;
	const settled = new Promise<void>((resolve) => {
		release = () => {
			h.log.push('cookies.set resolved');
			resolve();
		};
	});
	return { settled, release };
}

/** What main's run of the real runDesktop is given in place of its own. */
const runtime = { requestPass() {}, stop: async () => {}, closeDb: async () => {} };

type Launch = Imported & { outcome: Promise<DesktopOutcome> };

/**
 * Imports main.ts afresh (a new launch, so a new secret and no window yet), and has its
 * call to runDesktop run the real one over main's own deps: its app, dialog, startServer,
 * showWindow, createTray and startup-failure hook, with fakes for the key, the runtime,
 * the login item, the notifier and the power monitor.
 */
async function launchMain(setup: MainSetup = {}): Promise<Launch> {
	const runDesktop = h.realRunDesktop as unknown as (
		deps: LifecycleDeps
	) => Promise<DesktopOutcome>;
	h.runDesktop = (deps) =>
		runDesktop({
			...(deps as LifecycleDeps),
			powerMonitor: { on() {} },
			loadKey: setup.loadKey ?? (async () => Buffer.alloc(32, 7)),
			readRuntime: () => runtime,
			loginItem: { ensureRegisteredOnce() {}, isLoginLaunch: () => false },
			notifications: { setClickHandler() {} }
		});
	try {
		const before = h.deps.length;
		const imported = await importMain(setup);
		expect(h.deps).toHaveLength(before + 1);
		return { ...imported, outcome: h.outcomes.at(-1) as Promise<DesktopOutcome> };
	} finally {
		h.runDesktop = null;
	}
}

/** The secret main handed the server; the cookie must carry the same one. */
function launchSecret(): string {
	expect(h.serverOptions).toHaveLength(1);
	const { secret } = h.serverOptions[0] as DesktopServerOptions;
	expect(typeof secret).toBe('string');
	expect(Buffer.from(secret, 'base64url').length).toBeGreaterThanOrEqual(32);
	return secret;
}

describe('main.ts wiring of the session gate', () => {
	it('creates and loads the window only after cookies.set resolves', async () => {
		const cookie = deferredCookie();
		h.setCookie = () => cookie.settled;
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			const { outcome } = await launchMain();
			await vi.waitFor(() => expect(h.log).toContain('cookies.set'));
			// Give startup every chance to run ahead of the pending cookie.
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(h.log).toEqual(['loadAdapterHandler', 'startDesktopServer', 'cookies.set']);
			// The line the desktop e2e harness reads the port from.
			const listening = `[desktop] listening on ${ORIGIN}`;
			expect(log).not.toHaveBeenCalledWith(listening);

			cookie.release();
			expect(await outcome).toBe('started');
			expect(log).toHaveBeenCalledWith(listening);

			expect(h.log).toEqual([
				'loadAdapterHandler',
				'startDesktopServer',
				'cookies.set',
				'cookies.set resolved',
				'BrowserWindow',
				`loadURL ${ORIGIN}`
			]);
			const secret = launchSecret();
			expect(h.cookieDetails).toEqual([cookieDetails(ORIGIN, secret)]);
			expect((h.cookieDetails[0] as SessionCookieDetails).value).toBe(secret);
		} finally {
			log.mockRestore();
			h.setCookie = () => Promise.resolve();
		}
	});

	it('a rejected cookies.set closes the server and opens no window', async () => {
		h.setCookie = () => Promise.reject(new Error('cookie store unavailable'));
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const { outcome } = await launchMain();

			expect(await outcome).toBe('failed');
			// The exit waits for the report files: nothing to write here, so not for long.
			await vi.waitFor(() => expect(h.exits).toHaveLength(1));
			expect(h.log).toEqual([
				'loadAdapterHandler',
				'startDesktopServer',
				'cookies.set',
				'server.close',
				// A failed startup shuts the fallback browser too.
				'browser.shutdown',
				// The startup error, with the offer to save the diagnostics; Quit is chosen.
				'showMessageBoxSync',
				'exit 1'
			]);
		} finally {
			error.mockRestore();
			h.setCookie = () => Promise.resolve();
		}
	});

	it('each launch makes its own secret, and it reaches neither process.env nor argv', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			const secrets: string[] = [];
			for (let i = 0; i < 2; i++) {
				const { outcome } = await launchMain();
				expect(await outcome).toBe('started');
				const secret = launchSecret();
				secrets.push(secret);
				const carriers = [
					...Object.values(process.env),
					...process.argv,
					...Object.values(h.handlerEnvs[0])
				];
				expect(carriers.filter((value) => value?.includes(secret))).toEqual([]);
			}
			expect(secrets[0]).not.toBe(secrets[1]);
		} finally {
			log.mockRestore();
		}
	});

	it("the server gets serverEnv's environment, not the user's", async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			// Values that change nothing in this process.
			const dropped = {
				ORIGIN: 'http://elsewhere.example',
				NODE_TLS_REJECT_UNAUTHORIZED: '1',
				NODE_USE_SYSTEM_CA: '0',
				BODY_SIZE_LIMIT: '1K'
			};
			for (const [name, value] of Object.entries(dropped)) setEnv(name, value);
			setEnv('DATABASE_URL', 'file:/elsewhere/other.db');
			setEnv('CHECK_INTERVAL_HOURS', '12');

			const { outcome } = await launchMain();
			expect(await outcome).toBe('started');

			expect(h.handlerEnvs).toHaveLength(1);
			const [env] = h.handlerEnvs;
			expect(Object.keys(dropped).filter((name) => name in env)).toEqual([]);
			expect(env.DATABASE_URL).toMatch(/price-check\.db$/);
			// The rest of the user's environment does pass.
			expect(env.CHECK_INTERVAL_HOURS).toBe('12');
		} finally {
			log.mockRestore();
		}
	});

	it('the source hands the secret only to the server and the cookie (?raw)', () => {
		const code = mainRaw
			.split('\n')
			.filter((line) => !/^\s*(\/\/|\/?\*)/.test(line))
			.join('\n');
		// Made once, in one place.
		expect(code.match(/createSessionSecret\(/g)).toHaveLength(1);
		const uses = code
			.split('\n')
			.filter((line) => line.includes('sessionSecret'))
			.map((line) => line.trim());
		// Also the e2e control channel (06-remediate-security c-22): its appGet needs the
		// cookie, and it scrubs the secret from every reply. Started only when the test
		// variable is set.
		expect(uses).toEqual([
			'const sessionSecret = createSessionSecret();',
			'sessionSecret: () => secret',
			'startE2eControl(e2eControlDir, controlHandlers(sessionSecret), { pid: process.pid });',
			'secret: sessionSecret,',
			'await session.defaultSession.cookies.set(cookieDetails(server.origin, sessionSecret));'
		]);
		// That 'secret:' line is the server's.
		expect(code).toMatch(
			/const server = await startDesktopServer\(\{\s*handler,\s*secret: sessionSecret,/
		);
		// Nothing writes process.env or argv at all.
		expect(code).not.toMatch(/process\.env(\.\w+|\[[^\]]+\])\s*=[^=]/);
		expect(code).not.toMatch(/process\.argv\.(push|unshift|splice)|appendSwitch|appendArgument/);
	});
});

// Error names the report keeps (report-event.ts ERROR_NAME), one per source, so that each
// event says where it came from. The message is never sent: MARKER must not appear.
const MARKER = 'marker-in-a-startup-error';

class UncaughtProbeError extends Error {
	name = 'UncaughtProbeError';
}
class RejectionProbeError extends Error {
	name = 'RejectionProbeError';
}
class RequestProbeError extends Error {
	name = 'RequestProbeError';
}
class UpdaterProbeError extends Error {
	name = 'UpdaterProbeError';
}
class KeyProbeError extends Error {
	name = 'KeyProbeError';
}
class LateProbeError extends Error {
	name = 'LateProbeError';
}

/** The startup error's buttons (startup-error.ts). */
const SAVE_DIAGNOSTICS = 1;

/** Console output muted for this test; the error spy is returned. */
function quiet() {
	const spies = (['log', 'warn', 'error'] as const).map((level) =>
		vi.spyOn(console, level).mockImplementation(() => {})
	);
	cleanups.push(() => spies.forEach((spy) => spy.mockRestore()));
	return spies[2];
}

/** A fake report server on loopback, closed after the test. */
async function reportServer(mode: ReportServerMode = 'ok'): Promise<ReportServer> {
	const server = await startReportServer({ mode });
	cleanups.push(() => server.close());
	return server;
}

/** The real desktop server, with a handler that throws for every request. */
function failingServer(): void {
	h.handler = () => {
		throw new RequestProbeError(MARKER);
	};
	cleanups.push(async () => {
		h.handler = null;
		for (const server of h.servers.splice(0)) await server.close().catch(() => undefined);
	});
}

/**
 * electron-updater's autoUpdater, failing every check as it does: the one error is both
 * emitted and the rejection of checkForUpdates.
 */
function failingAutoUpdater(error: Error) {
	const errorListeners: ((error: Error) => void)[] = [];
	const updater = {
		autoDownload: false,
		autoInstallOnAppQuit: true,
		allowDowngrade: true,
		allowPrerelease: true,
		autoRunAppAfterInstall: true,
		on(event: string, listener: (error: Error) => void) {
			if (event === 'error') errorListeners.push(listener);
			return updater;
		},
		checkForUpdates() {
			for (const listener of errorListeners) listener(error);
			return Promise.reject(error);
		},
		quitAndInstall() {}
	};
	h.autoUpdater = updater;
	cleanups.push(() => (h.autoUpdater = {}));
}

/** The one listener main added for `event`. */
function listenerFor(run: Imported, event: string): Listener {
	const found = run.registrations.filter((registration) => registration.event === event);
	expect(found, event).toHaveLength(1);
	return found[0].listener;
}

/** What Node does for an uncaught exception: the monitor first, then Electron's handling. */
function throwUncaught(run: Imported, error: unknown): void {
	(listenerFor(run, 'uncaughtExceptionMonitor') as (e: unknown, origin: string) => void)(
		error,
		'uncaughtException'
	);
}

/** What Node does for an unhandled rejection, with the warning and exit code kept off. */
function rejectUnhandled(run: Imported, reason: unknown): void {
	const listener = listenerFor(run, 'unhandledRejection') as (r: unknown, p: unknown) => void;
	const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
	const exitCode = process.exitCode;
	try {
		listener(reason, Promise.resolve());
		// Electron's own handling stays: the warning and the exit code (t-39 proves the rest).
		expect(warn).toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
	} finally {
		process.exitCode = exitCode;
		warn.mockRestore();
	}
}

/** One GET of the real desktop server, with the session cookie: its status. */
function requestStatus(): Promise<number> {
	expect(h.servers).toHaveLength(1);
	const { origin } = h.servers[0];
	const { secret } = h.serverOptions[0] as DesktopServerOptions;
	return new Promise((resolve, reject) => {
		const request = httpRequest(
			`${origin}/`,
			{ headers: { cookie: `${SESSION_COOKIE}=${secret}` }, agent: false },
			(res) => {
				res.resume();
				res.on('end', () => resolve(res.statusCode ?? 0));
			}
		);
		request.on('error', reject);
		request.end();
	});
}

/** Posts an error of the page at `origin` to the real endpoint, as the page does. */
async function postPageError(origin: string): Promise<number> {
	const { POST } = await import('../routes/reports/page-error/+server.ts');
	const body = JSON.stringify({
		name: 'TypeError',
		stack: `    at showPrice (${origin}/_app/immutable/nodes/2.AbCd1234.js:12:34)`
	});
	const request = new Request(`${origin}/reports/page-error`, { method: 'POST', body });
	const response = await POST({ request } as never);
	return response.status;
}

/** The reporter main handed the server. */
function publishedReports(): ReportBridge {
	expect(h.bridges).toHaveLength(1);
	const { reports } = h.bridges[0] as ServerBridges;
	expect(reports).toBeDefined();
	return reports!;
}

/** Exactly `count` connections, each one complete report: their events. */
async function received(server: ReportServer, count: number): Promise<ReportEvent[]> {
	await server.settled();
	expect(server.connections).toHaveLength(count);
	await vi.waitFor(() => expect(server.requests.filter((r) => r.complete)).toHaveLength(count));
	return server.events() as ReportEvent[];
}

const sourceAndType = (event: ReportEvent) =>
	`${event.tags.source} ${event.exception?.values[0].type}`;

/** Starts quitting as Electron does: every 'before-quit' listener, main's first. */
function quit(): number {
	const began = performance.now();
	for (const [event, listener] of [...h.appListeners]) {
		if (event === 'before-quit') {
			(listener as (event: { preventDefault(): void }) => void)({ preventDefault() {} });
		}
	}
	return began;
}

/** When app.exit was called. */
async function exited(): Promise<number> {
	await vi.waitFor(() => expect(h.exits).toHaveLength(1), { timeout: 5_000 });
	return h.exits[0];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A promise the test settles. */
function held() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => (release = resolve));
	return { promise, release };
}

/** open() that starts writing a store's new file only once `gate` settles. */
function heldOpen(gate: Promise<void>) {
	return async (file: string, flags: string, mode?: number) => {
		if (flags === 'wx') await gate;
		return open(file, flags, mode);
	};
}

function holdConsentWrites(gate: Promise<void>): void {
	h.consentFs = { readFileSync, open: heldOpen(gate), rename, rm } satisfies ConsentFs;
	cleanups.push(() => (h.consentFs = undefined));
}

function holdLogWrites(gate: Promise<void>): void {
	h.logFs = { statSync, readFileSync, open: heldOpen(gate), rename, rm } satisfies LogFs;
	cleanups.push(() => (h.logFs = undefined));
}

describe('main.ts wiring of the error reports', () => {
	it("keeps Electron's error dialog: main never listens for 'uncaughtException'", async () => {
		const { registrations } = await importMain();
		expect(registrations.map(({ method, event }) => `${method} ${event}`).sort()).toEqual([
			'on uncaughtExceptionMonitor',
			'on unhandledRejection'
		]);
		const code = mainRaw
			.split('\n')
			.filter((line) => !/^\s*(\/\/|\/?\*)/.test(line))
			.join('\n');
		expect(code).not.toMatch(/['"`]uncaughtException['"`]/);
		expect(code).not.toMatch(/setUncaughtExceptionCaptureCallback/);
	});

	it("only observeRejections listens for 'unhandledRejection', on the process", async () => {
		const { registrations } = await importMain();
		const rejections = registrations.filter(({ event }) => event === 'unhandledRejection');
		expect(rejections).toHaveLength(1);
		expect(rejections[0].inObserver).toBe(true);
		expect(h.observed).toHaveLength(1);
		expect(h.observed[0]).toBe(process);
	});

	it.each([
		['with consent', 'yes', 5],
		['without an answer', undefined, 0],
		['after "no"', 'no', 0]
	] as const)(
		'each source reaches the report server once with consent, never without: %s',
		async (_name, answer, count) => {
			const consoleError = quiet();
			const server = await reportServer();
			const updaterError = new UpdaterProbeError(MARKER);
			failingAutoUpdater(updaterError);
			failingServer();
			const run = await launchMain({ packaged: true, baked: server.address, answer });
			expect(await run.outcome).toBe('started');

			// Started by main once runDesktop has: the error is both emitted and thrown.
			await vi.waitFor(() =>
				expect(consoleError).toHaveBeenCalledWith('[updater] update check failed', updaterError)
			);
			expect(consoleError).toHaveBeenCalledWith('[updater] updater error', updaterError);
			throwUncaught(run, new UncaughtProbeError(MARKER));
			rejectUnhandled(run, new RejectionProbeError(MARKER));
			expect(await requestStatus()).toBe(500);
			expect(await postPageError(h.servers[0].origin)).toBe(204);

			const events = await received(server, count);
			expect(events.map(sourceAndType).sort()).toEqual(
				count === 0
					? []
					: [
							'main RejectionProbeError',
							'main UncaughtProbeError',
							'page TypeError',
							'server RequestProbeError',
							'updater UpdaterProbeError'
						]
			);
			for (const { raw } of server.connections) expect(raw.includes(MARKER)).toBe(false);
		}
	);

	it('a packaged app ignores the override, and the variable reaches nothing', async () => {
		const consoleError = quiet();
		const server = await reportServer();
		const updaterError = new UpdaterProbeError(MARKER);
		failingAutoUpdater(updaterError);
		failingServer();
		const run = await launchMain({ packaged: true, override: server.address, answer: 'yes' });
		expect(process.env[REPORT_OVERRIDE_ENV]).toBeUndefined();
		expect(await run.outcome).toBe('started');
		expect(publishedReports().status()).toEqual({ available: false, answer: 'yes' });

		await vi.waitFor(() =>
			expect(consoleError).toHaveBeenCalledWith('[updater] updater error', updaterError)
		);
		throwUncaught(run, new UncaughtProbeError(MARKER));
		rejectUnhandled(run, new RejectionProbeError(MARKER));
		expect(await requestStatus()).toBe(500);
		expect(await postPageError(h.servers[0].origin)).toBe(204);

		await received(server, 0);
		expect(h.handlerEnvs).toHaveLength(1);
		expect(REPORT_OVERRIDE_ENV in h.handlerEnvs[0]).toBe(false);
		expect(Object.values(h.handlerEnvs[0])).not.toContain(server.address);
	});

	it('page origin is read live: a page error after startup keeps its _app/ frame', async () => {
		quiet();
		const server = await reportServer();
		// The real server, for a port that is only known once it listens.
		h.handler = () => {};
		cleanups.push(async () => {
			h.handler = null;
			for (const started of h.servers.splice(0)) await started.close().catch(() => undefined);
		});
		const run = await launchMain({ override: server.address, answer: 'yes' });
		// Unpackaged, the override is honoured, and still taken out of the env.
		expect(process.env[REPORT_OVERRIDE_ENV]).toBeUndefined();
		expect(await run.outcome).toBe('started');
		expect(publishedReports().status()).toEqual({ available: true, answer: 'yes' });

		expect(await postPageError(h.servers[0].origin)).toBe(204);
		const [event] = await received(server, 1);
		expect(event.tags.source).toBe('page');
		expect(event.exception?.values[0].stacktrace?.frames).toEqual([
			{
				filename: '_app/immutable/nodes/2.AbCd1234.js',
				function: 'showPrice',
				lineno: 12,
				colno: 34
			}
		]);
	});

	it.each([
		['unreadable stores', 'ok'],
		['a report server that hangs', 'hang']
	] as const)('%s change neither the startup order nor quitting', async (_name, mode) => {
		quiet();
		const server = await reportServer(mode);
		const unreadable = mode === 'ok';
		const run = await launchMain({
			override: server.address,
			// A folder where each file should be: it cannot be read on any system.
			...(unreadable
				? {
						prepare: (userData: string) => {
							for (const name of ['report-consent.json', 'report-limits.json', 'report-log.json']) {
								mkdirSync(join(userData, name));
							}
						}
					}
				: { answer: 'yes' as const })
		});
		// During startup, and again once it is done.
		throwUncaught(run, new UncaughtProbeError(MARKER));
		expect(await run.outcome).toBe('started');
		const started = ['loadAdapterHandler', 'startDesktopServer', 'cookies.set', 'BrowserWindow'];
		expect(h.log).toEqual([...started, `loadURL ${ORIGIN}`]);
		rejectUnhandled(run, new RejectionProbeError(MARKER));
		expect(publishedReports().status()).toEqual({
			available: true,
			answer: unreadable ? 'unset' : 'yes'
		});
		// Two reports wait for an answer that never comes; none without a readable "yes".
		await server.settled();
		expect(server.connections).toHaveLength(unreadable ? 0 : 2);

		const began = quit();
		expect((await exited()) - began).toBeLessThan(REPORT_FILES_WAIT_MS / 2);
		expect(h.log.slice(5)).toEqual(['browser.shutdown', 'server.close', 'exit 0']);
	});

	it("quit keeps the last answer: it waits for a 'no' being written", async () => {
		quiet();
		const server = await reportServer();
		const write = held();
		holdConsentWrites(write.promise);
		const run = await launchMain({ override: server.address, answer: 'yes' });
		expect(await run.outcome).toBe('started');
		const consentFile = join(run.userData, REPORT_CONSENT_FILE_NAME);
		let atExit: unknown;
		h.atExit = () => (atExit = JSON.parse(readFileSync(consentFile, 'utf8')));
		cleanups.push(() => (h.atExit = null));

		const saved = publishedReports().setAnswer('no');
		quit();
		await sleep(300);
		expect(h.exits).toEqual([]);
		write.release();
		expect(await saved).toBe(true);
		await exited();
		expect(atExit).toEqual({ version: 1, answer: 'no' });
	});

	it('quit keeps the last answer: a write that never ends holds quitting about 1 second', async () => {
		quiet();
		const server = await reportServer();
		holdConsentWrites(new Promise(() => {}));
		const run = await launchMain({ override: server.address, answer: 'yes' });
		expect(await run.outcome).toBe('started');

		void publishedReports().setAnswer('no');
		const began = quit();
		const waited = (await exited()) - began;
		expect(waited).toBeGreaterThanOrEqual(REPORT_FILES_WAIT_MS - 50);
		expect(waited).toBeLessThan(REPORT_FILES_WAIT_MS + 500);
	});

	it('quit waits for the recent errors to be written', async () => {
		quiet();
		const write = held();
		holdLogWrites(write.promise);
		const run = await launchMain();
		expect(await run.outcome).toBe('started');
		const logFile = join(run.userData, REPORT_LOG_FILE_NAME);
		let atExit: { errors: ReportEvent[] } | undefined;
		h.atExit = () => (atExit = JSON.parse(readFileSync(logFile, 'utf8')));
		cleanups.push(() => (h.atExit = null));

		throwUncaught(run, new UncaughtProbeError(MARKER));
		quit();
		await sleep(300);
		expect(h.exits).toEqual([]);
		write.release();
		await exited();
		expect(atExit?.errors.map(sourceAndType)).toEqual(['main UncaughtProbeError']);
	});

	it('recent errors and an answer never written hold quitting about 1 second in all', async () => {
		quiet();
		const server = await reportServer();
		holdConsentWrites(new Promise(() => {}));
		holdLogWrites(new Promise(() => {}));
		const run = await launchMain({ override: server.address, answer: 'yes' });
		expect(await run.outcome).toBe('started');

		void publishedReports().setAnswer('no');
		throwUncaught(run, new UncaughtProbeError(MARKER));
		const began = quit();
		const waited = (await exited()) - began;
		expect(waited).toBeGreaterThanOrEqual(REPORT_FILES_WAIT_MS - 50);
		expect(waited).toBeLessThan(REPORT_FILES_WAIT_MS + 500);
		// Withdrawn before the error: nothing went out.
		await received(server, 0);
	});

	it.each([
		['the alerts key cannot be used', 'key'],
		['a step after the server started fails', 'late']
	] as const)(
		'a startup failure is offered in the diagnostics and never sent: %s',
		async (_name, stage) => {
			quiet();
			const server = await reportServer();
			const failure = stage === 'key' ? new KeyProbeError(MARKER) : new LateProbeError(MARKER);
			if (stage === 'late') {
				h.trayError = failure;
				cleanups.push(() => (h.trayError = null));
			}
			h.choices = [SAVE_DIAGNOSTICS];
			h.saveAs = 'saved-diagnostics.json';
			h.saveDialogs.length = 0;
			cleanups.push(() => {
				h.choices = [];
				h.saveAs = null;
			});
			const run = await launchMain({
				override: server.address,
				answer: 'yes',
				...(stage === 'key' ? { loadKey: () => Promise.reject(failure) } : {})
			});
			if (stage === 'key') expect(await run.outcome).toBe('failed');
			else await expect(run.outcome).rejects.toBe(failure);

			await exited();
			expect(h.log.at(-1)).toBe('exit 1');
			expect(h.saveDialogs).toEqual([
				expect.objectContaining({ defaultPath: join(h.documents, DIAGNOSTICS_FILE_NAME) })
			]);
			const saved = readFileSync(join(h.documents, 'saved-diagnostics.json'), 'utf8');
			expect(saved).not.toContain(MARKER);
			const { errors } = JSON.parse(saved) as { errors: ReportEvent[] };
			expect(errors.map(sourceAndType)).toEqual([`main ${failure.name}`]);

			// Seen once, it stays unsent when it turns up again.
			throwUncaught(run, failure);
			await received(server, 0);
		}
	);

	it('a late startup failure leaves its message in no output, record or report', async () => {
		/** Every console call, as the console would print it: an error with its stack. */
		const printed: string[] = [];
		for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
			const spy = vi
				.spyOn(console, level)
				.mockImplementation((...args: unknown[]) => void printed.push(format(...args)));
			cleanups.push(() => spy.mockRestore());
		}
		const server = await reportServer();
		// Its message could hold the alerts key; only its type and code may show.
		const failure = Object.assign(new LateProbeError(MARKER), { code: 'ERR_PROBE_FAILED' });
		h.trayError = failure;
		cleanups.push(() => (h.trayError = null));
		const run = await launchMain({ override: server.address, answer: 'yes' });
		await expect(run.outcome).rejects.toBe(failure);
		await exited();

		expect(printed.filter((text) => text.includes(MARKER))).toEqual([]);
		expect(printed).toContainEqual(expect.stringMatching(/LateProbeError.*ERR_PROBE_FAILED/));
		const recorded = readFileSync(join(run.userData, REPORT_LOG_FILE_NAME), 'utf8');
		expect(recorded).toContain('LateProbeError');
		expect(recorded).not.toContain(MARKER);
		expect(publishedReports().diagnostics()).not.toContain(MARKER);
		await received(server, 0);
	});
});

describe('main.ts wiring of the startup dialog and the updater log', () => {
	it('a failed save of the diagnostics is told as one, and logged by its code only', async () => {
		const consoleError = quiet();
		h.choices = [SAVE_DIAGNOSTICS];
		// The save dialog answers with a folder that does not exist.
		h.saveAs = 'no-such-folder/diagnostics.json';
		h.messageDetails.length = 0;
		cleanups.push(() => {
			h.choices = [];
			h.saveAs = null;
		});
		const run = await launchMain({ loadKey: () => Promise.reject(new KeyProbeError(MARKER)) });
		expect(await run.outcome).toBe('failed');
		await exited();

		// Shown again, with the notice, after the save failed; then Quit.
		expect(h.log.filter((entry) => entry === 'showMessageBoxSync')).toHaveLength(2);
		expect(h.log.at(-1)).toBe('exit 1');
		expect(h.messageDetails[1]).toContain('could not be saved there');
		expect(consoleError).toHaveBeenCalledWith(
			'desktop startup: saving the diagnostics failed (ENOENT)'
		);
		const printed = consoleError.mock.calls.map((args) => format(...args));
		expect(printed.filter((text) => text.includes('no-such-folder'))).toEqual([]);
	});

	it('an updater log line without an error reports nothing; one with an error is sent', async () => {
		const consoleError = quiet();
		const server = await reportServer();
		h.updaterLogs.length = 0;
		await importMain({ packaged: true, baked: server.address, answer: 'yes' });
		expect(h.updaterLogs).toHaveLength(1);
		const [log] = h.updaterLogs;

		// As the updater logs a notification that was not shown: a message, no error.
		log.error('update notification for 0.3.0: denied');
		expect(consoleError).toHaveBeenCalledWith(
			'[updater] update notification for 0.3.0: denied',
			''
		);
		log.error('updater error', new UpdaterProbeError(MARKER));
		const events = await received(server, 1);
		expect(events.map(sourceAndType)).toEqual(['updater UpdaterProbeError']);
	});

	it.each([
		['packaged', true, APP_ID],
		['unpackaged', false, process.execPath]
	] as const)('on Windows, %s, main hands runDesktop its app id', async (_name, packaged, id) => {
		const before = h.deps.length;
		await importMain({ platform: 'win32', packaged });
		expect(h.deps).toHaveLength(before + 1);
		expect((h.deps.at(-1) as LifecycleDeps).appUserModelId).toBe(id);
	});
});

/** electron-updater's autoUpdater, finding nothing until `download` is called. */
function idleAutoUpdater() {
	const listeners: [string, (event: { version: string }) => void][] = [];
	const calls = { checks: 0, installs: [] as unknown[][] };
	const updater = {
		on(event: string, listener: (event: { version: string }) => void) {
			listeners.push([event, listener]);
			return updater;
		},
		async checkForUpdates() {
			calls.checks++;
			return null;
		},
		quitAndInstall: (...args: unknown[]) => void calls.installs.push(args)
	};
	h.autoUpdater = updater;
	cleanups.push(() => (h.autoUpdater = {}));
	return {
		calls,
		download(version: string) {
			for (const [event, listener] of listeners) {
				if (event === 'update-downloaded') listener({ version });
			}
		}
	};
}

/** The updater main published for the packaged e2e suite, if it did. */
const publishedUpdater = () =>
	(globalThis as Record<symbol, unknown>)[Symbol.for('price-check.updater')] as
		UpdaterHandle | undefined;

describe('main.ts wiring of the key, the tray, the menu and the updates', () => {
	it('the alerts key is loaded from the file asked for, with safeStorage and the platform', async () => {
		await importMain();
		const { loadKey } = h.deps.at(-1) as LifecycleDeps;
		const { safeStorage } = await import('electron');

		expect(await loadKey('/data/alerts.key')).toBe(h.key);

		expect(h.keyCalls).toEqual([
			['/data/alerts.key', { safeStorage: expect.anything(), platform: process.platform }]
		]);
		expect((h.keyCalls[0][1] as { safeStorage: unknown }).safeStorage).toBe(safeStorage);
	});

	it("the tray gets Electron's classes, the lifecycle's actions, the login item and the icons", async () => {
		quiet();
		const run = await launchMain();
		expect(await run.outcome).toBe('started');
		const { Tray, Menu } = await import('electron');

		expect(h.trays).toHaveLength(1);
		const [deps, actions] = h.trays[0] as [Record<string, unknown>, Record<string, unknown>];
		expect(deps.Tray).toBe(Tray);
		expect(deps.Menu).toBe(Menu);
		expect(deps.platform).toBe(process.platform);
		expect(actions).toEqual({
			showWindow: expect.any(Function),
			quitApp: expect.any(Function),
			restartToUpdate: expect.any(Function),
			loginItem: expect.anything(),
			// Below main.ts's parent folder, which is the app's root only once bundled.
			iconDir: join(HERE, '..', 'src', 'desktop', 'assets')
		});
		// main's own, as runDesktop gets it.
		expect(actions.loginItem).toBe((h.deps.at(-1) as LifecycleDeps).loginItem);
	});

	it.each([
		['set once the app has started', undefined, 'started', 1],
		['not set after a failed startup', () => Promise.reject(new Error('no key')), 'failed', 0]
	] as const)('on macOS the app menu is %s', async (_name, loadKey, outcome, menus) => {
		quiet();
		// For the whole launch: the menu is made at its end.
		cleanups.push(overrideProcess('platform', 'darwin'));
		const run = await launchMain({ loadKey });
		expect(await run.outcome).toBe(outcome);
		if (outcome === 'failed') await exited();
		expect(h.appMenus).toBe(menus);
	});

	it('a packaged launch publishes its updater: status and checkNow reach it', async () => {
		quiet();
		const { calls, download } = idleAutoUpdater();
		const run = await launchMain({ packaged: true, platform: 'linux' });
		expect(await run.outcome).toBe('started');
		const handle = publishedUpdater();
		expect(handle?.status()).toEqual({ state: 'idle', version: null, notified: [] });

		// The check made at launch is over before another is asked for.
		expect(calls.checks).toBe(1);
		await sleep(0);
		await handle!.checkNow();
		expect(calls.checks).toBe(2);

		download('0.3.0');
		expect(handle!.status()).toEqual({
			state: 'downloaded',
			version: '0.3.0',
			notified: ['0.3.0']
		});
	});

	it.each([
		['quitting installs it', false],
		['the published restart installs it and starts the new version', true]
	] as const)('a downloaded update: %s', async (_name, restart) => {
		quiet();
		const { calls, download } = idleAutoUpdater();
		const run = await launchMain({ packaged: true, platform: 'linux' });
		expect(await run.outcome).toBe('started');
		download('0.3.0');

		if (restart) publishedUpdater()!.restart();
		quit();
		await exited();
		expect(calls.installs).toEqual([[true, restart]]);
	});

	it('an unpackaged launch hands runDesktop no updates and publishes no updater', async () => {
		quiet();
		const run = await launchMain();
		expect(await run.outcome).toBe('started');
		expect('updates' in (h.deps.at(-1) as LifecycleDeps)).toBe(false);
		expect(publishedUpdater()).toBeUndefined();
	});
});

describe('main.ts when handling a startup failure fails too', () => {
	const failure = () => Object.assign(new LateProbeError(MARKER), { code: 'ERR_PROBE_FAILED' });

	it('a server that does not close is logged by type and code; the first error is shown', async () => {
		const consoleError = quiet();
		h.messageDetails.length = 0;
		h.setCookie = () => Promise.reject(new Error('cookie store unavailable'));
		h.closeError = failure();
		cleanups.push(() => {
			h.setCookie = () => Promise.resolve();
			h.closeError = null;
		});
		const run = await launchMain();
		expect(await run.outcome).toBe('failed');
		await exited();

		expect(consoleError).toHaveBeenCalledWith(
			'desktop startup: closing the server failed (LateProbeError, code ERR_PROBE_FAILED)'
		);
		const printed = consoleError.mock.calls.map((args) => format(...args));
		expect(printed.filter((text) => text.includes(MARKER))).toEqual([]);
		expect(h.messageDetails).toEqual([expect.stringContaining('cookie store unavailable')]);
	});

	it('an error box that fails is logged by type and code, and the app still exits', async () => {
		const consoleError = quiet();
		h.trayError = new Error('no tray');
		h.boxError = failure();
		cleanups.push(() => {
			h.trayError = null;
			h.boxError = null;
		});
		const run = await launchMain();
		await expect(run.outcome).rejects.toThrow('no tray');
		await exited();

		expect(consoleError).toHaveBeenCalledWith(
			'desktop startup: showing the error failed (LateProbeError, code ERR_PROBE_FAILED)'
		);
		expect(h.log.at(-1)).toBe('exit 1');
	});
});

describe('main.ts report context and stores across launches', () => {
	/** A system and an architecture both listed in report-event.ts, other than this one's. */
	const otherPlatform = process.platform === 'linux' ? 'darwin' : 'linux';
	const otherArch = process.arch === 'x64' ? 'arm64' : 'x64';

	it.each([
		['this machine', undefined, undefined],
		['another machine', otherPlatform, otherArch]
	] as const)(
		"a sent event carries main's own app version, OS and architecture: %s",
		async (_name, platform, arch) => {
			quiet();
			const server = await reportServer();
			const run = await importMain({
				override: server.address,
				answer: 'yes',
				appVersion: '0.2.7',
				platform,
				arch
			});
			// After the load: main took both then, not when the report is made.
			throwUncaught(run, new UncaughtProbeError(MARKER));
			const [event] = await received(server, 1);
			expect(event.release).toBe('price-check@0.2.7');
			expect(event.tags).toMatchObject({
				source: 'main',
				os: platform ?? process.platform,
				arch: arch ?? process.arch
			});
		}
	);

	it.each([
		// The last minute of the same UTC day: the counts carry over.
		['the same UTC day', '2026-12-12T23:59:00.000Z', 1],
		// Past midnight UTC: a new day, with every count back at zero.
		['the next UTC day', '2026-12-13T00:01:00.000Z', 3]
	] as const)(
		"main's limits keep their counts across two launches on one userData: %s",
		async (_name, secondLaunch, sent) => {
			quiet();
			pinClock('2026-12-12T12:00:00.000Z');
			const server = await reportServer();
			const first = await importMain({ override: server.address, answer: 'yes' });
			// At most 3 a day from one source: the fourth stays unsent.
			for (let i = 0; i < 4; i++) throwUncaught(first, new UncaughtProbeError(MARKER));
			await received(server, 3);

			pinClock(secondLaunch);
			const second = await launchMain({ override: server.address, userData: first.userData });
			expect(await second.outcome).toBe('started');
			throwUncaught(second, new UncaughtProbeError(MARKER));
			rejectUnhandled(second, new RejectionProbeError(MARKER));
			// Another source has its own count: this launch can send whatever the day.
			expect(await postPageError(ORIGIN)).toBe(204);
			const events = await received(server, 3 + sent);
			const mainSent = sent === 1 ? [] : ['main RejectionProbeError', 'main UncaughtProbeError'];
			expect(events.slice(3).map(sourceAndType).sort()).toEqual([...mainSent, 'page TypeError']);
			expect(events.slice(0, 3).map((event) => event.timestamp)).toEqual(
				Array(3).fill('2026-12-12T12:00:00.000Z')
			);
		}
	);

	it.each(['yes', 'no'] as const)(
		"the answer '%s' holds, and is not asked again, after a launch with a new app version",
		async (answer) => {
			quiet();
			const server = await reportServer();
			const first = await launchMain({ override: server.address, appVersion: '0.2.2' });
			expect(await first.outcome).toBe('started');
			expect(publishedReports().status()).toEqual({ available: true, answer: 'unset' });
			expect(await publishedReports().setAnswer(answer)).toBe(true);

			const second = await launchMain({
				override: server.address,
				userData: first.userData,
				appVersion: '0.3.0'
			});
			expect(await second.outcome).toBe('started');
			// The window asks only while the answer is 'unset' (routes/+layout.server.ts).
			expect(publishedReports().status()).toEqual({ available: true, answer });
			throwUncaught(second, new UncaughtProbeError(MARKER));
			const events = await received(server, answer === 'yes' ? 1 : 0);
			expect(events.map((event) => event.release)).toEqual(
				answer === 'yes' ? ['price-check@0.3.0'] : []
			);
		}
	);
});

describe('main.ts wiring of the fallback browser', () => {
	/** A loopback fixture origin, as the desktop e2e suite would give: not the app's. */
	const TEST_ORIGIN = 'http://127.0.0.1:43999';
	const PAGE_URL = `${TEST_ORIGIN}/dp/B0TESTASIN`;
	const AMAZON_PAGE = 'https://www.amazon.co.uk/dp/B0TESTASIN';
	/** What the app's own start logs, with no fallback window or partition in it. */
	const STARTED = ['loadAdapterHandler', 'startDesktopServer', 'cookies.set', 'BrowserWindow'];

	/** The browser main handed loadAdapterHandler. */
	function serverBrowser(): BrowserBridge {
		expect(h.bridges).toHaveLength(1);
		const { browser } = h.bridges[0] as ServerBridges;
		expect(browser).toBeDefined();
		return browser!;
	}

	/** The one fetcher this launch built. */
	function builtFetcher(): BrowserFetcher {
		expect(h.fetchers).toHaveLength(1);
		return h.fetchers[0];
	}

	function load(browser: BrowserBridge, url = PAGE_URL): Promise<BrowserPage> {
		return browser.load(url, { signal: new AbortController().signal });
	}

	/** A captcha image the real policy grants under the seam. */
	const IMAGE_URL = `${TEST_ORIGIN}/captcha/abc/Captcha_xyz.jpg`;

	function readCaptcha(browser: BrowserBridge, url = IMAGE_URL): Promise<CaptchaReading> {
		return browser.readCaptcha!(url, { signal: new AbortController().signal });
	}

	/** A judge that leaves every page alone, and the URL of each page it was asked about. */
	function recordingJudge() {
		const seen: string[] = [];
		const judge: SolveJudge = async ({ url }) => {
			seen.push(url);
			return 'keep';
		};
		return { judge, seen };
	}

	const requestRecord = () => (globalThis as Record<symbol, unknown>)[BROWSER_REQUESTS_KEY];

	it.each([
		['a real launch', undefined],
		['a launch under the seam', TEST_ORIGIN]
	] as const)(
		'made only when needed: no partition or shop window at launch, %s',
		async (_name, browserOrigin) => {
			quiet();
			const run = await launchMain({ browserOrigin });
			expect(await run.outcome).toBe('started');
			// One fetcher, built at load, and nothing of it or of the solve window made: the
			// app's window is the only one.
			builtFetcher();
			expect(serverBrowser().solveWindowOpenedAt!()).toBeNull();
			expect(h.log).toEqual([...STARTED, `loadURL ${ORIGIN}`]);
			expect(h.partitions).toEqual([]);
			expect(h.windows).toHaveLength(1);
		}
	);

	it("a real launch hands loadAdapterHandler the fetcher's own calls, on the Amazon hosts", async () => {
		quiet();
		const run = await launchMain();
		expect(await run.outcome).toBe('started');
		expect(serverBrowser().load).toBe(builtFetcher().load);
		expect(serverBrowser().readCaptcha).toBeDefined();
		expect(serverBrowser().readCaptcha).toBe(builtFetcher().readCaptcha);
		expect(h.policyOptions).toStrictEqual([{}]);
		const { policy, app } = h.fetcherDeps[0];
		expect(policy.allowNavigation(AMAZON_PAGE, true)).toBe(true);
		expect(policy.allowNavigation(PAGE_URL, true)).toBe(false);
		// Electron's app, whose name and version the fetcher takes out of the user agent.
		expect(app.getName()).toBe('price-check-app');
		expect(app.getVersion()).toBe('0.2.2');
	});

	it.each<[string, MainSetup]>([
		['on Linux', { platform: 'linux' }],
		['on macOS', { platform: 'darwin' }],
		['on Windows', { platform: 'win32' }],
		['in a packaged app', { packaged: true, platform: 'linux' }],
		['with a test origin', { browserOrigin: TEST_ORIGIN }],
		['with a test origin the seam refuses', { browserOrigin: 'http://localhost:43999' }]
	])(
		'with the no-sandbox switch it starts with no browser and no shop window: %s',
		async (_name, setup) => {
			quiet();
			// Packaged, a finished startup starts the updater.
			if (setup.packaged) failingAutoUpdater(new Error('offline'));
			const run = await launchMain({ ...setup, switches: ['no-sandbox'] });
			expect(await run.outcome).toBe('started');

			expect(h.bridges).toHaveLength(1);
			const bridges = h.bridges[0] as ServerBridges;
			expect(bridges.browserOff).toBe('no_sandbox');
			expect(bridges.browser).toBeUndefined();
			// Not built at all, so nothing in this launch could open one later.
			expect(h.fetchers).toEqual([]);
			expect(h.policyOptions).toEqual([]);
			expect(h.partitions).toEqual([]);
			// The app's own window is the only one.
			expect(h.log).toEqual([...STARTED, `loadURL ${ORIGIN}`]);
			expect(h.windows).toHaveLength(1);
			expect(requestRecord()).toBeUndefined();
			expect(process.env[BROWSER_TEST_ORIGIN_ENV]).toBeUndefined();
			const lines = vi.mocked(console.log).mock.calls.map((args) => format(...args));
			expect(lines.filter((line) => line.includes('sandbox'))).toEqual([
				"[desktop] Chromium's sandbox is off: no Amazon page is opened in a browser"
			]);
		}
	);

	it('with the no-sandbox switch it quits like any other launch', async () => {
		const consoleError = quiet();
		const run = await launchMain({ switches: ['no-sandbox'] });
		expect(await run.outcome).toBe('started');
		quit();
		await exited();
		expect(h.log.slice(-2)).toEqual(['server.close', 'exit 0']);
		// Quitting goes on past a step that throws, and only logs it.
		expect(consoleError.mock.calls).toEqual([]);
	});

	it('with the no-sandbox switch a failed startup still shows its own error', async () => {
		quiet();
		h.messageDetails.length = 0;
		h.setCookie = () => Promise.reject(new Error('cookie store unavailable'));
		cleanups.push(() => (h.setCookie = () => Promise.resolve()));
		const run = await launchMain({ switches: ['no-sandbox'] });
		expect(await run.outcome).toBe('failed');
		await exited();
		expect(h.messageDetails).toEqual([expect.stringContaining('cookie store unavailable')]);
	});

	it('without the switch the browser is published as before, and no reason for none', async () => {
		quiet();
		// Another sandbox switch, which leaves Chromium's own sandbox on.
		const run = await launchMain({ switches: ['no-zygote-sandbox'] });
		expect(await run.outcome).toBe('started');
		expect(serverBrowser().load).toBe(builtFetcher().load);
		expect((h.bridges[0] as ServerBridges).browserOff).toBeUndefined();
		const lines = vi.mocked(console.log).mock.calls.map((args) => format(...args));
		expect(lines.filter((line) => line.includes('sandbox'))).toEqual([]);
	});

	it('app cookies stay out: the first load makes persist:shop-browser, never the default session', async () => {
		quiet();
		const run = await launchMain({ browserOrigin: TEST_ORIGIN });
		expect(await run.outcome).toBe('started');

		expect(await load(serverBrowser())).toEqual({ url: PAGE_URL, status: 200, html: FAKE_HTML });
		expect(h.log).toEqual([
			...STARTED,
			`loadURL ${ORIGIN}`,
			'fromPartition persist:shop-browser',
			'BrowserWindow persist:shop-browser'
		]);
		expect(h.partitions.map((partition) => partition.name)).toEqual(['persist:shop-browser']);
		const [partition] = h.partitions;
		// The policy is on the partition, and the session cookie only on the default session.
		expect(partition.requestListeners).toHaveLength(1);
		expect(partition.cookies).toEqual([]);
		expect(h.cookieDetails).toEqual([cookieDetails(ORIGIN, launchSecret())]);
		// The app's own token is gone, so main gave the fetcher Electron's app.
		expect(partition.userAgent).not.toBe('');
		expect(partition.userAgent).not.toContain('price-check-app');
		expect(partition.userAgent).not.toContain('Electron');
	});

	it('the variable reaches neither process.env nor the server env', async () => {
		quiet();
		const run = await launchMain({ browserOrigin: TEST_ORIGIN });
		expect(await run.outcome).toBe('started');
		expect(process.env[BROWSER_TEST_ORIGIN_ENV]).toBeUndefined();
		expect(h.handlerEnvs).toHaveLength(1);
		expect(BROWSER_TEST_ORIGIN_ENV in h.handlerEnvs[0]).toBe(false);
		expect(Object.values(h.handlerEnvs[0])).not.toContain(TEST_ORIGIN);
	});

	it('a packaged app with the variable set ignores it: the fetcher gets amazon.co.uk only', async () => {
		quiet();
		await importMain({ packaged: true, browserOrigin: TEST_ORIGIN });
		expect(process.env[BROWSER_TEST_ORIGIN_ENV]).toBeUndefined();
		expect(h.policyOptions).toStrictEqual([{}]);
		const { policy } = h.fetcherDeps[0];
		expect(policy.allowNavigation(PAGE_URL, true)).toBe(false);
		expect(policy.allowRequest(`${TEST_ORIGIN}/a.js`, 'script')).toBe(false);
		expect(policy.allowNavigation(AMAZON_PAGE, true)).toBe(true);
	});

	it.each([
		['without the test origin', false, undefined],
		['in a packaged app', true, TEST_ORIGIN]
	] as const)(
		'request record only under the seam: none %s',
		async (_name, packaged, browserOrigin) => {
			quiet();
			await importMain({ packaged, browserOrigin });
			expect(requestRecord()).toBeUndefined();
			expect(BROWSER_REQUESTS_KEY in globalThis).toBe(false);
			expect(h.policyOptions).toStrictEqual([{}]);
		}
	);

	it('request record only under the seam: there, every request the partition sees', async () => {
		quiet();
		const run = await launchMain({ browserOrigin: TEST_ORIGIN });
		expect(await run.outcome).toBe('started');
		expect(h.policyOptions).toEqual([
			{ testOrigin: TEST_ORIGIN, onDecision: expect.any(Function) }
		]);
		expect(requestRecord()).toEqual([]);

		await load(serverBrowser());
		const [listener] = h.partitions[0].requestListeners;
		const answers: boolean[] = [];
		listener({ url: PAGE_URL, resourceType: 'mainFrame' }, ({ cancel }) => answers.push(cancel));
		const asset = 'https://m.media-amazon.com/images/I/a.js';
		listener({ url: asset, resourceType: 'script' }, ({ cancel }) => answers.push(cancel));
		expect(answers).toEqual([false, true]);
		expect(requestRecord()).toEqual([
			{ url: PAGE_URL, resourceType: 'mainFrame', allowed: true },
			{ url: asset, resourceType: 'script', allowed: false }
		]);
	});

	it.each([
		['a real launch', undefined],
		['a launch under the seam', TEST_ORIGIN]
	] as const)('quit stops the browser: %s', async (_name, browserOrigin) => {
		quiet();
		const run = await launchMain({ browserOrigin });
		expect(await run.outcome).toBe('started');
		if (browserOrigin !== undefined) await load(serverBrowser());

		quit();
		await exited();
		// First, before the server: then nothing loads any more.
		const stopping = h.log.slice(h.log.indexOf('browser.shutdown'));
		expect(stopping).toEqual(['browser.shutdown', 'server.close', 'exit 0']);
		expect(h.windows.slice(1).map((window) => window.destroyed)).toEqual(
			browserOrigin === undefined ? [] : [true]
		);
		expect(await load(serverBrowser())).toEqual({ refused: 'stopped' });
	});

	it.each([
		['a real launch', undefined, AMAZON_PAGE],
		['a launch under the seam', TEST_ORIGIN, PAGE_URL]
	] as const)(
		'quit stops the browser and the solve window: %s',
		async (_name, browserOrigin, opened) => {
			quiet();
			const run = await launchMain({ browserOrigin });
			expect(await run.outcome).toBe('started');
			const browser = serverBrowser();
			const { judge } = recordingJudge();
			expect(await browser.openSolveWindow!(AMAZON_PAGE, judge)).toBe(true);
			expect(h.windows.slice(1).map((window) => window.loads)).toEqual([[opened]]);
			expect(browser.solveWindowOpenedAt!()).toEqual(expect.any(Number));

			quit();
			await exited();
			expect(h.windows[1].destroyed).toBe(true);
			expect(browser.solveWindowOpenedAt!()).toBeNull();
			expect(await browser.openSolveWindow!(AMAZON_PAGE, judge)).toBe(false);
			expect(h.windows).toHaveLength(2);
		}
	);

	it('the hidden browser and the solve window share one partition, made once', async () => {
		quiet();
		const run = await launchMain({ browserOrigin: TEST_ORIGIN });
		expect(await run.outcome).toBe('started');
		await serverBrowser().openSolveWindow!(AMAZON_PAGE, recordingJudge().judge);
		await load(serverBrowser());
		await readCaptcha(serverBrowser());
		expect(h.log.slice(STARTED.length + 1)).toEqual([
			'fromPartition persist:shop-browser',
			'BrowserWindow persist:shop-browser',
			'BrowserWindow persist:shop-browser'
		]);
		expect(h.partitions[0].requestListeners).toHaveLength(1);
	});

	it('the real matcher is wired, with nativeImage to decode for it', async () => {
		quiet();
		const run = await launchMain({ browserOrigin: TEST_ORIGIN });
		expect(await run.outcome).toBe('started');
		// Imported after main, so these are the modules this launch loaded.
		const { solveCaptcha } = await import('./captcha/solve.ts');
		const { nativeImage } = await import('electron');
		const { captcha } = h.fetcherDeps[0];
		expect(captcha?.solve).toBe(solveCaptcha);
		expect(captcha?.nativeImage).toBe(nativeImage);
		// The whole way through the bridge: fetched, decoded and, being blank, not read.
		expect(await readCaptcha(serverBrowser())).toEqual({ unreadable: true });
		expect(h.partitions[0].fetched).toEqual([IMAGE_URL]);
	});

	it('under the seam the solve window opens the test origin, and its judge sees Amazon', async () => {
		quiet();
		const run = await launchMain({ browserOrigin: TEST_ORIGIN });
		expect(await run.outcome).toBe('started');
		const { judge, seen } = recordingJudge();
		expect(await serverBrowser().openSolveWindow!(`${AMAZON_PAGE}?psc=1#top`, judge)).toBe(true);
		const window = h.windows[1];
		expect(window.loads).toEqual([`${PAGE_URL}?psc=1#top`]);
		await vi.waitFor(() => expect(seen).toEqual([`${AMAZON_PAGE}?psc=1#top`]));

		window.land(`${TEST_ORIGIN}/errors/validateCaptcha?a=b`);
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		expect(seen[1]).toBe('https://www.amazon.co.uk/errors/validateCaptcha?a=b');
	});

	it('under the seam only the solve window is mapped: a load or an image is not', async () => {
		quiet();
		const run = await launchMain({ browserOrigin: TEST_ORIGIN });
		expect(await run.outcome).toBe('started');
		const browser = serverBrowser();
		expect(await load(browser, AMAZON_PAGE)).toEqual({ refused: 'off_site' });
		const image = 'https://www.amazon.co.uk/captcha/abc/Captcha_xyz.jpg';
		expect(await readCaptcha(browser, image)).toEqual({ refused: 'off_site' });
		// Another host is not mapped either, so the policy refuses it.
		const { judge } = recordingJudge();
		for (const url of [
			'https://evil.example/dp/B0TESTASIN',
			'http://www.amazon.co.uk/dp/B0TESTASIN',
			'not a url'
		]) {
			expect(await browser.openSolveWindow!(url, judge), url).toBe(false);
		}
		expect(h.windows).toHaveLength(1);
		expect(h.partitions).toEqual([]);
	});

	it.each([
		['without the test origin', false, undefined],
		['in a packaged app', true, TEST_ORIGIN]
	] as const)('no mapping in a real launch: %s', async (_name, packaged, browserOrigin) => {
		quiet();
		// Packaged, a finished startup starts the updater.
		failingAutoUpdater(new Error('offline'));
		const run = await launchMain({ packaged, browserOrigin });
		expect(await run.outcome).toBe('started');
		const browser = serverBrowser();
		const { judge, seen } = recordingJudge();
		expect(await browser.openSolveWindow!(PAGE_URL, judge)).toBe(false);
		expect(h.windows).toHaveLength(1);

		expect(await browser.openSolveWindow!(AMAZON_PAGE, judge)).toBe(true);
		const window = h.windows[1];
		expect(window.loads).toEqual([AMAZON_PAGE]);
		// A page the policy would never let it reach: the judge is told where it really is.
		window.land(PAGE_URL);
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		expect(seen[1]).toBe(PAGE_URL);
	});

	it('a test origin the seam refuses fails startup before the server env is built', async () => {
		h.messageDetails.length = 0;
		const consoleError = quiet();
		const run = await launchMain({ browserOrigin: 'http://localhost:43999' });
		expect(process.env[BROWSER_TEST_ORIGIN_ENV]).toBeUndefined();
		expect(await run.outcome).toBe('failed');
		await exited();
		expect(h.log).toEqual(['browser.shutdown', 'showMessageBoxSync', 'exit 1']);
		expect(h.handlerEnvs).toEqual([]);
		// The fixed refusal, never the value; logged by its type only.
		expect(consoleError.mock.calls.map((args) => format(...args)).join('\n')).not.toContain(
			'localhost:43999'
		);
		expect(BROWSER_TEST_ORIGIN_REFUSED).not.toContain('localhost');
		// The dialog gives the reason, and not the value either.
		expect(h.messageDetails).toHaveLength(1);
		expect(h.messageDetails[0]).toContain(BROWSER_TEST_ORIGIN_REFUSED);
		expect(h.messageDetails[0]).not.toContain('localhost:43999');
	});

	it("a test origin equal to the app server's own origin fails startup; nothing loads", async () => {
		h.messageDetails.length = 0;
		quiet();
		const run = await launchMain({ browserOrigin: ORIGIN });
		expect(await run.outcome).toBe('failed');
		await exited();
		expect(h.log).toEqual([
			'loadAdapterHandler',
			'startDesktopServer',
			'server.close',
			'browser.shutdown',
			'showMessageBoxSync',
			'exit 1'
		]);
		// Written out: the constant would follow its own change.
		expect(h.messageDetails).toHaveLength(1);
		expect(h.messageDetails[0]).toContain(
			"the fallback browser's test origin is the app's own origin: refused"
		);
		expect(h.cookieDetails).toEqual([]);
		expect(await load(serverBrowser(), `${ORIGIN}/`)).toEqual({ refused: 'stopped' });
		expect(h.partitions).toEqual([]);
		expect(h.windows).toEqual([]);
	});

	it("under the seam no load starts before the app's own origin is known", async () => {
		quiet();
		const cookie = deferredCookie();
		h.setCookie = () => cookie.settled;
		cleanups.push(() => (h.setCookie = () => Promise.resolve()));
		const run = await launchMain({ browserOrigin: TEST_ORIGIN });
		await vi.waitFor(() => expect(h.log).toContain('cookies.set'));

		let page: BrowserPage | undefined;
		const loaded = load(serverBrowser()).then((result) => (page = result));
		await sleep(20);
		expect(page).toBeUndefined();
		expect(h.partitions).toEqual([]);

		cookie.release();
		expect(await run.outcome).toBe('started');
		await loaded;
		expect(page).toEqual({ url: PAGE_URL, status: 200, html: FAKE_HTML });
	});

	it("under the seam no image is read and no solve window opens before the app's origin is known", async () => {
		quiet();
		const cookie = deferredCookie();
		h.setCookie = () => cookie.settled;
		cleanups.push(() => (h.setCookie = () => Promise.resolve()));
		const run = await launchMain({ browserOrigin: TEST_ORIGIN });
		await vi.waitFor(() => expect(h.log).toContain('cookies.set'));

		const settled: unknown[] = [];
		const browser = serverBrowser();
		const calls = [
			readCaptcha(browser),
			browser.openSolveWindow!(AMAZON_PAGE, recordingJudge().judge)
		].map((call) => call.then((result) => void settled.push(result)));
		await sleep(20);
		expect(settled).toEqual([]);
		expect(h.partitions).toEqual([]);
		expect(h.windows).toEqual([]);

		cookie.release();
		expect(await run.outcome).toBe('started');
		await Promise.all(calls);
		expect(settled).toHaveLength(2);
		expect(settled).toEqual(expect.arrayContaining([{ unreadable: true }, true]));
	});

	it('a failed startup under the seam refuses an image and opens no solve window', async () => {
		quiet();
		const run = await launchMain({ browserOrigin: ORIGIN });
		expect(await run.outcome).toBe('failed');
		await exited();
		const browser = serverBrowser();
		expect(await readCaptcha(browser, `${ORIGIN}/captcha/a.jpg`)).toEqual({ refused: 'stopped' });
		expect(await browser.openSolveWindow!(AMAZON_PAGE, recordingJudge().judge)).toBe(false);
		expect(h.partitions).toEqual([]);
		expect(h.windows).toEqual([]);
	});

	it('under the seam a load that aborts while held is refused, and never loads', async () => {
		quiet();
		const cookie = deferredCookie();
		h.setCookie = () => cookie.settled;
		cleanups.push(() => (h.setCookie = () => Promise.resolve()));
		const run = await launchMain({ browserOrigin: TEST_ORIGIN });
		await vi.waitFor(() => expect(h.log).toContain('cookies.set'));

		const controller = new AbortController();
		const held = serverBrowser().load(PAGE_URL, { signal: controller.signal });
		controller.abort();
		expect(await held).toEqual({ refused: 'stopped' });
		expect(h.partitions).toEqual([]);

		cookie.release();
		expect(await run.outcome).toBe('started');
	});
});
