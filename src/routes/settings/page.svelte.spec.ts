import { cdp, page, userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
// @ts-expect-error Kit ships this entry without types.
import { HandledHttpError } from '@sveltejs/kit/internal';
import {
	CONSENT_BODY,
	CONSENT_BUTTONS,
	CONSENT_QUESTION,
	REPORT_SETTINGS
} from '../../lib/report-copy.ts';
import { contrastRatio, parseColour } from '../../lib/styles/tokens.ts';
import '../../lib/styles/tokens.css';
import '../../lib/styles/base.css';
import Page from './+page.svelte';

// As in ReportConsent's spec: the form's enhance is the real one, fetch and Kit's reload
// are replaced. reload() stands in for load: it decides what data the page has next.
const { refreshAll } = vi.hoisted(() => ({ refreshAll: vi.fn<() => Promise<void>>() }));
vi.mock('$app/navigation', () => ({
	refreshAll,
	// Kit's own root component imports it. Nothing here calls it.
	afterNavigate: vi.fn()
}));

const ANSWERS = ['yes', 'no'] as const;
type Answer = (typeof ANSWERS)[number];
type Data = {
	available: boolean;
	answer: 'unset' | Answer;
	diagnostics: boolean;
	askForReports: boolean;
};
const answered = (answer: Data['answer']): Data => ({
	available: true,
	answer,
	diagnostics: true,
	askForReports: answer === 'unset'
});
const NOT_IN_BUILD: Data = {
	available: false,
	answer: 'unset',
	diagnostics: true,
	askForReports: false
};
const NO_BRIDGE: Data = { ...NOT_IN_BUILD, diagnostics: false };

type Props = NonNullable<Parameters<typeof render<typeof Page>>[1]>;
const props = (data: Data, form: unknown = null) =>
	({ data, form, params: {} }) as unknown as Props;

const fetchMock = vi.fn<typeof fetch>();
const reply = (status: number, result: object) => new Response(JSON.stringify(result), { status });
const saved = () => reply(200, { type: 'success', status: 200 });
const refused = () => reply(500, { type: 'failure', status: 500 });
const bodies = () => fetchMock.mock.calls.map(([, init]) => String(init?.body));

const status = () => document.querySelectorAll<HTMLElement>('[role="status"]');
const alerts = () => document.querySelectorAll<HTMLElement>('[role="alert"]');
const texts = (els: Iterable<Element>) => [...els].map((el) => el.textContent.trim());
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('main button')];
const button = (answer: Answer) => buttons().find((el) => el.value === answer) as HTMLButtonElement;
const pressed = () =>
	Object.fromEntries(buttons().map((el) => [el.value, el.getAttribute('aria-pressed')]));
const link = () => document.querySelector<HTMLAnchorElement>('main a');

/** Two frames and a task: time for a late focus, request or re-render to show itself. */
const settle = async () => {
	for (let i = 0; i < 2; i++) await new Promise((done) => requestAnimationFrame(done));
	await new Promise((done) => setTimeout(done));
};

async function useScheme(scheme: 'light' | 'dark' | '') {
	await cdp().send('Emulation.setEmulatedMedia', {
		features: [{ name: 'prefers-color-scheme', value: scheme }]
	});
}

/** The page with `data`, whose next load gives whatever `next` says. */
function renderLoading(data: Data, next: () => Data, form: unknown = null) {
	const screen = render(Page, props(data, form));
	refreshAll.mockImplementation(async () => {
		await screen.rerender({ data: next() });
	});
	return screen;
}

/** Every text a role="status" element takes from now on; a re-added one counts too. */
function watchStatus() {
	const said: string[] = [];
	const observer = new MutationObserver(() => said.push(status()[0].textContent.trim()));
	observer.observe(status()[0], { childList: true, characterData: true, subtree: true });
	return said;
}

