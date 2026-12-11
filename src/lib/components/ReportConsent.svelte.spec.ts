import { cdp, page, userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
// @ts-expect-error Kit ships this entry without types.
import { HandledHttpError } from '@sveltejs/kit/internal';
import {
	CONSENT_BODY,
	CONSENT_BUTTONS,
	CONSENT_QUESTION,
	REPORT_SETTINGS
} from '../report-copy.ts';
import { contrastRatio, parseColour } from '../styles/tokens.ts';
import '../styles/tokens.css';
import '../styles/base.css';
import ReportConsent from './ReportConsent.svelte';

// Kit's app is not started in a component spec, so its reload is replaced. The form's
// enhance is the real one: only fetch, underneath it, is.
const { refreshAll } = vi.hoisted(() => ({ refreshAll: vi.fn<() => Promise<void>>() }));
vi.mock('$app/navigation', () => ({
	refreshAll,
	// Kit's own root component imports it. Nothing here calls it.
	afterNavigate: vi.fn()
}));

const schemes = ['light', 'dark'] as const;
type Scheme = (typeof schemes)[number];
const ANSWERS = ['yes', 'no'] as const;
type Answer = (typeof ANSWERS)[number];

/** WCAG AA: body text, and control boundaries and focus rings. */
const TEXT_MIN = 4.5;
const NON_TEXT_MIN = 3;

const fetchMock = vi.fn<typeof fetch>();

const card = () => document.querySelector<HTMLElement>('section') as HTMLElement;
const form = () => document.querySelector<HTMLFormElement>('form') as HTMLFormElement;
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('section button')];
const button = (answer: Answer) => buttons().find((el) => el.value === answer) as HTMLButtonElement;
const alerts = () => document.querySelectorAll<HTMLElement>('[role="alert"]');
const disabled = () => buttons().map((el) => el.disabled);

const reply = (status: number, result: object) => new Response(JSON.stringify(result), { status });
const saved = () => reply(200, { type: 'success', status: 200 });
const refused = () => reply(500, { type: 'failure', status: 500 });

/** What each post carried, as sent. */
const bodies = () => fetchMock.mock.calls.map(([, init]) => String(init?.body));

/** A post that waits until the test answers it. */
function heldPost() {
	const held = Promise.withResolvers<Response>();
	fetchMock.mockImplementationOnce(() => held.promise);
	return held;
}

/** The page under the card, as the layout has it. */
function addPage(html: string) {
	const main = document.createElement('main');
	main.innerHTML = html;
	document.body.append(main);
	return main;
}

async function useScheme(scheme: Scheme | '') {
	await cdp().send('Emulation.setEmulatedMedia', {
		features: [{ name: 'prefers-color-scheme', value: scheme }]
	});
	if (scheme) expect(matchMedia(`(prefers-color-scheme: ${scheme})`).matches).toBe(true);
}

/** Two frames and a task: time for a late focus, request or re-render to show itself. */
const settle = async () => {
	for (let i = 0; i < 2; i++) await new Promise((done) => requestAnimationFrame(done));
	await new Promise((done) => setTimeout(done));
};

/**
 * Catches what the page leaves unhandled, for the rest of the test. It is kept from the
 * runner too, which fails on any.
 */
