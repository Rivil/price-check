// Pins README.md's shape (spec c-6): end users first, developers after, and no
// leftover instructions for the dropped container/server deployment. Also pins the
// single-user docs and package.json: no auth secret, admin CLI or auth library. And
// the Ubuntu 24.04+ step (10-release-v0-2 c-8): the until-restart command comes first,
// each whole-computer change is warned about beforehand, and each can be undone. Without
// it the app opens with some checks limited, so the README never says that it closes.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const readme = read('README.md');
const envExample = read('.env.example');
const architecture = read('ARCHITECTURE.md');
const pkg = JSON.parse(read('package.json')) as {
	scripts: Record<string, string>;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
};

/** pnpm's own commands, which need no entry in package.json scripts. */
const PNPM_BUILTINS = ['add', 'dlx', 'exec', 'install', 'remove'];

/** Every `pnpm <name>` the text tells someone to run, `pnpm run <name>` included. */
const pnpmCommands = (text: string) =>
	[...text.matchAll(/\bpnpm (?:run )?([a-z][\w:-]*)/g)].map((match) => match[1]);

/** Traces of the deleted auth stack (02-single-user c-2): the secret, the admin CLI, the library. */
const AUTH_TRACES = ['BETTER_AUTH_SECRET', 'admin:create', 'auth:schema', 'better-auth'];

/**
 * Multi-user leftovers in ARCHITECTURE.md: the old admin/member seed and the
 * SEEDED_DESIGN landmark (only SEEDED_DESIGN_TOPIC_URL exists now).
 */
const STALE_ARCHITECTURE = [/\bone admin\b/i, /\bone member\b/i, /\bSEEDED_DESIGN\b/];

const staleArchitecture = (text: string) =>
	STALE_ARCHITECTURE.filter((pattern) => pattern.test(text)).map(String);

/** Spec, test and e2e files may name deleted modules on purpose (to pin they stay gone). */
const isTestFile = (path: string) => /\.(?:spec|test|e2e)\.[jt]s$/.test(path);

/** Non-test files under src/ that still mention the deleted auth.schema module. */
const authSchemaMentions = (files: [path: string, text: string][]) =>
	files
		.filter(([path, text]) => !isTestFile(path) && text.includes('auth.schema'))
		.map(([path]) => path);

