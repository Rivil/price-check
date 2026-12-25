import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { publishBrowserBridge, publishBrowserOff } from '../browser-bridge.ts';
import { captchaGate } from '../captcha/wait.ts';
import { captchaWait } from '../db/captcha-wait.schema.ts';
import { createDb, type Db } from '../db/client.ts';
import type { DesktopNotifier } from '../notify-bridge.ts';
import { failure, type CheckResult } from '../shops/types.ts';
import { createTestDb, type TestDb } from '../testing/test-db.ts';
import { sendCaptchaNotice } from './captcha-notice.ts';
import { ensureChannel, setEnabled, type Routing } from './channels.ts';

// The notifier is a fake: nothing here touches Electron, the OS or a shop.

const BRIDGE_KEY = Symbol.for('price-check.browser');
const OFF_KEY = Symbol.for('price-check.browser-off');
const KEY = randomBytes(32);
const SHOP = 'amazon-uk';
const PAGE = 'https://www.amazon.co.uk/dp/B0TESTAAAA';
const OTHER_PAGE = 'https://www.amazon.co.uk/dp/B0TESTBBBB';
const STARTED = new Date('2026-12-23T12:00:00.000Z');
const LATER = new Date('2026-12-23T15:00:00.000Z');

type Show = DesktopNotifier['show'];

let h: TestDb;
let show: Mock<Show>;
let openCaptcha: Mock<() => Promise<string | null>>;
let logged: Mock<typeof console.error>;

beforeEach(async () => {
	h = await createTestDb();
	show = vi.fn<Show>(async () => ({ ok: true }));
	openCaptcha = vi.fn<() => Promise<string | null>>(async () => null);
	logged = vi.spyOn(console, 'error').mockImplementation(() => {});
	publishBrowserBridge({ load: () => Promise.reject(new Error('no page is loaded here')) });
});

afterEach(() => {
	Reflect.deleteProperty(globalThis, BRIDGE_KEY);
	Reflect.deleteProperty(globalThis, OFF_KEY);
	vi.restoreAllMocks();
	h.dispose();
});

const send = (db: Db = h.db) => sendCaptchaNotice(db, { show }, openCaptcha);
const desktop = (routing: Routing = { priceDrops: true, checkFailures: false }) =>
	ensureChannel(h.db, KEY, 'desktop', routing);
const startWait = (startedAt = STARTED, pageUrl = PAGE) =>
	h.db.insert(captchaWait).values({ shop: SHOP, pageUrl, startedAt });
const notifiedAt = async () => (await captchaGate(h.db).readWait(SHOP))?.notifiedAt;

/** The next show stays pending until the returned function is called. */
function holdShow(): () => void {
	let release!: () => void;
	const pending = new Promise<void>((resolve) => (release = resolve));
	show.mockImplementationOnce(async () => {
		await pending;
		return { ok: true };
	});
	return release;
}

