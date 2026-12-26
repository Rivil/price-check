import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '../testing/test-db.ts';
import { captchaWait } from './schema.ts';

const STARTED_AT = new Date(1_700_000_000_000);
const PAGE_URL = 'https://www.amazon.co.uk/dp/B0TESTPLN1';

describe('captcha_wait table', () => {
	let h: TestDb;

	beforeEach(async () => {
		h = await createTestDb();
	});
	afterEach(() => h.dispose());

	const wait = (shop: string) => ({ shop, pageUrl: PAGE_URL, startedAt: STARTED_AT });

	it('a new wait has no try and no notice', async () => {
		await h.db.insert(captchaWait).values(wait('amazon-uk'));
		expect(await h.db.select().from(captchaWait)).toEqual([
			{ ...wait('amazon-uk'), lastTryAt: null, notifiedAt: null }
		]);
	});

	it('one wait per shop', async () => {
		await h.db.insert(captchaWait).values(wait('amazon-uk'));
		await expect(
			h.db.insert(captchaWait).values({ ...wait('amazon-uk'), pageUrl: `${PAGE_URL}?2` })
		).rejects.toMatchObject({
			cause: { message: expect.stringMatching('UNIQUE constraint failed: captcha_wait.shop') }
		});
		await h.db.insert(captchaWait).values(wait('other-shop'));
		expect(await h.db.select().from(captchaWait)).toEqual([
			expect.objectContaining({ shop: 'amazon-uk', pageUrl: PAGE_URL }),
			expect.objectContaining({ shop: 'other-shop' })
		]);
	});

	it.each([
		['shop', { pageUrl: PAGE_URL, startedAt: STARTED_AT }],
		['page_url', { shop: 'amazon-uk', startedAt: STARTED_AT }],
		['started_at', { shop: 'amazon-uk', pageUrl: PAGE_URL }]
	])('requires %s', async (column, values) => {
		// Drizzle wraps the driver error; SQLite's own message is on the cause.
		await expect(
			h.db.insert(captchaWait).values(values as unknown as typeof captchaWait.$inferInsert)
		).rejects.toMatchObject({
			cause: {
				message: expect.stringMatching(`NOT NULL constraint failed: captcha_wait.${column}`)
			}
		});
	});
});
