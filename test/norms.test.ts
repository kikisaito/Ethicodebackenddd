import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { NORM_CATALOG, PROJECT_TYPES, TECHNICAL_ROLES, type Norm } from '../src/catalog/norms.js';
import normRoutes from '../src/modules/norms.js';
import { AppError } from '../src/errors.js';
import { Client, createUserDirect, setup, type Env } from './helpers.js';

let env: Env;
let anonymous: Client;
beforeAll(async () => { env = await setup(); anonymous = new Client(env.app); }, 60_000);
afterAll(async () => { await env?.close(); });

describe('catálogo público sin administrador ni normativas en BD', () => {
  it('incluye fichas válidas, UUID únicos, fuentes HTTPS y fechas fijas', () => {
    const schema = z.strictObject({
      id: z.uuid(), title: z.string().min(1), summary: z.string().min(1),
      officialUrl: z.url({ protocol: /^https$/ }), reviewedAt: z.iso.datetime(),
      status: z.enum(['active', 'archived']),
      scopes: z.array(z.strictObject({ technicalRole: z.enum(TECHNICAL_ROLES), projectType: z.enum(PROJECT_TYPES) })).min(1),
    });
    expect(NORM_CATALOG.length).toBeGreaterThan(0);
    expect(new Set(NORM_CATALOG.map((n) => n.id)).size).toBe(NORM_CATALOG.length);
    for (const norm of NORM_CATALOG) {
      expect(schema.safeParse(norm).success).toBe(true);
      expect(Date.parse(norm.reviewedAt)).toBeLessThanOrEqual(Date.now());
      expect(new Set(norm.scopes.map((s) => `${s.technicalRole}/${s.projectType}`)).size).toBe(norm.scopes.length);
    }
  });

  it('lista sin login, sin cuentas y sin consultar norm ni norm_scope', async () => {
    expect(Number((await env.db.one('SELECT count(*) AS c FROM norm')).c)).toBe(0);
    expect(Number((await env.db.one('SELECT count(*) AS c FROM app_user')).c)).toBe(0);
    const one = vi.spyOn(env.db, 'one');
    const query = vi.spyOn(env.db, 'query');
    try {
      const response = await anonymous.get('/norms');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ items: NORM_CATALOG, page: 1, pageSize: 20, total: NORM_CATALOG.length });
      expect((await anonymous.get(`/norms/${NORM_CATALOG[0]!.id}`)).statusCode).toBe(200);
      expect(one).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    } finally { one.mockRestore(); query.mockRestore(); }
  });

  it('devuelve detalle público e interpreta UUID con mayúsculas', async () => {
    const norm = NORM_CATALOG[0]!;
    const response = await anonymous.get(`/norms/${norm.id.toUpperCase()}`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(norm);
  });

  it('busca en título y resumen sin distinguir mayúsculas, con trim', async () => {
    for (const search of ['  lFpDpPp  ', 'DERECHOS ARCO']) {
      const response = await anonymous.get(`/norms?q=${encodeURIComponent(search)}`);
      expect(response.statusCode).toBe(200);
      expect(response.json().items.map((n: Norm) => n.id)).toEqual([NORM_CATALOG[0]!.id]);
    }
    expect((await anonymous.get('/norms?q=%25')).json().total).toBe(0);
  });

  it('combina búsqueda, rol y proyecto con AND', async () => {
    expect((await anonymous.get('/norms?q=WCAG&technicalRole=architecture&projectType=monolith')).json().total).toBe(1);
    expect((await anonymous.get('/norms?q=WCAG&technicalRole=backend&projectType=monolith')).json().total).toBe(0);
    expect((await anonymous.get('/norms?technicalRole=backend')).json().total).toBe(3);
    expect((await anonymous.get('/norms?projectType=cloud_microservices')).json().total).toBe(5);
  });

  it('pagina en orden determinista y calcula total antes del corte', async () => {
    const first = (await anonymous.get('/norms?pageSize=2')).json();
    const second = (await anonymous.get('/norms?page=2&pageSize=2')).json();
    expect(first).toEqual({ items: NORM_CATALOG.slice(0, 2), page: 1, pageSize: 2, total: 5 });
    expect(second).toEqual({ items: NORM_CATALOG.slice(2, 4), page: 2, pageSize: 2, total: 5 });
    expect((await anonymous.get('/norms?technicalRole=backend&pageSize=1&page=2')).json().total).toBe(3);
    expect((await anonymous.get('/norms?page=100')).json()).toMatchObject({ items: [], total: 5 });
    expect((await anonymous.get('/norms?pageSize=100')).statusCode).toBe(200);
  });

  it('sin resultados devuelve 200 y un UUID inexistente devuelve 404 uniforme', async () => {
    const empty = await anonymous.get('/norms?q=sin-coincidencias-xyz');
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ items: [], page: 1, pageSize: 20, total: 0 });
    const missing = await anonymous.get('/norms/00000000-0000-4000-8000-000000000000');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: 'NOT_FOUND', requestId: expect.any(String), details: [] });
  });

  it.each(['page=0', 'page=1.5', 'pageSize=0', 'pageSize=101', 'pageSize=no', 'technicalRole=frontend', 'projectType=mobile', 'q=', 'q=%00', 'other=x', `q=${'x'.repeat(201)}`])('mantiene validación 422: %s', async (query) => {
    const response = await anonymous.get(`/norms?${query}`);
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'VALIDATION_ERROR', requestId: expect.any(String), details: expect.any(Array) });
  });

  it('rechaza UUID mal formado', async () => {
    expect((await anonymous.get('/norms/no-uuid')).statusCode).toBe(422);
  });
});

