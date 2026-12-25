// Where the desktop app keeps its state (spec c-1): one userData dir holding the
// SQLite DB, the alerts key and the error-report files. Electron's own default would
// follow package.json's name; the app pins its own so a rename never strands a
// user's data.
//
// Runs in the Electron main bundle: no $app/* imports, no electron import.
import { join, resolve } from 'node:path';

/** The userData folder's name under the OS app-data dir. */
export const APP_DIR_NAME = 'price-check';
export const DB_FILE_NAME = 'price-check.db';
export const KEY_FILE_NAME = 'alerts.key';
/** The answer to "Send error reports?" (07-error-reporting consent_storage). */
export const REPORT_CONSENT_FILE_NAME = 'report-consent.json';
/** What was already reported, and today's counts. */
export const REPORT_LIMITS_FILE_NAME = 'report-limits.json';
/** The recent errors behind the diagnostics file. */
export const REPORT_LOG_FILE_NAME = 'report-log.json';

export type UserDataInput = {
	/** Electron's app.getPath('appData'). */
	appData: string;
	/** Electron's app.isPackaged. */
	isPackaged: boolean;
	env: NodeJS.ProcessEnv;
};

/**
 * <appData>/price-check. An unpackaged run (dev, e2e) may point it elsewhere with
 * PRICE_CHECK_USER_DATA; a packaged app never reads that variable, so a stray
 * environment cannot move a real user's data.
 */
export function resolveUserDataDir({ appData, isPackaged, env }: UserDataInput): string {
	const override = env.PRICE_CHECK_USER_DATA?.trim();
	if (!isPackaged && override) return resolve(override);
	return join(appData, APP_DIR_NAME);
}

/**
 * The cwd the SvelteKit server runs in (05-release c-1). A packaged app's root is
 * <resources>/app.asar, an archive: process.chdir into it throws ENOTDIR. So a root
 * whose last segment is app.asar maps to its app.asar.unpacked sibling, a real folder,
 * with either separator and the rest of the path kept as is; any other root
 * (unpackaged dev, the e2e suite: the repo root) stays as it is. From that sibling,
 * migrate.ts's migrationsFolder reads drizzle/ back inside app.asar.
 */
export function serverCwdFor(appRoot: string): string {
	return /(^|[\\/])app\.asar$/.test(appRoot) ? `${appRoot}.unpacked` : appRoot;
}

export type DesktopPaths = {
	userData: string;
	dbFile: string;
	keyFile: string;
	reportConsentFile: string;
	reportLimitsFile: string;
	reportLogFile: string;
};

export function desktopPaths(userData: string): DesktopPaths {
	return {
		userData,
		dbFile: join(userData, DB_FILE_NAME),
		keyFile: join(userData, KEY_FILE_NAME),
		reportConsentFile: join(userData, REPORT_CONSENT_FILE_NAME),
		reportLimitsFile: join(userData, REPORT_LIMITS_FILE_NAME),
		reportLogFile: join(userData, REPORT_LOG_FILE_NAME)
	};
}
