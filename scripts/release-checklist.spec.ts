// Pins docs/release-checklist-v0.2.5.md (10-release-v0-2 c-10, c-4; decisions
// release_gate, bad_update and test_devices). People fill the page in by hand, so each
// rule here is a function from the page's text to its problems: the page must have none,
// and a page with one thing broken must name it. Blank cells are fine at any time; a
// result needs a date, and on a row done on a test computer, which kind that was.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { REPORT_ADDRESS_SHAPE } from '../src/desktop/report-address.ts';

const page = readFileSync(
	new URL('../docs/release-checklist-v0.2.5.md', import.meta.url),
	'utf8'
).replaceAll('\r\n', '\n');

const COLUMNS = ['Row', 'Check', 'Who', 'Computer', 'Result', 'Date'];

type Row = { id: string; check: string; cells: string[] };

const cellsOf = (line: string) =>
	line
		.trim()
		.replace(/^\||\|$/g, '')
		.split('|')
		.map((cell) => cell.trim());

/** Every checklist row in page order. A checklist table is one whose first column is Row. */
function rowsOf(text: string): { headers: string[][]; rows: Row[] } {
	const headers: string[][] = [];
	const rows: Row[] = [];
	let inside = false;
	for (const line of text.split('\n')) {
		if (!line.startsWith('|')) {
			inside = false;
			continue;
		}
		const cells = cellsOf(line);
		if (cells[0] === 'Row') {
			inside = true;
			headers.push(cells);
		} else if (inside && !/^[-: ]*$/.test(cells[0])) {
			rows.push({ id: cells[0], check: cells[1] ?? '', cells });
		}
	}
	return { headers, rows };
}

const at = (text: string, ...patterns: RegExp[]) =>
	rowsOf(text).rows.findIndex((row) => patterns.every((pattern) => pattern.test(row.check)));

