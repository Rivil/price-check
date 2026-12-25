import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { eq, is } from 'drizzle-orm';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listChannels, saveChannel } from '../alerts/channels.ts';
import { encryptSecret } from '../alerts/crypto.ts';
import { failureHistory, priceHistory } from '../checks.ts';
import { ADAPTER_STAGES, type FailureReason } from '../shops/types.ts';
import { MIGRATIONS_FOLDER } from '../testing/test-db.ts';
import { removeTempDir } from '../testing/temp-dir.ts';
import { listWatches } from '../watches.ts';
import { createDb, type Db } from './client.ts';
import { migrateDb, migrationsFolder } from './migrate.ts';
import * as schema from './schema.ts';
import { checkFailure, notifyChannel, pricePoint, priceDropDelivery, watch } from './schema.ts';

let dir: string;
let db: Db;

type Journal = { entries: { idx: number; when: number; tag: string }[] };
const journal = JSON.parse(
	readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')
) as Journal;
const entry = (idx: number) => journal.entries.find((e) => e.idx === idx)!;

const run = (sql: string, args: (string | number | null)[] = []) =>
	db.$client.execute({ sql, args });

async function tables() {
	const rows = await run("select name from sqlite_master where type = 'table' order by name");
	return rows.rows.map((row) => String(row.name));
}

async function columns(table: string) {
	const rows = await run(`select name, pk from pragma_table_info('${table}') order by cid`);
	return rows.rows.map((row) => ({ name: String(row.name), pk: Number(row.pk) }));
}

const ids = async (table: string, column = 'id') =>
	(await run(`select ${column} as id from ${table} order by ${column}`)).rows.map((r) =>
		String(r.id)
	);

/** The last applied migration's journal time, as the migrator records it. */
async function lastApplied() {
	const rows = await run('select created_at from __drizzle_migrations order by created_at desc');
	return { count: rows.rows.length, when: Number(rows.rows[0].created_at) };
}

/** The real migrations folder cut off after `maxIdx`, as a database stood back then. */
function folderUpTo(maxIdx: number) {
	const folder = join(dir, `drizzle-${maxIdx}`);
	cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
	const journalFile = join(folder, 'meta', '_journal.json');
	const cut = JSON.parse(readFileSync(journalFile, 'utf8')) as Journal;
	cut.entries = cut.entries.filter((e) => e.idx <= maxIdx);
	writeFileSync(journalFile, JSON.stringify(cut));
	return folder;
}

/** Every table's schema and rows, for "left exactly as it was" comparisons. */
async function dump() {
	const schema = await run('select type, name, sql from sqlite_master order by type, name');
	const data: Record<string, unknown[]> = {};
	for (const name of await tables()) {
		data[name] = (await run(`select * from "${name}" order by rowid`)).rows.map((row) => ({
			...row
		}));
	}
	return { schema: schema.rows.map((row) => ({ ...row })), data };
}

/** Every table schema.ts declares, as drizzle-kit reads it. */
const declaredTables = () =>
	Object.values<unknown>(schema)
		.filter((value): value is SQLiteTable => is(value, SQLiteTable))
		.map((table) => getTableConfig(table));

// A channel config sealed the way 0007-0008 servers did: per-user AAD, a key of its own.
const sealedLegacy = (userId: string, kind: string) =>
	encryptSecret(
		randomBytes(32),
		JSON.stringify({ url: `https://ntfy.sh/${userId}-topic`, token: null }),
		JSON.stringify(['alert-channel', userId, kind])
	);

async function addUser(id: string) {
	await run('insert into user (id, name, email) values (?, ?, ?)', [id, id, `${id}@example.test`]);
}

async function addWatch(id: string, owner: string) {
	await run(
		`insert into watch (id, user_id, shop, product_id, canonical_url, target_pence)
			values (?, ?, 'amazon-uk', ?, ?, 2000)`,
		[id, owner, id, `https://www.amazon.co.uk/dp/${id}`]
	);
}

// What v0.1.5 stored for each kind of failure. A Record, so a new kind must be added here.
// Two share a time (the id decides their order) and the messages are ones a careless
// copy would change: null, empty, quotes, a line break, text beyond ASCII.
const V015_FAILURES: Record<FailureReason, { id: string; message: string | null; at: number }> = {
	unsupported: { id: 'f-unsupported', message: 'unsupported URL', at: 1 },
	blocked: { id: 'f-blocked', message: 'Amazon\'s "robot" check; try later', at: 7 },
	unavailable: { id: 'f-unavailable', message: 'Currently unavailable — £0.00 café 日本', at: 3 },
	variant_required: { id: 'f-variant', message: 'pick a size\nor colour', at: 4 },
	parse_failed: { id: 'f-parse', message: null, at: 5 },
	not_found: { id: 'f-not-found', message: '', at: 5 },
	fetch_failed: { id: 'f-fetch', message: 'HTTP 503', at: 2 }
};
const V015_AT = 1_794_700_000_000;

