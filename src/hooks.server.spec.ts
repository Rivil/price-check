import type { RequestEvent } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelKinds } from '#lib/server/alerts/channels.ts';
import type { DesktopDeps } from '#lib/server/alerts/desktop.ts';
import { publishBrowserBridge } from '#lib/server/browser-bridge.ts';
import { captchaGate } from '#lib/server/captcha/wait.ts';
import { captchaWait, checkFailure, notifyChannel, watch } from '#lib/server/db/schema.ts';
import {
	publishNotifier,
	type DesktopNotice,
	type DesktopNotifier
} from '#lib/server/notify-bridge.ts';
import { publishReportBridge, type ReportBridge } from '#lib/server/report-bridge.ts';
import type { StartOptions } from '#lib/server/scheduler.ts';
import { failure } from '#lib/server/shops/types.ts';
import { createTestDb, type TestDb } from '#lib/server/testing/test-db.ts';
import hooksSource from './hooks.server.ts?raw';

// The real hooks module, with everything it would start or reach replaced: init
// must hand the scheduler the server's env, build flag, db and a check that goes
// through the shared-client checkUrl. Nothing here can make a request (r-01).
// A valid key for the server's ALERTS_ENCRYPTION_KEY: base64 of 32 bytes.
const VALID_KEY = Buffer.alloc(32, 7).toString('base64');

const RUNTIME_KEY = Symbol.for('price-check.runtime');
const NOTIFIER_KEY = Symbol.for('price-check.notifier');
const BROWSER_KEY = Symbol.for('price-check.browser');
const REPORTS_KEY = Symbol.for('price-check.reports');

const mocks = vi.hoisted(() => ({
	db: { name: 'the app db', $client: { close: vi.fn() } },
	env: { building: false, key: undefined as string | undefined, db: undefined as unknown },
	setAlertsKey: vi.fn(),
	realSetAlertsKey: undefined as unknown as (key: Buffer) => void,
	installDesktop: vi.fn(),
	/** What each successful installDesktop returned; undone after every test. */
	installed: [] as (() => void)[],
	/** What each installDesktop threw, so a test can check it never reached the log. */
	installErrors: [] as unknown[],
	order: [] as string[],
	migrateDb: vi.fn(),
	settleUnfinishedChecks: vi.fn(),
	startScheduler: vi.fn(),
	publishRuntime: vi.fn(),
	checkUrl: vi.fn(async (url: string) => ({ ok: false, reason: 'blocked', message: url }))
}));
vi.mock('$app/env', () => ({
	get building() {
		return mocks.env.building;
	}
}));
vi.mock('#lib/server/db/migrate.ts', () => ({ migrateDb: mocks.migrateDb }));
// The real module but for settling, which records its step (a test can run the real one).
vi.mock('#lib/server/checks.ts', async (importOriginal) => {
	const real = await importOriginal<typeof import('#lib/server/checks.ts')>();
	return { ...real, settleUnfinishedChecks: mocks.settleUnfinishedChecks };
});
vi.mock('$app/env/private', () => ({
	CHECK_INTERVAL_HOURS: '12',
	SCHEDULER_DISABLED: '',
	get ALERTS_ENCRYPTION_KEY() {
		return mocks.env.key;
	}
}));
// The real parser and key store; setAlertsKey records the step so its order can be
// checked, then installs the key, so the desktop setup's alertsKey() reads it.
vi.mock('#lib/server/alerts/crypto.ts', async (importOriginal) => {
	const real = await importOriginal<typeof import('#lib/server/alerts/crypto.ts')>();
	mocks.realSetAlertsKey = real.setAlertsKey;
	return { ...real, setAlertsKey: mocks.setAlertsKey };
});
// The real installDesktop; the wrapper records the step and keeps its unregister.
vi.mock('#lib/server/alerts/desktop.ts', async (importOriginal) => {
	const real = await importOriginal<typeof import('#lib/server/alerts/desktop.ts')>();
	mocks.installDesktop.mockImplementation(
		async (...args: Parameters<typeof real.installDesktop>) => {
			try {
				const undo = await real.installDesktop(...args);
				mocks.installed.push(undo);
				mocks.order.push('desktop');
				return undo;
			} catch (error) {
				mocks.installErrors.push(error);
				throw error;
			}
		}
	);
	return { ...real, installDesktop: mocks.installDesktop };
});
// The fake db by default; the desktop tests swap in a real temp-file one.
vi.mock('#lib/server/db/index.ts', () => ({
	get db() {
		return mocks.env.db;
	}
}));
vi.mock('#lib/server/scheduler.ts', () => ({ startScheduler: mocks.startScheduler }));
// The real bridge; publishRuntime records the step so its order can be checked.
vi.mock('#lib/server/runtime-bridge.ts', async (importOriginal) => {
	const real = await importOriginal<typeof import('#lib/server/runtime-bridge.ts')>();
	mocks.publishRuntime.mockImplementation((runtime) => {
		mocks.order.push('published');
		real.publishRuntime(runtime);
	});
	return { ...real, publishRuntime: mocks.publishRuntime };
});
vi.mock('#lib/server/shops/index.ts', () => ({ checkUrl: mocks.checkUrl }));

