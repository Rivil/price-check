// No $app/* imports: run by the server's init hook. The folder is resolved from
// the working directory, not import.meta.url — the built server lives under
// build/server/chunks, while drizzle/ sits at the app root (/app in the image).
// The packaged desktop app's server runs beside its archive, in app.asar.unpacked,
// because a process cannot chdir into app.asar; its drizzle/ is read from the archive.
import { resolve } from 'node:path';
import { migrate } from 'drizzle-orm/libsql/migrator';
import type { Db } from './client.ts';

/**
 * <cwd>/drizzle, or <resources>/app.asar/drizzle when the cwd's last segment is
 * app.asar.unpacked (with either separator): Electron's fs reads inside the archive.
 */
export function migrationsFolder(cwd: string = process.cwd()) {
	const packaged = /^(.*([\\/])app\.asar)\.unpacked$/s.exec(cwd);
	if (packaged) return `${packaged[1]}${packaged[2]}drizzle`;
	return resolve(cwd, 'drizzle');
}

/** Applies every pending migration; a no-op when the database is already current. */
export async function migrateDb(db: Db, folder: string = migrationsFolder()) {
	await migrate(db, { migrationsFolder: folder });
}
