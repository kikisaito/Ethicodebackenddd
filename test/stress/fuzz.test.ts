import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '../helpers.js';
import { makeUser, makeWorld, setupReal, SRC, type RealEnv } from './realdb.js';
import { fill, ROUTES } from './routes.js';

/**
 * Entradas inesperadas en las 67 operaciones: el servidor nunca debe responder 5xx
 * y todo error debe tener el formato uniforme { code, message, requestId, details }.
 */
let env: RealEnv;
let admin: Client;
let teacher: Client;
let student: Client;
let anon: Client;
let ids: Record<string, string>;

const LONG = 'x'.repeat(200_000);
const LONE_SURROGATE = String.fromCharCode(0xd800);
const GARBAGE: unknown[] = [
  null,
  [],
  'texto',
  123,
  true,
  {},
  { a: { b: { c: { d: { e: { f: [1, [2, [3, [4]]]] } } } } } },
  JSON.parse('{"__proto__":{"role":"admin","isAdmin":true}}'),
  { constructor: { prototype: { polluted: true } } },
  { name: LONG, title: LONG, email: LONG, password: LONG, body: LONG, description: LONG, reason: LONG, code: LONG, token: LONG },
  { name: 'a\u0000b', title: 'a\u0000b', description: 'x\u0000', reason: 'r\u0000', body: '\u0000', email: 'a\u0000@b.c', code: '\u0000', token: '\u0000'.repeat(20) },
  { name: "' OR 1=1 --", email: "x'@x.com", title: "'); DROP TABLE ethicode.app_user; --", q: '%_\\', code: "' OR ''='" },
  { revision: -1, score: 1e308, position: 2 ** 53, passingScore: -0, maxAttempts: 0, page: -5 },
  { revision: '1', score: '50', position: '1', status: 'unknown', role: 'superadmin', type: 'zzz' },
  { answers: [{ questionId: '../../etc/passwd', optionId: null }], revision: 0 },
  { answers: Array.from({ length: 5000 }, () => ({ questionId: 'q1', optionId: 'a' })), revision: 0 },
  { studentId: 'not-a-uuid', email: 'no-es-correo', documentId: 123, moduleId: [], contentVersionId: {} },
  { status: null, opensAt: 'mañana', dueAt: '2026-13-45T99:99:99Z', reviewedAt: 'ayer' },
  { technicalRoles: ['backend', 'backend', 'backend'], projectTypes: [], officialUrl: 'javascript:alert(1)' },
  { sources: [{ label: 'x', url: 'http://inseguro.example' }], questions: 'no', answerKeys: null },
  { emoji: '🙂'.repeat(1000), name: LONE_SURROGATE, title: '￿﻿' },
];
const BAD_IDS = ['not-a-uuid', "' OR 1=1 --", '..%2F..%2Fetc%2Fpasswd', '00000000-0000-0000-0000-000000000000', 'a'.repeat(2000), '%00', '9'.repeat(40)];
const BAD_QUERIES = [
  'page=-1',
  'page=0',
  'page=abc',
  'pageSize=1000',
  'pageSize=0',
  'page=99999999999999999999',
  'status=hackeado',
  'q=%25%27%20OR%201%3D1--',
  'q=' + 'z'.repeat(5000),
  'q=%00',
  'unknown=1',
  'status=active&status=archived',
  'technicalRole[]=backend',
  'studentId=not-uuid',
  'includeRevoked=yes',
];
const NOBODY = (m: string) => m === 'GET' || m === 'DELETE';

function expectSafe(res: { statusCode: number; body: string; headers: any }, label: string) {
  label = label.slice(0, 200);
  if (res.statusCode >= 500) throw new Error(`${label} → ${res.statusCode} ${res.body.slice(0, 300)}`);
  if (res.statusCode >= 400) {
    if (!res.body.startsWith('{')) throw new Error(`${label} → ${res.statusCode} cuerpo no JSON`);
    const j = JSON.parse(res.body);
    expect(j, label).toMatchObject({ code: expect.any(String), message: expect.any(String), requestId: expect.any(String), details: expect.any(Array) });
    expect(res.body, label).not.toMatch(/password_hash|token_hash|invite_hash|stack|at .*\.ts:\d+/);
  }
}