function catchUnhandled() {
	const reasons: unknown[] = [];
	const take = (event: PromiseRejectionEvent) => {
		event.preventDefault();
		event.stopImmediatePropagation();
		reasons.push(event.reason);
	};
	window.addEventListener('unhandledrejection', take, true);
	onTestFinished(() => window.removeEventListener('unhandledrejection', take, true));
	return reasons;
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

describe('ReportConsent', () => {
	describe('what it says', () => {
		it('is the approved wording, in order, and nothing else', async () => {
			render(ReportConsent);

			await expect.element(page.getByRole('region', { name: CONSENT_QUESTION })).toBeVisible();
			const texts = [...card().querySelectorAll('p, button')].map((el) => el.textContent.trim());
			const wording = [CONSENT_QUESTION, CONSENT_BODY, CONSENT_BUTTONS.yes, CONSENT_BUTTONS.no];
			expect(texts).toStrictEqual(wording);
			expect(card().textContent.replace(/\s+/g, '')).toBe(wording.join('').replace(/\s+/g, ''));
			expect(buttons().map((el) => el.value)).toStrictEqual(['yes', 'no']);
		});

		it('adds no heading, dialog or hidden hint', () => {
			render(ReportConsent);

			// Each page owns its one h1, and the card sits above it.
			expect(card().querySelector('h1, h2, h3, h4, h5, h6, [role="heading"]')).toBeNull();
			expect(document.querySelector('dialog, [role*="dialog"], [aria-modal]')).toBeNull();
			expect(card().querySelector('[title], [aria-label], [aria-describedby]')).toBeNull();
		});

		it('can only be closed by an answer', async () => {
			render(ReportConsent);

			const controls = card().querySelectorAll('button, a, input, select, summary, [tabindex]');
			expect([...controls]).toStrictEqual(buttons());
			expect(buttons()).toHaveLength(2);

			await userEvent.keyboard('{Escape}');
			await settle();
			await expect.element(card()).toBeVisible();
		});
	});

	describe('equal weight', () => {
		/** Every computed property, pseudo-elements included. */
		const look = (el: Element) =>
			Object.fromEntries(
				['', '::before', '::after'].flatMap((pseudo) => {
					const style = getComputedStyle(el, pseudo);
					return [...style].map((name) => [pseudo + name, style.getPropertyValue(name)]);
				})
			);

		const size = (el: Element) => {
			const { width, height } = el.getBoundingClientRect();
			return { width, height };
		};

		it('the buttons differ in value and label only', () => {
			render(ReportConsent);

			const attributes = (el: Element) =>
				Object.fromEntries([...el.attributes].map(({ name, value }) => [name, value]));
			const [yes, no] = buttons().map(attributes);
			expect(yes.class).toBeTruthy();
			expect({ ...yes, value: '' }).toStrictEqual({ ...no, value: '' });
			expect(buttons().map((el) => el.childElementCount)).toStrictEqual([0, 0]);
		});

		it.each(schemes)('the buttons look the same in every state: %s', async (scheme) => {
			await useScheme(scheme);
			render(ReportConsent);
			const [yes, no] = buttons();

			const rest = look(yes);
			expect(Object.keys(rest).length).toBeGreaterThan(300);
			expect(look(no)).toStrictEqual(rest);
			expect(size(no)).toStrictEqual(size(yes));

			await userEvent.hover(yes);
			expect(yes.matches(':hover')).toBe(true);
			const hovered = look(yes);
			await userEvent.hover(no);
			expect(no.matches(':hover')).toBe(true);
			expect(look(no)).toStrictEqual(hovered);
			await userEvent.unhover(no);

			await userEvent.tab();
			expect(document.activeElement).toBe(yes);
			const focused = look(yes);
			expect(focused['outline-style']).toBe('solid');
			await userEvent.tab();
			expect(document.activeElement).toBe(no);
			expect(look(no)).toStrictEqual(focused);

			const held = heldPost();
			yes.click();
			await expect.poll(disabled).toStrictEqual([true, true]);
			await settle();
			const off = look(yes);
			expect(off).not.toStrictEqual(rest);
			expect(look(no)).toStrictEqual(off);
			expect(size(no)).toStrictEqual(size(yes));
			held.resolve(saved());
			await expect.poll(disabled).toStrictEqual([false, false]);
		});
	});

	describe('until it is answered', () => {
		it('focuses nothing, and no key answers by accident', async () => {
			addPage('<h1>Page</h1>');
			render(ReportConsent);
			await settle();

			expect(document.activeElement).toBe(document.body);
			expect(document.querySelector('[autofocus]')).toBeNull();

			await userEvent.keyboard('{Enter}');
			await userEvent.keyboard(' ');
			await settle();

			expect(fetchMock).not.toHaveBeenCalled();
			expect(document.activeElement).toBe(document.body);
			expect(disabled()).toStrictEqual([false, false]);
			// Implicit submission needs a field to press Enter in.
			expect([...form().elements]).toStrictEqual(buttons());
		});

		it('asks nothing of the network, storage or console', async () => {
			const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
				vi.spyOn(console, name)
			);
			const setItem = vi.spyOn(Storage.prototype, 'setItem');
			const sendBeacon = vi.spyOn(navigator, 'sendBeacon');
			const xhr = vi.spyOn(XMLHttpRequest.prototype, 'send');
			const cookies = document.cookie;

			render(ReportConsent);
			await userEvent.hover(button('yes'));
			await userEvent.tab();
			await userEvent.tab();
			await settle();

			for (const spy of [...consoles, setItem, sendBeacon, xhr, fetchMock, refreshAll]) {
				expect(spy).not.toHaveBeenCalled();
			}
			expect(document.cookie).toBe(cookies);
		});
	});

	describe('answering', () => {
		it.each(ANSWERS)('%s is posted as it is', async (answer) => {
			render(ReportConsent);

			await page.getByRole('button', { name: CONSENT_BUTTONS[answer] }).click();

			await expect.poll(() => fetchMock.mock.calls.length).toBe(1);
			const [url, init] = fetchMock.mock.calls[0];
			expect(String(url)).toBe(`${location.origin}/settings?/reports`);
			expect(init?.method).toBe('POST');
			expect(bodies()).toStrictEqual([`answer=${answer}`]);
		});

		it('works from the keyboard', async () => {
			render(ReportConsent);

			await userEvent.tab();
			await userEvent.tab();
			await userEvent.keyboard('{Enter}');

			await expect.poll(bodies).toStrictEqual(['answer=no']);
		});

		it('is a plain form without JavaScript', () => {
			render(ReportConsent);

			expect(form().getAttribute('action')).toBe('/settings?/reports');
			expect(form().method).toBe('post');
			expect(form().target).toBe('');
			for (const answer of ANSWERS) {
				const el = button(answer);
				expect(el.type).toBe('submit');
				expect(el.form).toBe(form());
				// What the browser itself would send for this button.
				expect([...new FormData(form(), el)]).toStrictEqual([['answer', answer]]);
			}
		});

		it.each([
			['yes', 'yes'],
			['no', 'no'],
			['yes', 'no'],
			['no', 'yes']
		] as const)('%s then %s at once is one post, of the first', async (first, second) => {
			const held = heldPost();
			render(ReportConsent);

			// No wait between them: the buttons have not been disabled yet.
			button(first).click();
			button(second).click();
			await expect.poll(disabled).toStrictEqual([true, true]);
			button(second).click();
			await settle();

			expect(bodies()).toStrictEqual([`answer=${first}`]);

			held.resolve(saved());
			await expect.poll(() => refreshAll.mock.calls.length).toBe(1);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});

		it('a real double click is one post', async () => {
			const held = heldPost();
			render(ReportConsent);

			await userEvent.dblClick(button('no'));
			await settle();

			expect(bodies()).toStrictEqual(['answer=no']);
			held.resolve(saved());
		});
	});

	describe('once saved', () => {
		it('reloads the layout data, then focuses the h1', async () => {
			const main = addPage('<h1>Page</h1><input aria-label="Field" />');
			const reload = Promise.withResolvers<void>();
			const { unmount } = render(ReportConsent);
			// As the layout does it: the new data takes the card away.
			refreshAll.mockImplementation(async () => {
				await reload.promise;
				unmount();
			});
			const before = location.href;

			await page.getByRole('button', { name: CONSENT_BUTTONS.yes }).click();
			await expect.poll(() => refreshAll.mock.calls.length).toBe(1);
			await settle();

			const h1 = main.querySelector('h1');
			expect(document.activeElement).not.toBe(h1);
			expect(disabled(), 'still pending during the reload').toStrictEqual([true, true]);

			reload.resolve();

			await expect.poll(() => document.activeElement).toBe(h1);
			expect(document.querySelector('section')).toBeNull();
			expect(alerts()).toHaveLength(0);
			expect(refreshAll).toHaveBeenCalledTimes(1);
			expect(location.href).toBe(before);
			// Focusable by script, but not a new Tab stop.
			expect(h1?.tabIndex).toBe(-1);
		});

		it('keeps a tabindex the h1 already has', async () => {
			const main = addPage('<h1 tabindex="0">Page</h1>');
			render(ReportConsent);

			button('no').click();

			await expect.poll(() => document.activeElement).toBe(main.querySelector('h1'));
			expect(main.querySelector('h1')?.tabIndex).toBe(0);
		});

		it('breaks nothing on a page without an h1', async () => {
			const failed = vi.fn();
			window.addEventListener('unhandledrejection', failed);
			const { unmount } = render(ReportConsent);
			refreshAll.mockImplementation(async () => unmount());

			await page.getByRole('button', { name: CONSENT_BUTTONS.no }).click();
			await expect.poll(() => document.querySelector('section')).toBeNull();
			await settle();

			window.removeEventListener('unhandledrejection', failed);
			expect(failed).not.toHaveBeenCalled();
			expect(document.activeElement).toBe(document.body);
		});

		it('leaves focus alone if the user has moved on', async () => {
			const main = addPage('<h1>Page</h1><input aria-label="Field" />');
			const held = heldPost();
			const { unmount } = render(ReportConsent);
			refreshAll.mockImplementation(async () => unmount());

			await page.getByRole('button', { name: CONSENT_BUTTONS.yes }).click();
			const field = main.querySelector('input') as HTMLInputElement;
			await userEvent.click(field);
			held.resolve(saved());
			await expect.poll(() => document.querySelector('section')).toBeNull();
			await settle();

			expect(document.activeElement).toBe(field);
		});

		describe('onanswered', () => {
			it.each(ANSWERS)('is called once for %s, after the reload', async (answer) => {
				const main = addPage('<h1>Page</h1>');
				const unhandled = catchUnhandled();
				const reload = Promise.withResolvers<void>();
				refreshAll.mockImplementation(() => reload.promise);
				// On a 404 the reload does nothing, and only this takes the card away.
				const onanswered = vi.fn(() => void unmount());
				const { unmount } = render(ReportConsent, { onanswered });

				button(answer).click();
				await expect.poll(() => refreshAll.mock.calls.length).toBe(1);
				await settle();
				expect(onanswered).not.toHaveBeenCalled();

				reload.resolve();
				await expect.poll(() => document.activeElement).toBe(main.querySelector('h1'));
				await settle();
				expect(onanswered.mock.calls).toStrictEqual([[]]);
				expect(document.querySelector('section')).toBeNull();
				expect(unhandled).toStrictEqual([]);
			});

			it('is called once if the reload has already taken the card away', async () => {
				const main = addPage('<h1>Page</h1>');
				const unhandled = catchUnhandled();
				const consoles = (['warn', 'error'] as const).map((name) => vi.spyOn(console, name));
				const onanswered = vi.fn();
				const { unmount } = render(ReportConsent, { onanswered });
				refreshAll.mockImplementation(async () => unmount());

				button('yes').click();

				await expect.poll(() => document.activeElement).toBe(main.querySelector('h1'));
				await settle();
				expect(onanswered).toHaveBeenCalledTimes(1);
				expect(unhandled).toStrictEqual([]);
				for (const spy of consoles) expect(spy).not.toHaveBeenCalled();
			});

			it.each(ANSWERS)('is called once for %s if the reload fails', async (answer) => {
				const main = addPage('<h1>Page</h1>');
				const unhandled = catchUnhandled();
				const error = new Error('reload');
				refreshAll.mockRejectedValue(error);
				const onanswered = vi.fn(() => void unmount());
				const { unmount } = render(ReportConsent, { onanswered });

				button(answer).click();

				await expect.poll(() => document.activeElement).toBe(main.querySelector('h1'));
				await settle();
				expect(onanswered).toHaveBeenCalledTimes(1);
				expect(document.querySelector('section')).toBeNull();
				// Saved, so nothing asks for another try.
				expect(alerts()).toHaveLength(0);
				// The error itself goes on to the page's own error handling, once.
				expect(unhandled).toStrictEqual([error]);
			});

			it.each([
				['works', async () => {}, 0],
				['fails', () => Promise.reject(new Error('reload')), 1]
			] as const)('can be left out when the reload %s', async (_, reload, errors) => {
				const main = addPage('<h1>Page</h1>');
				const unhandled = catchUnhandled();
				refreshAll.mockImplementation(reload);
				render(ReportConsent);

				button('yes').click();

				await expect.poll(() => document.activeElement).toBe(main.querySelector('h1'));
				await settle();
				expect(disabled()).toStrictEqual([false, false]);
				expect(unhandled.map(String)).toStrictEqual(Array(errors).fill('Error: reload'));
			});
		});
	});

	describe('when it is not saved', () => {
		const failures: [string, () => Promise<Response>][] = [
			['a fail result', async () => refused()],
			[
				'an error result',
				async () => reply(500, { type: 'error', status: 500, error: { message: 'Internal Error' } })
			],
			[
				'a lost connection',
				async () => {
					// enhance hands a rejected fetch to the running app's error hook, and no app
					// runs here. An error marked as handled takes the same way round the hook.
					throw new HandledHttpError({ status: 500, message: 'Internal Error' });
				}
			],
			[
				'an unexpected redirect',
				async () => reply(200, { type: 'redirect', status: 303, location: '/elsewhere' })
			]
		];

		it.each(failures)('%s says so, keeps the card and allows another try', async (_, fail) => {
			addPage('<h1>Page</h1>');
			fetchMock.mockImplementationOnce(fail).mockImplementationOnce(fail);
			render(ReportConsent);
			const before = location.href;
			const texts = () => [...alerts()].map((el) => el.textContent);

			await page.getByRole('button', { name: CONSENT_BUTTONS.no }).click();

			await expect.poll(texts).toStrictEqual([REPORT_SETTINGS.saveFailed]);
			await expect.element(page.getByRole('region', { name: CONSENT_QUESTION })).toBeVisible();
			expect(disabled()).toStrictEqual([false, false]);
			expect(refreshAll).not.toHaveBeenCalled();
			expect(location.href).toBe(before);

			await page.getByRole('button', { name: CONSENT_BUTTONS.yes }).click();
			await expect.poll(bodies).toStrictEqual(['answer=no', 'answer=yes']);
			await expect.poll(texts).toStrictEqual([REPORT_SETTINGS.saveFailed]);

			await page.getByRole('button', { name: CONSENT_BUTTONS.no }).click();
			await expect.poll(() => refreshAll.mock.calls.length).toBe(1);
			expect(alerts()).toHaveLength(0);
		});

		it.each(failures)('%s does not call onanswered', async (_, fail) => {
			const unhandled = catchUnhandled();
			fetchMock.mockImplementationOnce(fail);
			const onanswered = vi.fn();
			render(ReportConsent, { onanswered });

			button('no').click();
			await expect.poll(() => alerts().length).toBe(1);
			await settle();
			expect(onanswered).not.toHaveBeenCalled();
			expect(unhandled).toStrictEqual([]);

			// The same card still calls it, once the answer is saved.
			button('no').click();
			await expect.poll(() => onanswered.mock.calls.length).toBe(1);
		});

		it('announces a second failure: the alert goes, and a new one comes', async () => {
			fetchMock.mockImplementationOnce(async () => refused());
			render(ReportConsent);
			button('yes').click();
			await expect.poll(() => alerts().length).toBe(1);
			const first = alerts()[0];

			const held = heldPost();
			button('yes').click();
			await expect.poll(() => alerts().length).toBe(0);

			held.resolve(refused());
			await expect.poll(() => alerts().length).toBe(1);
			expect(alerts()[0]).not.toBe(first);
		});

		it.each(ANSWERS)('gives focus back to the button pressed: %s', async (answer) => {
			const held = heldPost();
			render(ReportConsent);

			button(answer).focus();
			await userEvent.keyboard('{Enter}');
			await expect.poll(disabled).toStrictEqual([true, true]);
			await settle();
			held.resolve(refused());

			await expect.poll(() => alerts().length).toBe(1);
			await expect.poll(() => document.activeElement).toBe(button(answer));
		});

		it('leaves focus alone if the user has moved on', async () => {
			const main = addPage('<input aria-label="Field" />');
			const held = heldPost();
			render(ReportConsent);

			await page.getByRole('button', { name: CONSENT_BUTTONS.yes }).click();
			const field = main.querySelector('input') as HTMLInputElement;
			await userEvent.click(field);
			held.resolve(refused());
			await expect.poll(() => alerts().length).toBe(1);
			await settle();

			expect(document.activeElement).toBe(field);
		});

		it('moves neither button when the alert appears', async () => {
			fetchMock.mockImplementationOnce(async () => refused());
			render(ReportConsent);
			const at = () => buttons().map((el) => el.getBoundingClientRect().toJSON() as object);
			const before = at();

			button('yes').click();
			await expect.poll(() => alerts().length).toBe(1);

			expect(at()).toStrictEqual(before);
		});
	});

	describe('contrast', () => {
		/** The first opaque background at or above an element. */
		function ground(el: Element | null): string {
			for (let at = el; at; at = at.parentElement) {
				const { backgroundColor } = getComputedStyle(at);
				if (parseColour(backgroundColor).kind === 'opaque') return backgroundColor;
			}
			throw new Error('no opaque background');
		}

		function expectReadable(els: Iterable<Element>) {
			for (const el of els) {
				const { color } = getComputedStyle(el);
				expect(
					contrastRatio(color, ground(el)),
					`${color} on ${ground(el)}: ${el.textContent}`
				).toBeGreaterThanOrEqual(TEXT_MIN);
			}
		}

		function expectBounded(el: Element) {
			const style = getComputedStyle(el);
			for (const side of ['top', 'right', 'bottom', 'left']) {
				expect(parseFloat(style.getPropertyValue(`border-${side}-width`))).toBeGreaterThan(0);
				expect(
					contrastRatio(style.getPropertyValue(`border-${side}-color`), ground(el.parentElement)),
					`${side} border of ${el.className}`
				).toBeGreaterThanOrEqual(NON_TEXT_MIN);
			}
		}

		it.each(schemes)('text, borders and focus ring: %s', async (scheme) => {
			await useScheme(scheme);
			fetchMock.mockImplementationOnce(async () => refused());
			render(ReportConsent);
			const texts = () => [...card().querySelectorAll('p, button')];

			button('yes').click();
			await expect.poll(() => alerts().length).toBe(1);
			await expect.poll(disabled).toStrictEqual([false, false]);
			expect(texts()).toHaveLength(5);
			expectReadable(texts());
			buttons().forEach(expectBounded);
			expectBounded(form().parentElement as HTMLElement);

			(document.activeElement as HTMLElement).blur();
			for (const el of buttons()) {
				await userEvent.tab();
				// Tab carries on from wherever the last focus was.
				if (document.activeElement !== el) el.focus();
				const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(el);
				expect(outlineStyle).toBe('solid');
				expect(parseFloat(outlineWidth)).toBeGreaterThanOrEqual(2);
				expect(contrastRatio(outlineColor, ground(el.parentElement))).toBeGreaterThanOrEqual(
					NON_TEXT_MIN
				);
			}

			const held = heldPost();
			button('no').click();
			await expect.poll(disabled).toStrictEqual([true, true]);
			expectReadable(texts());
			buttons().forEach(expectBounded);
			held.resolve(saved());
		});
	});

	describe('layout', () => {
		it.each([
			[320, '100%'],
			[320, '200%'],
			[1024, '100%'],
			[1024, '200%']
		])('fits %ipx at %s text', async (width, fontSize) => {
			await page.viewport(width, 800);
			document.documentElement.style.fontSize = fontSize;
			fetchMock.mockImplementationOnce(async () => refused());
			render(ReportConsent);
			button('yes').click();
			await expect.poll(() => alerts().length).toBe(1);

			expect(innerWidth).toBe(width);
			const root = document.documentElement;
			expect(root.scrollWidth).toBeLessThanOrEqual(root.clientWidth);
			for (const el of card().querySelectorAll<HTMLElement>('*')) {
				const { left, right } = el.getBoundingClientRect();
				expect(left).toBeGreaterThanOrEqual(0);
				expect(right).toBeLessThanOrEqual(width);
				expect(el.scrollWidth, `${el.tagName} clips`).toBeLessThanOrEqual(el.clientWidth + 1);
			}

			const [yes, no] = buttons().map((el) => el.getBoundingClientRect());
			expect(yes.width).toBeGreaterThanOrEqual(24);
			expect(yes.height).toBeGreaterThanOrEqual(24);
			expect([no.width, no.height]).toStrictEqual([yes.width, yes.height]);
			// A label may wrap between words, but no word is broken to fit.
			for (const { firstChild } of buttons()) {
				const label = firstChild as Text;
				for (const word of label.data.matchAll(/\S+/g)) {
					const range = document.createRange();
					range.setStart(label, word.index);
					range.setEnd(label, word.index + word[0].length);
					expect(range.getClientRects(), word[0]).toHaveLength(1);
				}
			}
		});
	});
});
