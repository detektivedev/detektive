import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate as migrateNodePostgres } from 'drizzle-orm/node-postgres/migrator';
import type { PgliteDatabase } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import type { ServerSchema } from './schema.js';

const here = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_FOLDER = resolve(here, '../../drizzle');

export async function runPostgresMigrations(db: NodePgDatabase<ServerSchema>): Promise<void> {
  await migrateNodePostgres(db, { migrationsFolder: MIGRATIONS_FOLDER });
}

export async function runPgliteMigrations(db: PgliteDatabase<ServerSchema>): Promise<void> {
  await migratePglite(db, { migrationsFolder: MIGRATIONS_FOLDER });
}
