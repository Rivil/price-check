// Keeps the app's data folder to its user (10-release-v0-2 c-6): it holds the DB, the
// alerts key and the error-report files, and under the usual umask of 022 a new folder
// is readable by every account on the computer.
//
// Runs in the Electron main bundle: no $app/* imports, no electron import.
import { chmodSync, mkdirSync } from 'node:fs';

const DIR_MODE = 0o700;

/**
 * Creates `dir` with mode 0700, or sets that mode on an existing one (as v0.1.5 left
 * it); the files inside are not touched. Does nothing on Windows, which has no such
 * modes: there the folder inherits the user profile's access list. Throws the fs error,
 * whose message holds the path.
 *
 * Synchronous, so that a caller can finish it in the tick it takes the instance lock.
 */
export function makeDirPrivate(dir: string, platform: NodeJS.Platform): void {
	if (platform === 'win32') return;
	mkdirSync(dir, { recursive: true, mode: DIR_MODE });
	// mkdir leaves an existing folder's mode alone.
	chmodSync(dir, DIR_MODE);
}
