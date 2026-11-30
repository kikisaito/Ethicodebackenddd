import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Client } from '../helpers.js';
import { makeUser, makeWorld, POLICY, PW, quizBody, setupReal, type RealEnv } from './realdb.js';

/** Escenarios de negocio no esperados: estados que cambian “bajo los pies” del usuario. */
let env: RealEnv;
const ALL_A = ['q1', 'q2', 'q3'].map((q) => ({ questionId: q, optionId: 'a' }));

beforeAll(async () => {
  env = await setupReal();
}, 180_000);
afterAll(async () => {
  await env?.close();
});

describe('sesiones que dejan de ser válidas', () => {
  it('cuenta suspendida a mitad de sesión → 401 inmediato', async () => {
    const admin = await makeUser(env, 'admin');
    const s = await makeUser(env, 'student');
    expect((await s.get('/me')).statusCode).toBe(200);
    await admin.patch(`/admin/users/${s.user.id}`, { status: 'suspended' });
    expect((await s.get('/me')).statusCode).toBe(401);
    const relog = await new Client(env.app).post('/auth/login', { email: s.user.email, password: PW });
    expect(relog.statusCode).toBe(403);
  });

  it('sesión vencida → 401', async () => {
    const s = await makeUser(env, 'student');
    await env.db.query(`UPDATE ethicode.session SET expires_at = now() - interval '1 second' WHERE user_id = $1`, [s.user.id]);
    expect((await s.get('/me')).statusCode).toBe(401);
  });

  it('cookie reutilizada tras logout → 401', async () => {
    const s = await makeUser(env, 'student');
    const cookie = s.cookie!;
    expect((await s.post('/auth/logout')).statusCode).toBe(204);
    const res = await env.app.inject({ method: 'GET', url: '/api/v1/me', headers: { cookie } });
    expect(res.statusCode).toBe(401);
  });

  it('CSRF de otra sesión del mismo usuario → 403', async () => {
    const s1 = await makeUser(env, 'student');
    const s2 = await new Client(env.app).login(s1.user.email, PW);
    const res = await s1.patch('/me', { name: 'X' }, { 'x-csrf-token': s2.csrf! });
    expect(res.statusCode).toBe(403);
  });

  it('cambiar contraseña revoca todas las sesiones, incluida la de otro dispositivo', async () => {
    const s1 = await makeUser(env, 'student');
    const s2 = await new Client(env.app).login(s1.user.email, PW);
    expect((await s1.post('/me/change-password', { currentPassword: PW, newPassword: PW + 'x' })).statusCode).toBe(200);
    expect((await s1.get('/me')).statusCode).toBe(401);
    expect((await s2.get('/me')).statusCode).toBe(401);
  });

  it('contraseña actual incorrecta → 401 sin revocar sesiones', async () => {
    const s = await makeUser(env, 'student');
    expect((await s.post('/me/change-password', { currentPassword: 'mala-mala-mala', newPassword: PW + 'y' })).statusCode).toBe(401);
    expect((await s.get('/me')).statusCode).toBe(200);
  });
});

