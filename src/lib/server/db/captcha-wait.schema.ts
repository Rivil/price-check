// A captcha that waits for the user, one per shop. The row's existence is the wait:
// while there is one, no check of any kind goes to that shop (c-6), and clearing the
// captcha deletes it. It names the page to open and nothing about the captcha itself:
// no image, answer, token or page text is ever stored (c-7).
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const captchaWait = sqliteTable('captcha_wait', {
	/** Shop adapter id, e.g. 'amazon-uk'. */
	shop: text('shop').primaryKey(),
	/** The product page that met the captcha, never the captcha's own URL. */
	pageUrl: text('page_url').notNull(),
	startedAt: integer('started_at', { mode: 'timestamp_ms' }).notNull(),
	/** The last 24-hour try. Null before the first one. */
	lastTryAt: integer('last_try_at', { mode: 'timestamp_ms' }),
	/** When the user was notified. Null until a notice was shown. */
	notifiedAt: integer('notified_at', { mode: 'timestamp_ms' })
});