beforeAll(async () => {
  env = await setupReal();
  admin = await makeUser(env, 'admin');
  const w = await makeWorld(env, 1);
  teacher = w.teacher;
  student = w.students[0]!;
  anon = new Client(env.app);
  const at = (await student.post(`/assignments/${w.assignmentId}/attempts`)).json();
  const badge = (await teacher.post(`/classes/${w.classId}/badges`, { name: 'B', description: 'D', iconKey: 'star' })).json();
  const award = (await teacher.post(`/badges/${badge.id}/awards`, { studentId: student.user.id, reason: 'r' })).json();
  const norm = (
    await admin.post('/admin/norms', {
      title: 'N', summary: 'S', officialUrl: SRC.url, reviewedAt: '2026-11-01T00:00:00Z', technicalRoles: ['backend'], projectTypes: ['monolith'],
    })
  ).json();
  const pr = (await student.post('/me/privacy-requests', { type: 'access', description: 'd' })).json();
  ids = {
    classId: w.classId,
    moduleId: w.moduleId,
    contentId: w.contentId,
    assignmentId: w.assignmentId,
    attemptId: at.id,
    studentId: student.user.id,
    badgeId: badge.id,
    awardId: award.id,
    normId: norm.id,
    userId: student.user.id,
    requestId: pr.id,
  };
}, 180_000);

afterAll(async () => {
  await env?.close();
});

describe('fuzz de cuerpos en las operaciones con cuerpo', () => {
  // logout se excluye: cerraría la sesión de quien está probando.
  for (const r of ROUTES.filter((x) => !NOBODY(x.method) && x.path !== '/auth/logout')) {
    it(`${r.method} ${r.path}`, async () => {
      // Las cuatro identidades, para llegar a la lógica profunda de cada rol.
      for (const who of [admin, teacher, student, anon]) {
        for (const body of GARBAGE) {
          const res = await who.req(r.method, fill(r.path, ids), body);
          expectSafe(res, `${r.method} ${r.path} ${JSON.stringify(body)?.slice(0, 80)}`);
        }
      }
    }, 120_000);
  }
});

describe('fuzz de parámetros de ruta y de consulta', () => {
  for (const r of ROUTES.filter((x) => x.path.includes('{'))) {
    it(`ids inválidos en ${r.method} ${r.path}`, async () => {
      for (const bad of BAD_IDS) {
        const path = r.path.replace(/\{\w+\}/g, encodeURIComponent(bad));
        const res = await admin.req(r.method, path, NOBODY(r.method) ? undefined : {});
        expectSafe(res, `${r.method} ${path.slice(0, 120)}`);
        expect([400, 403, 404, 414, 422]).toContain(res.statusCode);
      }
    });
  }
  for (const r of ROUTES.filter((x) => x.method === 'GET')) {
    it(`consultas extrañas en GET ${r.path}`, async () => {
      for (const who of [admin, teacher, student, anon]) {
        for (const q of BAD_QUERIES) {
          const res = await who.get(`${fill(r.path, ids)}?${q}`);
          expectSafe(res, `GET ${r.path}?${q}`);
        }
      }
    });
  }
});

