import type { HandleClientError } from '@sveltejs/kit/hooks';
import { installPageErrors, report } from '#lib/page-errors.ts';

// Here rather than in init, so that an error while Kit starts is reported too.
try {
	installPageErrors();
} catch {
	// The app has to start without error reports as well. Thrown from here, the error would
	// stop this module from loading, and the app with it.
}

/**
 * Replaces Kit's default, so it first does exactly what that does (write_client_manifest.js
 * in @sveltejs/kit): log an unexpected error, and nothing else. Then the error is reported.
 * Returns nothing, so the page still gets Kit's 'Internal Error'.
 */
export const handleError: HandleClientError = ({ kind, error }) => {
	if (kind !== 'unknown') return;
	console.error(error);
	try {
		report(error);
	} catch {
		// Dropped on purpose: Kit awaits this hook while it shows the error page.
	}
};