/** The page between a heading that matches and the next one of any level, code included. */
function stepsUnder(text: string, heading: RegExp): string {
	const lines = text.split('\n');
	const start = lines.findIndex((line) => /^#{2,3} /.test(line) && heading.test(line));
	if (start === -1) return '';
	const next = lines.findIndex((line, i) => i > start && /^#{2,3} /.test(line));
	return lines.slice(start + 1, next === -1 ? undefined : next).join('\n');
}

/** The lines of every code block. */
const commandsOf = (text: string) =>
	[...text.matchAll(/^ *```\w*\n([\s\S]*?)^ *```/gm)].flatMap((block) =>
		block[1].split('\n').filter((line) => line.trim() !== '')
	);

const SYSTEMS = ['macOS', 'Windows', 'Linux'];
const SELF_UPDATE = [/installed v0\.1\.5 updates itself to v0\.2\.5/];
const KEPT_DATA = [/v0\.1\.5/, /data is kept/];
const HAND_INSTALL = [/v0\.2\.5-rc\.1 installed by hand over v0\.1\.5/];
const NAMES_DATA = [/watches/i, /price history/i, /settings/i];
const ADDRESS_FILES = [/report address/, /files/, /only in the app's main bundle/];
const ADDRESS_LOGS = [/report address/, /build logs/, /none/];
const RELEASE_AUDIT = [/release-day package audit/i];

function missingRows(text: string): string[] {
	const wanted: [string, RegExp[]][] = [
		...SYSTEMS.map((system): [string, RegExp[]] => [
			`self-update on ${system}`,
			[new RegExp(`^${system}:`), ...SELF_UPDATE, ...NAMES_DATA]
		]),
		['a real captcha', [/real captcha/, /picture loads/]],
		['checks resuming after a solve', [/checks resume after/i]],
		['error-report server limits', [/error-report server limits/i]],
		['report address in the test release files', [/^v0\.2\.5-rc\.1 /, ...ADDRESS_FILES]],
		['report address in the release files', [/^v0\.2\.5 /, ...ADDRESS_FILES]],
		['report address in the test release logs', [/^v0\.2\.5-rc\.1 /, ...ADDRESS_LOGS]],
		['report address in the release logs', [/^v0\.2\.5 /, ...ADDRESS_LOGS]],
		['green repo-settings run on main', [/repo-settings run on main is green/]],
		['repo-settings token', [/REPO_SETTINGS_TOKEN/, /exists/, /name only/]],
		['release-day package audit', RELEASE_AUDIT],
		['Mac login launch', [/^macOS:/, /window open at a login launch/]],
		['Ubuntu steps', [/^Ubuntu 24\.04\+:/, /temporary command/, /undo/, /start at login/]]
	];
	return wanted.filter(([, patterns]) => at(text, ...patterns) === -1).map(([name]) => name);
}

const UBUNTU_ROW = [/^Ubuntu 24\.04\+:/, /temporary command/];
const NOTICE = /\*\*Some checks are limited on this computer\*\*/;
const ALLOW = 'sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0';
const RESTRICT = 'sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1';

/** What the Ubuntu steps must have someone see, in order: each numbered step with its rule. */
const UBUNTU_STEPS: [string, (step: string) => boolean][] = [
	['the notice before the command', (step) => /should open/.test(step) && NOTICE.test(step)],
	[
		'no notice after the command',
		(step) => step.includes(ALLOW) && /\bquit\b/i.test(step) && /notice should be gone/.test(step)
	],
	[
		'no notice after a new login',
		(step) => /log in again, but don't restart/.test(step) && /should be no notice/.test(step)
	],
	[
		'the notice back after the undo',
		(step) =>
			step.includes(RESTRICT) && /\bquit\b/i.test(step) && /notice should be back/.test(step)
	],
	[
		'running with the notice after a restart',
		(step) =>
			/restart and log in/i.test(step) &&
			/should be running/.test(step) &&
			/should show the notice/.test(step)
	]
];

/** The Ubuntu row and its steps: the app opens limited, in full after the command, then limited. */
function ubuntuProblems(text: string): string[] {
	const row = rowsOf(text).rows[at(text, ...UBUNTU_ROW)];
	if (!row) return ['no row'];
	const problems: string[] = [];
	if (!/notice before .*temporary command, gone after it, back after its undo/.test(row.check)) {
		problems.push('the row');
	}
	const steps = stepsUnder(text, new RegExp(`^### ${row.id.replace('.', '\\.')} `))
		.split(/^(?=\d+\. )/m)
		.filter((step) => /^\d/.test(step));
	// Step 4 undoes the command and step 5 restarts, but later rows open the app again.
	if (
		!/Before rows 2\.9, 2\.10 and 3\.5 on Ubuntu.*run the command from step 2 again/.test(
			steps.join('')
		)
	) {
		problems.push('the command again for later rows');
	}
	UBUNTU_STEPS.forEach(([name, passes], i) => {
		if (!passes(steps[i] ?? '')) problems.push(name);
	});
	return problems;
}

/** What a package audit step must have someone run, whole lines. */
const AUDIT_COMMANDS = [
	/^pnpm audit --json > \S+root\.json"$/,
	/^pnpm --dir signing audit --ignore-workspace --json > \S+signing\.json"$/,
	/^node scripts\/audit-shipped\.ts \S+root\.json" \S+signing\.json"$/
];

function auditProblems(text: string): string[] {
	const row = rowsOf(text).rows[at(text, ...RELEASE_AUDIT)];
	const commands = row ? commandsOf(stepsUnder(text, new RegExp(`^### ${row.id} `))) : [];
	// In order: the script reads what the two audits wrote.
	const found = AUDIT_COMMANDS.map((wanted) => commands.findIndex((line) => wanted.test(line)));
	return AUDIT_COMMANDS.filter((_, i) => found[i] === -1 || (i > 0 && found[i] < found[i - 1])).map(
		String
	);
}

/** The four limits the server-limits row stands for (c-10), each as its own numbered step. */
const SERVER_LIMITS: [string, RegExp][] = [
	['rate limit', /client key settings, set a rate limit/],
	['no stored IP addresses', /turn on \*\*Prevent Storing of IP Addresses\*\*/],
	['no location database', /check that no location database is set up/],
	['days of web server logs', /how many days the logs keep IP addresses/]
];

function limitProblems(text: string): string[] {
	const row = rowsOf(text).rows[at(text, /error-report server limits/i)];
	const steps = row ? stepsUnder(text, new RegExp(`^### ${row.id} `)) : '';
	const numbered = steps.split('\n').filter((line) => /^\d+\. /.test(line));
	return SERVER_LIMITS.filter(([, limit]) => !numbered.some((line) => limit.test(line))).map(
		([name]) => name
	);
}

const CLEANUP = /^Delete the copied app data$/;
/** The folders the page has people make, per system, as its delete commands name them. */
const COPIES: Record<string, string[]> = {
	macOS: [
		'rm -r ~/price-check-v0.1.5-data',
		'rm -r ~/Library/"Application Support"/price-check-rc-data'
	],
	Windows: [
		'Remove-Item -Recurse "$HOME\\price-check-v0.1.5-data"',
		'Remove-Item -Recurse "$env:APPDATA\\price-check-rc-data"'
	],
	Linux: ['rm -r ~/price-check-v0.1.5-data', 'rm -r ~/.config/price-check-rc-data']
};

/** The copies hold the key to the saved alert settings, so they go once nothing needs them. */
function cleanupProblems(text: string): string[] {
	const { rows } = rowsOf(text);
	const index = at(text, CLEANUP);
	if (index === -1) return ['no row'];
	const problems: string[] = [];
	if (index !== rows.length - 1) problems.push('not the last row');
	if (rows[index].cells[2] !== 'Michal') problems.push('not done by Michal');
	const steps = stepsUnder(text, new RegExp(`^### ${rows[index].id} `));
	for (const system of SYSTEMS) {
		const line = steps.split('\n').find((candidate) => candidate.startsWith(`| ${system}`)) ?? '';
		for (const command of COPIES[system]) {
			if (!line.includes(`\`${command}\``)) problems.push(`${system}: ${command}`);
		}
	}
	// A copy the page makes under a new name must be deleted here too.
	for (const [folder] of text.matchAll(/\bprice-check-[\w.-]*data\b/g)) {
		if (!steps.includes(folder)) problems.push(`never deleted: ${folder}`);
	}
	if (!/delete the snapshot/.test(steps)) problems.push('snapshots');
	if (
		!/\*\*Check the name first\.\*\*.*`price-check` is the app's own, and it must stay/.test(steps)
	)
		problems.push('no warning about the own folder');
	const commands = [...steps.matchAll(/`((?:rm|Remove-Item) [^`]+)`/g)].map((match) => match[1]);
	for (const command of commands) {
		if (!/-data"?$/.test(command)) problems.push(`deletes too much: ${command}`);
	}
	return problems;
}

const gateProblems = (text: string) =>
	SYSTEMS.filter(
		(system) =>
			at(
				text,
				new RegExp(`^${system}:`),
				...HAND_INSTALL,
				/data survives/i,
				/price check works/,
				/notification shows/
			) === -1
	);

/** The rows Amazon decides about: only these can wait with NOT_SEEN. */
const CAPTCHA_ROW = /real captcha|captcha is solved/;
const NOT_SEEN = 'not seen yet';
/** release_gate, 2026-12-30: no computer to check these on. macOS has no such way out. */
const OPTIONAL_ROW = /^(?:Windows|Linux|Ubuntu)\b/;
const NOT_CHECKED = 'not checked, no computer';
/** Rows done on a test computer. */
const COMPUTER_ROW = /^(?:macOS|Windows|Linux|Ubuntu)\b/;

function fillProblems(text: string): string[] {
	const { headers, rows } = rowsOf(text);
	const problems = headers
		.filter((header) => header.join() !== COLUMNS.join())
		.map((header) => `columns are ${header.join(', ')}`);
	for (const { id, check, cells } of rows) {
		if (cells.length !== COLUMNS.length) {
			problems.push(`${id}: ${cells.length} cells, not ${COLUMNS.length}`);
			continue;
		}
		const [, , who, computer, result, date] = cells;
		if (who !== 'Michal' && who !== 'Claude') problems.push(`${id}: Who is '${who}'`);
		if (result !== '' && date === '') problems.push(`${id}: a result without a date`);
		if (date !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(date)) problems.push(`${id}: date '${date}'`);
		// No captcha yet means no computer to name.
		const captcha = CAPTCHA_ROW.test(check);
		if (result === '' || (captcha && result === NOT_SEEN)) continue;
		if (OPTIONAL_ROW.test(check) && result === NOT_CHECKED) {
			if (computer !== '') problems.push(`${id}: '${NOT_CHECKED}' on '${computer}'`);
			continue;
		}
		// Row 3.2 of the page goes by these words.
		if (!/^(?:passed|failed)(?:,|$)/.test(result)) problems.push(`${id}: result '${result}'`);
		// test_devices: the page records which kind of computer was used.
		if ((captcha || COMPUTER_ROW.test(check)) && !/^(?:real|virtual)\b/.test(computer)) {
			problems.push(`${id}: a result without a real or virtual computer`);
		}
	}
	return problems;
}

/** What must come before "tag v0.2.5", and the kept data before the first test release. */
function orderProblems(text: string): string[] {
	const { rows } = rowsOf(text);
	const rcTag = at(text, /^Tag v0\.2\.5-rc\.1\b/);
	const tag = at(text, /^Tag v0\.2\.5(?!-)/);
	if (rcTag === -1 || tag === -1) return ['a tag row is missing'];
	const kept = SYSTEMS.map((system) => at(text, new RegExp(`^${system}:`), ...KEPT_DATA));
	const problems: string[] = [];
	if (kept.some((index) => index === -1 || index > rcTag)) problems.push('kept v0.1.5 data');
	const rehearsal = at(text, /rollback rehearsal/i);
	if (rehearsal < rcTag || rehearsal > tag) problems.push('rollback rehearsal');
	if (rows.some((row, i) => i > tag && /rc\.1/.test(row.check))) problems.push('rc rows');
	const audit = at(text, ...RELEASE_AUDIT);
	if (audit === -1 || audit > tag) problems.push('release-day package audit');
	if (rows.some((row, i) => i < tag && SELF_UPDATE[0].test(row.check)))
		problems.push('self-update');
	return problems;
}

function badUpdateProblems(text: string): string[] {
	const steps = stepsUnder(text, /^## If a self-update fails/);
	const problems: string[] = [];
	if (!/\*\*Claude\*\* turns the v0\.2\.5 release into a draft at once/.test(steps)) {
		problems.push('no draft at once');
	}
	if (!commandsOf(steps).some((line) => /gh release edit v0\.2\.5 .*--draft=true$/.test(line))) {
		problems.push('no draft command');
	}
	if (!/ships the fix as v0\.2\.6/.test(steps)) problems.push('no v0.2.6');
	return problems;
}

/**
 * The only commands that may touch the report address or search a file, whole lines. The
 * two searches print a count, never what matched.
 */
const ADDRESS_COMMANDS = [
	'read -rs PRICE_CHECK_REPORT_ADDRESS',
	'a="${PRICE_CHECK_REPORT_ADDRESS#*://}"; h="${a#*@}"',
	`LC_ALL=C grep -rlFf <(printf '%s\\n' "\${a%%@*}" "\${h%%[:/]*}") -- "$@" | wc -l`,
	'unset PRICE_CHECK_REPORT_ADDRESS'
];
const SEARCH_COMMANDS = [`grep -c 'with a report address' "$R/build.log"`];

/** The address, and the shell variables ADDRESS_COMMANDS copies it into. */
const ADDRESS_VARIABLES = /PRICE_CHECK_REPORT_ADDRESS|\$\{?[#!]?[ah]\b/;
const SEARCHES = /\b(?:grep|egrep|fgrep|rg|ag|ack|awk|sed|findstr|Select-String)\b/;
/** Commands that print variables without naming them. */
const PRINTS_VARIABLES = /(?:^|[;&|({]\s*)(?:env|printenv|set|export|declare|typeset)\b/;

/** Commands that could show the address: only its count may reach the screen. */
function addressLeaks(text: string): string[] {
	const inline = [...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]);
	const commands = commandsOf(text).map((line) => line.trim());
	const allowed = [...ADDRESS_COMMANDS, ...SEARCH_COMMANDS];
	const leaks = [...commands, ...inline].filter(
		(line) =>
			!allowed.includes(line) &&
			[ADDRESS_VARIABLES, SEARCHES, PRINTS_VARIABLES].some((pattern) => pattern.test(line))
	);
	for (const line of ADDRESS_COMMANDS) if (!commands.includes(line)) leaks.push(`missing: ${line}`);
	return leaks;
}

/**
 * Every dotted name the page uses that is not a host. Whole names, not endings: .app, .zip
 * and .md are real top-level domains. `$V-…` and `$1.files` are read without the `$`.
 */
const FILE_NAMES = new Set([
	'1.files',
	'README.md',
	'V-linux-x86_64.AppImage',
	'V-mac-universal.dmg',
	'V-mac-universal.zip',
	'V-win-x64.exe',
	'alerts.key',
	'app.asar',
	'app.asar.files',
	'audit-root.json',
	'audit-shipped.ts',
	'audit-signing.json',
	'build.log',
	'kernel.apparmor_restrict_unprivileged_userns',
	'latest-mac.yml',
	'main.js',
	'price-check-0.2.5-rc.1-linux-x86_64.AppImage',
	'price-check.db',
	'release.yml',
	'repo-settings.yml'
]);

function privateDetails(text: string): string[] {
	const urls = [...text.matchAll(/https?:\/\/([^/\s)'"`]+)/g)].map((match) => match[1]);
	const names = [...text.matchAll(/(?:[\p{L}\p{N}_-]+\.)+\p{L}[\p{L}\p{N}_-]+/gu)]
		.map((match) => match[0])
		.filter((name) => !FILE_NAMES.has(name));
	const hosts = [...urls, ...names].filter((host) => host !== 'github.com');
	const others = [
		/\b\d{1,3}(?:\.\d{1,3}){3}\b/,
		/\/(?:Users|home)\/\w+/,
		/[A-Z]:\\Users/i,
		/\b(?:sentry|dsn)\b/i,
		/\bgh[pousr]_\w+|\bgithub_pat_\w+/,
		REPORT_ADDRESS_SHAPE
	].flatMap((pattern) => pattern.exec(text)?.[0] ?? []);
	return [...hosts, ...others];
}