beforeEach(() => {
	mocks.env.building = false;
	mocks.env.key = VALID_KEY;
	mocks.env.db = mocks.db;
	mocks.order.length = 0;
	mocks.setAlertsKey.mockReset().mockImplementation((key: Buffer) => {
		mocks.order.push('key');
		mocks.realSetAlertsKey(key);
	});
	mocks.installDesktop.mockClear();
	mocks.installErrors.length = 0;
	mocks.migrateDb.mockReset().mockImplementation(async () => {
		// Resolves on a later tick: init must wait for it before starting the scheduler.
		await new Promise((done) => setTimeout(done, 5));
		mocks.order.push('migrated');
	});
	mocks.settleUnfinishedChecks.mockReset().mockImplementation(async () => {
		// Sooner than migrateDb's tick, so settling alongside or ahead of it shows in the
		// order; still a later tick, so a scheduler started without waiting for it shows too.
		await new Promise((done) => setTimeout(done, 1));
		mocks.order.push('settled');
		return 0;
	});
	mocks.startScheduler.mockReset().mockImplementation(() => {
		mocks.order.push('scheduler');
		return null;
	});
	mocks.checkUrl.mockClear();
	mocks.publishRuntime.mockClear();
	mocks.db.$client.close.mockReset();
	delete (globalThis as { [RUNTIME_KEY]?: unknown })[RUNTIME_KEY];
	delete (globalThis as { [NOTIFIER_KEY]?: unknown })[NOTIFIER_KEY];
	delete (globalThis as { [BROWSER_KEY]?: unknown })[BROWSER_KEY];
});
afterEach(() => {
	for (const undo of mocks.installed.splice(0).reverse()) undo();
});

/** What init published, read back through the real bridge. */
async function published() {
	const { readRuntime } = await import('#lib/server/runtime-bridge.ts');
	return readRuntime();
}

