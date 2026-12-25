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

type Props = ComponentProps<typeof Page>;
const props = (captchaWaiting: boolean, form: unknown = null) =>
	({ data: { captchaWaiting, watches: [] }, form, params: {} }) as unknown as Props;

const solve = () => page.getByRole('button', { name: 'Solve captcha' });

/** What the add form does with an answer of this type; `update` shows it on the page. */
async function answerAdd(type: 'failure' | 'success', update: () => Promise<void>) {
	type Answer = (opts: { result: { type: string }; update: () => Promise<void> }) => Promise<void>;
	const submit = submits.get('?/add') as () => Answer;
	await submit()({ result: { type }, update });
}

beforeEach(() => {
	refreshAll.mockReset().mockResolvedValue();
	submits.clear();
});
afterEach(() => document.body.replaceChildren());

describe('watchlist', () => {
	it('shows the Solve captcha button only while a captcha waits', async () => {
		const screen = render(Page, props(true));
		await expect.element(solve()).toBeVisible();
		await screen.rerender({ data: { captchaWaiting: false, watches: [] } } as unknown as Props);
		await expect.element(solve()).not.toBeInTheDocument();
	});

	it('says that checks are limited only with the sandbox off, with a link to the steps', async () => {
		const data = (sandboxOff: boolean) => ({ captchaWaiting: false, sandboxOff, watches: [] });
		const notice = page.getByRole('region', { name: 'Some checks are limited on this computer' });
		const screen = render(Page, { ...props(false), data: data(true) } as unknown as Props);
		await expect.element(notice).toBeVisible();
		await expect
			.element(notice.getByRole('link', { name: 'How to fix this' }))
			.toHaveAttribute('href', 'https://github.com/Rivil/price-check#linux');
		await expect.element(solve()).not.toBeInTheDocument();
		await screen.rerender({ data: data(false) } as unknown as Props);
		await expect.element(notice).not.toBeInTheDocument();
	});

	it('says why the captcha window did not open', async () => {
		render(Page, props(true, { solveMessage: 'It did not open.' }));
		await expect.element(page.getByRole('alert')).toHaveTextContent('It did not open.');
	});

	it('an add refused because of a new captcha brings up the reason and the button', async () => {
		const screen = render(Page, props(false));
		await expect.element(solve()).not.toBeInTheDocument();
		refreshAll.mockImplementation(async () => {
			await screen.rerender({ data: { captchaWaiting: true, watches: [] } } as unknown as Props);
		});
		await answerAdd('failure', async () => {
			await screen.rerender({ form: { message: 'Paste the full link' } } as unknown as Props);
		});
		await expect.element(solve()).toBeVisible();
		await expect.element(page.getByRole('alert')).toHaveTextContent('Paste the full link');
	});

	it('shows why an add was refused even when the reload fails', async () => {
		render(Page, props(false));
		refreshAll.mockRejectedValue(new Error('the server is gone'));
		const update = vi.fn(async () => {});
		await expect(answerAdd('failure', update)).rejects.toThrow('the server is gone');
		expect(update).toHaveBeenCalledTimes(1);
	});

	it('leaves the reload after an add that worked to Kit', async () => {
		render(Page, props(false));
		const update = vi.fn(async () => {});
		await answerAdd('success', update);
		expect(refreshAll).not.toHaveBeenCalled();
		expect(update).toHaveBeenCalledTimes(1);
	});

	it.each([
		['held add', 'It will be checked once the captcha is solved.'],
		['queued add', 'It will be checked when its turn comes.']
	])('%s: says the product is saved and checked later', async (_, later) => {
		const saved = `Saved a kettle. ${later}`;
		render(Page, props(false, { saved }));
		await expect.element(page.getByRole('status')).toHaveTextContent(saved);
	});
});
