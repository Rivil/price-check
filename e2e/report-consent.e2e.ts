// The question about error reports, the Settings page and the page's error intake
// (07-error-reporting c-2, c-3, c-4, c-13), in a browser against the built server. The
// report bridge is a fake (report-bridge-entry.ts) that records what the server gives it.
//
// Every test has its own server, port, database and folder, and shares nothing with the
// other specs. The database is empty, so no page has a product image or a shop to fetch
// (r-01), and every test fails if the browser asks for anything but its own server.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import { test as base, expect, type Locator, type Page, type Request } from '@playwright/test';
import {
	CONSENT_BODY,
	CONSENT_BUTTONS,
	CONSENT_QUESTION,
	REPORT_SETTINGS
} from '../src/lib/report-copy.ts';
import { createDb } from '../src/lib/server/db/client.ts';
import { removeTempDir } from '../src/lib/server/testing/temp-dir.ts';
import {
	controlBorderContrast,
	expectNoOverflow,
	expectTextContrast,
	tabWalk,
	useScheme,
	type Scheme
} from './a11y.ts';
import { E2E_ALERTS_KEY } from './accounts.ts';
import { freePort, startNodeServer, type NodeServer } from './node-server.ts';

const ANSWERS = ['yes', 'no'] as const;
type Answer = (typeof ANSWERS)[number];

const SCHEMES: Scheme[] = ['light', 'dark'];
const WIDE = { width: 1100, height: 800 };
/** The narrowest window a page has to fit (WCAG 1.4.10). */
const NARROW = { width: 320, height: 800 };

/** No route has this address. */
const NO_ROUTE = '/no-such-page-e2e';
/** A route has this one, and its load answers 404. */
const NO_WATCH = '/watches/no-such-watch-e2e';

const PAGES: { path: string; status: number }[] = [
	{ path: '/', status: 200 },
	{ path: '/account/alerts', status: 200 },
	{ path: '/settings', status: 200 },
	{ path: NO_ROUTE, status: 404 },
	{ path: NO_WATCH, status: 404 }
];

/** Not ASCII only, so that a wrong encoding shows. */
const DIAGNOSTICS = JSON.stringify({ fake: 'diagnostics ✓ é', errors: [] }, null, '\t');

/** What the fake bridge has when the server first starts. */
type Start = { available: boolean; answer?: Answer; holdYes?: boolean };

type ReportedError = {
	method: 'reportError';
	source: string;
	name?: string;
	message?: string;
	stack?: string;
};
type Call =
	| ReportedError
	| { method: 'status'; available: boolean; answer: string }
	| { method: 'setAnswer'; answer: string }
	| { method: 'checkSettled' | 'diagnostics' };

type App = {
	url: string;
	dbFile: string;
	/** What the bridge was called with so far, as text and parsed. */
	rawCalls(): string;
	calls(): Call[];
	/** The answers given through the bridge so far. */
	answers(): string[];
	/** The page errors the bridge got so far. */
	pageErrors(): ReportedError[];
	/** Everything the server has printed. */
	output(): string;
	/** The answer on disk, null if there is none. */
	stored(): string | null;
	/** A new server process on the same port, database and answer. */
	restart(): Promise<void>;
	/** Answers can't be stored until `restoreSaving`. */
	breakSaving(): void;
	restoreSaving(): void;
};