describe('ventanas de tiempo', () => {
  it('el plazo vence con un intento abierto → guardar y enviar 409, no hay autoenvío', async () => {
    const w = await makeWorld(env, 1);
    const s = w.students[0]!;
    const at = (await s.post(`/assignments/${w.assignmentId}/attempts`)).json();
    await s.put(`/attempts/${at.id}/answers`, { revision: 0, answers: ALL_A });
    await env.db.query(`UPDATE ethicode.assignment SET due_at = now() - interval '1 minute' WHERE id = $1`, [w.assignmentId]);
    const save = await s.put(`/attempts/${at.id}/answers`, { revision: 1, answers: ALL_A });
    expect(save.statusCode).toBe(409);
    const sub = await s.post(`/attempts/${at.id}/submit`, { revision: 1 });
    expect(sub.statusCode).toBe(409);
    expect(sub.json().code).toBe('WINDOW_CLOSED');
    expect((await s.post(`/assignments/${w.assignmentId}/attempts`)).statusCode).toBe(409);
    const row = await env.db.one(`SELECT status FROM ethicode.attempt WHERE id = $1`, [at.id]);
    expect(row.status).toBe('in_progress');
  });

  it('actividad que aún no abre → invisible para el alumno', async () => {
    const w = await makeWorld(env, 1);
    await env.db.query(`UPDATE ethicode.assignment SET opens_at = now() + interval '1 day' WHERE id = $1`, [w.assignmentId]);
    const s = w.students[0]!;
    expect((await s.get(`/assignments/${w.assignmentId}`)).statusCode).toBe(404);
    expect((await s.post(`/assignments/${w.assignmentId}/attempts`)).statusCode).toBe(409);
    expect((await w.teacher.get(`/assignments/${w.assignmentId}`)).statusCode).toBe(200);
  });

  it('feedback after_close: nota oculta al alumno hasta el cierre, visible al profesor', async () => {
    const due = new Date(Date.now() + 3_600_000).toISOString();
    const w = await makeWorld(env, 1);
    // Nueva asignación con after_close (la del mundo ya está publicada sin trabajo).
    const a = (
      await w.teacher.post(`/classes/${w.classId}/assignments`, {
        moduleId: w.moduleId, contentVersionId: w.versionId, position: 2, opensAt: null, dueAt: due,
        policy: { ...POLICY, feedbackRelease: 'after_close' },
      })
    ).json();
    await w.teacher.patch(`/assignments/${a.id}`, { status: 'published' });
    const s = w.students[0]!;
    const at = (await s.post(`/assignments/${a.id}/attempts`)).json();
    await s.put(`/attempts/${at.id}/answers`, { revision: 0, answers: ALL_A });
    const sub = (await s.post(`/attempts/${at.id}/submit`, { revision: 1 })).json();
    expect(sub.status).toBe('graded');
    expect(sub.score).toBeNull();
    expect(sub.feedback).toEqual([]);
    expect(sub.feedbackReleased).toBe(false);
    expect((await w.teacher.get(`/attempts/${at.id}`)).json().score).toBe(100);
    const roadmap = (await s.get(`/classes/${w.classId}/progress/${s.user.id}`)).json();
    const item = roadmap.modules[0].items.find((i: any) => i.assignmentId === a.id);
    expect(item.status).toBe('submitted');
    expect(item.score).toBeNull();
    // No puede pedir revisión de una nota que no ve.
    expect((await s.post(`/attempts/${at.id}/review-request`, { reason: 'x' })).statusCode).toBe(409);
    await env.db.query(`UPDATE ethicode.assignment SET due_at = now() - interval '1 second' WHERE id = $1`, [a.id]);
    const after = (await s.get(`/attempts/${at.id}`)).json();
    expect(after.score).toBe(100);
    expect(after.feedback).toHaveLength(3);
  });

  it('publicar una actividad ya vencida → 422', async () => {
    const w = await makeWorld(env, 0);
    const a = (
      await w.teacher.post(`/classes/${w.classId}/assignments`, {
        moduleId: w.moduleId, contentVersionId: w.versionId, position: 3, opensAt: null, dueAt: new Date(Date.now() - 60_000).toISOString(), policy: POLICY,
      })
    ).json();
    expect((await w.teacher.patch(`/assignments/${a.id}`, { status: 'published' })).statusCode).toBe(422);
  });

  it('dueAt anterior a opensAt y after_close sin dueAt → 422', async () => {
    const w = await makeWorld(env, 0);
    const base = { moduleId: w.moduleId, contentVersionId: w.versionId, position: 4 };
    const r1 = await w.teacher.post(`/classes/${w.classId}/assignments`, { ...base, opensAt: '2027-01-02T00:00:00Z', dueAt: '2027-01-01T00:00:00Z', policy: POLICY });
    const r2 = await w.teacher.post(`/classes/${w.classId}/assignments`, { ...base, opensAt: null, dueAt: null, policy: { ...POLICY, feedbackRelease: 'after_close' } });
    expect(r1.statusCode).toBe(422);
    expect(r2.statusCode).toBe(422);
  });

  it('código de invitación vencido o reemplazado → 422', async () => {
    const w = await makeWorld(env, 0);
    const s = await makeUser(env, 'student');
    const newCode = (await w.teacher.post(`/classes/${w.classId}/invitation`)).json().code;
    expect((await s.post('/classes/join', { code: w.code })).statusCode).toBe(422);
    await env.db.query(`UPDATE ethicode.classroom SET invite_expires_at = now() - interval '1 second' WHERE id = $1`, [w.classId]);
    expect((await s.post('/classes/join', { code: newCode })).statusCode).toBe(422);
  });
});

