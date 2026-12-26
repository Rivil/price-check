// Pins the desktop e2e launcher itself (spec c-1, r-01): every launch runs on a temp
// userData with an allowlisted env, the scheduler stays off unless a spec opts into
// 'unsupported-only', and that mode refuses to start against a DB holding a shop URL.
// Every test quits its app in a finally, so no Electron process outlives it.
// Windows pins (t-15): no launch argument ends in a path separator, the DB seeding
// runs outside this process so its temp userData can be removed, and a kill takes
// the whole process tree.
// The notification seam's variable is set only when a launch asks for it, so a plain
// launch always runs Electron's real Notification class.
// An unpackaged launch builds no updater (05-release c-5): main publishes no
// Symbol.for('price-check.updater') handle.
// rawRequest's timeoutMs gives up on a server that accepts and never answers, so the
// packaged update test reports a hung relaunch instead of running out its own timeout.
// Error reports (07-error-reporting c-1, c-13): the report override reaches the app only
// when a launch asks for it, only for 127.0.0.1, and main drops it from its env once
// read. Nothing starts when a real report address could be in the build: with
// PRICE_CHECK_REPORT_ADDRESS set, or with an address in the bundle, shown on a temp
// bundle that build:desktop makes with a made-up loopback address. No refusal quotes
// the value, and no test here prints one: they are compared as booleans.
// The fallback browser's origin (08-browser-fallback c-4, r-01) reaches the app only when
// a launch asks for it, only as exactly http://127.0.0.1:<port>, and main drops it from
// its env once read. With it, and only with it, the launch passes --host-resolver-rules,
// and Chromium then resolves no host but 127.0.0.1.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { REPORT_ADDRESS_SHAPE } from '../../src/desktop/report-address.ts';
import { databaseUrl } from '../../src/desktop/server-env.ts';
import { startReportServer, type ReportServer } from '../../src/desktop/testing/report-server.ts';
import {
	BROWSER_TEST_ORIGIN_ENV,
	browserSwitches,
	DB_FILE_NAME,
	desktopEnv,
	E2E_NOTIFY_ENV,
	electronArgs,
	HOST_RESOLVER_RULES,
	INHERITED_ENV,
	KEY_FILE_NAME,
	launchDesktop,
	MAIN_JS,
	makeTempDir,
	platformSwitches,
	rawRequest,
	REPO_ROOT,
	REPORT_ADDRESS_ENV,
	REPORT_OVERRIDE_ENV,
	seedWatches,
	treeKillCommand,
	type DesktopApp,
	type LaunchOptions
} from './launch.ts';

const PARENT_ENV = {
	DATABASE_URL: 'file:/elsewhere.db',
	ALERTS_ENCRYPTION_KEY: Buffer.from('parent-shell-alerts-key-01234567').toString('base64'),
	ORIGIN: 'http://evil.example'
};