describe('hooks.server', () => {
	it('init migrates the app db before starting the scheduler', async () => {
		const hooks = await import('./hooks.server.ts');
		await hooks.init();

		expect(mocks.migrateDb).toHaveBeenCalledExactlyOnceWith(mocks.db);
		expect(mocks.order).toEqual(['key', 'migrated', 'settled', 'scheduler', 'published']);
	});

	it('order', async () => {
		const hooks = await import('./hooks.server.ts');
		await hooks.init();

		// No legacy-channel backfill step any more: key, migrate, settle what the last run
		// left unfinished, scheduler, then publish.
		expect(mocks.order).toEqual(['key', 'migrated', 'settled', 'scheduler', 'published']);
		expect(mocks.settleUnfinishedChecks).toHaveBeenCalledExactlyOnceWith(mocks.db);
		expect(mocks.setAlertsKey).toHaveBeenCalledOnce();
		const [key] = mocks.setAlertsKey.mock.calls[0] as [Buffer];
		expect(Buffer.isBuffer(key)).toBe(true);
		expect(key.equals(Buffer.alloc(32, 7))).toBe(true);
	});

	it('refuses', async () => {
		const short = Buffer.alloc(31, 9).toString('base64');
		for (const key of [undefined, '', short, 'not base64 at all!']) {
			mocks.env.key = key;
			mocks.order.length = 0;
			mocks.migrateDb.mockClear();
			mocks.startScheduler.mockClear();
			const hooks = await import('./hooks.server.ts');

			const error = await Promise.resolve()
				.then(() => hooks.init())
				.then(
					() => null,
					(reason: unknown) => reason as Error
				);
			expect(error, String(key)).toBeInstanceOf(Error);
			expect(error!.message, String(key)).toContain('ALERTS_ENCRYPTION_KEY');
			if (key) expect(error!.message, key).not.toContain(key);
			expect(mocks.setAlertsKey).not.toHaveBeenCalled();
			expect(mocks.migrateDb).not.toHaveBeenCalled();
			expect(mocks.settleUnfinishedChecks).not.toHaveBeenCalled();
			expect(mocks.startScheduler).not.toHaveBeenCalled();
			expect(mocks.publishRuntime).not.toHaveBeenCalled();
			expect(mocks.order).toEqual([]);
		}
	});

	it('build', async () => {
		mocks.env.building = true;
		mocks.env.key = undefined;
		const hooks = await import('./hooks.server.ts');

		await expect(hooks.init()).resolves.toBeUndefined();
		expect(mocks.setAlertsKey).not.toHaveBeenCalled();
		expect(mocks.migrateDb).not.toHaveBeenCalled();
		expect(mocks.settleUnfinishedChecks).not.toHaveBeenCalled();
	});

	it('init does not migrate while building', async () => {
		mocks.env.building = true;
		const hooks = await import('./hooks.server.ts');
		await hooks.init();

		expect(mocks.migrateDb).not.toHaveBeenCalled();
		expect(mocks.startScheduler).toHaveBeenCalledOnce();
		expect(mocks.startScheduler.mock.calls[0][0]).toMatchObject({ building: true });
	});

	it('a failed migration stops startup', async () => {
		mocks.migrateDb.mockRejectedValueOnce(new Error('migration broke'));
		const hooks = await import('./hooks.server.ts');

		await expect(hooks.init()).rejects.toThrow('migration broke');
		expect(mocks.settleUnfinishedChecks).not.toHaveBeenCalled();
		expect(mocks.startScheduler).not.toHaveBeenCalled();
		expect(mocks.publishRuntime).not.toHaveBeenCalled();
	});

	it('publishes the scheduler controls', async () => {
		const controls = { requestPass: vi.fn(), stop: vi.fn(async () => {}) };
		mocks.startScheduler.mockImplementation(() => {
			mocks.order.push('scheduler');
			return controls;
		});
		const hooks = await import('./hooks.server.ts');
		await hooks.init();

		expect(mocks.publishRuntime).toHaveBeenCalledOnce();
		const runtime = await published();
		expect(runtime.requestPass).toBe(controls.requestPass);
		expect(runtime.stop).toBe(controls.stop);
		expect(Object.keys(runtime).sort()).toEqual(['closeDb', 'requestPass', 'stop']);
	});

	it('closeDb closes the app db client once', async () => {
		const hooks = await import('./hooks.server.ts');
		await hooks.init();
		const runtime = await published();
		expect(mocks.db.$client.close).not.toHaveBeenCalled();

		await runtime.closeDb();
		await runtime.closeDb();

		expect(mocks.db.$client.close).toHaveBeenCalledOnce();
	});

	it('a disabled scheduler publishes no-op controls', async () => {
		// The default mock: startScheduler returns null, as under SCHEDULER_DISABLED=1.
		const hooks = await import('./hooks.server.ts');
		await hooks.init();
		const runtime = await published();

		expect(() => runtime.requestPass()).not.toThrow();
		await expect(runtime.stop()).resolves.toBeUndefined();
		await expect(runtime.stop(0)).resolves.toBeUndefined();
	});

	it('init', async () => {
		const hooks = await import('./hooks.server.ts');
		expect(mocks.startScheduler).not.toHaveBeenCalled();

		await hooks.init();

		expect(mocks.startScheduler).toHaveBeenCalledOnce();
		const [options] = mocks.startScheduler.mock.calls[0] as [Record<string, unknown>];
		expect(options).toEqual({
			env: { CHECK_INTERVAL_HOURS: '12', SCHEDULER_DISABLED: '', VITEST: process.env.VITEST },
			building: false,
			db: mocks.db,
			check: expect.any(Function)
		});

		const check = options.check as (url: string) => Promise<unknown>;
		expect(await check('https://www.amazon.co.uk/dp/B0ABC12345')).toEqual({
			ok: false,
			reason: 'blocked',
			message: 'https://www.amazon.co.uk/dp/B0ABC12345'
		});
		expect(mocks.checkUrl).toHaveBeenCalledExactlyOnceWith(
			'https://www.amazon.co.uk/dp/B0ABC12345'
		);
	});
});

