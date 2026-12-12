// Rebuilds an error's stack as app-relative frames for a report (07-error-reporting
// c-7, c-8). Frames are the part of a report most likely to carry a home folder or a
// user name, and nothing after this module checks them: each frame is put together
// from parsed pieces, never copied from a line, and whatever can't be placed inside the
// app is dropped.
//
// The caller passes every root in. Runs in the Electron main bundle: no electron, no
// fs, no $app/* imports. The header cut repeats the one in #lib/server/error-log.ts,
// which keeps whole lines for the local log and gives up where this one can go on.
import { posix, win32, type PlatformPath } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_FRAMES = 30;

export type ReportRoots = {
	/** The folder holding dist-desktop and build; packaged, <resources>/app.asar. */
	appRoot: string;
	/** The server's working folder: serverCwdFor(appRoot) in app-paths.ts. */
	serverCwd: string;
	/** The app page's own origin. Without it every page frame is dropped. */
	pageOrigin?: string | null;
};

export type ReportFrame = { file: string; function?: string; line: number; column: number };

// Where the app's code lives under its root. Anything else there is not code of ours.
const APP_FOLDERS = new Set(['dist-desktop', 'build', 'src', '.svelte-kit', 'node_modules']);

// Characters in our file names, route files and pnpm's folders included. A backslash or
// a colon means a path of another system is hiding in a POSIX file name, or that this is
// an eval's location, which quotes another frame: "eval at fn (file:1:2), <anonymous>".
const FILE = /^[\w ./@+=()[\]~$,-]+$/;
const PAGE_FILE = /^\/_app\/[\w./-]+$/;

// What runs in our builds, sources and dependencies, .svelte.ts included. Words in a
// message resolve into the app as easily as a file does; this is what they lack.
const CODE = /\.(?:js|mjs|cjs|ts|svelte)$/;

const FUNCTION =
	/^(?:async )?(?:new )?(?:Object\.<anonymous>|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)$/;
const MAX_FUNCTION = 100;

// Every form V8 gives a frame, the ones that are dropped later included: an unknown
// form ends the frames.
const FRAME =
	/^ {4}at (?:.+(?::\d+:\d+\)?|:0x[\da-f]+\)?|\((?:<anonymous>|native|index \d+)\))|<anonymous>)$/;

// Kit's fix_stack_trace can add " [path]" after the location. "[as name]" before it is V8's.
const KIT_SUFFIX = /(:\d+:\d+\)?) \[[^]*\]$/;

/** The line without Kit's suffix if it is a frame, else null. */
function frameLine(line: string): string | null {
	const bare = line.endsWith(']') ? line.replace(KIT_SUFFIX, '$1') : line;
	return FRAME.test(bare) ? bare : null;
}

/**
 * The stack's frame lines. A message can hold lines shaped like frames, so the header
 * is cut off by its exact text, and the frames end at the first line that isn't one.
 *
 * certain is false when the message is not the one in the stack (it was changed after
 * the stack was made, or Kit rewrote a path in it). Any line may then be message text.
 *
 * Out of reach, as in error-log.ts: a message cut back on a line boundary after the
 * stack was made has the shape of a genuine stack.
 */
function frameLines(stack: string, message: unknown): { lines: string[]; certain: boolean } {
	const all = stack.split('\n');
	if (typeof message === 'string') {
		const [name] = stack.split(/: |\n/, 1);
		const header = message === '' ? name : `${name}: ${message}`;
		// A page error arrives as its frames alone, with an empty message.
		const headerless = message === '' && frameLine(all[0]) !== null;
		if (headerless || `${stack}\n`.startsWith(`${header}\n`)) {
			const rest = headerless ? all : stack.slice(header.length + 1).split('\n');
			const end = rest.findIndex((line) => frameLine(line) === null);
			return { lines: end === -1 ? rest : rest.slice(0, end), certain: true };
		}
	}
	return { lines: all, certain: false };
}

/** The path rules of the system that wrote `path`, or null if it is not absolute. */
function styleOf(path: unknown): PlatformPath | null {
	if (typeof path !== 'string') return null;
	if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(path)) return win32;
	return path.startsWith('/') ? posix : null;
}

const segmentsOf = (path: string, style: PlatformPath) =>
	style.normalize(path).split(style.sep).filter(Boolean);