const test = base.extend<{ start: Start; app: App }>({
	start: [{ available: true }, { option: true }],

	app: async ({ start }, use) => {
		const dir = mkdtempSync(join(tmpdir(), 'report-consent-'));
		// Without its folder the answer can't be stored, on any system.
		const answerDir = join(dir, 'answer');
		const answerFile = join(answerDir, 'report-consent.json');
		const callsFile = join(dir, 'calls.jsonl');
		const outputFile = join(dir, 'output.log');
		const dbFile = join(dir, 'report-consent.db');
		const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
		const rawCalls = () => read(callsFile);
		const calls = () =>
			rawCalls()
				.split('\n')
				.filter((line) => line !== '')
				.map((line) => JSON.parse(line) as Call);

		// A test that times out leaves its code running, perhaps in the middle of a restart. So
		// this is the latest start, finished or not, and there is none after the end.
		let server: Promise<NodeServer> | undefined;
		let ended = false;
		try {
			const port = await freePort();
			const run = (answer?: Answer) => {
				if (ended) throw new Error('the test is over');
				server = startNodeServer({
					port,
					dbFile,
					// Under the test's own limit, so that the end doesn't have to wait longer.
					timeoutMs: 15_000,
					entry: 'e2e/report-bridge-entry.ts',
					env: {
						ALERTS_ENCRYPTION_KEY: E2E_ALERTS_KEY,
						// Without it adapter-node takes the server's own origin for https, and Kit
						// refuses the forms.
						ORIGIN: `http://127.0.0.1:${port}`,
						REPORT_FAKE_AVAILABLE: start.available ? '1' : '0',
						REPORT_FAKE_ANSWER_FILE: answerFile,
						REPORT_FAKE_CALLS_FILE: callsFile,
						REPORT_FAKE_OUTPUT_FILE: outputFile,
						REPORT_FAKE_DIAGNOSTICS: DIAGNOSTICS,
						...(answer && { REPORT_FAKE_ANSWER: answer }),
						...(start.holdYes && { REPORT_FAKE_HOLD_YES: '1' })
					}
				});
				return server;
			};
			mkdirSync(answerDir);
			const { url } = await run(start.answer);

			await use({
				url,
				dbFile,
				rawCalls,
				calls,
				answers: () =>
					calls().flatMap((call) => (call.method === 'setAnswer' ? [call.answer] : [])),
				pageErrors: () =>
					calls().filter(
						(call) => call.method === 'reportError' && call.source === 'page'
					) as ReportedError[],
				output: () => read(outputFile),
				stored: () =>
					existsSync(answerFile) ? JSON.parse(readFileSync(answerFile, 'utf8')).answer : null,
				restart: async () => {
					await (await server)?.stop();
					await run();
				},
				breakSaving: () => rmSync(answerDir, { recursive: true, force: true }),
				restoreSaving: () => mkdirSync(answerDir, { recursive: true })
			});
			expect(
				calls().filter((call) => 'invalid' in call),
				'calls the real bridge has no type for'
			).toEqual([]);
		} finally {
			ended = true;
			await server?.then(
				(started) => started.stop(),
				// Dropped here only: whoever waited for the start got the error, and a start that
				// fails has ended its own process.
				() => {}
			);
			removeTempDir(dir);
		}
	},

	baseURL: async ({ app }, use) => use(app.url),

	// Closed before the server stops, because it depends on it through baseURL.
	context: async ({ app, context }, use) => {
		const elsewhere: string[] = [];
		context.on('request', (request) => {
			if (new URL(request.url()).origin !== app.url) elsewhere.push(request.url());
		});
		await use(context);
		expect(elsewhere, 'requests to anything but the own server').toEqual([]);
	}
});

const cardOn = (page: Page) => page.getByRole('region', { name: CONSENT_QUESTION });
const choiceIn = (parent: Locator, answer: Answer) =>
	parent.getByRole('button', { name: CONSENT_BUTTONS[answer], exact: true });
/** The same two buttons on the Settings page, there once the question is answered. */
const settingsChoice = (page: Page) =>
	page.getByRole('main').getByRole('group', { name: CONSENT_QUESTION });
const stateOn = (page: Page) => page.getByRole('main').getByRole('status');

/** Kit adds this element once the page's scripts have taken over the server's HTML. */
async function hydrated(page: Page) {
	await page.locator('#svelte-announcer').waitFor({ state: 'attached' });
}

/** A full page load, with the page's scripts running. */
async function open(page: Page, path: string, status = 200) {
	const response = await page.goto(path);
	expect(response?.status(), path).toBe(status);
	await hydrated(page);
}

/** The question, the locked text and both answers are there, once. */
async function expectCard(page: Page, where: string) {
	const card = cardOn(page);
	await expect(card, where).toHaveCount(1);
	await expect(card.getByText(CONSENT_BODY, { exact: true }), where).toBeVisible();
	for (const answer of ANSWERS) await expect(choiceIn(card, answer), where).toBeVisible();
}

/** Found by what it posts to as well, so that another wording can't hide a card. */
async function expectNoCard(page: Page, where: string) {
	await expect(cardOn(page), where).toHaveCount(0);
	await expect(page.locator('form[action="/settings?/reports"]'), where).toHaveCount(0);
}

