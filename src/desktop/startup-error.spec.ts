import type { Dialog } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	DIAGNOSTICS_FILE_NAME,
	showStartupError,
	type StartupErrorDialog,
	type StartupErrorInput
} from './startup-error.ts';

// Compile-time only (pnpm check): main.ts passes Electron's real dialog.
const realDialogFits = (dialog: Dialog): StartupErrorDialog => dialog;
void realDialogFits;

const TITLE = 'Price Check could not start';
const CONTENT = "The app's server did not start.\n\nlisten EADDRINUSE";
const DIAGNOSTICS = '{\n\t"events": ["é"]\n}\n';
const SUGGESTED = `/home/someone/Documents/${DIAGNOSTICS_FILE_NAME}`;
const CHOSEN = '/media/usb/elsewhere.json';

type MessageBox = Parameters<StartupErrorDialog['showMessageBoxSync']>[0];
type Answer = 'Quit' | 'Save diagnostics...' | 'Escape' | Error;

/**
 * Answers the message boxes and save dialogs in the order given. A box beyond the
 * last answer throws, so a loop that never ends fails instead of hanging.
 */
function harness(answers: { boxes?: Answer[]; saves?: (string | Error)[] } = {}) {
	const boxes = [...(answers.boxes ?? [])];
	const saves = [...(answers.saves ?? [])];
	const log: string[] = [];
	const shown: MessageBox[] = [];
	const dialog = {
		showErrorBox: vi.fn<StartupErrorDialog['showErrorBox']>(() => void log.push('errorBox')),
		showMessageBoxSync: vi.fn((options: MessageBox) => {
			log.push('messageBox');
			shown.push(options);
			const answer = boxes.shift();
			if (answer === undefined) throw new Error('unexpected message box');
			if (answer instanceof Error) throw answer;
			return answer === 'Escape' ? options.cancelId : options.buttons.indexOf(answer);
		}),
		showSaveDialogSync: vi.fn<StartupErrorDialog['showSaveDialogSync']>(() => {
			log.push('saveDialog');
			const answer = saves.shift();
			if (answer === undefined) throw new Error('unexpected save dialog');
			if (answer instanceof Error) throw answer;
			return answer;
		})
	};
	const input = {
		dialog,
		title: TITLE,
		content: CONTENT,
		diagnostics: vi.fn(() => DIAGNOSTICS),
		defaultPath: SUGGESTED,
		writeFile: vi.fn<StartupErrorInput['writeFile']>(() => void log.push('write')),
		ready: true as boolean
	} satisfies StartupErrorInput;
	return { input, dialog, log, shown };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('the startup error', () => {
	it('shows the title and text as an error, with Quit as the default and for Escape', () => {
		const h = harness({ boxes: ['Quit'] });
		showStartupError(h.input);
		expect(h.shown).toHaveLength(1);
		const [box] = h.shown;
		expect(box).toMatchObject({ type: 'error', message: TITLE, detail: CONTENT });
		expect(box.buttons).toEqual(['Quit', 'Save diagnostics...']);
		expect(box.buttons[box.defaultId]).toBe('Quit');
		expect(box.buttons[box.cancelId]).toBe('Quit');
	});

	it.each(['Quit', 'Escape'] as const)('%s ends it and writes nothing', (answer) => {
		const h = harness({ boxes: [answer] });
		showStartupError(h.input);
		expect(h.log).toEqual(['messageBox']);
		expect(h.input.writeFile).not.toHaveBeenCalled();
		expect(h.input.diagnostics).not.toHaveBeenCalled();
	});
});

describe('saving the diagnostics', () => {
	it('writes exactly diagnostics() to the chosen path, then ends', () => {
		const h = harness({ boxes: ['Save diagnostics...'], saves: [CHOSEN] });
		showStartupError(h.input);
		expect(h.input.writeFile.mock.calls).toEqual([[CHOSEN, DIAGNOSTICS]]);
		expect(h.log).toEqual(['messageBox', 'saveDialog', 'write']);
	});

	it('suggests the default path and asks before replacing a file', () => {
		const h = harness({ boxes: ['Save diagnostics...'], saves: [CHOSEN] });
		showStartupError(h.input);
		expect(DIAGNOSTICS_FILE_NAME).toBe('price-check-diagnostics.json');
		expect(h.dialog.showSaveDialogSync).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				defaultPath: SUGGESTED,
				properties: ['showOverwriteConfirmation']
			})
		);
	});

	it('a cancelled save shows the same error again and writes nothing', () => {
		const h = harness({ boxes: ['Save diagnostics...', 'Quit'], saves: [''] });
		showStartupError(h.input);
		expect(h.log).toEqual(['messageBox', 'saveDialog', 'messageBox']);
		expect(h.shown[1]).toEqual(h.shown[0]);
		expect(h.input.writeFile).not.toHaveBeenCalled();
	});

	it('a failed write shows the error again, says so, and can be tried again', () => {
		const h = harness({
			boxes: ['Save diagnostics...', 'Save diagnostics...'],
			saves: ['/read-only/a.json', CHOSEN]
		});
		h.input.writeFile.mockImplementationOnce(() => {
			throw new Error('EROFS');
		});
		showStartupError(h.input);
		expect(h.shown).toHaveLength(2);
		expect(h.shown[1].message).toBe(TITLE);
		expect(h.shown[1].detail).toBe(
			`${CONTENT}\n\nThe diagnostics could not be saved there. Try another folder.`
		);
		expect(h.input.writeFile).toHaveBeenLastCalledWith(CHOSEN, DIAGNOSTICS);
		expect(h.dialog.showErrorBox).not.toHaveBeenCalled();
	});

	it('a cancel after a failed write no longer says the write failed', () => {
		const h = harness({
			boxes: ['Save diagnostics...', 'Save diagnostics...', 'Quit'],
			saves: ['/read-only/a.json', '']
		});
		h.input.writeFile.mockImplementationOnce(() => {
			throw new Error('EROFS');
		});
		showStartupError(h.input);
		expect(h.shown).toHaveLength(3);
		expect(h.shown[2].detail).toBe(CONTENT);
	});

	it('diagnostics() throwing shows the error again, says so, and writes nothing', () => {
		const h = harness({ boxes: ['Save diagnostics...', 'Quit'] });
		h.input.diagnostics.mockImplementation(() => {
			throw new Error('no log');
		});
		showStartupError(h.input);
		expect(h.log).toEqual(['messageBox', 'messageBox']);
		expect(h.shown[1].message).toBe(TITLE);
		expect(h.shown[1].detail).toBe(
			`${CONTENT}\n\nThe diagnostics could not be prepared, so nothing was saved.`
		);
		expect(h.input.writeFile).not.toHaveBeenCalled();
	});
});

describe('falling back to the plain error box', () => {
	it('before the app is ready, shows only the error box, with the same text', () => {
		const h = harness();
		h.input.ready = false;
		showStartupError(h.input);
		expect(h.log).toEqual(['errorBox']);
		expect(h.dialog.showErrorBox).toHaveBeenCalledWith(TITLE, CONTENT);
	});

	it.each([
		['the message box', { boxes: [new Error('no display')] }, ['messageBox', 'errorBox']],
		[
			'the save dialog',
			{ boxes: ['Save diagnostics...' as const], saves: [new Error('no portal')] },
			['messageBox', 'saveDialog', 'errorBox']
		],
		[
			'the message box after a cancelled save',
			{ boxes: ['Save diagnostics...' as const, new Error('no display')], saves: [''] },
			['messageBox', 'saveDialog', 'messageBox', 'errorBox']
		]
	])('%s throwing ends in the error box with the same text', (_name, answers, log) => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const h = harness(answers);
		showStartupError(h.input);
		expect(h.log).toEqual(log);
		expect(h.dialog.showErrorBox).toHaveBeenCalledExactlyOnceWith(TITLE, CONTENT);
		expect(h.input.writeFile).not.toHaveBeenCalled();
	});
});