describe('hooks.server desktop alerts', () => {
	// A real temp-file db and the real driver registry; the notifier is a fake, so
	// nothing reaches Electron or the OS.
	let h: TestDb;
	let notifier: DesktopNotifier;

	beforeEach(async () => {
		// No registration left over from an earlier test (each install is undone).
		expect(channelKinds()).not.toContain('desktop');
		// createTestDb migrates through the mocked module: let that one call run the real
		// migrations, then forget it, so init's migrateDb is the only step recorded.
		const real = await vi.importActual<typeof import('#lib/server/db/migrate.ts')>(
			'#lib/server/db/migrate.ts'
		);
		mocks.migrateDb.mockImplementationOnce(real.migrateDb);
		h = await createTestDb();
		mocks.migrateDb.mockClear();
		mocks.env.db = h.db;
		notifier = { show: vi.fn(async () => ({ ok: true as const })) };
	});
	afterEach(() => {
		h.dispose();
	});

	const storedKinds = async () => (await h.db.select().from(notifyChannel)).map(({ kind }) => kind);

	it('installs desktop before the first scheduler pass', async () => {
		publishNotifier(notifier);
		const hooks = await import('./hooks.server.ts');
		await hooks.init();

		expect(mocks.order).toEqual([
			'key',
			'migrated',
			'settled',
			'desktop',
			'scheduler',
			'published'
		]);
		expect(mocks.installDesktop).toHaveBeenCalledOnce();
		const [db, key, given] = mocks.installDesktop.mock.calls[0] as unknown[];
		expect(db).toBe(h.db);
		expect((key as Buffer).equals(Buffer.alloc(32, 7))).toBe(true);
		expect(given).toBe(notifier);
		expect(channelKinds()).toContain('desktop');
		expect(await storedKinds()).toEqual(['desktop']);
	});

	it('no Electron, no desktop', async () => {
		// No notifier published, as under pnpm dev or browser e2e (desktop_only_driver).
		const hooks = await import('./hooks.server.ts');
		await hooks.init();

		expect(mocks.installDesktop).not.toHaveBeenCalled();
		expect(channelKinds()).not.toContain('desktop');
		expect(await storedKinds()).toEqual([]);
		expect(mocks.order).toEqual(['key', 'migrated', 'settled', 'scheduler', 'published']);
	});

	it('init settles a check the last run left unfinished', async () => {
		const real =
			await vi.importActual<typeof import('#lib/server/checks.ts')>('#lib/server/checks.ts');
		mocks.settleUnfinishedChecks.mockImplementationOnce(real.settleUnfinishedChecks);
		const claimedAt = new Date('2026-11-02T12:00:00.000Z');
		await h.db.insert(watch).values({
			id: 'w1',
			shop: 'amazon-uk',
			productId: 'B0W1000000',
			canonicalUrl: 'https://www.amazon.co.uk/dp/B0W1000000',
			lastCheckedAt: claimedAt,
			checkStartedAt: claimedAt
		});
		const hooks = await import('./hooks.server.ts');
		await hooks.init();

		expect(mocks.settleUnfinishedChecks).toHaveBeenCalledExactlyOnceWith(h.db);
		expect(await h.db.select().from(watch)).toMatchObject([
			{ id: 'w1', checkStartedAt: null, lastCheckReason: 'fetch_failed' }
		]);
		expect(await h.db.select().from(checkFailure)).toMatchObject([
			{ watchId: 'w1', reason: 'fetch_failed', checkedAt: claimedAt, stage: null }
		]);
	});

	it('watchExists answers from the watch table', async () => {
		await h.db.insert(watch).values({
			id: 'w1',
			shop: 'amazon-uk',
			productId: 'B0W1000000',
			canonicalUrl: 'https://www.amazon.co.uk/dp/B0W1000000',
			title: 'Acme Kettle',
			pricePence: 900,
			targetPence: 1000
		});
		publishNotifier(notifier);
		const hooks = await import('./hooks.server.ts');
		await hooks.init();

		const [, , , deps] = mocks.installDesktop.mock.calls[0] as [
			unknown,
			unknown,
			unknown,
			DesktopDeps
		];
		expect(await deps.watchExists('w1')).toBe(true);
		expect(await deps.watchExists('no-such-watch')).toBe(false);
	});

	describe('captcha', () => {
		const PAGE = 'https://www.amazon.co.uk/dp/B0TESTAAAA';
		const TITLE = 'Amazon needs you to solve a captcha';
		const load = vi.fn(() => Promise.reject(new Error('no page is loaded here')));
		const openSolveWindow = vi.fn(async () => true);
		const solveWindowOpenedAt = vi.fn((): number | null => 1234);
		const show = vi.fn<DesktopNotifier['show']>();

		beforeEach(() => {
			for (const mock of [load, openSolveWindow, solveWindowOpenedAt]) mock.mockClear();
			show.mockReset().mockResolvedValue({ ok: true });
			publishNotifier({ show });
			publishBrowserBridge({ load, openSolveWindow, solveWindowOpenedAt });
		});

		const seedWait = (notifiedAt: Date | null = null) =>
			h.db
				.insert(captchaWait)
				.values({ shop: 'amazon-uk', pageUrl: PAGE, startedAt: new Date(), notifiedAt });
		const notifiedAt = async () => (await h.db.select().from(captchaWait))[0]?.notifiedAt;
		const start = async (): Promise<StartOptions> => {
			const hooks = await import('./hooks.server.ts');
			await hooks.init();
			return mocks.startScheduler.mock.calls[0][0] as StartOptions;
		};
		/** A check that meets a captcha, through the app's own gate. */
		const meetCaptcha = () =>
			captchaGate(h.db).run(
				'amazon-uk',
				() => PAGE,
				async () => failure('blocked', 'Amazon showed a robot check', 'captcha')
			);

		it('no repeat: an already notified wait shows nothing', async () => {
			await seedWait(new Date());
			const { retryNotice } = await start();
			await retryNotice?.();
			expect(retryNotice).toBeTypeOf('function');
			expect(show).not.toHaveBeenCalled();
		});

		// The default startScheduler mock starts none, as with the scheduler off.
		it('a lost notice is sent, once, and never by itself opens the window', async () => {
			await seedWait();
			const { retryNotice } = await start();
			await vi.waitFor(async () => expect(await notifiedAt()).toBeInstanceOf(Date));
			await retryNotice?.();
			expect(show).toHaveBeenCalledTimes(1);
			const [notice] = show.mock.calls[0] as [DesktopNotice];
			expect(notice.title).toBe(TITLE);
			expect(openSolveWindow).not.toHaveBeenCalled();
			expect(load).not.toHaveBeenCalled();
			expect(mocks.checkUrl).not.toHaveBeenCalled();

			expect(await notice.clickPath()).toBeNull();
			expect(openSolveWindow).toHaveBeenCalledExactlyOnceWith(PAGE, expect.any(Function));
		});

		it('startup does not wait for the OS to show it', async () => {
			await seedWait();
			show.mockReturnValue(new Promise(() => {}));
			await start();
			expect(mocks.order).toContain('published');
		});

		it("listener first: a captcha met by the scheduler's first pass is told", async () => {
			const onWait = vi.spyOn(captchaGate(h.db), 'onWait');
			let pass: Promise<unknown> | undefined;
			mocks.startScheduler.mockImplementation(() => {
				// Now, not merely before this pass gets as far as its captcha.
				expect(onWait).toHaveBeenCalledTimes(1);
				pass = meetCaptcha();
				return null;
			});
			await start();
			await pass;
			await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
		});

		it('mode reaches checkUrl', async () => {
			const { check } = await start();
			await check(PAGE, { mode: 'probe' });
			expect(mocks.checkUrl).toHaveBeenCalledExactlyOnceWith(PAGE, { mode: 'probe' });
		});

		it('the scheduler can ask when the solve window was opened', async () => {
			const options = await start();
			expect(options.solveWindowOpenedAt?.()).toBe(1234);
			solveWindowOpenedAt.mockReturnValueOnce(null);
			expect(options.solveWindowOpenedAt?.()).toBeNull();
			// A bridge without a solve window has none open.
			publishBrowserBridge({ load });
			expect(options.solveWindowOpenedAt?.()).toBeNull();
		});

		it('desktop only: without a browser bridge nothing is set up', async () => {
			delete (globalThis as { [BROWSER_KEY]?: unknown })[BROWSER_KEY];
			await seedWait();
			const options = await start();
			expect(options).not.toHaveProperty('retryNotice');
			expect(options).not.toHaveProperty('solveWindowOpenedAt');
			publishBrowserBridge({ load });
			await h.db.delete(captchaWait);
			await meetCaptcha();
			await new Promise((resolve) => setTimeout(resolve, 30));
			expect(show).not.toHaveBeenCalled();
		});

		it('a notice that fails neither stops startup nor logs what it said', async () => {
			await seedWait();
			const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
			try {
				show.mockRejectedValue(new TypeError(`private text ${PAGE}`));
				await start();
				await vi.waitFor(() => expect(logged).toHaveBeenCalledTimes(1));
				expect(mocks.order).toContain('published');
				expect(String(logged.mock.calls[0])).toContain('TypeError');
				expect(String(logged.mock.calls[0])).not.toMatch(/private text|amazon\.co\.uk/);
				expect(await notifiedAt()).toBeNull();
			} finally {
				logged.mockRestore();
			}
		});
	});

	it('a failed desktop seed is logged and startup goes on', async () => {
		// ensureChannel's insert fails for real: the table is gone.
		await h.db.run(sql`drop table notify_channel`);
		publishNotifier(notifier);
		const controls = { requestPass: vi.fn(), stop: vi.fn(async () => {}) };
		mocks.startScheduler.mockImplementation(() => {
			mocks.order.push('scheduler');
			return controls;
		});
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		const hooks = await import('./hooks.server.ts');
		let logged: unknown[][];
		try {
			await expect(hooks.init()).resolves.toBeUndefined();
		} finally {
			logged = [...consoleError.mock.calls];
			consoleError.mockRestore();
		}

		// The scheduler still starts and main still gets its controls.
		expect(mocks.order).toEqual(['key', 'migrated', 'settled', 'scheduler', 'published']);
		expect((await published()).requestPass).toBe(controls.requestPass);
		// installDesktop undid its registration, so no driver without a row.
		expect(channelKinds()).not.toContain('desktop');
		// One line: the error's type and frames, never its message (a query's params).
		expect(mocks.installErrors).toHaveLength(1);
		const [error] = mocks.installErrors as Error[];
		expect(logged).toHaveLength(1);
		const [line] = logged[0] as [string];
		expect(line).toMatch(/^\[server\] desktop alerts not set up: \w+/);
		expect(error.message).not.toBe('');
		expect(line).not.toContain(error.message);
		expect(line).not.toContain('notify_channel');
	});
});

