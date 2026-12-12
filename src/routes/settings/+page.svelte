<!--
	The answer about error reports, and the diagnostics file. What the page says about the
	answer comes from load alone: it can also change on the consent card above the page, or
	be overtaken by another one, and neither gives this page a form result.
-->
<script lang="ts">
	import { untrack } from 'svelte';
	import { enhance, type SubmitFunction } from '$app/forms';
	import { refreshAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import {
		CONSENT_BODY,
		CONSENT_BUTTONS,
		CONSENT_QUESTION,
		REPORT_SETTINGS
	} from '#lib/report-copy.ts';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();

	const ANSWERS = ['yes', 'no'] as const;

	const stateText = $derived(
		data.available ? REPORT_SETTINGS[data.answer] : REPORT_SETTINGS.unavailable
	);

	// The last answer that was not saved, with the state it left. Once the state is another,
	// such as after an answer on the card, the message is out of date. The form prop is only
	// for a post without JavaScript, so it can't change while the page is open.
	let failure = $state(
		untrack(() => (form && 'message' in form ? { text: form.message, answer: data.answer } : null))
	);
	let pending = $state(false);
	/** Counts the saves that left the state as it was: they are said again. */
	let repeats = $state(0);

	const send: SubmitFunction = ({ cancel }) => {
		// The buttons aren't disabled while an answer is on its way: that would take the focus
		// off the pressed one.
		if (pending) {
			cancel();
			return;
		}
		pending = true;
		// Taken away here, so that a second failure adds a new alert and is announced.
		failure = null;
		const before = data.answer;

		// Not enhance's own update(), which moves the focus to the top of the page.
		return async ({ result }) => {
			const saved = result.type === 'success';
			try {
				// After a refusal too: a "no" that could not be stored still counts. An error or a
				// lost connection reloads nothing, since a failing load would replace the page.
				if (saved || result.type === 'failure') await refreshAll();
			} finally {
				if (!saved) failure = { text: REPORT_SETTINGS.saveFailed, answer: data.answer };
				else if (data.answer === before) repeats += 1;
				pending = false;
			}
		};
	};
</script>

<svelte:head>
	<title>Settings · Amazon price check</title>
</svelte:head>

<main>
	<h1>Settings</h1>

	<section aria-labelledby="reports-heading">
		<h2 id="reports-heading">Error reports</h2>

		<!-- Always here, so that a change is announced. -->
		<p class="state" role="status">
			{#key repeats}<span>{stateText}</span>{/key}
		</p>

		<!-- Until it is answered, the card above the page asks, with the same two buttons. -->
		{#if data.available && data.answer !== 'unset'}
			<p>{CONSENT_BODY}</p>
			<form method="post" action="?/reports" use:enhance={send}>
				<div role="group" aria-labelledby="reports-question">
					<p id="reports-question">{CONSENT_QUESTION}</p>
					<!-- As on the card, the two differ in value and label only. Which one is chosen
					     is said by the line above and aria-pressed. Pressing it saves it again. -->
					<div class="choices">
						{#each ANSWERS as answer (answer)}
							<button
								class="choice"
								name="answer"
								value={answer}
								aria-pressed={data.answer === answer}
								aria-disabled={pending}
							>
								{CONSENT_BUTTONS[answer]}
							</button>
						{/each}
					</div>
				</div>
			</form>
		{/if}

		<!-- Also while unanswered: without JavaScript, a failed answer on the card lands here. -->
		{#if data.available && failure?.answer === data.answer}
			<p role="alert">{failure.text}</p>
		{/if}
	</section>

	{#if data.diagnostics}
		<section aria-labelledby="diagnostics-heading">
			<h2 id="diagnostics-heading">Diagnostics</h2>
			<p>{REPORT_SETTINGS.diagnostics}</p>
			<!-- With `download`, Kit leaves the click to the browser instead of navigating. No
			     target: the app's window would open the file as a page (window.ts). -->
			<p>
				<a class="download" href={resolve('/reports/diagnostics')} download>
					Save diagnostics to a file
				</a>
			</p>
		</section>
	{/if}
</main>

<style>
	.state {
		font-weight: 600;
	}

	/* As on the consent card: equal columns, which stack when the two don't fit. */
	.choices {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr));
		gap: var(--space-2);
		max-width: 24rem;
	}

	.choice[aria-disabled='true'] {
		background: var(--surface);
		color: var(--text-muted);
		border-color: var(--border);
		cursor: default;
	}

	/* A target of at least 24 px. */
	.download {
		display: inline-block;
		padding-block: var(--space-1);
	}
</style>