async function expectNoCardAnywhere(page: Page, when: string) {
	for (const { path, status } of PAGES) {
		await open(page, path, status);
		await expectNoCard(page, `${path} ${when}`);
	}
}

/** Presses Tab until `target` has the focus, as a user without a mouse does. */
async function tabTo(page: Page, target: Locator) {
	for (let presses = 0; presses < 20; presses++) {
		await page.keyboard.press('Tab');
		if (await target.evaluate((el) => el === document.activeElement)) return;
	}
	throw new Error('Tab never reached the control');
}

for (const answer of ANSWERS) {
	test(`asks until answered: ${answer}`, async ({ app, page }) => {
		for (const { path, status } of PAGES) {
			await open(page, path, status);
			await expectCard(page, path);
		}
		await app.restart();
		await page.reload();
		await expectCard(page, 'a reload after a restart, unanswered');
		expect(app.answers()).toEqual([]);

		await open(page, '/');
		await choiceIn(cardOn(page), answer).click();
		await expectNoCard(page, 'just answered');
		expect(new URL(page.url()).pathname, 'stays on the page').toBe('/');
		expect(app.answers()).toEqual([answer]);
		expect(app.stored()).toBe(answer);

		await page.getByRole('navigation').locator('a[href="/account/alerts"]').click();
		await page.waitForURL('/account/alerts');
		await expectNoCard(page, 'another page without a page load');
		await page.reload();
		await hydrated(page);
		await expectNoCard(page, 'reloaded');

		await app.restart();
		await expectNoCardAnywhere(page, 'after a restart');
		expect(app.answers(), 'asked and answered once').toEqual([answer]);
	});
}

/** Without its table the home page's load fails, and so does /health: no restart then. */
async function renameTable(app: App, from: string, to: string) {
	const db = createDb(`file:${app.dbFile}`);
	try {
		await db.$client.execute(`ALTER TABLE ${from} RENAME TO ${to}`);
	} finally {
		db.$client.close();
	}
}

// Each kind of page, because an address without a route can't load its data again: the card
// has to go away in another way there.
for (const { name, path, status } of [
	...PAGES.filter(({ path }) => path !== '/account/alerts').map((at) => ({ name: at.path, ...at })),
	{ name: 'a page that fails to load', path: '/', status: 500 }
]) {
	for (const answer of ANSWERS) {
		test(`answered by keyboard, gone for good: ${name}, ${answer}`, async ({ app, page }) => {
			// A page loaded before the answer, to go back to.
			await open(page, '/account/alerts?before');
			await expectCard(page, 'before');
			if (status === 500) await renameTable(app, 'watch', 'watch_gone');
			await open(page, path, status);
			await expectCard(page, 'unanswered');

			await tabTo(page, choiceIn(cardOn(page), answer));
			await page.keyboard.press(answer === 'yes' ? 'Enter' : 'Space');
			await expectNoCard(page, 'answered');
			await expect(page.locator('h1'), 'one heading').toHaveCount(1);
			await expect(page.locator('h1'), 'focus').toBeFocused();
			expect(app.stored()).toBe(answer);

			await page.goBack();
			await page.waitForURL('/account/alerts?before');
			await hydrated(page);
			await expectNoCard(page, 'back');
			await page.goForward();
			await page.waitForURL(path);
			await hydrated(page);
			await expectNoCard(page, 'forward');
			await page.reload();
			await hydrated(page);
			await expectNoCard(page, 'reloaded');
			// Also shows that output() really has what the server prints.
			if (status === 500) expect(app.output()).toContain('[server] error on route /');
		});
	}
}

test('back within the app does not ask again', async ({ app, page }) => {
	await open(page, '/');
	const nav = page.getByRole('navigation');
	await nav.locator('a[href="/account/alerts"]').click();
	await page.waitForURL('/account/alerts');
	await expectCard(page, 'another page without a page load');
	await choiceIn(cardOn(page), 'no').click();
	await expectNoCard(page, 'answered');
	await page.goBack();
	await page.waitForURL('/');
	await expectNoCard(page, 'back');
	expect(app.answers()).toEqual(['no']);
});

