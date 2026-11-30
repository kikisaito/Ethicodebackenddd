import pg from 'pg';

// numeric -> number (puntajes con dos decimales caben sin pérdida en double).
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
// int8 (count) -> number
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

export type Queryable = Pick<pg.PoolClient, 'query'>;

export class Db {
  readonly pool: pg.Pool;

  constructor(opts: { connectionString: string; ssl: boolean; max: number }) {
    this.pool = new pg.Pool({
      connectionString: opts.connectionString,
      ssl: opts.ssl ? { rejectUnauthorized: true } : undefined,
      max: opts.max,
      // Todas las consultas usan el esquema aislado.
      options: '-c search_path=ethicode',
    });
  }

  async query<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.pool.query<T>(text, params as any[]);
    return res.rows;
  }

  async one<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = []): Promise<T | undefined> {
    const rows = await this.query<T>(text, params);
    return rows[0];
  }

  /** Ejecuta fn dentro de una transacción READ COMMITTED; revierte ante cualquier error. */
  async tx<T>(fn: (c: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(new Tx(client));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async close() {
    await this.pool.end();
  }
}

export class Tx {
  constructor(private readonly client: pg.PoolClient) {}

  async query<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.client.query<T>(text, params as any[]);
    return res.rows;
  }

  async one<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = []): Promise<T | undefined> {
    const rows = await this.query<T>(text, params);
    return rows[0];
  }

  /** Punto de guardado para aislar una violación de unicidad sin abortar toda la transacción. */
  async savepoint<T>(fn: () => Promise<T>): Promise<T> {
    const name = `sp_${Math.random().toString(36).slice(2, 10)}`;
    await this.client.query(`SAVEPOINT ${name}`);
    try {
      const r = await fn();
      await this.client.query(`RELEASE SAVEPOINT ${name}`);
      return r;
    } catch (err) {
      await this.client.query(`ROLLBACK TO SAVEPOINT ${name}`);
      throw err;
    }
  }
}

export type DbLike = Db | Tx;

export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const e = err as { code?: string; constraint?: string };
  return e?.code === '23505' && (!constraint || e.constraint === constraint);
}
