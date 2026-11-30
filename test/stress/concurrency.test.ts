import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Client, tokenFrom } from '../helpers.js';
import { makeUser, makeWorld, PW, POLICY, quizBody, setupReal, statusCounts, type RealEnv } from './realdb.js';

/** Condiciones de carrera reales contra PostgreSQL 16 con un pool de 20 conexiones. */
let env: RealEnv;
const N = 25;

beforeAll(async () => {
  env = await setupReal();
}, 180_000);
afterAll(async () => {
  await env?.close();
});

const all = <T>(n: number, fn: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));

describe('carreras en intentos', () => {
  it(`${N} inicios simultáneos del mismo alumno → exactamente 1 intento abierto`, async () => {
    const w = await makeWorld(env, 1);
    const res = await all(N, () => w.students[0]!.post(`/assignments/${w.assignmentId}/attempts`));
    const c = statusCounts(res);
    expect(c[201]).toBe(1);
    expect(c[409]).toBe(N - 1);
    expect(c[500]).toBeUndefined();
    const rows = await env.db.query(`SELECT count(*) AS n FROM ethicode.attempt WHERE assignment_id = $1`, [w.assignmentId]);
    expect(rows[0].n).toBe(1);
    // Comprobación de que hubo concurrencia real: el pool abrió varias conexiones.
    expect(env.db.pool.totalCount).toBeGreaterThan(1);
  });

  it('maxAttempts nunca se excede bajo presión (enviar y reiniciar en paralelo)', async () => {
    const w = await makeWorld(env, 1, { ...POLICY, maxAttempts: 2 });
    const s = w.students[0]!;
    const answers = ['q1', 'q2', 'q3'].map((q) => ({ questionId: q, optionId: 'b' }));
    for (let round = 0; round < 4; round++) {
      const starts = await all(10, () => s.post(`/assignments/${w.assignmentId}/attempts`));
      const ok = starts.find((r) => r.statusCode === 201);
      if (!ok) break;
      await s.put(`/attempts/${ok.json().id}/answers`, { revision: 0, answers });
      await s.post(`/attempts/${ok.json().id}/submit`, { revision: 1 });
    }
    const rows = await env.db.query(`SELECT count(*) AS n FROM ethicode.attempt WHERE assignment_id = $1`, [w.assignmentId]);
    expect(rows[0].n).toBe(2);
  });

  it(`${N} guardados con la misma revision → solo 1 gana, el resto 409`, async () => {
    const w = await makeWorld(env, 1);
    const s = w.students[0]!;
    const at = (await s.post(`/assignments/${w.assignmentId}/attempts`)).json();
    const res = await all(N, (i) => s.put(`/attempts/${at.id}/answers`, { revision: 0, answers: [{ questionId: 'q1', optionId: i % 2 ? 'a' : 'b' }] }));
    const c = statusCounts(res);
    expect(c[200]).toBe(1);
    expect(c[409]).toBe(N - 1);
    const row = await env.db.one(`SELECT revision FROM ethicode.attempt WHERE id = $1`, [at.id]);
    expect(row.revision).toBe(1);
  });

  it('envíos simultáneos con la misma Idempotency-Key → un solo resultado, misma respuesta', async () => {
    const w = await makeWorld(env, 1);
    const s = w.students[0]!;
    const at = (await s.post(`/assignments/${w.assignmentId}/attempts`)).json();
    await s.put(`/attempts/${at.id}/answers`, { revision: 0, answers: ['q1', 'q2', 'q3'].map((q) => ({ questionId: q, optionId: 'a' })) });
    const key = randomUUID();
    const res = await all(N, () => s.post(`/attempts/${at.id}/submit`, { revision: 1 }, { 'idempotency-key': key }));
    const c = statusCounts(res);
    expect(c[500]).toBeUndefined();
    const ok = res.filter((r) => r.statusCode === 200);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    // Todas las respuestas exitosas son idénticas (la original o su repetición).
    expect(new Set(ok.map((r) => r.json().gradedAt)).size).toBe(1);
    const revs = await env.db.query(`SELECT count(*) AS n FROM ethicode.grade_revision WHERE attempt_id = $1`, [at.id]);
    expect(revs[0].n).toBe(1);
  });

  it('envíos simultáneos sin clave → 1 envío, nunca doble calificación', async () => {
    const w = await makeWorld(env, 1);
    const s = w.students[0]!;
    const at = (await s.post(`/assignments/${w.assignmentId}/attempts`)).json();
    await s.put(`/attempts/${at.id}/answers`, { revision: 0, answers: ['q1', 'q2', 'q3'].map((q) => ({ questionId: q, optionId: 'a' })) });
    const res = await all(N, () => s.post(`/attempts/${at.id}/submit`, { revision: 1 }));
    expect(statusCounts(res)[200]).toBe(1);
    const revs = await env.db.query(`SELECT count(*) AS n FROM ethicode.grade_revision WHERE attempt_id = $1`, [at.id]);
    expect(revs[0].n).toBe(1);
  });

  it('dos profesores calificando a la vez con la misma revision → 1 gana', async () => {
    const w = await makeWorld(env, 1, { ...POLICY, gradingMode: 'manual' });
    const s = w.students[0]!;
    const at = (await s.post(`/assignments/${w.assignmentId}/attempts`)).json();
    await s.put(`/attempts/${at.id}/answers`, { revision: 0, answers: ['q1', 'q2', 'q3'].map((q) => ({ questionId: q, optionId: 'a' })) });
    await s.post(`/attempts/${at.id}/submit`, { revision: 1 });
    const admin = await makeUser(env, 'admin');
    const res = await all(10, (i) => (i % 2 ? admin : w.teacher).put(`/attempts/${at.id}/grade`, { revision: 2, score: 50 + i, comment: `c${i}` }));
    expect(statusCounts(res)[200]).toBe(1);
    const revs = await env.db.query(`SELECT count(*) AS n FROM ethicode.grade_revision WHERE attempt_id = $1`, [at.id]);
    expect(revs[0].n).toBe(1);
  });

  it('solicitudes de revisión simultáneas → una sola abierta', async () => {
    const w = await makeWorld(env, 1);
    const s = w.students[0]!;
    const at = (await s.post(`/assignments/${w.assignmentId}/attempts`)).json();
    await s.put(`/attempts/${at.id}/answers`, { revision: 0, answers: ['q1', 'q2', 'q3'].map((q) => ({ questionId: q, optionId: 'a' })) });
    await s.post(`/attempts/${at.id}/submit`, { revision: 1 });
    const res = await all(N, () => s.post(`/attempts/${at.id}/review-request`, { reason: 'Por favor' }));
    const c = statusCounts(res);
    expect(c[201]).toBe(1);
    expect(c[409]).toBe(N - 1);
  });
});

