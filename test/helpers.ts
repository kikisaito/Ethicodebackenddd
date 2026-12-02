import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { MemoryMailer } from '../src/lib/mailer.js';
import { hashPassword } from '../src/lib/password.js';

export const ORIGIN = 'https://ethicode.test';

/**
 * Levanta PostgreSQL embebido (PGlite) y la app completa. Si TEST_DATABASE_URL está
 * definido, usa ese servidor real (con el esquema ya migrado y vacío) en su lugar.
 */
export async function setup(envOverrides: Record<string, string> = {}) {
  let pglite: PGlite | undefined;
  let server: PGLiteSocketServer | undefined;
  let url = process.env.TEST_DATABASE_URL;
  if (!url) {
    pglite = await PGlite.create();
    await pglite.exec(await readFile(join(import.meta.dirname, '..', 'db', 'migrations', '001_schema.sql'), 'utf8'));
    // PGlite comparte una única sesión y no aplica el parámetro de arranque `options`.
    await pglite.exec('SET search_path TO ethicode');
    server = new PGLiteSocketServer({ db: pglite, port: 0, host: '127.0.0.1' });
    await server.start();
    const addr = (server as any).server?.address?.() ?? { port: (server as any).port };
    url = `postgres://postgres:postgres@127.0.0.1:${addr.port}/postgres`;
  }
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: url,
    APP_ORIGIN: ORIGIN,
    TOKEN_SECRET: 'test-secret-test-secret-test-secret-123',
    LOG_LEVEL: process.env.TEST_LOG ?? 'silent',
    ...envOverrides,
  } as any);
  const db = new Db({ connectionString: url, ssl: false, max: pglite ? 1 : 5 });
  const mailer = new MemoryMailer();
  const app = await buildApp({ config, db, mailer });
  await app.ready();
  return {
    app,
    db,
    mailer,
    async close() {
      await app.close();
      await db.close();
      await server?.stop();
      await pglite?.close();
    },
  };
}

export type Env = Awaited<ReturnType<typeof setup>>;

/** Cliente HTTP con cookie de sesión y token CSRF. */
export class Client {
  cookie?: string;
  csrf?: string;
  user?: any;

  constructor(private readonly app: FastifyInstance) {}

  async req(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
    const h: Record<string, string> = { ...headers };
    if (method !== 'GET') h.origin ??= ORIGIN;
    if (this.cookie) h.cookie = this.cookie;
    if (this.csrf && method !== 'GET') h['x-csrf-token'] ??= this.csrf;
    const res = await this.app.inject({
      method: method as any,
      url: `/api/v1${url}`,
      headers: h,
      ...(body !== undefined ? { payload: body as any } : {}),
    });
    const set = res.cookies.find((c) => c.name === '__Host-ethicode_session');
    if (set) this.cookie = set.value ? `${set.name}=${set.value}` : undefined;
    return res;
  }
  get = (url: string, h?: Record<string, string>) => this.req('GET', url, undefined, h);
  post = (url: string, b?: unknown, h?: Record<string, string>) => this.req('POST', url, b ?? {}, h);
  put = (url: string, b?: unknown, h?: Record<string, string>) => this.req('PUT', url, b ?? {}, h);
  patch = (url: string, b?: unknown, h?: Record<string, string>) => this.req('PATCH', url, b ?? {}, h);
  del = (url: string, h?: Record<string, string>) => this.req('DELETE', url, undefined, h);

  async login(email: string, password: string) {
    const res = await this.post('/auth/login', { email, password });
    if (res.statusCode !== 200) throw new Error(`login failed ${res.statusCode} ${res.body}`);
    this.csrf = res.json().csrfToken;
    this.user = res.json().user;
    return this;
  }
}

export async function createUserDirect(db: Db, opts: { email: string; name: string; role: string; password: string }) {
  const row = await db.one(
    `INSERT INTO app_user (name, email, role, password_hash, email_verified_at) VALUES ($1,$2,$3,$4, now()) RETURNING id`,
    [opts.name, opts.email, opts.role, await hashPassword(opts.password)],
  );
  await db.query(`INSERT INTO user_preference (user_id) VALUES ($1)`, [row.id]);
  return row.id as string;
}

export function tokenFrom(mailer: MemoryMailer, to: string): string {
  const msg = [...mailer.outbox].reverse().find((m) => m.to === to);
  if (!msg) throw new Error(`no mail to ${to}`);
  return decodeURIComponent(msg.text.match(/#token=([^\s]+)/)![1]!);
}
