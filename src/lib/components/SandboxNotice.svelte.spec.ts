import { page } from 'vitest/browser';
import { afterEach, describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-svelte';
import '../styles/tokens.css';
import '../styles/base.css';
import SandboxNotice from './SandboxNotice.svelte';

afterEach(() => document.body.replaceChildren());

describe('SandboxNotice', () => {
	it('says what is limited, as a region named by its title', async () => {
		render(SandboxNotice);
		const region = page.getByRole('region', { name: 'Some checks are limited on this computer' });
		await expect.element(region).toBeVisible();
		await expect
			.element(region)
			.toHaveTextContent(
				"Price Check can't switch on its security sandbox here, so it doesn't open Amazon pages in a browser. Simple price checks still run, but if Amazon blocks one or shows a captcha, the app can't get past it. Product pictures are left out too."
			);
	});

	it("links to the README's Linux steps, outside the app", async () => {
		render(SandboxNotice);
		const link = page.getByRole('link', { name: 'How to fix this' });
		await expect.element(link).toBeVisible();
		await expect
			.element(link)
			.toHaveAttribute('href', 'https://github.com/Rivil/price-check#linux');
		await expect.element(link).toHaveAttribute('target', '_blank');
		await expect.element(link).toHaveAttribute('rel', 'external noreferrer noopener');
	});
});
