// Audits both dependency trees (c-4): the app's, and signing/'s, which the release
// signing job installs. Build and test tools count too, since they run on the machines
// that build and sign the release. .github/workflows/audit.yml feeds the output of
// `pnpm audit --json` for each tree to this script, which sorts every advisory:
//
// - high, critical or a severity it doesn't know: fails, whatever the records say;
// - moderate: fails unless scripts/accepted-advisories.json has a record for that tree,
//   package and GHSA id;
// - low and info: reported only.
//
// The record file is a JSON array. Each record has exactly these fields:
//
//   { "tree": "root" or "signing", "package": "esbuild", "id": "GHSA-xxxx-xxxx-xxxx",
//     "reason": "why it stays open", "date": "YYYY-MM-DD" }
//
// A record whose advisory is gone is printed as stale, so it can be removed, but fails
// nothing. Audit output or a record file it cannot read fails closed.
//
//   node scripts/audit-shipped.ts <root-audit.json> <signing-audit.json> [records.json]
//
// Node built-ins only: the workflow runs it with no install.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const RECORDS = resolve(ROOT, 'scripts/accepted-advisories.json');

/** Severities that are only reported. */
const REPORTED = new Set(['low', 'info']);

type Finding = { version?: string; paths?: string[] };
type Advisory = {
	id?: number;
	module_name?: string;
	severity?: string;
	title?: string;
	url?: string;
	github_advisory_id?: string;
	findings?: Finding[];
};

export type AuditReport = { advisories: Record<string, Advisory> };

const TREES = ['root', 'signing'] as const;

export type TreeName = (typeof TREES)[number];

/** A moderate advisory left open on purpose. */
export type AcceptedAdvisory = {
	tree: TreeName;
	package: string;
	id: string;
	reason: string;
	date: string;
};

/** The report, or why it cannot be trusted. */
export function parseAudit(text: string): AuditReport | string {
	if (text.trim() === '') return 'empty audit output';
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		// Truncated or not JSON at all: never a pass.
		return 'audit output is not JSON';
	}
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return 'audit output is not a report object';
	}
	const report = value as Record<string, unknown>;
	if ('error' in report) return 'pnpm audit reported an error';
	const { advisories, metadata } = report;
	if (typeof advisories !== 'object' || advisories === null || Array.isArray(advisories)) {
		return 'audit output has no advisories map';
	}
	if (typeof metadata !== 'object' || metadata === null) return 'audit output has no metadata';
	return { advisories: advisories as Record<string, Advisory> };
}

const RECORD_FIELDS = ['tree', 'package', 'id', 'reason', 'date'] as const;

/** Whether this is a real calendar day written YYYY-MM-DD. */
function isDay(text: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
	const time = Date.parse(`${text}T00:00:00Z`);
	// Date.parse rolls 02-30 over to March: it must read back as the same day.
	return !Number.isNaN(time) && new Date(time).toISOString().startsWith(text);
}

/** What is wrong with one record, or null. */
function recordProblem(value: unknown): string | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'not an object';
	const record = value as Record<string, unknown>;
	for (const field of RECORD_FIELDS) {
		const text = record[field];
		if (typeof text !== 'string' || text.trim() === '') return `no ${field}`;
	}
	const extra = Object.keys(record).find(
		(key) => !(RECORD_FIELDS as readonly string[]).includes(key)
	);
	if (extra !== undefined) return `unknown field ${extra}`;
	const { tree, id, date } = record as Record<(typeof RECORD_FIELDS)[number], string>;
	if (!(TREES as readonly string[]).includes(tree)) return `unknown tree ${tree}`;
	if (!/^GHSA(-[0-9a-z]{4}){3}$/.test(id)) return `${id} is not a GHSA id`;
	if (!isDay(date)) return `${date} is not a YYYY-MM-DD date`;
	return null;
}

/** The records, or why the file cannot be trusted. */
export function parseRecords(text: string): AcceptedAdvisory[] | string {
	if (text.trim() === '') return 'record file is missing or empty';
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return 'record file is not JSON';
	}
	if (!Array.isArray(value)) return 'record file is not an array';
	for (const [index, record] of value.entries()) {
		const problem = recordProblem(record);
		if (problem !== null) return `record ${index + 1}: ${problem}`;
	}
	return value as AcceptedAdvisory[];
}

export type Verdict = { fatal: string[]; notes: string[] };

/** Sorts every advisory in one tree into fatal or a note, by the rules at the top. */
export function classify(
	tree: TreeName,
	report: AuditReport,
	records: readonly AcceptedAdvisory[]
): Verdict {
	const verdict: Verdict = { fatal: [], notes: [] };
	const own = records.filter((record) => record.tree === tree);
	const open = new Set<AcceptedAdvisory>();
	for (const [key, advisory] of Object.entries(report.advisories)) {
		const severity = advisory.severity ?? 'unknown';
		const paths = (advisory.findings ?? []).flatMap((finding) => finding.paths ?? []);
		const label = `${severity} ${advisory.module_name ?? '?'} (${advisory.url ?? `advisory ${advisory.id ?? key}`})`;
		const via = paths.slice(0, 3).join(', ');
		const line = `${tree}: ${label}${via ? ` via ${via}` : ''}`;
		const matching = own.filter(
			(record) =>
				record.package === advisory.module_name && record.id === advisory.github_advisory_id
		);
		for (const record of matching) open.add(record);
		if (REPORTED.has(severity)) verdict.notes.push(line);
		else if (severity !== 'moderate') verdict.fatal.push(line);
		else if (matching.length === 0) verdict.fatal.push(`${line}: no record`);
		else verdict.notes.push(`${line}: accepted ${matching[0].date}, ${matching[0].reason}`);
	}
	for (const record of own) {
		if (open.has(record)) continue;
		verdict.notes.push(`${tree}: stale record ${record.package} ${record.id}, remove it`);
	}
	return verdict;
}

/** The CLI: 0 when both trees pass, 1 otherwise. */
export function runAudit(
	inputs: { tree: TreeName; text: string }[],
	recordsText: string,
	log: (line: string) => void
): number {
	const parsed = parseRecords(recordsText);
	let failed = false;
	if (typeof parsed === 'string') {
		log(`audit-shipped: FAIL ${parsed}`);
		failed = true;
	}
	const records = typeof parsed === 'string' ? [] : parsed;
	for (const { tree, text } of inputs) {
		const report = parseAudit(text);
		if (typeof report === 'string') {
			log(`audit-shipped: FAIL ${tree}: ${report}`);
			failed = true;
			continue;
		}
		const { fatal, notes } = classify(tree, report, records);
		for (const line of fatal) log(`audit-shipped: FAIL ${line}`);
		for (const line of notes) log(`audit-shipped: note ${line}`);
		if (fatal.length > 0) failed = true;
	}
	log(
		`audit-shipped: ${failed ? 'failed' : 'no high or critical advisory, and every moderate one has a record'}`
	);
	return failed ? 1 : 0;
}

// import.meta.main is missing on Node < 24.2; fall back to argv.
const isEntry =
	import.meta.main ??
	(process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntry) {
	const [rootFile, signingFile, recordsFile = RECORDS] = process.argv.slice(2);
	const read = (file: string | undefined) => {
		if (file === undefined) return '';
		try {
			return readFileSync(file, 'utf8');
		} catch {
			// A missing file reads as empty, which both parsers fail closed on.
			return '';
		}
	};
	process.exitCode = runAudit(
		[
			{ tree: 'root', text: read(rootFile) },
			{ tree: 'signing', text: read(signingFile) }
		],
		read(recordsFile),
		(line) => console.log(line)
	);
}