describe('valores hostiles en campos válidos (llegan a PostgreSQL)', () => {
  const NASTY = ['a\u0000b', LONE_SURROGATE, "'; DROP TABLE ethicode.app_user; --", '%_\\', '🙂'.repeat(50), ' \t\n ', 'ñandú ÁÉÍÓÚ'];
  it('texto libre con bytes nulos, surrogates, SQL y unicode nunca causa 5xx', async () => {
    let i = 0;
    for (const v of NASTY) {
      i++;
      const cases: [Client, string, string, unknown][] = [
        [student, 'PATCH', '/me', { name: v }],
        [student, 'POST', '/me/privacy-requests', { type: 'access', description: v }],
        [teacher, 'POST', '/classes', { name: v, description: v }],
        [teacher, 'PATCH', `/classes/${ids.classId}`, { description: v }],
        [teacher, 'POST', `/classes/${ids.classId}/modules`, { title: v, description: v, position: 50 + i }],
        [teacher, 'POST', `/classes/${ids.classId}/badges`, { name: v, description: v, iconKey: 'book' }],
        [teacher, 'POST', '/contents', { type: 'lesson', title: `${v}-${i}`, body: v, sources: [{ label: v, url: 'https://example.org/x' + i }] }],
        [student, 'POST', '/classes/join', { code: v.padEnd(8, 'x') }],
        [anon, 'POST', '/auth/register', { name: v, email: `n${i}@y.mx`, password: v.padEnd(12, 'x'), acceptedDocumentIds: [], ageDeclaration: true }],
        [anon, 'POST', '/auth/login', { email: 'x@y.mx', password: v }],
        [anon, 'POST', '/auth/verify-email', { token: v.padEnd(20, 'x') }],
        [admin, 'POST', '/admin/legal-documents', { type: 'terms', version: `${v}-${i}`, title: v, body: v }],
        [admin, 'PATCH', `/admin/privacy-requests/${ids.requestId}`, { response: v }],
      ];
      for (const [who, m, p, b] of cases) {
        const res = await who.req(m, p, b);
        expectSafe(res, `${m} ${p} ${JSON.stringify(v)}`);
      }
      for (const p of ['/admin/users', '/contents', '/norms', `/classes/${ids.classId}/members`]) {
        // Un surrogate suelto no se puede codificar: se envían bytes UTF-8 inválidos en crudo.
        const q = v === LONE_SURROGATE ? '%ED%A0%80%FF' : encodeURIComponent(v);
        const res = await admin.get(`${p}?q=${q}`);
        expectSafe(res, `GET ${p}?q=${JSON.stringify(v)}`);
      }
    }
  });
});

describe('transporte y formato', () => {
  it('cuerpo mayor a 1 MiB → 413', async () => {
    const res = await student.req('PATCH', '/me', JSON.stringify({ name: 'x'.repeat(1_100_000) }), { 'content-type': 'application/json' });
    expect(res.statusCode).toBe(413);
    expectSafe(res, '413');
  });
  it('JSON truncado, vacío, con BOM o doble → 400/422', async () => {
    for (const raw of ['{"name":', '', '﻿{}', 'null null', '{"a":1}}']) {
      const res = await student.req('PATCH', '/me', raw, { 'content-type': 'application/json' });
      expectSafe(res, `raw ${JSON.stringify(raw)}`);
      expect([400, 422]).toContain(res.statusCode);
    }
  });
  it('tipo de contenido no soportado → 415', async () => {
    const res = await student.req('PATCH', '/me', 'name=x', { 'content-type': 'application/x-www-form-urlencoded' });
    expect(res.statusCode).toBe(415);
    expectSafe(res, '415');
  });
  it('métodos y rutas inexistentes → 404 uniforme', async () => {
    for (const [m, p] of [['GET', '/nada'], ['DELETE', '/me'], ['PUT', '/classes'], ['GET', '/../../etc/passwd']] as const) {
      const res = await admin.req(m, p, NOBODY(m) ? undefined : {});
      expectSafe(res, `${m} ${p}`);
      expect(res.statusCode).toBe(404);
    }
  });
  it('cabeceras de seguridad y sin CORS', async () => {
    const res = await anon.get('/norms', { origin: 'https://evil.example' });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-request-id']).toBeTruthy();
  });
  it('cookie de sesión falsificada, vacía o enorme → 401', async () => {
    for (const cookie of ['__Host-ethicode_session=forjada', '__Host-ethicode_session=', `__Host-ethicode_session=${'A'.repeat(5000)}`]) {
      const res = await env.app.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
      expect(res.statusCode).toBe(401);
    }
  });
});

