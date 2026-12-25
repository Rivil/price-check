// pnpm ci:policy — supply-chain policy for .github/workflows (spec c-5).
//
// Rules:
// - Every `uses:` is a local `./path`, `owner/repo[/path]@<40 lowercase hex>`, or
//   `docker://image@sha256:<64 hex>`. Tags, branches and short SHAs are mutable.
// - Workflow-level `permissions:` is present and exactly `contents: read`.
// - Job-level `permissions:` is `{}`, `contents: read` or `contents: none`. The only
//   way past that is WRITE_SCOPE_ALLOWLIST: a listed workflow file may grant its
//   listed scopes `write`, at job level only (today: release.yml, contents).
// - A secret-bearing job (it names a SIGNING_SECRETS variable, reads secrets
//   dynamically, or takes an environment) runs only what an allowlist admits, so no
//   project install, build or test code runs beside the signing credentials (c-26,
//   decision signing_job_split): actions from SECRET_JOB_ACTIONS, bash, and run
//   commands that are plain shell (set, umask, export, echo, printf, base64, mkdir, rm,
//   test, true, false, exit), `shopt -s nullglob|dotglob`, `shasum -a 256 -c …`,
//   `tar -cf <file> [-C <dir>] [members]`, `tar -xf <file> -C <dir>` into one of
//   UNPACK_DIRECTORIES, the p8 trap, `pnpm install --dir signing --frozen-lockfile
//   --ignore-scripts [--ignore-workspace]` and `node scripts/sign-mac.ts …`. Anything
//   else, including a command substitution, a heredoc, a folded run or a command it
//   cannot split, is a violation. So is a line bash
//   may read differently from this checker, refused rather than interpreted: a backslash
//   that ends a comment, precedes trailing whitespace or splits a word across lines, a
//   character outside printable ASCII, an unquoted { (a brace expansion, a {NAME}
//   redirection; write "${NAME}" quoted) and $'…' quoting. So is setting a
//   LOADER_VARIABLES name (NODE_OPTIONS, PATH, PERL5OPT, DYLD_*…) by a NAME=x word,
//   export, any printf -v or an env: key there or at workflow level, and any mention of
//   $GITHUB_ENV or $GITHUB_PATH in its runs: each would make an allowed command load
//   other code. A signing secret named outside any job is a violation too: it cannot
//   be confined to a job. No tar word there holds an unquoted variable, and no member to
//   pack starts with any: it could be an option. And a redirect writes only to a file descriptor, /dev/null
//   or a path under $RUNNER_TEMP or UNPACK_DIRECTORIES (REDIRECT_TARGET); so RUNNER_TEMP
//   may not be set either.
// - A secret-bearing job's download-artifact has a `path:` in a fresh dir under
//   ${{ runner.temp }}: without one it extracts over the checkout, where the artefact
//   could replace the scripts the job then runs with the secrets (SEC-18).
// - Any step that names a .p8 file first sets P8_TRAP, so the decoded key leaves
//   RUNNER_TEMP when the step exits, passed or failed, and names no .p8 but the one
//   the trap removes (c-15).
// - The report address (07-error-reporting c-12, decision address_injection) is named
//   only in release.yml's three build jobs, each time as the one env entry of a step
//   that reads exactly REPORT_ADDRESS_STEP: install, package and test steps run
//   dependency code and never see it. Those jobs read no other secret. It is not one of
//   SIGNING_SECRETS: a job that names one of those may not run the project install.
// - No line, comments included, holds a lone CR, NEL, U+2028, U+2029, vertical tab or
//   form feed: a YAML reader or bash may break the line there, and this checker does not.
// - A job's `defaults:` and its `run:` are bare block keys over plain `key: value` lines:
//   no flow map, quoted key, anchor, alias, merge key, tag or `? key`. So that none can
//   hide, `jobs:`, each job id and each job-level key are bare too, and a job is a block.
//   No other top-level key may spell jobs: with a value on its line, quoted, escaped,
//   tagged or in another case.
// - A job that reads any secret, secret-bearing or not, has no `container:` or
//   `services:`, and no `working-directory:` outside SECRET_JOB_DIRECTORIES, its own
//   defaults and the workflow's included. In a secret-bearing job's runs, and in any
//   other step given a secret, the shell expands only $NAME, ${NAME}, $1 and $#: every
//   other $ or backtick, <( and >( is a violation, in quotes and comments too, because
//   this rule does not track them. Nor may a line hold, outside quotes and comments, a
//   file pattern (*, ?, […]), a ~ that starts a word or a value, or a brace list, or leave
//   a quote open; only release.yml's RUNNER_TEMP_FILES line may.
//   A step is given a secret when its own lines, its
//   job's lines outside the steps or the workflow's lines outside the jobs use the
//   secrets context. A YAML alias, escape or `? key` there could hide any of this, so it
//   is a violation too. GitHub's built-in token read as github.token is exempt on
//   purpose: release.yml's publish step uses it beside an array expansion.
//   secrets.GITHUB_TOKEN is a secret like any other.
// - Every line outside a block scalar's body has a form LINE lists, the ones this repo uses,
//   so YAML and this checker read the same lines. A value ends on its own line, and no
//   deeper line follows it: no quote, [ or { left open, no anchor, alias, tag or ? key, no
//   flow map but {}. Only `key: |` or `key: >` with a plain key starts a body to skip.
//
// No YAML library (no new supply-chain dependency): a line-based reader that fails
// closed. Any line, `permissions` or `uses` it cannot classify is a violation.
// Runs under Node type stripping: erasable syntax only, no $app/* imports.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPORT_ADDRESS_ENV } from '../src/desktop/report-address.ts';

export type Violation = { file: string; line: number; message: string };

/**
 * Workflow file name → scopes its jobs may grant `write`. Per file, not per job:
 * release.yml's publish job is the only one that may write (decision
 * release_pipeline), which scripts/release-workflow.spec.ts pins per job.
 */
export const WRITE_SCOPE_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
	'release.yml': ['contents']
};

type Entry = { line: number; indent: number; text: string };
type Frame = { indent: number; key: string };

const SHA_REF = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\/[^@\s]+)?@[0-9a-f]{40}$/;
const DOCKER_DIGEST = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;
const KEY = /^([A-Za-z0-9_-]+)\s*:(?:\s+(.*))?$/;

/** A pattern for a whole text, never a part of one. */
const whole = (source: string) => new RegExp(`^(?:${source})$`);
/** What stands on a key's line when a block scalar follows. */
const HEAD = String.raw`[|>][+-]?`;
const BLOCK_HEAD = whole(HEAD);
const QUOTED = String.raw`'(?:[^']|'')*'|"(?:[^"\\]|\\.)*"`;
/** Printable ASCII with no `: `, no ` #` and no colon at the end: YAML ends it there too. */
const PLAIN = String.raw`(?:[\w./$]|-(?=[!-~]))(?:[!-9;-~]|:(?=[!-~])|[ \t]+(?=[!-"$-~]))*`;
/** `[a, 'b']`: names and quoted strings only, nothing nested. */
const LIST_ITEM = String.raw`(?:${QUOTED}|\w[\w./-]*)`;
const LIST = String.raw`\[ *${LIST_ITEM}(?: *, *${LIST_ITEM})* *\]`;
const VALUE = String.raw`${QUOTED}|${PLAIN}|${LIST}|\[\]|\{\}`;
const PLAIN_KEY = String.raw`\w[\w-]*(?: \w[\w-]*)*`;
/** With no escape. The path walk reads no such key, so the rules that need a bare one refuse it. */
const QUOTED_KEY = String.raw`"\w[\w -]*"|'\w[\w -]*'`;
/**
 * Every line a workflow may hold outside block scalar bodies, blank and comment lines,
 * without its indent: `key:` and `key: value`, `key: |` with a plain key, each after an
 * optional `- `, then `- value` and a bare `-`. A value ends on its line. `text` is the line
 * without its comment.
 */
