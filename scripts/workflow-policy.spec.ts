import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	checkWorkflow,
	P8_TRAP,
	REPORT_ADDRESS_JOBS,
	runPolicyCli,
	SECRET_JOB_DIRECTORIES,
	SIGNING_SECRETS,
	UNPACK_DIRECTORIES,
	WRITE_SCOPE_ALLOWLIST
} from './workflow-policy.ts';

const SHA = 'a'.repeat(40);

/** A minimal valid workflow with one job; `jobExtra` / `steps` are spliced in. */
function workflow({
	top = 'permissions:\n  contents: read\n',
	jobExtra = '',
	steps = `      - uses: actions/checkout@${SHA} # v6.0.0\n`
}: { top?: string; jobExtra?: string; steps?: string } = {}): string {
	return `name: ci\non:\n  pull_request:\n${top}jobs:\n  build:\n    runs-on: ubuntu-24.04\n${jobExtra}    steps:\n${steps}`;
}

const LONE_CR = 'a lone CR is an unusual line break; use LF or CRLF';
const NOT_BLOCK_JOB = (id: string) => `job '${id}' must be a bare key over a block`;
const MORE_WORDS = (text: string) =>
	`'${text}' holds a file pattern, a ~, a brace list or an open quote; quote it on one line`;
const ODD_DEFAULTS = 'job-level defaults must be plain: defaults:, run:, then key: value lines';

const UNREADABLE = (text: string) =>
	`'${text}' is not a line the policy can read; write key: value, - value or key: |, with no anchor, alias or tag, and end each value on its line`;
const CARRIES_ON = (text: string) =>
	`'${text}' is indented under a value that ended on an earlier line`;

const messages = (file: string, text: string, allowlist?: Record<string, readonly string[]>) =>
	checkWorkflow(file, text, allowlist).map((v) => v.message);
/**
 * [line, message] pairs without those of the line forms, for a rule whose fixture holds a
 * line they refuse too. 'line forms' tests that part.
 */
const besidesForms = (file: string, text: string) =>
	checkWorkflow(file, text)
		.filter((v) => !v.message.endsWith(UNREADABLE('').slice(2)))
		.filter((v) => !v.message.endsWith(CARRIES_ON('').slice(2)))
		.map((v) => [v.line, v.message]);

describe('unpinned uses', () => {
	it.each([
		['a tag', 'actions/checkout@v4'],
		['a branch', 'actions/checkout@main'],
		['a 7-char short SHA', 'actions/checkout@8edcb1b'],
		['an uppercase SHA', `actions/checkout@${'A'.repeat(40)}`],
		['no ref at all', 'actions/checkout'],
		['a docker tag', 'docker://alpine:3.20'],
		['a quoted tag', '"actions/checkout@v4"']
	])('rejects %s', (_name, ref) => {
		const out = messages('ci.yml', workflow({ steps: `      - uses: ${ref}\n` }));
		expect(out).toHaveLength(1);
		expect(out[0]).toMatch(/not pinned/);
	});

	it.each([
		['a 40-hex SHA', `actions/checkout@${SHA}`],
		['a SHA with a tag comment', `actions/checkout@${SHA} # v6.0.0`],
		['a sub-path action', `github/codeql-action/init@${SHA}`],
		['a local action', './.github/actions/x'],
		['a docker digest', `docker://alpine@sha256:${'b'.repeat(64)}`]
	])('accepts %s', (_name, ref) => {
		expect(messages('ci.yml', workflow({ steps: `      - uses: ${ref}\n` }))).toEqual([]);
	});

	it.each([
		['name: >-', '      - name: >-\n          Checkout\n        uses: actions/checkout@v4\n'],
		[
			'if: |',
			'      - if: |\n          github.event_name == 1\n        uses: actions/checkout@v4\n'
		]
	])('still checks a step sibling after a leading %s block scalar', (_name, steps) => {
		const out = messages('ci.yml', workflow({ steps }));
		expect(out).toHaveLength(1);
		expect(out[0]).toMatch(/not pinned/);
	});

	it('ignores uses: text inside a run block scalar', () => {
		const steps = `      - run: |\n          echo "uses: actions/checkout@v4"\n          echo "permissions: write-all"\n`;
		expect(messages('ci.yml', workflow({ steps }))).toEqual([]);
	});

	it('does not flag a step name that merely mentions permissions', () => {
		const steps = `      - name: Check permissions are read-only\n        run: true\n`;
		expect(messages('ci.yml', workflow({ steps }))).toEqual([]);
	});
});

describe('permissions', () => {
	it.each([
		['no top-level permissions block', ''],
		['permissions: write-all', 'permissions: write-all\n'],
		['permissions: read-all', 'permissions: read-all\n'],
		['top-level contents: write', 'permissions:\n  contents: write\n'],
		['top-level extra scope', 'permissions:\n  contents: read\n  pull-requests: write\n'],
		['top-level {}', 'permissions: {}\n']
	])('rejects %s', (_name, top) => {
		expect(messages('ci.yml', workflow({ top }))).not.toEqual([]);
	});

	it.each([
		['pull-requests: write', '    permissions:\n      pull-requests: write\n'],
		['id-token: write', '    permissions:\n      id-token: write\n'],
		['contents: write', '    permissions:\n      contents: write\n'],
		['packages: read', '    permissions:\n      packages: read\n'],
		['write-all', '    permissions: write-all\n']
	])('rejects job-level %s', (_name, jobExtra) => {
		expect(messages('ci.yml', workflow({ jobExtra }))).not.toEqual([]);
	});

	it.each([
		['{}', '    permissions: {}\n'],
		['contents: read', '    permissions:\n      contents: read\n'],
		['contents: none', '    permissions:\n      contents: none\n']
	])('accepts job-level %s', (_name, jobExtra) => {
		expect(messages('ci.yml', workflow({ jobExtra }))).toEqual([]);
	});

	it('accepts the minimal valid workflow', () => {
		expect(messages('ci.yml', workflow())).toEqual([]);
	});
});

describe('fails closed', () => {
	it.each([
		['flow-style top-level permissions', workflow({ top: 'permissions: { contents: write }\n' })],
		[
			'flow-style job permissions',
			workflow({ jobExtra: '    permissions: { contents: write }\n' })
		],
		['an empty permissions key', workflow({ top: 'permissions:\n' })],
		['nested permissions block', workflow({ top: 'permissions:\n  contents:\n    deep: read\n' })],
		[
			'permissions inside a step',
			workflow({
				steps: `      - uses: actions/checkout@${SHA}\n        with:\n          permissions: write\n`
			})
		],
		[
			'a flow-style jobs map',
			`on: pull_request\npermissions:\n  contents: read\njobs: { build: { permissions: write-all } }\n`
		],
		['a flow-style uses', workflow({ steps: '      - { uses: actions/checkout@v4 }\n' })],
		['tab indentation', workflow().replace('    runs-on', '\truns-on')]
	])('rejects %s', (_name, text) => {
		expect(messages('ci.yml', text)).not.toEqual([]);
	});
});

describe('locates', () => {
	it('reports the file name and the 1-based line of the offending line', () => {
		const text = workflow({ steps: `      - uses: actions/checkout@v4\n` });
		const line = text.split('\n').findIndex((l) => l.includes('@v4')) + 1;
		expect(checkWorkflow('.github/workflows/ci.yml', text)).toEqual([
			expect.objectContaining({ file: '.github/workflows/ci.yml', line })
		]);
	});

	it('reports a missing top-level permissions block at line 1', () => {
		expect(checkWorkflow('ci.yml', workflow({ top: '' }))).toEqual([
			expect.objectContaining({ line: 1, message: expect.stringMatching(/missing/) })
		]);
	});
});

describe('write-scope allowlist', () => {
	const job = (scope: string) =>
		workflow({ jobExtra: `    permissions:\n      ${scope}: write\n` });
	const allow = { 'release.yml': ['contents'] } as const;

	it("allowlist: only release.yml, and only contents (its publish job's write)", () => {
		expect(WRITE_SCOPE_ALLOWLIST).toEqual({ 'release.yml': ['contents'] });
	});

	it('the shipped allowlist lets release.yml write contents and nothing else', () => {
		expect(messages('.github/workflows/release.yml', job('contents'))).toEqual([]);
		expect(messages('.github/workflows/release.yml', job('packages'))).toEqual([
			'job-level permissions may not grant packages: write'
		]);
		expect(messages('.github/workflows/ci.yml', job('contents'))).toEqual([
			'job-level permissions may not grant contents: write'
		]);
		expect(messages('.github/workflows/audit.yml', job('contents'))).toEqual([
			'job-level permissions may not grant contents: write'
		]);
	});

	it('the shipped allowlist never lets release.yml write at workflow level', () => {
		const top = 'permissions:\n  contents: write\n';
		expect(messages('.github/workflows/release.yml', workflow({ top }))).toEqual([
			'workflow-level permissions must be exactly contents: read, found contents: write'
		]);
	});

	it('an empty allowlist still rejects every write scope', () => {
		expect(messages('release.yml', job('contents'), {})).toEqual([
			'job-level permissions may not grant contents: write'
		]);
	});

	it("lets a listed workflow's jobs write only its listed scopes", () => {
		expect(messages('.github/workflows/release.yml', job('contents'), allow)).toEqual([]);
		expect(messages('.github/workflows/release.yml', job('packages'), allow)).not.toEqual([]);
		expect(messages('.github/workflows/ci.yml', job('contents'), allow)).not.toEqual([]);
	});

	it('never allows a write scope at workflow level, even for a listed workflow', () => {
		const top = 'permissions:\n  contents: write\n';
		expect(messages('release.yml', workflow({ top }), allow)).not.toEqual([]);
	});
});

describe('cli exit', () => {
	let dir = '';
	const lines: string[] = [];
	const log = (line: string) => lines.push(line);
	const fresh = () => {
		dir = mkdtempSync(join(tmpdir(), 'workflow-policy-'));
		lines.length = 0;
		return dir;
	};
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it('returns 1 when the directory holds no workflow file', () => {
		writeFileSync(join(fresh(), 'README.md'), '# not a workflow\n');
		expect(runPolicyCli(dir, log)).toBe(1);
		expect(lines.join('\n')).toMatch(/no workflow files/);
	});

	it('returns 1 when the directory does not exist', () => {
		expect(runPolicyCli(join(fresh(), 'missing'), log)).toBe(1);
	});

	it('returns 1 and names file:line when one file has a violation', () => {
		writeFileSync(join(fresh(), 'good.yml'), workflow());
		writeFileSync(
			join(dir, 'bad.yaml'),
			workflow({ steps: '      - uses: actions/checkout@v4\n' })
		);
		expect(runPolicyCli(dir, log)).toBe(1);
		expect(lines.some((l) => /bad\.yaml:\d+: .*not pinned/.test(l))).toBe(true);
	});

	it('returns 0 when every workflow file is clean', () => {
		writeFileSync(join(fresh(), 'ci.yml'), workflow());
		mkdirSync(join(dir, 'nested.yml'));
		expect(runPolicyCli(dir, log)).toBe(0);
	});

	it('passes the allowlist through to the checker', () => {
		writeFileSync(
			join(fresh(), 'release.yml'),
			workflow({ jobExtra: '    permissions:\n      contents: write\n' })
		);
		expect(runPolicyCli(dir, log, {})).toBe(1);
		expect(runPolicyCli(dir, log, { 'release.yml': ['contents'] })).toBe(0);
	});

	it('defaults to the shipped allowlist', () => {
		writeFileSync(
			join(fresh(), 'release.yml'),
			workflow({ jobExtra: '    permissions:\n      contents: write\n' })
		);
		writeFileSync(
			join(dir, 'ci.yml'),
			workflow({ jobExtra: '    permissions:\n      contents: write\n' })
		);
		expect(runPolicyCli(dir, log)).toBe(1);
		expect(lines.filter((l) => /write/.test(l))).toEqual([
			`${join(dir, 'ci.yml')}:10: job-level permissions may not grant contents: write`
		]);
	});
});