describe('handle', () => {
	function fakeEvent(path: string, headers: Record<string, string>) {
		const url = new URL(path, 'http://localhost:5173');
		return {
			url,
			route: { id: url.pathname },
			request: new Request(url, { headers }),
			cookies: { get: () => undefined, getAll: () => [] },
			locals: {}
		} as unknown as RequestEvent;
	}

	async function run(event: RequestEvent) {
		const { handle } = await import('./hooks.server.ts');
		const resolve = vi.fn(async () => new Response('ok'));
		const res = await handle({ event, resolve });
		return { res, resolve };
	}

	it('handle guards /health', async () => {
		// The guard runs first for every path: no /health bypass ahead of it.
		const { res, resolve } = await run(fakeEvent('/health', { host: 'evil.example' }));

		expect(res.status).toBe(403);
		expect(resolve).not.toHaveBeenCalled();
	});

	it('handle serves / without login', async () => {
		const event = fakeEvent('/', { host: 'localhost:5173' });
		const { res, resolve } = await run(event);

		// No cookie and no session, yet no redirect to /login: one resolve, its response.
		expect(res.status).toBe(200);
		expect(res.headers.get('location')).toBeNull();
		expect(await res.text()).toBe('ok');
		expect(resolve).toHaveBeenCalledExactlyOnceWith(event);
	});

	it('handle imports', () => {
		// Static imports only: the auth stack is gone from the request path (c-1).
		const specifiers = [...hooksSource.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
		expect(specifiers).toContain('#lib/server/local-request.ts');
		expect(specifiers.filter((s) => s === 'better-auth' || s.startsWith('better-auth/'))).toEqual(
			[]
		);
		expect(specifiers.filter((s) => /\/server\/(?:auth|access)(?:\.ts)?$/.test(s))).toEqual([]);
		expect(hooksSource).not.toMatch(/import\s*\(/);
	});
});

describe('handleError', () => {
	const TOPIC = 'https://ntfy.sh/alice-secret-topic';
	const TOKEN = 'tk_abcdefghijklmnopqrstuvwxyz012'; // token-shaped, not a real one
	const event = {
		route: { id: '/watches/[id]' },
		url: new URL('https://prices.example/watches/url-only-value')
	};

	/** Runs the real hook with the real formatter, and returns what it logged. */
	async function run(input: { kind: string; error: unknown }) {
		const { handleError } = await import('./hooks.server.ts');
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const result = await handleError({ ...input, event } as never);
			return { result, calls: [...consoleError.mock.calls] };
		} finally {
			consoleError.mockRestore();
		}
	}

	function expectNoSecrets(calls: unknown[][]) {
		const logged = calls.flat().map(String).join('\n');
		expect(logged).not.toContain('alice-secret-topic');
		expect(logged).not.toContain(TOKEN);
		expect(logged).not.toContain('url-only-value');
	}

	it('handleError', async () => {
		const error = new TypeError(`Failed query\nparams: ${TOPIC},${TOKEN}`);

		const { calls } = await run({ kind: 'unknown', error });

		expect(calls).toEqual([
			[expect.stringMatching(/^\[server\] error on route \/watches\/\[id\]: TypeError\n {4}at /)]
		]);
		expectNoSecrets(calls);
	});

	it('handleError cause', async () => {
		const error = new Error('outer', { cause: new Error(`inner ${TOPIC} ${TOKEN}`) });

		const { calls } = await run({ kind: 'unknown', error });

		// One string: an Error object here would stringify clean, yet print its cause.
		expect(calls).toEqual([[expect.stringMatching(/^\[server\] error on route .+: Error\n/)]]);
		expectNoSecrets(calls);
	});

	it('handleError expected errors', async () => {
		for (const kind of ['app', 'framework', 'validation']) {
			const { calls } = await run({ kind, error: { status: 404, message: 'Not Found' } });
			expect(calls, kind).toEqual([]);
		}
	});

	it('handleError response', async () => {
		const { result } = await run({ kind: 'unknown', error: new Error('boom') });

		// Nothing returned, so nothing overrides Kit's 'Internal Error'.
		expect(result).toBeUndefined();
	});

	it('handleError no stack', async () => {
		const error = new TypeError(`fetch failed for ${TOPIC}`);
		delete error.stack;

		const { calls } = await run({ kind: 'unknown', error });

		expect(calls).toEqual([['[server] error on route /watches/[id]: TypeError']]);
	});

	describe('reports', () => {
		afterEach(() => {
			delete (globalThis as { [REPORTS_KEY]?: unknown })[REPORTS_KEY];
		});

		/** Publishes a fake bridge, as main does before it loads the server. */
		function publishFake(reportError: ReportBridge['reportError'] = () => {}) {
			const bridge = {
				status: vi.fn(() => ({ available: true, answer: 'yes' as const })),
				setAnswer: vi.fn(async () => true),
				reportError: vi.fn(reportError),
				checkSettled: vi.fn(),
				diagnostics: vi.fn(() => '{}')
			} satisfies ReportBridge;
			publishReportBridge(bridge);
			return bridge;
		}

		it('an unexpected error is reported once, as a server error', async () => {
			const bridge = publishFake();
			const error = new TypeError('boom');

			const { result, calls } = await run({ kind: 'unknown', error });

			expect(bridge.reportError.mock.calls).toEqual([['server', error]]);
			// The error itself, not a copy: main reads its type, code and frames.
			expect(bridge.reportError.mock.calls[0][1]).toBe(error);
			expect(bridge.checkSettled).not.toHaveBeenCalled();
			// The log line and the response are the ones from before reports existed.
			expect(calls).toEqual([
				[expect.stringMatching(/^\[server\] error on route \/watches\/\[id\]: TypeError\n {4}at /)]
			]);
			expect(result).toBeUndefined();
		});

		it('expected errors are not reported', async () => {
			const bridge = publishFake();

			for (const kind of ['app', 'framework', 'validation']) {
				await run({ kind, error: { status: 404, message: 'Not Found' } });
				expect(bridge.reportError, kind).not.toHaveBeenCalled();
			}
		});

		it('a bridge that throws changes neither the log nor the response', async () => {
			const bridge = publishFake(() => {
				throw new Error('bridge broke');
			});

			const { result, calls } = await run({ kind: 'unknown', error: new Error('boom') });

			expect(bridge.reportError).toHaveBeenCalledOnce();
			expect(calls).toEqual([[expect.stringMatching(/^\[server\] error on route .+: Error\n/)]]);
			expect(result).toBeUndefined();
		});
	});
});
