<!--
	Asks whether the app may send error reports. The choice has to be free, so the two
	answers differ in value and label only: one class, one size, and nothing that takes
	focus or marks one of them. It has no close button, because only an answer closes it.
	The wording is locked and comes from report-copy.ts.
-->
<script lang="ts">
	import { tick } from 'svelte';
	import { enhance, type SubmitFunction } from '$app/forms';
	import { refreshAll } from '$app/navigation';
	import {
		CONSENT_BODY,
		CONSENT_BUTTONS,
		CONSENT_QUESTION,
		REPORT_SETTINGS
	} from '../report-copy.ts';

	const ANSWERS = ['yes', 'no'] as const;

	type Props = {
		/**
		 * An answer was saved, whether or not the reload after it worked. On an address without
		 * a route (a 404) refreshAll() does nothing, so only this can take the card away there.
		 */
		onanswered?: () => void;
	};
	let { onanswered }: Props = $props();

	const questionId = $props.id();

	let pending = $state(false);
	let failed = $state(false);

	/** Whether focus is still where the answer left it: on a button, or lost with it. */
	function focusIsOurs(form: HTMLFormElement) {
		const at = document.activeElement;
		return at === null || at === document.body || form.contains(at);
	}

	function focusHeading() {
		const heading = document.querySelector('h1');
		// A heading takes focus from a script only if it has a tabindex.
		if (heading && !heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
		heading?.focus();
	}

	function moveFocus(form: HTMLFormElement, saved: boolean, submitter: HTMLElement | null) {
		if (!focusIsOurs(form)) return;
		if (saved) focusHeading();
		// Disabling the button took its focus away.
		else submitter?.focus();
	}

	// enhance has read the answer by the time this runs, so disabling the buttons can't
	// drop the pressed one from the post.
	const send: SubmitFunction = ({ cancel, submitter }) => {
		// A second click can come before the buttons are disabled on screen.
		if (pending) {
			cancel();
			return;
		}
		pending = true;
		// Taken away here, so that a second failure adds a new alert and is announced.
		failed = false;

		// Not enhance's own update(): that would go to the Settings page, where the form posts.
		return async ({ result, formElement }) => {
			const saved = result.type === 'success';
			// Read now: nothing should be read from the card once the reload has taken it away.
			const answered = onanswered;
			try {
				// The layout's new data takes this card away.
				if (saved) await refreshAll();
				else failed = true;
			} finally {
				// Not caught: an error from the reload goes on to the page's error handling, like
				// any other. The answer is saved all the same.
				pending = false;
				if (saved) answered?.();
				await tick();
				moveFocus(formElement, saved, submitter);
			}
		};
	};
</script>

<section class="report-consent" aria-labelledby={questionId}>
	<div class="card">
		<!-- Not a heading: the card sits above the page's one h1. -->
		<p class="question" id={questionId}>{CONSENT_QUESTION}</p>
		<p>{CONSENT_BODY}</p>
		<form method="post" action="/settings?/reports" use:enhance={send}>
			<div class="choices">
				{#each ANSWERS as answer (answer)}
					<button class="choice" name="answer" value={answer} disabled={pending}>
						{CONSENT_BUTTONS[answer]}
					</button>
				{/each}
			</div>
			<!-- Below the buttons, so they stay put under the pointer when it appears. -->
			{#if failed}
				<p role="alert">{REPORT_SETTINGS.saveFailed}</p>
			{/if}
		</form>
	</div>
</section>

<style>
	/* The same column as the header and main. */
	.report-consent {
		max-width: 44rem;
		margin-inline: auto;
		padding: var(--space-5) var(--space-4) 0;
	}

	.card {
		background: var(--surface);
		border: var(--border-width) solid var(--border);
		border-radius: var(--radius);
		padding: var(--space-3) var(--space-4);
	}

	.question {
		font-weight: 600;
	}

	/* Equal columns, so the longer label does not make a bigger button. They stack when
	   the two don't fit, such as with large text in a narrow window. */
	.choices {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr));
		gap: var(--space-2);
		max-width: 24rem;
	}

	.choice:disabled {
		background: var(--surface);
		color: var(--text-muted);
		border-color: var(--border);
		cursor: default;
	}
</style>