it('pareja exacta de scopes, orden independiente de entrada y ficha archivada', async () => {
  const active: Norm = { ...NORM_CATALOG[0]!, scopes: [
    { technicalRole: 'backend', projectType: 'monolith' },
    { technicalRole: 'architecture', projectType: 'cloud_microservices' },
  ] };
  const archived: Norm = { ...NORM_CATALOG[1]!, status: 'archived' };
  const another: Norm = { ...NORM_CATALOG[2]!, scopes: [{ technicalRole: 'data_ai', projectType: 'monolith' }] };
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) return reply.status(err.status).send({ code: err.code });
    throw err;
  });
  await app.register(normRoutes, { catalog: [another, archived, active], prefix: '/api/v1' });
  try {
    const crossed = await app.inject('/api/v1/norms?technicalRole=backend&projectType=cloud_microservices');
    expect(crossed.json()).toMatchObject({ items: [], total: 0 });
    expect((await app.inject('/api/v1/norms?technicalRole=backend&projectType=monolith')).json().items).toEqual([active]);
    expect((await app.inject('/api/v1/norms')).json().items).toEqual([active, another]);
    expect((await app.inject(`/api/v1/norms/${archived.id}`)).statusCode).toBe(404);
  } finally { await app.close(); }
});

it('bloquea todas las escrituras, conserva datos antiguos y no amplía permisos', async () => {
  const password = 'norms-test-password-123';
  const clients: Record<string, Client> = { anonymous };
  for (const role of ['student', 'teacher', 'admin']) {
    await createUserDirect(env.db, { email: `${role}@norms.test`, name: role, role, password });
    clients[role] = await new Client(env.app).login(`${role}@norms.test`, password);
  }
  const legacy = await env.db.one("INSERT INTO norm (title, summary, official_url, reviewed_at, status) VALUES ('Legacy', 'Legacy summary', 'https://example.com', now(), 'active') RETURNING *");
  await env.db.query("INSERT INTO norm_scope (norm_id, technical_role, project_type) VALUES ($1, 'backend', 'monolith')", [legacy.id]);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const path of ['/admin/norms', `/admin/norms/${legacy.id}`]) {
      for (const [role, client] of Object.entries(clients)) {
        const response = await client.req(method, path, { title: 'Must not write' });
        expect(response.statusCode).toBe(role === 'anonymous' ? 401 : role === 'admin' ? 409 : 403);
        if (role === 'admin') expect(response.json()).toMatchObject({ code: 'NORM_CATALOG_READ_ONLY', requestId: expect.any(String), details: [] });
      }
    }
  }
  expect(await env.db.one('SELECT * FROM norm WHERE id = $1', [legacy.id])).toEqual(legacy);
  expect(Number((await env.db.one('SELECT count(*) AS c FROM norm_scope WHERE norm_id = $1', [legacy.id])).c)).toBe(1);
  expect((await anonymous.get(`/norms/${legacy.id}`)).statusCode).toBe(404);
  expect((await anonymous.get('/norms')).json().total).toBe(NORM_CATALOG.length);
  expect((await clients.admin!.post('/admin/norms', {}, { origin: 'https://untrusted.test' })).statusCode).toBe(403);
  expect((await clients.admin!.post('/admin/norms', {}, { 'x-csrf-token': 'invalid' })).statusCode).toBe(403);
});