const LINE = whole(
	String.raw`(?<text>(?<dash>- +)?(?:${PLAIN_KEY} *: +(?<head>${HEAD})|(?:${PLAIN_KEY}|${QUOTED_KEY}) *:(?: +(?<value>${VALUE}))?)|-(?: +(?<item>${VALUE}))?)(?:[ \t]+#.*|[ \t]*)`
);
// A `permissions` / `uses` key anywhere on a line (block or flow style), so one the
// path walk did not classify is still caught.
const PERMISSIONS_KEY = /(^|[\s{,-])["']?permissions["']?\s*:/;
const USES_KEY = /(^|[\s{,-])["']?uses["']?\s*:/;

const NOT_A_FORM =
	'is not a line the policy can read; write key: value, - value or key: |, with no anchor, alias or tag, and end each value on its line';
const CARRIES_ON = 'is indented under a value that ended on an earlier line';

/** For a line LINE refuses: a # in quotes counts as a comment here. */
const stripComment = (text: string) => text.replace(/\s+#.*$/, '');

function unquote(value: string): string {
	const v = value.trim();
	if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0]) return v.slice(1, -1);
	return v;
}

/**
 * Significant lines: no blanks, no comments, no block-scalar bodies (`run: |`). `odd` are
 * those YAML may read differently from this checker.
 */
function entries(text: string): {
	list: Entry[];
	tabs: number[];
	odd: { line: number; message: string }[];
} {
	const list: Entry[] = [];
	const tabs: number[] = [];
	const odd: { line: number; message: string }[] = [];
	// The column a block scalar's body, or a finished value's next line, may not pass.
	let body = Infinity;
	let finished = Infinity;
	text.split(/\r?\n/).forEach((raw, i) => {
		const line = i + 1;
		if (/^[ \t]*$/.test(raw)) return;
		const indent = raw.search(/[^ ]/);
		if (indent > body) return;
		body = Infinity;
		if (/^ *\t/.test(raw)) tabs.push(line);
		if (/^[ \t]*#/.test(raw)) return;
		// Later in the file it would start a second document.
		if (raw === '---' && list.length === 0) return;
		const { text, dash, head, value, item } = LINE.exec(raw.slice(indent))?.groups ?? {};
		const content = text ?? stripComment(raw.trim());
		if (text === undefined) odd.push({ line, message: `'${content}' ${NOT_A_FORM}` });
		else if (indent > finished) odd.push({ line, message: `'${content}' ${CARRIES_ON}` });
		list.push({ line, indent, text: content });
		// For `- key: |` the key sits after the dash: use the key's column, or the step's
		// sibling keys get swallowed.
		const column = indent + (dash ?? '').length;
		if (head !== undefined) body = column;
		finished = (value ?? item) === undefined ? Infinity : column;
	});
	return { list, tabs, odd };
}

/** Key path of every entry, e.g. ['jobs', 'build', 'steps', '-', 'with']. */
function withPaths(list: Entry[]): { entry: Entry; path: string[]; key: string | null }[] {
	const stack: Frame[] = [];
	return list.map((entry) => {
		while (stack.length && stack[stack.length - 1].indent >= entry.indent) stack.pop();
		const path = stack.map((f) => f.key);
		let text = entry.text;
		let indent = entry.indent;
		if (text === '-' || text.startsWith('- ')) {
			stack.push({ indent, key: '-' });
			path.push('-');
			text = text.slice(1).trimStart();
			indent += 2;
		}
		const m = KEY.exec(text);
		const key = m ? m[1] : null;
		if (key) stack.push({ indent, key });
		return { entry, path, key };
	});
}

/** `key: value` children of the block opened at `start`, or null if not a flat block. */
function children(
	list: Entry[],
	start: number
): { key: string; value: string; line: number }[] | null {
	const parent = list[start].indent;
	const out: { key: string; value: string; line: number }[] = [];
	let childIndent = -1;
	for (let i = start + 1; i < list.length && list[i].indent > parent; i++) {
		const e = list[i];
		if (childIndent < 0) childIndent = e.indent;
		const m = KEY.exec(e.text);
		if (e.indent !== childIndent || !m || m[2] === undefined) return null;
		out.push({ key: m[1], value: unquote(m[2]), line: e.line });
	}
	return out.length ? out : null;
}

function checkPermissions(
	file: string,
	list: Entry[],
	idx: number,
	level: 'workflow' | 'job',
	writable: readonly string[]
): Violation[] {
	const entry = list[idx];
	const at = (line: number, message: string): Violation => ({ file, line, message });
	const value = unquote(KEY.exec(entry.text.replace(/^-\s*/, ''))?.[2] ?? '');
	const where = level === 'workflow' ? 'workflow-level' : 'job-level';

	if (value !== '') {
		if (level === 'job' && value === '{}') return [];
		if (value === 'read-all' || value === 'write-all')
			return [at(entry.line, `${where} permissions: ${value} grants every scope`)];
		if (value.startsWith('{'))
			return [at(entry.line, `${where} flow-style permissions cannot be verified; use a block`)];
		return [at(entry.line, `${where} permissions: '${value}' is not an allowed form`)];
	}

	const kids = children(list, idx);
	if (!kids) return [at(entry.line, `${where} permissions block cannot be classified`)];

	if (level === 'workflow') {
		const bad = kids.filter((k) => !(k.key === 'contents' && k.value === 'read'));
		if (bad.length)
			return bad.map((k) =>
				at(
					k.line,
					`workflow-level permissions must be exactly contents: read, found ${k.key}: ${k.value}`
				)
			);
		if (kids.length === 1) return [];
		return [at(entry.line, 'workflow-level permissions must be exactly one contents: read')];
	}

	const out: Violation[] = [];
	for (const k of kids) {
		if (k.key === 'contents' && (k.value === 'read' || k.value === 'none')) continue;
		if (k.value === 'write' && writable.includes(k.key)) continue;
		out.push(at(k.line, `job-level permissions may not grant ${k.key}: ${k.value}`));
	}
	return out;
}

// ---------------------------------------------------------------- secret-bearing jobs

/** The release signing secrets (05-release decision release_secrets). */
export const SIGNING_SECRETS = [
	'CSC_LINK',
	'CSC_KEY_PASSWORD',
	'APPLE_API_KEY_P8_BASE64',
	'APPLE_API_KEY_ID',
	'APPLE_API_ISSUER'
] as const;

/** Actions a secret-bearing job may use: none of them runs project code. */
export const SECRET_JOB_ACTIONS: readonly string[] = [
	'actions/checkout',
	'actions/setup-node',
	'pnpm/action-setup',
	'actions/download-artifact',
	'actions/upload-artifact'
];

/** The only dirs a secret-bearing job may unpack a tar into, spelled exactly so. */
export const UNPACK_DIRECTORIES: readonly string[] = ['dist-packaged'];

/** The working directories a job that reads a secret may set: none, it needs none. */
export const SECRET_JOB_DIRECTORIES: readonly string[] = [];

/** The cleanup every step that handles a .p8 key sets before touching it (c-15). */
export const P8_TRAP = `trap 'rm -f "$RUNNER_TEMP/AuthKey.p8"' EXIT`;
const P8_FILE = '$RUNNER_TEMP/AuthKey.p8';

const SECRET_NAME = new RegExp(`\\b(${SIGNING_SECRETS.join('|')})\\b`);
// secrets[…], toJSON(secrets) and `secrets: inherit` reach any secret by a computed name.
const DYNAMIC_SECRETS = /\bsecrets\s*\[|\(\s*secrets\s*\)|\bsecrets\s*:\s*inherit\b/;
const keyAnywhere = (key: string) => new RegExp(`(^|[\\s{,-])["']?${key}["']?\\s*:`);
const ENVIRONMENT_KEY = keyAnywhere('environment');
const RUN_KEY = keyAnywhere('run');
const SHELL_KEY = keyAnywhere('shell');
const P8_MENTION = /\.p8\b/i;
const P8_PATHS = /[^\s'"=<>|;&()]*\.p8\b/gi;

/**
 * Variables that change what node, bash, perl (shasum is a perl script) or the dynamic
 * loader loads (DYLD_* too). A secret-bearing job never sets them, by any route, or an
 * allowed command loads other code beside the secrets:
 * NODE_OPTIONS=--import=./x.ts node scripts/sign-mac.ts.
 */
export const LOADER_VARIABLES: readonly string[] = [
	'NODE_OPTIONS',
	'NODE_PATH',
	'NODE_EXTRA_CA_CERTS',
	'BASH_ENV',
	'ENV',
	'PATH',
	'PERL5OPT',
	'PERL5LIB',
	'PERLLIB',
	'LD_PRELOAD',
	'LD_LIBRARY_PATH',
	// Loads nothing, but says where REDIRECT_TARGET lets a redirect write.
	'RUNNER_TEMP'
];
const isLoaderVariable = (name: string) =>
	LOADER_VARIABLES.includes(name) || name.startsWith('DYLD_');
const setsLoader = (name: string) =>
	name === 'RUNNER_TEMP'
		? `may not set ${name}: it changes where a redirect writes`
		: `may not set ${name}: it changes what node, bash, perl or the loader loads`;
/** A loader variable as a YAML key, block or flow (an env: entry, wherever it sits). */
const LOADER_KEY = new RegExp(
	`(?:^|[\\s{,-])["']?(${LOADER_VARIABLES.join('|')}|DYLD_[A-Za-z0-9_]*)["']?\\s*:`
);
/**
 * A download-artifact `path:` a secret-bearing job may use: a fresh dir under
 * ${{ runner.temp }}, never RUNNER_TEMP itself (the .p8 key is written there) and no
 * `.` / `..` segment. A literal $RUNNER_TEMP does not count: the action does not
 * expand it, so it would name a dir in the workspace.
 */
const RUNNER_TEMP_PATH = /^\$\{\{\s*runner\.temp\s*\}\}(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/;
/** The runner files whose lines become later steps' environment and PATH. */
const RUNNER_ENV_FILES = /\bGITHUB_(ENV|PATH)\b/;
/** A shell assignment word, `NAME=` or `NAME+=`; group 1 is the name. */
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;

/** Commands a secret-bearing job may run with any arguments. */
const PLAIN_SHELL = new Set([
	'set',
	'umask',
	'export',
	'echo',
	'printf',
	'base64',
	'mkdir',
	'rm',
	'test',
	'[',
	'true',
	'false',
	'exit'
]);

/**
 * Any shell expansion but $NAME, ${NAME}, $1 and $#: another $, a backtick or a process
 * substitution (its ( may sit past a line continuation). A ${{ }} expression counts:
 * GitHub pastes its value into the script.
 */
const OTHER_EXPANSION = /`|[<>](?:\(|\\$)|\$(?![A-Za-z_1#]|\{[A-Za-z_][A-Za-z0-9_]*\})/;
const expandsMore = (text: string) =>
	`'${text}' expands more than a variable; only $NAME, \${NAME}, $1 and $# may expand`;

/** An escaped character, a quoted string or a comment: text the shell takes as it is. */
const INERT_TEXT = /\\.|'[^']*'|"(?:[^"\\]|\\.)*"|(?<=^|(?<!\\)[ \t;&|()<>])#.*/g;
/**
 * In a line with its INERT_TEXT masked: a quote left open, a file pattern, a brace list
 * (not a lone {, which opens a group), or a ~ where a word or an assigned value starts. A
 * [ a continuation splits from its ] counts.
 */
const WORD_EXPANSION = /['"*?]|\[\S*[\]\\]|(?<!\$)\{(?!\s|$)|(?:^|[\s;&|()<>:]|\S=)~/;
/** The one file pattern allowed: release.yml counts the files in its download dir. */
const RUNNER_TEMP_FILES = /^set -- "\$RUNNER_TEMP\/[A-Za-z0-9_-]+"\/\*$/;

/**
 * Why a script line expands to more than its variables, or null. `text` is the line as
 * reported, `script` as the shell gets it.
 */
function expansionReason(text: string, script = text): string | null {
	if (OTHER_EXPANSION.test(text)) return expandsMore(text);
	if (RUNNER_TEMP_FILES.test(text) || !WORD_EXPANSION.test(script.replace(INERT_TEXT, '_')))
		return null;
	return `'${text}' holds a file pattern, a ~, a brace list or an open quote; quote it on one line`;
}

/**
 * Where a secret-bearing job's redirect may write, as the target is spelled: /dev/null
 * or a path with no `.` / `..` segment under $RUNNER_TEMP or an unpack directory.
 */
const REDIRECT_TARGET = new RegExp(
	`^(?:/dev/null|(?:\\$RUNNER_TEMP|\\$\\{RUNNER_TEMP\\}|${UNPACK_DIRECTORIES.join('|')})(?:/[A-Za-z0-9_][A-Za-z0-9_.-]*)+)$`
);

type Pathed = { entry: Entry; path: string[]; key: string | null };
type ScriptLine = { line: number; text: string };
/** A script line as written (`raw`) and trimmed (`text`). */
type RawLine = ScriptLine & { raw: string };
type Script = { style: 'inline' | 'literal' | 'folded'; escaped: boolean; lines: RawLine[] };

const valueOf = (entry: Entry) => KEY.exec(entry.text.replace(/^-\s*/, ''))?.[2] ?? '';
const isComment = (text: string) => text.trim().startsWith('#');

/** A step's `run:` script: its inline value, or its block scalar's body lines. */
function runScript(raw: string[], entry: Entry): Script {
	const bare = entry.text.replace(/^-\s*/, '');
	const value = (KEY.exec(bare)?.[2] ?? '').trim();
	if (!BLOCK_HEAD.test(value)) {
		// A double-quoted YAML value turns \n into a line break the shell then sees.
		const escaped = value.startsWith('"') && value.includes('\\');
		const text = unquote(value);
		return { style: 'inline', escaped, lines: [{ line: entry.line, text, raw: text }] };
	}
	// Same rule as entries(): the body is indented past the key's column.
	const column = entry.indent + (entry.text.length - bare.length);
	const lines: RawLine[] = [];
	for (let i = entry.line; i < raw.length; i++) {
		const text = raw[i].trim();
		// A blank line stays: it ends a command continued onto it.
		if (text !== '' && raw[i].length - raw[i].trimStart().length <= column) break;
		lines.push({ line: i + 1, text, raw: raw[i] });
	}
	return { style: value.startsWith('>') ? 'folded' : 'literal', escaped: false, lines };
}

/**
 * Why bash may not read this line, or join it to the next, as logicalLines and
 * shellCommands do. Null for a plain line and an ordinary continuation (`cmd \`).
 */
function misreadReason({ text, raw }: RawLine): string | null {
	// YAML breaks a line at a lone CR or a NEL, and trim() strips spaces bash keeps.
	if (/[^\t -~]/.test(raw)) return 'a character outside printable ASCII';
	if (/\\\s+$/.test(raw)) return 'a backslash before trailing whitespace continues nothing';
	const tail = /\\+$/.exec(text)?.[0].length ?? 0;
	if (tail === 0) return null;
	// Any # that could start a comment, quoted or not.
	if (/(^|[\s;&|()<>])#/.test(text)) return 'a backslash that ends a comment continues nothing';
	// An escaped space is part of a word, so it does not count as the space before.
	if (tail % 2 === 1 && !/[^\\][ \t]\\$/.test(text))
		return 'a continuation needs a space before its backslash';
	return null;
}

/** Joins backslash-continued lines (an odd run of trailing backslashes). */
function logicalLines(lines: ScriptLine[]): ScriptLine[] {
	const out: ScriptLine[] = [];
	let pending: ScriptLine | null = null;
	for (const l of lines) {
		const current: ScriptLine = pending
			? { line: pending.line, text: pending.text + l.text }
			: { ...l };
		const tail = /\\+$/.exec(current.text)?.[0].length ?? 0;
		if (tail % 2 === 1) pending = { line: current.line, text: current.text.slice(0, -1) };
		else {
			pending = null;
			out.push(current);
		}
	}
	// A continuation on the last line: keep the backslash, so the line cannot be split.
	if (pending) out.push({ line: pending.line, text: `${pending.text}\\` });
	return out;
}

/** A simple command's words, and whether one of them holds an unquoted variable. */
type Command = { words: string[]; loose: boolean };
/** A line's commands, and the target of each redirect that writes, as spelled. */
type ShellLine = { commands: Command[]; written: string[] };

/**
 * One shell line as its simple commands' words, quotes removed and redirections
 * taken out. Null when it cannot tell what runs: a command substitution, process
 * substitution, heredoc, unbalanced quote, dangling redirection, unquoted { (a brace
 * expansion or a {NAME} redirection makes other words of it) or $'…' (its \' does not
 * end the quote).
 */
function shellCommands(line: string): ShellLine | null {
	if (/\$\(|`|<\(|>\(|<</.test(line)) return null;
	const commands: Command[] = [];
	const written: string[] = [];
	let words: string[] = [];
	let loose = false;
	let word: string | null = null;
	// Set when the next word is a redirection target, not an argument: whether the
	// redirection writes, and where the target may start.
	let target: { writes: boolean; from: number } | null = null;
	let i = 0;
	const endWord = () => {
		if (word === null) return;
		if (target === null) words.push(word);
		else if (target.writes) written.push(line.slice(target.from, i).trim());
		target = null;
		word = null;
	};
	const endCommand = () => {
		endWord();
		if (words.length) commands.push({ words, loose });
		words = [];
		loose = false;
	};
	for (; i < line.length; i++) {
		const c = line[i];
		if (c === "'") {
			const end = line.indexOf("'", i + 1);
			if (end < 0) return null;
			word = (word ?? '') + line.slice(i + 1, end);
			i = end;
		} else if (c === '"') {
			let text = '';
			let j = i + 1;
			for (; j < line.length && line[j] !== '"'; j++) {
				// Inside double quotes a backslash escapes only $ ` " \.
				if (line[j] === '\\' && '$`"\\'.includes(line[j + 1] ?? '')) j++;
				text += line[j];
			}
			if (j >= line.length) return null;
			word = (word ?? '') + text;
			i = j;
		} else if (c === '\\') {
			if (i + 1 >= line.length) return null;
			word = (word ?? '') + line[++i];
		} else if (c === ' ' || c === '\t') {
			endWord();
		} else if (c === '#' && word === null) {
			break;
		} else if (c === '{' || (c === '$' && line[i + 1] === "'")) {
			return null;
		} else if (c === ';' || c === '&' || c === '|') {
			if (target && word === null) return null;
			endCommand();
		} else if (c === '<' || c === '>') {
			// An all-digit word right before the operator is its fd (2>), not an argument.
			if (word !== null && /^\d+$/.test(word)) word = null;
			else endWord();
			if (target) return null;
			let j = i + 1;
			while (j < line.length && '<>|'.includes(line[j])) j++;
			if (line[j] === '&') {
				// The whole word: bash writes >&1x to a file named 1x.
				const fd = /^(\d+|-)(?=[\s;&|<>]|$)/.exec(line.slice(j + 1));
				if (!fd) return null;
				j += 1 + fd[0].length;
			} else target = { writes: line.slice(i, j).includes('>'), from: j };
			i = j - 1;
		} else {
			if (c === '$') loose = true;
			word = (word ?? '') + c;
		}
	}
	if (target && word === null) return null;
	endCommand();
	return { commands, written };
}

const notFlag = (arg: string | undefined) => arg !== undefined && !arg.startsWith('-');

/**
 * The name of every `-v NAME` / `-vNAME` of a printf: bash takes the option repeatedly
 * and assigns the last. Null when it cannot tell: a target that is not a plain name
 * (PATH[0] sets PATH), another option, or a first operand the shell may expand to an
 * option or, under nullglob, to nothing.
 */
function printfTargets(args: string[]): string[] | null {
	const names: string[] = [];
	let i = 0;
	for (; args[i]?.startsWith('-v'); i++) {
		const name = args[i] === '-v' ? args[++i] : args[i].slice(2);
		if (name === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
		names.push(name);
	}
	const operand = args[i];
	if (operand === undefined || operand === '--') return names;
	return /^[-$~{]|[*?[]/.test(operand) ? null : names;
}

/**
 * The variable names a simple command assigns: its leading NAME=x words, `export`'s
 * NAME[=x] arguments and every `printf -v NAME`. Null when a printf cannot be read.
 */
function assignedNames(words: string[]): string[] | null {
	const at = words.findIndex((w) => !ASSIGNMENT.test(w));
	const leading = (at < 0 ? words : words.slice(0, at)).map((w) => ASSIGNMENT.exec(w)![1]);
	if (at < 0) return leading;
	const [program, ...args] = words.slice(at);
	if (program === 'export')
		return [...leading, ...args.filter(notFlag).map((a) => a.split(/\+?=/)[0])];
	if (program === 'printf') {
		const targets = printfTargets(args);
		return targets && [...leading, ...targets];
	}
	return leading;
}

/** Whether a secret-bearing job may run this simple command (leading NAME=x dropped). */
function allowedInSecretJob({ words, loose }: Command): boolean {
	const at = words.findIndex((w) => !ASSIGNMENT.test(w));
	if (at < 0) return true;
	const [program, ...args] = words.slice(at);
	if (PLAIN_SHELL.has(program)) return true;
	// A trap's action is a script run later: only the p8 cleanup.
	if (program === 'trap')
		return args.length === 2 && args[0] === `rm -f "${P8_FILE}"` && args[1] === 'EXIT';
	// No other option: tar's --to-command and --use-compress-program run programs.
	// Nor an unquoted $X, which could expand to one, or to a second -C.
	if (program === 'tar') {
		if (loose) return false;
		const [mode, archive, ...rest] = args;
		if (mode === '-xf')
			return (
				notFlag(archive) &&
				rest.length === 2 &&
				rest[0] === '-C' &&
				UNPACK_DIRECTORIES.includes(rest[1])
			);
		const withDir = rest[0] === '-C';
		const members = withDir ? rest.slice(2) : rest;
		return (
			mode === '-cf' &&
			notFlag(archive) &&
			(!withDir || notFlag(rest[1])) &&
			// A member that starts with a variable, quoted or not, could be an option.
			members.every((m) => notFlag(m) && !m.startsWith('$'))
		);
	}
	if (program === 'pnpm') {
		if (args[0] !== 'install') return false;
		const seen = new Set<string>();
		for (let i = 1; i < args.length; i++) {
			const arg = args[i];
			if (arg === '--dir' && args[i + 1] === 'signing') {
				seen.add('--dir=signing');
				i++;
			} else if (
				['--dir=signing', '--frozen-lockfile', '--ignore-scripts', '--ignore-workspace'].includes(
					arg
				)
			) {
				seen.add(arg);
			} else return false;
		}
		return ['--dir=signing', '--frozen-lockfile', '--ignore-scripts'].every((f) => seen.has(f));
	}
	if (program === 'node') return args[0] === 'scripts/sign-mac.ts';
	// Globbing only: the unsigned-artefact check counts the files in its dir.
	if (program === 'shopt')
		return (
			args[0] === '-s' &&
			args.length > 1 &&
			args.slice(1).every((o) => o === 'nullglob' || o === 'dotglob')
		);
	// Check mode only: compares files against a sha256 list.
	if (program === 'shasum') {
		if (args[0] !== '-a' || args[1] !== '256' || args[2] !== '-c') return false;
		return args.slice(3).every((a) => a === '--strict' || a === '-' || notFlag(a));
	}
	return false;
}

/** The `with: path:` entries of the step whose `uses:` is items[at]. */
function stepWithPaths(items: Pathed[], at: number): Pathed[] {
	const depth = items[at].path.length;
	let dash = at;
	while (
		dash > 0 &&
		!(/^-(\s|$)/.test(items[dash].entry.text) && items[dash].path.length === depth)
	)
		dash--;
	const indent = items[dash].entry.indent;
	const out: Pathed[] = [];
	for (let i = dash + 1; i < items.length && items[i].entry.indent > indent; i++) {
		const p = items[i];
		if (p.key === 'path' && p.path.length === depth + 1 && p.path[depth] === 'with') out.push(p);
	}
	return out;
}

type JobRange = { id: string; items: Pathed[]; first: number; last: number };

/** Job id → its entries (header included) and the raw line range it spans. */
function jobRanges(pathed: Pathed[], rawLength: number): JobRange[] {
	const out: JobRange[] = [];
	pathed.forEach((p, i) => {
		if (p.key === null || p.path.length !== 1 || p.path[0] !== 'jobs') return;
		let end = i + 1;
		while (end < pathed.length && pathed[end].path.length > 1) end++;
		out.push({
			id: p.key,
			items: pathed.slice(i, end),
			first: p.entry.line,
			last: end < pathed.length ? pathed[end].entry.line - 1 : rawLength
		});
	});
	return out;
}

/** Whether the job names a signing secret, reads secrets dynamically or takes an environment. */
const isSecretBearing = (raw: string[], job: JobRange) =>
	raw
		.slice(job.first - 1, job.last)
		.some((t) => !isComment(t) && (SECRET_NAME.test(t) || DYNAMIC_SECRETS.test(t))) ||
	job.items.some((p) => ENVIRONMENT_KEY.test(p.entry.text));

/** Violations of the secret-bearing job allowlist (c-26). */
function checkSecretJobs(file: string, raw: string[], pathed: Pathed[]): Violation[] {
	const out: Violation[] = [];
	const at = (line: number, message: string): Violation => ({ file, line, message });
	const jobs = jobRanges(pathed, raw.length);
	const inJob = (line: number) => jobs.some((j) => line >= j.first && line <= j.last);

	raw.forEach((text, i) => {
		if (inJob(i + 1) || isComment(text)) return;
		if (SECRET_NAME.test(text) || DYNAMIC_SECRETS.test(text))
			out.push(at(i + 1, 'a signing secret outside a job cannot be confined to one job'));
	});

	const secretJobs = jobs.filter((j) => isSecretBearing(raw, j));

	for (const job of secretJobs) {
		const where = `secret-bearing job '${job.id}'`;
		const header = job.items[0];
		if (valueOf(header.entry).trim() !== '')
			out.push(at(header.entry.line, `${where} in flow style cannot be classified`));
		job.items.forEach(({ entry, path, key }, index) => {
			if (index === 0) return;
			const last = path[path.length - 1];
			if (/\brun_install\b/.test(entry.text))
				out.push(at(entry.line, `${where} may not set run_install: it runs a root install`));
			const loader = LOADER_KEY.exec(entry.text)?.[1];
			if (loader !== undefined) out.push(at(entry.line, `${where} ${setsLoader(loader)}`));

			if (key === 'uses') {
				const ref = unquote(valueOf(entry));
				if (path.length === 2)
					out.push(at(entry.line, `${where} may not call a reusable workflow`));
				else if (!SECRET_JOB_ACTIONS.includes(ref.split('@')[0]))
					out.push(at(entry.line, `${where} may not use '${ref}'`));
				else if (ref.split('@')[0] === 'actions/download-artifact')
					out.push(...checkDownloadPath(file, where, entry.line, stepWithPaths(job.items, index)));
			}

			if (key === 'shell') {
				if (unquote(valueOf(entry)) !== 'bash')
					out.push(at(entry.line, `${where} runs only under bash`));
			} else if (SHELL_KEY.test(entry.text)) {
				out.push(at(entry.line, `${where}: a shell the policy cannot classify`));
			}

			if (last === 'run' && path[path.length - 2] === '-') {
				out.push(at(entry.line, `${where}: a multi-line plain run cannot be classified`));
			} else if (key === 'run' && last === '-') {
				out.push(...checkSecretRun(file, where, entry.line, runScript(raw, entry)));
			} else if (key === 'run' && last === 'defaults' && valueOf(entry).trim() === '') {
				// Job-level defaults.run: a map, its shell checked above.
			} else if (RUN_KEY.test(entry.text)) {
				out.push(at(entry.line, `${where}: a run the policy cannot classify`));
			}
		});
	}

	// Workflow-level defaults.run.shell and env apply to every job, the secret-bearing
	// ones too.
	if (secretJobs.length > 0) {
		for (const { entry, path, key } of pathed) {
			if (path[0] === 'jobs' || inJob(entry.line)) continue;
			if (key === 'shell' ? unquote(valueOf(entry)) !== 'bash' : SHELL_KEY.test(entry.text))
				out.push(at(entry.line, 'a workflow with a secret-bearing job runs only under bash'));
			const loader = LOADER_KEY.exec(entry.text)?.[1];
			if (loader !== undefined)
				out.push(at(entry.line, `a workflow with a secret-bearing job ${setsLoader(loader)}`));
		}
	}
	return out;
}

/** A secret-bearing job's download-artifact step: its path, under runner.temp (SEC-18). */
function checkDownloadPath(
	file: string,
	where: string,
	usesLine: number,
	paths: Pathed[]
): Violation[] {
	if (paths.length === 0)
		return [
			{
				file,
				line: usesLine,
				message: `${where}: download-artifact with no path extracts into the workspace; give it a path under \${{ runner.temp }}`
			}
		];
	return paths
		.map(({ entry }) => unquote(valueOf(entry)))
		.flatMap((value, i) =>
			RUNNER_TEMP_PATH.test(value)
				? []
				: [
						{
							file,
							line: paths[i].entry.line,
							message: `${where}: download-artifact path '${value}' is not a fresh dir under \${{ runner.temp }}`
						}
					]
		);
}

/** Every command of one step's run in a secret-bearing job, against the allowlist. */
function checkSecretRun(file: string, where: string, runLine: number, script: Script): Violation[] {
	const at = (line: number, message: string): Violation => ({ file, line, message });
	// Folding joins lines into one command line: what runs is not what the lines say.
	if (script.style === 'folded')
		return [at(runLine, `${where}: a folded run (>) cannot be classified`)];
	if (script.escaped)
		return [at(runLine, `${where}: an escaped double-quoted run cannot be classified`)];
	const misread = script.lines.flatMap((l) => {
		const reason = misreadReason(l);
		return reason ? [at(l.line, `${where}: cannot classify '${l.text}': ${reason}`)] : [];
	});
	if (misread.length > 0) return misread;
	const out: Violation[] = [];
	for (const { line, text } of logicalLines(script.lines)) {
		// Any mention, not just a parsed redirect: tee, cp and $VAR indirection write too.
		if (RUNNER_ENV_FILES.test(text))
			out.push(at(line, `${where} may not write $GITHUB_ENV or $GITHUB_PATH`));
		const shell = shellCommands(text);
		if (shell === null) {
			out.push(at(line, `${where}: cannot classify '${text}'`));
			continue;
		}
		const reason = expansionReason(text);
		if (reason !== null) out.push(at(line, `${where}: ${reason}`));
		for (const target of shell.written)
			if (!REDIRECT_TARGET.test(target.replace(/^"([^"]*)"$/, '$1')))
				out.push(at(line, `${where} may not write to ${target}`));
		for (const command of shell.commands) {
			const { words } = command;
			const names = assignedNames(words);
			if (names === null) out.push(at(line, `${where}: cannot classify '${words.join(' ')}'`));
			for (const name of (names ?? []).filter(isLoaderVariable))
				out.push(at(line, `${where} ${setsLoader(name)}`));
			if (!allowedInSecretJob(command))
				out.push(at(line, `${where} may not run '${words.join(' ')}'`));
		}
	}
	return out;
}

/** Violations of the .p8 cleanup rule, in every step of every job (c-15). */
function checkP8Cleanup(file: string, raw: string[], pathed: Pathed[]): Violation[] {
	const out: Violation[] = [];
	const at = (line: number, message: string): Violation => ({ file, line, message });
	for (const { entry, path, key } of pathed) {
		if (key !== 'run' || path[path.length - 1] !== '-') continue;
		const lines = runScript(raw, entry).lines;
		const mentions = lines.filter((l) => P8_MENTION.test(l.text));
		if (mentions.length === 0) continue;
		const trap = lines.findIndex((l) => l.text === P8_TRAP);
		if (trap < 0)
			out.push(at(mentions[0].line, `a step that writes a .p8 key needs ${P8_TRAP} first`));
		else if (mentions[0] !== lines[trap])
			out.push(at(mentions[0].line, `${P8_TRAP} must come before the step's first .p8 use`));
		for (const l of mentions)
			for (const path of l.text.match(P8_PATHS) ?? [])
				if (path !== P8_FILE)
					out.push(at(l.line, `the .p8 cleanup trap removes ${P8_FILE} only, not ${path}`));
		lines.forEach((l, i) => {
			if (i > trap && trap >= 0 && /(^|[;&|]\s*)trap\b/.test(l.text))
				out.push(at(l.line, `a later trap replaces the .p8 cleanup`));
		});
	}
	return out;
}

// ---------------------------------------------------------------- the report address

const REPORT_ADDRESS_FILE = 'release.yml';
/** The release.yml jobs that build the app, and so may read the report address. */
export const REPORT_ADDRESS_JOBS: readonly string[] = [
	'build-macos',
	'build-windows',
	'build-linux'
];
/** The only step that may hold the address, line for line; comments may sit between. */
export const REPORT_ADDRESS_STEP: readonly string[] = [
	'      - name: build desktop',
	'        run: pnpm build:desktop --require-address',
	'        env:',
	`          ${REPORT_ADDRESS_ENV}: \${{ secrets.${REPORT_ADDRESS_ENV} }}`
];
// Any case: GitHub reads secret names and the secrets context in any case.
const REPORT_ADDRESS_NAME = new RegExp(REPORT_ADDRESS_ENV, 'i');
const ANY_SECRETS = /\bsecrets\b/i;
/**
 * A blank or comment line that cannot matter. Not one with a character outside
 * printable ASCII, which YAML may read as a line break, nor one with an expression,
 * which GitHub fills in when the comment is part of a run script.
 */
const isInert = (text: string) => /^ *(#[ -~]*)?$/.test(text) && !text.includes('${{');

/** The env lines of a job's steps that read exactly REPORT_ADDRESS_STEP. */
function reportAddressLines(job: ScriptLine[]): number[] {
	const out: number[] = [];
	const size = REPORT_ADDRESS_STEP.length;
	// An anchor on the job or its steps would let an alias repeat the step elsewhere, so
	// both keys must be bare too.
	if (!REPORT_ADDRESS_JOBS.some((id) => job[0].text === `  ${id}:`)) return out;
	let inSteps = false;
	job.forEach(({ text }, i) => {
		if (/^ {0,4}[^ ]/.test(text)) inSteps = text === '    steps:';
		if (!inSteps || !REPORT_ADDRESS_STEP.every((l, n) => job[i + n]?.text === l)) return;
		// The step must end there: a deeper line is one more env entry or key, and a comment
		// that is not inert may hide one behind a line break.
		const next = job[i + size];
		if (next === undefined || /^ {0,6}(?!#)[!-~]/.test(next.text)) out.push(job[i + size - 1].line);
	});
	return out;
}

/** Violations of the report address's confinement (07-error-reporting c-12). */
function checkReportAddress(file: string, raw: string[], pathed: Pathed[]): Violation[] {
	const code = raw
		.map((text, i): ScriptLine => ({ line: i + 1, text }))
		.filter((l) => !isInert(l.text));
	const builds =
		basename(file) === REPORT_ADDRESS_FILE
			? jobRanges(pathed, raw.length)
					.filter((j) => REPORT_ADDRESS_JOBS.includes(j.id))
					.map((j) => ({
						id: j.id,
						lines: code.filter((l) => l.line >= j.first && l.line <= j.last)
					}))
			: [];
	const allowed = new Set(builds.flatMap((j) => reportAddressLines(j.lines)));
	const out: Violation[] = [];
	for (const { line, text } of code) {
		if (allowed.has(line)) continue;
		const build = builds.find((j) => j.lines.some((l) => l.line === line));
		if (REPORT_ADDRESS_NAME.test(text))
			out.push({
				file,
				line,
				message: `${REPORT_ADDRESS_ENV} may appear only in ${REPORT_ADDRESS_FILE}'s ${REPORT_ADDRESS_JOBS.join(', ')}, in a step that is exactly REPORT_ADDRESS_STEP`
			});
		else if (build && ANY_SECRETS.test(text))
			out.push({
				file,
				line,
				message: `build job '${build.id}' may read no secret but ${REPORT_ADDRESS_ENV}`
			});
	}
	return out;
}

// ---------------------------------------------------------------- every workflow

/** Characters some reader takes for a line break and this checker does not. */
const ODD_BREAKS: Readonly<Record<string, string>> = {
	'\r': 'a lone CR',
	'\v': 'a vertical tab',
	'\f': 'a form feed',
	'\u0085': 'a NEL (U+0085)',
	'\u2028': 'a line separator (U+2028)',
	'\u2029': 'a paragraph separator (U+2029)'
};

/** Violations of the line-break rule. `raw` is split at LF and CRLF, so any CR left is lone. */
function checkLineBreaks(file: string, raw: string[]): Violation[] {
	return raw.flatMap((text, i) =>
		Object.entries(ODD_BREAKS)
			.filter(([char]) => text.includes(char))
			.map(([, name]) => ({
				file,
				line: i + 1,
				message: `${name} is an unusual line break; use LF or CRLF`
			}))
	);
}

/** A one-line value with no anchor, alias, tag, flow or block indicator, or escape. */
const PLAIN_VALUE = /^("[^"\\]*"|'[^']*'|[A-Za-z0-9_./$].*)$/;

/**
 * The first line that takes a job's `defaults:` (items[at]) out of the plain form:
 * `defaults:` over `run:` over `key: value` lines. Null when it is plain.
 */
function oddDefaultsLine(items: Pathed[], at: number): number | null {
	const { entry, path } = items[at];
	const depth = path.length;
	if (valueOf(entry) !== '') return entry.line;
	let run: number | null = null; // a `run:` still waiting for its first key
	let runs = 0;
	for (let i = at + 1; i < items.length && items[i].path.length > depth; i++) {
		const { entry: e, path: p, key } = items[i];
		if (p.length === depth + 1 && key === 'run' && valueOf(e) === '') {
			run = e.line;
			runs++;
		} else if (
			p.length === depth + 2 &&
			p[depth + 1] === 'run' &&
			key !== null &&
			PLAIN_VALUE.test(valueOf(e))
		) {
			run = null;
		} else return e.line;
	}
	return runs === 1 ? run : entry.line;
}

/**
 * A top-level line, not a bare key, that may spell jobs: it opens with a YAML indicator
 * and is no plainly quoted other key (`"on":`).
 */
const MAY_SPELL_JOBS = /^(?!(["'])(?!jobs\s*\1)[\w -]+\1\s*:)["'?&*!<{[]/i;

/** Violations of the plain defaults.run form, in every job. */
function checkJobDefaults(file: string, pathed: Pathed[]): Violation[] {
	const out: Violation[] = [];
	const at = (line: number, message: string): Violation => ({ file, line, message });
	const isBlock = ({ entry, key }: Pathed) => key === 'jobs' && valueOf(entry) === '';
	if (pathed.filter((p) => p.path.length === 0 && isBlock(p)).length !== 1)
		out.push(at(1, 'a workflow needs exactly one bare jobs: block, or its jobs cannot be read'));
	pathed.forEach((p, i) => {
		const { entry, path, key } = p;
		if (
			path.length === 0 &&
			(key === null ? MAY_SPELL_JOBS.test(entry.text) : /^jobs$/i.test(key) && !isBlock(p))
		)
			out.push(at(entry.line, `top-level '${entry.text}' may be a second jobs: block`));
		if (path[0] !== 'jobs') return;
		if (path.length === 1) {
			if (key === null || valueOf(entry) !== '')
				out.push(at(entry.line, `job '${key ?? entry.text}' must be a bare key over a block`));
		} else if (path.length === 2) {
			// A lone ] or } closes a flow value opened on an earlier line.
			if (key === null && !/^[\]}]+$/.test(entry.text))
				out.push(
					at(entry.line, `job-level '${entry.text}' is not a bare key; it may hide defaults`)
				);
			const odd = key === 'defaults' ? oddDefaultsLine(pathed, i) : null;
			if (odd !== null)
				out.push(
					at(odd, 'job-level defaults must be plain: defaults:, run:, then key: value lines')
				);
		}
	});
	return out;
}

// ---------------------------------------------------------------- jobs that read a secret

/**
 * The secrets context in use, in any case: a property, an index, an argument or an
 * operand, or the last word of a line its expression goes on past. Not the word in
 * prose, nor a reusable workflow's `secrets:` key (DYNAMIC_SECRETS has `inherit`).
 */
const SECRETS_USE = /\bsecrets\s*(?:[.[),]|\|\||&&|\}\}|$)/i;
/** A key a job that reads a secret may not have, bare, quoted or in a flow map. */
const CONTAINER_KEY = keyAnywhere('(?:container|services)');
const DIRECTORY_KEY = keyAnywhere('working-directory');
/** A YAML alias where a key or value starts. */
const ALIAS = /(?:^|[:?-]\s+|[[{,]\s*)\*[^\s,\]}]+\s*(?:$|[,\]}:])/;
const EXPLICIT_KEY = /^(?:-\s+)?\?(?:\s|$)/;
/** An escape that can spell a letter, or join two lines, in a double-quoted YAML string. */
const LETTER_ESCAPE = /\\(?:[xuU][0-9A-Fa-f]{2}|$)/;
const QUOTED_ESCAPE = /(?:^|[:?-]\s+|[[{,]\s*)"(?:[^"\\]|\\.)*?\\(?:[xuU][0-9A-Fa-f]{2}|$)/;

/** Whether an escape may spell a key or `secrets` here. No key: a string's later line. */
const hasEscape = ({ entry, key }: Pathed) =>
	QUOTED_ESCAPE.test(entry.text) || (key === null && LETTER_ESCAPE.test(entry.text));

/** Whether an escaped line uses the secrets context once read, or may in a word it splits. */
const escapesSecret = (p: Pathed) =>
	hasEscape(p) &&
	(p.entry.text.endsWith('\\') ||
		SECRETS_USE.test(
			p.entry.text.replace(/\\(?:x(\w{2})|u(\w{4})|U0000(\w{4}))/g, (_, x, u, long) =>
				String.fromCharCode(parseInt(x ?? u ?? long, 16))
			)
		));

/** The raw line range of each of a job's steps, with or without an indent under `steps:`. */
function stepRanges(job: JobRange): { first: number; last: number }[] {
	const starts = ({ entry, path }: Pathed) =>
		/^-(\s|$)/.test(entry.text) &&
		((path.length === 4 && path[2] === 'steps') || (path.length === 3 && path[2] === '-'));
	return job.items.flatMap((p, i) => {
		if (!starts(p)) return [];
		const next = job.items.slice(i + 1).find((n) => starts(n) || n.path.length === 2);
		return [{ first: p.entry.line, last: next ? next.entry.line - 1 : job.last }];
	});
}

/** Violations in one `run:` of a step given a secret, outside the secret-bearing jobs. */
function checkGivenRun(raw: string[], { entry, path, key }: Pathed): [number, string][] {
	if (key !== 'run' || path[path.length - 1] !== '-')
		return [[entry.line, 'a run the policy cannot classify']];
	const value = valueOf(entry);
	const block = BLOCK_HEAD.test(value);
	// An escape, a tag, or a quote left open: the script is not what this line says.
	if (!block && !PLAIN_VALUE.test(value)) return [[entry.line, 'a run the policy cannot classify']];
	// The whole line for an inline run: a # inside its quotes starts no YAML comment.
	const lines = block
		? runScript(raw, entry).lines
		: [{ line: entry.line, text: raw[entry.line - 1].trim(), raw: unquote(value) }];
	return lines.flatMap((l, i): [number, string][] => {
		// After a continuation a leading # may be part of the word before it.
		const script = lines[i - 1]?.raw.endsWith('\\') ? l.raw.replace(/^\s*#/, '_') : l.raw;
		const reason = expansionReason(l.text, script);
		return reason === null ? [] : [[l.line, reason]];
	});
}

/** Violations of the rules for every job that reads a secret (10-release-v0-2 c-7). */
function checkSecretReaders(file: string, raw: string[], pathed: Pathed[]): Violation[] {
	const out: Violation[] = [];
	const jobs = jobRanges(pathed, raw.length);
	const uses = new Set(pathed.filter(escapesSecret).map((p) => p.entry.line));
	raw.forEach((text, i) => {
		if (!isInert(text) && SECRETS_USE.test(text)) uses.add(i + 1);
	});
	const hides = (p: Pathed) =>
		ALIAS.test(p.entry.text) || EXPLICIT_KEY.test(p.entry.text) || hasEscape(p);
	// An alias can bring in a secret only where the workflow uses one.
	if (uses.size > 0) for (const p of pathed.filter(hides)) uses.add(p.entry.line);

	const inJob = (line: number) => jobs.some((j) => line >= j.first && line <= j.last);
	const usedIn = (first: number, last: number) =>
		[...uses].some((line) => line >= first && line <= last);
	const workflowUses = [...uses].some((line) => !inJob(line));
	const readers = jobs.filter(
		(j) => workflowUses || usedIn(j.first, j.last) || isSecretBearing(raw, j)
	);
	const oddDirectory = ({ entry, key }: Pathed) =>
		DIRECTORY_KEY.test(entry.text) &&
		!(key === 'working-directory' && SECRET_JOB_DIRECTORIES.includes(unquote(valueOf(entry))));

	for (const job of readers) {
		const add = (line: number, message: string) =>
			out.push({ file, line, message: `job '${job.id}' reads a secret: ${message}` });
		const signing = isSecretBearing(raw, job);
		const steps = stepRanges(job);
		const stepAt = (line: number) => steps.find((s) => line >= s.first && line <= s.last);
		const jobUses =
			workflowUses ||
			[...uses].some((line) => line >= job.first && line <= job.last && !stepAt(line));

		job.items.forEach((p, index) => {
			const { entry, path, key } = p;
			if ((index === 0 || path.length === 2) && CONTAINER_KEY.test(entry.text))
				add(entry.line, 'it may not have container: or services:');
			if (oddDirectory(p)) add(entry.line, 'it may not set working-directory:');
			if (hides(p)) add(entry.line, 'an alias, an escape or a ? key may hide what it does');

			// checkSecretRun reads every run of a secret-bearing job.
			if (signing) return;
			const step = stepAt(entry.line);
			if (!jobUses && !(step && usedIn(step.first, step.last))) return;
			// Job-level defaults.run holds no script; checkJobDefaults pins its form.
			if (!step && (key === 'defaults' || path[2] === 'defaults')) return;
			if (path[path.length - 1] === 'run')
				add(entry.line, 'a multi-line plain run cannot be classified');
			else if (RUN_KEY.test(entry.text))
				for (const [line, message] of checkGivenRun(raw, p)) add(line, message);
		});
	}

	// The workflow's defaults.run reaches every job, those that read a secret too.
	if (readers.length > 0)
		for (const p of pathed) {
			if (p.path[0] === 'jobs' || inJob(p.entry.line)) continue;
			const add = (message: string) =>
				out.push({
					file,
					line: p.entry.line,
					message: `a workflow with a job that reads a secret: ${message}`
				});
			if (oddDirectory(p)) add('it may not set working-directory:');
			if (hides(p)) add('an alias, an escape or a ? key may hide what it does');
		}
	return out;
}

/** Every policy violation in one workflow file. */
export function checkWorkflow(
	file: string,
	text: string,
	allowlist: Readonly<Record<string, readonly string[]>> = WRITE_SCOPE_ALLOWLIST
): Violation[] {
	const { list, tabs, odd } = entries(text);
	const out: Violation[] = tabs.map((line) => ({
		file,
		line,
		message: 'tab indentation cannot be classified'
	}));
	const writable = allowlist[basename(file)] ?? [];
	let topPermissions = 0;
	const pathed = withPaths(list);

	pathed.forEach(({ entry, path, key }, idx) => {
		const at = (message: string): Violation => ({ file, line: entry.line, message });
		const bare = entry.text.replace(/^-\s*/, '');

		if (key === 'uses') {
			const ref = unquote(KEY.exec(bare)?.[2] ?? '');
			const ok = ref.startsWith('./') || SHA_REF.test(ref) || DOCKER_DIGEST.test(ref);
			if (!ok) out.push(at(`uses: '${ref}' is not pinned to a full commit SHA (or sha256 digest)`));
		} else if (USES_KEY.test(entry.text)) {
			out.push(at('uses reference cannot be classified'));
		}

		if (key === 'permissions' && path.length === 0) {
			topPermissions++;
			out.push(...checkPermissions(file, list, idx, 'workflow', []));
		} else if (
			key === 'permissions' &&
			path.length === 2 &&
			path[0] === 'jobs' &&
			path[1] !== '-'
		) {
			out.push(...checkPermissions(file, list, idx, 'job', writable));
		} else if (PERMISSIONS_KEY.test(entry.text)) {
			out.push(at('permissions in a place the policy cannot classify'));
		}
	});

	if (topPermissions === 0)
		out.push({
			file,
			line: 1,
			message: 'workflow-level permissions block is missing (need contents: read)'
		});
	if (topPermissions > 1)
		out.push({ file, line: 1, message: 'more than one workflow-level permissions block' });
	const raw = text.split(/\r?\n/);
	out.push(
		...checkSecretJobs(file, raw, pathed),
		...checkP8Cleanup(file, raw, pathed),
		...checkReportAddress(file, raw, pathed),
		...checkLineBreaks(file, raw),
		...checkJobDefaults(file, pathed),
		...checkSecretReaders(file, raw, pathed)
	);
	// A line another rule already refuses keeps that rule's message alone.
	const refused = new Set(out.map((v) => v.line));
	out.push(...odd.filter((o) => !refused.has(o.line)).map((o) => ({ file, ...o })));
	return out.sort((a, b) => a.line - b.line);
}

/** Checks every *.yml / *.yaml in `workflowDir`. Returns the process exit code. */
export function runPolicyCli(
	workflowDir: string,
	log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
	allowlist: Readonly<Record<string, readonly string[]>> = WRITE_SCOPE_ALLOWLIST
): number {
	let files: string[];
	try {
		files = readdirSync(workflowDir)
			.filter((name) => /\.ya?ml$/.test(name))
			.map((name) => join(workflowDir, name))
			.filter((path) => statSync(path).isFile())
			.sort();
	} catch {
		files = [];
	}
	if (files.length === 0) {
		log(`ci:policy: no workflow files in ${workflowDir}`);
		return 1;
	}
	const violations = files.flatMap((path) =>
		checkWorkflow(path, readFileSync(path, 'utf8'), allowlist)
	);
	for (const v of violations) log(`${v.file}:${v.line}: ${v.message}`);
	log(`ci:policy: ${files.length} workflow file(s), ${violations.length} violation(s)`);
	return violations.length ? 1 : 0;
}

// import.meta.main is missing on Node < 24.2; fall back to argv so the gate can
// never skip silently and exit 0.
const isEntry =
	import.meta.main ??
	(process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntry) process.exit(runPolicyCli(process.argv[2] ?? '.github/workflows'));