describe('archivado y cambios de estado', () => {
  it('archivar contenido no rompe la actividad ya asignada (versión fija)', async () => {
    const w = await makeWorld(env, 1);
    await w.teacher.patch(`/contents/${w.contentId}`, { status: 'archived' });
    const s = w.students[0]!;
    expect((await s.get(`/assignments/${w.assignmentId}`)).statusCode).toBe(200);
    expect((await s.post(`/assignments/${w.assignmentId}/attempts`)).statusCode).toBe(201);
    // Pero no se puede volver a asignar.
    const again = await w.teacher.post(`/classes/${w.classId}/assignments`, { moduleId: w.moduleId, contentVersionId: w.versionId, position: 9, opensAt: null, dueAt: null, policy: POLICY });
    expect(again.statusCode).toBe(409);
  });

  it('nueva versión del contenido no altera la actividad asignada', async () => {
    const w = await makeWorld(env, 1);
    await w.teacher.post(`/contents/${w.contentId}/versions`, { ...quizBody('cualquiera'), type: undefined, body: 'TEXTO NUEVO' });
    const view = (await w.students[0]!.get(`/assignments/${w.assignmentId}`)).json();
    expect(view.body).toBe('Caso de estudio.');
  });

  it('archivar módulo archiva sus actividades; el alumno deja de verlas pero el historial queda', async () => {
    const w = await makeWorld(env, 1);
    const s = w.students[0]!;
    const at = (await s.post(`/assignments/${w.assignmentId}/attempts`)).json();
    await s.put(`/attempts/${at.id}/answers`, { revision: 0, answers: ALL_A });
    await s.post(`/attempts/${at.id}/submit`, { revision: 1 });
    await w.teacher.patch(`/classes/${w.classId}/modules/${w.moduleId}`, { status: 'archived' });
    expect((await s.get(`/classes/${w.classId}/assignments`)).json().total).toBe(0);
    const r = (await s.get(`/classes/${w.classId}/progress/${s.user.id}`)).json();
    expect(r.requiredTotal).toBe(0);
    expect(r.completionPercent).toBe(0);
    expect(r.modules[0].items[0].archived).toBe(true);
    expect(r.modules[0].items[0].status).toBe('accredited');
  });

  it('clase archivada: alumno no inicia intentos ni completa; profesor puede reactivar', async () => {
    const w = await makeWorld(env, 1);
    await w.teacher.patch(`/classes/${w.classId}`, { status: 'archived' });
    const s = w.students[0]!;
    const r = await s.post(`/assignments/${w.assignmentId}/attempts`);
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('CLASS_ARCHIVED');
    expect((await w.teacher.post(`/classes/${w.classId}/invitation`)).statusCode).toBe(409);
    expect((await w.teacher.patch(`/classes/${w.classId}`, { name: 'Renombrar' })).statusCode).toBe(409);
    expect((await w.teacher.patch(`/classes/${w.classId}`, { status: 'active' })).statusCode).toBe(200);
    expect((await s.post(`/assignments/${w.assignmentId}/attempts`)).statusCode).toBe(201);
  });

  it('alumno retirado que intenta re-unirse por código → 409; profesor lo reactiva', async () => {
    const w = await makeWorld(env, 1);
    const s = w.students[0]!;
    await w.teacher.del(`/classes/${w.classId}/members/${s.user.id}`);
    const j = await s.post('/classes/join', { code: w.code });
    expect(j.statusCode).toBe(409);
    expect(j.json().code).toBe('ENROLLMENT_REMOVED');
    expect((await w.teacher.post(`/classes/${w.classId}/members`, { studentId: s.user.id })).statusCode).toBe(201);
    expect((await s.get(`/classes/${w.classId}`)).statusCode).toBe(200);
  });

  it('profesor con clases activas no puede perder el rol; estudiante inscrito tampoco', async () => {
    const admin = await makeUser(env, 'admin');
    const w = await makeWorld(env, 1);
    expect((await admin.patch(`/admin/users/${w.teacher.user.id}`, { role: 'student' })).json().code).toBe('TEACHER_HAS_ACTIVE_CLASSES');
    expect((await admin.patch(`/admin/users/${w.students[0]!.user.id}`, { role: 'teacher' })).json().code).toBe('STUDENT_HAS_ACTIVE_ENROLLMENTS');
  });

  it('inscribir a un profesor, a una cuenta sin verificar o inexistente → 404', async () => {
    const w = await makeWorld(env, 0);
    const other = await makeUser(env, 'teacher');
    expect((await w.teacher.post(`/classes/${w.classId}/members`, { studentId: other.user.id })).statusCode).toBe(404);
    expect((await w.teacher.post(`/classes/${w.classId}/members`, { email: 'nadie@nada.mx' })).statusCode).toBe(404);
    const unverified = await env.db.one(
      `INSERT INTO ethicode.app_user (name, email, password_hash) VALUES ('U', $1, 'x') RETURNING id`, [`u${Date.now()}@x.mx`],
    );
    expect((await w.teacher.post(`/classes/${w.classId}/members`, { studentId: unverified.id })).statusCode).toBe(404);
  });

  it('el tipo de contenido no puede cambiar en una nueva versión; lección con preguntas → 422', async () => {
    const t = await makeUser(env, 'teacher');
    const c = (await t.post('/contents', quizBody('Tipo fijo'))).json();
    expect((await t.post(`/contents/${c.id}/versions`, { ...quizBody('Tipo fijo'), type: 'exercise' })).statusCode).toBe(422);
    expect((await t.post('/contents', { ...quizBody('Lección rara'), type: 'lesson' })).statusCode).toBe(422);
  });

  it('transiciones de contenido inválidas → 409', async () => {
    const t = await makeUser(env, 'teacher');
    const c = (await t.post('/contents', quizBody('Transiciones'))).json();
    await t.patch(`/contents/${c.id}`, { status: 'published' });
    expect((await t.patch(`/contents/${c.id}`, { status: 'draft' })).statusCode).toBe(409);
  });

  it('restaurar un contenido archivado cuyo título ya se reutilizó → 409', async () => {
    const t = await makeUser(env, 'teacher');
    const c1 = (await t.post('/contents', quizBody('Reutilizado'))).json();
    await t.patch(`/contents/${c1.id}`, { status: 'archived' });
    expect((await t.post('/contents', quizBody('Reutilizado'))).statusCode).toBe(201);
    expect((await t.patch(`/contents/${c1.id}`, { status: 'draft' })).statusCode).toBe(409);
  });

  it('insignia archivada no se otorga; premios previos se conservan', async () => {
    const w = await makeWorld(env, 1);
    const b = (await w.teacher.post(`/classes/${w.classId}/badges`, { name: 'B', description: 'D', iconKey: 'code' })).json();
    await w.teacher.post(`/badges/${b.id}/awards`, { studentId: w.students[0]!.user.id, reason: 'r' });
    expect((await w.teacher.del(`/badges/${b.id}`)).statusCode).toBe(204);
    expect((await w.teacher.post(`/badges/${b.id}/awards`, { studentId: w.students[0]!.user.id, reason: 'r' })).statusCode).toBe(409);
    expect((await w.students[0]!.get(`/classes/${w.classId}/awards`)).json().total).toBe(1);
    // Revocar y volver a otorgar crea un nuevo registro, conservando historial.
  });

  it('solicitud de privacidad cerrada no puede reabrirse', async () => {
    const admin = await makeUser(env, 'admin');
    const s = await makeUser(env, 'student');
    const pr = (await s.post('/me/privacy-requests', { type: 'cancellation', description: 'Borrar' })).json();
    await admin.patch(`/admin/privacy-requests/${pr.id}`, { status: 'rejected', response: 'Obligación legal' });
    expect((await admin.patch(`/admin/privacy-requests/${pr.id}`, { status: 'in_review' })).statusCode).toBe(409);
    // Resolver no borra la cuenta.
    expect((await s.get('/me')).statusCode).toBe(200);
  });
});