test.describe('without JavaScript', () => {
	test.use({ javaScriptEnabled: false });

	for (const answer of ANSWERS) {
		test(`the card takes an answer: ${answer}`, async ({ app, page }) => {
			for (const { path } of PAGES) {
				await page.goto(path);
				await expectCard(page, path);
			}
			await page.goto('/');
			await choiceIn(cardOn(page), answer).click();
			// The form's own address: the Settings page, which says what was saved.
			await page.waitForURL('/settings?/reports');
			await expect(stateOn(page)).toHaveText(REPORT_SETTINGS[answer]);
			await expectNoCard(page, 'answered');
			expect(app.answers()).toEqual([answer]);
			expect(app.stored()).toBe(answer);

			await page.goBack();
			await page.waitForURL('/');
			await expectNoCard(page, 'back');
			for (const { path } of PAGES) {
				await page.goto(path);
				await expectNoCard(page, path);
			}
		});
	}

	test('an answer that was not saved is said on the Settings page', async ({ app, page }) => {
		app.breakSaving();
		await page.goto('/');
		await choiceIn(cardOn(page), 'yes').click();
		await page.waitForURL('/settings?/reports');
		await expect(page.getByRole('alert')).toHaveText(REPORT_SETTINGS.saveFailed);
		await expect(stateOn(page)).toHaveText(REPORT_SETTINGS.unset);
		await expectCard(page, 'still unanswered');
	});
});

test('an answer that was not saved can be given again', async ({ app, page }) => {
	await open(page, '/');
	const card = cardOn(page);
	app.breakSaving();
	await choiceIn(card, 'yes').click();
	await expect(card.getByRole('alert')).toHaveText(REPORT_SETTINGS.saveFailed);
	await expectCard(page, 'not saved');
	await expect(choiceIn(card, 'yes'), 'focus').toBeFocused();

	app.restoreSaving();
	await choiceIn(card, 'yes').click();
	await expectNoCard(page, 'saved');
	expect(app.answers()).toEqual(['yes', 'yes']);
	expect(app.stored()).toBe('yes');
});

test.describe('Settings, answered yes', () => {
	test.use({ start: { available: true, answer: 'yes' } });

	/** The page says `answer` in every place it can, and offers both. */
	async function expectState(page: Page, answer: Answer) {
		await expect(stateOn(page)).toHaveText(REPORT_SETTINGS[answer]);
		await expect(page.getByRole('main').getByText(CONSENT_BODY, { exact: true })).toBeVisible();
		for (const each of ANSWERS) {
			await expect(choiceIn(settingsChoice(page), each)).toHaveAttribute(
				'aria-pressed',
				String(each === answer)
			);
		}
		await expectNoCard(page, '/settings');
	}

	test('changes the choice at once, and back', async ({ app, page }) => {
		await open(page, '/settings');
		await expectState(page, 'yes');

		await choiceIn(settingsChoice(page), 'no').click();
		await expectState(page, 'no');
		expect(app.answers()).toEqual(['no']);
		expect(app.stored()).toBe('no');
		await expect(page.getByRole('alert')).toHaveCount(0);
		await expect(choiceIn(settingsChoice(page), 'no'), 'focus').toBeFocused();

		await open(page, '/settings');
		await expectState(page, 'no');
		await tabTo(page, choiceIn(settingsChoice(page), 'yes'));
		await page.keyboard.press('Enter');
		await expectState(page, 'yes');
		expect(app.answers()).toEqual(['no', 'yes']);
		expect(app.stored()).toBe('yes');
		await page.reload();
		await expectState(page, 'yes');
	});

	test('a "no" that could not be stored still shows', async ({ app, page }) => {
		await open(page, '/settings');
		app.breakSaving();
		await choiceIn(settingsChoice(page), 'no').click();
		await expect(page.getByRole('alert')).toHaveText(REPORT_SETTINGS.saveFailed);
		await expectState(page, 'no');
		expect(app.stored()).toBeNull();

		// It isn't on disk, so the next start asks again instead of going back to the "yes".
		app.restoreSaving();
		await app.restart();
		await open(page, '/settings');
		await expect(stateOn(page)).toHaveText(REPORT_SETTINGS.unset);
		await expectCard(page, 'after a restart');
	});

	test('changes the choice without JavaScript', async ({ app, browser }) => {
		const context = await browser.newContext({ baseURL: app.url, javaScriptEnabled: false });
		try {
			const page = await context.newPage();
			await page.goto('/settings');
			await choiceIn(settingsChoice(page), 'no').click();
			await expectState(page, 'no');
			expect(app.answers()).toEqual(['no']);
		} finally {
			await context.close();
		}
	});
});

