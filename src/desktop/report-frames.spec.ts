import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import { serverCwdFor } from './app-paths.ts';
import { MAX_FRAMES, reportFrames, type ReportRoots } from './report-frames.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Every path here is made up. The same cases run on all three systems, so a Windows
// path is handled on Linux too, and the other way round.
const rootsAt = (appRoot: string): ReportRoots => ({ appRoot, serverCwd: serverCwdFor(appRoot) });

const PLAIN = rootsAt('/opt/app');
const MAC = rootsAt('/Applications/Price Check.app/Contents/Resources/app.asar');
const LINUX = rootsAt('/opt/Price Check/resources/app.asar');
const WINDOWS = rootsAt('C:\\Program Files\\Price Check\\resources\\app.asar');

/** The frames of "Error: boom" with these lines under its header. */
function framesOf(lines: string[], roots: ReportRoots) {
	return reportFrames(
		['Error: boom', ...lines.map((l) => `    at ${l}`)].join('\n'),
		roots,
		'boom'
	);
}

const filesOf = (lines: string[], roots: ReportRoots) => framesOf(lines, roots).map((f) => f.file);

describe('reportFrames', () => {
	it('builds a frame from its parsed pieces', () => {
		expect(
			framesOf(
				[
					'recordCheck (/opt/app/src/lib/server/checks.ts:12:3)',
					'/opt/app/dist-desktop/main.js:40:7',
					'async file:///opt/app/build/index.js:3:2',
					'async load (/opt/app/src/routes/(app)/watches/[id]/+page.server.ts:7:9)'
				],
				PLAIN
			)
		).toStrictEqual([
			{ file: 'src/lib/server/checks.ts', function: 'recordCheck', line: 12, column: 3 },
			{ file: 'dist-desktop/main.js', line: 40, column: 7 },
			{ file: 'build/index.js', line: 3, column: 2 },
			{
				file: 'src/routes/(app)/watches/[id]/+page.server.ts',
				function: 'async load',
				line: 7,
				column: 9
			}
		]);
	});

	it.each([
		['macOS', '/Users/markername/Applications/Price Check.app/Contents/Resources/app.asar', '/'],
		['Linux', '/home/markername/price-check/resources/app.asar', '/'],
		['Windows', 'C:\\Users\\markername\\AppData\\Local\\Price Check\\resources\\app.asar', '\\']
	])('no home directory or user name (%s)', (_system, appRoot, separator) => {
		const at = (root: string, ...segments: string[]) => [root, ...segments].join(separator);
		const home = appRoot.slice(0, appRoot.indexOf('markername') + 'markername'.length);
		const url = (path: string) =>
			`file://${path.startsWith('/') ? '' : '/'}${encodeURI(path.replaceAll('\\', '/'))}`;

		const frames = framesOf(
			[
				`start (${at(appRoot, 'dist-desktop', 'main.js')}:1:2)`,
				`handler (${url(at(appRoot, 'build', 'handler.js'))}:3:4)`,
				`query (${at(`${appRoot}.unpacked`, 'node_modules', '@libsql', 'index.js')}:5:6)`,
				`load (${['..', 'app.asar', 'src', 'hooks.server.ts'].join(separator)}:7:8)`,
				`render (${['..', 'app.asar', 'build', 'server', 'a.js'].join(separator)}:9:1) [${at(home, 'src', 'a.ts')}]`,
				`notes (${at(home, 'notes.js')}:1:1)`,
				`${at(home, 'src', 'x.js')}:1:1`,
				`tool (${url(at(home, 'build', 'x.js'))}:1:1)`,
				`up (${['..', '..', '..', 'markername', 'src', 'x.js'].join(separator)}:1:1)`,
				`eval (eval at run (${at(appRoot, 'src', 'a.ts')}:1:1), <anonymous>:1:1)`
			],
			rootsAt(appRoot)
		);

		expect(frames.map((f) => f.file)).toEqual([
			'dist-desktop/main.js',
			'build/handler.js',
			'node_modules/@libsql/index.js',
			'src/hooks.server.ts',
			'build/server/a.js'
		]);
		expect(JSON.stringify(frames)).not.toContain('markername');
	});

	it('a path of another system inside an app path is dropped', () => {
		// Backslash and colon are ordinary characters in a POSIX file name.
		expect(
			filesOf(
				['a (/opt/app/src/C:\\Users\\markername\\x.ts:1:1)', 'b (src\\markername\\x.ts:1:1)'],
				PLAIN
			)
		).toEqual([]);
	});

	it('a Windows path matches whatever its case', () => {
		expect(
			filesOf(
				[
					'a (c:\\Program Files\\Price Check\\resources\\app.asar\\dist-desktop\\main.js:1:1)',
					'b (C:/PROGRAM FILES/price check/Resources/app.asar/build/index.js:1:1)',
					'c (file:///c:/Program%20Files/Price%20Check/resources/app.asar/build/handler.js:1:1)',
					'd (c:\\Program Files\\Price Check\\resources\\app.asar.unpacked\\build\\x.js:1:1)',
					'e (D:\\Program Files\\Price Check\\resources\\app.asar\\build\\x.js:1:1)',
					'f (C:build\\x.js:1:1)',
					'g (D:build\\x.js:1:1)'
				],
				WINDOWS
			)
		).toEqual(['dist-desktop/main.js', 'build/index.js', 'build/handler.js', 'build/x.js']);
	});

	it.each([
		['macOS', '/Users/Shared/Apps (old)/Price Check.app/Contents/Resources/app.asar', '/'],
		['Linux', '/opt/Apps (old)/Price Check/resources/app.asar', '/'],
		['Windows', 'C:\\Program Files (x86)\\Price Check\\resources\\app.asar', '\\'],
		['Windows, forward slashes', 'C:/Program Files (x86)/Price Check/resources/app.asar', '/']
	])('an install folder whose name holds parentheses (%s)', (_system, appRoot, separator) => {
		// A frame with no function name has no parenthesis of its own around the location.
		const at = (...segments: string[]) => [appRoot, ...segments].join(separator);
		const url = `file://${appRoot.startsWith('/') ? '' : '/'}${encodeURI(at('build', 'u.js').replaceAll('\\', '/'))}`;
		const lines = [
			`${at('build', 'x.js')}:1:2`,
			`async ${at('build', 'y.js')}:3:4`,
			`load (${at('src', 'a.ts')}:5:6)`,
			`${at('build', 'z.js')}:7:8 [src/z.ts]`,
			`${url}:9:1`
		];
		const files = [
			{ file: 'build/x.js', line: 1, column: 2 },
			{ file: 'build/y.js', line: 3, column: 4 },
			{ file: 'src/a.ts', function: 'load', line: 5, column: 6 },
			{ file: 'build/z.js', line: 7, column: 8 },
			{ file: 'build/u.js', line: 9, column: 1 }
		];
		const roots = rootsAt(appRoot);
		expect(framesOf(lines, roots)).toStrictEqual(files);
		const stale = ['Error: boom', ...lines.map((l) => `    at ${l}`)].join('\n');
		const frames = reportFrames(stale, roots, 'changed');
		// The message no longer matches, so no line keeps its function name.
		expect(frames).toStrictEqual(files.map(({ file, line, column }) => ({ file, line, column })));
		expect(JSON.stringify(frames)).not.toMatch(/\(old\)|\(x86\)/);
	});

	it.each([
		['macOS', '/Users/Shared/async jobs/Price Check.app/Contents/Resources/app.asar', '/'],
		['Linux', '/opt/async jobs/app', '/'],
		['Windows', 'C:\\async jobs\\Price Check\\resources\\app.asar', '\\']
	])('an install folder whose name starts a word with "async " (%s)', (_s, appRoot, separator) => {
		// Only the start of a location can be V8's "async ".
		const at = (...segments: string[]) => [appRoot, ...segments].join(separator);
		expect(
			framesOf([`${at('build', 'x.js')}:1:2`, `async ${at('build', 'y.js')}:3:4`], rootsAt(appRoot))
		).toStrictEqual([
			{ file: 'build/x.js', line: 1, column: 2 },
			{ file: 'build/y.js', line: 3, column: 4 }
		]);
	});

	it.each([
		// Finder stores a '/' typed in a folder's name as ':'.
		['macOS', '/Users/Shared/Profile:Old/Price Check.app/Contents/Resources/app.asar'],
		['Linux', '/opt/profile:2/app']
	])('a colon in an install folder of a POSIX system (%s)', (_system, appRoot) => {
		expect(
			filesOf(
				[`a (${appRoot}/build/x.js:1:2)`, `${appRoot}/src/a.ts:3:4`, `b (${appRoot}/../x.js:1:1)`],
				rootsAt(appRoot)
			)
		).toEqual(['build/x.js', 'src/a.ts']);
	});

	it('a POSIX path matches only in its own case', () => {
		expect(
			filesOf(
				[
					'a (/OPT/app/src/a.ts:1:1)',
					'b (/opt/App/src/a.ts:1:1)',
					'c (/opt/Price Check/resources/APP.ASAR/build/x.js:1:1)',
					'd (/opt/price check/resources/app.asar/build/x.js:1:1)',
					'e (/opt/Price Check/resources/app.asar/build/y.js:1:1)'
				],
				LINUX
			)
		).toEqual(['build/y.js']);
		expect(filesOf(['a (/OPT/app/src/a.ts:1:1)', 'b (/opt/app/src/b.ts:1:1)'], PLAIN)).toEqual([
			'src/b.ts'
		]);
	});

	it('a letter that changes length in lower case does not shift the cut', () => {
		// 'İ'.toLowerCase() is two characters long.
		const roots = rootsAt('C:\\Users\\İİİ\\resources\\app.asar');
		expect(filesOf(['a (c:\\Users\\İİİ\\resources\\app.asar\\build\\x.js:1:1)'], roots)).toEqual([
			'build/x.js'
		]);
	});

	it('file URLs are decoded', () => {
		expect(
			filesOf(
				[
					'a (file:///Applications/Price%20Check.app/Contents/Resources/app.asar/dist-desktop/main.js:1:1)',
					'b (file:///Applications/Price%20Check.app/Contents/Resources/app.asar/build/index.js?v=secret#top:1:1)',
					'c (file:///Applications/Price%20Check.app/Contents/Resources/app.asar/build/%2e%2e/%2e%2e/x.js:1:1)',
					// Neither can be decoded to a path; the frame after them still counts.
					'd (file:///Applications/%E0%A4%A.js:1:1)',
					'e (file:///Applications/a%2Fb.js:1:1)',
					'f (/Applications/Price Check.app/Contents/Resources/app.asar/build/handler.js:1:1)'
				],
				MAC
			)
		).toEqual(['dist-desktop/main.js', 'build/index.js', 'build/handler.js']);

		// A query that names a web address does not make the frame a page frame.
		for (const [roots, base] of [
			[MAC, 'file:///Applications/Price%20Check.app/Contents/Resources/app.asar'],
			[LINUX, 'file:///opt/Price%20Check/resources/app.asar'],
			[WINDOWS, 'file:///C:/Program%20Files/Price%20Check/resources/app.asar']
		] as const) {
			const line = `a (${base}/build/x.js?from=https://example.com:1:1)`;
			expect(filesOf([line], roots)).toEqual(['build/x.js']);
		}
	});

	it('app.asar.unpacked counts as the app, whichever of the two is the root', () => {
		const base = '/opt/Price Check/resources/app.asar';
		for (const appRoot of [base, `${base}.unpacked`, `${base}/`]) {
			expect(
				filesOf(
					[
						`a (${base}.unpacked/build/server/x.js:1:1)`,
						`b (${base}/dist-desktop/main.js:1:1)`,
						`c (${base}.backup/build/x.js:1:1)`
					],
					{ appRoot, serverCwd: `${base}.unpacked` }
				)
			).toEqual(['build/server/x.js', 'dist-desktop/main.js']);
		}
		// Only an app.asar root has such a sibling.
		expect(filesOf(['a (/opt/app.unpacked/build/x.js:1:1)'], PLAIN)).toEqual([]);
		// A root named like app.asar but not it is an ordinary folder: no sibling, and itself.
		for (const [parent, separator] of [
			['/opt/Price Check', '/'],
			['C:\\Program Files\\Price Check', '\\']
		]) {
			for (const name of ['old-app.asar', 'app.asar.old']) {
				const at = (folder: string) => [parent, folder, 'build', 'x.js'].join(separator);
				expect(
					filesOf(
						[
							`a (${at('app.asar')}:1:1)`,
							`b (${at('app.asar.unpacked')}:1:1)`,
							`c (${at(name)}:1:2)`
						],
						rootsAt([parent, name].join(separator))
					)
				).toEqual(['build/x.js']);
			}
		}
	});

	it('outside frames dropped', () => {
		const outside = [
			'a (node:internal/process/task_queues:105:5)',
			'node:internal/main/run_main_module:36:49',
			'b (/etc/build/x.js:1:1)',
			'b (/home/app/src/x.ts:1:1)',
			'c (/opt/app-other/src/x.ts:1:1)',
			'd (/opt/app/../app-other/src/x.ts:1:1)',
			'e (../../x:1:1)',
			'f (../../src/x.ts:1:1)',
			'g (../app-other/src/x.ts:1:1)',
			'h (/opt/app/src/../../../home/src/x.ts:1:1)',
			// In the app, but not in a folder that ships code.
			'i (/opt/app/secrets/x.js:1:1)',
			'j (/opt/app/package.json:1:1)',
			'k (/opt/app/src:1:1)',
			'l (/opt/app:1:1)',
			'm (/opt/app/build-notes/x.js:1:1)',
			'n (https://example.com/opt/app/src/x.js:1:1)',
			'o (data:text/javascript,src/x.js:1:1)',
			'p (webpack:///src/x.js:1:1)',
			'eval (eval at run (/opt/app/src/x.ts:1:1), <anonymous>:1:1)',
			'eval (eval at run (/opt/app/src/x.ts:1:1), /opt/app/src/y.ts:1:1)',
			'q (wasm://wasm/0a1b2c:wasm-function[3]:0x1f)',
			'wasm://wasm/0a1b2c:wasm-function[3]:0x1f',
			'Array.map (<anonymous>)',
			'Promise.all (index 0)',
			'Promise.all (index 10)',
			'JSON.parse (native)',
			'<anonymous>',
			// In the app, but not a form V8 writes: something follows the location.
			'/opt/app/src/x.ts:1:2)',
			'r (/opt/app/src/x.ts:1:2) (native)'
		];
		// The last line shows that none of the others ended the frames.
		expect(filesOf([...outside, 'z (/opt/app/src/last.ts:1:1)'], PLAIN)).toEqual(['src/last.ts']);

		const climbing = ['a (../../x:1:1)', 'b (../../src/x.ts:1:1)', 'c (../other/src/x.ts:1:1)'];
		expect(filesOf(climbing, LINUX)).toEqual([]);
		expect(
			filesOf(
				climbing.map((l) => l.replaceAll('/', '\\')),
				WINDOWS
			)
		).toEqual([]);
	});

	it('packaged server frames', () => {
		const lines = [
			'recordCheck (../app.asar/src/lib/server/checks.ts:12:3)',
			'load (../app.asar/build/server/chunks/checks.js:5:1)',
			'render (../app.asar/build/server/chunks/index.js:5:1) [src/routes/watches/[id]/+page.server.ts]',
			'Foo.run [as go] (../app.asar/build/server/chunks/b.js:6:1) [src/b.ts]',
			'async ../app.asar/build/server/index.js:7:1 [src/c.ts]'
		];
		const expected = [
			{ file: 'src/lib/server/checks.ts', function: 'recordCheck', line: 12, column: 3 },
			{ file: 'build/server/chunks/checks.js', function: 'load', line: 5, column: 1 },
			{ file: 'build/server/chunks/index.js', function: 'render', line: 5, column: 1 },
			{ file: 'build/server/chunks/b.js', line: 6, column: 1 },
			{ file: 'build/server/index.js', line: 7, column: 1 }
		];
		expect(framesOf(lines, MAC)).toStrictEqual(expected);
		expect(framesOf(lines, LINUX)).toStrictEqual(expected);
		expect(framesOf(lines, WINDOWS)).toStrictEqual(expected);
		expect(
			framesOf(
				lines.map((l) => l.replaceAll('/', '\\')),
				WINDOWS
			)
		).toStrictEqual(expected);
	});

	it('a location with a scheme is never resolved as a path', () => {
		// Not even one whose ".." would bring it back into the app.
		for (const [roots, separator] of [
			[MAC, '/'],
			[LINUX, '/'],
			[WINDOWS, '\\']
		] as const) {
			const climb = (scheme: string) =>
				`${scheme}:x${['', '..', '..', 'app.asar', 'src', 'a.ts'].join(separator)}`;
			expect(
				filesOf([`a (${climb('node')}:1:1)`, `b (${climb('s3')}:1:1)`, `${climb('s3')}:1:1`], roots)
			).toEqual([]);
		}
	});

	it('a relative path starts at the server folder, not at the app root', () => {
		const lines = [
			'a (lib/a.ts:1:1)',
			'b (../build/b.js:1:1)',
			'eval (eval at run (lib/a.ts:1:1), lib/b.ts:1:1)'
		];
		expect(filesOf(lines, { appRoot: '/opt/app', serverCwd: '/opt/app/src' })).toEqual([
			'src/lib/a.ts',
			'build/b.js'
		]);
	});

	it('relative frames need a usable server folder', () => {
		for (const serverCwd of ['', 'app', 'C:\\app', undefined as unknown as string]) {
			expect(
				filesOf(['a (src/a.ts:1:1)', 'b (/opt/app/src/b.ts:1:1)'], {
					appRoot: '/opt/app',
					serverCwd
				})
			).toEqual(['src/b.ts']);
		}
	});

	it('page frames', () => {
		const lines = [
			'go (http://127.0.0.1:5123/_app/immutable/chunks/a-B_1.js?token=secret#x:1:2)',
			'http://127.0.0.1:5123/_app/immutable/entry/start.js:3:4',
			'a (http://127.0.0.1:5124/_app/immutable/x.js:1:1)',
			'b (https://127.0.0.1:5123/_app/immutable/x.js:1:1)',
			'c (http://example.com/_app/immutable/x.js:1:1)',
			'd (http://127.0.0.1:5123/watches/secret:1:1)',
			'e (http://127.0.0.1:5123/_app/../watches/secret:1:1)',
			'f (http://127.0.0.1:5123/_app/%73ecret.js:1:1)',
			'g (blob:http://127.0.0.1:5123/_app/x.js:1:1)',
			'h (http://127.0.0.1:5123.example.com/_app/x.js:1:1)',
			'i (http://127.0.0.1:5123/watches/_app/x.js:1:1)',
			'j (http://127.0.0.1:5123/_app/some%20secret.js:1:1)'
		];
		const expected = [
			{ file: '_app/immutable/chunks/a-B_1.js', function: 'go', line: 1, column: 2 },
			{ file: '_app/immutable/entry/start.js', line: 3, column: 4 }
		];
		expect(framesOf(lines, { ...MAC, pageOrigin: 'http://127.0.0.1:5123' })).toStrictEqual(
			expected
		);
		for (const pageOrigin of [undefined, null, '', 'null', 'not a url']) {
			expect(framesOf(lines, { ...MAC, pageOrigin })).toEqual([]);
		}
	});

	it('a page stack that has only its frames', () => {
		// The page posts no header, and its error is rebuilt with an empty message.
		const stack = [
			'    at go (http://127.0.0.1:5123/_app/a.js:1:2)',
			'    at http://127.0.0.1:5123/_app/b.js:3:4'
		].join('\n');
		expect(reportFrames(stack, { ...MAC, pageOrigin: 'http://127.0.0.1:5123' }, '')).toStrictEqual([
			{ file: '_app/a.js', function: 'go', line: 1, column: 2 },
			{ file: '_app/b.js', line: 3, column: 4 }
		]);
		// With a message the stack doesn't hold, its first line may be message text.
		expect(
			reportFrames(stack, { ...MAC, pageOrigin: 'http://127.0.0.1:5123' }, 'boom')
		).toStrictEqual([
			{ file: '_app/a.js', line: 1, column: 2 },
			{ file: '_app/b.js', line: 3, column: 4 }
		]);
	});

	describe('message is not a frame', () => {
		const REAL = '    at load (/opt/app/src/a.ts:1:2)';
		const real = { file: 'src/a.ts', function: 'load', line: 1, column: 2 };
		const FAKES = [
			'    at secretMarker (/x/y.js:1:2)',
			'    at secretMarker (/opt/app/src/y.ts:1:2)',
			'    at secretMarker (src/y.ts:1:2)',
			'    at /opt/app/src/secretMarker.ts:1:2'
		];

		it.each(FAKES)('in a message known to be the one in the stack: %s', (fake) => {
			for (const message of [`boom\n${fake}`, `boom\n${fake}\nmore`, fake, `\n${fake}`]) {
				const stack = `Error: ${message}\n${REAL}`;
				expect(reportFrames(stack, PLAIN, message)).toStrictEqual([real]);
			}
		});

		it('in a real error', () => {
			const message = `boom\n    at secretMarker (${join(ROOT, 'src', 'y.ts')}:1:2)`;
			const error = new Error(message);
			const frames = reportFrames(error.stack, { appRoot: ROOT, serverCwd: ROOT }, error.message);
			expect(frames[0]?.file).toBe('src/desktop/report-frames.spec.ts');
			expect(JSON.stringify(frames)).not.toContain('secretMarker');
		});

		it('when the message no longer matches the stack', () => {
			// Nothing tells the fake line from the real one, so neither keeps its function,
			// and only a path inside the app is kept. FAKES[3] is the known residual below.
			const stack = `Error: boom\n${FAKES.slice(0, 3).join('\n')}\n${REAL}`;
			const inApp = [
				{ file: 'src/y.ts', line: 1, column: 2 },
				{ file: 'src/y.ts', line: 1, column: 2 },
				{ file: 'src/a.ts', line: 1, column: 2 }
			];
			for (const message of ['changed', '', undefined, null, 7, { toString: () => 'boom' }]) {
				expect(reportFrames(stack, PLAIN, message)).toStrictEqual(inApp);
			}
		});

		it('words in place of a path, when the message no longer matches', () => {
			// Each resolves against the server's folder into the app's src.
			const words = [
				'    at x (src/some secret words:1:2)',
				'    at x (src/some secret words.ts:1:2)',
				'    at x (src/secretMarker:1:2)',
				'    at x (src/secretMarker.txt:1:2)',
				'    at src/some secret words:1:2',
				'    at x (file:///opt/app/src/some%20secret%20words.ts:1:2)',
				'    at x (http://127.0.0.1:5123/_app/secretMarker:1:2)'
			];
			const stack = `Error: boom\n${words.join('\n')}\n${REAL}`;
			const roots = { ...PLAIN, pageOrigin: 'http://127.0.0.1:5123' };
			expect(reportFrames(stack, roots, 'changed')).toStrictEqual([
				{ file: 'src/a.ts', line: 1, column: 2 }
			]);
		});

		it('known residual: a changed message naming what looks like a file of the app', () => {
			// Not wanted, but such a line has the exact shape of a real frame, and dropping
			// it would drop the real ones with it. Change this if the gap is ever closed.
			const stack = `Error: boom\n${FAKES[3]}\n${REAL}`;
			expect(reportFrames(stack, PLAIN, 'changed')).toStrictEqual([
				{ file: 'src/secretMarker.ts', line: 1, column: 2 },
				{ file: 'src/a.ts', line: 1, column: 2 }
			]);
		});

		it('when text follows the frames', () => {
			const stack = `Error: boom\n${REAL}\nCaused by: Error: x\n${FAKES[1]}`;
			expect(reportFrames(stack, PLAIN, 'boom')).toStrictEqual([real]);
			// Lines that only start or only end like a frame. The second is a cause's frame
			// as util.inspect indents it.
			for (const text of ['    at 12:00:01 the check stopped', `  ${FAKES[1]}`]) {
				const after = `Error: boom\n${REAL}\n${text}\n${FAKES[1]}`;
				expect(reportFrames(after, PLAIN, 'boom')).toStrictEqual([real]);
			}
		});
	});

	it('only files with a code extension', () => {
		const files = [
			'build/a.js',
			'node_modules/a/b.mjs',
			'node_modules/a/b.cjs',
			'src/a.ts',
			'src/a.svelte',
			'src/a.svelte.ts',
			'.svelte-kit/generated/server/internal.js'
		];
		const others = ['src/a', 'src/a.txt', 'src/a.ts.map', 'src/js', 'src/a.json', 'src/a.ts/b'];
		const lines = [...others, ...files].map((file) => `a (/opt/app/${file}:1:2)`);
		expect(filesOf(lines, PLAIN)).toEqual(files);
		const stale = ['Error: boom', ...lines.map((l) => `    at ${l}`)].join('\n');
		expect(reportFrames(stale, PLAIN, 'changed').map((f) => f.file)).toEqual(files);

		const roots = { ...PLAIN, pageOrigin: 'http://127.0.0.1:5123' };
		expect(filesOf(['a (http://127.0.0.1:5123/_app/version.json:1:2)'], roots)).toEqual([]);
	});

	it('a space in a file name is kept only while the message is known', () => {
		expect(filesOf(['a (/opt/app/src/two words.ts:1:2)'], PLAIN)).toEqual(['src/two words.ts']);
	});

	it('packaged server frames survive a message that no longer matches', () => {
		// Kit itself causes this: it rewrites a file:/// path in the message's lines too.
		// The space in the install folder is not part of the app-relative path.
		const lines = [
			'    at load (../app.asar/src/lib/server/checks.ts:12:3)',
			'    at render (../app.asar/build/server/index.js:5:1) [src/routes/+page.server.ts]'
		];
		const expected = [
			{ file: 'src/lib/server/checks.ts', line: 12, column: 3 },
			{ file: 'build/server/index.js', line: 5, column: 1 }
		];
		const stack = ['Error: boom', ...lines].join('\n');
		expect(reportFrames(stack, MAC, 'changed')).toStrictEqual(expected);
		expect(reportFrames(stack, WINDOWS, 'changed')).toStrictEqual(expected);
		expect(reportFrames(stack.replaceAll('/', '\\'), WINDOWS, 'changed')).toStrictEqual(expected);
	});

	it('headers of other shapes', () => {
		const line = '    at load (/opt/app/src/a.ts:1:2)';
		const frame = { file: 'src/a.ts', function: 'load', line: 1, column: 2 };
		for (const [header, message] of [
			['TypeError [ERR_X]: nope', 'nope'],
			['Error', ''],
			['Error: a: b', 'a: b']
		]) {
			expect(reportFrames(`${header}\n${line}`, PLAIN, message)).toStrictEqual([frame]);
		}
	});

	it('only the four keys, and only a strict function name', () => {
		const at = (name: string) => `${name} (/opt/app/src/a.ts:1:2)`;
		const kept = [
			'load',
			'Foo.bar',
			'$a._b1',
			'new Thing',
			'async load',
			'async Foo.bar',
			'Object.<anonymous>',
			'x'.repeat(100)
		];
		expect(framesOf(kept.map(at), PLAIN)).toStrictEqual(
			kept.map((name) => ({ file: 'src/a.ts', function: name, line: 1, column: 2 }))
		);

		const refused = [
			'get secret',
			'Foo.bar [as baz]',
			'a/b',
			'a\\b',
			'"a"',
			"'a'",
			'`a`',
			'a@b.example',
			'1a',
			'a..b',
			'a.',
			'.a',
			'<anonymous>',
			'Foo.<anonymous>',
			'new new A',
			'x'.repeat(101)
		];
		expect(framesOf(refused.map(at), PLAIN)).toStrictEqual(
			refused.map(() => ({ file: 'src/a.ts', line: 1, column: 2 }))
		);
	});

	it('line and column are positive safe integers', () => {
		expect(
			framesOf(
				[
					'a (/opt/app/src/a.ts:0:1)',
					'b (/opt/app/src/a.ts:1:0)',
					'c (/opt/app/src/a.ts:9007199254740992:1)',
					'd (/opt/app/src/a.ts:1:9007199254740992)',
					'f (/opt/app/src/a.ts:9007199254740991:1)'
				],
				PLAIN
			)
		).toStrictEqual([
			{ file: 'src/a.ts', function: 'f', line: Number.MAX_SAFE_INTEGER, column: 1 }
		]);
	});

	it('hostile input gives a short list and never throws', () => {
		const frame = '    at load (/opt/app/src/a.ts:1:2)';
		for (const stack of [null, undefined, 7, {}, [], Symbol('x'), '', 'Error: boom', '\n\n']) {
			expect(reportFrames(stack, PLAIN, 'boom')).toEqual([]);
		}
		// Only a string primitive is a stack, even when an object would split like one.
		expect(reportFrames(new String(`Error: boom\n${frame}`), PLAIN, 'boom')).toEqual([]);
		for (const stack of [
			'x'.repeat(1_000_000),
			`    at ${':1'.repeat(500_000)}`,
			`    at ${':1:1) ['.repeat(140_000)}`,
			`    at ${':1:1) ['.repeat(140_000)}\u2028]`,
			`    at ${'('.repeat(1_000_000)}:1:1)`,
			'    at x (/etc/x.js:1:1)\n'.repeat(36_000)
		]) {
			expect(reportFrames(stack, PLAIN, '')).toEqual([]);
			expect(reportFrames(stack, PLAIN, 'boom')).toEqual([]);
		}

		const long = `Error: boom\n${`${frame}\n`.repeat(30_000)}`;
		expect(MAX_FRAMES).toBe(30);
		expect(reportFrames(long, PLAIN, 'boom')).toHaveLength(30);
		expect(reportFrames(long, PLAIN, 'stale')).toHaveLength(30);

		const real = `Error: boom\n${frame}`;
		for (const roots of [
			null,
			{},
			{ appRoot: '', serverCwd: '' },
			{ appRoot: 'app', serverCwd: 'app' },
			{ appRoot: 7, serverCwd: 7 }
		]) {
			expect(reportFrames(real, roots as unknown as ReportRoots, 'boom')).toEqual([]);
		}
	});
});