beforeEach(() => {
	fetchMock.mockReset().mockImplementation(async () => saved());
	refreshAll.mockReset().mockResolvedValue();
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(async () => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	document.documentElement.removeAttribute('style');
	document.body.replaceChildren();
	await useScheme('');
});

describe('settings page', () => {
	describe('structure', () => {
		it('has its title, one h1 and a region per section', async () => {
			render(Page, props(answered('yes')));

			expect(document.title).toBe('Settings · Amazon price check');
			expect(texts(document.querySelectorAll('h1'))).toStrictEqual(['Settings']);
			expect(texts(document.querySelectorAll('h2'))).toStrictEqual([
				'Error reports',
				'Diagnostics'
			]);
			await expect.element(page.getByRole('region', { name: 'Error reports' })).toBeVisible();
			await expect.element(page.getByRole('region', { name: 'Diagnostics' })).toBeVisible();
		});
	});

	describe('the state', () => {
		it.each(ANSWERS)('answered %s: the state, the contents and both buttons', async (answer) => {
			render(Page, props(answered(answer)));

			expect(texts(status())).toStrictEqual([REPORT_SETTINGS[answer]]);
			await expect.element(page.getByText(CONSENT_BODY, { exact: true })).toBeVisible();
			const group = page.getByRole('group', { name: CONSENT_QUESTION });
			await expect.element(group).toBeVisible();
			expect(texts(group.element().querySelectorAll('button'))).toStrictEqual([
				CONSENT_BUTTONS.yes,
				CONSENT_BUTTONS.no
			]);
			expect(pressed()).toStrictEqual({
				yes: String(answer === 'yes'),
				no: String(answer === 'no')
			});
			expect(alerts()).toHaveLength(0);
		});

		// The card above the page asks, with the same text and buttons.
		it('unset: says so, and leaves the asking to the card', () => {
			render(Page, props(answered('unset')));

			expect(texts(status())).toStrictEqual([REPORT_SETTINGS.unset]);
			expect(document.querySelectorAll('button, form, [role="group"]')).toHaveLength(0);
			expect(document.body.textContent).not.toContain(CONSENT_BODY);
			expect(document.body.textContent).not.toContain(CONSENT_QUESTION);
		});

		it.each([
			['unset', NOT_IN_BUILD],
			// An address-less build started on the data of one that had an answer.
			['yes', { ...NOT_IN_BUILD, answer: 'yes' } as Data]
		])('not available, answer %s: only that, and no choice', (_, data) => {
			render(Page, props(data));

			const section = document.querySelector('section') as HTMLElement;
			expect(texts(section.children)).toStrictEqual(['Error reports', REPORT_SETTINGS.unavailable]);
			expect(document.querySelectorAll('button, form')).toHaveLength(0);
		});

		it('follows load through every state, with no form', async () => {
			const screen = render(Page, props(answered('unset')));
			const [region] = status();
			for (const data of [
				answered('yes'),
				answered('no'),
				answered('yes'),
				NOT_IN_BUILD,
				answered('no'),
				answered('unset')
			]) {
				await screen.rerender({ data });
				const text = data.available ? REPORT_SETTINGS[data.answer] : REPORT_SETTINGS.unavailable;
				expect(texts(status())).toStrictEqual([text]);
				if (data.available && data.answer !== 'unset') {
					expect(pressed()[data.answer]).toBe('true');
				} else {
					expect(buttons()).toHaveLength(0);
				}
			}
			// One live region throughout, so each change is announced.
			expect(status()[0]).toBe(region);
		});

		it.each([{ saved: true }, { saved: false }])('no form result changes it: %o', (form) => {
			render(Page, props(answered('no'), form));
			expect(texts(status())).toStrictEqual([REPORT_SETTINGS.no]);
			expect(pressed()).toStrictEqual({ yes: 'false', no: 'true' });
			expect(alerts()).toHaveLength(0);
		});
	});

	describe('diagnostics', () => {
		it.each([
			['unset', answered('unset')],
			['yes', answered('yes')],
			['no', answered('no')],
			['not available', NOT_IN_BUILD]
		])('can be saved when the answer is %s', async (_, data) => {
			render(Page, props(data));

			const region = page.getByRole('region', { name: 'Diagnostics' });
			await expect
				.element(region.getByText(REPORT_SETTINGS.diagnostics, { exact: true }))
				.toBeVisible();
			const el = region.getByRole('link', { name: 'Save diagnostics to a file' }).element();
			expect(el.getAttribute('href')).toBe('/reports/diagnostics');
			// A target would open it as a page in the app's window (window.ts). With `download`,
			// Kit leaves the click to the browser. No value: the response names the file.
			expect(el.hasAttribute('target')).toBe(false);
			expect(el.getAttribute('download')).toBe('');
		});

		it('is left out where there is nothing to save from', () => {
			render(Page, props(NO_BRIDGE));
			expect(link()).toBeNull();
			expect(texts(document.querySelectorAll('h2'))).toStrictEqual(['Error reports']);
		});
	});

	describe('changing the answer', () => {
		it.each([
			['yes', 'no'],
			['no', 'yes']
		] as const)('from %s to %s: saved, reloaded, said once, focus kept', async (from, to) => {
			renderLoading(answered(from), () => answered(to));
			const said = watchStatus();
			const before = location.href;

			button(to).focus();
			await userEvent.keyboard('{Enter}');

			await expect.poll(() => texts(status())).toStrictEqual([REPORT_SETTINGS[to]]);
			await settle();
			const [url, init] = fetchMock.mock.calls[0];
			expect(new URL(String(url), location.href).search).toBe('?/reports');
			expect(init?.method).toBe('POST');
			expect(bodies()).toStrictEqual([`answer=${to}`]);
			expect(refreshAll).toHaveBeenCalledTimes(1);
			expect(said).toStrictEqual([REPORT_SETTINGS[to]]);
			expect(pressed()[to]).toBe('true');
			expect(pressed()[from]).toBe('false');
			expect(document.activeElement).toBe(button(to));
			expect(alerts()).toHaveLength(0);
			expect(location.href).toBe(before);
		});

		it('does not show the new state before load gives it', async () => {
			const held = Promise.withResolvers<void>();
			render(Page, props(answered('yes')));
			refreshAll.mockReturnValue(held.promise);

			button('no').click();
			await expect.poll(() => refreshAll.mock.calls.length).toBe(1);
			await settle();

			expect(texts(status())).toStrictEqual([REPORT_SETTINGS.yes]);
			expect(pressed()).toStrictEqual({ yes: 'true', no: 'false' });
			held.resolve();
		});

		it('keeps focus on the pressed button while the answer is on its way', async () => {
			const held = Promise.withResolvers<Response>();
			fetchMock.mockReturnValueOnce(held.promise);
			render(Page, props(answered('yes')));

			button('no').focus();
			await userEvent.keyboard('{Enter}');
			await expect.poll(() => button('no').getAttribute('aria-disabled')).toBe('true');
			await settle();

			expect(document.activeElement).toBe(button('no'));
			held.resolve(saved());
			await expect.poll(() => button('no').getAttribute('aria-disabled')).toBe('false');
			expect(document.activeElement).toBe(button('no'));
		});

		it('a yes overtaken by a no shows the no, without an error', async () => {
			// A success as any other: page.server.spec covers what the action gives. The "no"
			// came from another window.
			renderLoading(answered('yes'), () => answered('no'));

			button('yes').click();

			await expect.poll(() => texts(status())).toStrictEqual([REPORT_SETTINGS.no]);
			await settle();
			expect(alerts()).toHaveLength(0);
		});

		it.each(ANSWERS)('pressing the current choice, %s, saves it again', async (answer) => {
			renderLoading(answered(answer), () => answered(answer));
			const said = watchStatus();

			button(answer).click();

			// Nothing changes on screen, so it is said again: otherwise a retry after a failed
			// save would end in silence.
			await expect.poll(() => said).toStrictEqual([REPORT_SETTINGS[answer]]);
			await settle();
			expect(said).toHaveLength(1);
			expect(bodies()).toStrictEqual([`answer=${answer}`]);
			expect(pressed()[answer]).toBe('true');
			expect(alerts()).toHaveLength(0);
		});

		it('a double click, or a click on each, is one post', async () => {
			const held = Promise.withResolvers<Response>();
			fetchMock.mockReturnValueOnce(held.promise);
			render(Page, props(answered('yes')));

			await userEvent.dblClick(button('no'));
			button('yes').click();
			await settle();
			expect(bodies()).toStrictEqual(['answer=no']);

			held.resolve(saved());
			await expect.poll(() => button('no').getAttribute('aria-disabled')).toBe('false');
			button('yes').click();
			await expect.poll(bodies).toStrictEqual(['answer=no', 'answer=yes']);
		});

		it('is a plain form without JavaScript', () => {
			render(Page, props(answered('yes')));

			const form = document.querySelector('form') as HTMLFormElement;
			expect(form.getAttribute('action')).toBe('?/reports');
			expect(form.method).toBe('post');
			expect(form.hasAttribute('target')).toBe(false);
			for (const answer of ANSWERS) {
				expect(button(answer).type).toBe('submit');
				expect([...new FormData(form, button(answer))]).toStrictEqual([['answer', answer]]);
			}
		});
	});

	describe('when it is not saved', () => {
		it('a refused post says so, next to the answer that counts now', async () => {
			// A "no" that could not be stored is still in effect.
			fetchMock.mockImplementation(async () => refused());
			renderLoading(answered('yes'), () => answered('no'));

			button('no').focus();
			await userEvent.keyboard('{Enter}');

			await expect.poll(() => texts(alerts())).toStrictEqual([REPORT_SETTINGS.saveFailed]);
			expect(texts(status())).toStrictEqual([REPORT_SETTINGS.no]);
			expect(document.activeElement).toBe(button('no'));
		});

		it.each([
			['an error', async () => reply(500, { type: 'error', status: 500, error: { message: '' } })],
			[
				'a lost connection',
				async () => {
					// Marked as handled, or enhance looks for the running app's error hook.
					throw new HandledHttpError({ status: 500, message: 'Internal Error' });
				}
			],
			[
				'an unexpected redirect',
				async () => reply(200, { type: 'redirect', status: 303, location: '/elsewhere' })
			]
		])('%s says so and reloads nothing', async (_, fail) => {
			fetchMock.mockImplementation(fail);
			render(Page, props(answered('yes')));
			const said = watchStatus();

			button('no').click();

			await expect.poll(() => texts(alerts())).toStrictEqual([REPORT_SETTINGS.saveFailed]);
			// Without an answer from the app, a reload would put an error page here instead.
			expect(refreshAll).not.toHaveBeenCalled();
			expect(texts(status())).toStrictEqual([REPORT_SETTINGS.yes]);
			expect(said).toStrictEqual([]);
			expect(button('no').getAttribute('aria-disabled')).toBe('false');
		});

		it('a second failure is a new alert, and a save takes it away', async () => {
			fetchMock
				.mockImplementationOnce(async () => refused())
				.mockImplementationOnce(async () => refused());
			renderLoading(answered('no'), () => answered('no'));

			button('no').click();
			await expect.poll(() => alerts().length).toBe(1);
			const [first] = alerts();

			button('no').click();
			await expect.poll(() => alerts().length === 1 && alerts()[0] !== first).toBe(true);

			button('no').click();
			await expect.poll(() => alerts().length).toBe(0);
			expect(bodies()).toHaveLength(3);
		});

		it('moves neither button when the alert appears', async () => {
			fetchMock.mockImplementation(async () => refused());
			render(Page, props(answered('yes')));
			const at = () => buttons().map((el) => el.getBoundingClientRect().toJSON() as object);
			const before = at();

			button('yes').click();
			await expect.poll(() => alerts().length).toBe(1);
			expect(at()).toStrictEqual(before);
		});

		const failed = { message: REPORT_SETTINGS.saveFailed };

		it.each(['unset', 'yes', 'no'] as const)(
			'without JavaScript, the result shows with the answer %s',
			(answer) => {
				render(Page, props(answered(answer), failed));
				expect(texts(alerts())).toStrictEqual([REPORT_SETTINGS.saveFailed]);
				expect(texts(status())).toStrictEqual([REPORT_SETTINGS[answer]]);
			}
		);

		it('an answer given on the card takes an old failure away', async () => {
			// Kit keeps the form prop when only load's data is renewed.
			const screen = render(Page, props(answered('unset'), failed));
			await screen.rerender({ data: answered('yes') });
			expect(alerts()).toHaveLength(0);
			expect(texts(status())).toStrictEqual([REPORT_SETTINGS.yes]);
		});

		it('not available is said once', () => {
			render(Page, props(NOT_IN_BUILD, { message: REPORT_SETTINGS.unavailable }));
			expect(alerts()).toHaveLength(0);
			expect(document.body.textContent.split(REPORT_SETTINGS.unavailable)).toHaveLength(2);
		});
	});

	describe('equal weight', () => {
		const look = (el: Element) => {
			const style = getComputedStyle(el);
			return Object.fromEntries([...style].map((name) => [name, style.getPropertyValue(name)]));
		};

		it.each(ANSWERS)('the buttons look the same, with %s chosen', async (answer) => {
			render(Page, props(answered(answer)));
			const [yes, no] = buttons();

			const same = () => {
				expect(look(no)).toStrictEqual(look(yes));
				expect(no.className).toBe(yes.className);
				const [a, b] = [yes, no].map((el) => el.getBoundingClientRect());
				expect([b.width, b.height]).toStrictEqual([a.width, a.height]);
			};
			same();

			const rest = look(yes);
			const held = Promise.withResolvers<Response>();
			fetchMock.mockReturnValueOnce(held.promise);
			yes.click();
			await expect.poll(() => look(yes)).not.toStrictEqual(rest);
			same();
			held.resolve(saved());
		});
	});

	describe('contrast and layout', () => {
		/** The first opaque background at or above an element. */
		function ground(el: Element | null): string {
			for (let at = el; at; at = at.parentElement) {
				const { backgroundColor } = getComputedStyle(at);
				if (parseColour(backgroundColor).kind === 'opaque') return backgroundColor;
			}
			throw new Error('no opaque background');
		}

		it.each(['light', 'dark'] as const)('is readable: %s', async (scheme) => {
			await useScheme(scheme);
			expect(matchMedia(`(prefers-color-scheme: ${scheme})`).matches).toBe(true);
			const check = () => {
				const els = [...document.querySelectorAll('h1, h2, main p, main button, main a')];
				expect(els.length).toBeGreaterThan(8);
				for (const el of els) {
					expect(
						contrastRatio(getComputedStyle(el).color, ground(el)),
						el.textContent
					).toBeGreaterThanOrEqual(4.5);
				}
				for (const el of buttons()) {
					expect(
						contrastRatio(getComputedStyle(el).borderTopColor, ground(el.parentElement))
					).toBeGreaterThanOrEqual(3);
				}
			};
			fetchMock.mockImplementationOnce(async () => refused());
			render(Page, props(answered('yes')));
			button('yes').click();
			await expect.poll(() => alerts().length).toBe(1);
			await expect.poll(() => button('yes').getAttribute('aria-disabled')).toBe('false');
			check();

			const held = Promise.withResolvers<Response>();
			fetchMock.mockReturnValueOnce(held.promise);
			button('no').click();
			await expect.poll(() => button('yes').getAttribute('aria-disabled')).toBe('true');
			check();
			held.resolve(saved());
		});

		it.each([
			[320, '100%'],
			[320, '200%'],
			[1024, '100%']
		])('fits %ipx at %s text, with targets of 24px', async (width, fontSize) => {
			await page.viewport(width, 800);
			document.documentElement.style.fontSize = fontSize;
			render(Page, props(answered('yes'), { message: REPORT_SETTINGS.saveFailed }));

			const root = document.documentElement;
			expect(innerWidth).toBe(width);
			expect(root.scrollWidth).toBeLessThanOrEqual(root.clientWidth);
			for (const el of document.querySelectorAll<HTMLElement>('main *')) {
				const { left, right } = el.getBoundingClientRect();
				expect(left).toBeGreaterThanOrEqual(0);
				expect(right, el.tagName).toBeLessThanOrEqual(width);
			}
			for (const el of [...buttons(), link() as HTMLElement]) {
				const { width: w, height: h } = el.getBoundingClientRect();
				expect(w).toBeGreaterThanOrEqual(24);
				expect(h).toBeGreaterThanOrEqual(24);
			}
		});
	});
});
