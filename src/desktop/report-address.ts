// Where error reports go (07-error-reporting c-12, c-13, decisions address_injection
// and e2e_address_override). A release build has the maintainer's address baked in;
// any other build has none and cannot send.
//
// Two things must never happen: a shipped app must have no way to redirect reports,
// and a test run must never reach the real server. So the override counts only in an
// unpackaged app and only on loopback, and a refused one means no address at all.
//
// Nothing here throws or logs: URL errors quote their input, and the address must not
// end up in a log.
//
// Runs in the Electron main bundle (no $app/* imports, no electron import) and, for
// scripts/build-desktop.ts, under Node type stripping: erasable syntax only.

/** Holds the address for a release build. Read at build time only. */
export const REPORT_ADDRESS_ENV = 'PRICE_CHECK_REPORT_ADDRESS';
/** The esbuild define that carries the address into the main bundle. */
export const REPORT_ADDRESS_DEFINE = '__PRICE_CHECK_REPORT_ADDRESS__';
/** Points an unpackaged app at a fake server on loopback. Read at run time, for tests. */
export const REPORT_OVERRIDE_ENV = 'PRICE_CHECK_REPORT_OVERRIDE';

/**
 * Finds a report address anywhere in a text: http(s), a 32-hex key, @, a host with an
 * optional port, any path segments and a numeric last one. The one pattern for this:
 * repo-hygiene.spec scans every tracked file with it, and parseReportAddress accepts
 * only what it matches, so an address the app can use is one the scan can find.
 *
 * - No boundaries or lookarounds: text on either side cannot hide an address.
 * - A slash may have backslashes before it, as in JSON (https:\/\/).
 * - No g or y flag, which would carry state from one test() to the next.
 * - Each path segment starts with a slash and contains none, so there is one way to
 *   split a path and a long line takes linear time.
 *
 * It does not see an address that is percent-encoded, written with HTML or \u escapes,
 * base64-encoded, or split over several strings.
 */
export const REPORT_ADDRESS_SHAPE =
	/https?:(?:\\*\/){2}[0-9a-f]{32}@(?<host>[a-z0-9._-]+|\[[0-9a-f:.]+\])(?::\d+)?(?<path>(?:\\*\/[^\s\\/?#"'`<>]+)*\\*\/\d+)/i;

/** As URL.hostname writes them. Not localhost, which a hosts file can point elsewhere. */
const LOOPBACK_HOSTS = ['127.0.0.1', '[::1]'];

export type ReportAddress = {
	/** Sentry's envelope URL, without the key. */
	endpoint: string;
	/** The project's public key, sent in a header. */
	key: string;
};

/**
 * Sentry's client address, https://<key>@<host>[/<prefix>]/<project id>, or null.
 * http is accepted on loopback only.
 */
export function parseReportAddress(text: string): ReportAddress | null {
	const trimmed = text.trim();
	const match = REPORT_ADDRESS_SHAPE.exec(trimmed);
	// The whole text has to match, which also rules out a password, a query and a hash.
	if (match?.[0] !== trimmed) return null;
	// URL reads a backslash as a slash; the pattern allows them only for the scan.
	if (trimmed.includes('\\')) return null;

	// URL.parse returns null where new URL() throws an error that quotes the address.
	const url = URL.parse(trimmed);
	if (!url) return null;
	// Host and path must be written the way URL reads them. URL turns 127.1, 0x7f.0.0.1,
	// 2130706433 and [0:0:0:0:0:0:0:1] into loopback and resolves /../; those spellings
	// are refused, so what the address says is where reports go.
	const { host, path } = match.groups!;
	if (url.hostname !== host.toLowerCase() || url.pathname !== path) return null;
	if (url.protocol !== 'https:' && !LOOPBACK_HOSTS.includes(url.hostname)) return null;

	const slash = path.lastIndexOf('/');
	const prefix = path.slice(0, slash);
	const project = path.slice(slash + 1);
	return { endpoint: `${url.origin}${prefix}/api/${project}/envelope/`, key: url.username };
}

export type ReportAddressInput = {
	/** The address from the build; empty or undefined in a build without one. */
	baked: string | undefined;
	/** Electron's app.isPackaged. */
	isPackaged: boolean;
	/** The override is always deleted from it, so nothing started later sees it. */
	env: NodeJS.ProcessEnv;
};

/** The address to send reports to, or null for a build that cannot send. */
export function resolveReportAddress({
	baked,
	isPackaged,
	env
}: ReportAddressInput): ReportAddress | null {
	const override = env[REPORT_OVERRIDE_ENV];
	delete env[REPORT_OVERRIDE_ENV];

	if (isPackaged || override === undefined) return parseReportAddress(baked ?? '');

	// Set, even to nothing: this is a test run. If the value is no good the answer is
	// null, never the baked address, or a typo would send test reports to the real server.
	const parsed = parseReportAddress(override);
	// Judged on the URL that would be requested; parsing it again cannot fail.
	if (!parsed || !LOOPBACK_HOSTS.includes(new URL(parsed.endpoint).hostname)) return null;
	return parsed;
}