test.describe('a "yes" that a "no" overtakes', () => {
	test.use({ start: { available: true, holdYes: true } });

	test('both windows show the "no"', async ({ app, context, page }) => {
		const other = await context.newPage();
		await open(page, '/settings');
		await open(other, '/settings');
		await choiceIn(cardOn(page), 'yes').click();
		// The fake has the "yes" and holds it back until the "no" comes.
		await expect.poll(() => app.answers()).toEqual(['yes']);
		await choiceIn(cardOn(other), 'no').click();

		for (const window of [page, other]) {
			await expect(stateOn(window)).toHaveText(REPORT_SETTINGS.no);
			await expectNoCard(window, 'answered');
			await expect(window.getByRole('alert')).toHaveCount(0);
		}
		expect(app.answers()).toEqual(['yes', 'no']);
		expect(app.stored()).toBe('no');
	});
});

/** The link saves exactly the bridge's text, under the app's file name. */
async function expectDiagnosticsDownload(page: Page) {
	const [download] = await Promise.all([
		page.waitForEvent('download'),
		page.getByRole('main').locator('a[download]').click()
	]);
	expect(download.suggestedFilename()).toBe('price-check-diagnostics.json');
	expect(readFileSync(await download.path(), 'utf8')).toBe(DIAGNOSTICS);
	expect(new URL(page.url()).pathname, 'stays on the page').toBe('/settings');
}

for (const answer of [undefined, 'yes'] as const) {
	test.describe(`a build without a report address, ${answer ?? 'unset'} on disk`, () => {
		test.use({ start: { available: false, answer } });

		test('asks nothing and offers no choice', async ({ app, page }) => {
			await expectNoCardAnywhere(page, 'not available');
			await open(page, '/settings');
			await expect(stateOn(page)).toHaveText(REPORT_SETTINGS.unavailable);
			await expect(page.getByRole('main').locator('form, button, input')).toHaveCount(0);
			await expectDiagnosticsDownload(page);
			expect(app.answers()).toEqual([]);
		});
	});
}

test('the diagnostics can be saved before the question is answered', async ({ page }) => {
	await open(page, '/settings');
	await expectDiagnosticsDownload(page);
});

/** Everything the browser computes for a button, its generated content included. */
async function look(button: Locator) {
	return button.evaluate((el) => {
		const all = (pseudo?: string) => {
			const style = getComputedStyle(el, pseudo);
			return Object.fromEntries([...style].map((name) => [name, style.getPropertyValue(name)]));
		};
		const { width, height } = el.getBoundingClientRect();
		return {
			size: { width, height },
			// All but the value and what says which one is chosen.
			attributes: [...el.attributes]
				.filter(({ name }) => name !== 'value' && name !== 'aria-pressed')
				.map(({ name, value }) => `${name}=${value}`),
			style: all(),
			before: all('::before'),
			after: all('::after')
		};
	});
}

/** The two answers look the same at rest, under the pointer and with the focus. */
async function expectEqualWeight(page: Page, choice: Locator, where: string) {
	const [yes, no] = ANSWERS.map((answer) => choiceIn(choice, answer));
	// An answer just given leaves the focus and the pointer on its button.
	await page.mouse.move(0, 0);
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	// Below each other in the narrow window, side by side in the other.
	for (const size of [NARROW, WIDE]) {
		await page.setViewportSize(size);
		expect(await look(no), `${where}, ${size.width} px, at rest`).toEqual(await look(yes));
	}

	await yes.hover();
	const hovered = await look(yes);
	await no.hover();
	expect(await look(no), `${where}, hovered`).toEqual(hovered);
	await page.mouse.move(0, 0);

	await tabTo(page, yes);
	const focused = await look(yes);
	// Not vacuous: the focus does change how a button looks.
	expect(focused.style['outline-style'], `${where}: focus outline`).not.toBe('none');
	await page.keyboard.press('Tab');
	await expect(no, `${where}: next to the other`).toBeFocused();
	expect(await look(no), `${where}, focused`).toEqual(focused);
}

