// Pins README.md's shape (spec c-6): end users first, developers after, and no
// leftover instructions for the dropped container/server deployment. Also pins the
// single-user docs and package.json: no auth secret, admin CLI or auth library.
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