describe('idempotencia mal usada', () => {
  it('misma clave con otro cuerpo → 422; clave no UUID → 422', async () => {
    const w = await makeWorld(env, 1);
    const s = w.students[0]!;
    const at = (await s.post(`/assignments/${w.assignmentId}/attempts`)).json();
    await s.put(`/attempts/${at.id}/answers`, { revision: 0, answers: ALL_A });
    const key = randomUUID();
    expect((await s.post(`/attempts/${at.id}/submit`, { revision: 1 }, { 'idempotency-key': key })).statusCode).toBe(200);
    const diff = await s.post(`/attempts/${at.id}/submit`, { revision: 9 }, { 'idempotency-key': key });
    expect(diff.statusCode).toBe(422);
    expect(diff.json().code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await s.post(`/attempts/${at.id}/submit`, { revision: 1 }, { 'idempotency-key': 'abc' })).statusCode).toBe(422);
  });

  it('la repetición precede a la validación de revision (reintento tras éxito devuelve el original)', async () => {
    const w = await makeWorld(env, 1);
    const s = w.students[0]!;
    const at = (await s.post(`/assignments/${w.assignmentId}/attempts`)).json();
    await s.put(`/attempts/${at.id}/answers`, { revision: 0, answers: ALL_A });
    const key = randomUUID();
    const first = await s.post(`/attempts/${at.id}/submit`, { revision: 1 }, { 'idempotency-key': key });
    const retry = await s.post(`/attempts/${at.id}/submit`, { revision: 1 }, { 'idempotency-key': key });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(first.json());
  });

  it('la misma clave de otro usuario no recibe la respuesta ajena', async () => {
    const w = await makeWorld(env, 2);
    const key = randomUUID();
    const a = await w.students[0]!.post(`/assignments/${w.assignmentId}/attempts`, undefined, { 'idempotency-key': key });
    const b = await w.students[1]!.post(`/assignments/${w.assignmentId}/attempts`, undefined, { 'idempotency-key': key });
    expect(b.statusCode).toBe(201);
    expect(b.json().id).not.toBe(a.json().id);
  });
});