/** A v0.1.5 install in use, in the 0011 shape whatever the schema says now. */
async function seedV015() {
	for (const row of [
		// Failing now, with every nullable column set.
		[
			'w-failing',
			'B0FAILING1',
			'Kettle, 1.7 l – it\'s "quiet"',
			'https://img.example/k.jpg',
			2499,
			2000,
			V015_AT + 7,
			'blocked',
			V015_FAILURES.blocked.message,
			V015_AT - 9
		],
		// Healthy, without a target, but with failures in its past.
		['w-healthy', 'B0HEALTHY1', 'Toaster', null, 0, null, V015_AT + 8, null, null, V015_AT - 5],
		// Added and never checked.
		['w-new', 'B0NEWWATCH', null, null, null, null, null, null, null, V015_AT - 7]
	]) {
		await run(
			`insert into watch (id, shop, product_id, canonical_url, title, image_url, price_pence,
					target_pence, last_checked_at, last_check_reason, last_check_message, created_at)
				values (?1, 'amazon-uk', ?2, 'https://www.amazon.co.uk/dp/' || ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
			row
		);
	}
	for (const [id, watchId, pence, at] of [
		['p3', 'w-failing', 2499, 6],
		['p1', 'w-failing', 2999, 1],
		['p2', 'w-failing', 2999, 2],
		['p4', 'w-healthy', 0, 8]
	] as const) {
		await run(
			'insert into price_point (id, watch_id, price_pence, checked_at) values (?, ?, ?, ?)',
			[id, watchId, pence, V015_AT + at]
		);
	}
	for (const [reason, { id, message, at }] of Object.entries(V015_FAILURES)) {
		await run(
			'insert into check_failure (id, watch_id, reason, message, checked_at) values (?, ?, ?, ?, ?)',
			[id, 'w-failing', reason, message, V015_AT + at]
		);
	}
	await run(
		"insert into check_failure (id, watch_id, reason, message, checked_at) values ('f-old', 'w-healthy', 'blocked', 'captcha page', ?)",
		[V015_AT]
	);
	await run(
		`insert into notify_channel (kind, enabled, price_drops, check_failures, config_enc, updated_at)
			values ('ntfy', 1, 1, 0, 'v1:sealed', ?1), ('desktop', 0, 0, 1, null, ?1)`,
		[V015_AT]
	);
	await run(
		`insert into price_drop_delivery (watch_id, kind, target_pence, delivered_at)
			values ('w-failing', 'ntfy', 2000, ?1), ('w-failing', 'desktop', 2500, ?1)`,
		[V015_AT]
	);
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'apc-migrate-'));
	db = createDb(`file:${join(dir, 'app.db')}`);
});
afterEach(() => {
	db.$client.close();
	removeTempDir(dir);
});

describe('migrateDb', () => {
	it('migrationsFolder', () => {
		// Shape, not a re-run of resolve(): absolute, ending in app/drizzle (any separator).
		const folder = migrationsFolder('/app');
		expect(isAbsolute(folder)).toBe(true);
		expect(folder).toMatch(/[\\/]app[\\/]drizzle$/);
		// The tests run from the repo root, where the real migrations live.
		expect(migrationsFolder()).toBe(MIGRATIONS_FOLDER);
	});

	it.each([
		[
			'/A/Price Check.app/Contents/Resources/app.asar.unpacked',
			'/A/Price Check.app/Contents/Resources/app.asar/drizzle'
		],
		[
			'C:\\Programs\\price-check\\resources\\app.asar.unpacked',
			'C:\\Programs\\price-check\\resources\\app.asar\\drizzle'
		]
	])('packaged migrations: from %s they are read inside app.asar', (cwd, folder) => {
		expect(migrationsFolder(cwd)).toBe(folder);
	});

	it.each(['/repo', '/x/app.asar.unpacked/y', '/x/myapp.asar.unpacked'])(
		'other folders stay: %s keeps its own drizzle/',
		(cwd) => {
			expect(migrationsFolder(cwd)).toBe(resolve(cwd, 'drizzle'));
		}
	);

	it('creates every table on an empty database, then is a no-op', async () => {
		expect(await tables()).toEqual([]);

		await migrateDb(db);
		const created = await tables();
		expect(created).toEqual(
			expect.arrayContaining(['watch', 'price_point', 'notify_channel', 'price_drop_delivery'])
		);
		expect(created).not.toContain('alert_channel');

		const applied = await lastApplied();
		expect(applied.count).toBe(journal.entries.length);
		await migrateDb(db);
		expect(await tables()).toEqual(created);
		expect(await lastApplied()).toEqual(applied);
	});

	// A database as it stood before 0007 (the real folder cut off at 0006), seeded
	// with raw SQL so later schema changes don't rewrite the old shape; upgraded to 0008.
	it('upgrade 0006->0008', async () => {
		await migrateDb(db, folderUpTo(6));
		expect(await tables()).not.toContain('notify_channel');

		await addUser('alice');
		await addUser('bob');
		await run('insert into alert_channel (user_id, ntfy_url, ntfy_token) values (?, ?, ?)', [
			'alice',
			'https://ntfy.sh/alice-legacy',
			'tk_aliceAAAAAAAAAAAAAAAAAAAAAAAAA'
		]);
		const ALERTED_AT = 1_700_000_000_000;
		for (const [id, owner, target, alertedAt] of [
			['w1', 'alice', 2000, ALERTED_AT],
			['w2', 'alice', 1500, null],
			['w3', 'alice', null, ALERTED_AT],
			['w4', 'bob', 900, ALERTED_AT]
		] as const) {
			await run(
				`insert into watch (id, user_id, shop, product_id, canonical_url, target_pence, alerted_at)
					values (?, ?, 'amazon-uk', ?, ?, ?, ?)`,
				[id, owner, id, `https://www.amazon.co.uk/dp/${id}`, target, alertedAt]
			);
		}

		await migrateDb(db, folderUpTo(8));

		const channels = await run(
			'select user_id, kind, enabled, price_drops, check_failures, config_enc from notify_channel'
		);
		expect(channels.rows.map((row) => ({ ...row }))).toEqual([
			{
				user_id: 'alice',
				kind: 'ntfy',
				enabled: 1,
				price_drops: 1,
				check_failures: 1,
				config_enc: null
			}
		]);
		// Bob had no legacy channel: nothing seeded for him.
		const delivered = await run(
			'select watch_id, kind, user_id, target_pence, delivered_at from price_drop_delivery'
		);
		expect(delivered.rows.map((row) => ({ ...row }))).toEqual([
			{
				watch_id: 'w1',
				kind: 'ntfy',
				user_id: 'alice',
				target_pence: 2000,
				delivered_at: ALERTED_AT
			}
		]);
		// The legacy row stayed for the (since removed) startup backfill.
		expect(await ids('alert_channel', 'user_id')).toEqual(['alice']);
	});

	// One user's install at 0008, its channel encrypted: every row keeps its id.
	it('upgrade 0008->0009', async () => {
		await migrateDb(db, folderUpTo(8));
		expect(await lastApplied()).toMatchObject({ when: entry(8).when });

		await addUser('alice');
		await addWatch('w1', 'alice');
		await addWatch('w2', 'alice');
		for (const [id, watchId, at] of [
			['p1', 'w1', 1],
			['p2', 'w1', 2],
			['p3', 'w1', 3],
			['p4', 'w2', 1],
			['p5', 'w2', 2]
		] as const) {
			await run(
				'insert into price_point (id, watch_id, price_pence, checked_at) values (?, ?, 1999, ?)',
				[id, watchId, 1_700_000_000_000 + at]
			);
		}
		const sealed = sealedLegacy('alice', 'ntfy');
		await run(
			`insert into notify_channel (user_id, kind, enabled, price_drops, check_failures, config_enc, updated_at)
				values ('alice', 'ntfy', 1, 1, 0, ?, 1700000000000)`,
			[sealed]
		);
		await run(
			`insert into price_drop_delivery (watch_id, kind, user_id, target_pence, delivered_at)
				values ('w1', 'ntfy', 'alice', 2000, 1700000000005)`
		);

		await migrateDb(db, MIGRATIONS_FOLDER);

		// 0009 ran: its journal time is later than 0008's, and it is the last applied.
		expect(entry(9).tag).toBe('0009_single_user_channels');
		expect(entry(9).when).toBeGreaterThan(entry(8).when);
		expect((await lastApplied()).when).toBe(journal.entries.at(-1)!.when);

		expect(await ids('watch')).toEqual(['w1', 'w2']);
		expect(await ids('price_point')).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
		expect(await db.select().from(notifyChannel)).toEqual([
			{
				kind: 'ntfy',
				enabled: true,
				priceDrops: true,
				checkFailures: false,
				configEnc: sealed,
				updatedAt: new Date(1_700_000_000_000)
			}
		]);
		expect(await db.select().from(priceDropDelivery)).toEqual([
			{
				watchId: 'w1',
				kind: 'ntfy',
				targetPence: 2000,
				deliveredAt: new Date(1_700_000_000_005)
			}
		]);

		// Keyed by kind alone now; no user_id anywhere in either table.
		expect(await columns('notify_channel')).toEqual([
			{ name: 'kind', pk: 1 },
			{ name: 'enabled', pk: 0 },
			{ name: 'price_drops', pk: 0 },
			{ name: 'check_failures', pk: 0 },
			{ name: 'config_enc', pk: 0 },
			{ name: 'updated_at', pk: 0 }
		]);
		expect(await columns('price_drop_delivery')).toEqual([
			{ name: 'watch_id', pk: 1 },
			{ name: 'kind', pk: 2 },
			{ name: 'target_pence', pk: 0 },
			{ name: 'delivered_at', pk: 0 }
		]);
		const fks = await run(
			`select "table", "from", "to", on_delete from pragma_foreign_key_list('price_drop_delivery') order by "from"`
		);
		expect(fks.rows.map((row) => ({ ...row }))).toEqual([
			{ table: 'notify_channel', from: 'kind', to: 'kind', on_delete: 'CASCADE' },
			{ table: 'watch', from: 'watch_id', to: 'id', on_delete: 'CASCADE' }
		]);
		expect((await run('pragma foreign_key_check')).rows).toEqual([]);
		expect(await tables()).not.toContain('alert_channel');
		expect((await tables()).filter((name) => name.startsWith('__new_'))).toEqual([]);
	});

	it('0009 drops unencrypted channels, their deliveries and alert_channel', async () => {
		await migrateDb(db, folderUpTo(8));
		await addUser('alice');
		await addWatch('w1', 'alice');
		await addWatch('w2', 'alice');
		// A legacy plaintext row the backfill never moved, and the 0007-seeded channel
		// it would have encrypted.
		await run(
			"insert into alert_channel (user_id, ntfy_url) values ('alice', 'https://ntfy.sh/alice-legacy')"
		);
		await run(
			"insert into notify_channel (user_id, kind, config_enc) values ('alice', 'ntfy', null), ('alice', 'resend', ?)",
			[sealedLegacy('alice', 'resend')]
		);
		await run(
			`insert into price_drop_delivery (watch_id, kind, user_id, target_pence) values
				('w1', 'ntfy', 'alice', 2000), ('w2', 'ntfy', 'alice', 2000), ('w1', 'resend', 'alice', 2000)`
		);

		await migrateDb(db, MIGRATIONS_FOLDER);

		expect(await ids('notify_channel', 'kind')).toEqual(['resend']);
		const delivered = await run(
			'select watch_id, kind from price_drop_delivery order by watch_id, kind'
		);
		expect(delivered.rows.map((row) => `${row.watch_id}/${row.kind}`)).toEqual(['w1/resend']);
		const legacy = await run("select name from sqlite_master where name = 'alert_channel'");
		expect(legacy.rows).toEqual([]);
		expect(await ids('watch')).toEqual(['w1', 'w2']);
		expect((await run('pragma foreign_key_check')).rows).toEqual([]);
	});

	it('multi-user DB rejected and untouched', async () => {
		await migrateDb(db, folderUpTo(8));
		await addUser('alice');
		await addUser('bob');
		await addWatch('wa', 'alice');
		await addWatch('wb', 'bob');
		await run(
			"insert into notify_channel (user_id, kind, config_enc) values ('alice', 'ntfy', ?), ('bob', 'ntfy', ?)",
			[sealedLegacy('alice', 'ntfy'), sealedLegacy('bob', 'ntfy')]
		);
		await run(
			"insert into price_drop_delivery (watch_id, kind, user_id, target_pence) values ('wa', 'ntfy', 'alice', 2000)"
		);
		const before = await dump();
		const appliedBefore = await lastApplied();
		expect(appliedBefore).toEqual({ count: 9, when: entry(8).when });

		let failure: unknown;
		await migrateDb(db, MIGRATIONS_FOLDER).catch((error: unknown) => (failure = error));

		// Refused on the channel key (two 'ntfy' rows), with nothing applied.
		expect(failure).toBeInstanceOf(Error);
		const cause = (failure as Error & { cause?: unknown }).cause;
		const message = `${(failure as Error).message} ${cause instanceof Error ? cause.message : ''}`;
		expect(message).toMatch(/UNIQUE constraint failed: __new_notify_channel\.kind/);
		expect(await lastApplied()).toEqual(appliedBefore);
		expect(await dump()).toEqual(before);
		expect((await columns('notify_channel')).map((c) => c.name)).toContain('user_id');
	});

	// One user's install at 0009: the watch rebuild keeps every watch's history.
	it('upgrade 0009->0010', async () => {
		await migrateDb(db, folderUpTo(9));
		expect(await lastApplied()).toMatchObject({ when: entry(9).when });

		await addUser('alice');
		for (const id of ['w1', 'w2', 'w3']) await addWatch(id, 'alice');
		for (const [id, watchId, at] of [
			['p1', 'w1', 1],
			['p2', 'w1', 2],
			['p3', 'w2', 1],
			['p4', 'w3', 1],
			['p5', 'w3', 2]
		] as const) {
			await run(
				'insert into price_point (id, watch_id, price_pence, checked_at) values (?, ?, 1999, ?)',
				[id, watchId, 1_700_000_000_000 + at]
			);
		}
		for (const [id, watchId] of [
			['f1', 'w1'],
			['f2', 'w3']
		] as const) {
			await run(
				"insert into check_failure (id, watch_id, reason, checked_at) values (?, ?, 'blocked', 1700000000000)",
				[id, watchId]
			);
		}
		await run("insert into notify_channel (kind, config_enc) values ('ntfy', 'v1:sealed')");
		await run(
			"insert into price_drop_delivery (watch_id, kind, target_pence) values ('w2', 'ntfy', 2000)"
		);

		await migrateDb(db, MIGRATIONS_FOLDER);

		expect(entry(10).tag).toBe('0010_single_user_watches');
		expect(entry(10).when).toBeGreaterThan(entry(9).when);
		expect(await lastApplied()).toEqual({
			count: journal.entries.length,
			when: journal.entries.at(-1)!.when
		});

		expect(await ids('watch')).toEqual(['w1', 'w2', 'w3']);
		expect(await ids('price_point')).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
		expect(await ids('check_failure')).toEqual(['f1', 'f2']);
		expect(await db.select().from(priceDropDelivery)).toEqual([
			{ watchId: 'w2', kind: 'ntfy', targetPence: 2000, deliveredAt: expect.any(Date) }
		]);
		const [w1] = await db.select().from(watch).where(eq(watch.id, 'w1'));
		expect(w1).toMatchObject({
			shop: 'amazon-uk',
			productId: 'w1',
			canonicalUrl: 'https://www.amazon.co.uk/dp/w1',
			targetPence: 2000
		});

		const names = (await columns('watch')).map((c) => c.name);
		expect(names).toContain('product_id');
		expect(names).not.toContain('user_id');
		expect((await run("select * from pragma_foreign_key_list('watch')")).rows).toEqual([]);
		const indexes = await run(
			"select name, sql from sqlite_master where type = 'index' and tbl_name = 'watch' and sql is not null"
		);
		expect(indexes.rows.map((row) => ({ ...row }))).toEqual([
			{
				name: 'watch_product_uq',
				sql: 'CREATE UNIQUE INDEX `watch_product_uq` ON `watch` (`shop`,`product_id`)'
			}
		]);
		expect((await run('pragma foreign_key_check')).rows).toEqual([]);
		expect((await tables()).filter((name) => name.startsWith('__new_'))).toEqual([]);
	});

	it('multi-user watches rejected and untouched', async () => {
		await migrateDb(db, folderUpTo(9));
		await addUser('alice');
		await addUser('bob');
		// The same product on two users' watchlists, each with history.
		await run(
			`insert into watch (id, user_id, shop, product_id, canonical_url) values
				('wa', 'alice', 'amazon-uk', 'B0X', 'https://www.amazon.co.uk/dp/B0X'),
				('wb', 'bob', 'amazon-uk', 'B0X', 'https://www.amazon.co.uk/dp/B0X')`
		);
		await run(
			`insert into price_point (id, watch_id, price_pence, checked_at) values
				('pa', 'wa', 1999, 1700000000000), ('pb', 'wb', 1999, 1700000000000)`
		);
		const before = await dump();
		const appliedBefore = await lastApplied();
		expect(appliedBefore).toEqual({ count: 10, when: entry(9).when });

		let failure: unknown;
		await migrateDb(db, MIGRATIONS_FOLDER).catch((error: unknown) => (failure = error));

		expect(failure).toBeInstanceOf(Error);
		const cause = (failure as Error & { cause?: unknown }).cause;
		const message = `${(failure as Error).message} ${cause instanceof Error ? cause.message : ''}`;
		expect(message).toMatch(/UNIQUE constraint failed: watch\.shop, watch\.product_id/);
		expect(await lastApplied()).toEqual(appliedBefore);
		expect(await dump()).toEqual(before);
		expect((await columns('watch')).map((c) => c.name)).toContain('user_id');
	});

	// One user's install at 0010, signed in once: 0011 drops the auth tables and nothing else.
	it('upgrade 0010->0011', async () => {
		await migrateDb(db, folderUpTo(10));
		expect(await lastApplied()).toMatchObject({ when: entry(10).when });

		await addUser('alice');
		await run(
			`insert into session (id, expires_at, token, updated_at, user_id)
				values ('s1', 1800000000000, 'session-token', 1700000000000, 'alice')`
		);
		await run(
			`insert into account (id, account_id, provider_id, user_id, password, updated_at)
				values ('a1', 'alice', 'credential', 'alice', 'not-a-real-hash', 1700000000000)`
		);
		await run(
			"insert into verification (id, identifier, value, expires_at) values ('v1', 'x', 'y', 1800000000000)"
		);
		for (const id of ['w1', 'w2']) {
			await run(
				`insert into watch (id, shop, product_id, canonical_url, target_pence)
					values (?, 'amazon-uk', ?, ?, 2000)`,
				[id, id, `https://www.amazon.co.uk/dp/${id}`]
			);
		}
		for (const [id, watchId, at] of [
			['p1', 'w1', 1],
			['p2', 'w1', 2],
			['p3', 'w2', 1]
		] as const) {
			await run(
				'insert into price_point (id, watch_id, price_pence, checked_at) values (?, ?, 1999, ?)',
				[id, watchId, 1_700_000_000_000 + at]
			);
		}
		await run("insert into notify_channel (kind, config_enc) values ('ntfy', 'v1:sealed')");
		await run(
			"insert into price_drop_delivery (watch_id, kind, target_pence) values ('w1', 'ntfy', 2000)"
		);

		await migrateDb(db, MIGRATIONS_FOLDER);

		expect(entry(11).tag).toBe('0011_drop_auth');
		expect(entry(11).when).toBeGreaterThan(entry(10).when);
		expect((await lastApplied()).when).toBe(journal.entries.at(-1)!.when);

		expect(await ids('watch')).toEqual(['w1', 'w2']);
		expect(await ids('price_point')).toEqual(['p1', 'p2', 'p3']);
		expect(await db.select().from(notifyChannel)).toEqual([
			expect.objectContaining({ kind: 'ntfy', configEnc: 'v1:sealed' })
		]);
		expect(await ids('price_drop_delivery', 'watch_id')).toEqual(['w1']);
		const left = await tables();
		for (const gone of ['user', 'session', 'account', 'verification']) {
			expect(left).not.toContain(gone);
		}
		expect((await run('pragma foreign_key_check')).rows).toEqual([]);
	});

	// The update every v0.1.5 user gets: its journal ends at 0011. Up to 0012, one column is
	// added to check_failure; every value in every table stays as it was. 0013 is its own test.
	it('a v0.1.5 database keeps its failures', async () => {
		await migrateDb(db, folderUpTo(11));
		expect(await lastApplied()).toEqual({ count: 12, when: entry(11).when });
		// As the app opens it: libsql enforces foreign keys unless told otherwise.
		const enforced = async () => Number((await run('pragma foreign_keys')).rows[0].foreign_keys);
		expect(await enforced()).toBe(1);
		await seedV015();
		const before = await dump();
		// Not vacuous: every table holds rows, and no failure has a stage yet.
		for (const [table, rows] of Object.entries(before.data)) {
			expect(rows.length, table).toBeGreaterThan(0);
		}
		expect(before.data.check_failure).toHaveLength(8);
		expect((await columns('check_failure')).map((c) => c.name)).not.toContain('stage');

		await migrateDb(db, folderUpTo(12));

		expect(entry(12).tag).toBe('0012_check_failure_stage');
		expect(entry(12).when).toBeGreaterThan(entry(11).when);
		const after = await dump();
		const { __drizzle_migrations: appliedBefore, ...rowsBefore } = before.data;
		const { __drizzle_migrations: appliedAfter, ...rowsAfter } = after.data;
		expect(rowsAfter).toStrictEqual({
			...rowsBefore,
			check_failure: rowsBefore.check_failure.map((row) => ({ ...(row as object), stage: null }))
		});
		expect(appliedAfter.slice(0, appliedBefore.length)).toStrictEqual(appliedBefore);
		expect(appliedAfter).toHaveLength(13);

		// Only check_failure's own definition differs, by one nullable column at the end.
		const others = (d: typeof before) =>
			d.schema.filter((row) => !(row.type === 'table' && row.name === 'check_failure'));
		expect(others(after)).toStrictEqual(others(before));
		const info = await run("select * from pragma_table_info('check_failure') order by cid");
		expect({ ...info.rows.at(-1) }).toEqual({
			cid: 5,
			name: 'stage',
			type: 'TEXT',
			notnull: 0,
			dflt_value: null,
			pk: 0
		});
		expect(await enforced()).toBe(1);
		expect((await run('pragma foreign_key_check')).rows).toEqual([]);

		// The watch's history lists them all, newest first, the later id first on a tie.
		const listed = (reason: FailureReason) => ({
			reason,
			message: V015_FAILURES[reason].message,
			checkedAt: new Date(V015_AT + V015_FAILURES[reason].at)
		});
		expect(await failureHistory(db, 'w-failing')).toEqual([
			listed('blocked'),
			listed('parse_failed'),
			listed('not_found'),
			listed('variant_required'),
			listed('unavailable'),
			listed('fetch_failed'),
			listed('unsupported')
		]);
		expect(await failureHistory(db, 'w-healthy')).toEqual([
			{ reason: 'blocked', message: 'captcha page', checkedAt: new Date(V015_AT) }
		]);
		expect(await failureHistory(db, 'w-new')).toEqual([]);

		// The next launch migrates again and finds nothing to do.
		db.$client.close();
		db = createDb(`file:${join(dir, 'app.db')}`);
		await migrateDb(db, folderUpTo(12));
		expect(await dump()).toStrictEqual(after);
	});

	// An install updated to 0012 in use: v0.1.5's rows plus a failure at every stage.
	async function seedAt0012() {
		await seedV015();
		await db.insert(checkFailure).values(
			ADAPTER_STAGES.map((stage, i) => ({
				id: `s-${stage}`,
				watchId: 'w-new',
				reason: 'fetch_failed',
				checkedAt: new Date(V015_AT + i),
				stage
			}))
		);
	}

	// One column is added to watch, null on every row (no check was claimed before it
	// existed); every other value and every other definition stays as it was.
	it('upgrade 0012->0013', async () => {
		await migrateDb(db, folderUpTo(12));
		expect(await lastApplied()).toEqual({ count: 13, when: entry(12).when });
		await seedAt0012();
		const before = await dump();
		// Not vacuous: every table holds rows, and watch has no claim column yet.
		for (const [table, rows] of Object.entries(before.data)) {
			expect(rows.length, table).toBeGreaterThan(0);
		}
		expect(before.data.watch).toHaveLength(3);
		expect(before.data.check_failure).toHaveLength(8 + ADAPTER_STAGES.length);
		expect((await columns('watch')).map((c) => c.name)).not.toContain('check_started_at');

		await migrateDb(db, folderUpTo(13));

		expect(entry(13).tag).toBe('0013_check_started_at');
		expect(entry(13).when).toBeGreaterThan(entry(12).when);
		const after = await dump();
		const { __drizzle_migrations: appliedBefore, ...rowsBefore } = before.data;
		const { __drizzle_migrations: appliedAfter, ...rowsAfter } = after.data;
		expect(rowsAfter).toStrictEqual({
			...rowsBefore,
			watch: rowsBefore.watch.map((row) => ({ ...(row as object), check_started_at: null }))
		});
		expect(appliedAfter.slice(0, appliedBefore.length)).toStrictEqual(appliedBefore);
		expect(appliedAfter).toHaveLength(14);

		// Only watch's own definition differs, by one nullable column at the end: no
		// rebuild, so its index and every other table are as they were.
		const others = (d: typeof before) =>
			d.schema.filter((row) => !(row.type === 'table' && row.name === 'watch'));
		expect(others(after)).toStrictEqual(others(before));
		const info = await run("select * from pragma_table_info('watch') order by cid");
		expect({ ...info.rows.at(-1) }).toEqual({
			cid: 12,
			name: 'check_started_at',
			type: 'INTEGER',
			notnull: 0,
			dflt_value: null,
			pk: 0
		});
		expect(Number((await run('pragma foreign_keys')).rows[0].foreign_keys)).toBe(1);
		expect((await run('pragma foreign_key_check')).rows).toEqual([]);

		// The next launch migrates again and finds nothing to do.
		db.$client.close();
		db = createDb(`file:${join(dir, 'app.db')}`);
		await migrateDb(db, folderUpTo(13));
		expect(await dump()).toStrictEqual(after);
	});

	// One empty table is added; every existing row and definition stays as it was, so a
	// blocked watch from 0.2.3 does not start a wait.
	it('upgrade 0013->0014', async () => {
		await migrateDb(db, folderUpTo(13));
		expect(await lastApplied()).toEqual({ count: 14, when: entry(13).when });
		await seedAt0012();
		await run("update watch set last_check_reason = 'blocked', check_started_at = ?", [V015_AT]);
		const before = await dump();
		for (const [table, rows] of Object.entries(before.data)) {
			expect(rows.length, table).toBeGreaterThan(0);
		}

		await migrateDb(db, MIGRATIONS_FOLDER);

		expect(entry(14).tag).toBe('0014_captcha_wait');
		expect(entry(14).when).toBeGreaterThan(entry(13).when);
		const after = await dump();
		const { __drizzle_migrations: appliedBefore, ...rowsBefore } = before.data;
		const { __drizzle_migrations: appliedAfter, ...rowsAfter } = after.data;
		expect(rowsAfter).toStrictEqual({ ...rowsBefore, captcha_wait: [] });
		expect(appliedAfter.slice(0, appliedBefore.length)).toStrictEqual(appliedBefore);
		expect(appliedAfter).toHaveLength(journal.entries.length);

		const old = after.schema.filter((row) => !String(row.name).includes('captcha_wait'));
		expect(old).toStrictEqual(before.schema);
		expect((await columns('captcha_wait')).filter((c) => c.pk > 0)).toEqual([
			{ name: 'shop', pk: 1 }
		]);
		expect((await run('pragma foreign_key_check')).rows).toEqual([]);

		// The next launch migrates again and finds nothing to do.
		db.$client.close();
		db = createDb(`file:${join(dir, 'app.db')}`);
		await migrateDb(db, MIGRATIONS_FOLDER);
		expect(await dump()).toStrictEqual(after);
	});

	// A new install, or one updated earlier: stages and claims already recorded are kept.
	it('a database already on 0013 is left as it is', async () => {
		await migrateDb(db, folderUpTo(13));
		expect(await lastApplied()).toEqual({ count: 14, when: entry(13).when });
		await seedAt0012();
		await db
			.update(watch)
			.set({ checkStartedAt: new Date(V015_AT + 11) })
			.where(eq(watch.id, 'w-failing'));
		const before = await dump();
		expect(before.data.check_failure).toHaveLength(8 + ADAPTER_STAGES.length);
		expect(before.data.watch).toContainEqual(
			expect.objectContaining({ id: 'w-failing', check_started_at: V015_AT + 11 })
		);

		for (const launch of ['first', 'second']) {
			db.$client.close();
			db = createDb(`file:${join(dir, 'app.db')}`);
			await migrateDb(db, folderUpTo(13));
			expect(await dump(), launch).toStrictEqual(before);
		}
	});

	// c-3, decision data_scope: the install owns the data; no trace of a user is left.
	it('install-owned schema', async () => {
		await migrateDb(db);

		const created = await tables();
		expect(created.filter((name) => name !== '__drizzle_migrations')).toEqual([
			'captcha_wait',
			'check_failure',
			'notify_channel',
			'price_drop_delivery',
			'price_point',
			'watch'
		]);
		for (const table of created) {
			expect(
				(await columns(table)).map((c) => c.name),
				table
			).not.toContain('user_id');
		}
		const indexed = await run(
			`select i.name as idx, c.name as col from sqlite_master m
				join pragma_index_list(m.name) i join pragma_index_info(i.name) c
				where m.type = 'table'`
		);
		const indexedColumns = indexed.rows.map((row) => `${row.idx}.${row.col}`);
		// Not vacuous: the join sees the watch product index.
		expect(indexedColumns).toContain('watch_product_uq.product_id');
		expect(indexedColumns.filter((name) => name.endsWith('.user_id'))).toEqual([]);

		expect(Object.keys(schema).sort()).toEqual([
			'captchaWait',
			'checkFailure',
			'notifyChannel',
			'priceDropDelivery',
			'pricePoint',
			'watch'
		]);
	});

	// drizzle-kit diffs schema.ts against the latest snapshot; the migrated database must
	// agree with both, or the next db:generate emits a migration nobody wrote.
	it('schema matches snapshot', async () => {
		await migrateDb(db);
		const last = journal.entries.at(-1)!;
		const snapshot = JSON.parse(
			readFileSync(join(MIGRATIONS_FOLDER, 'meta', `${last.tag.slice(0, 4)}_snapshot.json`), 'utf8')
		) as { tables: Record<string, { columns: Record<string, unknown> }> };

		const declared = declaredTables();
		expect(declared.map((config) => config.name).sort()).toEqual(
			Object.keys(snapshot.tables).sort()
		);
		for (const config of declared) {
			const names = config.columns.map((column) => column.name).sort();
			expect((await columns(config.name)).map((c) => c.name).sort(), config.name).toEqual(names);
			expect(Object.keys(snapshot.tables[config.name].columns).sort(), config.name).toEqual(names);
			// Names alone would miss a column made required, retyped or given a default.
			const migrated = await run(
				`select name, lower(type) as type, "notnull" as required, dflt_value is not null as preset
					from pragma_table_info('${config.name}') order by name`
			);
			expect(
				migrated.rows.map((row) => ({ ...row })),
				config.name
			).toEqual(
				config.columns
					.map((column) => ({
						name: column.name,
						type: column.getSQLType(),
						required: Number(column.notNull),
						preset: Number(column.default !== undefined)
					}))
					.sort((a, b) => (a.name < b.name ? -1 : 1))
			);
		}
	});

	// c-5: what one server run stores, the next run on the same file reads back.
	it('restart keeps data', async () => {
		const key = randomBytes(32);
		const file = join(dir, 'app.db');
		await migrateDb(db, MIGRATIONS_FOLDER);
		await db.insert(watch).values({
			id: 'w1',
			shop: 'amazon-uk',
			productId: 'B0RESTART1',
			canonicalUrl: 'https://www.amazon.co.uk/dp/B0RESTART1',
			title: 'Restart Kettle',
			targetPence: 2000
		});
		await db.insert(pricePoint).values({
			id: 'p1',
			watchId: 'w1',
			pricePence: 1999,
			checkedAt: new Date(1_700_000_000_000)
		});
		expect(await saveChannel(db, key, 'ntfy', { topic: 'https://ntfy.sh/restart-topic' })).toEqual({
			ok: true
		});

		// The server stops; a new one opens the same file and migrates on start.
		db.$client.close();
		db = createDb(`file:${file}`);
		await migrateDb(db, MIGRATIONS_FOLDER);

		expect(await listWatches(db)).toEqual([
			expect.objectContaining({ id: 'w1', title: 'Restart Kettle', targetPence: 2000 })
		]);
		expect(await priceHistory(db, 'w1')).toEqual([
			{ pricePence: 1999, checkedAt: new Date(1_700_000_000_000) }
		]);
		expect(await listChannels(db, key)).toEqual({
			ntfy: expect.objectContaining({
				enabled: true,
				unreadable: false,
				view: { topic: 'https://ntfy.sh/restart-topic', tokenSet: false }
			})
		});
	});

	it('idempotent restart', async () => {
		const file = join(dir, 'app.db');
		await migrateDb(db, MIGRATIONS_FOLDER);
		const applied = await lastApplied();
		expect(applied.count).toBe(journal.entries.length);
		await db.insert(watch).values({
			id: 'w1',
			shop: 'amazon-uk',
			productId: 'B0AGAIN001',
			canonicalUrl: 'https://www.amazon.co.uk/dp/B0AGAIN001'
		});
		await db
			.insert(pricePoint)
			.values({ id: 'p1', watchId: 'w1', pricePence: 500, checkedAt: new Date(1_700_000_000_000) });
		await db.insert(notifyChannel).values({ kind: 'ntfy', configEnc: 'v1:sealed' });
		const before = await dump();

		db.$client.close();
		db = createDb(`file:${file}`);
		await migrateDb(db, MIGRATIONS_FOLDER);

		expect(await lastApplied()).toEqual(applied);
		expect(await dump()).toEqual(before);
	});
});
