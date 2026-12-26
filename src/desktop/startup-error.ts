// The error shown when the app cannot start, with a way to save the diagnostics
// (07-error-reporting c-11). Settings, the other place to save them, needs a running
// app, so here it has to happen before the process exits: everything is synchronous,
// and the app exits as soon as this returns. Saving writes one local file and sends
// nothing.
//
// The startup error matters more than the diagnostics. A save that is cancelled or
// fails goes back to the error, and when the box with the buttons cannot be shown (the
// app is not ready yet, or a dialog call throws) Electron's plain error box shows the
// same text.
//
// Runs in the Electron main bundle: no $app/* imports, no electron import. main.ts
// passes the real dialog.

/** The suggested file name; main.ts puts it in the user's Documents folder. */
export const DIAGNOSTICS_FILE_NAME = 'price-check-diagnostics.json';

const BUTTONS = ['Quit', 'Save diagnostics...'];
const QUIT = 0;
const SAVE = 1;

const NOT_PREPARED = 'The diagnostics could not be prepared, so nothing was saved.';
const NOT_WRITTEN = 'The diagnostics could not be saved there. Try another folder.';

/** The slice of Electron's dialog this module uses. */
export type StartupErrorDialog = {
	showErrorBox(title: string, content: string): void;
	showMessageBoxSync(options: {
		type: 'error';
		message: string;
		detail: string;
		buttons: string[];
		defaultId: number;
		cancelId: number;
		noLink: boolean;
	}): number;
	/** The chosen path; empty when cancelled. */
	showSaveDialogSync(options: {
		defaultPath: string;
		filters: { name: string; extensions: string[] }[];
		properties: 'showOverwriteConfirmation'[];
	}): string;
};

export type StartupErrorInput = {
	dialog: StartupErrorDialog;
	title: string;
	content: string;
	/** The text to save. Asked for only once the user chooses to save. */
	diagnostics(): string;
	/** The full path the save dialog suggests. */
	defaultPath: string;
	/** Must have written the file when it returns: the app exits next. */
	writeFile(file: string, text: string): void;
	/** Electron's app.isReady(): before that, only showErrorBox may be called. */
	ready: boolean;
};

/**
 * Offers the save once. Returns null when there is nothing left to ask (the file is
 * written), else what to add to the error when it is shown again: '' after a cancel.
 * Throws only if the save dialog does.
 */
function saveDiagnostics(input: StartupErrorInput): string | null {
	let text: string;
	try {
		text = input.diagnostics();
	} catch {
		return NOT_PREPARED;
	}
	const file = input.dialog.showSaveDialogSync({
		defaultPath: input.defaultPath,
		filters: [{ name: 'JSON', extensions: ['json'] }],
		// Linux replaces an existing file without asking unless told to.
		properties: ['showOverwriteConfirmation']
	});
	if (!file) return '';
	try {
		input.writeFile(file, text);
	} catch {
		return NOT_WRITTEN;
	}
	return null;
}

/**
 * Shows the startup error until the user quits or has saved the diagnostics. Throws
 * only if showErrorBox, the last resort, does.
 */
export function showStartupError(input: StartupErrorInput): void {
	const { dialog, title, content, ready } = input;
	if (!ready) {
		dialog.showErrorBox(title, content);
		return;
	}
	try {
		let notice: string | null = '';
		while (notice !== null) {
			const choice = dialog.showMessageBoxSync({
				type: 'error',
				// macOS does not show a message box's title, so the title is the message.
				message: title,
				detail: notice === '' ? content : `${content}\n\n${notice}`,
				buttons: BUTTONS,
				defaultId: QUIT,
				cancelId: QUIT,
				// Windows would otherwise draw the save button as a large link.
				noLink: true
			});
			if (choice !== SAVE) return;
			notice = saveDiagnostics(input);
		}
	} catch (error) {
		console.error('desktop startup: the error dialog failed', error);
		dialog.showErrorBox(title, content);
	}
}