describe('carreras en clases, contenido e insignias', () => {
  it(`${N} uniones simultáneas con el mismo código → 1 inscripción`, async () => {
    const w = await makeWorld(env, 0);
    const s = await makeUser(env, 'student');
    const res = await all(N, () => s.post('/classes/join', { code: w.code }));
    const c = statusCounts(res);
    expect(c[201]).toBe(1);
    expect(c[200]).toBe(N - 1);
    const rows = await env.db.query(`SELECT count(*) AS n FROM ethicode.enrollment WHERE class_id = $1`, [w.classId]);
    expect(rows[0].n).toBe(1);
  });

  it('muchos alumnos distintos uniéndose a la vez → todos inscritos', async () => {
    const w = await makeWorld(env, 0);
    const studs = await all(N, () => makeUser(env, 'student'));
    const res = await Promise.all(studs.map((s) => s.post('/classes/join', { code: w.code })));
    expect(statusCounts(res)[201]).toBe(N);
  });

  it('rotar el código mientras alumnos se unen → nunca 500', async () => {
    const w = await makeWorld(env, 0);
    const studs = await all(10, () => makeUser(env, 'student'));
    const res = await Promise.all([
      ...studs.map((s) => s.post('/classes/join', { code: w.code })),
      ...Array.from({ length: 5 }, () => w.teacher.post(`/classes/${w.classId}/invitation`)),
    ]);
    expect(statusCounts(res)[500]).toBeUndefined();
  });

  it(`${N} contenidos con el mismo título normalizado → 1 creado`, async () => {
    const t = await makeUser(env, 'teacher');
    const res = await all(N, (i) => t.post('/contents', quizBody(i % 2 ? 'Título Repetido' : '  título   REPETIDO ')));
    const c = statusCounts(res);
    expect(c[201]).toBe(1);
    expect(c[409]).toBe(N - 1);
  });

  it(`${N} versiones simultáneas → secuencia 1..${N + 1} sin huecos ni duplicados`, async () => {
    const t = await makeUser(env, 'teacher');
    const c = (await t.post('/contents', quizBody('Versionado concurrente'))).json();
    const body = { ...quizBody('Versionado concurrente'), type: undefined };
    const res = await all(N, () => t.post(`/contents/${c.id}/versions`, body));
    expect(statusCounts(res)[201]).toBe(N);
    const rows = await env.db.query(`SELECT version FROM ethicode.content_version WHERE content_id = $1 ORDER BY version`, [c.id]);
    expect(rows.map((r) => r.version)).toEqual(Array.from({ length: N + 1 }, (_, i) => i + 1));
  });

  it('módulos simultáneos en la misma posición → 1 creado', async () => {
    const w = await makeWorld(env, 0);
    const res = await all(N, () => w.teacher.post(`/classes/${w.classId}/modules`, { title: 'X', position: 2 }));
    const c = statusCounts(res);
    expect(c[201]).toBe(1);
    expect(c[409]).toBe(N - 1);
  });

  it('otorgar la misma insignia en paralelo → 1 premio activo', async () => {
    const w = await makeWorld(env, 1);
    const b = (await w.teacher.post(`/classes/${w.classId}/badges`, { name: 'B', description: 'D', iconKey: 'star' })).json();
    const res = await all(N, () => w.teacher.post(`/badges/${b.id}/awards`, { studentId: w.students[0]!.user.id, reason: 'r' }));
    const c = statusCounts(res);
    expect(c[201]).toBe(1);
    expect(c[409]).toBe(N - 1);
  });

  it('retirar inscripción mientras el alumno inicia intentos → nunca 500 ni intento tras retiro', async () => {
    const w = await makeWorld(env, 1);
    const s = w.students[0]!;
    const res = await Promise.all([
      ...Array.from({ length: 10 }, () => s.post(`/assignments/${w.assignmentId}/attempts`)),
      w.teacher.del(`/classes/${w.classId}/members/${s.user.id}`),
    ]);
    expect(statusCounts(res)[500]).toBeUndefined();
    expect((await s.post(`/assignments/${w.assignmentId}/attempts`)).statusCode).toBe(404);
  });

  it('cambiar política mientras alumnos inician → o congelada (409) o aplicada antes; nunca inconsistente', async () => {
    const w = await makeWorld(env, 5);
    const res = await Promise.all([
      ...w.students.map((s) => s.post(`/assignments/${w.assignmentId}/attempts`)),
      w.teacher.patch(`/assignments/${w.assignmentId}`, { policy: { ...POLICY, passingScore: 10 } }),
    ]);
    expect(statusCounts(res)[500]).toBeUndefined();
  });
});

