import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { removeTempDir } from '#lib/server/testing/temp-dir.ts';
import { runAudit } from './audit-shipped.ts';
import { readWorkflow, steps } from './workflow-reader.ts';

const SCRIPT = fileURLToPath(new URL('./audit-shipped.ts', import.meta.url));

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/**
 * One advisory as `pnpm audit --json` (pnpm 10) prints it, cut from a real run on
 * this repo (GHSA-67mh-4wv8-2f99, trimmed to the fields the script reads plus a few
 * it ignores). Each fixture below changes only the module, severity and paths.
 */
const REAL_ADVISORY = {
	findings: [
		{
			version: '0.18.20',
			paths: ['.>drizzle-kit>@esbuild-kit/esm-loader>@esbuild-kit/core-utils>esbuild']
		}
	],
	id: 1102341,
	title: 'esbuild enables any website to send any requests to the development server',
	severity: 'moderate',
	module_name: 'esbuild',
	vulnerable_versions: '<=0.24.2',
	github_advisory_id: 'GHSA-67mh-4wv8-2f99',
	patched_versions: '>=0.25.0',
	url: 'https://github.com/advisories/GHSA-67mh-4wv8-2f99'
};

const REAL_METADATA = {
	vulnerabilities: { info: 0, low: 0, moderate: 7, high: 0, critical: 0 },
	dependencies: 1201,
	devDependencies: 0,
	optionalDependencies: 0,
	totalDependencies: 1201
};

function advisory(module: string, severity: string, paths: string[] = [], id = 900001) {
	return {
		...REAL_ADVISORY,
		id,
		module_name: module,
		severity,
		findings: [{ version: '1.0.0', paths }]
	};
}

type Fixture = Omit<ReturnType<typeof advisory>, 'findings' | 'severity' | 'github_advisory_id'> & {
	severity?: string;
	github_advisory_id?: string;
	findings?: { version: string; paths?: string[] }[];
};

function report(...advisories: Fixture[]): string {
	return JSON.stringify({
		actions: [],
		advisories: Object.fromEntries(advisories.map((a) => [String(a.id), a])),
		muted: [],
		metadata: REAL_METADATA
	});
}

const CLEAN = report();
const ESBUILD = report(REAL_ADVISORY);

const RECORD = {
	tree: 'root',
	package: 'esbuild',
	id: 'GHSA-67mh-4wv8-2f99',
	reason: 'only its dev server is affected and nothing starts it',
	date: '2026-12-24'
};

function run(root: string, signing = CLEAN, records: unknown = []) {
	const lines: string[] = [];
	const code = runAudit(
		[
			{ tree: 'root', text: root },
			{ tree: 'signing', text: signing }
		],
		typeof records === 'string' ? records : JSON.stringify(records),
		(line) => lines.push(line)
	);
	return { code, lines };
}

const PASSED = 'audit-shipped: no high or critical advisory, and every moderate one has a record';