/** The page with one edit, which must change something. */
function broken(from: string | RegExp, to: string): string {
	const text = page.replace(from, to);
	expect(text, `nothing matched ${from}`).not.toBe(page);
	return text;
}

/** The page without the row whose Check matches. */
function without(...patterns: RegExp[]): string {
	const { id } = rowsOf(page).rows[at(page, ...patterns)];
	return broken(new RegExp(`^\\| ${id.replace('.', '\\.')} \\|.*\\n`, 'm'), '');
}

/** The page with one row's last cells replaced. */
function filledRow(id: string, computer: string, result: string, date: string): string {
	const row = rowsOf(page).rows.find((candidate) => candidate.id === id)!;
	const line = page.split('\n').find((text) => text.startsWith(`| ${id} |`))!;
	return page.replace(
		line,
		`| ${[...row.cells.slice(0, 3), computer, result, date].join(' | ')} |`
	);
}

const filled = (pattern: RegExp, computer: string, result: string, date: string) =>
	filledRow(rowsOf(page).rows[at(page, pattern)].id, computer, result, date);

describe('v0.2.5 release checklist', () => {
	it('every check has a row', () => {
		expect(missingRows(page)).toEqual([]);
		expect(auditProblems(page)).toEqual([]);
	});

	it('every check has a row: a missing one is named', () => {
		for (const system of SYSTEMS) {
			const row = [new RegExp(`^${system}:`), ...SELF_UPDATE];
			expect(missingRows(without(...row))).toEqual([`self-update on ${system}`]);
		}
		expect(missingRows(without(/real captcha/))).toEqual(['a real captcha']);
		expect(missingRows(without(/server limits/))).toEqual(['error-report server limits']);
		expect(missingRows(without(/repo-settings run/))).toEqual(['green repo-settings run on main']);
		expect(auditProblems(broken(/pnpm --dir signing audit/g, 'pnpm audit'))).toHaveLength(1);
	});

	it('Ubuntu steps: the notice before the command, none after it, and back after the undo', () => {
		expect(ubuntuProblems(page)).toEqual([]);
		// No line says that an app closes without the command, or needs it to start.
		expect(page).not.toMatch(/close straight away|only starts after/);
		expect(ubuntuProblems(without(...UBUNTU_ROW))).toEqual(['no row']);
		const breaks: [string | RegExp, string, string][] = [
			['gone after it, back after its undo', 'its undo', 'the row'],
			[NOTICE, 'nothing', 'the notice before the command'],
			['The notice should be gone', 'It should open', 'no notice after the command'],
			['There should be no notice', 'It should open', 'no notice after a new login'],
			['The notice should be back', 'It should open', 'the notice back after the undo'],
			['It should show the notice', 'It should open', 'running with the notice after a restart'],
			['run the command from step 2 again', 'go on', 'the command again for later rows']
		];
		for (const [from, to, problem] of breaks) {
			expect(ubuntuProblems(broken(from, to)), problem).toEqual([problem]);
		}
	});

	it('server limits: all four are steps of their row, and a missing one is named', () => {
		expect(limitProblems(page)).toEqual([]);
		for (const [name, limit] of SERVER_LIMITS) {
			const line = page.split('\n').find((text) => limit.test(text))!;
			expect(limitProblems(broken(`${line}\n`, '')), name).toEqual([name]);
		}
		const all = SERVER_LIMITS.map(([name]) => name);
		expect(limitProblems(without(/server limits/))).toEqual(all);
	});

	it('copied app data: the last row deletes every copy, and never the own folder', () => {
		expect(cleanupProblems(page)).toEqual([]);
		expect(cleanupProblems(without(CLEANUP))).toEqual(['no row']);
		const { id } = rowsOf(page).rows[at(page, CLEANUP)];
		const row = `| ${id} | Delete the copied app data | Michal |`;
		expect(cleanupProblems(broken(row, row.replace('Michal', 'Claude')))).toEqual([
			'not done by Michal'
		]);
		const first = page.split('\n').find((text) => text.startsWith('| 3.1 |'))!;
		const line = page.split('\n').find((text) => text.startsWith(row))!;
		const moved = page.replace(`${line}\n`, '').replace(first, `${line}\n${first}`);
		expect(cleanupProblems(moved)).toEqual(['not the last row']);
		for (const system of SYSTEMS) {
			for (const command of COPIES[system]) {
				// Only this system's line: macOS and Linux share a command.
				const own = page
					.split('\n')
					.find((text) => text.startsWith(`| ${system}`) && text.includes(command))!;
				const text = broken(own, own.replace(command, 'by hand'));
				expect(cleanupProblems(text), command).toEqual([`${system}: ${command}`]);
			}
		}
		expect(cleanupProblems(`${page}\nCopy it to \`price-check-spare-data\`.`)).toEqual([
			'never deleted: price-check-spare-data'
		]);
		expect(cleanupProblems(broken('delete the snapshot', 'keep the snapshot'))).toEqual([
			'snapshots'
		]);
		expect(cleanupProblems(broken('and it must stay', 'and it can go'))).toEqual([
			'no warning about the own folder'
		]);
		expect(
			cleanupProblems(broken('**Check the', 'Run `rm -r ~/.config/price-check`. **Check the'))
		).toEqual(['deletes too much: rm -r ~/.config/price-check']);
	});

	it('release gate: one hand install per OS, with data, a price check and a notification', () => {
		expect(gateProblems(page)).toEqual([]);
		expect(gateProblems(without(/^Windows:/, ...HAND_INSTALL))).toEqual(['Windows']);
		expect(gateProblems(broken(/, a notification shows/g, ''))).toEqual(SYSTEMS);
	});

	it('fillable: blank cells pass, a result needs a date and a real or virtual computer', () => {
		expect(rowsOf(page).headers).toHaveLength(3);
		expect(fillProblems(page)).toEqual([]);
		const row = /^macOS: v0\.2\.5-rc\.1/;
		expect(fillProblems(filled(row, '', '', ''))).toEqual([]);
		expect(fillProblems(filled(row, 'virtual, macOS 27', 'passed', '2026-12-31'))).toEqual([]);
		expect(fillProblems(filled(row, 'real', 'passed', ''))).toEqual([
			expect.stringContaining('a result without a date')
		]);
		expect(fillProblems(filled(row, '', 'passed', '2026-12-31'))).toEqual([
			expect.stringContaining('real or virtual')
		]);
		expect(fillProblems(broken('| Result | Date |', '| Result |'))).not.toEqual([]);
	});

	it('order: the kept data, the test release and the rehearsal come before "tag v0.2.5"', () => {
		expect(orderProblems(page)).toEqual([]);
		/** The page with the matching row moved to the end of the last table. */
		const last = (...patterns: RegExp[]) => {
			const { id } = rowsOf(page).rows[at(page, ...patterns)];
			const line = page.split('\n').find((text) => text.startsWith(`| ${id} |`))!;
			const end = page.split('\n').findLast((text) => /^\| 3\.\d+ \|/.test(text))!;
			return page.replace(`${line}\n`, '').replace(end, `${end}\n${line}`);
		};
		expect(orderProblems(last(/^Linux:/, ...KEPT_DATA))).toEqual(['kept v0.1.5 data']);
		expect(orderProblems(last(/rollback rehearsal/i))).toContain('rollback rehearsal');
		expect(orderProblems(last(/^Windows:/, ...HAND_INSTALL))).toEqual(['rc rows']);
		expect(orderProblems(last(...RELEASE_AUDIT))).toEqual(['release-day package audit']);
	});

	it('bad update: Claude turns the release into a draft at once, and the fix is v0.2.6', () => {
		expect(badUpdateProblems(page)).toEqual([]);
		expect(badUpdateProblems(broken('a draft at once', 'a draft'))).toEqual(['no draft at once']);
		expect(badUpdateProblems(broken('the fix as v0.2.6', 'the fix'))).toEqual(['no v0.2.6']);
	});

	it('fillable: "not seen yet" needs only a date, on the two captcha rows alone', () => {
		for (const row of [/real captcha/, /captcha is solved/]) {
			expect(fillProblems(filled(row, '', 'not seen yet', '2026-12-31'))).toEqual([]);
			expect(fillProblems(filled(row, '', 'not seen yet', ''))).toEqual([
				expect.stringContaining('a result without a date')
			]);
			expect(fillProblems(filled(row, '', 'passed', '2026-12-31'))).toEqual([
				expect.stringContaining('real or virtual')
			]);
		}
		const others = rowsOf(page).rows.filter(({ id }) => id !== '2.9' && id !== '2.10');
		expect(others).toHaveLength(rowsOf(page).rows.length - 2);
		for (const { id } of others) {
			const text = filledRow(id, 'real', 'not seen yet', '2026-12-31');
			expect(fillProblems(text), id).toEqual([`${id}: result 'not seen yet'`]);
		}
	});

	it('fillable: "not checked, no computer" is for the Windows, Linux and Ubuntu rows alone', () => {
		const optional = ['1.5', '1.6', '2.5', '2.6', '2.8', '3.4', '3.5'];
		for (const { id } of rowsOf(page).rows) {
			const problems = fillProblems(filledRow(id, '', NOT_CHECKED, '2026-12-31'));
			if (!optional.includes(id)) {
				expect(problems, id).toContain(`${id}: result '${NOT_CHECKED}'`);
				continue;
			}
			expect(problems, id).toEqual([]);
			expect(fillProblems(filledRow(id, '', NOT_CHECKED, '')), id).toEqual([
				`${id}: a result without a date`
			]);
			expect(fillProblems(filledRow(id, 'real', NOT_CHECKED, '2026-12-31')), id).toEqual([
				`${id}: '${NOT_CHECKED}' on 'real'`
			]);
		}
	});

	it('release gate: only the Windows, Linux and Ubuntu rows may go unchecked', () => {
		const tagRc = stepsUnder(page, /^### 2\.1 /);
		expect(tagRc).toContain(`Rows 1.5 and 1.6 may say \`${NOT_CHECKED}\``);
		const tag = stepsUnder(page, /^### 3\.2 /);
		expect(tag).toMatch(/The result of row 2\.4 starts with `passed`/);
		expect(tag).toContain(`Rows 2.5, 2.6 and 2.8 start with \`passed\` or say \`${NOT_CHECKED}\``);
		expect(page).toMatch(/milestone closes only when row 3\.3 has passed/);
	});

	it('fillable: every row filled as its own steps say is accepted', () => {
		/** Results the steps ask for in other words than a bare "passed", quoted on the page. */
		const special: Record<string, string[]> = {
			'1.3': ['passed, logs kept 14 days'],
			'2.7': ['passed, window opened', 'passed, window stayed closed', 'failed, no icon'],
			'2.8': ['passed', 'failed, step 3'],
			'2.9': ['not seen yet', 'passed', 'failed'],
			'2.10': ['not seen yet', 'passed', 'failed']
		};
		for (const { id, cells } of rowsOf(page).rows) {
			for (const result of special[id] ?? ['passed', 'failed']) {
				expect(page, id).toContain(`\`${result}\``);
				const used = result === 'not seen yet' ? '' : 'virtual, Ubuntu 24.04';
				const computer = cells[3] === 'n/a' ? 'n/a' : used;
				expect(fillProblems(filledRow(id, computer, result, '2026-12-31')), id).toEqual([]);
			}
		}
	});

	it('never shows the address: only counting searches, and no command prints it or a part', () => {
		expect(addressLeaks(page)).toEqual([]);
		expect(addressLeaks(broken(/(grep -rlFf .*) \| wc -l/, '$1'))).not.toEqual([]);
		expect(addressLeaks(broken("grep -c 'with", "grep 'with"))).toHaveLength(1);
		for (const command of [
			'echo "$PRICE_CHECK_REPORT_ADDRESS"',
			'echo "$h"',
			'echo "${a%%@*}"',
			'printf %s $a',
			'b="$h"',
			'count_files "$R"; echo $h',
			'printenv',
			'true; set',
			'grep -r report "$R"'
		]) {
			const text = broken(
				'count_files "$R/build.log"\n',
				`count_files "$R/build.log"\n${command}\n`
			);
			expect(addressLeaks(text), command).toEqual([command]);
			expect(addressLeaks(`${page}\nRun \`${command}\`.`), command).toEqual([command]);
		}
	});

	it('no private details: github.com is the only host, and no home path, token or address', () => {
		expect(privateDetails(page)).toEqual([]);
		for (const host of [
			'reports.example.org',
			'reports.example.app',
			'reports.example.zip',
			'reports.example.md',
			'1.example.org',
			'0.2.5.example.app',
			'api.github.com'
		]) {
			expect(privateDetails(`${page}\n${host}`), host).toEqual([host]);
			expect(privateDetails(`${page}\nhttps://${host}/x`), host).toContain(host);
		}
	});
});