/** WCAG 2.5.8. */
const MIN_TARGET_PX = 24;

/**
 * Text, borders, focus outlines and axe's own rules, then the target sizes and the width in
 * a wide and a narrow window. The sizes are those of the card's controls and the Settings
 * page's: other pages have smaller ones. The error page comes from Kit and has no title and
 * no main, so there axe looks at the card alone.
 */
async function expectAccessible(page: Page, where: string, { errorPage = false } = {}) {
	await test.step(where, async () => {
		await expectTextContrast(page);
		await controlBorderContrast(page);
		const axe = new AxeBuilder({ page });
		if (errorPage) axe.include('.report-consent');
		const { violations, passes } = await axe.analyze();
		expect(
			violations.map(({ id, nodes }) => `${id}: ${nodes.map((node) => node.target).join(', ')}`),
			'axe'
		).toEqual([]);
		expect(passes.length, 'axe looked at something').toBeGreaterThan(0);

		await tabWalk(page);

		const onSettings = new URL(page.url()).pathname === '/settings';
		for (const size of [NARROW, WIDE]) {
			await page.setViewportSize(size);
			await expectNoOverflow(page);
			const targets = await page
				.locator(onSettings ? '.report-consent, main' : '.report-consent')
				.locator('a, button, input')
				.evaluateAll((controls) =>
					controls.map((el) => {
						const { width, height } = el.getBoundingClientRect();
						return { name: el.textContent?.trim(), width, height };
					})
				);
			expect(
				targets.filter((box) => box.width < MIN_TARGET_PX || box.height < MIN_TARGET_PX),
				`targets under ${MIN_TARGET_PX} px in a ${size.width} px window`
			).toEqual([]);
			// Two answers on the card or two on Settings; or only the download link there.
			expect(targets.length, 'targets measured').toBeGreaterThan(0);
		}
	});
}

for (const scheme of SCHEMES) {
	test(`the card is accessible and its answers weigh the same, ${scheme}`, async ({
		app,
		page
	}) => {
		test.slow(); // axe and the keyboard walk take many times as long on a busy machine.
		await useScheme(page, scheme);
		for (const { path, status } of PAGES) {
			// The card on a page like '/', and the same error page as NO_ROUTE.
			if (path === '/account/alerts' || path === NO_WATCH) continue;
			await open(page, path, status);
			await expectCard(page, path);
			await expectAccessible(page, path, { errorPage: status === 404 });
		}
		await open(page, '/');
		await expectEqualWeight(page, cardOn(page), 'the card');

		app.breakSaving();
		await choiceIn(cardOn(page), 'yes').click();
		await expect(cardOn(page).getByRole('alert')).toBeVisible();
		await expectAccessible(page, 'an answer that was not saved');
	});

	test(`Settings is accessible in every state, ${scheme}`, async ({ app, page }) => {
		test.slow();
		await useScheme(page, scheme);
		await open(page, '/settings');
		for (const answer of ANSWERS) {
			const asked = cardOn(page);
			const choice = (await asked.count()) > 0 ? asked : settingsChoice(page);
			await choiceIn(choice, answer).click();
			await expect(stateOn(page)).toHaveText(REPORT_SETTINGS[answer]);
			await expectNoCard(page, 'answered');
			await expectEqualWeight(page, settingsChoice(page), `Settings, ${answer}`);
			await expectAccessible(page, `/settings, ${answer}`);
		}

		app.breakSaving();
		await choiceIn(settingsChoice(page), 'yes').click();
		await expect(page.getByRole('alert')).toBeVisible();
		await expectAccessible(page, '/settings, not saved');
	});
}

test.describe('a build without a report address', () => {
	test.use({ start: { available: false } });

	test('Settings is accessible', async ({ page }) => {
		await open(page, '/settings');
		await expect(stateOn(page)).toHaveText(REPORT_SETTINGS.unavailable);
		for (const scheme of SCHEMES) {
			await useScheme(page, scheme);
			await expectAccessible(page, `not available, ${scheme}`);
		}
	});
});

/**
 * Short, because V8 quotes only the start of a longer text in its JSON errors. In the
 * messages thrown below it also stands in a line shaped like a stack frame.
 */
const MARKER = 'private-marker';

