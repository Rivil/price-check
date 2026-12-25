import type { ComponentProps } from 'svelte';
import { page } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import Page from './+page.svelte';

// Kit's app is not started in a component spec: its reload is replaced, and enhance only
// keeps what each form does with an answer, so that a test can give it one.
const { refreshAll, submits } = vi.hoisted(() => ({
	refreshAll: vi.fn<() => Promise<void>>(),
	submits: new Map<string | null, unknown>()
}));
vi.mock('$app/navigation', () => ({ refreshAll }));
vi.mock('$app/forms', () => ({
	enhance: (form: HTMLFormElement, submit: unknown) =>
		void submits.set(form.getAttribute('action'), submit)
}));

const CAPTCHA_MESSAGE = 'Amazon is waiting for you to solve a captcha';
const HELD = { checkMessage: CAPTCHA_MESSAGE, held: true };

type Props = ComponentProps<typeof Page>;
type Failure = { reason: string; label: string; message: string } | null;
const data = (captchaWaiting: boolean, failure: Failure = null) => ({
	captchaWaiting,
	watch: {
		id: 'w1',
		label: 'Kettle',
		canonicalUrl: 'https://www.amazon.co.uk/dp/B0KETTLE01',
		imageUrl: null,
		price: '£25.00',
		target: null,
		checkedAt: '1 Nov 2026, 12:00',
		failure,
		atOrBelowTarget: false
	},
	timeline: [],
	stats: null,
	chart: null,
	now: 0
});
const props = (loaded: ReturnType<typeof data>, form: unknown = null) =>
	({ data: loaded, form, params: { id: 'w1' } }) as unknown as Props;

const solve = () => page.getByRole('button', { name: 'Solve captcha' });

/** What Check now does with an answer of this type; `update` shows it on the page. */
async function answerCheckNow(type: 'failure' | 'success', update: () => Promise<void>) {
	type Answer = (opts: { result: { type: string }; update: () => Promise<void> }) => Promise<void>;
	const submit = submits.get('?/check') as () => Answer;
	await submit()({ result: { type }, update });
}

beforeEach(() => {
	refreshAll.mockReset().mockResolvedValue();
	submits.clear();
});
afterEach(() => document.body.replaceChildren());

describe('watch page', () => {
	it('Check now while waiting: a held press brings up the message and the button', async () => {
		// The captcha began after this page was loaded.
		const screen = render(Page, props(data(false)));
		await expect.element(solve()).not.toBeInTheDocument();
		refreshAll.mockImplementation(async () => {
			await screen.rerender({ data: data(true) } as unknown as Props);
		});
		await answerCheckNow('failure', async () => {
			await screen.rerender({ form: HELD } as unknown as Props);
		});
		await expect.element(solve()).toBeVisible();
		await expect.element(page.getByRole('alert')).toHaveTextContent(CAPTCHA_MESSAGE);

		// Solved: neither the button nor the message is true any more.
		await screen.rerender({ data: data(false) } as unknown as Props);
		await expect.element(solve()).not.toBeInTheDocument();
		await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
	});

	it('shows the answer to a refused press even when the reload fails', async () => {
		render(Page, props(data(false)));
		refreshAll.mockRejectedValue(new Error('the server is gone'));
		const update = vi.fn(async () => {});
		await expect(answerCheckNow('failure', update)).rejects.toThrow('the server is gone');
		expect(update).toHaveBeenCalledTimes(1);
	});

	it('leaves the reload after a check that ran to Kit', async () => {
		render(Page, props(data(false)));
		const update = vi.fn(async () => {});
		await answerCheckNow('success', update);
		expect(refreshAll).not.toHaveBeenCalled();
		expect(update).toHaveBeenCalledTimes(1);
	});

	it('keeps the cooldown message, which no captcha is behind', async () => {
		render(Page, props(data(false), { checkMessage: 'Try again later', held: false }));
		await expect.element(page.getByRole('alert')).toHaveTextContent('Try again later');
	});

	it('says that checks are limited only with the sandbox off, with a link to the steps', async () => {
		const notice = page.getByRole('region', { name: 'Some checks are limited on this computer' });
		const limited = { ...data(false), sandboxOff: true };
		const screen = render(Page, props(limited));
		await expect.element(notice).toBeVisible();
		await expect
			.element(notice.getByRole('link', { name: 'How to fix this' }))
			.toHaveAttribute('href', 'https://github.com/Rivil/price-check#linux');
		await expect.element(solve()).not.toBeInTheDocument();
		await screen.rerender({ data: { ...data(false), sandboxOff: false } } as unknown as Props);
		await expect.element(notice).not.toBeInTheDocument();
	});

	it('says why the captcha window did not open', async () => {
		render(Page, props(data(true), { solveMessage: 'It did not open.' }));
		await expect.element(page.getByRole('alert')).toHaveTextContent('It did not open.');
	});

	it('a watch whose captcha is solved does not read as failed', async () => {
		const label = 'Waiting for its next check';
		render(Page, props(data(false, { reason: 'waiting', label, message: '' })));
		await expect.element(page.getByText(label)).toBeVisible();
		await expect.element(page.getByText('Last check failed')).not.toBeInTheDocument();
		expect(document.querySelector('.failure')).toBeNull();
	});

	it('any other failure still does', async () => {
		const failure = { reason: 'fetch_failed', label: "Couldn't reach Amazon", message: 'timeout' };
		render(Page, props(data(false, failure)));
		await expect.element(page.getByText('Last check failed')).toBeVisible();
		await expect.element(page.getByText("Couldn't reach Amazon — timeout")).toBeVisible();
	});
});