describe('enumeración y fuga de información', () => {
  it('registro, reenvío y recuperación responden igual exista o no la cuenta', async () => {
    const s = await makeUser(env, 'student');
    const anon = new Client(env.app);
    for (const p of ['/auth/resend-verification', '/auth/forgot-password']) {
      const a = await anon.post(p, { email: s.user.email });
      const b = await anon.post(p, { email: `noexiste${Date.now()}@x.mx` });
      expect(a.statusCode).toBe(b.statusCode);
      expect(a.json()).toEqual(b.json());
    }
  });

  it('login: mismo error para correo inexistente y contraseña incorrecta', async () => {
    const s = await makeUser(env, 'student');
    const anon = new Client(env.app);
    const a = await anon.post('/auth/login', { email: s.user.email, password: 'incorrecta-incorrecta' });
    const b = await anon.post('/auth/login', { email: `zz${Date.now()}@x.mx`, password: 'incorrecta-incorrecta' });
    expect(a.statusCode).toBe(401);
    expect(a.json().message).toBe(b.json().message);
  });

  it('el alumno no puede enumerar compañeros ni sus progresos', async () => {
    const w = await makeWorld(env, 2);
    const [a, b] = w.students as [Client, Client];
    expect((await a.get(`/classes/${w.classId}/members`)).statusCode).toBe(403);
    expect((await a.get(`/classes/${w.classId}/progress`)).statusCode).toBe(403);
    expect((await a.get(`/classes/${w.classId}/progress/${b.user.id}`)).statusCode).toBe(404);
    expect((await a.get(`/classes/${w.classId}/progress/${b.user.id}/pdf`)).statusCode).toBe(404);
    expect((await a.get(`/classes/${w.classId}/awards?studentId=${b.user.id}`)).statusCode).toBe(403);
  });
});