/**
 * Makes the app's own code fail in its next listener for `type`: Kit's listeners on the page
 * ask every event for its path first. So the error is thrown by a script of the build, under
 * its own frames, and the app needs no switch for it.
 */
async function failNextListener(page: Page, type: string) {
	await page.evaluate(
		([type, marker]) => {
			const original = Event.prototype.composedPath;
			Event.prototype.composedPath = function () {
				if (this.type !== type) return original.call(this);
				Event.prototype.composedPath = original;
				throw new TypeError(
					`${marker}\n    at ${marker} (${location.origin}/_app/${marker}.js:1:1)`
				);
			};
		},
		[type, MARKER]
	);
}

const PAGE_FAILURES: {
	what: string;
	name: string;
	/** Whether the app catches it, or the browser gets it. */
	caught: boolean;
	fail(page: Page): Promise<void>;
}[] = [
	{
		what: 'thrown in a listener',
		name: 'TypeError',
		caught: false,
		fail: async (page) => {
			// A listener that isn't async, so this is the window's error event.
			await failNextListener(page, 'mousedown');
			await page.locator('h1').click();
		}
	},
	{
		what: 'a rejected promise',
		name: 'TypeError',
		caught: false,
		fail: async (page) => {
			await failNextListener(page, 'click');
			await page.locator('h1').click();
		}
	},
	{
		what: 'a load that throws while navigating',
		name: 'SyntaxError',
		caught: true,
		fail: async (page) => {
			// Once: for its error page Kit then asks the same address for the layout's data.
			await page.route(
				'**/account/alerts/__data.json*',
				(route) => route.fulfill({ contentType: 'text/sveltekit-data', body: MARKER }),
				{ times: 1 }
			);
			// By keyboard, because pointing at a link already loads its data.
			await page.getByRole('navigation').locator('a[href="/account/alerts"]').press('Enter');
			await expect(page.locator('h1')).toHaveText('500');
		}
	}
];

for (const { what, name, caught, fail } of PAGE_FAILURES) {
	test(`an error in the page is reported once, without its message: ${what}`, async ({
		app,
		page
	}) => {
		const logged: string[] = [];
		const uncaught: string[] = [];
		const posts: Request[] = [];
		page.on('console', (message) => {
			if (message.type() === 'error') logged.push(message.text());
		});
		page.on('pageerror', (error) => uncaught.push(error.message));
		page.on('request', (request) => {
			if (new URL(request.url()).pathname === '/reports/page-error') posts.push(request);
		});

		await open(page, '/');
		expect(app.pageErrors()).toEqual([]);
		await fail(page);
		await expect.poll(() => app.pageErrors().length).toBeGreaterThan(0);

		// Nothing more comes of it: the page posts in the same turn as the error, so a second
		// post would be out before that of another error, thrown now. Once that one is seen and
		// every post is answered, the count is final: the bridge is called before the answer.
		const last = 'the last one';
		await page.evaluate(
			(message) => void setTimeout(() => Promise.reject(new RangeError(message))),
			last
		);
		const posted = () => posts.map((post) => (post.postDataJSON() as { name: string }).name);
		await expect.poll(posted).toContain('RangeError');
		for (const post of posts) expect((await post.response())?.status()).toBe(204);
		expect(posted()).toEqual([name, 'RangeError']);
		expect(app.pageErrors().map((error) => error.name)).toEqual([name, 'RangeError']);

		const [error] = app.pageErrors();
		expect(error.message).toBe('');
		const frames = (error.stack ?? '').split('\n');
		for (const frame of frames) {
			expect(frame).toMatch(/^ {4}at http:\/\/127\.0\.0\.1:\d+\/_app\/[\w./-]+\.js:\d+:\d+$/);
		}

		// The message did hold the marker, and the developer tools still show it: once, from
		// the app's own log for an error Kit catches, and from the browser for the others.
		await expect.poll(() => uncaught).toContain(last);
		expect(logged).toEqual(caught ? [expect.stringContaining(MARKER)] : []);
		expect(uncaught).toEqual(caught ? [last] : [expect.stringContaining(MARKER), last]);
		expect(posts.map((post) => post.postData()).join('\n')).not.toContain(MARKER);
		expect(app.rawCalls()).not.toContain(MARKER);
		expect(app.output()).not.toContain(MARKER);
	});
}