describe('carreras en cuentas', () => {
  it('el mismo token de verificación usado en paralelo → 1 éxito', async () => {
    const email = `verif-${Date.now()}@stress.test`;
    const docs = (await new Client(env.app).get('/legal-documents')).json().items;
    await new Client(env.app).post('/auth/register', { name: 'V', email, password: PW, acceptedDocumentIds: docs.map((d: any) => d.id), ageDeclaration: true });
    const token = tokenFrom(env.mailer, email);
    const res = await all(N, () => new Client(env.app).post('/auth/verify-email', { token }));
    const c = statusCounts(res);
    expect(c[200]).toBe(1);
    expect(c[422]).toBe(N - 1);
  });

  it('registros simultáneos con el mismo correo → 1 cuenta, siempre 202', async () => {
    const email = `dup-${Date.now()}@stress.test`;
    const res = await all(N, () => new Client(env.app).post('/auth/register', { name: 'D', email, password: PW, acceptedDocumentIds: [], ageDeclaration: true }));
    expect(statusCounts(res)).toEqual({ 202: N });
    const rows = await env.db.query(`SELECT count(*) AS n FROM ethicode.app_user WHERE email = $1`, [email]);
    expect(rows[0].n).toBe(1);
  });

  it('dos admins degradándose mutuamente a la vez → siempre queda ≥1 admin activo', async () => {
    // Deja exactamente dos admins activos.
    await env.db.query(`UPDATE ethicode.app_user SET role = 'teacher' WHERE role = 'admin'`);
    const a1 = await makeUser(env, 'admin');
    const a2 = await makeUser(env, 'admin');
    const res = await Promise.all([
      a1.patch(`/admin/users/${a2.user.id}`, { status: 'suspended' }),
      a2.patch(`/admin/users/${a1.user.id}`, { status: 'suspended' }),
    ]);
    expect(statusCounts(res)[500]).toBeUndefined();
    const rows = await env.db.query(`SELECT count(*) AS n FROM ethicode.app_user WHERE role = 'admin' AND status = 'active'`);
    expect(rows[0].n).toBeGreaterThanOrEqual(1);
  });

  it('publicar versiones legales en paralelo → exactamente 1 vigente por tipo', async () => {
    const admin = await makeUser(env, 'admin');
    const res = await all(10, (i) => admin.post('/admin/legal-documents', { type: 'terms', version: `c-${i}`, title: 'T', body: 'B' }));
    expect(statusCounts(res)[500]).toBeUndefined();
    const rows = await env.db.query(`SELECT count(*) AS n FROM ethicode.legal_document WHERE type = 'terms' AND is_current`);
    expect(rows[0].n).toBe(1);
  });

  it('logins simultáneos de la misma cuenta → sesiones independientes válidas', async () => {
    const u = await makeUser(env, 'student');
    const res = await all(N, () => new Client(env.app).post('/auth/login', { email: u.user.email, password: PW }));
    expect(statusCounts(res)).toEqual({ 200: N });
  });
});
