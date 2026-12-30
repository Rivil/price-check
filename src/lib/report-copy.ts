// What the app says about error reports. CONSENT_QUESTION, CONSENT_BODY and
// CONSENT_BUTTONS are the locked decision consent_wording (07-error-reporting), word for
// word: the body is a promise about what is sent, so whatever changes a report's contents
// has to change that decision first. report-copy.spec compares the two.
//
// Client-safe: no server imports.

export const CONSENT_QUESTION = 'Send error reports?';

export const CONSENT_BODY =
	'If something goes wrong, Price Check can send a report to its developer. It includes' +
	" what went wrong and where in the app's code, the app version, and your operating " +
	'system and processor type. For a failed check, it also includes the shop and the ' +
	"product ID, which shows what you're tracking. It never includes your alert settings," +
	" passwords or page contents. Your IP address isn't stored with the report, but the " +
	"server's web logs and their backups can keep it for several months. You can change " +
	'this in Settings.';

export const CONSENT_BUTTONS = { yes: 'Send reports', no: "Don't send" };

/**
 * The Settings page's line for each state, for an answer that was not saved, and for what
 * the diagnostics file holds.
 */
export const REPORT_SETTINGS = {
	unavailable: "Error reports aren't available in this build.",
	unset: "You haven't answered yet.",
	yes: 'Reports are on.',
	no: 'Reports are off.',
	saveFailed: "Your answer couldn't be saved. Please try again.",
	diagnostics:
		'The file lists recent errors and their times: what went wrong and where in the ' +
		"app's code, the app version, and your operating system and processor type. For a " +
		'failed check, it also includes the shop and the product ID, which shows what ' +
		"you're tracking. Saving it sends nothing."
};
