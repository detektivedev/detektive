import { drizzle as drizzleNodePostgres, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import { serverSchema, type ServerSchema } from './schema.js';

export type ServerDatabase = PgDatabase<PgQueryResultHKT, ServerSchema>;

export interface PostgresConnection {
  db: NodePgDatabase<ServerSchema>;
  pool: Pool;
  close: () => Promise<void>;
}

export function createPostgresDb(connectionString: string): PostgresConnection {
  const pool = new Pool({ connectionString });
  const db = drizzleNodePostgres(pool, { schema: serverSchema });
  return {
    db,
    pool,
    close: async () => {
      await pool.end();
    },
  };
}