describe('sendCaptchaNotice', () => {
	it('one notification', async () => {
		await desktop();
		const gate = captchaGate(h.db);
		gate.onWait(() => send());
		const release = holdShow();
		const check = () =>
			gate.run(
				SHOP,
				() => PAGE,
				async (): Promise<CheckResult> => failure('blocked', 'robot check', 'captcha')
			);

		// Two checks at once, then more calls while the first notice is still on its way.
		await Promise.all([check(), check()]);
		const overlapping = [send(), send()];
		await vi.waitFor(() => expect(show).toHaveBeenCalled());
		overlapping.push(send());
		release();
		await Promise.all(overlapping);
		for (let i = 0; i < 3; i++) {
			await check();
			await send();
		}
		expect(show).toHaveBeenCalledOnce();
		expect(await notifiedAt()).toBeInstanceOf(Date);
	});

	it.each<[string, Routing]>([
		['only price drops', { priceDrops: true, checkFailures: false }],
		['only failed checks', { priceDrops: false, checkFailures: true }],
		['neither', { priceDrops: false, checkFailures: false }]
	])('whatever the box says: %s ticked', async (_, routing) => {
		await desktop(routing);
		await startWait();
		await send();
		expect(show).toHaveBeenCalledOnce();
	});

	it('Desktop off is silent', async () => {
		await startWait();
		// No Desktop row at all, then only another channel's, then a disabled Desktop one.
		await send();
		await ensureChannel(h.db, KEY, 'ntfy', { priceDrops: true, checkFailures: true });
		await send();
		await desktop({ priceDrops: true, checkFailures: true });
		await setEnabled(h.db, 'desktop', false);
		await send();
		expect(show).not.toHaveBeenCalled();
		expect(await notifiedAt()).toBeNull();

		// Turned on while the captcha still waits: the user is told then.
		await setEnabled(h.db, 'desktop', true);
		await send();
		expect(show).toHaveBeenCalledOnce();
	});

	it('with the sandbox off nothing is sent, and a launch with a browser still owes it', async () => {
		await desktop();
		await startWait();
		Reflect.deleteProperty(globalThis, BRIDGE_KEY);
		publishBrowserOff('no_sandbox');
		await send();
		expect(show).not.toHaveBeenCalled();
		expect(await notifiedAt()).toBeNull();

		publishBrowserBridge({ load: () => Promise.reject(new Error('no page is loaded here')) });
		await send();
		expect(show).toHaveBeenCalledOnce();
	});

	it('nothing waits, nothing is sent', async () => {
		await desktop();
		await send();
		expect(show).not.toHaveBeenCalled();
		// A send that throws is only logged, so the log is where it would show.
		expect(logged).not.toHaveBeenCalled();
		expect(await h.db.select().from(captchaWait)).toEqual([]);
	});

	it.each<[string, Show]>([
		['refused', async () => ({ ok: false, reason: 'failed' })],
		['unsupported', async () => ({ ok: false, reason: 'unsupported' })],
		['rejected', () => Promise.reject(new Error(`no notice for ${PAGE}`))],
		[
			'thrown',
			() => {
				throw new Error(`no notice for ${PAGE}`);
			}
		]
	])('sent once, not lost: %s', async (_, fail) => {
		await desktop();
		await startWait();
		show.mockImplementationOnce(fail);
		await send();
		expect(await notifiedAt()).toBeNull();
		expect(logged).toHaveBeenCalledOnce();
		expect(String(logged.mock.calls[0])).not.toContain(PAGE);

		await send();
		expect(show).toHaveBeenCalledTimes(2);
		expect(await notifiedAt()).toBeInstanceOf(Date);
		await send();
		expect(show).toHaveBeenCalledTimes(2);
	});

	it('sent once, not lost: after a restart', async () => {
		await desktop();
		await startWait();
		show.mockResolvedValueOnce({ ok: false, reason: 'failed' });
		await send();

		// Each reopened database has its own gate and guard, as a new launch does.
		for (const launch of ['the lost one is sent', 'the shown one is not']) {
			const reopened = createDb(h.url);
			try {
				await send(reopened);
			} finally {
				reopened.$client.close();
			}
			expect(show, launch).toHaveBeenCalledTimes(2);
		}
	});

	it('sent once, not lost: shown but not saved', async () => {
		await desktop();
		await startWait();
		vi.spyOn(h.db, 'update').mockImplementationOnce(() => {
			throw new Error(`disk full at ${PAGE}`);
		});
		await expect(send()).resolves.toBeUndefined();
		expect(await notifiedAt()).toBeNull();
		expect(logged).toHaveBeenCalledOnce();
		expect(String(logged.mock.calls[0])).not.toContain(PAGE);

		await send();
		expect(show).toHaveBeenCalledTimes(2);
		expect(await notifiedAt()).toBeInstanceOf(Date);
	});

	it('a failed read never throws and lets the next call send', async () => {
		await desktop();
		await startWait();
		vi.spyOn(h.db, 'select').mockImplementationOnce(() => {
			throw new Error(`cannot read ${PAGE}`);
		});
		await expect(send()).resolves.toBeUndefined();
		expect(show).not.toHaveBeenCalled();
		expect(logged).toHaveBeenCalledOnce();
		expect(String(logged.mock.calls[0])).not.toContain(PAGE);

		await send();
		expect(show).toHaveBeenCalledOnce();
	});

	it('a new captcha is news', async () => {
		await desktop();
		await startWait();
		await send();
		await captchaGate(h.db).clearWait(SHOP);
		await send();
		expect(show).toHaveBeenCalledOnce();

		await startWait(LATER);
		await send();
		expect(show).toHaveBeenCalledTimes(2);
	});

	it('a new captcha is news, also while the last notice is on its way', async () => {
		await desktop();
		await startWait();
		const releaseFirst = holdShow();
		const releaseSecond = holdShow();
		const first = send();
		await vi.waitFor(() => expect(show).toHaveBeenCalledOnce());
		await captchaGate(h.db).clearWait(SHOP);
		await startWait(LATER, OTHER_PAGE);
		const second = send();
		releaseFirst();
		await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
		// The first notice's delivery is not counted as the second captcha's.
		expect(await notifiedAt()).toBeNull();
		releaseSecond();
		await Promise.all([first, second]);
		expect(show).toHaveBeenCalledTimes(2);
		expect(await notifiedAt()).toBeInstanceOf(Date);
	});

	it('a captcha solved while its notice is on its way leaves nothing behind', async () => {
		await desktop();
		await startWait();
		const release = holdShow();
		const sent = send();
		await vi.waitFor(() => expect(show).toHaveBeenCalledOnce());
		await captchaGate(h.db).clearWait(SHOP);
		release();
		await sent;
		expect(show).toHaveBeenCalledOnce();
		expect(logged).not.toHaveBeenCalled();
		expect(await h.db.select().from(captchaWait)).toEqual([]);
	});

	it('opens on click only', async () => {
		await desktop();
		await startWait();
		await send();
		expect(openCaptcha).not.toHaveBeenCalled();

		// Null: the solve window opened, so the app window stays as it is.
		const [notice] = show.mock.calls[0];
		expect(await notice.clickPath()).toBeNull();
		expect(openCaptcha).toHaveBeenCalledOnce();
		openCaptcha.mockResolvedValueOnce('/');
		expect(await notice.clickPath()).toBe('/');
	});

	it('fixed text', async () => {
		await desktop();
		await startWait();
		await send();
		await captchaGate(h.db).clearWait(SHOP);
		await startWait(LATER, OTHER_PAGE);
		await send();

		const texts = show.mock.calls.map(([{ title, body }]) => ({ title, body }));
		expect(texts).toHaveLength(2);
		expect(texts[1]).toEqual(texts[0]);
		expect(texts[0].title).toBe('Amazon needs you to solve a captcha');
		expect(`${texts[0].title} ${texts[0].body}`).not.toMatch(/https?:|\/dp\/|B0TEST|amazon\.co/);
	});
});
