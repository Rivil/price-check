// The e2e seam for the fallback browser (spec c-4, rule r-01). An unpackaged run (the
// Electron e2e suite) started with PRICE_CHECK_E2E_BROWSER_ORIGIN=http://127.0.0.1:<port>
// gets that origin back, and main hands it to createBrowserPolicy as testOrigin, which
// REPLACES the Amazon hosts: the fallback browser then loads only the loopback fixture
// server, so no e2e request leaves the machine. It never adds to the Amazon list.
//
// The variable is read and removed in one call, before loadAdapterHandler swaps
// process.env for the server's, so neither the server's env nor anything started later
// carries it, whatever the outcome.
//
// A packaged app never uses it: isPackaged is checked first, and the value is not even
// looked at, so a stray environment cannot point a real user's fallback browser at
// another origin. Unset, there is no origin either way.
//
// Set in an unpackaged run, even to nothing, this is a test run, so a value that is not
// exactly http://127.0.0.1:<port> throws rather than giving null: null would mean the
// real Amazon allow-list, and a typo would send the e2e suite to a live shop. The
// message is fixed text that names the variable and never repeats the value, which can
// end up in a log. The accepted shape is the one createBrowserPolicy's own parser
// accepts; browser-seam.spec runs every case through both so the two cannot drift.
//
// Runs in the Electron main bundle: no imports.

/** Test-only: the fixture origin that replaces the Amazon hosts. Read once and removed. */
export const BROWSER_TEST_ORIGIN_ENV = 'PRICE_CHECK_E2E_BROWSER_ORIGIN';

/** The one refusal message: fixed, so the value never reaches a log. */
export const BROWSER_TEST_ORIGIN_REFUSED = `${BROWSER_TEST_ORIGIN_ENV} was refused: it must be exactly an http origin on 127.0.0.1 with a port`;

/**
 * Whether `value` is exactly http://127.0.0.1:<port>, port 1-65535 written as URL
 * serialises it: no path, query, fragment, userinfo, padding or other spelling.
 */
function isLoopbackOrigin(value: string): boolean {
	// URL.parse returns null where new URL() throws an error that quotes the value.
	const url = URL.parse(value);
	return (
		url !== null &&
		url.protocol === 'http:' &&
		url.hostname === '127.0.0.1' &&
		url.port !== '' &&
		url.port !== '0' &&
		url.origin === value
	);
}

/**
 * The test origin for the fallback browser, or null. Always deletes
 * BROWSER_TEST_ORIGIN_ENV from `env`. Null when packaged or unset; throws
 * BROWSER_TEST_ORIGIN_REFUSED for an unpackaged value that is not exactly
 * http://127.0.0.1:<port>.
 */
export function takeBrowserTestOrigin(env: NodeJS.ProcessEnv, isPackaged: boolean): string | null {
	const value = env[BROWSER_TEST_ORIGIN_ENV];
	delete env[BROWSER_TEST_ORIGIN_ENV];

	if (isPackaged || value === undefined) return null;
	if (!isLoopbackOrigin(value)) throw new Error(BROWSER_TEST_ORIGIN_REFUSED);
	return value;
}