/** Sets `vars` in this (the test) process for the duration of `run`, then restores them. */
async function withParentEnv<T>(vars: Record<string, string>, run: () => Promise<T>): Promise<T> {
	const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
	Object.assign(process.env, vars);
	try {
		return await run();
	} finally {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

const mainEnv = (desktop: DesktopApp) =>
	desktop.app.evaluate(() => ({ ...process.env }) as Record<string, string | undefined>);

test('serial workers, no web server', () => {
	expect(test.info().config.workers).toBe(1);
	expect(test.info().config.webServer).toBeNull();
});

test('launch args have no trailing separator', () => {
	expect(REPO_ROOT).not.toMatch(/[\\/]$/);
	for (const arg of electronArgs(['--login-launch'])) expect(arg).not.toMatch(/[\\/]$/);
	expect(electronArgs(['--login-launch'])).toEqual([REPO_ROOT, '--login-launch']);
});

test('kill path takes the whole tree on win32 only', () => {
	expect(treeKillCommand(4242, 'win32')).toEqual({
		file: 'taskkill',
		args: ['/pid', '4242', '/T', '/F']
	});
	expect(treeKillCommand(undefined, 'win32')).toBeUndefined();
	expect(treeKillCommand(4242, 'linux')).toBeUndefined();
	expect(treeKillCommand(4242, 'darwin')).toBeUndefined();
});

test('launcher env', async () => {
	let desktop: DesktopApp | undefined;
	try {
		desktop = await withParentEnv(PARENT_ENV, () => launchDesktop());
		const { userData } = desktop;

		// What the harness hands Electron: the allowlist and its own settings only.
		const allowed = new Set<string>([
			...INHERITED_ENV,
			'PRICE_CHECK_USER_DATA',
			'XDG_CONFIG_HOME',
			'SCHEDULER_DISABLED',
			// Only with reportAddress; see 'a report address reaches main and stops there'.
			REPORT_OVERRIDE_ENV,
			// Only with browserOrigin; see 'browser origin launch'.
			BROWSER_TEST_ORIGIN_ENV
		]);
		for (const name of Object.keys(desktop.env)) expect(allowed, name).toContain(name);
		expect(desktop.env.PRICE_CHECK_USER_DATA).toBe(userData);
		// No notify option: the seam's variable is absent, not empty.
		expect(Object.keys(desktop.env)).not.toContain(E2E_NOTIFY_ENV);
		const configHome = desktop.env.XDG_CONFIG_HOME;
		expect(Object.keys(desktopEnv({ userData, configHome }))).not.toContain(E2E_NOTIFY_ENV);
		expect(desktopEnv({ userData, configHome, notify: 'record' })[E2E_NOTIFY_ENV]).toBe('record');
		expect(desktopEnv({ userData, configHome, notify: 'unsupported' })[E2E_NOTIFY_ENV]).toBe(
			'unsupported'
		);
		// No reportAddress: the app has no report address, and the build variable never
		// goes to it whatever this process holds.
		expect(Object.keys(desktop.env)).not.toContain(REPORT_OVERRIDE_ENV);
		expect(Object.keys(desktop.env)).not.toContain(REPORT_ADDRESS_ENV);
		const address = loopbackAddress(9);
		const withAddress = desktopEnv({ userData, configHome, reportAddress: address });
		expect(withAddress[REPORT_OVERRIDE_ENV] === address, 'the override is the address').toBe(true);
		// No browserOrigin: the fallback browser has no fixture origin.
		expect(Object.keys(desktop.env)).not.toContain(BROWSER_TEST_ORIGIN_ENV);
		const browserOrigin = 'http://127.0.0.1:9';
		expect(desktopEnv({ userData, configHome, browserOrigin })[BROWSER_TEST_ORIGIN_ENV]).toBe(
			browserOrigin
		);
		// What electron.launch got: the app path with no trailing separator, and no
		// switch beyond the platform's.
		expect(desktop.args).toEqual(electronArgs());
		expect(desktop.switches).toEqual(platformSwitches());
		for (const arg of desktop.args) expect(arg).not.toMatch(/[\\/]$/);

		// What the running main process ended up with, after it set the server's env.
		const env = await mainEnv(desktop);
		expect(env.SCHEDULER_DISABLED).toBe('1');
		expect(env.DATABASE_URL).toBe(databaseUrl(join(userData, DB_FILE_NAME)));
		// The server took the alerts key at startup; main dropped it from its env after
		// (SEC-11), so neither the launcher's key nor the server's is left in main.
		expect(Object.keys(env)).not.toContain('ALERTS_ENCRYPTION_KEY');
		expect(Object.keys(env).filter((name) => name.toUpperCase() === 'ORIGIN')).toEqual([]);

		// The server still holds the key: an SMTP channel saved through the window's own
		// form reads back with its host, not as unreadable. Host is .invalid and saving
		// connects nowhere (r-01).
		const page = await desktop.app.firstWindow({ timeout: 30_000 });
		await expect(page).toHaveURL(`${desktop.origin}/`, { timeout: 30_000 });
		await page.goto(`${desktop.origin}/account/alerts`);
		const smtp = page.getByTestId('channel-smtp');
		await smtp.getByLabel('SMTP server host').fill('smtp.harness.invalid');
		await smtp.getByLabel('Port').fill('587');
		await smtp.getByLabel('Username').fill('e2e-harness');
		await smtp.getByLabel('Password').fill('e2e-harness-not-a-secret');
		await smtp.getByLabel('Sender address').fill('alerts@harness.invalid');
		await smtp.getByLabel('Recipient address').fill('me@harness.invalid');
		await smtp.getByRole('button', { name: 'Save SMTP settings' }).click();
		await expect(smtp.getByRole('status')).toHaveText('Saved.');
		await page.reload();
		await expect(smtp.getByTestId('current-smtp')).toContainText('smtp.harness.invalid');
		await expect(smtp.getByTestId('current-smtp')).not.toContainText('could not be read');
		await expect(smtp.getByTestId('password-state')).toHaveText('Password: set.');

		// Electron's own userData is the temp dir, and the app's files landed there.
		expect(await desktop.app.evaluate(({ app }) => app.getPath('userData'))).toBe(userData);
		expect(existsSync(join(userData, KEY_FILE_NAME))).toBe(true);
		expect(existsSync(join(userData, DB_FILE_NAME))).toBe(true);
		expect(existsSync('/elsewhere.db')).toBe(false);

		// The listening line named a real loopback port.
		expect(desktop.origin).toBe(`http://127.0.0.1:${desktop.port}`);
		const health = await rawRequest(desktop.port, {
			path: '/health',
			headers: { host: `127.0.0.1:${desktop.port}` }
		});
		expect(health.status).toBe(200);
	} finally {
		await desktop?.close();
	}
	// close() removed the temp userData it created.
	expect(desktop && existsSync(desktop.userData)).toBe(false);
});

test('scheduler unsupported-only refuses a shop URL before launch', async () => {
	const userData = makeTempDir('refused');
	try {
		await seedWatches(userData, [
			'https://shop.e2e.invalid/item/1',
			'https://www.amazon.co.uk/dp/B0HARNESS1'
		]);
		await expect(launchDesktop({ userData, scheduler: 'unsupported-only' })).rejects.toThrow(
			/refused.*https:\/\/www\.amazon\.co\.uk\/dp\/B0HARNESS1/
		);
		// Electron never ran: it would have written the alerts key on first launch.
		expect(existsSync(join(userData, KEY_FILE_NAME))).toBe(false);
		// No DB handle survives in this process: on Windows one would make this EPERM.
		rmSync(userData, { recursive: true, force: true });
		expect(existsSync(userData)).toBe(false);
	} finally {
		rmSync(userData, { recursive: true, force: true });
	}
});

test('scheduler unsupported-only leaves the scheduler on', async () => {
	const userData = makeTempDir('unsupported');
	let desktop: DesktopApp | undefined;
	try {
		await seedWatches(userData, ['https://shop.e2e.invalid/item/1']);
		desktop = await launchDesktop({ userData, scheduler: 'unsupported-only' });
		expect(desktop.env.SCHEDULER_DISABLED).toBeUndefined();
		expect((await mainEnv(desktop)).SCHEDULER_DISABLED).toBeUndefined();
	} finally {
		await desktop?.close();
		rmSync(userData, { recursive: true, force: true });
	}
});

test("electron's node major matches .node-version", async () => {
	const pinned = readFileSync(join(REPO_ROOT, '.node-version'), 'utf8').trim().replace(/^v/, '');
	let desktop: DesktopApp | undefined;
	try {
		desktop = await launchDesktop();
		const node = await desktop.app.evaluate(() => process.versions.node);
		expect(node.split('.')[0]).toBe(pinned.split('.')[0]);
	} finally {
		await desktop?.close();
	}
});

test('rawRequest with timeoutMs gives up on a server that accepts but never answers', async () => {
	const sockets = new Set<Socket>();
	// Takes the request and never writes a byte back, as a hung app server would.
	const server = createServer(() => {});
	server.on('connection', (socket) => {
		sockets.add(socket);
		socket.once('close', () => sockets.delete(socket));
	});
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	const { port } = server.address() as AddressInfo;
	try {
		const started = Date.now();
		let guardTimer: ReturnType<typeof setTimeout> | undefined;
		const guard = new Promise<'still waiting'>((done) => {
			guardTimer = setTimeout(() => done('still waiting'), 5_000);
		});
		const outcome = await Promise.race([
			rawRequest(port, { path: '/health', timeoutMs: 500 }).then(
				() => 'answered',
				(error: unknown) => error
			),
			guard
		]);
		clearTimeout(guardTimer);
		expect(outcome).toBeInstanceOf(Error);
		expect(String(outcome)).toContain(
			`rawRequest: no complete response from 127.0.0.1:${port}/health within 500ms`
		);
		const elapsed = Date.now() - started;
		expect(elapsed).toBeGreaterThanOrEqual(450);
		expect(elapsed).toBeLessThan(4_000);
		// The request was destroyed, not left open on the server.
		await expect.poll(() => sockets.size, { timeout: 2_000 }).toBe(0);
	} finally {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((done) => server.close(() => done()));
	}
});

test('an unpackaged launch builds no updater', async () => {
	let desktop: DesktopApp | undefined;
	try {
		desktop = await launchDesktop();
		const main = await desktop.app.evaluate(({ app }) => ({
			isPackaged: app.isPackaged,
			hasHandle: Symbol.for('price-check.updater') in globalThis
		}));
		expect(main).toEqual({ isPackaged: false, hasHandle: false });
	} finally {
		await desktop?.close();
	}
});

/** A made-up report address: built here, so no key-shaped text is in the source. */
function loopbackAddress(port: number, host = '127.0.0.1'): string {
	return `http://${'0f'.repeat(16)}@${host}:${port}/1`;
}

/** Whether `text` quotes `value` or its key: a boolean, so neither is ever printed. */
function quotes(text: string, value: string): boolean {
	return text.includes(value) || text.includes('0f'.repeat(16));
}

/**
 * The message a refused launch throws. Fails if the app launched instead, after quitting
 * it: never with the launched app as the failure's value, which holds its env.
 */
async function refusal(options: LaunchOptions): Promise<string> {
	const outcome = await launchDesktop(options).then(
		async (desktop) => {
			await desktop.close();
			return null;
		},
		(error: unknown) => (error instanceof Error ? error.message : String(error))
	);
	expect(outcome === null, 'the launch went ahead').toBe(false);
	return outcome ?? '';
}

test('a report address reaches main and stops there', async () => {
	let server: ReportServer | undefined;
	let desktop: DesktopApp | undefined;
	try {
		server = await startReportServer();
		desktop = await launchDesktop({ reportAddress: server.address });
		expect(desktop.env[REPORT_OVERRIDE_ENV] === server.address, 'handed to Electron').toBe(true);

		// Main read it and deleted it before the server's env was built from its own.
		const env = await mainEnv(desktop);
		expect(Object.keys(env)).not.toContain(REPORT_OVERRIDE_ENV);
		expect(Object.keys(env)).not.toContain(REPORT_ADDRESS_ENV);
		// The app took it: it has an address, so it asks.
		const status = await desktop.app.evaluate(() => {
			// The bridge main publishes for the server (src/lib/server/report-bridge.ts).
			const bridge = (globalThis as Record<symbol, { status(): unknown } | undefined>)[
				Symbol.for('price-check.reports')
			];
			return bridge?.status() ?? null;
		});
		expect(status).toEqual({ available: true, answer: 'unset' });

		// Unanswered and nothing went wrong: nothing was sent, up to the end of the process.
		await desktop.close();
		desktop = undefined;
		await server.settled();
		expect(server.connections.length).toBe(0);
	} finally {
		await desktop?.close();
		await server?.close();
	}
});

test('the launcher refuses a report address not on 127.0.0.1', async () => {
	const userData = makeTempDir('refused-address');
	try {
		for (const address of [
			loopbackAddress(9, 'report.e2e.invalid'),
			loopbackAddress(9, 'localhost'),
			loopbackAddress(9, '127.0.0.2'),
			loopbackAddress(9, '[::1]'),
			`https://${'0f'.repeat(16)}@report.e2e.invalid/1`,
			'no-address-here'
		]) {
			const message = await refusal({ userData, reportAddress: address });
			expect(quotes(message, address), 'the refusal quotes the address').toBe(false);
			expect(message).toContain(`reportAddress (${REPORT_OVERRIDE_ENV})`);
			// Electron never ran: it would have written the alerts key on first launch.
			expect(existsSync(join(userData, KEY_FILE_NAME)), 'Electron ran').toBe(false);
		}
	} finally {
		rmSync(userData, { recursive: true, force: true });
	}
});

test('the launcher refuses to start with the build variable set', async () => {
	const userData = makeTempDir('refused-build-env');
	// Made up, and no address: the variable being set is enough.
	const value = 'harness-build-variable-value';
	try {
		for (const reportAddress of [undefined, loopbackAddress(9)]) {
			const message = await withParentEnv({ [REPORT_ADDRESS_ENV]: value }, () =>
				refusal({ userData, reportAddress })
			);
			expect(quotes(message, value), 'the refusal quotes the value').toBe(false);
			expect(message).toContain(`${REPORT_ADDRESS_ENV} is set`);
			expect(existsSync(join(userData, KEY_FILE_NAME)), 'Electron ran').toBe(false);
		}
	} finally {
		rmSync(userData, { recursive: true, force: true });
	}
});

/** Runs build:desktop to `outfile` with `address` in its env (never in argv), as a release does. */
function buildWithAddress(outfile: string, address: string): Promise<void> {
	return new Promise((done, fail) => {
		execFile(
			process.execPath,
			[join(REPO_ROOT, 'scripts', 'build-desktop.ts'), '--outfile', outfile],
			{
				cwd: REPO_ROOT,
				env: { ...process.env, [REPORT_ADDRESS_ENV]: address },
				windowsHide: true
			},
			// build:desktop prints no part of the address (scripts/build-desktop.ts).
			(error, _stdout, stderr) => {
				if (error) fail(new Error(`build:desktop failed (exit ${error.code}):\n${stderr}`));
				else done();
			}
		);
	});
}

test('the launcher refuses a bundle that holds a report address', async () => {
	test.slow(); // Two esbuild passes in a child process before the launch is refused.
	const userData = makeTempDir('refused-bundle');
	const out = makeTempDir('refused-bundle-out');
	const bundle = join(out, 'main.js');
	const address = loopbackAddress(9);
	try {
		await buildWithAddress(bundle, address);
		// The case is real: the address went into this bundle, and the shape finds it.
		expect(REPORT_ADDRESS_SHAPE.test(readFileSync(bundle, 'utf8')), 'address in bundle').toBe(true);

		const message = await refusal({ userData, bundle });
		expect(quotes(message, address), 'the refusal quotes the address').toBe(false);
		expect(message).toContain(`${bundle} holds a report address`);
		expect(existsSync(join(userData, KEY_FILE_NAME)), 'Electron ran').toBe(false);

		// The suite's own bundle has none: every other launch here runs it.
		expect(REPORT_ADDRESS_SHAPE.test(readFileSync(MAIN_JS, 'utf8')), 'address in MAIN_JS').toBe(
			false
		);
	} finally {
		for (const dir of [userData, out]) rmSync(dir, { recursive: true, force: true });
	}
});

/** The host resolver switch as main's Chromium got it, and whether argv carries it. */
const resolverSwitch = (desktop: DesktopApp) =>
	desktop.app.evaluate(({ app }) => ({
		has: app.commandLine.hasSwitch('host-resolver-rules'),
		value: app.commandLine.getSwitchValue('host-resolver-rules'),
		inArgv: process.argv.some((arg) => arg.startsWith('--host-resolver-rules'))
	}));

/** Whether Chromium resolves `host` in the app's default session, as true or an error name. */
const resolves = (desktop: DesktopApp, host: string) =>
	desktop.app.evaluate(async ({ session }, name) => {
		try {
			await session.defaultSession.resolveHost(name);
			return true;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}, host);

test('browser origin launch', async () => {
	expect(HOST_RESOLVER_RULES).toBe('MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
	expect(browserSwitches(undefined)).toEqual([]);
	expect(browserSwitches('http://127.0.0.1:9')).toEqual([
		`--host-resolver-rules=${HOST_RESOLVER_RULES}`
	]);

	let desktop: DesktopApp | undefined;
	try {
		// Without browserOrigin: no switch, no variable, no request record.
		desktop = await launchDesktop();
		expect(desktop.switches).toEqual(platformSwitches());
		expect(await resolverSwitch(desktop)).toEqual({ has: false, value: '', inArgv: false });
		expect(
			await desktop.app.evaluate(() => Symbol.for('price-check.e2e-browser-requests') in globalThis)
		).toBe(false);
		await desktop.close();
		desktop = undefined;

		// With it: the switch reaches Chromium, which then resolves nothing but 127.0.0.1.
		// localhost is always resolved on the machine itself, so asking for it sends no
		// query anywhere (r-01), and only the rules can make it NOTFOUND.
		const browserOrigin = 'http://127.0.0.1:9';
		desktop = await launchDesktop({ browserOrigin });
		expect(desktop.env[BROWSER_TEST_ORIGIN_ENV]).toBe(browserOrigin);
		expect(desktop.switches).toEqual([...platformSwitches(), ...browserSwitches(browserOrigin)]);
		expect(await resolverSwitch(desktop)).toEqual({
			has: true,
			value: HOST_RESOLVER_RULES,
			inArgv: true
		});
		expect(await resolves(desktop, 'localhost')).toMatch(/NAME_NOT_RESOLVED/);
		expect(await resolves(desktop, '127.0.0.1')).toBe(true);
		// Main read the variable and removed it, and the seam's request record is up.
		expect(Object.keys(await mainEnv(desktop))).not.toContain(BROWSER_TEST_ORIGIN_ENV);
		expect(
			await desktop.app.evaluate(() => Symbol.for('price-check.e2e-browser-requests') in globalThis)
		).toBe(true);
	} finally {
		await desktop?.close();
	}
});

test('the launcher refuses a browser origin that is not exactly http://127.0.0.1:<port>', async () => {
	const userData = makeTempDir('refused-browser-origin');
	const refused = [
		'',
		'http://localhost:9',
		'http://127.0.0.2:9',
		'http://[::1]:9',
		'http://shop.e2e.invalid:9',
		'https://127.0.0.1:9',
		'http://127.0.0.1',
		'http://127.0.0.1:0',
		'http://127.0.0.1:9/',
		'http://127.0.0.1:9/dp',
		'http://user@127.0.0.1:9',
		' http://127.0.0.1:9'
	];
	try {
		for (const browserOrigin of refused) {
			const configHome = userData;
			expect(() => desktopEnv({ userData, configHome, browserOrigin }), browserOrigin).toThrow(
				`browserOrigin (${BROWSER_TEST_ORIGIN_ENV})`
			);
		}
		// One launch per kind is enough to show nothing starts: a host, a scheme, a path.
		for (const browserOrigin of [
			'http://localhost:9',
			'https://127.0.0.1:9',
			'http://127.0.0.1:9/'
		]) {
			const message = await refusal({ userData, browserOrigin });
			expect(message, browserOrigin).toContain(`browserOrigin (${BROWSER_TEST_ORIGIN_ENV})`);
			// Electron never ran: it would have written the alerts key on first launch.
			expect(existsSync(join(userData, KEY_FILE_NAME)), 'Electron ran').toBe(false);
		}
	} finally {
		rmSync(userData, { recursive: true, force: true });
	}
});