describe('runAudit', () => {
	it('passes two trees without advisories', () => {
		expect(run(CLEAN)).toEqual({ code: 0, lines: [PASSED] });
	});

	describe.each(['high', 'critical', 'severe'])('dev tools count: %s', (severity) => {
		it.each([
			['drizzle-kit', advisory('esbuild', severity, ['.>drizzle-kit>esbuild'])],
			['vitest', advisory('vite', severity, ['.>vitest>vite'])],
			['Stryker', advisory('qs', severity, ['.>@stryker-mutator/core>typed-rest-client>qs'])],
			['a shipped package', advisory('devalue', severity, ['.>@sveltejs/kit>devalue'])],
			['no paths at all', advisory('mystery', severity)],
			[
				'a finding without a paths key',
				{ ...advisory('mystery', severity), findings: [{ version: '1.0.0' }] }
			],
			['no findings key', { ...advisory('mystery', severity), findings: undefined }]
		])('fails in either tree: %s', (_what, found) => {
			const root = run(report(found));
			expect(root.code, 'root').toBe(1);
			expect(root.lines).toContainEqual(
				expect.stringContaining(`audit-shipped: FAIL root: ${severity} ${found.module_name} `)
			);
			const signing = run(CLEAN, report(found));
			expect(signing.code, 'signing').toBe(1);
			expect(signing.lines).toContainEqual(
				expect.stringContaining(`audit-shipped: FAIL signing: ${severity} ${found.module_name} `)
			);
		});
	});

	it('dev tools count: an advisory with no severity fails', () => {
		const { code, lines } = run(report({ ...REAL_ADVISORY, severity: undefined }));
		expect(code).toBe(1);
		expect(lines).toContainEqual(expect.stringMatching(/^audit-shipped: FAIL root: unknown /));
	});

	it.each(['low', 'info'])('reports a %s advisory but passes', (severity) => {
		const { code, lines } = run(report(advisory('got', severity, ['.>electron>got'])));
		expect(code).toBe(0);
		expect(lines).toContainEqual(
			expect.stringContaining(`audit-shipped: note root: ${severity} got `)
		);
	});

	it('names the first three paths to an advisory, and none when it has none', () => {
		const url = REAL_ADVISORY.url;
		const paths = ['.>a>got', '.>b>got', '.>c>got', '.>d>got'];
		expect(run(report(advisory('got', 'low', paths))).lines).toEqual([
			`audit-shipped: note root: low got (${url}) via .>a>got, .>b>got, .>c>got`,
			PASSED
		]);
		expect(run(report(advisory('got', 'low'))).lines).toEqual([
			`audit-shipped: note root: low got (${url})`,
			PASSED
		]);
	});

	describe('open mediums need a reason', () => {
		it('passes one with a record, printing the reason', () => {
			const { code, lines } = run(ESBUILD, CLEAN, [RECORD]);
			expect(code).toBe(0);
			expect(lines).toEqual([
				expect.stringMatching(
					/^audit-shipped: note root: moderate esbuild .*: accepted 2026-12-24, only its dev server/
				),
				PASSED
			]);
		});

		it.each([
			['no record', []],
			['a record for the other tree', [{ ...RECORD, tree: 'signing' }]],
			['a record for another package', [{ ...RECORD, package: 'vite' }]],
			['a record for another advisory', [{ ...RECORD, id: 'GHSA-aaaa-bbbb-cccc' }]],
			['an empty reason', [{ ...RECORD, reason: '' }]],
			['a blank reason', [{ ...RECORD, reason: '  ' }]]
		])('fails on %s', (_what, records) => {
			const { code, lines } = run(ESBUILD, CLEAN, records);
			expect(code).toBe(1);
			expect(lines).toContainEqual(
				expect.stringMatching(/^audit-shipped: FAIL root: moderate esbuild .*: no record$/)
			);
		});

		it('needs a record per tree', () => {
			expect(run(ESBUILD, ESBUILD, [RECORD]).code).toBe(1);
			expect(run(ESBUILD, ESBUILD, [RECORD, { ...RECORD, tree: 'signing' }]).code).toBe(0);
		});

		it('never matches an advisory that has no GHSA id', () => {
			const found = { ...REAL_ADVISORY, github_advisory_id: undefined };
			expect(run(report(found), CLEAN, [RECORD]).code).toBe(1);
		});
	});

	it.each(['high', 'critical', 'severe'])('a record never covers a high: %s', (severity) => {
		const { code, lines } = run(report({ ...REAL_ADVISORY, severity }), CLEAN, [RECORD]);
		expect(code).toBe(1);
		expect(lines).toContainEqual(
			expect.stringContaining(`audit-shipped: FAIL root: ${severity} esbuild `)
		);
	});

	describe('stale record', () => {
		const STALE = 'audit-shipped: note root: stale record esbuild GHSA-67mh-4wv8-2f99, remove it';

		it('is printed, but passes, once its advisory is gone', () => {
			expect(run(CLEAN, CLEAN, [RECORD])).toEqual({ code: 0, lines: [STALE, PASSED] });
		});

		it('is not claimed for a tree whose audit cannot be read', () => {
			const { code, lines } = run('', CLEAN, [RECORD]);
			expect(code).toBe(1);
			expect(lines).not.toContain(STALE);
		});
	});

	it.each([
		['missing or empty', '', 'record file is missing or empty'],
		['not JSON', '[', 'record file is not JSON'],
		['an object', {}, 'record file is not an array'],
		['a null record', [null], 'record 1: not an object'],
		['a nested array', [[]], 'record 1: not an object'],
		['a bad second record', [RECORD, { ...RECORD, package: 7 }], 'record 2: no package'],
		['no reason', [{ ...RECORD, reason: undefined }], 'record 1: no reason'],
		['a misspelt field', [{ ...RECORD, resaon: 'x' }], 'record 1: unknown field resaon'],
		['an unknown tree', [{ ...RECORD, tree: 'app' }], 'record 1: unknown tree app'],
		['a CVE id', [{ ...RECORD, id: 'CVE-2026-1' }], 'record 1: CVE-2026-1 is not a GHSA id'],
		[
			'text before the GHSA id',
			[{ ...RECORD, id: `x${RECORD.id}` }],
			`record 1: x${RECORD.id} is not a GHSA id`
		],
		[
			'text after the GHSA id',
			[{ ...RECORD, id: `${RECORD.id}x` }],
			`record 1: ${RECORD.id}x is not a GHSA id`
		],
		['no date', [{ ...RECORD, date: '' }], 'record 1: no date'],
		[
			'a month without a day',
			[{ ...RECORD, date: '2026-12' }],
			'record 1: 2026-12 is not a YYYY-MM-DD date'
		],
		['a year alone', [{ ...RECORD, date: '2026' }], 'record 1: 2026 is not a YYYY-MM-DD date'],
		['a date in words', [{ ...RECORD, date: 'today' }], 'record 1: today is not a YYYY-MM-DD date'],
		[
			'an impossible month',
			[{ ...RECORD, date: '2026-13-01' }],
			'record 1: 2026-13-01 is not a YYYY-MM-DD date'
		],
		[
			'an impossible day',
			[{ ...RECORD, date: '2026-02-30' }],
			'record 1: 2026-02-30 is not a YYYY-MM-DD date'
		]
	])('fails closed on a record file that is %s', (_what, records, message) => {
		const { code, lines } = run(CLEAN, CLEAN, records);
		expect(lines).toEqual([`audit-shipped: FAIL ${message}`, 'audit-shipped: failed']);
		expect(code).toBe(1);
	});

	const ERROR = { code: 'ERR_PNPM_AUDIT_BAD_RESPONSE' };
	const ERRORED = 'pnpm audit reported an error';
	const NO_METADATA = 'audit output has no metadata';
	it.each([
		['empty', '', 'empty audit output'],
		['whitespace', '  \n', 'empty audit output'],
		[
			'not JSON',
			'ERR_PNPM_AUDIT_BAD_RESPONSE The audit endpoint responded with 503',
			'audit output is not JSON'
		],
		['truncated', ESBUILD.slice(0, ESBUILD.length / 2), 'audit output is not JSON'],
		['an error object', JSON.stringify({ error: ERROR }), ERRORED],
		['an error beside valid data', JSON.stringify({ ...JSON.parse(CLEAN), error: ERROR }), ERRORED],
		['an array', '[]', 'audit output is not a report object'],
		[
			'no advisories map',
			JSON.stringify({ actions: [], metadata: REAL_METADATA }),
			'audit output has no advisories map'
		],
		['no metadata', JSON.stringify({ actions: [], advisories: {} }), NO_METADATA],
		['null metadata', JSON.stringify({ actions: [], advisories: {}, metadata: null }), NO_METADATA]
	])('fails closed on %s output', (_what, text, message) => {
		const root = run(text);
		expect(root.code, 'root').toBe(1);
		expect(root.lines).toContain(`audit-shipped: FAIL root: ${message}`);
		const signing = run(CLEAN, text);
		expect(signing.code, 'signing').toBe(1);
		expect(signing.lines).toContain(`audit-shipped: FAIL signing: ${message}`);
	});
});