const srcFiles = (): [string, string][] =>
	readdirSync(new URL('../src', import.meta.url), { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => {
			const path = `${entry.parentPath}/${entry.name}`;
			return [path, readFileSync(path, 'utf8')];
		});

/** `## ` sections in order: [heading, body]. */
const sections = readme
	.split(/^## /m)
	.slice(1)
	.map((chunk) => {
		const [heading, ...body] = chunk.split('\n');
		return [heading.trim(), body.join('\n')] as const;
	});

/** `### ` subsections of a section body, by heading. Text before the first is dropped. */
const subsections = (body: string) =>
	new Map(
		body
			.split(/^### /m)
			.slice(1)
			.map((chunk) => {
				const [heading, ...rest] = chunk.split('\n');
				return [heading.trim(), rest.join('\n')] as const;
			})
	);

const installParts = subsections(sections[0]?.[1] ?? '');

/** The install section's part for one OS ('' when missing, so a check fails on content). */
const osPart = (os: string) => installParts.get(os) ?? '';

/**
 * Ways to run the AppImage without its Chromium sandbox (05-release decision artefacts:
 * the sandbox stays). The README must never hand them to users.
 */
const SANDBOX_BYPASSES = ['--no-sandbox', 'APPIMAGE_EXTRACT_AND_RUN'];

/** Ubuntu 24.04+'s AppArmor step: the sysctl that lifts the userns restriction, or a profile. */
const APPARMOR_STEP = /apparmor_restrict_unprivileged_userns|AppArmor profile/;

/** The numbered step of an install part that `pattern` matches ('' when none does). */
const stepMatching = (part: string, pattern: RegExp) =>
	part.split(/^(?=\d+\. )/m).find((step) => /^\d/.test(step) && pattern.test(step)) ?? '';

/**
 * The commands of a step in order, one per line of a code block plus any inline `sudo …`,
 * each with the prose between it and the block or inline command before it.
 */
const stepCommands = (step: string) => {
	const commands: { command: string; before: string }[] = [];
	let from = 0;
	for (const match of step.matchAll(/```\w*\n([\s\S]*?)```|`(sudo [^`]+)`/g)) {
		const before = step.slice(from, match.index);
		for (const line of (match[1] ?? match[2]).split('\n')) {
			if (line.trim() !== '') commands.push({ command: line.trim(), before });
		}
		from = match.index + match[0].length;
	}
	return commands;
};

const USERNS = 'kernel.apparmor_restrict_unprivileged_userns';
const ALLOW_UNTIL_RESTART = `sudo sysctl -w ${USERNS}=0`;
const RESTRICT_AGAIN = `sudo sysctl -w ${USERNS}=1`;
/** The command that keeps the setting, capturing the file it writes. */
const KEEP_SETTING = /=0' \| sudo tee (\/etc\/sysctl\.d\/\S+)$/;
/** One paragraph that is marked as a warning and says how far the change reaches. */
const WHOLE_COMPUTER_WARNING = /\*\*Warning:\*\*.*\bwhole computer\b/;

const ubuntuStep = stepMatching(osPart('Linux'), APPARMOR_STEP);
const ubuntuCommands = stepCommands(ubuntuStep);
const commandList = ubuntuCommands.map(({ command }) => command);
const keepAt = commandList.findIndex((command) => KEEP_SETTING.test(command));

/** The title of the notice the app shows when its checks are limited. */
const NOTICE_TITLE =
	/<p class="title"[^>]*>([^<]+)<\/p>/.exec(read('src/lib/components/SandboxNotice.svelte'))?.[1] ??
	'';

/** Ways to say that the app doesn't run at all, which is no longer so on any Ubuntu. */
const DOES_NOT_RUN =
	/\b(?:closes|quits|crashes|fails|stops working|only (?:starts|opens|works))\b|(?:n['’]t|\bnot) (?:start|run|work|open(?! Amazon))\b/gi;
const saysItCloses = (text: string) => text.match(DOES_NOT_RUN) ?? [];

/** The README without that step: nothing here warns about a command or says how to undo it. */
const outsideUbuntuStep = readme.replace(ubuntuStep, '');
/** The one kind of sudo command that needs no warning: installing packages, nothing chained. */
const PACKAGE_INSTALL = /^sudo apt(?:-get)? install [\w.+ -]+$/;
const unwarnedSudo = (text: string) =>
	[...text.matchAll(/\bsudo\s+[^`\n]+/g)]
		.map(([command]) => command.trim())
		.filter((command) => !PACKAGE_INSTALL.test(command));

/** What a packaging note is about. */
const PACKAGING = String.raw`\b(?:packag(?:e[sd]?|ing)|installers?|builds?|downloads?)\b`;
/** Ways to say it isn't finished. A bare "not available" is left out: the README uses it. */
const UNFINISHED = [
	String.raw`\bin[- ]progress\b`,
	String.raw`\b(?:WIP|TODO|TBD|unfinished|incomplete|under ?way|under construction)\b`,
	String.raw`\b(?:com(?:e|es|ing)|follow(?:s|ing)?|arriv(?:e|es|ing)|available|added) (?:soon|later)\b`,
	String.raw`\bstill (?:being|to come|working on)\b`,
	String.raw`\bbeing worked on\b`,
	String.raw`(?:\bnot|n['’]t)(?: \w+)? (?:ready|finished|complete|completed|done)\b`,
	String.raw`(?:\bnot?|n['’]t)\b[^.!?]{0,60}\byet\b`
].join('|');
/** Both at once: "not packaged", "no builds for Windows yet". */
const NOT_PACKAGED = [
	String.raw`(?:\bnot|n['’]t)(?: \w+)? packaged\b`,
	String.raw`(?:\bnot?|n['’]t)\b[^.!?]{0,60}${PACKAGING}[^.!?]{0,60}\byet\b`
].join('|');
/** The two within 60 characters of each other, in either order. */
const STALE_PACKAGING = new RegExp(
	`${NOT_PACKAGED}|${PACKAGING}.{0,60}?(?:${UNFINISHED})|(?:${UNFINISHED}).{0,60}?${PACKAGING}`,
	'gi'
);

/** Notes that packaging is unfinished, across line breaks and Markdown emphasis. */
const stalePackaging = (text: string) =>
	text.replace(/[*_]+/g, '').replace(/\s+/g, ' ').match(STALE_PACKAGING) ?? [];

describe('README', () => {
	it('end user first: the first section is install and use, development comes after', () => {
		expect(sections.length).toBeGreaterThan(1);
		expect(sections[0][0]).toMatch(/install/i);
		const dev = sections.findIndex(([heading]) => /develop/i.test(heading));
		expect(dev).toBeGreaterThan(0);
	});

	it('install and first watch: releases link, every OS, SmartScreen, adding a watch', () => {
		const [, body] = sections[0];
		expect(body).toContain('https://github.com/Rivil/price-check/releases');
		for (const os of ['macOS', 'Windows', 'Linux']) expect(body).toContain(os);
		expect(body).toContain('SmartScreen');
		expect(body).toMatch(/first watch/i);
		expect(body).toMatch(/target price/i);
	});

	it('is released: no "not released yet" note survives', () => {
		expect(readme).not.toMatch(/not released yet/i);
	});

	it('per OS: each of macOS, Windows and Linux has its own install part', () => {
		for (const os of ['macOS', 'Windows', 'Linux']) expect(osPart(os), os).not.toBe('');
	});

	it('macOS: one download serves both Apple silicon and Intel', () => {
		const mac = osPart('macOS');
		expect(mac).toContain('.dmg');
		expect(mac).toMatch(/one download/i);
		expect(mac).toContain('Apple silicon');
		expect(mac).toContain('Intel');
	});

	it('Windows: per-user install, no administrator rights, SmartScreen only', () => {
		const windows = osPart('Windows');
		expect(windows).toMatch(/no administrator rights/i);
		expect(windows).toContain('SmartScreen');
	});

	it('Linux run notes: libfuse2 (libfuse2t64 on 24.04+) and the AppArmor step', () => {
		const linux = osPart('Linux');
		expect(linux).toContain('AppImage');
		expect(linux).toMatch(/\blibfuse2\b/);
		expect(linux).toContain('libfuse2t64');
		expect(linux).toMatch(/24\.04/);
		expect(linux).toMatch(APPARMOR_STEP);
	});

	it('keeps the sandbox: never tells users to run without it', () => {
		for (const bypass of SANDBOX_BYPASSES) expect(readme, bypass).not.toContain(bypass);
	});

	it('temporary fix first: the 24.04 step leads with the until-restart command', () => {
		expect(ubuntuStep).toMatch(/24\.04/);
		expect(commandList[0]).toBe(ALLOW_UNTIL_RESTART);
		expect(keepAt).toBeGreaterThan(0);
	});

	it('warned before: each command that lifts the limit follows a whole-computer warning', () => {
		const lifting = ubuntuCommands.filter(({ command }) => command.includes(`${USERNS}=0`));
		expect(lifting).toHaveLength(2);
		for (const { command, before } of lifting) {
			expect(before, command).toMatch(WHOLE_COMPUTER_WARNING);
		}
	});

	it('temporary: says before the first command that the change lasts until a restart', () => {
		expect(ubuntuCommands[0]?.before).toMatch(/\buntil\b[^.]*\brestart/i);
	});

	it('no sudo command outside the step that warns, except installing a package', () => {
		expect(unwarnedSudo(outsideUbuntuStep)).toEqual([]);
	});

	it('sudo scan fixtures', () => {
		expect(unwarnedSudo('Run `sudo apt install libfuse2`, then `sudo apt install a b`.')).toEqual(
			[]
		);
		const block = '```sh\nsudo sysctl -w a=0\necho a | sudo tee /etc/a\n```\n';
		expect(unwarnedSudo(`${block}or \`sudo apt install a && sudo rm b\``)).toEqual([
			'sudo sysctl -w a=0',
			'sudo tee /etc/a',
			'sudo apt install a && sudo rm b'
		]);
	});

	it('how to undo: each change is followed by its undo, the kept file by name', () => {
		expect(keepAt).toBeGreaterThan(0);
		const file = KEEP_SETTING.exec(commandList[keepAt])?.[1];
		expect(commandList.slice(1, keepAt)).toEqual([RESTRICT_AGAIN]);
		expect(commandList.slice(keepAt + 1)).toEqual([`sudo rm ${file}`, RESTRICT_AGAIN]);
	});

	it('start at login: on by default, how to turn it off, and what a restart does on Ubuntu', () => {
		const login = installParts.get('Start at login') ?? '';
		expect(login).toMatch(/on by default/i);
		expect(login).toMatch(/turn it off.*untick \*\*Start at login\*\*/i);
		// The note belongs to the temporary command, so it comes before the kept setting.
		const temporary = ubuntuStep.slice(0, ubuntuStep.indexOf('/etc/sysctl.d/'));
		expect(temporary).toMatch(
			/after you restart.*limited again.*#start-at-login.*run the command again/i
		);
		expect(login).toMatch(/Ubuntu 24\.04.*after a restart.*limited unless you keep the setting/i);
	});

	it('limited, not closed: the Ubuntu step names the notice, and nothing says the app closes', () => {
		expect(NOTICE_TITLE).not.toBe('');
		expect(ubuntuCommands[0]?.before).toMatch(/\bthe app opens\b/);
		expect(ubuntuCommands[0]?.before).toContain(`**${NOTICE_TITLE}**`);
		const login = installParts.get('Start at login') ?? '';
		const loginOnUbuntu = login.split('\n').filter((line) => line.includes('Ubuntu'));
		expect(loginOnUbuntu).toHaveLength(1);
		expect(saysItCloses([osPart('Linux'), ...loginOnUbuntu].join('\n'))).toEqual([]);
	});

	it('limited: the Ubuntu step says before its first command that product pictures are left out', () => {
		expect(ubuntuCommands[0]?.before).toMatch(/\bProduct pictures are left out\b/);
	});

	it('limited, not closed: scan fixtures', () => {
		for (const text of [
			'the app closes straight away',
			'so start at login fails too',
			'The app then stops working again.',
			"The app won't open.",
			'It only starts after the command.'
		]) {
			expect(saysItCloses(text), text).toHaveLength(1);
		}
		expect(saysItCloses("The app opens, but it doesn't open Amazon pages.")).toEqual([]);
	});

	it('restart the app: after the first command, quit from the tray and open it again', () => {
		// The prose between the first command and its undo.
		expect(ubuntuCommands[1]?.before).toMatch(/\*\*Quit\*\*.*\btray\b.*\bopen the app again\b/i);
	});

	it('other Linux systems: the notice links here, so the section says who the steps are for', () => {
		const linux = osPart('Linux');
		const intro = linux.slice(0, linux.indexOf('\n1. '));
		expect(intro).toContain(`**${NOTICE_TITLE}**`);
		expect(intro).toMatch(/step 3.*only for Ubuntu 24\.04 and later/i);
		expect(intro).toMatch(/other Linux systems.*haven't tried/i);
	});

	it('no stale packaging note', () => {
		expect(stalePackaging(readme)).toEqual([]);
	});

	it.each([
		'Packaging is in progress.',
		'Packaging is a **work in progress**.',
		'Packaging: WIP',
		'### Packaging\n\nComing soon.',
		'Installers are coming soon.',
		'An installer will follow later.',
		'The installer is not ready.',
		"The installer isn't quite finished.",
		'The installer isn’t done.',
		'The app is not packaged yet.',
		'The app is not packaged.',
		'There are no builds for Windows yet.',
		"Downloads aren't available yet.",
		'We are still working on the installers.',
		'The packaged app is still\nbeing built.',
		'Work in progress: the packages for Linux.'
	])('no stale packaging note, in other words: %j', (note) => {
		expect(stalePackaging(`${readme}\n${note}\n`)).toHaveLength(1);
	});

	it.each([
		'The installer is ready.',
		"The app isn't signed for Windows. Run the installer.",
		"Reports aren't available in this build.",
		'It downloads new releases and tells you when one is ready.'
	])('a finished-packaging sentence is no stale note: %j', (note) => {
		expect(stalePackaging(note)).toEqual([]);
	});

	it('step scan fixtures', () => {
		const part =
			'intro 24.04\n1. one\n2. on 24.04\n\n   ```sh\n   a\n   b\n   ```\n\n   or `sudo c`\n';
		const step = stepMatching(part, /24\.04/);
		expect(step).toMatch(/^2\. /);
		expect(stepMatching(part, /22\.04/)).toBe('');
		const commands = stepCommands(step);
		expect(commands.map(({ command }) => command)).toEqual(['a', 'b', 'sudo c']);
		expect(commands[1].before).toContain('on 24.04');
		expect(commands[2].before).not.toContain('24.04');
	});

	it('captchas: says what the app solves and what the user does, and credits the letter shapes', () => {
		const robot = [...installParts].find(([heading]) => /robot/i.test(heading))?.[1] ?? '';
		// Up to the end of the sentence, so "never signs in. It solves" would pass.
		expect(readme).not.toMatch(/never[^.]*(?:solves?|types?)\b/i);
		expect(robot).toMatch(/reads the letters itself, on your computer/i);
		expect(robot).toMatch(/sent to no other service/i);
		expect(robot).toContain('**Solve captcha**');
		expect(robot).toMatch(/price checks are paused/i);
		expect(robot).toContain('https://github.com/a-maliarov/amazoncaptcha');
		expect(robot).toMatch(/\bMIT\b/);
	});

	it('install scan fixtures', () => {
		const parts = subsections('intro\n### macOS\nmac text\n### Linux\nlinux text\n');
		expect([...parts.keys()]).toEqual(['macOS', 'Linux']);
		expect(parts.get('Linux')).toContain('linux text');
		expect(parts.get('macOS')).not.toContain('linux text');
		expect('sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0').toMatch(APPARMOR_STEP);
		expect('install the AppArmor profile below').toMatch(APPARMOR_STEP);
		expect('AppArmor blocks it, so restart').not.toMatch(APPARMOR_STEP);
	});

	it('no self-host: nothing about containers, compose, proxies or server deploys', () => {
		// Built from fragments so this spec never matches its own source in a repo-wide scan.
		const forbidden = [
			['dock', 'er'],
			['com', 'pose'],
			['Docker', 'file'],
			['image', '-smoke'],
			['reverse', ' proxy'],
			['self', '-host']
		].map((parts) => parts.join(''));
		const lower = readme.toLowerCase();
		for (const word of forbidden) expect(lower, word).not.toContain(word.toLowerCase());
	});

	it('every pnpm command it lists exists: a dropped script never lingers in the docs', () => {
		const commands = pnpmCommands(readme);
		expect(commands).toContain('dev');
		expect(commands).toContain('db:migrate');
		for (const name of commands) {
			if (PNPM_BUILTINS.includes(name)) continue;
			expect(pkg.scripts, name).toHaveProperty([name]);
		}
	});

	it('command scan fixtures', () => {
		expect(pnpmCommands('pnpm admin:create   # prompts\npnpm run db:generate')).toEqual([
			'admin:create',
			'db:generate'
		]);
		expect(pnpmCommands('built with pnpm. Then `pnpm test:unit --run`')).toEqual(['test:unit']);
	});
});

describe('single user: no auth stack left (02-single-user c-2)', () => {
	it('package.json has no auth library, auth CLI or auth scripts', () => {
		const deps = { ...pkg.dependencies, ...pkg.devDependencies };
		expect(deps).not.toHaveProperty(['better-auth']);
		expect(deps).not.toHaveProperty(['auth']);
		expect(Object.keys(deps).filter((name) => /better-auth/.test(name))).toEqual([]);
		expect(pkg.scripts).not.toHaveProperty(['admin:create']);
		expect(pkg.scripts).not.toHaveProperty(['auth:schema']);
		expect(pkg.scripts).toHaveProperty(['dev']);
	});

	it('README, .env.example and ARCHITECTURE.md carry no secret, admin or library steps', () => {
		for (const [name, text] of [
			['README.md', readme],
			['.env.example', envExample],
			['ARCHITECTURE.md', architecture]
		]) {
			for (const trace of AUTH_TRACES) expect(text, `${name}: ${trace}`).not.toContain(trace);
		}
	});

	it('ARCHITECTURE.md describes the one-install seed, not admin/member accounts', () => {
		expect(staleArchitecture(architecture)).toEqual([]);
	});

	it('no non-test file under src/ mentions the deleted auth.schema module', () => {
		expect(authSchemaMentions(srcFiles())).toEqual([]);
	});

	it('stale-note scan fixtures', () => {
		expect(
			staleArchitecture('Seeded with one admin, one member.\n- SEEDED_DESIGN — x:1')
		).toHaveLength(3);
		expect(staleArchitecture('- SEEDED_DESIGN_TOPIC_URL — e2e/accounts.ts:24')).toEqual([]);
		expect(
			authSchemaMentions([
				['src/lib/server/health.ts', '// drops what auth.schema.ts exports'],
				['src/routes/removed-routes.spec.ts', "'/src/lib/server/db/auth.schema'"],
				['src/routes/page.svelte.e2e.ts', 'auth.schema'],
				['src/lib/server/db/schema.ts', "export * from './watch.schema.ts';"]
			])
		).toEqual(['src/lib/server/health.ts']);
	});

	it('.env.example sets only what the server reads, and no ORIGIN', () => {
		// ORIGIN is optional (src/env.ts); only the desktop shell sets it, to its own URL.
		expect(envExample).not.toMatch(/^\s*#?\s*(?:export\s+)?ORIGIN\s*=/m);
		expect(envExample).toMatch(/^DATABASE_URL=/m);
		expect(envExample).toMatch(/^ALERTS_ENCRYPTION_KEY=/m);
	});
});