// Verify (2026-11-11) left survivors behind tests that only asserted "some violation".
// These pin the exact line and message for each path, plus the false negatives the
// mutants exposed.
describe('exact reports', () => {
	const PIN = `actions/checkout@${SHA}`;
	const NOT_PINNED = (ref: string) =>
		`uses: '${ref}' is not pinned to a full commit SHA (or sha256 digest)`;
	const UNCLASSIFIED_USES = 'uses reference cannot be classified';
	const MISPLACED = 'permissions in a place the policy cannot classify';
	const MISSING = 'workflow-level permissions block is missing (need contents: read)';
	const TOP = 'permissions:\n  contents: read\n';

	/** [line, message] pairs, in reported order. */
	const report = (text: string, allowlist?: Record<string, readonly string[]>, file = 'ci.yml') =>
		checkWorkflow(file, text, allowlist).map((v) => [v.line, v.message]);
	const lineOf = (text: string, needle: string) =>
		text.split('\n').findIndex((l) => l.includes(needle)) + 1;
	/** A workflow whose only job has the given steps block (6-space step indent). */
	const steps = (body: string) =>
		`name: ci\non: pull_request\n${TOP}jobs:\n  build:\n    runs-on: ubuntu-24.04\n    steps:\n${body}`;

	it('carries file, line and message on every violation', () => {
		const text = steps('      - uses: actions/checkout@v4\n');
		expect(checkWorkflow('w/ci.yml', text)).toEqual([
			{ file: 'w/ci.yml', line: lineOf(text, '@v4'), message: NOT_PINNED('actions/checkout@v4') }
		]);
	});

	describe('uses refs', () => {
		it.each([
			['a ref with a space before owner/repo', 'foo bar/baz@' + SHA],
			['a 41-hex ref', 'actions/checkout@' + SHA + 'a'],
			['a docker digest with a prefix', `x docker://alpine@sha256:${'b'.repeat(64)}`],
			['a docker digest with a suffix', `docker://alpine@sha256:${'b'.repeat(64)}x`],
			['mismatched quotes', `"${PIN}'`]
		])('rejects %s, quoting the ref', (_name, ref) => {
			const text = steps(`      - uses: ${ref}\n`);
			expect(report(text)).toEqual([[lineOf(text, 'uses:'), NOT_PINNED(ref)]]);
		});

		it.each([
			['double quotes', `"${PIN}"`],
			['single quotes', `'${PIN}'`]
		])('unquotes a pinned ref in %s', (_name, ref) => {
			expect(report(steps(`      - uses: ${ref}\n`))).toEqual([]);
		});

		it('reports the unquoted ref of a quoted unpinned one', () => {
			const text = steps('      - uses: "actions/checkout@v4"\n');
			expect(report(text)).toEqual([[lineOf(text, 'uses:'), NOT_PINNED('actions/checkout@v4')]]);
		});

		it('reports an empty uses:', () => {
			const text = steps('      - uses:\n');
			expect(report(text)).toEqual([[lineOf(text, 'uses:'), NOT_PINNED('')]]);
		});

		it('reads a uses: key with a space before the colon', () => {
			const text = steps('      - uses : actions/checkout@v4\n');
			expect(report(text)).toEqual([[lineOf(text, 'uses'), NOT_PINNED('actions/checkout@v4')]]);
		});

		it('keeps a hyphenated ref intact when uses: is not the first key of a step', () => {
			const text = steps('      - name: x\n        uses: my-org/my-action@v4\n');
			expect(report(text)).toEqual([[lineOf(text, 'uses:'), NOT_PINNED('my-org/my-action@v4')]]);
		});

		it('keeps the ref intact after a dash with extra spaces', () => {
			const text = steps('      -   uses: actions/checkout@v4\n');
			expect(report(text)).toEqual([[lineOf(text, 'uses:'), NOT_PINNED('actions/checkout@v4')]]);
		});

		it.each([
			['no space after the colon', '      - uses:actions/checkout@v4\n'],
			['flow style', '      - { uses: actions/checkout@v4 }\n'],
			['a double-quoted key in a list item', `      - "uses": ${PIN}\n`],
			['a single-quoted key in a list item', `      - 'uses': ${PIN}\n`],
			['a quoted key with a space before the colon', `      - "uses" : ${PIN}\n`],
			['a quoted key starting a line', `      - name: x\n        "uses": ${PIN}\n`]
		])('cannot classify %s', (_name, body) => {
			const text = steps(body);
			expect(report(text)).toEqual([[lineOf(text, 'uses'), UNCLASSIFIED_USES]]);
		});
	});

	describe('block scalars and comments', () => {
		const hidden = '          uses: actions/checkout@v4 permissions: write-all\n';

		it('still checks a later step after a run: | block', () => {
			const text = steps(`      - run: |\n${hidden}      - uses: actions/checkout@v4\n`);
			expect(report(text)).toEqual([
				[
					text.split('\n').lastIndexOf('      - uses: actions/checkout@v4') + 1,
					NOT_PINNED('actions/checkout@v4')
				]
			]);
		});

		it.each([
			['a |- chomping indicator', '      - run: |-\n'],
			['a >+ chomping indicator', '      - run: >+\n']
		])('skips the body of %s', (_name, head) => {
			expect(report(steps(`${head}${hidden}`))).toEqual([]);
		});

		it('keeps skipping the body across a whitespace-only line', () => {
			expect(report(steps(`      - run: |\n${hidden}  \n${hidden}`))).toEqual([]);
		});

		it('skips the body of a top-level block scalar', () => {
			const text = `name: ci\nrun-name: >\n  uses: actions/checkout@v4\n${TOP}on: pull_request\njobs:\n  build:\n    runs-on: x\n`;
			expect(report(text)).toEqual([]);
		});

		it('checks a sibling after a dash with extra spaces before a block scalar', () => {
			const text = steps(
				`      -   run: |\n            echo hi\n          uses: actions/checkout@v4\n`
			);
			expect(report(text)).toEqual([[lineOf(text, 'uses:'), NOT_PINNED('actions/checkout@v4')]]);
		});

		it('checks an indented first line', () => {
			const text = `    uses: actions/checkout@v4\n${TOP}jobs:\n  a:\n    runs-on: x\n`;
			expect(report(text)).toEqual([[1, NOT_PINNED('actions/checkout@v4')]]);
		});

		it('ignores a comment line that mentions uses:', () => {
			expect(report(steps(`      # uses: actions/checkout@v4\n      - uses: ${PIN}\n`))).toEqual(
				[]
			);
		});

		it('ignores a column-0 comment between jobs', () => {
			const text = `on: pull_request\n${TOP}jobs:\n  a:\n    runs-on: x\n# note\n  b:\n    permissions: {}\n    runs-on: x\n`;
			expect(report(text)).toEqual([]);
		});
	});

	describe('tabs', () => {
		it('reports a tab after leading spaces', () => {
			const text = steps('      - run: x\n  \tname: y\n');
			expect(checkWorkflow('ci.yml', text)).toContainEqual({
				file: 'ci.yml',
				line: lineOf(text, '\tname'),
				message: 'tab indentation cannot be classified'
			});
		});

		it('allows a tab inside a value', () => {
			expect(report(steps('      - run: echo "a\tb"\n'))).toEqual([]);
		});
	});

	describe('permissions', () => {
		const wf = (top: string) => `on: pull_request\n${top}jobs:\n  build:\n    runs-on: x\n`;
		const job = (perm: string) =>
			`on: pull_request\n${TOP}jobs:\n  build:\n    runs-on: x\n${perm}`;

		it.each([
			[
				'read-all',
				'permissions: read-all\n',
				'workflow-level permissions: read-all grants every scope'
			],
			[
				'write-all',
				'permissions: write-all\n',
				'workflow-level permissions: write-all grants every scope'
			],
			[
				'flow',
				'permissions: { contents: read }\n',
				'workflow-level flow-style permissions cannot be verified; use a block'
			],
			[
				'a scalar',
				'permissions: write\n',
				"workflow-level permissions: 'write' is not an allowed form"
			],
			[
				'{}',
				'permissions: {}\n',
				'workflow-level flow-style permissions cannot be verified; use a block'
			],
			[
				'actions: read',
				'permissions:\n  actions: read\n',
				'workflow-level permissions must be exactly contents: read, found actions: read'
			],
			[
				'contents: none',
				'permissions:\n  contents: none\n',
				'workflow-level permissions must be exactly contents: read, found contents: none'
			]
		])('workflow-level %s', (_name, top, message) => {
			const text = wf(top);
			const line = lineOf(text, top.includes('\n  ') ? top.split('\n')[1].trim() : 'permissions:');
			expect(report(text)).toEqual([[line, message]]);
		});

		it.each([
			['a misindented sibling', 'permissions:\n  contents: read\n    actions: write\n'],
			['a list child', 'permissions:\n  - contents\n'],
			['an empty block', 'permissions:\n']
		])('workflow-level block with %s cannot be classified', (_name, top) => {
			const text = wf(top);
			expect(besidesForms('ci.yml', text)).toEqual([
				[lineOf(text, 'permissions:'), 'workflow-level permissions block cannot be classified']
			]);
		});

		it('reads a permissions block at the end of the file', () => {
			expect(report(`on: pull_request\njobs:\n  build:\n    runs-on: x\n${TOP}`)).toEqual([]);
		});

		it.each([
			[
				'write-all',
				'    permissions: write-all\n',
				'job-level permissions: write-all grants every scope'
			],
			[
				'flow',
				'    permissions: { contents: write }\n',
				'job-level flow-style permissions cannot be verified; use a block'
			],
			[
				'pull-requests: write',
				'    permissions:\n      pull-requests: write\n',
				'job-level permissions may not grant pull-requests: write'
			]
		])('job-level %s', (_name, perm, message) => {
			const text = job(perm);
			const line = lineOf(
				text,
				perm.includes('\n      ') ? perm.split('\n')[1].trim() : perm.trimEnd()
			);
			expect(report(text)).toEqual([[line, message]]);
		});

		it('an allowlisted workflow may only write, not grant other values', () => {
			const allow = { 'release.yml': ['packages'] };
			const text = job('    permissions:\n      packages: read\n');
			expect(report(text, allow, 'release.yml')).toEqual([
				[lineOf(text, 'packages: read'), 'job-level permissions may not grant packages: read']
			]);
		});

		it.each([
			[
				'inside a step',
				steps(`      - uses: ${PIN}\n        with:\n          permissions: write\n`)
			],
			[
				'under on:',
				`on:\n  push:\n    permissions: write-all\n${TOP}jobs:\n  build:\n    runs-on: x\n`
			],
			['in a jobs list item', `on: pull_request\n${TOP}jobs:\n  - permissions: write-all\n`]
		])('misplaced %s', (_name, text) => {
			expect(report(text)).toEqual([[lineOf(text, 'permissions: write'), MISPLACED]]);
		});

		it.each([
			['double', '"permissions"'],
			['single', "'permissions'"],
			['spaced double', '"permissions" ']
		])(
			'a %s-quoted top-level permissions key is misplaced, and the real block missing',
			(_q, key) => {
				const text = `on: pull_request\n${key}: write-all\njobs:\n  build:\n    runs-on: x\n`;
				expect(report(text)).toEqual([
					[1, MISSING],
					[2, MISPLACED]
				]);
			}
		);

		it('finds a job-level block in a later job after a job with steps', () => {
			const text = `on: pull_request\n${TOP}jobs:\n  a:\n    steps:\n      - uses: ${PIN}\n        with:\n          x: y\n  b:\n    permissions:\n      contents: write\n`;
			expect(report(text)).toEqual([
				[lineOf(text, 'contents: write'), 'job-level permissions may not grant contents: write']
			]);
		});

		it('sorts violations by line', () => {
			const text = steps('      - uses: actions/checkout@v4\n').replace(TOP, '');
			expect(report(text)).toEqual([
				[1, MISSING],
				[lineOf(text, '@v4'), NOT_PINNED('actions/checkout@v4')]
			]);
		});
	});

	describe('cli', () => {
		let dir = '';
		afterEach(() => rmSync(dir, { recursive: true, force: true }));

		it('logs to stderr by default, one line per violation plus a summary', () => {
			dir = mkdtempSync(join(tmpdir(), 'workflow-policy-'));
			writeFileSync(join(dir, 'ci.yml'), steps('      - uses: actions/checkout@v4\n'));
			const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
			try {
				expect(runPolicyCli(dir)).toBe(1);
				const out = write.mock.calls.map((c) => String(c[0]));
				expect(out).toContain(`${join(dir, 'ci.yml')}:9: ${NOT_PINNED('actions/checkout@v4')}\n`);
				expect(out).toContain('ci:policy: 1 workflow file(s), 1 violation(s)\n');
			} finally {
				write.mockRestore();
			}
		});

		it('reads only *.yml / *.yaml files', () => {
			dir = mkdtempSync(join(tmpdir(), 'workflow-policy-'));
			writeFileSync(join(dir, 'ci.yml'), steps(`      - uses: ${PIN}\n`));
			writeFileSync(join(dir, 'README.md'), 'uses: actions/checkout@v4\n');
			writeFileSync(join(dir, 'ci.yml.bak'), 'uses: actions/checkout@v4\n');
			const lines: string[] = [];
			expect(runPolicyCli(dir, (l) => lines.push(l))).toBe(0);
			expect(lines).toEqual(['ci:policy: 1 workflow file(s), 0 violation(s)']);
		});

		it('runs as a separate process: exit 1 naming file:line, exit 0 when clean', () => {
			dir = mkdtempSync(join(tmpdir(), 'workflow-policy-'));
			const script = fileURLToPath(new URL('./workflow-policy.ts', import.meta.url));
			writeFileSync(join(dir, 'ci.yml'), steps('      - uses: actions/checkout@v4\n'));
			const bad = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
			expect(bad.status).toBe(1);
			expect(bad.stderr).toContain(`ci.yml:9: ${NOT_PINNED('actions/checkout@v4')}`);
			writeFileSync(join(dir, 'ci.yml'), steps(`      - uses: ${PIN}\n`));
			const good = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
			expect(good.status).toBe(0);
		});
	});
});

// Verify attempt 2 (2026-11-11): the last surviving mutants, each killed by one of
// these inputs. The checker already reports them correctly; these pin it.
describe('edge layouts', () => {
	const TOP = 'permissions:\n  contents: read\n';
	const report = (text: string) => checkWorkflow('ci.yml', text).map((v) => [v.line, v.message]);
	const steps = (body: string) =>
		`${TOP}jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n${body}`;

	it('reports permissions on a flow-mapping continuation line', () => {
		const text = `${TOP}jobs:\n  a: { runs-on: ubuntu-latest, name: "x:>y",\n       permissions: write-all, steps: [ { run: echo } ] }\n`;
		expect(report(text)).toEqual([
			[4, NOT_BLOCK_JOB('a')],
			[5, "job-level permissions: 'write-all, steps: [ { run: echo } ] }' is not an allowed form"]
		]);
	});

	it.each([
		['two spaces before the indicator', '      - run:  |\n'],
		['a trailing comment after the indicator', '      - run: |  # note\n']
	])('treats a block scalar with %s as a scalar', (_name, head) => {
		expect(report(steps(`${head}          echo "uses: foo"\n`))).toEqual([]);
	});

	it('refuses a lone-CR line after a comment instead of reading through it', () => {
		// A lone CR is a YAML line break, but the checker splits on \n only: the comment
		// strip must stop at the CR and leave the line unclassified (fail closed).
		const text = steps(`      - uses: # c\r          actions/checkout@${SHA}\n`);
		expect(report(text)).toEqual([
			[7, 'uses reference cannot be classified'],
			[7, LONE_CR]
		]);
	});

	it("skips a hyphenated key's block scalar body", () => {
		const body =
			'      - uses: ./local\n        with:\n          my-input: |\n           permissions: write-all\n';
		expect(report(steps(body))).toEqual([]);
	});

	it.each([
		['contents: read', '    permissions:\n      contents: read\n', []],
		[
			'write-all',
			'    permissions: write-all\n',
			[[8, 'job-level permissions: write-all grants every scope']]
		]
	] as const)('classifies job-level %s after indentless steps', (_name, perm, expected) => {
		expect(report(steps(`    - run: echo hi\n${perm}`))).toEqual(expected);
	});
});

