import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

// Minimal SQL client interface satisfied by node-postgres (production) and PGlite (local and tests).
export interface Sql {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(text: string): Promise<void>;
  tx<T>(fn: (q: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export async function connectPostgres(url: string): Promise<Sql> {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const wrap = (c: { query: (t: string, p?: unknown[]) => Promise<{ rows: unknown[] }> }): Sql => ({
    query: async <T>(t: string, p?: unknown[]) => (await c.query(t, p)) as { rows: T[] },
    exec: async (t) => { await c.query(t); },
    tx: () => { throw new Error('Nested transactions are not supported'); },
    close: async () => {},
  });
  return {
    ...wrap(pool),
    tx: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const r = await fn(wrap(client));
        await client.query('COMMIT');
        return r;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

export async function connectPglite(dataDir?: string): Promise<Sql> {
  const { PGlite } = await import('@electric-sql/pglite');
  if (dataDir) mkdirSync(resolve(dataDir), { recursive: true }); // PGlite creates only the last path segment
  const db = dataDir ? new PGlite(dataDir) : new PGlite();
  await db.waitReady;
  type Q = { query: (t: string, p?: unknown[]) => Promise<{ rows: unknown[] }>; exec: (t: string) => Promise<unknown> };
  const wrap = (c: Q): Sql => ({
    query: async <T>(t: string, p?: unknown[]) => (await c.query(t, p)) as { rows: T[] },
    exec: async (t) => { await c.exec(t); },
    tx: () => { throw new Error('Nested transactions are not supported'); },
    close: async () => {},
  });
  return {
    ...wrap(db as unknown as Q),
    tx: (fn) => db.transaction((t) => fn(wrap(t as unknown as Q))),
    close: () => db.close(),
  };
}

export async function migrate(sql: Sql): Promise<string[]> {
  const dir = resolve(import.meta.dirname, 'migrations');
  await sql.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const done = new Set((await sql.query<{ id: string }>('SELECT id FROM schema_migrations')).rows.map((r) => r.id));
  const applied: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    await sql.tx(async (q) => {
      await q.exec(readFileSync(resolve(dir, f), 'utf8'));
      await q.query('INSERT INTO schema_migrations (id) VALUES ($1)', [f]);
    });
    applied.push(f);
  }
  return applied;
}

export async function connect(opts: { databaseUrl?: string; pgliteDir?: string }): Promise<Sql> {
  const sql = opts.databaseUrl ? await connectPostgres(opts.databaseUrl) : await connectPglite(opts.pgliteDir || undefined);
  await migrate(sql);
  return sql;
}
