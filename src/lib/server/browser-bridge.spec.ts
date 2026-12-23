import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import bridgeSource from './browser-bridge.ts?raw';
import type { BrowserBridge, BrowserPage } from './browser-bridge.ts';

const BRIDGE_KEY = Symbol.for('price-check.browser');
const LANE_KEY = Symbol.for('price-check.browser-lane');

type Holder = { [BRIDGE_KEY]?: unknown; [LANE_KEY]?: unknown };
type BridgeModule = typeof import('./browser-bridge.ts');

/**
 * A separate copy of the module, as the server and main bundles each hold one. The
 * query makes it a different module id, so it is evaluated afresh with its own state.
 */
async function copy(name: string): Promise<BridgeModule> {
	const path = `./browser-bridge.ts?bundle=${name}`;
	return (await import(/* @vite-ignore */ path)) as BridgeModule;
}

function fakeBridge(): BrowserBridge {
	return {
		load: vi.fn(async (url: string): Promise<BrowserPage> => ({
			url,
			status: 200,
			html: '<html></html>'
		}))
	};
}

/** A promise with its resolve and reject in hand. */
function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Lets every queued promise continuation run; setImmediate fires after the microtasks. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

function clear() {
	delete (globalThis as Holder)[BRIDGE_KEY];
	delete (globalThis as Holder)[LANE_KEY];
}

beforeEach(clear);
afterEach(clear);

describe('the bridge', () => {
	it('absent outside Electron: nothing published reads as undefined', async () => {
		const { readBrowserBridge } = await copy('dev');

		expect(readBrowserBridge()).toBeUndefined();
	});

	it('two bundles see the same published object', async () => {
		const main = await copy('main');
		const server = await copy('server');
		expect(server).not.toBe(main);
		const bridge = fakeBridge();

		main.publishBrowserBridge(bridge);

		expect(server.readBrowserBridge()).toBe(bridge);
		expect(main.readBrowserBridge()).toBe(bridge);
	});

	it('lives under the price-check.browser registry symbol', async () => {
		const { publishBrowserBridge } = await copy('symbol');
		const bridge = fakeBridge();

		publishBrowserBridge(bridge);

		expect((globalThis as Holder)[BRIDGE_KEY]).toBe(bridge);
	});

	it('a page is a loaded page or a refusal from the closed list', () => {
		const pages: BrowserPage[] = [
			{ url: 'https://www.example.com/dp/B000000000', status: 200, html: '<html></html>' },
			{ refused: 'off_site' },
			{ refused: 'too_large' },
			{ refused: 'stopped' },
			{ refused: 'crashed' }
		];
		// @ts-expect-error a refusal is a name from the closed list, never free text
		const free: BrowserPage = { refused: 'anything' };
		// @ts-expect-error a loaded page always says where it landed
		const noUrl: BrowserPage = { status: 200, html: '' };
		expect([...pages, free, noUrl]).toHaveLength(7);
	});

	it('type-only imports: no value import, no electron, no $app/*', () => {
		const imports = bridgeSource.match(/^\s*import\b[^;]*;/gm) ?? [];
		for (const line of imports) expect(line).toMatch(/^\s*import type\b/);
		expect(bridgeSource).not.toMatch(/['"]electron['"]/);
		expect(bridgeSource).not.toMatch(/['"]\$app\//);
		expect(bridgeSource).not.toMatch(/\bimport\s*\(/);
		expect(bridgeSource).not.toMatch(/\brequire\s*\(/);
		expect(bridgeSource).not.toMatch(/^\s*export\b[^;]*\bfrom\s*['"]/m);
	});
});

describe('the browser lane', () => {
	it('one browser phase at a time', async () => {
		const { withBrowser } = await copy('lane-one');
		const first = deferred();
		let active = 0;
		let most = 0;
		const secondStarted = vi.fn();
		const phase = (gate: Promise<void>, onStart?: () => void) => async () => {
			onStart?.();
			active += 1;
			most = Math.max(most, active);
			await gate;
			active -= 1;
		};

		const a = withBrowser(phase(first.promise));
		const b = withBrowser(phase(Promise.resolve(), secondStarted));
		await flush();

		expect(secondStarted).not.toHaveBeenCalled();
		first.resolve();
		await Promise.all([a, b]);
		expect(secondStarted).toHaveBeenCalledOnce();
		expect(most).toBe(1);
	});

	it('first come, first served: scheduled, Check now, add', async () => {
		const { withBrowser } = await copy('lane-fifo');
		const order: string[] = [];
		const gates = { scheduled: deferred(), checkNow: deferred(), add: deferred() };
		const lease = (name: keyof typeof gates) =>
			withBrowser(async () => {
				order.push(`${name} start`);
				await gates[name].promise;
				order.push(`${name} end`);
				return name;
			});

		const leases = [lease('scheduled'), lease('checkNow'), lease('add')];
		await flush();
		// Released last to first: a lane that let any later lease start early would show it.
		gates.add.resolve();
		gates.checkNow.resolve();
		await flush();
		expect(order).toEqual(['scheduled start']);
		gates.scheduled.resolve();

		expect(await Promise.all(leases)).toEqual(['scheduled', 'checkNow', 'add']);
		expect(order).toEqual([
			'scheduled start',
			'scheduled end',
			'checkNow start',
			'checkNow end',
			'add start',
			'add end'
		]);
	});

	it('a failed phase does not wedge the lane', async () => {
		const { withBrowser } = await copy('lane-fail');
		const rejected = new Error('the load failed');

		const failing = withBrowser(() => Promise.reject(rejected));
		const throwing = withBrowser(() => {
			throw new Error('threw before awaiting');
		});
		const next = withBrowser(async () => 'served');

		await expect(failing).rejects.toBe(rejected);
		await expect(throwing).rejects.toThrow('threw before awaiting');
		expect(await next).toBe('served');
	});

	it('the two bundles share one lane', async () => {
		const server = await copy('lane-server');
		const other = await copy('lane-other');
		const held = deferred();
		const otherStarted = vi.fn();

		const a = server.withBrowser(() => held.promise);
		const b = other.withBrowser(async () => otherStarted());
		await flush();

		expect(otherStarted).not.toHaveBeenCalled();
		held.resolve();
		await Promise.all([a, b]);
		expect(otherStarted).toHaveBeenCalledOnce();
	});
});
