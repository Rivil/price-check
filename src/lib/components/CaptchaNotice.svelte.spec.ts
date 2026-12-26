import { page } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import '../styles/tokens.css';
import '../styles/base.css';
import CaptchaNotice from './CaptchaNotice.svelte';

// Kit's app is not started in a component spec, so its reload is replaced. The form's
// enhance is the real one: only fetch, underneath it, is.
const { refreshAll } = vi.hoisted(() => ({ refreshAll: vi.fn<() => Promise<void>>() }));
vi.mock('$app/navigation', () => ({
	refreshAll,
	// Kit's own root component imports it. Nothing here calls it.
	afterNavigate: vi.fn()
}));

/**
 * Whether the page had handled each submit itself. One it did not would load a new page over
 * the test runner, so it is recorded and then stopped here.
 */
function watchSubmits() {
	const handled: boolean[] = [];
	const watch = (event: SubmitEvent) => {
		handled.push(event.defaultPrevented);
		event.preventDefault();
	};
	window.addEventListener('submit', watch);
	onTestFinished(() => window.removeEventListener('submit', watch));
	return handled;
}

const focusWindow = () => window.dispatchEvent(new Event('focus'));

beforeEach(() => {
	refreshAll.mockReset().mockResolvedValue();
	vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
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

	it('posts Solve captcha inside the page, which keeps what was typed', async () => {
		// Never answered: what enhance does with a reply needs Kit's app.
		const fetchMock = vi.fn<typeof fetch>(() => new Promise(() => {}));
		vi.stubGlobal('fetch', fetchMock);
		const typed = document.createElement('input');
		typed.setAttribute('aria-label', 'Product link');
		document.body.append(typed);
		const handled = watchSubmits();
		render(CaptchaNotice);
		await page.getByRole('textbox', { name: 'Product link' }).fill('half a link');

		await page.getByRole('button', { name: 'Solve captcha' }).click();

		await expect.poll(() => handled).toStrictEqual([true]);
		await expect.poll(() => fetchMock.mock.calls.length).toBe(1);
		const [url, init] = fetchMock.mock.calls[0];
		expect(new URL(String(url)).search).toBe('?/solve');
		expect(init?.method).toBe('POST');
		expect(typed.isConnected).toBe(true);
		expect(typed.value).toBe('half a link');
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