describe('as a process', () => {
	let dir: string;
	const file = (name: string) => join(dir, name);

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'audit-shipped-'));
		writeFileSync(file('clean.json'), CLEAN);
		writeFileSync(file('esbuild.json'), ESBUILD);
		writeFileSync(file('high.json'), report(advisory('minimatch', 'high')));
		writeFileSync(file('none.json'), '[]');
		writeFileSync(file('records.json'), JSON.stringify([RECORD]));
	});

	afterAll(() => removeTempDir(dir));

	/** Runs the script as audit.yml does, with an empty env. */
	function spawnAudit(...files: string[]) {
		const proc = spawnSync(process.execPath, [SCRIPT, ...files], { encoding: 'utf8', env: {} });
		return { status: proc.status, lines: proc.stdout.trimEnd().split('\n') };
	}

	it('exits 1 without its two files, or when they do not exist', () => {
		const refused = [
			'audit-shipped: FAIL root: empty audit output',
			'audit-shipped: FAIL signing: empty audit output',
			'audit-shipped: failed'
		];
		expect(spawnAudit()).toEqual({ status: 1, lines: refused });
		expect(spawnAudit(file('missing-a.json'), file('missing-b.json'))).toEqual({
			status: 1,
			lines: refused
		});
	});

	it('fails closed: exits 1 when the record file does not exist', () => {
		expect(spawnAudit(file('clean.json'), file('clean.json'), file('missing.json'))).toEqual({
			status: 1,
			lines: ['audit-shipped: FAIL record file is missing or empty', 'audit-shipped: failed']
		});
	});

	it('reads the committed records when no record file is named', () => {
		const { status, lines } = spawnAudit(file('clean.json'), file('clean.json'));
		const committed = JSON.parse(read('scripts/accepted-advisories.json')) as unknown[];
		// Neither tree has an advisory here, so every committed record prints as stale.
		expect(lines.filter((line) => line.includes(' stale record '))).toHaveLength(committed.length);
		expect(lines.at(-1)).toBe(PASSED);
		expect(status).toBe(0);
	});

	it('exits 0 on a recorded moderate, each file read as its own tree', () => {
		const records = file('records.json');
		expect(spawnAudit(file('esbuild.json'), file('clean.json'), records).status).toBe(0);
		expect(spawnAudit(file('clean.json'), file('esbuild.json'), records).status).toBe(1);
	});

	it('exits 1 on a high advisory in the second file, the signing tree', () => {
		const { status, lines } = spawnAudit(file('clean.json'), file('high.json'), file('none.json'));
		expect(lines).toContainEqual(
			expect.stringMatching(/^audit-shipped: FAIL signing: high minimatch /)
		);
		expect(status).toBe(1);
	});

	it('runs nothing when imported', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			vi.resetModules();
			await import('./audit-shipped.ts');
			expect(log).not.toHaveBeenCalled();
		} finally {
			log.mockRestore();
		}
	});
});