describe('matriz de permisos en las 67 operaciones', () => {
  it('anónimo: toda ruta no pública → 401', async () => {
    for (const r of ROUTES.filter((x) => x.access !== 'public')) {
      const res = await anon.req(r.method, fill(r.path, ids), NOBODY(r.method) ? undefined : {});
      expect(res.statusCode, `${r.method} ${r.path}`).toBe(401);
    }
  });
  it('estudiante en rutas de profesor o admin → 403/404, nunca 2xx', async () => {
    for (const r of ROUTES.filter((x) => x.access === 'teacher' || x.access === 'admin')) {
      const res = await student.req(r.method, fill(r.path, ids), NOBODY(r.method) ? undefined : {});
      expect([403, 404], `${r.method} ${r.path}`).toContain(res.statusCode);
    }
  });
  it('profesor en rutas de admin → 403', async () => {
    for (const r of ROUTES.filter((x) => x.access === 'admin')) {
      const res = await teacher.req(r.method, fill(r.path, ids), NOBODY(r.method) ? undefined : {});
      expect(res.statusCode, `${r.method} ${r.path}`).toBe(403);
    }
  });
  it('profesor ajeno no accede a recursos de otra clase', async () => {
    const stranger = await makeUser(env, 'teacher');
    for (const r of ROUTES.filter((x) => /classId|assignmentId|attemptId|badgeId|awardId|contentId/.test(x.path) && x.access !== 'student')) {
      const res = await stranger.req(r.method, fill(r.path, ids), NOBODY(r.method) ? undefined : {});
      expect([403, 404, 422], `${r.method} ${r.path} → ${res.statusCode}`).toContain(res.statusCode);
    }
  });
  it('toda mutación autenticada sin CSRF → 403 y toda mutación sin Origin → 403', async () => {
    for (const r of ROUTES.filter((x) => x.method !== 'GET' && x.access !== 'public')) {
      const noCsrf = await teacher.req(r.method, fill(r.path, ids), r.method === 'DELETE' ? undefined : {}, { 'x-csrf-token': '' });
      expect(noCsrf.statusCode, `${r.method} ${r.path} sin CSRF`).toBe(403);
    }
    for (const r of ROUTES.filter((x) => x.method !== 'GET')) {
      const res = await env.app.inject({ method: r.method, url: `/api/v1${fill(r.path, ids)}`, payload: r.method === 'DELETE' ? undefined : {} });
      expect(res.statusCode, `${r.method} ${r.path} sin Origin`).toBe(403);
    }
  });
});

describe('límite general de solicitudes', () => {
  it('ráfaga > 120/min → 429 con Retry-After (límite real, sin escalar)', async () => {
    const { setup } = await import('../helpers.js');
    const small = await setup();
    try {
      const c = new Client(small.app);
      const res = await Promise.all(Array.from({ length: 150 }, () => c.get('/norms')));
      const limited = res.filter((r) => r.statusCode === 429);
      expect(limited).toHaveLength(30);
      expect(Number(limited[0]!.headers['retry-after'])).toBeGreaterThan(0);
      expectSafe(limited[0]!, '429');
    } finally {
      await small.close();
    }
  });
});

describe('respuestas nunca filtran secretos', () => {
  it('ninguna respuesta GET del alumno contiene hashes ni claves de respuesta', async () => {
    for (const r of ROUTES.filter((x) => x.method === 'GET' && !x.path.endsWith('/pdf'))) {
      const res = await student.get(fill(r.path, ids));
      expect(res.body, r.path).not.toMatch(/password_hash|token_hash|csrf_hash|invite_hash|answerKeys|answer_keys|correctOptionId/);
    }
  });
});