// c-26 and c-15 (decision signing_job_split): what a job holding the signing secrets
// may run, and the decoded .p8's cleanup. Fixtures pin every action, so the only
// violations are the rule under test.
describe('secret-bearing jobs', () => {
	const PINNED = (action: string) => `${action}@${SHA}`;
	const TOP = 'permissions:\n  contents: read\n';
	const SECRET_ENV = SIGNING_SECRETS.map((n) => `          ${n}: \${{ secrets.${n} }}\n`).join('');
	const block = (lines: string[]) => lines.map((l) => `          ${l}\n`).join('');
	const SIGN_LINES = [
		'set -euo pipefail',
		'umask 077',
		P8_TRAP,
		`printf '%s' "$APPLE_API_KEY_P8_BASE64" | base64 --decode > "$RUNNER_TEMP/AuthKey.p8"`,
		'export APPLE_API_KEY="$RUNNER_TEMP/AuthKey.p8"',
		'node scripts/sign-mac.ts --version "$RELEASE_VERSION" --app "dist-packaged/mac-universal/Price Check.app"'
	];
	/** release.yml's check of the downloaded tar before it unpacks it (SEC-18). */
	const UNPACK_LINES = [
		'set -euo pipefail',
		'shopt -s nullglob dotglob',
		'set -- "$RUNNER_TEMP/macos-unsigned"/*',
		'test "$#" -eq 1',
		'test "$1" = "$RUNNER_TEMP/macos-unsigned/mac-unsigned.tar"',
		'test -f "$1"',
		'test ! -L "$1"',
		`printf '%s  %s\\n' "$UNSIGNED_SHA256" "$1" | shasum -a 256 -c --strict -`,
		'mkdir -p dist-packaged',
		'tar -xf "$RUNNER_TEMP/macos-unsigned/mac-unsigned.tar" -C dist-packaged'
	];
	const DOWNLOAD = (withLines: string) =>
		`      - uses: ${PINNED('actions/download-artifact')}\n        with:\n${withLines}`;
	const UNSIGNED_DOWNLOAD = DOWNLOAD(
		'          name: macos-unsigned\n          path: ${{ runner.temp }}/macos-unsigned\n'
	);
	/** release.yml's sign-macos steps, `insert` spliced in after the sign step. */
	const signSteps = (insert = '', signLines = SIGN_LINES, download = UNSIGNED_DOWNLOAD) =>
		[
			`      - uses: ${PINNED('actions/checkout')}\n        with:\n          persist-credentials: false\n`,
			`      - uses: ${PINNED('pnpm/action-setup')}\n`,
			`      - uses: ${PINNED('actions/setup-node')}\n        with:\n          node-version-file: .node-version\n`,
			download,
			`      - run: |\n${block(UNPACK_LINES)}        env:\n          UNSIGNED_SHA256: \${{ needs.build-macos.outputs.unsigned-sha256 }}\n`,
			'      - run: pnpm install --dir signing --ignore-workspace --frozen-lockfile --ignore-scripts\n',
			`      - name: sign and notarise\n        run: |\n${block(signLines)}        env:\n${SECRET_ENV}`,
			insert,
			'      - run: tar -cf mac-signed.tar -C dist-packaged .\n',
			`      - uses: ${PINNED('actions/upload-artifact')}\n        with:\n          name: macos-signed\n          path: mac-signed.tar\n`
		].join('');
	const job = (steps: string, extra = '', top = '') =>
		`name: release\non:\n  push:\n    tags: ['v*']\n${TOP}${top}jobs:\n  sign:\n    runs-on: macos-15\n${extra}    steps:\n${steps}`;
	const report = (text: string) =>
		checkWorkflow('release.yml', text).map((v) => [v.line, v.message]);
	const lineOf = (text: string, needle: string) =>
		text.split('\n').findIndex((l) => l.includes(needle)) + 1;
	const REFUSED =
		/^secret-bearing job 'sign'(?: may not run '|: cannot classify '| may not set PATH: )/;

	it('names the five signing secrets', () => {
		expect(SIGNING_SECRETS).toEqual([
			'CSC_LINK',
			'CSC_KEY_PASSWORD',
			'APPLE_API_KEY_P8_BASE64',
			'APPLE_API_KEY_ID',
			'APPLE_API_ISSUER'
		]);
	});

	it("accepts release.yml's sign-macos shape", () => {
		expect(report(job(signSteps()))).toEqual([]);
	});

	describe('signing job isolation', () => {
		const FORBIDDEN = [
			// Root installs: anything but signing/, frozen, without scripts.
			'pnpm install',
			'pnpm install --frozen-lockfile',
			'pnpm i --frozen-lockfile',
			'pnpm install --dir signing --frozen-lockfile',
			'pnpm install --dir signing --ignore-scripts',
			'pnpm install --dir . --frozen-lockfile --ignore-scripts',
			'pnpm install --dir signing --frozen-lockfile --ignore-scripts electron',
			'pnpm install --dir signing --frozen-lockfile --ignore-scripts --dir .',
			'pnpm --dir signing install --frozen-lockfile --ignore-scripts',
			'pnpm install --filter signing --frozen-lockfile --ignore-scripts',
			'pnpm rebuild --dir signing --frozen-lockfile --ignore-scripts',
			// Build, package and test.
			'pnpm build',
			'pnpm run build',
			'pnpm build:desktop',
			'pnpm package:desktop --version "$RELEASE_VERSION" --sign',
			'pnpm test',
			'pnpm test:e2e',
			'pnpm test:e2e:packaged',
			'pnpm exec electron-builder',
			'pnpm dlx electron-builder',
			'npx electron-builder',
			'npm ci',
			'npm run build',
			// node on anything but sign-mac.ts.
			'node scripts/package-desktop.ts --version "$RELEASE_VERSION" --sign',
			'node scripts/verify-packaged.ts mac x.app --signed',
			'node ./scripts/sign-mac.ts',
			'node --import ./x.ts scripts/sign-mac.ts',
			'node -e 1',
			// The same, hidden.
			'FOO=1 pnpm build',
			'set -e; pnpm build',
			'true && npx electron-builder',
			'echo hi | node scripts/packaged-app.ts exe dist-packaged',
			'exe="$(node scripts/packaged-app.ts exe dist-packaged)"',
			'x=`npm ci`',
			'bash -c "pnpm build"',
			'eval pnpm build',
			"trap 'pnpm build' EXIT",
			'tar -xf a.tar --to-command=node',
			'tar -xf a.tar -C d --use-compress-program=node',
			'tar -xf --to-command=node a.tar',
			'tar --use-compress-program=node a.tar',
			'tar -tf a.tar',
			// shopt for globbing only, shasum in check mode only.
			'shopt -s extdebug',
			'shopt -s nullglob extdebug',
			'shopt -u dotglob',
			'shopt -s',
			'shasum -a 256 mac-unsigned.tar',
			'shasum -c -',
			'shasum -a 1 -c -',
			'shasum -a 256 -c --tag -',
			'./shasum -a 256 -c sums.txt',
			'if true; then pnpm build; fi',
			'"pnpm" build',
			'$PNPM build',
			// bash assigns a printf's last -v, not its first.
			'printf -v A -v PATH x',
			// bash expands the first to PATH=x A=x and stores the second's fd in PATH.
			'export {PATH,A}=x',
			'echo {PATH}>f',
			// $'…' ends at its second ', so the build is outside the quotes.
			"echo $'\\'' ; pnpm build ; echo \\'",
			'cat <<EOF',
			'echo "unclosed'
		];

		/** Refused, and every violation on the command's own line (`if …; fi` gives three). */
		const expectRefused = (text: string, line: string) => {
			const at = text.split('\n').indexOf(line) + 1;
			const out = report(text);
			expect(at).toBeGreaterThan(0);
			expect(out.length).toBeGreaterThan(0);
			for (const [l] of out) expect(l).toBe(at);
			expect(out[0][1]).toMatch(REFUSED);
		};

		it.each(FORBIDDEN)('reports %s as its own step', (cmd) => {
			expectRefused(job(signSteps(`      - run: ${cmd}\n`)), `      - run: ${cmd}`);
		});

		it.each(FORBIDDEN)('reports %s inside the sign step', (cmd) => {
			const lines = [...SIGN_LINES.slice(0, 3), cmd, ...SIGN_LINES.slice(3)];
			expectRefused(job(signSteps('', lines)), `          ${cmd}`);
		});

		it('quotes the command it refuses, without its redirections', () => {
			const text = job(signSteps('      - run: FOO=1 pnpm build:desktop > /dev/null 2>&1\n'));
			expect(report(text)).toEqual([
				[lineOf(text, 'FOO=1'), "secret-bearing job 'sign' may not run 'FOO=1 pnpm build:desktop'"]
			]);
		});

		it('quotes a line it cannot split', () => {
			const text = job(signSteps('      - run: x="$(npm ci)"\n'));
			expect(report(text)).toEqual([
				[lineOf(text, 'npm ci'), `secret-bearing job 'sign': cannot classify 'x="$(npm ci)"'`]
			]);
		});

		it('reads a command continued over lines', () => {
			const text = job(signSteps(`      - run: |\n${block(['echo a \\', '  && pnpm build'])}`));
			expect(report(text)).toEqual([
				[lineOf(text, 'echo a'), "secret-bearing job 'sign' may not run 'pnpm build'"]
			]);
		});

		// Lines bash joins, or does not, differently from a reader that only looks for a
		// trailing backslash: refused at the line that misleads, never read further.
		const COMMENT = 'a backslash that ends a comment continues nothing';
		const TRAILING = 'a backslash before trailing whitespace continues nothing';
		const SPLIT = 'a continuation needs a space before its backslash';
		const ASCII = 'a character outside printable ASCII';
		const FORBIDDEN_JOINS: [string, string[], string][] = [
			['a comment ending in a backslash', ['# note \\', 'pnpm build'], COMMENT],
			['a comment ending in two backslashes', ['# note \\\\', 'echo a'], COMMENT],
			['a trailing comment ending in a backslash', ['echo a # b \\', 'pnpm build'], COMMENT],
			['a comment right after a separator', ['echo a;#b \\', 'pnpm build'], COMMENT],
			['a backslash and a trailing space', ['echo a \\ ', 'pnpm build'], TRAILING],
			['a backslash and a trailing tab', ['echo a \\\t', 'pnpm build'], TRAILING],
			['a backslash and two trailing spaces', ['echo a \\  ', 'pnpm build'], TRAILING],
			['a backslash and a trailing space and tab', ['echo a \\ \t', 'pnpm build'], TRAILING],
			['a word split over an indented line', ['tr\\', '  ue'], SPLIT],
			['a word split over an unindented line', ['tr\\', 'ue'], SPLIT],
			['an escaped space before the backslash', ['FOO=\\ \\', '  npx'], SPLIT],
			['an escaped backslash before the continuation', ['echo a \\\\\\', '  b'], SPLIT],
			['a lone CR, a line break to YAML', ['echo a\rpnpm build'], ASCII],
			['a no-break space before a #', ['\u00a0# a; pnpm build'], ASCII]
		];

		it.each(FORBIDDEN_JOINS)('refuses %s', (_name, lines, reason) => {
			const text = job(signSteps(`      - run: |\n${block(lines)}`));
			const at = text.split('\n').indexOf(`          ${lines[0]}`) + 1;
			expect(report(text)).toEqual([
				[at, `secret-bearing job 'sign': cannot classify '${lines[0].trim()}': ${reason}`],
				...(lines[0].includes('\r') ? [[at, LONE_CR]] : [])
			]);
		});

		it.each(['', '            '])('ends a continued command at a blank line (%j)', (blank) => {
			const body = `${block(['echo a \\'])}${blank}\n${block(['pnpm build'])}`;
			const text = job(signSteps(`      - run: |\n${body}`));
			expect(report(text)).toEqual([
				[lineOf(text, '          pnpm build'), "secret-bearing job 'sign' may not run 'pnpm build'"]
			]);
		});

		it.each([
			['an indented argument', ['echo a \\', '  b']],
			['an argument at the same indent', ['echo a \\', 'b']],
			[
				'several lines',
				['node scripts/sign-mac.ts \\', '  --version 1.0.0 \\', '  --app "x y.app"']
			],
			['a tab before the backslash', ['echo a\t\\', '  b']],
			['$# on the continued line', ['test "$#" -eq 1 \\', '  && echo one']],
			['a comment after the last line', ['echo a \\', '  b # pnpm build']]
		])('allows a continuation with %s', (_name, lines) => {
			expect(report(job(signSteps(`      - run: |\n${block(lines)}`)))).toEqual([]);
		});

		it('allows a comment line with no backslash at its end', () => {
			expect(report(job(signSteps(`      - run: |\n${block(['# a \\ b', 'echo a'])}`)))).toEqual(
				[]
			);
		});

		it.each([
			['double quotes', 'echo "{PATH}" "${HOME}"'],
			['single quotes', "echo '{a,b}'"]
		])('allows braces in %s', (_name, cmd) => {
			expect(report(job(signSteps(`      - run: |\n${block([cmd])}`)))).toEqual([]);
		});

		it('lets a job with no signing secret join lines any way', () => {
			expect(report(job(`      - run: |\n${block(['# a \\', 'tr\\', '  ue {a,b}'])}`))).toEqual([]);
		});

		// In a block, so YAML's own quoting and comments leave the line to the shell reader.
		it.each([
			['a double-quoted program', '"pnpm" build', 'pnpm build'],
			['escaped letters', 'pn\\pm \\build', 'pnpm build'],
			['a backslash kept inside double quotes', '"pn\\pm" build', 'pn\\pm build'],
			['words split by a tab', 'pnpm\tbuild', 'pnpm build'],
			['a command after a finished redirection', 'echo hi >/dev/null; pnpm build', 'pnpm build'],
			['a command between escaped quotes', "echo \\'; pnpm build; echo \\'", 'pnpm build'],
			['a command after a # inside a word', 'echo a#; pnpm build', 'pnpm build'],
			['a program path holding an =', './a=b', './a=b'],
			['a program right before a redirection', 'npm>/dev/null', 'npm'],
			['a program ending in a digit before a redirection', './x2>/dev/null', './x2'],
			['a program starting with a digit before a redirection', '7z>/dev/null', '7z'],
			['a two-digit fd before a redirection', 'pnpm build 10>/dev/null', 'pnpm build'],
			['a two-digit fd after >&', 'pnpm build >&10', 'pnpm build']
		])('reads %s as the shell does', (_name, cmd, refused) => {
			const text = job(signSteps(`      - run: |\n${block([cmd])}`));
			expect(report(text)).toEqual([
				[lineOf(text, `          ${cmd}`), `secret-bearing job 'sign' may not run '${refused}'`]
			]);
		});

		it.each([
			['a backslash on the last line', 'pnpm build \\'],
			['a >& to a file name', 'echo hi >&out1'],
			['a >& to a file name that starts with a digit', 'echo hi >&1/../scripts/x'],
			['a redirection with no target before a separator', 'echo hi > ; pnpm'],
			['a redirection with no target before another', 'echo hi > > out.log']
		])('cannot classify %s', (_name, cmd) => {
			const text = job(signSteps(`      - run: |\n${block([cmd])}`));
			expect(report(text)).toEqual([
				[lineOf(text, `          ${cmd}`), `secret-bearing job 'sign': cannot classify '${cmd}'`]
			]);
		});

		it.each([
			['an escaped separator', 'echo a\\; pnpm build'],
			['a trailing shell comment', 'echo hi # ; pnpm build']
		])('allows %s in a block run', (_name, cmd) => {
			expect(report(job(signSteps(`      - run: |\n${block([cmd])}`)))).toEqual([]);
		});

		it.each([
			['an empty line', `${block(['echo a'])}\n${block(['pnpm build'])}`, 'pnpm build'],
			['a whitespace-only line', `${block(['echo a'])}  \n${block(['pnpm build'])}`, 'pnpm build'],
			['an escaped trailing backslash', block(['echo a \\\\', 'pnpm build']), 'pnpm build'],
			['a continuation into a separator', block(['echo a \\', '; pnpm build']), 'echo a']
		])('reads a block run past %s', (_name, body, at) => {
			const text = job(signSteps(`      - run: |\n${body}`));
			expect(report(text)).toEqual([
				[lineOf(text, `          ${at}`), "secret-bearing job 'sign' may not run 'pnpm build'"]
			]);
		});

		it.each([
			['after extra spaces past the dash', '      -   run: node -e 1\n'],
			['as a later key of the step', '      - name: x\n        run: node -e 1\n']
		])('reads a run: %s', (_name, step) => {
			const text = job(signSteps(step));
			expect(report(text)).toEqual([
				[lineOf(text, 'node -e 1'), "secret-bearing job 'sign' may not run 'node -e 1'"]
			]);
		});

		it('reports every refused command on a line', () => {
			const text = job(signSteps('      - run: pnpm build; npm ci\n'));
			expect(report(text)).toEqual([
				[lineOf(text, 'npm ci'), "secret-bearing job 'sign' may not run 'pnpm build'"],
				[lineOf(text, 'npm ci'), "secret-bearing job 'sign' may not run 'npm ci'"]
			]);
		});

		it.each([
			['--dir signing', 'pnpm install --dir signing --frozen-lockfile --ignore-scripts'],
			['--dir=signing', 'pnpm install --dir=signing --frozen-lockfile --ignore-scripts'],
			[
				'the signing flags in another order',
				'pnpm install --ignore-workspace --ignore-scripts --frozen-lockfile --dir signing'
			],
			['node scripts/sign-mac.ts with its arguments', 'node scripts/sign-mac.ts --version 1.0.0'],
			['tar -xf into dist-packaged', 'tar -xf mac.tar -C dist-packaged'],
			['tar -cf with members', 'tar -cf out.tar -C dist-packaged a b'],
			['a comment', 'echo hi # pnpm build'],
			['a quoted separator', "echo 'a; pnpm build'"],
			['an escaped quote', 'echo "a \\" b"'],
			['an fd redirection', 'echo hi >&2'],
			['a redirection with no space', 'echo hi >/dev/null'],
			['an assignment alone', 'FOO=bar'],
			['shopt -s nullglob dotglob', 'shopt -s nullglob dotglob'],
			['shopt -s dotglob', 'shopt -s dotglob'],
			['shasum -c on stdin', `printf '%s  x\\n' "$S" | shasum -a 256 -c --strict -`],
			['shasum -c on a list file', 'shasum -a 256 -c sums.txt']
		])('allows %s', (_name, cmd) => {
			expect(report(job(signSteps(`      - run: ${cmd}\n`)))).toEqual([]);
		});

		it.each(SIGNING_SECRETS)('treats a job naming only %s as secret-bearing', (name) => {
			const steps = `      - run: pnpm build\n        env:\n          ${name}: \${{ secrets.${name} }}\n`;
			const text = job(steps);
			expect(report(text)).toEqual([
				[lineOf(text, 'pnpm build'), "secret-bearing job 'sign' may not run 'pnpm build'"]
			]);
		});

		it.each([
			['an environment', '    environment: release\n', ''],
			['an environment map', '    environment:\n      name: release\n', ''],
			['secrets[…]', '', "        env:\n          K: ${{ secrets['CSC' + '_LINK'] }}\n"],
			['secrets […]', '', "        env:\n          K: ${{ secrets ['CSC' + '_LINK'] }}\n"],
			['toJSON(secrets)', '', '        env:\n          K: ${{ toJSON(secrets) }}\n'],
			['toJSON( secrets)', '', '        env:\n          K: ${{ toJSON( secrets) }}\n'],
			['toJSON(secrets )', '', '        env:\n          K: ${{ toJSON(secrets ) }}\n']
		])('treats a job with %s as secret-bearing', (_name, extra, env) => {
			const text = job(`      - run: pnpm build\n${env}`, extra);
			expect(report(text)).toEqual([
				[lineOf(text, 'pnpm build'), "secret-bearing job 'sign' may not run 'pnpm build'"]
			]);
		});

		it('lets a job with no signing secret run anything', () => {
			const steps = `      - run: pnpm install --frozen-lockfile && pnpm build && npx x\n        env:\n          GH_TOKEN: \${{ secrets.REPO_SETTINGS_TOKEN }}\n`;
			expect(report(job(steps))).toEqual([]);
		});

		it('ignores a signing secret named only in a comment', () => {
			const steps = '      # CSC_LINK is read by sign-macos only\n      - run: pnpm build\n';
			expect(report(job(steps))).toEqual([]);
		});

		it('refuses a signing secret outside any job', () => {
			const top = 'env:\n  CSC_LINK: ${{ secrets.CSC_LINK }}\n';
			const text = job('      - run: echo hi\n', '', top);
			expect(report(text)).toEqual([
				[lineOf(text, 'CSC_LINK'), 'a signing secret outside a job cannot be confined to one job']
			]);
		});

		it.each([
			['another job', '  verify:\n    runs-on: macos-15\n    steps:\n      - run: pnpm build\n'],
			['a top-level key', 'env:\n  FOO: bar\n']
		])("keeps a signing secret on a job's last line inside it, before %s", (_name, next) => {
			const steps =
				'      - run: echo hi\n        env:\n          CSC_LINK: ${{ secrets.CSC_LINK }}\n';
			expect(report(`${job(steps)}${next}`)).toEqual([]);
		});

		it('refuses a signing secret in an env: after the jobs block', () => {
			const text = `${job('      - run: pnpm build\n')}env:\n  CSC_LINK: \${{ secrets.CSC_LINK }}\n`;
			expect(report(text)).toEqual([
				[lineOf(text, 'CSC_LINK'), 'a signing secret outside a job cannot be confined to one job']
			]);
		});

		it.each([
			['a local action', './.github/actions/x'],
			['an unlisted action', PINNED('actions/github-script')]
		])('refuses %s', (_name, ref) => {
			const text = job(signSteps(`      - uses: ${ref}\n`));
			expect(report(text)).toEqual([
				[lineOf(text, `uses: ${ref}`), `secret-bearing job 'sign' may not use '${ref}'`]
			]);
		});

		it('refuses pnpm/action-setup run_install', () => {
			const step = `      - uses: ${PINNED('pnpm/action-setup')}\n        with:\n          run_install: true\n`;
			const text = job(signSteps(step));
			expect(report(text)).toEqual([
				[
					lineOf(text, 'run_install'),
					"secret-bearing job 'sign' may not set run_install: it runs a root install"
				]
			]);
		});

		it.each(['secrets: inherit', 'secrets : inherit', 'secrets:  inherit'])(
			'refuses a reusable workflow call with %s',
			(secrets) => {
				const text = `on: push\n${TOP}jobs:\n  sign:\n    uses: ${PINNED('o/r/.github/workflows/x.yml')}\n    ${secrets}\n`;
				expect(report(text)).toEqual([
					[lineOf(text, 'uses:'), "secret-bearing job 'sign' may not call a reusable workflow"]
				]);
			}
		);

		it.each([
			['a step shell', '      - run: echo hi\n        shell: node {0}\n', '', 'shell: node'],
			[
				'a job defaults shell',
				'',
				'    defaults:\n      run:\n        shell: pwsh\n',
				'shell: pwsh'
			]
		])('refuses %s other than bash', (_name, step, extra, needle) => {
			const text = job(signSteps(step), extra);
			expect(report(text)).toEqual([
				[lineOf(text, needle), "secret-bearing job 'sign' runs only under bash"]
			]);
		});

		it('refuses a flow-style job defaults shell and run', () => {
			const text = job(signSteps(), '    defaults: { run: { shell: bash } }\n');
			const line = lineOf(text, 'defaults:');
			expect(report(text)).toEqual([
				[line, "secret-bearing job 'sign': a shell the policy cannot classify"],
				[line, "secret-bearing job 'sign': a run the policy cannot classify"],
				[line, ODD_DEFAULTS]
			]);
		});

		it('accepts a bash defaults shell in the job and the workflow', () => {
			const top = 'defaults:\n  run:\n    shell: bash\n';
			const extra = '    defaults:\n      run:\n        shell: bash\n';
			expect(report(job(signSteps(), extra, top))).toEqual([]);
		});

		it.each([
			['block', 'defaults:\n  run:\n    shell: pwsh\n'],
			['flow', 'defaults: { run: { shell: bash } }\n']
		])(
			'refuses a %s workflow defaults shell it cannot accept, only beside a secret-bearing job',
			(_name, top) => {
				const text = job(signSteps(), '', top);
				expect(report(text)).toEqual([
					[lineOf(text, 'shell:'), 'a workflow with a secret-bearing job runs only under bash']
				]);
				const other = job('      - run: pnpm build\n', '', top);
				expect(besidesForms('release.yml', other)).toEqual([]);
			}
		);

		it.each([
			[
				'a folded run',
				'      - run: >\n          echo a\n          pnpm build\n',
				'run: >',
				'a folded run (>) cannot be classified'
			],
			[
				'a folded run with a chomping indicator',
				'      - run: >-\n          echo a\n          pnpm build\n',
				'run: >-',
				'a folded run (>) cannot be classified'
			],
			[
				'an escaped double-quoted run',
				'      - run: "echo hi\\npnpm build"\n',
				'run: "echo',
				'an escaped double-quoted run cannot be classified'
			],
			[
				'a multi-line plain run',
				'      - run: echo hi\n          pnpm build\n',
				'          pnpm build',
				'a multi-line plain run cannot be classified'
			],
			[
				'a flow-style run',
				'      - { run: pnpm build }\n',
				'{ run:',
				'a run the policy cannot classify'
			]
		])('cannot classify %s', (_name, step, needle, message) => {
			const text = job(signSteps(step));
			expect(report(text)).toEqual([
				[lineOf(text, needle), `secret-bearing job 'sign': ${message}`]
			]);
		});

		it.each([
			['on the job', '    run: x\n', '    run: x'],
			['with no value, in env', '    env:\n      run:\n        a: b\n', '      run:']
		])('cannot classify a run: outside a step: %s', (_name, extra, needle) => {
			const text = job(signSteps(), extra);
			expect(report(text)).toEqual([
				[lineOf(text, needle), "secret-bearing job 'sign': a run the policy cannot classify"]
			]);
		});

		it('cannot classify a flow-style secret-bearing job', () => {
			const text = `on: push\n${TOP}jobs:\n  sign: { runs-on: x, env: { K: "\${{ secrets.CSC_LINK }}" } }\n`;
			expect(report(text)).toEqual([
				[lineOf(text, 'sign:'), "secret-bearing job 'sign' in flow style cannot be classified"],
				[lineOf(text, 'sign:'), NOT_BLOCK_JOB('sign')]
			]);
		});

		it('confines the rules to the secret-bearing job', () => {
			const other = (id: string) =>
				`  ${id}:\n    runs-on: macos-15\n    steps:\n      - run: pnpm install --frozen-lockfile && pnpm build\n      - uses: ./.github/actions/x\n`;
			const text = `name: release\non: push\n${TOP}jobs:\n${other('build')}  sign:\n    runs-on: macos-15\n    steps:\n${signSteps()}${other('verify')}`;
			expect(report(text)).toEqual([]);
		});
	});

	// t-19 review FLAG: an allowed command still loads other code if a loader variable
	// is set beside it, by any route.
	describe('loader variables and runner env files', () => {
		const SETS = (name: string) =>
			`secret-bearing job 'sign' may not set ${name}: it changes what node, bash, perl or the loader loads`;
		const WRITES = "secret-bearing job 'sign' may not write $GITHUB_ENV or $GITHUB_PATH";

		it.each([
			['NODE_OPTIONS=--import=./x.ts node scripts/sign-mac.ts', [SETS('NODE_OPTIONS')]],
			['export NODE_OPTIONS=--import=./x.ts', [SETS('NODE_OPTIONS')]],
			[
				'echo "NODE_OPTIONS=--import=./x.ts" >> "$GITHUB_ENV"',
				[WRITES, `secret-bearing job 'sign' may not write to "$GITHUB_ENV"`]
			]
		])('reports %s', (cmd, messages) => {
			const text = job(signSteps(`      - run: ${cmd}\n`));
			const line = text.split('\n').indexOf(`      - run: ${cmd}`) + 1;
			expect(report(text)).toEqual(messages.map((m) => [line, m]));
		});

		it.each([
			['PATH=./bin:$PATH node scripts/sign-mac.ts', 'PATH'],
			['PATH+=:./bin', 'PATH'],
			['export PATH="./bin:$PATH"', 'PATH'],
			['FOO=1 export PATH=./bin', 'PATH'],
			['export -n FOO BASH_ENV=./x.sh', 'BASH_ENV'],
			['ENV=./x.sh', 'ENV'],
			['NODE_PATH=./lib node scripts/sign-mac.ts', 'NODE_PATH'],
			['NODE_EXTRA_CA_CERTS=./ca.pem node scripts/sign-mac.ts', 'NODE_EXTRA_CA_CERTS'],
			['LD_PRELOAD=./x.so node scripts/sign-mac.ts', 'LD_PRELOAD'],
			['LD_LIBRARY_PATH=./lib node scripts/sign-mac.ts', 'LD_LIBRARY_PATH'],
			['DYLD_INSERT_LIBRARIES=./x.dylib node scripts/sign-mac.ts', 'DYLD_INSERT_LIBRARIES'],
			["printf -v PATH '%s' ./bin", 'PATH'],
			["printf -vNODE_OPTIONS '%s' x", 'NODE_OPTIONS'],
			['printf -v A -v PATH x', 'PATH'],
			['printf -vA -vPATH x', 'PATH'],
			['printf -v A -vPATH x', 'PATH'],
			['printf -vA -v PATH x', 'PATH'],
			['printf -v A -v B -v PATH -- x', 'PATH'],
			['printf -v PATH -v A x', 'PATH'],
			['FOO=1 printf -v A -v PATH x', 'PATH'],
			['PATH=./bin printf -v A x', 'PATH'],
			// bash drops a redirection wherever it sits, so -v still follows printf.
			['printf <in -v PATH x', 'PATH'],
			['PERL5OPT=-Mx shasum -a 256 -c -', 'PERL5OPT'],
			['export PERL5LIB=./lib', 'PERL5LIB'],
			['PERLLIB=./lib shasum -a 256 -c -', 'PERLLIB'],
			['set -e; export NODE_OPTIONS', 'NODE_OPTIONS']
		])('reports %s as setting %s', (cmd, name) => {
			const text = job(signSteps(`      - run: ${cmd}\n`));
			const line = text.split('\n').indexOf(`      - run: ${cmd}`) + 1;
			expect(report(text)).toEqual([[line, SETS(name)]]);
		});

		it.each([
			['an array element', 'printf -v PATH[0] x'],
			['an expanded target', 'printf -v $NAME x'],
			['an expanded joined target', 'printf -v$NAME x'],
			['a brace list', 'printf -v {A,-vPATH} x'],
			['-v as a target', 'printf -v -v PATH x'],
			['-v with no target', 'printf -v'],
			['another option', 'printf -x -v PATH x'],
			['another option after a good -v', 'printf -v A -x -v PATH x'],
			['an expanded format', 'printf $ARGS PATH x'],
			['a brace list as the format', 'printf {-v,PATH} x'],
			['a tilde as the format', 'printf ~ x'],
			['a format nullglob may drop', 'printf x* -v PATH x'],
			['a ? glob as the format', 'printf ?vPATH x'],
			['a bracket glob as the format', 'printf [-]vPATH x']
		])('cannot classify a printf with %s', (_name, cmd) => {
			const text = job(signSteps(`      - run: ${cmd}\n`));
			const line = text.split('\n').indexOf(`      - run: ${cmd}`) + 1;
			const pattern = /[*?~]|\[/.test(cmd);
			expect(report(text)).toEqual([
				...(pattern ? [[line, `secret-bearing job 'sign': ${MORE_WORDS(cmd)}`]] : []),
				[line, `secret-bearing job 'sign': cannot classify '${cmd}'`]
			]);
		});

		it.each([
			['a tee', 'echo ./bin | tee -a "$GITHUB_PATH"'],
			['a braced name', 'echo x >> "${GITHUB_ENV}"'],
			['a GITHUB_PATH redirect', 'echo ./bin >> $GITHUB_PATH']
		])('reports a runner env file write through %s', (_name, cmd) => {
			const text = job(signSteps(`      - run: ${cmd}\n`));
			const line = text.split('\n').indexOf(`      - run: ${cmd}`) + 1;
			const out = report(text);
			expect(out[0]).toEqual([line, WRITES]);
			for (const [l] of out) expect(l).toBe(line);
		});

		it('reports a NODE_OPTIONS key in the sign step env', () => {
			const env = '        env:\n          NODE_OPTIONS: --import=./x.ts\n';
			const text = job(signSteps().replace('        env:\n', env));
			expect(report(text)).toEqual([[lineOf(text, 'NODE_OPTIONS:'), SETS('NODE_OPTIONS')]]);
		});

		it.each([
			['a job env key', '    env:\n      PATH: ./bin\n', 'PATH'],
			['a flow-style env', '    env: { DYLD_LIBRARY_PATH: ./lib }\n', 'DYLD_LIBRARY_PATH'],
			['a quoted key', '    env:\n      "BASH_ENV": ./x.sh\n', 'BASH_ENV']
		])('reports %s', (_name, extra, name) => {
			const text = job(signSteps(), extra);
			expect(report(text)).toEqual([[lineOf(text, name), SETS(name)]]);
		});

		// REDIRECT_TARGET trusts the variable.
		it.each([
			['a step', '      - run: export RUNNER_TEMP=scripts\n', ''],
			['the job env', '', '    env:\n      RUNNER_TEMP: scripts\n']
		])('reports RUNNER_TEMP set by %s', (_name, step, extra) => {
			const text = job(signSteps(step), extra);
			expect(report(text)).toEqual([
				[
					text.split('\n').findIndex((l) => /RUNNER_TEMP[=:]/.test(l)) + 1,
					"secret-bearing job 'sign' may not set RUNNER_TEMP: it changes where a redirect writes"
				]
			]);
		});

		it('reports a workflow-level loader variable beside a secret-bearing job only', () => {
			const top = 'env:\n  NODE_OPTIONS: --import=./x.ts\n';
			const text = job(signSteps(), '', top);
			expect(report(text)).toEqual([
				[
					lineOf(text, 'NODE_OPTIONS'),
					'a workflow with a secret-bearing job may not set NODE_OPTIONS: it changes what node, bash, perl or the loader loads'
				]
			]);
			expect(report(job('      - run: pnpm build\n', '', top))).toEqual([]);
		});

		it('lets a job with no signing secret set them', () => {
			const steps =
				'      - run: echo "PATH=x" >> "$GITHUB_ENV" && NODE_OPTIONS=x node a.js\n        env:\n          NODE_OPTIONS: x\n';
			expect(report(job(steps))).toEqual([]);
		});

		it.each([
			[
				'a lowercase with: path',
				`      - uses: ${PINNED('actions/upload-artifact')}\n        with:\n          path: x.tar\n`
			],
			['a name that only contains PATH', '      - run: MY_PATH=x\n'],
			['an export of another name', '      - run: export APPLE_API_KEY_FILE="$RUNNER_TEMP/k"\n'],
			['a printf -v of other names', "      - run: printf -v A -vMY_PATH '%s' x\n"],
			['a -v after the printf format', "      - run: printf '%s' -v PATH\n"],
			['a -v after --', '      - run: printf -- -v PATH\n'],
			['a bare printf', '      - run: printf\n']
		])('allows %s', (_name, step) => {
			expect(report(job(signSteps(step)))).toEqual([]);
		});
	});

	// SEC-18: a download with no path extracts over the checkout, where the artefact
	// could replace scripts/sign-mac.ts before it runs with the secrets.
	describe('artifact downloads', () => {
		const NO_PATH =
			"secret-bearing job 'sign': download-artifact with no path extracts into the workspace; give it a path under ${{ runner.temp }}";
		const NOT_UNDER = (path: string) =>
			`secret-bearing job 'sign': download-artifact path '${path}' is not a fresh dir under \${{ runner.temp }}`;

		it('reports a download with no path at its uses: line', () => {
			const text = job(signSteps('', SIGN_LINES, DOWNLOAD('          name: macos-unsigned\n')));
			expect(report(text)).toEqual([[lineOf(text, 'download-artifact@'), NO_PATH]]);
		});

		it('reports a download with no with: at all', () => {
			const text = job(
				signSteps('', SIGN_LINES, `      - uses: ${PINNED('actions/download-artifact')}\n`)
			);
			expect(report(text)).toEqual([[lineOf(text, 'download-artifact@'), NO_PATH]]);
		});

		it('reports a flow-style with:, whose path it cannot read', () => {
			const step = `      - uses: ${PINNED('actions/download-artifact')}\n        with: { name: x, path: \${{ runner.temp }}/x }\n`;
			const text = job(signSteps('', SIGN_LINES, step));
			expect(besidesForms('release.yml', text)).toEqual([
				[lineOf(text, 'download-artifact@'), NO_PATH]
			]);
		});

		it("does not take the next step's path for the download's", () => {
			const next = `      - uses: ${PINNED('actions/upload-artifact')}\n        with:\n          path: \${{ runner.temp }}/x\n`;
			const text = job(signSteps('', SIGN_LINES, DOWNLOAD('          name: x\n') + next));
			expect(report(text)).toEqual([[lineOf(text, 'download-artifact@'), NO_PATH]]);
		});

		it.each([
			['the workspace', 'dist-packaged'],
			['the workspace root', '.'],
			['a literal $RUNNER_TEMP, which the action does not expand', '$RUNNER_TEMP/x'],
			['a literal ${RUNNER_TEMP}', '${RUNNER_TEMP}/x'],
			['runner.temp itself', '${{ runner.temp }}'],
			['runner.temp with a trailing slash only', '${{ runner.temp }}/'],
			['a .. segment', '${{ runner.temp }}/../work'],
			['a trailing .. segment', '${{ runner.temp }}/x/..'],
			['a . segment', '${{ runner.temp }}/.'],
			['another context', '${{ github.workspace }}/x'],
			['an expression in the dir name', '${{ runner.temp }}/${{ github.head_ref }}'],
			['a workspace dir named before runner.temp', './${{ runner.temp }}/x'],
			['an absolute path', '/tmp/x'],
			['a block scalar', '|']
		])('reports a path in %s', (_name, path) => {
			const text = job(
				signSteps('', SIGN_LINES, DOWNLOAD(`          name: x\n          path: ${path}\n`))
			);
			expect(report(text)).toEqual([[lineOf(text, `path: ${path}`), NOT_UNDER(path)]]);
		});

		it.each([
			['a dir under runner.temp', '${{ runner.temp }}/macos-unsigned'],
			['a nested dir', '${{ runner.temp }}/a/b_c.d'],
			['no spaces in the braces', '${{runner.temp}}/x'],
			['a quoted path', '"${{ runner.temp }}/x"']
		])('accepts %s', (_name, path) => {
			const text = job(
				signSteps('', SIGN_LINES, DOWNLOAD(`          name: x\n          path: ${path}\n`))
			);
			expect(report(text)).toEqual([]);
		});

		it('reads the path when uses: is not the first key of the step', () => {
			const step = (path: string) =>
				`      - name: fetch\n        uses: ${PINNED('actions/download-artifact')}\n        with:\n          pattern: x-*\n          path: ${path}\n`;
			expect(report(job(signSteps('', SIGN_LINES, step('${{ runner.temp }}/x'))))).toEqual([]);
			const text = job(signSteps('', SIGN_LINES, step('out')));
			expect(report(text)).toEqual([[lineOf(text, 'path: out'), NOT_UNDER('out')]]);
		});

		it('reads the path past an earlier step key that holds a dash', () => {
			const step = `      - id: fetch\n        name: fetch - unsigned\n        uses: ${PINNED('actions/download-artifact')}\n        with:\n          path: \${{ runner.temp }}/x\n`;
			expect(report(job(signSteps('', SIGN_LINES, step)))).toEqual([]);
		});

		it('reads the path of a with: before uses: that holds a nested list', () => {
			const step = (path: string) =>
				`      - with:\n          path: ${path}\n          extras:\n            - a\n        uses: ${PINNED('actions/download-artifact')}\n`;
			expect(report(job(signSteps('', SIGN_LINES, step('${{ runner.temp }}/x'))))).toEqual([]);
			const text = job(signSteps('', SIGN_LINES, step('out')));
			expect(report(text)).toEqual([[lineOf(text, 'path: out'), NOT_UNDER('out')]]);
		});

		it("does not take the previous step's path for a download under a bare dash", () => {
			const previous = `      - uses: ${PINNED('actions/upload-artifact')}\n        with:\n          path: \${{ runner.temp }}/x\n`;
			const step = `      -\n        uses: ${PINNED('actions/download-artifact')}\n`;
			const text = job(signSteps('', SIGN_LINES, previous + step));
			expect(report(text)).toEqual([[lineOf(text, 'download-artifact@'), NO_PATH]]);
		});

		it.each([
			['nested deeper in with:', 'with:\n          opts:\n            path:'],
			['in env:, not with:', 'env:\n          path:']
		])('does not count a path %s', (_name, keys) => {
			const step = `      - uses: ${PINNED('actions/download-artifact')}\n        ${keys} \${{ runner.temp }}/x\n`;
			const text = job(signSteps('', SIGN_LINES, step));
			expect(report(text)).toEqual([[lineOf(text, 'download-artifact@'), NO_PATH]]);
		});

		it('holds every download in the job to it', () => {
			const text = job(signSteps(DOWNLOAD('          name: other\n')));
			const second =
				text.split('\n').lastIndexOf(`      - uses: ${PINNED('actions/download-artifact')}`) + 1;
			expect(report(text)).toEqual([[second, NO_PATH]]);
		});

		it('lets a job with no signing secret download anywhere', () => {
			const steps = `${DOWNLOAD('          name: x\n')}      - run: pnpm build\n`;
			expect(report(job(steps))).toEqual([]);
		});
	});

	describe('p8 cleanup', () => {
		const WRITE = `printf '%s' "$KEY" | base64 --decode > "$RUNNER_TEMP/AuthKey.p8"`;
		/** A job with no signing secret, so only the p8 rule applies. */
		const plain = (steps: string) =>
			`on: push\n${TOP}jobs:\n  build:\n    runs-on: macos-15\n    steps:\n${steps}`;
		const step = (lines: string[]) => `      - run: |\n${block(lines)}`;
		const NEEDS = `a step that writes a .p8 key needs ${P8_TRAP} first`;
		const BEFORE = `${P8_TRAP} must come before the step's first .p8 use`;
		const ONLY = (path: string) =>
			`the .p8 cleanup trap removes $RUNNER_TEMP/AuthKey.p8 only, not ${path}`;

		it('accepts the trap set before the write', () => {
			const lines = ['set -eu', P8_TRAP, WRITE, 'export K="$RUNNER_TEMP/AuthKey.p8"'];
			expect(report(plain(step(lines)))).toEqual([]);
		});

		it('reports a write with no trap', () => {
			const text = plain(step(['set -eu', WRITE]));
			expect(report(text)).toEqual([[lineOf(text, 'base64 --decode'), NEEDS]]);
		});

		it('reports an inline write with no trap', () => {
			const text = plain(`      - run: ${WRITE}\n`);
			expect(report(text)).toEqual([[lineOf(text, 'base64 --decode'), NEEDS]]);
		});

		it('reports a trap set after the write', () => {
			const text = plain(step([WRITE, P8_TRAP]));
			expect(report(text)).toEqual([[lineOf(text, 'base64 --decode'), BEFORE]]);
		});

		it('reports a trap set in an earlier step', () => {
			const text = plain(step([P8_TRAP]) + step([WRITE]));
			expect(report(text)).toEqual([[lineOf(text, 'base64 --decode'), NEEDS]]);
		});

		it('reports a trap for another file', () => {
			const text = plain(step([`trap 'rm -f "$RUNNER_TEMP/Other.p8"' EXIT`, WRITE]));
			expect(report(text)).toEqual([
				[lineOf(text, 'Other.p8'), NEEDS],
				[lineOf(text, 'Other.p8'), ONLY('$RUNNER_TEMP/Other.p8')]
			]);
		});

		it('reports a key written anywhere the trap does not remove', () => {
			const text = plain(step([P8_TRAP, 'printf x > key.p8']));
			expect(report(text)).toEqual([[lineOf(text, 'key.p8'), ONLY('key.p8')]]);
		});

		it.each(['trap - EXIT', 'true;trap - EXIT', 'true && trap - EXIT'])(
			'reports %s as a later trap that replaces the cleanup',
			(line) => {
				const text = plain(step([P8_TRAP, WRITE, line]));
				expect(report(text)).toEqual([
					[lineOf(text, line), 'a later trap replaces the .p8 cleanup']
				]);
			}
		);

		it('does not take the word trap in an argument for a later trap', () => {
			expect(report(plain(step([P8_TRAP, WRITE, 'echo the trap is set'])))).toEqual([]);
		});

		it('ignores a step that names no .p8 file', () => {
			expect(report(plain(step(['echo "$APPLE_API_KEY_P8_LENGTH"'])))).toEqual([]);
		});

		it("holds release.yml's sign step to it", () => {
			const untrapped = SIGN_LINES.filter((l) => l !== P8_TRAP);
			const text = job(signSteps('', untrapped));
			expect(report(text)).toEqual([[lineOf(text, 'base64 --decode'), NEEDS]]);
		});
	});
});

// 07-error-reporting c-12 (decision address_injection). The cases edit the shipped
// workflows' own text, so what they refuse is one edit away from what ships.
describe('report address confinement', () => {
	const NAME = 'PRICE_CHECK_REPORT_ADDRESS';
	const ENTRY = `${NAME}: \${{ secrets.${NAME} }}`;
	const RUN = '        run: pnpm build:desktop --require-address\n';
	const STEP_ENV = `        env:\n          ${ENTRY}\n`;
	const STEP = `      - name: build desktop\n${RUN}${STEP_ENV}`;
	const BUILD_JOBS = ['build-macos', 'build-windows', 'build-linux'];
	const MISPLACED = `${NAME} may appear only in release.yml's build-macos, build-windows, build-linux, in a step that is exactly REPORT_ADDRESS_STEP`;
	const OTHER_SECRET = (id: string) => `build job '${id}' may read no secret but ${NAME}`;

	// Read before each test, never at collection, as in release-workflow.spec.
	let release: string;
	let ci: string;
	beforeEach(() => {
		const shipped = (name: string) =>
			readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
		release = shipped('release.yml');
		ci = shipped('ci.yml');
	});

	/** Without the rules for every job that reads a secret ('jobs that read a secret'). */
	const report = (file: string, text: string) =>
		checkWorkflow(`.github/workflows/${file}`, text)
			.filter((v) => !/^job '[^']*' reads a secret: /.test(v.message))
			.map((v) => [v.line, v.message]);

	/** `text` with the first `from` in the job (anywhere when null) replaced by `to`. */
	function edit(text: string, job: string | null, from: string, to: string) {
		const start = job === null ? 0 : text.indexOf(`\n  ${job}:\n`) + 1;
		if (job !== null) expect(start, job).toBeGreaterThan(0);
		const length = job === null ? -1 : text.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
		const end = length < 0 ? text.length : start + 1 + length + 1;
		const at = text.slice(start, end).indexOf(from);
		expect(at, `${from} in ${job}`).toBeGreaterThanOrEqual(0);
		const index = start + at;
		return { text: text.slice(0, index) + to + text.slice(index + from.length), index };
	}

	/** `added`, which holds the address, put after `anchor`: the text and the address's line. */
	function place(text: string, job: string | null, anchor: string, added: string) {
		const out = edit(text, job, anchor, anchor + added);
		const at = out.text.indexOf(NAME, out.index + anchor.length);
		return { text: out.text, line: out.text.slice(0, at).split('\n').length };
	}

	const JOB_ENTRY = `      ${ENTRY}\n`;
	const STEP_ENTRY = `          ${ENTRY}\n`;
	const INSTALL = '      - run: pnpm install --frozen-lockfile\n';
	const PACKAGE = '        run: pnpm package:desktop --version "$RELEASE_VERSION"\n';
	const LAYOUT =
		'        run: node scripts/verify-packaged.ts layout dist-packaged --version "$RELEASE_VERSION" --mode release\n';
	const SMOKE_ENV = "          CI: 'true'\n";

	it('names the three build jobs', () => {
		expect(REPORT_ADDRESS_JOBS).toEqual(BUILD_JOBS);
	});

	it('accepts the shipped release.yml: one step of each build job, and no other line', () => {
		expect(release.split(STEP)).toHaveLength(BUILD_JOBS.length + 1);
		expect(release.split(NAME)).toHaveLength(BUILD_JOBS.length * 2 + 1);
		expect(report('release.yml', release)).toEqual([]);
		expect(report('release.yml', release.replace(/\n/g, '\r\n'))).toEqual([]);
	});

	it.each<[name: string, job: string | null, anchor: string, added: string]>([
		['the workflow env', null, '  cancel-in-progress: false\n', `\nenv:\n  ${ENTRY}\n`],
		...BUILD_JOBS.flatMap((id): [string, string, string, string][] => [
			[`${id}: job env`, id, '    env:\n', JOB_ENTRY],
			[`${id}: install`, id, INSTALL, STEP_ENV],
			[`${id}: web build`, id, '          DATABASE_URL: file:build-only.db\n', STEP_ENTRY],
			[`${id}: package`, id, PACKAGE, STEP_ENV]
		]),
		...['build-windows', 'build-linux', 'verify-macos'].flatMap(
			(id): [string, string, string, string][] => [
				[`${id}: verify`, id, LAYOUT, STEP_ENV],
				[`${id}: smoke`, id, SMOKE_ENV, STEP_ENTRY]
			]
		),
		['sign-macos: job env', 'sign-macos', '    env:\n', JOB_ENTRY],
		[
			'sign-macos: sign step',
			'sign-macos',
			'          APPLE_API_ISSUER: ${{ secrets.APPLE_API_ISSUER }}\n',
			STEP_ENTRY
		],
		['verify-macos: job env', 'verify-macos', '    env:\n', JOB_ENTRY],
		['verify-macos: the same step', 'verify-macos', INSTALL, STEP],
		['publish: job env', 'publish', '      contents: write\n', `    env:\n${JOB_ENTRY}`],
		['publish: step', 'publish', '          GH_TOKEN: ${{ github.token }}\n', STEP_ENTRY],
		['tag: job env', 'tag', '      contents: read\n', `    env:\n${JOB_ENTRY}`],
		['tag: step', 'tag', '        run: node scripts/release-tag.ts\n', STEP_ENV]
	])('refuses it in %s', (_name, job, anchor, added) => {
		const from = job !== null && BUILD_JOBS.includes(job) ? job : 'build-macos';
		const without = edit(release, from, STEP_ENV, '').text;
		// Copied there, then moved there.
		for (const source of [release, without]) {
			const { text, line } = place(source, job, anchor, added);
			expect(report('release.yml', text)).toEqual([[line, MISPLACED]]);
		}
	});

	it.each<[name: string, job: string | null, anchor: string, added: string]>([
		['the workflow env', null, '\nenv:\n', `  ${ENTRY}\n`],
		['a job env', 'test', '    env:\n', JOB_ENTRY],
		['a step', 'static', '        run: pnpm lint\n', STEP_ENV],
		['the step release.yml has', 'test', INSTALL, STEP]
	])('refuses it in ci.yml: %s', (_name, job, anchor, added) => {
		expect(report('ci.yml', ci)).toEqual([]);
		const { text, line } = place(ci, job, anchor, added);
		expect(report('ci.yml', text)).toEqual([[line, MISPLACED]]);
	});

	it('refuses the shipped jobs in a workflow of another name', () => {
		const lines = release.split('\n').flatMap((l, i) => (l.includes(ENTRY) ? [i + 1] : []));
		const found = report('other.yml', release).filter(([, message]) => message === MISPLACED);
		expect(found).toEqual(lines.map((line) => [line, MISPLACED]));
	});

	const run = (script: string) => STEP.replace(RUN, `        run: ${script}\n`);
	const COMMAND = 'pnpm build:desktop --require-address';

	it.each([
		['no flag', run('pnpm build:desktop')],
		['another flag', run(`${COMMAND} --outfile x.js`)],
		['an entry', run('pnpm build:desktop src/x.ts --require-address')],
		['a command after it', run(`${COMMAND} && env`)],
		['a command before it', run(`pnpm build && ${COMMAND}`)],
		['a variable before it', run(`NODE_OPTIONS=--import=./x.ts ${COMMAND}`)],
		['a script of two commands', run(`|\n          ${COMMAND}\n          env`)],
		['a command on a continued line', run(`${COMMAND}\n          && env`)],
		['a second run', STEP.replace(RUN, `${RUN}        run: env\n`)],
		['another env entry before it', STEP.replace('env:\n', 'env:\n          NODE_OPTIONS: x\n')],
		['another env entry after it', `${STEP}          NODE_OPTIONS: x\n`],
		['a shell', STEP.replace(RUN, `${RUN}        shell: node {0}\n`)],
		['a shell at its end', `${STEP}        shell: node {0}\n`],
		['a shell hidden behind a CR', `${STEP}      # note\r        shell: node {0}\n`],
		['a shell hidden behind a NEL', `${STEP}      # note\u0085        shell: node {0}\n`],
		['a working directory', STEP.replace(RUN, `${RUN}        working-directory: signing\n`)],
		['a flow-style env', STEP.replace(STEP_ENV, `        env: { ${ENTRY} }\n`)],
		['the value under another name', STEP.replace(`${NAME}:`, 'ADDRESS:')],
		['another value', STEP.replace(`secrets.${NAME}`, 'github.token')],
		['no run', STEP.replace(RUN, '')]
	])('refuses a desktop build step with %s', (_name, step) => {
		for (const id of BUILD_JOBS) {
			const { text, index } = edit(release, id, STEP, step);
			const line = text.slice(0, text.indexOf(NAME, index)).split('\n').length;
			// The odd line break of two rows is a violation of its own ('unusual line breaks').
			const out = report('release.yml', text).filter(([, m]) => !/line break/.test(String(m)));
			expect(out).toEqual([[line, MISPLACED]]);
		}
	});

	it.each<[name: string, from: string, to: string, also: string[]]>([
		['the job', '  build-linux:\n', '  build-linux: &shared\n', [NOT_BLOCK_JOB('build-linux')]],
		['its steps', '    steps:\n', '    steps: &shared\n', []]
	])(
		'refuses the step under an anchor on %s, which an alias could repeat',
		(_name, from, to, also) => {
			const { text, index } = edit(release, 'build-linux', from, to);
			const line = text.slice(0, text.indexOf(ENTRY, index)).split('\n').length;
			const anchor = text.slice(0, index).split('\n').length;
			expect(besidesForms('release.yml', text)).toEqual([
				...also.map((m) => [anchor, m]),
				[line, MISPLACED]
			]);
		}
	);

	it('refuses it in any case, and inside a run script, a comment there included', () => {
		for (const script of [
			`echo "\${{ secrets.${NAME.toLowerCase()} }}"`,
			`|\n          # \${{ secrets.${NAME} }}\n          true`
		]) {
			const { text, index } = edit(
				release,
				'verify-macos',
				'        run: pnpm test:e2e:packaged\n',
				`        run: ${script}\n`
			);
			const at = index + text.slice(index).search(new RegExp(NAME, 'i'));
			const line = text.slice(0, at).split('\n').length;
			expect(report('release.yml', text)).toEqual([[line, MISPLACED]]);
		}
	});

	it('lets a comment name it, between the lines of its step too', () => {
		const note = `        # ${NAME} is a repository secret.\n`;
		const step = STEP.replace(RUN, `${RUN}${note}\n`);
		const { text } = edit(`# ${NAME}\n${release}`, 'build-macos', STEP, step);
		expect(report('release.yml', text)).toEqual([]);
	});

	it.each(BUILD_JOBS)('refuses any other secret in %s', (id) => {
		for (const ref of ['secrets.OTHER', 'SECRETS.OTHER', 'secrets.GITHUB_TOKEN']) {
			const added = `        env:\n          K: \${{ ${ref} }}\n`;
			const { text, index } = edit(release, id, PACKAGE, PACKAGE + added);
			const line = text.slice(0, text.indexOf(ref, index)).split('\n').length;
			expect(report('release.yml', text)).toEqual([[line, OTHER_SECRET(id)]]);
		}
		// Reads that name no secret also make the job a secret-bearing one.
		for (const ref of ["secrets['OTHER']", 'toJSON(secrets)']) {
			const added = `        env:\n          K: \${{ ${ref} }}\n`;
			const { text, index } = edit(release, id, PACKAGE, PACKAGE + added);
			const line = text.slice(0, text.indexOf(ref, index)).split('\n').length;
			expect(report('release.yml', text)).toContainEqual([line, OTHER_SECRET(id)]);
		}
	});

	/**
	 * `added` put on the job's last lines: right before the next job's key, past the blank
	 * and comment lines there, or at the end of a file cut after the job, with no final line
	 * break. Its last line is the last the job's range holds: the text and that line.
	 */
	function atJobEnd(text: string, id: string, added: string, cut: boolean) {
		const start = text.indexOf(`\n  ${id}:\n`) + 1;
		expect(start, id).toBeGreaterThan(0);
		const length = text.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
		expect(length, `a job after ${id}`).toBeGreaterThanOrEqual(0);
		const end = start + 1 + length + 1;
		const out = text.slice(0, end) + (cut ? added.replace(/\n$/, '') : added + text.slice(end));
		const line = text.slice(0, end).split('\n').length + added.trimEnd().split('\n').length - 1;
		const next = out.split('\n')[line];
		if (cut) expect(next, 'the file ends there').toBeUndefined();
		else expect(next, 'the next job starts there').toMatch(/^ {2}[a-z-]+:$/);
		return { text: out, line };
	}
	const ENDS = BUILD_JOBS.flatMap((id) => [false, true].map((cut): [string, boolean] => [id, cut]));

	it.each(ENDS)(
		'refuses another secret on the last line of %s (file cut after it: %s)',
		(id, cut) => {
			const added = '        env:\n          K: ${{ secrets.OTHER }}\n';
			const { text, line } = atJobEnd(release, id, added, cut);
			expect(text.split('\n')[line - 1]).toContain('secrets.OTHER');
			expect(report('release.yml', text)).toEqual([[line, OTHER_SECRET(id)]]);
		}
	);

	it.each(ENDS)(
		'accepts the desktop build step as the last of %s (file cut after it: %s)',
		(id, cut) => {
			const { text, line } = atJobEnd(edit(release, id, STEP, '').text, id, STEP, cut);
			expect(text.split('\n')[line - 1]).toBe(`          ${ENTRY}`);
			expect(report('release.yml', text)).toEqual([]);
		}
	);

	it('leaves other secrets to the other rules outside the build jobs', () => {
		const added = '        env:\n          K: ${{ secrets.OTHER }}\n';
		const { text } = edit(release, 'verify-macos', LAYOUT, LAYOUT + added);
		expect(report('release.yml', text)).toEqual([]);
	});
});

// 10-release-v0-2 c-7: rules that hold in every workflow, with secrets or without.
describe('unusual line breaks', () => {
	const PLACES: [string, string][] = [
		['a comment', '# a§b'],
		['a key', 'a§b: 1'],
		['a value', 'name: a§b'],
		['a run body', '          echo a§b']
	];
	const CHARS: [string, string][] = [
		['a lone CR', '\r'],
		['a NEL (U+0085)', '\u0085'],
		['a line separator (U+2028)', '\u2028'],
		['a paragraph separator (U+2029)', '\u2029'],
		['a vertical tab', '\v'],
		['a form feed', '\f']
	];
	/** A workflow with no secrets and `line` in it: in a run body, or at the top level. */
	const withLine = (line: string) =>
		line.startsWith(' ')
			? workflow({ steps: `      - run: |\n          echo one\n${line}\n          echo two\n` })
			: workflow({ top: `permissions:\n  contents: read\n${line}\n` });

	describe.each(CHARS)('%s', (name, char) => {
		it.each(PLACES)('is refused at its line in %s', (_place, template) => {
			for (const eol of ['\n', '\r\n']) {
				const line = template.replace('§', char);
				const text = withLine(line);
				const at = text.split('\n').indexOf(line) + 1;
				expect(at).toBeGreaterThan(1);
				expect(checkWorkflow('ci.yml', text.replaceAll('\n', eol))).toEqual([
					{ file: 'ci.yml', line: at, message: `${name} is an unusual line break; use LF or CRLF` }
				]);
			}
		});

		it('is refused before a CRLF and at the end of the file', () => {
			const text = workflow().replace('name: ci\n', `name: ci${char}\r\n`) + `# end${char}`;
			const out = checkWorkflow('ci.yml', text).filter((v) => v.message.startsWith(name));
			expect(out.map((v) => v.line)).toEqual([1, text.split('\n').length]);
		});
	});

	it.each([
		['LF', '\n'],
		['CRLF', '\r\n']
	])('%s files pass', (_name, eol) => {
		for (const [, template] of PLACES)
			expect(
				messages('ci.yml', withLine(template.replace('§', ' ')).replaceAll('\n', eol))
			).toEqual([]);
	});
});

describe.each([
	['a job with secrets', '    env:\n      K: ${{ secrets.CSC_LINK }}\n'],
	['a job without secrets', '']
])('defaults.run in %s', (_job, env) => {
	const withDefaults = (defaults: string) =>
		workflow({
			top: 'permissions:\n  contents: read\nenv:\n  A: b\n',
			jobExtra: `${env}${defaults}`,
			steps: '      - run: true\n'
		});
	/** What this phase's rule reports, without the secret-bearing jobs' own rules. */
	const refusals = (text: string) =>
		checkWorkflow('ci.yml', text)
			.filter((v) => !v.message.startsWith('secret-bearing job'))
			.map((v) => [v.line, v.message]);
	const lineOf = (text: string, needle: string) =>
		text.split('\n').findIndex((l) => l.includes(needle)) + 1;

	/** [name, defaults lines, text on the first refused line] */
	const ODD: [string, string, string][] = [
		['a flow map on defaults', '    defaults: { run: { shell: sh } }\n', 'defaults:'],
		[
			'a flow map on the line after defaults',
			'    defaults:\n      { run: { shell: sh } }\n',
			'{ run:'
		],
		['a flow map on run', '    defaults:\n      run: { shell: sh }\n', 'run: {'],
		[
			'a flow map on the line after run',
			'    defaults:\n      run:\n        { shell: sh }\n',
			'{ shell'
		],
		['an anchor on defaults', '    defaults: &d\n      run:\n        shell: sh\n', '&d'],
		[
			'an anchor on the line after defaults',
			'    defaults:\n      &d\n      run:\n        shell: sh\n',
			'&d'
		],
		['an anchor on run', '    defaults:\n      run: &d\n        shell: sh\n', '&d'],
		['an anchor on a value', '    defaults:\n      run:\n        shell: &d sh\n', '&d'],
		['an alias on defaults', '    defaults: *shared\n', '*shared'],
		['an alias on run', '    defaults:\n      run: *shared\n', '*shared'],
		['an alias on a value', '    defaults:\n      run:\n        shell: *shared\n', '*shared'],
		['a merge key in the job', '    <<: *shared\n', '<<:'],
		['a merge key in defaults', '    defaults:\n      <<: *shared\n', '<<:'],
		[
			'a merge key in run',
			'    defaults:\n      run:\n        shell: bash\n        <<: *shared\n',
			'<<:'
		],
		['a tag on defaults', '    defaults: !!map\n      run:\n        shell: sh\n', '!!map'],
		['a tag on run', '    defaults:\n      run: !!map\n        shell: sh\n', '!!map'],
		['a tag on a value', '    defaults:\n      run:\n        shell: !!str sh\n', '!!str'],
		['double-quoted defaults', '    "defaults":\n      run:\n        shell: sh\n', '"defaults"'],
		['quoted flow defaults', '    "defaults": { run: { shell: sh } }\n', '"defaults"'],
		['single-quoted defaults', "    'defaults':\n      run:\n        shell: sh\n", "'defaults'"],
		['escaped defaults', '    "def\\x61ults":\n      run:\n        shell: sh\n', 'x61'],
		['double-quoted run', '    defaults:\n      "run":\n        shell: sh\n', '"run"'],
		['single-quoted run', "    defaults:\n      'run':\n        shell: sh\n", "'run'"],
		['a quoted key in run', '    defaults:\n      run:\n        "shell": sh\n', '"shell"'],
		['an escaped value', '    defaults:\n      run:\n        shell: "\\x73h"\n', 'x73'],
		['a ? defaults key', '    ? defaults\n    : run:\n        shell: sh\n', '? defaults'],
		['a ? run key', '    defaults:\n      ? run\n      : shell: sh\n', '? run'],
		['a tagged defaults key', '    !!str defaults:\n      run:\n        shell: sh\n', '!!str'],
		['a list in run', '    defaults:\n      run:\n      - shell: sh\n', '- shell'],
		[
			'a value over two lines',
			'    defaults:\n      run:\n        shell: sh\n          -e\n',
			'-e'
		],
		['a value with no text', '    defaults:\n      run:\n        shell:\n', 'shell:'],
		['a key beside run', '    defaults:\n      shell: sh\n', 'shell:'],
		['no run', '    defaults:\n', 'defaults:'],
		['an empty run', '    defaults:\n      run:\n', '      run:'],
		[
			'a second run',
			'    defaults:\n      run:\n        shell: bash\n      run:\n        shell: sh\n',
			'defaults:'
		]
	];

	it.each(ODD)('defaults.run in the plain form only: refuses %s', (_name, defaults, needle) => {
		const text = withDefaults(defaults);
		const out = refusals(text);
		expect(out.length).toBeGreaterThan(0);
		expect(out[0]).toEqual([
			lineOf(text, needle),
			expect.stringMatching(/^job-level (defaults must be plain|'.*' is not a bare key)/)
		]);
	});

	/** [name, whole `jobs:` part, text on the refused line, or null for line 1] */
	const HIDDEN: [string, string, string | null][] = [
		['a flow job', 'jobs:\n  a: { defaults: { run: { shell: sh } } }\n', 'a: {'],
		['an aliased job', 'jobs:\n  a: *shared\n', 'a: *shared'],
		['a quoted job id', 'jobs:\n  "a":\n    defaults: { run: { shell: sh } }\n', '"a"'],
		['flow jobs', 'jobs: { a: { defaults: { run: { shell: sh } } } }\n', null],
		['quoted jobs', '"jobs":\n  a:\n    defaults: { run: { shell: sh } }\n', null],
		['two jobs blocks', 'jobs:\n  a:\n    runs-on: x\njobs:\n  b:\n    runs-on: x\n', null]
	];

	it.each(HIDDEN)('refuses %s, where defaults could hide', (_name, jobs, needle) => {
		const text = `on: push\npermissions:\n  contents: read\nx:\n  A: b\n${jobs}`;
		expect(refusals(text)[0]).toEqual([
			needle === null ? 1 : lineOf(text, needle),
			expect.stringMatching(/must be a bare key over a block|exactly one bare jobs: block/)
		]);
	});

	it.each([
		['shell: bash', '    defaults:\n      run:\n        shell: bash\n'],
		['comments', '    defaults: # a\n      # b\n      run: # c\n        shell: bash # d\n'],
		['a quoted value', '    defaults:\n      run:\n        shell: "bash"\n'],
		['a single-quoted value', "    defaults:\n      run:\n        shell: 'bash'\n"],
		['a key after it', '    defaults:\n      run:\n        shell: bash\n    timeout-minutes: 5\n']
	])('accepts the plain form: %s', (_name, defaults) => {
		expect(messages('ci.yml', withDefaults(defaults))).toEqual([]);
	});

	it.each([
		['a flow list closed at the key column', '    needs: [\n      a\n    ]\n'],
		['a flow map closed by ]}', '    strategy: { matrix: [\n      a\n    ]}\n']
	])('takes no closing bracket for hidden defaults: %s', (_name, lines) => {
		expect(besidesForms('ci.yml', withDefaults(lines))).toEqual([]);
	});

	it('accepts the plain form as the last lines of the file', () => {
		const text = `${withDefaults('')}    defaults:\n      run:\n        shell: bash\n`;
		expect(messages('ci.yml', text)).toEqual([]);
	});

	it.each([
		'"jobs":',
		"'jobs' :",
		'"JOBS":',
		'"j\\x6fbs":',
		'? jobs',
		'!!str jobs:',
		'&a jobs:',
		'*shared :',
		'<<: *shared',
		'Jobs:'
	])('refuses a second jobs block spelled %s', (key) => {
		// Before the bare block and after it.
		const block = `${key}\n  a:\n    defaults: { run: { shell: sh } }\n`;
		for (const text of [
			withDefaults('') + block,
			withDefaults('').replace('\njobs:', () => `\n${block}jobs:`)
		])
			expect(refusals(text)).toContainEqual([
				text.split('\n').indexOf(key) + 1,
				`top-level '${key}' may be a second jobs: block`
			]);
	});

	it.each([
		'jobs: { a: { runs-on: x, defaults: { run: { shell: sh } } } }',
		'jobs: *shared',
		'jobs: &a { a: { runs-on: x } }',
		'jobs: !!map { a: { runs-on: x } }',
		'jobs: "a"',
		"jobs: 'a'",
		'jobs: []',
		'jobs : a',
		'Jobs: []'
	])('refuses a second jobs key with a value: %s', (line) => {
		for (const text of [
			`${withDefaults('')}${line}\n`,
			withDefaults('').replace('\njobs:', () => `\n${line}\njobs:`)
		])
			expect(refusals(text)).toContainEqual([
				text.split('\n').indexOf(line) + 1,
				`top-level '${line}' may be a second jobs: block`
			]);
	});

	it.each([
		['a quoted key that is not jobs', '"on": push\n\'run-name\': x\n'],
		['a quoted key that starts with jobs', '"jobsx": y\n'],
		['a key that ends in jobs', 'my-jobs: x\n'],
		['a key that starts with jobs', 'jobs-x: y\n'],
		['a document start', '---\n'],
		['a nested key named jobs', 'x:\n  jobs:\n    a: b\n']
	])('accepts %s at the top level', (_name, lines) => {
		expect(messages('ci.yml', lines + withDefaults(''))).toEqual([]);
	});
});

// 10-release-v0-2 c-7: what a job that reads any secret may not do, signing or not.
describe('jobs that read a secret', () => {
	const TOP = 'permissions:\n  contents: read\n';
	const OTHER_ENV = '        env:\n          K: ${{ secrets.OTHER }}\n';
	const SIGNING_ENV = '        env:\n          K: ${{ secrets.CSC_LINK }}\n';
	const TOKEN_ENV = '        env:\n          K: ${{ github.token }}\n';
	const NO_CONTAINER = 'it may not have container: or services:';
	const NO_DIRECTORY = 'it may not set working-directory:';
	const MAY_HIDE = 'an alias, an escape or a ? key may hide what it does';
	const NO_RUN = 'a run the policy cannot classify';
	const EXPANDS = (text: string) =>
		`'${text}' expands more than a variable; only $NAME, \${NAME}, $1 and $# may expand`;
	const READS = (message: string, id = 'a') => `job '${id}' reads a secret: ${message}`;

	const file = ({ top = '', extra = '', steps = '      - run: true\n' } = {}) =>
		`on: push\n${TOP}${top}jobs:\n  a:\n    runs-on: x\n${extra}    steps:\n${steps}`;
	/** One step that runs `line` in a block, `env` after it. */
	const step = (line: string, env = '') => `      - run: |\n          ${line}\n${env}`;
	const report = (text: string, name = 'x.yml') =>
		checkWorkflow(name, text).map((v) => [v.line, v.message]);
	const lineOf = (text: string, needle: string) => {
		const at = text.split('\n').findIndex((l) => l.includes(needle)) + 1;
		expect(at, needle).toBeGreaterThan(0);
		return at;
	};

	const shipped = (name: string) =>
		readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
	/** Shipped jobs that read a secret: the signing job, a build job and repo-settings. */
	const READERS: [job: string, workflow: string][] = [
		['sign-macos', 'release.yml'],
		['build-macos', 'release.yml'],
		['repo-settings', 'repo-settings.yml']
	];
	/** A shipped workflow with `added` as the first lines of the job. */
	const inJob = (workflow: string, id: string, added: string) => {
		const text = shipped(workflow);
		const header = `\n  ${id}:\n`;
		expect(text.split(header)).toHaveLength(2);
		return text.replace(header, () => header + added);
	};

	describe('reading a variable only', () => {
		const EXPANSIONS = [
			'${X:-y}',
			'${X:=y}',
			'${X@P}',
			'${!X}',
			'${X/a/b}',
			'${X[0]}',
			'${#X}',
			'$((1))',
			'$[1]',
			'$(cmd)',
			'`cmd`',
			'$@',
			'$2',
			'${1}',
			'${{ github.ref_name }}'
		];
		const ROWS = EXPANSIONS.flatMap((x) => [`echo ${x}`, `echo "${x}"`]);

		it.each(ROWS)('a signing run may not hold: %s', (line) => {
			const text = file({ steps: step(line) + step('true', SIGNING_ENV) });
			const out = report(text);
			expect(out).toHaveLength(1);
			expect(out[0]).toEqual([
				lineOf(text, line),
				expect.stringMatching(/^secret-bearing job 'a': (cannot classify '|'.* expands more than)/)
			]);
		});

		it.each([...ROWS, 'cat <(cmd)', 'tee >(cmd)', '# $(cmd)'])(
			"another job's step given a secret may not hold: %s",
			(line) => {
				const text = file({ steps: step(line, OTHER_ENV) });
				expect(report(text)).toEqual([[lineOf(text, line), READS(EXPANDS(line))]]);
			}
		);

		it.each(['echo "$NAME"', 'echo "${NAME}"', 'echo "$1"', 'test "$#" -eq 1', 'echo $NAME'])(
			'allows %s',
			(line) => {
				expect(report(file({ steps: step(line, SIGNING_ENV) }))).toEqual([]);
				expect(report(file({ steps: step(line, OTHER_ENV) }))).toEqual([]);
			}
		);

		const LINE = 'echo "$(cmd)"';
		const VALUE = '${{ secrets.OTHER }}';

		it.each([
			['its env', { steps: step(LINE, OTHER_ENV) }],
			[
				'its env, before the run',
				{ steps: `      - env:\n          K: ${VALUE}\n        run: ${LINE}\n` }
			],
			['its with', { steps: step(LINE, `        with:\n          k: ${VALUE}\n`) }],
			['its run', { steps: `${step(LINE)}          echo ${VALUE}\n` }],
			['the job env', { extra: `    env:\n      K: ${VALUE}\n`, steps: step(LINE) }],
			['a job env after the steps', { steps: `${step(LINE)}    env:\n      K: ${VALUE}\n` }],
			['the workflow env', { top: `env:\n  K: ${VALUE}\n`, steps: step(LINE) }],
			['another case', { steps: step(LINE, OTHER_ENV.replace('secrets', 'SECRETS')) }],
			[
				'the built-in token as a secret',
				{ steps: step(LINE, OTHER_ENV.replace('OTHER', 'GITHUB_TOKEN')) }
			],
			[
				'an expression over two lines',
				{
					steps: step(
						LINE,
						'        env:\n          K: >-\n            ${{ secrets\n            .OTHER }}\n'
					)
				}
			],
			[
				'an escaped name',
				{ steps: step(LINE, '        env:\n          K: "${{ s\\x65crets.OTHER }}"\n') }
			],
			[
				'a \\u escape',
				{ steps: step(LINE, '        env:\n          K: "${{ s\\u0065crets.OTHER }}"\n') }
			],
			[
				'a \\U escape',
				{ steps: step(LINE, '        env:\n          K: "${{ s\\U00000065crets.OTHER }}"\n') }
			],
			[
				'a name split over two lines',
				{ steps: step(LINE, '        env:\n          K: "${{ sec\\\n            rets.OTHER }}"\n') }
			],
			['a space before the dot', { steps: step(LINE, OTHER_ENV.replace('s.O', 's .O')) }],
			[
				'its env, past a name that holds a dash',
				{ steps: step(LINE, `        name: a - b\n${OTHER_ENV}`) }
			],
			[
				'a later step whose dash a tab follows, which may be part of it',
				{ steps: `${step(LINE)}      -\tname: x\n${OTHER_ENV}` }
			],
			[
				'a list nested in it',
				{ steps: step(LINE, `        with:\n          k:\n            - ${VALUE}\n`) }
			],
			[
				'a list nested in it, with no indent under steps:',
				{ steps: `    - run: ${LINE}\n      with:\n        k:\n          - ${VALUE}\n` }
			],
			[
				'a list on the job, outside the steps',
				{ extra: `    x:\n      - ${VALUE}\n`, steps: step(LINE) }
			],
			[
				'a job key after the last of two steps',
				{ steps: `${step(LINE)}      - run: true\n    outputs:\n      k: ${VALUE}\n` }
			],
			[
				'the job env, beside a step given one',
				{ extra: `    env:\n      K: ${VALUE}\n`, steps: step(LINE) + step('true', OTHER_ENV) }
			],
			[
				'a job env on the last line of a file with no final newline',
				{ steps: `${step(LINE)}    env:\n      K: ${VALUE}` }
			]
		])('counts a step as given a secret by %s', (_name, parts) => {
			const text = file(parts);
			expect(report(text)).toContainEqual([
				lineOf(text, LINE),
				READS(EXPANDS(text.split('\n')[lineOf(text, LINE) - 1].trim()))
			]);
		});

		it('reads steps with no indent under steps:', () => {
			const steps = `    - run: ${LINE}\n    - run: true\n      env:\n        K: ${VALUE}\n`;
			expect(report(file({ steps }))).toEqual([]);
			const given = steps.replace('run: true', 'run: echo `x`');
			const text = file({ steps: given });
			expect(report(text)).toEqual([[lineOf(text, '`x`'), READS(EXPANDS('- run: echo `x`'))]]);
		});

		it.each([
			[
				'a multi-line plain run',
				'      - run: echo\n          $(cmd)\n',
				'$(cmd)',
				'a multi-line plain run cannot be classified'
			],
			[
				'a run on the next line',
				'      - run:\n          $(cmd)\n',
				'$(cmd)',
				'a multi-line plain run cannot be classified'
			],
			['an escaped run', '      - run: "echo \\x24(cmd)"\n', 'x24', NO_RUN],
			['a run whose quote stays open', "      - run: 'echo\n          #$(cmd)'\n", "'echo", NO_RUN],
			[
				'an open quote whose line ends like a block scalar',
				"      - run: 'echo $(x) a: |\n          true' # '\n",
				"'echo",
				NO_RUN
			],
			['a run with doubled quotes inside', `      - run: 'x ''"'' * ''"'''\n`, "'x ''", NO_RUN],
			['a tagged run', '      - run: !!str echo\n', '!!str', NO_RUN],
			['a quoted run key', '      - "run": echo $(cmd)\n', '"run"', NO_RUN],
			['a flow step', '      - { run: echo $(cmd) }\n', '{ run', NO_RUN],
			[
				'a run under with:',
				'      - uses: ./x\n        with:\n          run: x\n',
				'run: x',
				NO_RUN
			],
			['a name that holds run:', '      - name: "x run: y"\n', 'x run:', NO_RUN]
		])('cannot classify %s', (_name, steps, needle, message) => {
			const text = file({ extra: `    env:\n      K: ${VALUE}\n`, steps });
			expect(report(text)).toContainEqual([lineOf(text, needle), READS(message)]);
			expect(besidesForms('x.yml', file({ steps }))).toEqual([]);
		});

		it('accepts a plain defaults.run on a job given a secret, but no run: beside it', () => {
			const env = `    env:\n      K: ${VALUE}\n`;
			const extra = `${env}    defaults:\n      run:\n        shell: bash\n`;
			expect(report(file({ extra }))).toEqual([]);
			const text = file({ extra: `${env}    run: x\n` });
			expect(report(text)).toEqual([[lineOf(text, '    run: x'), READS(NO_RUN)]]);
		});

		it('counts a secret after the jobs block for every job', () => {
			const other = `  b:\n    runs-on: x\n    steps:\n${step('true', OTHER_ENV)}`;
			const text = `${file({ steps: step(LINE) })}${other}env: *yy\n`;
			expect(report(text)).toContainEqual([lineOf(text, LINE), READS(EXPANDS(LINE))]);
		});

		it('reads past a # inside a quoted run', () => {
			const steps = `      - run: 'echo "a #$(cmd)"'\n${OTHER_ENV}`;
			expect(report(file({ steps }))).not.toEqual([]);
		});
	});

	describe('no file patterns, home shortcut or brace lists', () => {
		const ROWS = [
			'echo *',
			'echo a*',
			'echo "a"*',
			'echo ?',
			'echo [ab]',
			'echo ["a b"c]',
			'echo ~',
			'echo ~/x',
			'echo a >~/x',
			'X=~/x',
			'X=a:~/x',
			'true;~/x',
			'~/x',
			'echo a# *',
			'echo \\ #*',
			'set -- "$RUNNER_TEMP"/*',
			'set -- "$RUNNER_TEMP/.."/*',
			'set -- "$RUNNER_TEMP/a"/* *',
			'echo "$RUNNER_TEMP/a"/*',
			'true; set -- "$RUNNER_TEMP/a"/*'
		];
		const BRACES = ['echo {a,b}', 'echo {1..3}', 'echo a{"b",c}', 'echo {\\ a,b}'];

		it.each(ROWS)('a signing run refuses %s', (line) => {
			const text = file({ steps: step(line, SIGNING_ENV) });
			expect(report(text)).toContainEqual([
				lineOf(text, line),
				`secret-bearing job 'a': ${MORE_WORDS(line)}`
			]);
		});

		it.each(BRACES)('a signing run refuses %s', (line) => {
			const text = file({ steps: step(line, SIGNING_ENV) });
			expect(report(text)).toEqual([
				[lineOf(text, line), `secret-bearing job 'a': cannot classify '${line}'`]
			]);
		});

		it.each([...ROWS.filter((l) => !/^set.*a"\/\*$/.test(l)), ...BRACES, 'echo "a', "echo 'a"])(
			'a step given a secret refuses %s',
			(line) => {
				const text = file({ steps: step(line, OTHER_ENV) });
				expect(report(text)).toEqual([[lineOf(text, line), READS(MORE_WORDS(line))]]);
				expect(report(file({ steps: step(line) }))).toEqual([]);
			}
		);

		it.each([
			'echo "* ? [a] ~ {a,b}"',
			"echo '* ? [a] ~ {a,b}'",
			'echo "a \\" *"',
			'echo \\* \\? \\~',
			'echo a~ HEAD~1 a-b_c.d/e',
			'echo ""~ "a"~',
			'echo "$NAME" "${NAME}"',
			'[ -f a ]',
			"echo a # * ~ {a,b} don't",
			"# * ~ {a,b} don't",
			'set -- "$RUNNER_TEMP/a-b_c"/*'
		])('both allow %s', (line) => {
			expect(report(file({ steps: step(line, SIGNING_ENV) }))).toEqual([]);
			expect(report(file({ steps: step(line, OTHER_ENV) }))).toEqual([]);
		});

		it.each(['{ echo a; }', 'f() {', 'echo ${NAME}', '[[ a =~ b ]]'])(
			'a step given a secret allows %s',
			(line) => {
				expect(report(file({ steps: step(line, OTHER_ENV) }))).toEqual([]);
			}
		);

		// Lines a reader of one line at a time could take for a comment or a quoted text.
		it.each<[name: string, lines: string[], refused: number[]]>([
			['a # that goes on with a word', ['echo a\\', '#b *'], [1]],
			['a pattern after a comment ending in a backslash', ['# a \\', 'echo *'], [1]],
			['a [ split from its ]', ['echo [a\\', 'b]'], [0]],
			['a quote over two lines', ['echo "a', '* b"'], [0, 1]],
			['a no-break space before a #', ['\u00a0# *'], [0]],
			['nothing in a comment after a plain line', ['echo a', '# b *'], []],
			['nothing in a comment later on a continued line', ['echo a \\', 'b # *'], []],
			['no ~ after a # that goes on with a word', ['echo a\\', '#~/x'], []]
		])('a step given a secret refuses %s', (_name, lines, refused) => {
			const text = file({ steps: step(lines.join('\n          '), OTHER_ENV) });
			const first = text.split('\n').indexOf(`          ${lines[0]}`) + 1;
			expect(report(text)).toEqual(
				refused.map((n) => [first + n, READS(MORE_WORDS(lines[n].trim()))])
			);
		});

		it.each([
			['echo *', false],
			["'echo *'", false],
			['"echo *"', false],
			[`'echo "*"'`, true],
			[`"echo '*'"`, true],
			['echo "*"', true]
		])('reads an inline run past its YAML quotes: %s', (run, allowed) => {
			const text = file({ steps: `      - run: ${run}\n${OTHER_ENV}` });
			const refusal = [lineOf(text, run), READS(MORE_WORDS(`- run: ${run}`))];
			expect(report(text)).toEqual(allowed ? [] : [refusal]);
		});
	});

	describe('redirects in a signing job', () => {
		const NO_WRITE = (target: string) => `secret-bearing job 'a' may not write to ${target}`;

		it.each(['>', '>>', '>|', '&>', '&>>', '2>', '<>', '> /dev/null >'])(
			'refuses %s to a script',
			(operator) => {
				const line = `printf x ${operator} scripts/sign-mac.ts`;
				const text = file({ steps: step(line, SIGNING_ENV) });
				expect(report(text)).toEqual([[lineOf(text, line), NO_WRITE('scripts/sign-mac.ts')]]);
				expect(report(file({ steps: step(line, OTHER_ENV) }))).toEqual([]);
			}
		);

		it.each([
			'out.log',
			'"scripts/x"',
			'"$X"',
			'"$X/a"',
			'"$RUNNER_TEMP"',
			'"$RUNNER_TEMP/../x"',
			'"$RUNNER_TEMP/a/../../x"',
			'"$RUNNER_TEMPS/a"',
			"'$RUNNER_TEMP/a'",
			'\\$RUNNER_TEMP/a',
			'dist-packaged',
			'dist-packaged/../scripts/x',
			'dist-packaged-2/x',
			'./dist-packaged/x',
			'/dev/null/x',
			'/dev/nullx',
			'x/dev/null',
			// Quoted in part: not read, though bash would write inside dist-packaged.
			'dist-packaged/"a"',
			'"dist-packaged/"a'
		])('refuses a write to %s', (target) => {
			for (const line of [`echo a > ${target}`, `echo a >${target}; true`]) {
				const text = file({ steps: step(line, SIGNING_ENV) });
				expect(report(text)).toEqual([[lineOf(text, line), NO_WRITE(target)]]);
			}
		});

		it.each([
			'echo a > /dev/null 2>&1',
			'echo a 2>/dev/null',
			'echo a > "/dev/null"',
			'echo a > "$RUNNER_TEMP/a"',
			'echo a >> $RUNNER_TEMP/a/b_c.d',
			'echo a > "${RUNNER_TEMP}/a"',
			'echo a > dist-packaged/a.txt',
			'echo a >&2; echo b >&-',
			'base64 < scripts/x',
			'base64 < scripts/x > /dev/null'
		])('allows %s', (line) => {
			expect(report(file({ steps: step(line, SIGNING_ENV) }))).toEqual([]);
		});
	});

	describe('no container or services', () => {
		const FORMS = ['container', 'services'].flatMap((key): [string, string, string][] => [
			[`${key}, a block`, `    ${key}:\n      image: x\n`, `    ${key}:`],
			[`${key}, a scalar`, `    ${key}: x\n`, `    ${key}: x`],
			[`${key}, a flow map`, `    ${key}: { image: x }\n`, `    ${key}: {`],
			[`${key}, double-quoted`, `    "${key}":\n      image: x\n`, `    "${key}"`],
			[`${key}, single-quoted`, `    '${key}': { image: x }\n`, `    '${key}'`]
		]);

		describe.each(READERS)('in %s', (id, workflow) => {
			it.each(FORMS)('refuses %s', (_name, added, needle) => {
				const text = inJob(workflow, id, added);
				expect(report(text, workflow)).toContainEqual([
					lineOf(text, needle),
					READS(NO_CONTAINER, id)
				]);
			});
		});

		it('allows keys of those names deeper in the job', () => {
			const steps = `      - uses: ./x\n        with:\n          container: a\n          services: b\n${OTHER_ENV}`;
			expect(report(file({ steps }))).toEqual([]);
		});

		it('refuses them in a flow job', () => {
			const text = `on: push\n${TOP}jobs:\n  a: { container: x, env: { K: "\${{ secrets.OTHER }}" } }\n`;
			expect(report(text)).toContainEqual([lineOf(text, '  a:'), READS(NO_CONTAINER)]);
		});
	});

	describe('working directory', () => {
		it('allows none', () => {
			expect(SECRET_JOB_DIRECTORIES).toEqual([]);
		});

		describe.each(READERS)('in %s', (id, workflow) => {
			it('is refused in the job defaults.run', () => {
				const added = '    defaults:\n      run:\n        working-directory: signing\n';
				const text = inJob(workflow, id, added);
				expect(report(text, workflow)).toEqual([
					[lineOf(text, 'working-directory'), READS(NO_DIRECTORY, id)]
				]);
			});

			it.each(['working-directory: signing', '"working-directory": .', "'working-directory': ."])(
				'is refused on a step: %s',
				(key) => {
					const steps = `    steps:\n      - run: echo hi\n        ${key}\n`;
					const whole = shipped(workflow);
					const at = whole.indexOf('    steps:\n', whole.indexOf(`\n  ${id}:\n`));
					const text = whole.slice(0, at) + steps + whole.slice(at + '    steps:\n'.length);
					expect(report(text, workflow)).toEqual([[lineOf(text, key), READS(NO_DIRECTORY, id)]]);
				}
			);
		});

		it.each(['release.yml', 'repo-settings.yml'])(
			'is refused in the workflow defaults.run of %s',
			(workflow) => {
				const text = shipped(workflow).replace(
					'\ndefaults:\n  run:\n',
					(found) => `${found}    working-directory: signing\n`
				);
				expect(report(text, workflow)).toEqual([
					[
						lineOf(text, 'working-directory'),
						`a workflow with a job that reads a secret: ${NO_DIRECTORY}`
					]
				]);
			}
		);
	});

	describe('unpack target', () => {
		it('is dist-packaged only', () => {
			expect(UNPACK_DIRECTORIES).toEqual(['dist-packaged']);
		});

		it.each([
			'tar -xf a.tar',
			'tar -xf a.tar b',
			...['.', 'scripts', 'signing', '..', 'dist-packaged/../scripts', '$RUNNER_TEMP'].map(
				(dir) => `tar -xf a.tar -C ${dir}`
			),
			'tar -xf a.tar -C "$RUNNER_TEMP"',
			'tar -xf a.tar -C dist-packaged -C scripts',
			'tar -xf a.tar -C dist-packaged $X',
			'tar -xf a.tar -T dist-packaged',
			// An unquoted variable can hold more options.
			'tar -xf $X -C dist-packaged',
			'tar -xf "a"$X -C dist-packaged',
			'tar -cf $X -C dist-packaged .',
			'tar -cf a.tar -C $X .',
			'tar -cf a.tar b $X',
			'tar -cf a.tar b --use-compress-program=c',
			'tar -cf a.tar --use-compress-program=c b',
			// Quoted, it can still be one option.
			'tar -cf a.tar "$X" b',
			'tar -cf a.tar -C dist-packaged b "${X}"'
		])('refuses %s', (line) => {
			const text = file({ steps: step(line, SIGNING_ENV) });
			expect(report(text)).toEqual([
				[lineOf(text, line), `secret-bearing job 'a' may not run '${line.replaceAll('"', '')}'`]
			]);
		});

		it.each([
			'tar -xf a.tar -C dist-packaged',
			'tar -xf "$X/a.tar" -C "dist-packaged"',
			'tar -xf "$X" -C dist-packaged',
			'tar -cf "$X" a b',
			'echo $X; tar -cf a.tar b'
		])('allows %s', (line) => {
			expect(report(file({ steps: step(line, SIGNING_ENV) }))).toEqual([]);
		});
	});

	describe('secret jobs only', () => {
		const LINES = {
			top: 'defaults:\n  run:\n    working-directory: signing\n',
			extra:
				'    container: x\n    services:\n      db:\n        image: x\n    defaults:\n      run:\n        working-directory: signing\n',
			steps: `${step('tar -xf a.tar; echo "${X:-y}" $(cmd) `cmd`')}        working-directory: scripts\n`
		};

		it('leaves the same lines alone in a job with no secret', () => {
			expect(report(file(LINES))).toEqual([]);
			expect(report(file({ ...LINES, steps: LINES.steps + TOKEN_ENV }))).toEqual([]);
			expect(report(file({ ...LINES, steps: LINES.steps + OTHER_ENV }))).toHaveLength(6);
		});

		it('leaves them alone in a job beside one that reads a secret', () => {
			const other = `  b:\n    runs-on: x\n    steps:\n${step('true', OTHER_ENV)}`;
			expect(report(file({ ...LINES, top: '' }) + other)).toEqual([]);
		});

		it('leaves expansions alone in a step beside one given a secret', () => {
			const lines = step('echo "$(cmd)"');
			expect(report(file({ steps: lines + step('true', OTHER_ENV) + lines }))).toEqual([]);
		});

		it('tells steps under a bare dash apart', () => {
			const steps = `      -\n        run: echo "$(cmd)"\n      -\n        run: true\n${OTHER_ENV}`;
			expect(report(file({ steps }))).toEqual([]);
		});

		it("keeps a secret on a job's last line to that job", () => {
			const other = `  b:\n    runs-on: x\n    steps:\n${step('echo "$(cmd)"')}`;
			expect(report(file({ steps: step('true', OTHER_ENV) }) + other)).toEqual([]);
		});

		it('keeps an escaped secret to its job', () => {
			const env = '        env:\n          K: "${{ s\\x65crets.OTHER }}"\n';
			const other = `  b:\n    runs-on: x\n    steps:\n${step('true', env)}`;
			const text = file({ steps: step('echo "$(cmd)"') }) + other;
			expect(report(text)).toEqual([[lineOf(text, 'x65'), READS(MAY_HIDE, 'b')]]);
		});

		it('takes no comment or prose for a secret', () => {
			const extra = '    # secrets.OTHER is read elsewhere\n    name: secrets scan\n';
			expect(report(file({ extra, steps: step('echo "$(cmd)"') }))).toEqual([]);
		});
	});

	describe('what an alias, an escape or a ? key may hide', () => {
		it.each([
			['an aliased env', '      - run: true\n        env: *e\n', '*e'],
			['an aliased step', '      - *s\n', '*s'],
			['a merge key', '      - run: true\n        <<: *s\n', '<<:'],
			['an escaped key', '      - run: true\n        "working\\x2ddirectory": x\n', 'x2d'],
			['a ? key', '      - run: true\n        ? env\n        : x\n', '? env'],
			['an alias after two spaces', '      - run: true\n        env:  *yy\n', '*yy'],
			['an alias first in a flow list', '      - run: true\n        env: [*yy,b]\n', '*yy'],
			['a one-letter alias alone in a flow list', '      - run: true\n        env: [*y]\n', '*y'],
			['a one-letter alias before a comma', '      - run: true\n        env: [*y,b]\n', '*y'],
			['an alias later in a flow list', '      - run: true\n        env: [a, *yy]\n', '*yy'],
			['an alias as a key', '      - run: true\n        env:\n          *yy : 1\n', '*yy'],
			['a ? key that starts a step', '      - ? run\n        : x\n', '? run'],
			['a ? key after two spaces', '      -  ? run\n         : x\n', '? run'],
			['a bare ?', '      - run: true\n        ?\n          env\n        : x\n', '        ?'],
			[
				"an escape on a string's later line",
				'      - run: true\n        env:\n          K: "a\n            b\\x2dc"\n',
				'x2d'
			],
			[
				"a line break escaped on a string's later line",
				'      - run: true\n        env:\n          K: "a\n            b \\\n            c"\n',
				'b \\'
			],
			['an escape after two spaces', '      - run: true\n        env:  "a\\x2db"\n', 'x2d'],
			['an escape in [ ]', '      - run: true\n        env: ["a\\x2db"]\n', 'x2d'],
			['an escape in [ ], spaced', '      - run: true\n        env: [ "a\\x2db" ]\n', 'x2d'],
			['an escape in { }', '      - run: true\n        env: {"a\\x2db": 1}\n', 'x2d'],
			['an escape in { }, spaced', '      - run: true\n        env: { "a\\x2db": 1 }\n', 'x2d']
		])('refuses %s where the workflow uses a secret', (_name, steps, needle) => {
			const other = `  b:\n    runs-on: x\n    steps:\n${step('true', OTHER_ENV)}`;
			const text = file({ steps }) + other;
			expect(besidesForms('x.yml', text)).toEqual([[lineOf(text, needle), READS(MAY_HIDE)]]);
		});

		it.each([
			['a ? in prose', '      - name: is it ? yes\n        run: true\n'],
			['a backslash in plain text', '      - run: true\n        env:\n          K: a\\x2db\n'],
			[
				"a backslash that spells no letter on a string's later line",
				'      - run: true\n        env:\n          K: "a\n            b \\t c"\n'
			]
		])('accepts %s', (_name, steps) => {
			const text = file({ steps: steps + step('true', OTHER_ENV) });
			expect(besidesForms('x.yml', text)).toEqual([]);
		});

		it('leaves an alias to the line forms where the workflow uses no secret', () => {
			const text = file({ steps: '      - run: true\n        env: *e\n' });
			expect(report(text)).toEqual([[lineOf(text, '*e'), UNREADABLE('env: *e')]]);
		});

		it('refuses an alias on the workflow defaults', () => {
			const text = file({ top: 'defaults: *d\n', steps: step('true', OTHER_ENV) });
			expect(report(text)).toContainEqual([
				lineOf(text, '*d'),
				`a workflow with a job that reads a secret: ${MAY_HIDE}`
			]);
		});
	});

	describe('the built-in token is exempt', () => {
		const LINE = 'gh release create "$TAG" ${flags[@]+"${flags[@]}"}';

		it('lets a step given only github.token expand an array', () => {
			expect(report(file({ steps: step(LINE, TOKEN_ENV) }))).toEqual([]);
			expect(shipped('release.yml')).toContain('${flags[@]+"${flags[@]}"}');
		});

		it.each(['OTHER', 'GITHUB_TOKEN'])('refuses it once given secrets.%s too', (name) => {
			const env = `${TOKEN_ENV}          S: \${{ secrets.${name} }}\n`;
			const text = file({ steps: step(LINE, env) });
			expect(report(text)).toEqual([[lineOf(text, LINE), READS(EXPANDS(LINE))]]);
		});
	});
});

describe('line forms', () => {
	/** A workflow with no secret, `lines` under its top-level env:. */
	const withLines = (lines: string) =>
		workflow({ top: `permissions:\n  contents: read\nenv:\n${lines}\n` });
	const FIRST = withLines('  @').split('\n').indexOf('  @') + 1;
	const report = (text: string) => checkWorkflow('ci.yml', text).map((v) => [v.line, v.message]);

	it.each([
		...['a', '1', '_a', '.a', '/a', '$a', '-a', '${{ a.b }}', 'a b', 'a  b', 'a\tb', 'a#b'],
		...['a:b', 'http://a:1/b', 'a :b', 'a \t!b', 'a:!', 'a:~', '-!', '-~'],
		'a!"$%&\'()*+,-./09;<=>?@AZ[\\]^_`az{|}~',
		...["''", "'a'", "'a # b: [c'", "'a ''b'' c'", "'\\'", "'\u00e9'"],
		...['""', '"a"', '"a # b: [c"', '"a \\" b"', '"a \\\\"', '"\u00e9"'],
		...['[]', '{}', '[a]', '[a, b]', '[ a , b ]', '[a,b,c]', '[a-1.x/y]'],
		`['a, [b', "c] #", d]`
	])('accepts the value %s, a comment after it or not', (value) => {
		for (const end of ['', ' ', '\t', ' # a: "b', '\t# [', '  #', ' #a \u00e9'])
			for (const start of ['  a: ', '  a:   ', '  a : ', '  - ', '  -   ', '  - a: ', '  -   a: '])
				expect(report(withLines(start + value + end)), start + value + end).toEqual([]);
	});

	it.each([
		...['a:', 'a: # b', 'a: ', 'a :', 'a-b_1: c', 'a b: c', 'a b-c d: e', '-', '- # a', '- a:'],
		...['"a": b', "'a': b", '"a b-c" : d', "'a b-c' :", '- "a": b']
	])('accepts the line %s', (line) => {
		expect(report(withLines(`  ${line}`))).toEqual([]);
	});

	it.each([
		// A quote or bracket left open, or text after it closes.
		...["'a", '"a', "'a''", '"a\\"', "'a' b", '"a" b', "'a'b", '"a"b', "'a'#b", '"a"#b'],
		...['[', '[a', '[a,', "[a, 'b]", '[a, "b]', '{', '{ a: b', ']', '}', '[a] b', '[]b', '{}b'],
		// Flow values this repo doesn't use.
		...['{ a: b }', '{a}', '[a, [b]]', '[{ a: b }]', '[a b]', '[a, ]', '[, a]', '[ ]', '[*a]'],
		...['[a: b]', '[!a]', "[a'b']", '[-a]', '[a;b]'],
		// Anchors, aliases, tags and the other characters a plain value may not start with.
		...['&a b', '&a', '&a:|', '*a', '!!str a', '!a', '@a', '%a', '`a`', ',a', '? a', '?a', ':a'],
		...['~', '=a', '- a', '-', '-\ta'],
		// Block values in any but the plain form.
		...['|2', '>1-', '|-+', '|a', '| a', '>-a', '|#a', '-|: |'],
		// A second key in the value, or a character outside printable ASCII.
		...['a: b', 'a:', 'a: |', 'a:\tb', 'a: b: c', '-: a', 'a\u00e9', '\u00e9', 'a \u00a0b', 'a\x7f']
	])('refuses the value %s', (value) => {
		expect(report(withLines(`  a: ${value}`))).toEqual([[FIRST, UNREADABLE(`a: ${value}`)]]);
	});

	it.each([
		...['a', "'a'", '"a"', '[a]', 'a:b', 'a:|', 'a:#b', 'a:\tb', 'a:\t|', 'a: b: |', '|', '- |'],
		...['? a', '?', ': a', '<<: a', '&a b: c', '!!str a: b', '*a : b', '{ a: b }', ']', '}'],
		...['"a": |', "'a': >-", '- "a": |', '"a\\x62": c', '"a: b', "'a: b", '"a" b: c', '"": a'],
		...['- - a', '- - a: b', '-a: b', '-\ta: b', '-  &a b', 'a  b: c', 'a.b: c', '(a: b', 'a(: b'],
		...['...', '---', '--- a', '\u00e9: a', '\u00a0a: b']
	])('refuses the line %s', (line) => {
		expect(report(withLines(`  ${line}`))).toEqual([[FIRST, UNREADABLE(line.trim())]]);
	});

	it('leaves the comment out of the message', () => {
		expect(report(withLines('  a: [  # b'))).toEqual([[FIRST, UNREADABLE('a: [')]]);
	});

	it('refuses a line of only a no-break space', () => {
		expect(report(withLines('\u00a0'))).toEqual([[FIRST, UNREADABLE('')]]);
	});

	it('allows --- as the first line only', () => {
		expect(report(`# a\n\n---\n${workflow()}`)).toEqual([]);
		const later = `${workflow()}---\n`;
		expect(report(later)).toEqual([[later.split('\n').length - 1, UNREADABLE('---')]]);
		expect(report(`--- a\n${workflow()}`)).toEqual([[1, UNREADABLE('--- a')]]);
		expect(report(` ---\n${workflow()}`)).toEqual([[1, UNREADABLE('---')]]);
	});

	describe('a line that only looks like a block value', () => {
		const STEP = '      - uses: actions/checkout@v4';
		const NOT_PINNED =
			"uses: 'actions/checkout@v4' is not pinned to a full commit SHA (or sha256 digest)";

		it.each([
			['    steps: &a:|', 'steps: &a:|'],
			["    steps: [{ name: 'a: | #',", "steps: [{ name: 'a: |"],
			["    steps: 'a: |", "steps: 'a: |"],
			['    steps: !!seq |', 'steps: !!seq |'],
			['    "steps": |', '"steps": |'],
			['    steps: |2', 'steps: |2']
		])('does not hide the lines below %s', (line, shown) => {
			const text = workflow({ steps: `${STEP}\n` }).replace('    steps:', () => line);
			const at = text.split('\n').indexOf(line) + 1;
			const out = report(text);
			expect(out).toContainEqual([at + 1, NOT_PINNED]);
			// A key in quotes there is refused by the rule for job-level keys.
			expect(out).toContainEqual([
				at,
				shown.startsWith('"')
					? `job-level '${shown}' is not a bare key; it may hide defaults`
					: UNREADABLE(shown)
			]);
		});

		it('does not hide them below a plain value that ends in :|', () => {
			const text = workflow({ steps: `      - name: a:|\n        uses: actions/checkout@v4\n` });
			expect(report(text)).toEqual([[text.split('\n').length - 1, NOT_PINNED]]);
		});
	});

	describe('block values', () => {
		it.each(['|', '>', '|-', '|+', '>-', '>+', '| # a', '>-  # a', '|\t# a', '| '])(
			'skips the body of %s and reads on after it',
			(head) => {
				const body = '      [ "\n\n \t\n     & # a\n';
				expect(report(withLines(`  a: ${head}\n${body}  b: c`))).toEqual([]);
				expect(report(withLines(`  - a: ${head}\n${body}    b: c`))).toEqual([]);
				expect(report(withLines(`  a: ${head}\n${body}  &b`))).toEqual([
					[FIRST + 5, UNREADABLE('&b')]
				]);
			}
		);

		it('ends the body at a line on the column of its key', () => {
			expect(report(withLines('  - a: |\n     b'))).toEqual([]);
			expect(report(withLines('  - a: |\n    b'))).toEqual([[FIRST + 1, UNREADABLE('b')]]);
			expect(report(withLines('  a: |\n   b'))).toEqual([]);
			expect(report(withLines('  a: |\n  b'))).toEqual([[FIRST + 1, UNREADABLE('b')]]);
		});

		it('ends the body at a comment left of it', () => {
			expect(report(withLines('  a: |\n    b\n  # c\n    d'))).toEqual([
				[FIRST + 3, UNREADABLE('d')]
			]);
		});

		it('counts only spaces as the indent of a body', () => {
			expect(report(withLines('  a: |\n    b\n\t\t\t\tc'))).toEqual([
				[FIRST + 2, 'tab indentation cannot be classified']
			]);
		});
	});

	describe('a line under a finished value', () => {
		it.each([
			...['  a: b\n    c: d', '  a: "b"\n    c: d', "  a: 'b'\n   c: d", '  a: []\n    c: d'],
			...[
				'  - a\n    c: d',
				'  - a\n   c: d',
				'  - a: b\n     c: d',
				'  a: b\n\n    # e\n    c: d'
			],
			'  a: b # e\n    c: d'
		])('is refused: %j', (lines) => {
			expect(report(withLines(lines))).toEqual([
				[FIRST + lines.split('\n').length - 1, CARRIES_ON('c: d')]
			]);
		});

		it.each([
			...['  a:\n    c: d', '  a: b\n  c: d', '  - a: b\n    c: d', '  - a\n  - c: d'],
			...['  -\n    c: d', '  - a:\n      c: d', '  a:\n    b: c\n  d:\n    e: f']
		])('is not one: %j', (lines) => {
			expect(report(withLines(lines))).toEqual([]);
		});
	});

	it('reads a # in quotes as part of the value', () => {
		const line = `      - run: 'echo "a #" > "$RUNNER_TEMP/AuthKey.p8"'`;
		const text = workflow({ steps: `${line}\n` });
		expect(report(text)).toEqual([
			[text.split('\n').indexOf(line) + 1, `a step that writes a .p8 key needs ${P8_TRAP} first`]
		]);
	});

	describe('a run whose value only looks like a block value', () => {
		const run = (value: string, secret: string) =>
			workflow({
				steps: `      - run: ${value}\n        env:\n          K: \${{ secrets.${secret} }}\n`
			});
		const LINE = run('@', 'X').split('\n').indexOf('      - run: @') + 1;

		it.each([
			['pnpm build a:|', 'pnpm build a:'],
			['pnpm build |', 'pnpm build'],
			['|a', 'a']
		])('is read as a command in a signing job: %s', (value, command) => {
			expect(report(run(value, 'CSC_LINK'))).toEqual([
				[LINE, `secret-bearing job 'build' may not run '${command}'`]
			]);
		});

		it.each([
			['echo * a:|', MORE_WORDS('- run: echo * a:|')],
			['echo * |', MORE_WORDS('- run: echo * |')],
			['|a', 'a run the policy cannot classify']
		])('is read as a command in a step given a secret: %s', (value, message) => {
			expect(report(run(value, 'OTHER'))).toEqual([
				[LINE, `job 'build' reads a secret: ${message}`]
			]);
		});
	});
});

describe('shipped workflows clean', () => {
	const ROOT = fileURLToPath(new URL('..', import.meta.url));

	it('pnpm ci:policy runs this checker', () => {
		const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
			scripts: Record<string, string>;
		};
		expect(pkg.scripts['ci:policy']).toBe('node scripts/workflow-policy.ts');
	});

	it('exits 0 on .github/workflows', () => {
		const script = fileURLToPath(new URL('./workflow-policy.ts', import.meta.url));
		const res = spawnSync(process.execPath, [script], { cwd: ROOT, encoding: 'utf8' });
		expect(res.stderr).toMatch(/workflow file\(s\), 0 violation\(s\)\n$/);
		expect(res.status).toBe(0);
	});
});
