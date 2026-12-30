import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CONSENT_BODY, CONSENT_BUTTONS, CONSENT_QUESTION, REPORT_SETTINGS } from './report-copy.ts';

// Locked decision consent_wording (07-error-reporting), third version. It is a promise
// about what is sent, so a change to either starts with that decision, not here.
const LOCKED = {
	question: 'Send error reports?',
	body:
		'If something goes wrong, Price Check can send a report to its developer. ' +
		"It includes what went wrong and where in the app's code, the app version, and your " +
		'operating system and processor type. For a failed check, it also includes the shop and ' +
		"the product ID, which shows what you're tracking. It never includes your alert settings, " +
		"passwords or page contents. Your IP address isn't stored with the report, but the " +
		"server's web logs and their backups can keep it for several months. You can change " +
		'this in Settings.',
	buttons: { yes: 'Send reports', no: "Don't send" }
};

const SPEC = fileURLToPath(
	new URL('../../.dross/phases/07-error-reporting/spec.toml', import.meta.url)
);

/** The decision's choice: a one-line TOML basic string, which is also a JSON string. */
function lockedChoice(toml: string): string {
	const match = /^[ \t]*key\s*=\s*"consent_wording"\n[ \t]*choice\s*=\s*(".*")$/m.exec(
		toml.replaceAll('\r\n', '\n')
	);
	if (!match) throw new Error('consent_wording not found in spec.toml');
	return JSON.parse(match[1]) as string;
}

describe('report copy', () => {
	it('locked wording', () => {
		expect(CONSENT_QUESTION).toBe(LOCKED.question);
		expect(CONSENT_BODY).toBe(LOCKED.body);
		expect(CONSENT_BUTTONS).toStrictEqual(LOCKED.buttons);
	});

	// Skipped where .dross is not part of the tree, such as a mutation-test sandbox.
	it.skipIf(!existsSync(SPEC))('matches the spec', () => {
		expect(
			`${CONSENT_QUESTION} ${CONSENT_BODY} ` +
				`Buttons: ${CONSENT_BUTTONS.yes} / ${CONSENT_BUTTONS.no}.`
		).toBe(lockedChoice(readFileSync(SPEC, 'utf8')));
	});

	it.each(["where in the app's code", 'processor type', 'the shop and the product ID'])(
		'second version: names %s',
		(part) => {
			expect(CONSENT_BODY).toContain(part);
		}
	);

	it('the settings texts', () => {
		expect(REPORT_SETTINGS).toStrictEqual({
			unavailable: "Error reports aren't available in this build.",
			unset: "You haven't answered yet.",
			yes: 'Reports are on.',
			no: 'Reports are off.',
			saveFailed: "Your answer couldn't be saved. Please try again.",
			diagnostics:
				"The file lists recent errors and their times: what went wrong and where in the app's " +
				'code, the app version, and your operating system and processor type. For a failed ' +
				'check, it also includes the shop and the product ID, which shows what ' +
				"you're tracking. Saving it sends nothing."
		});
	});
});
