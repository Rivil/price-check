<!--
	Says that the app opens no Amazon pages and shows no product pictures in this launch,
	because Chromium's sandbox is off, and links to the README's Linux steps. The page shows
	it only then. The link opens in the default browser: the app window hands every outside
	link over (window.ts).
-->
<script lang="ts">
	const HELP_URL = 'https://github.com/Rivil/price-check#linux';

	const titleId = $props.id();
</script>

<section class="sandbox-notice" aria-labelledby={titleId}>
	<p class="title" id={titleId}>Some checks are limited on this computer</p>
	<p>
		Price Check can't switch on its security sandbox here, so it doesn't open Amazon pages in a
		browser. Simple price checks still run, but if Amazon blocks one or shows a captcha, the app
		can't get past it. Product pictures are left out too.
	</p>
	<p><a href={HELP_URL} rel="external noreferrer noopener" target="_blank">How to fix this</a></p>
</section>

<style>
	.sandbox-notice {
		background: var(--surface);
		border: var(--border-width) solid var(--border);
		border-radius: var(--radius);
		padding: var(--space-3) var(--space-4);
		margin-block: var(--space-4);
	}

	.title {
		font-weight: 600;
	}
</style>
