import { page } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import '../styles/tokens.css';
import '../styles/base.css';
import CaptchaNotice from './CaptchaNotice.svelte';

// Kit's app is not started in a component spec, so its reload is replaced.
const { refreshAll } = vi.hoisted(() => ({ refreshAll: vi.fn<() => Promise<void>>() }));
vi.mock('$app/navigation', () => ({
	refreshAll,
	// Kit's own root component imports it. Nothing here calls it.
	afterNavigate: vi.fn()
}));

const focusWindow = () => window.dispatchEvent(new Event('focus'));

beforeEach(() => {
	refreshAll.mockReset().mockResolvedValue();
	vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(() => {
	vi.useRealTimers();
	document.body.replaceChildren();
});

describe('CaptchaNotice', () => {
	it('says what is wanted, with a button that posts to ?/solve', async () => {
		render(CaptchaNotice);
		const region = page.getByRole('region', { name: 'Amazon needs you to solve a captcha' });
		await expect.element(region).toBeVisible();
		await expect.element(page.getByRole('button', { name: 'Solve captcha' })).toBeVisible();
		const form = document.querySelector('form') as HTMLFormElement;
		expect(form.method).toBe('post');
		expect(form.getAttribute('action')).toBe('?/solve');
		expect(form.querySelector('input')).toBeNull();
		expect(document.querySelector('[role="alert"]')).toBeNull();
	});

	it('says why no window opened', async () => {
		render(CaptchaNotice, { message: 'It did not open.' });
		await expect.element(page.getByRole('alert')).toHaveTextContent('It did not open.');
	});

	it('reloads the page data when the window gets the focus back', async () => {
		render(CaptchaNotice);
		expect(refreshAll).not.toHaveBeenCalled();
		focusWindow();
		expect(refreshAll).toHaveBeenCalledTimes(1);
	});

	it('reloads every 15 seconds', async () => {
		render(CaptchaNotice);
		await vi.advanceTimersByTimeAsync(14_999);
		expect(refreshAll).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(refreshAll).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(15_000);
		expect(refreshAll).toHaveBeenCalledTimes(2);
	});

	it('starts no reload while one runs, and goes on after one that failed', async () => {
		const held = Promise.withResolvers<void>();
		refreshAll.mockReturnValueOnce(held.promise);
		render(CaptchaNotice);
		focusWindow();
		focusWindow();
		await vi.advanceTimersByTimeAsync(15_000);
		expect(refreshAll).toHaveBeenCalledTimes(1);

		held.reject(new Error('the server is gone'));
		await vi.advanceTimersByTimeAsync(15_000);
		expect(refreshAll).toHaveBeenCalledTimes(2);
	});

	it('stops with the component', async () => {
		const { unmount } = await render(CaptchaNotice);
		await unmount();
		focusWindow();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(refreshAll).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});
});
