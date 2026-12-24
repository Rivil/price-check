<!--
	Says that Amazon waits for the user to solve a captcha, with the button that opens its
	window. The page shows it only while one waits. The captcha is solved in another window,
	so while it is on screen it reloads the page's data, when this window gets the focus back
	and every 15 seconds: the reload after the captcha is solved takes it away.
-->
<script lang="ts">
	import { enhance } from '$app/forms';
	import { refreshAll } from '$app/navigation';

	const REFRESH_MS = 15_000;

	type Props = {
		/** Why the last press opened no window. */
		message?: string;
	};
	let { message }: Props = $props();

	const titleId = $props.id();

	$effect(() => {
		let busy = false;
		async function refresh() {
			if (busy) return;
			busy = true;
			try {
				await refreshAll();
			} catch {
				// The page stays as it is; the next reload tries again.
			} finally {
				busy = false;
			}
		}
		const timer = setInterval(refresh, REFRESH_MS);
		window.addEventListener('focus', refresh);
		return () => {
			clearInterval(timer);
			window.removeEventListener('focus', refresh);
		};
	});
</script>

<section class="captcha-notice" aria-labelledby={titleId}>
	<p class="title" id={titleId}>Amazon needs you to solve a captcha</p>
	<p>Price checks are paused until you do.</p>
	<form method="post" action="?/solve" use:enhance>
		<button>Solve captcha</button>
		{#if message}
			<p role="alert">{message}</p>
		{/if}
	</form>
</section>

<style>
	.captcha-notice {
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
