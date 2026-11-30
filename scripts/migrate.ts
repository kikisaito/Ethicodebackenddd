/**
 * Aplica las migraciones de db/migrations en orden, una sola vez cada una.
 * Debe ejecutarse con la cuenta de migración (con DDL), no con la de la aplicación.
 *   MIGRATION_DATABASE_URL=postgres://... npm run migrate
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import pg from 'pg';

export async function migrate(connectionString: string, log = console.log) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS ethicode_meta`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS ethicode_meta.migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    // Relativo a la raíz del proyecto: funciona con tsx (scripts/) y compilado (dist/scripts/).
    const dir = process.env.MIGRATIONS_DIR ?? resolve(process.cwd(), 'db', 'migrations');
    const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      const done = await client.query(`SELECT 1 FROM ethicode_meta.migration WHERE name = $1`, [f]);
      if (done.rowCount) continue;
      const sql = await readFile(join(dir, f), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(`INSERT INTO ethicode_meta.migration (name) VALUES ($1)`, [f]);
        await client.query('COMMIT');
        log(`applied ${f}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error('MIGRATION_DATABASE_URL o DATABASE_URL es obligatorio');
  await migrate(url);
}