describe("Kit's own rewriting, packaged layout", () => {
	let dir: string | undefined;
	afterEach(() => {
		if (dir) removeTempDir(dir);
		dir = undefined;
	});

	it('gives the src/... frame', () => {
		// The real path: the child's cwd and module URLs are real paths too.
		dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'report-frames-')));
		const appRoot = join(dir, 'Price Check', 'app.asar');
		const serverCwd = serverCwdFor(appRoot);
		const chunks = join(appRoot, 'build', 'server', 'chunks');
		mkdirSync(chunks, { recursive: true });
		mkdirSync(serverCwd);

		// Maps to line 4, column 1 of the source, named the way a real build's map does.
		writeFileSync(
			join(chunks, 'checks.js'),
			"export function recordCheck() { throw new Error('boom'); }\n//# sourceMappingURL=checks.js.map\n"
		);
		writeFileSync(
			join(chunks, 'checks.js.map'),
			JSON.stringify({
				version: 3,
				sources: ['../../../src/lib/server/checks.ts'],
				names: [],
				mappings: 'AAGA'
			})
		);
		// A map with nothing for this code: Kit falls back to the region's name, in brackets.
		writeFileSync(
			join(chunks, 'index.js'),
			[
				"import { recordCheck } from './checks.js';",
				'//#region src/routes/+page.server.ts',
				'export function load() { recordCheck(); }',
				'//#endregion',
				'//# sourceMappingURL=index.js.map'
			].join('\n')
		);
		writeFileSync(
			join(chunks, 'index.js.map'),
			JSON.stringify({ version: 3, sources: [], names: [], mappings: '' })
		);
		writeFileSync(join(appRoot, 'package.json'), JSON.stringify({ type: 'module' }));

		const kit = join(ROOT, 'node_modules/@sveltejs/kit/src/runtime/server/sourcemaps.js');
		const child = join(dir, 'child.mjs');
		writeFileSync(
			child,
			[
				`import { fix_stack_trace } from ${JSON.stringify(pathToFileURL(kit).href)};`,
				`import { load } from ${JSON.stringify(pathToFileURL(join(chunks, 'index.js')).href)};`,
				'try { load(); } catch (error) {',
				'	fix_stack_trace(error);',
				'	process.stdout.write(JSON.stringify({ stack: error.stack, message: error.message }));',
				'}'
			].join('\n')
		);
		const { stack, message } = JSON.parse(
			execFileSync(process.execPath, [child], {
				cwd: serverCwd,
				env: { ...process.env, NODE_OPTIONS: '' },
				encoding: 'utf8'
			})
		) as { stack: string; message: string };

		// What reportFrames is written against. If Kit changes it, look there first.
		const climbing = (...segments: string[]) => ['..', 'app.asar', ...segments].join(sep);
		expect(stack).toContain(`recordCheck (${climbing('src', 'lib', 'server', 'checks.ts')}:4:1)`);
		expect(stack).toContain(
			`load (${climbing('build', 'server', 'chunks', 'index.js')}:3:26) [src/routes/+page.server.ts]`
		);

		expect(reportFrames(stack, { appRoot, serverCwd }, message)).toStrictEqual([
			{ file: 'src/lib/server/checks.ts', function: 'recordCheck', line: 4, column: 1 },
			{ file: 'build/server/chunks/index.js', function: 'load', line: 3, column: 26 }
		]);
		expect(reportFrames(stack, { appRoot, serverCwd }, 'changed')).toStrictEqual([
			{ file: 'src/lib/server/checks.ts', line: 4, column: 1 },
			{ file: 'build/server/chunks/index.js', line: 3, column: 26 }
		]);
	});
});