describe('audit.yml', () => {
	const yaml = read('.github/workflows/audit.yml');
	const code = yaml
		.split('\n')
		.filter((line) => !line.trimStart().startsWith('#'))
		.join('\n');

	it('audits the full tree, not --prod, and the signing tree', () => {
		expect(code).not.toMatch(/--prod\b/);
		expect(code).toMatch(/pnpm audit --json > "\$RUNNER_TEMP\/audit-root\.json"/);
		expect(code).toMatch(
			/pnpm --dir signing audit --ignore-workspace --json > "\$RUNNER_TEMP\/audit-signing\.json"/
		);
	});

	it('feeds both reports to audit-shipped.ts', () => {
		expect(code).toMatch(
			/node scripts\/audit-shipped\.ts "\$RUNNER_TEMP\/audit-root\.json" "\$RUNNER_TEMP\/audit-signing\.json"/
		);
	});

	it('a failed audit fails the job: nothing skips it or swallows its exit code', () => {
		const workflow = readWorkflow(yaml, 'audit.yml');
		expect(workflow.jobKey('audit', 'if')).toBeUndefined();
		expect(workflow.jobKey('audit', 'continue-on-error')).toBeUndefined();

		const [step, ...more] = steps(workflow.job('audit')).filter((s) =>
			s.run.join('\n').includes('audit-shipped')
		);
		expect(more).toEqual([]);
		// No other key: no if, no continue-on-error, no shell of its own.
		const keys = step.lines.flatMap((line) => /^ {6}(?:- | {2})([^\s:]+):/.exec(line)?.[1] ?? []);
		expect(keys).toEqual(['name', 'run']);
		// pnpm audit exits non-zero on any advisory; only audit-shipped.ts, last, decides.
		expect(step.run).toEqual([
			'pnpm audit --json > "$RUNNER_TEMP/audit-root.json" || true',
			'pnpm --dir signing audit --ignore-workspace --json > "$RUNNER_TEMP/audit-signing.json" || true',
			'node scripts/audit-shipped.ts "$RUNNER_TEMP/audit-root.json" "$RUNNER_TEMP/audit-signing.json"'
		]);
	});

	it('runs no install', () => {
		expect(code).not.toMatch(/\binstall\b/);
		expect(code).not.toMatch(/\bnpm (ci|i)\b/);
	});
});