/** A file on disk, relative to the app root, or null if it is not in the app. */
function appFile(location: string, { appRoot, serverCwd }: ReportRoots): string | null {
	const style = styleOf(appRoot);
	if (style === null) return null;

	let path = location;
	if (/^file:/i.test(path)) path = fileURLToPath(path, { windows: style === win32 });
	// node:, wasm:, https: and the like, and a drive-relative path (C:x.js).
	else if (/^[A-Za-z][A-Za-z\d+.-]*:(?![\\/])/.test(path) || path.includes('://')) return null;

	// Resolved before it is judged: packaged, Kit's paths climb out of app.asar.unpacked
	// and into app.asar, so ".." says nothing about where a path ends.
	if (styleOf(path) !== style) {
		if (styleOf(serverCwd) !== style) return null;
		path = style.resolve(serverCwd, path);
	}

	// By segment, so /opt/app-other is not in /opt/app, and so a letter whose lower case
	// is longer can't move the cut.
	const fold = (segment: string) => (style === win32 ? segment.toLowerCase() : segment);
	const segments = segmentsOf(path, style);
	const root = segmentsOf(appRoot, style).map(fold);
	const last = root.pop() ?? '';
	// app.asar and app.asar.unpacked hold one app between them.
	const asar = /^app\.asar(?:\.unpacked)?$/.test(last);
	const roots = asar ? ['app.asar', 'app.asar.unpacked'] : [last];
	if (!root.every((segment, i) => segment === fold(segments[i] ?? ''))) return null;
	if (!roots.includes(fold(segments[root.length] ?? ''))) return null;

	const inside = segments.slice(root.length + 1);
	if (!APP_FOLDERS.has(inside[0])) return null;
	const file = inside.join('/');
	return FILE.test(file) ? file : null;
}

/** A script of the app's own page as _app/..., or null. */
function pageFile(location: string, pageOrigin: string): string | null {
	const url = new URL(location);
	if (url.origin !== new URL(pageOrigin).origin) return null;
	return PAGE_FILE.test(url.pathname) ? url.pathname.slice(1) : null;
}

/** The frame on one line, or null if it has none to keep. */
function parseFrame(line: string, roots: ReportRoots, certain: boolean): ReportFrame | null {
	const bare = frameLine(line)?.slice('    at '.length);
	if (bare === undefined) return null;

	// "fn (location)", or "location" alone, which can have "async " in front. The first
	// parenthesis opens the location: a path can hold more of them.
	const open = bare.endsWith(')') ? bare.indexOf(' (') : -1;
	const name = open === -1 ? null : bare.slice(0, open);
	const where = open === -1 ? bare.replace(/^async /, '') : bare.slice(open + 2, -1);
	const parts = /^(.+):(\d+):(\d+)$/.exec(where);
	if (!parts) return null;

	const [lineNumber, column] = [Number(parts[2]), Number(parts[3])];
	if (![lineNumber, column].every((n) => Number.isSafeInteger(n) && n > 0)) return null;

	const file = /^https?:/i.test(parts[1])
		? roots.pageOrigin
			? pageFile(parts[1], roots.pageOrigin)
			: null
		: appFile(parts[1], roots);
	if (file === null || !CODE.test(file)) return null;
	// No file of ours has a space in its name, so on a line that may be message text it
	// is taken for prose. The install folder can have one, but is not in `file`.
	if (!certain && file.includes(' ')) return null;

	// On a line that may be message text, the name could be any word of it.
	const named = certain && name !== null && name.length <= MAX_FUNCTION && FUNCTION.test(name);
	return { file, ...(named ? { function: name } : {}), line: lineNumber, column };
}

/**
 * At most MAX_FRAMES frames of the app's own code, innermost first. Never throws.
 *
 * `message` is the error's message. It is only used to find where the stack's header
 * ends. Without the right one, frames are still kept if they are inside the app, but
 * not their function names.
 *
 * Known residual: without the right message, a line of it shaped exactly like a file of
 * the app, with a code extension and no space, is returned as one. Relative paths can't
 * be refused there, since Kit's own rewriting is one way the message stops matching.
 */
export function reportFrames(stack: unknown, roots: ReportRoots, message: unknown): ReportFrame[] {
	const frames: ReportFrame[] = [];
	try {
		if (typeof stack !== 'string') return frames;
		const { lines, certain } = frameLines(stack, message);
		for (const line of lines) {
			if (frames.length === MAX_FRAMES) break;
			try {
				const frame = parseFrame(line, roots, certain);
				if (frame) frames.push(frame);
			} catch {
				// A URL that doesn't parse or decode: this frame is dropped, not the rest.
			}
		}
	} catch {
		// Reporting must not fail whatever it was called for.
	}
	return frames;
}
