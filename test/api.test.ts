import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Client, createUserDirect, setup, tokenFrom, ORIGIN, type Env } from './helpers.js';

const PW = 'contraseña-segura-123';
let env: Env;
let admin: Client;
let teacher: Client;
let student: Client;
let other: Client;
let docs: any[];

const src = { label: 'LFPDPPP (DOF)', url: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LFPDPPP.pdf' };

async function registerAndLogin(email: string, extra: Record<string, unknown> = {}) {
  const r = await new Client(env.app).post('/auth/register', {
    name: email.split('@')[0],
    email,
    password: PW,
    acceptedDocumentIds: docs.map((d) => d.id),
    ageDeclaration: true,
    ...extra,
  });
  expect(r.statusCode).toBe(202);
  const v = await new Client(env.app).post('/auth/verify-email', { token: tokenFrom(env.mailer, email) });
  expect(v.statusCode).toBe(200);
  return new Client(env.app).login(email, PW);
}

beforeAll(async () => {
  env = await setup();
  await createUserDirect(env.db, { email: 'admin@ethicode.test', name: 'Admin', role: 'admin', password: PW });
  admin = await new Client(env.app).login('admin@ethicode.test', PW);
  for (const type of ['privacy', 'terms']) {
    const r = await admin.post('/admin/legal-documents', { type, version: '2.0', title: `Doc ${type}`, body: 'Texto original revisado.' });
    expect(r.statusCode).toBe(201);
  }
  docs = (await new Client(env.app).get('/legal-documents')).json().items;
  expect(docs).toHaveLength(2);

  student = await registerAndLogin('alumno@ids.upchiapas.edu.mx', { studentNumber: '243776' });
  other = await registerAndLogin('otro@gmail.com');
  teacher = await registerAndLogin('profe@gmail.com');
  const r = await admin.patch(`/admin/users/${teacher.user.id}`, { role: 'teacher' });
  expect(r.statusCode).toBe(200);
  teacher = await new Client(env.app).login('profe@gmail.com', PW); // sesiones revocadas al cambiar rol
}, 60_000);

afterAll(async () => {
  await env?.close();
});

describe('acceso y seguridad', () => {
  it('registro es genérico cuando el correo ya existe', async () => {
    const r = await new Client(env.app).post('/auth/register', {
      name: 'x', email: 'otro@gmail.com', password: PW, acceptedDocumentIds: docs.map((d) => d.id), ageDeclaration: true,
    });
    expect(r.statusCode).toBe(202);
  });

  it('rechaza matrícula con dominio no institucional', async () => {
    const r = await new Client(env.app).post('/auth/register', {
      name: 'x', email: 'nuevo@gmail.com', password: PW, studentNumber: '123456', acceptedDocumentIds: docs.map((d) => d.id), ageDeclaration: true,
    });
    expect(r.statusCode).toBe(422);
    expect(r.json().details[0].field).toBe('studentNumber');
  });

  it('exige aceptar documentos vigentes', async () => {
    const r = await new Client(env.app).post('/auth/register', {
      name: 'x', email: 'nuevo2@gmail.com', password: PW, acceptedDocumentIds: [], ageDeclaration: true,
    });
    expect(r.statusCode).toBe(422);
  });

  it('no permite login sin verificar correo', async () => {
    await new Client(env.app).post('/auth/register', {
      name: 'x', email: 'sinverificar@gmail.com', password: PW, acceptedDocumentIds: docs.map((d) => d.id), ageDeclaration: true,
    });
    const r = await new Client(env.app).post('/auth/login', { email: 'sinverificar@gmail.com', password: PW });
    expect(r.statusCode).toBe(403);
    expect(r.json().code).toBe('EMAIL_NOT_VERIFIED');
  });

  it('credenciales inválidas → 401 genérico con formato de error uniforme', async () => {
    const r = await new Client(env.app).post('/auth/login', { email: 'nadie@gmail.com', password: 'xxxxxxxxxxxx' });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ code: 'UNAUTHENTICATED', requestId: expect.any(String), details: [] });
  });

  it('mutación sin CSRF → 403; Origin ajeno → 403', async () => {
    const noCsrf = await student.patch('/me', { name: 'Nuevo' }, { 'x-csrf-token': 'bad' });
    expect(noCsrf.statusCode).toBe(403);
    expect(noCsrf.json().code).toBe('CSRF_INVALID');
    const badOrigin = await student.patch('/me', { name: 'Nuevo' }, { origin: 'https://evil.example' });
    expect(badOrigin.statusCode).toBe(403);
    expect(badOrigin.json().code).toBe('ORIGIN_REJECTED');
  });

  it('cookie de sesión segura', async () => {
    const res = await env.app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: ORIGIN }, payload: { email: 'otro@gmail.com', password: PW } });
    const c = res.cookies.find((x) => x.name === '__Host-ethicode_session')!;
    expect(c.httpOnly).toBe(true);
    expect(c.secure).toBe(true);
    expect(c.sameSite).toBe('Lax');
    expect(c.path).toBe('/');
  });

  it('campos desconocidos → 422, PATCH vacío → 422, JSON inválido → 400', async () => {
    expect((await student.patch('/me', { role: 'admin' })).statusCode).toBe(422);
    expect((await student.patch('/me', {})).statusCode).toBe(422);
    const bad = await student.req('PATCH', '/me', '{nope', { 'content-type': 'application/json' });
    expect(bad.statusCode).toBe(400);
  });

  it('perfil nunca expone password_hash', async () => {
    const r = await student.get('/me');
    expect(r.statusCode).toBe(200);
    expect(JSON.stringify(r.json())).not.toMatch(/password/i);
    expect(r.json().studentNumber).toBe('243776');
  });

  it('preferencias nacen en false', async () => {
    expect((await other.get('/me/preferences')).json()).toEqual({ notifications: false, anonymousStatistics: false });
  });

  it('recuperación de contraseña: token de un uso que revoca sesiones', async () => {
    const c = await new Client(env.app).login('otro@gmail.com', PW);
    expect((await new Client(env.app).post('/auth/forgot-password', { email: 'otro@gmail.com' })).statusCode).toBe(202);
    const token = tokenFrom(env.mailer, 'otro@gmail.com');
    const reset = await new Client(env.app).post('/auth/reset-password', { token, newPassword: PW + '!' });
    expect(reset.statusCode).toBe(200);
    expect((await new Client(env.app).post('/auth/reset-password', { token, newPassword: PW })).statusCode).toBe(422);
    expect((await c.get('/me')).statusCode).toBe(401);
    other = await new Client(env.app).login('otro@gmail.com', PW + '!');
  });

  it('admin no puede retirarse siendo el último admin', async () => {
    const r = await admin.patch(`/admin/users/${admin.user.id}`, { role: 'teacher' });
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('LAST_ADMIN');
  });

  it('roles: estudiante no crea clases', async () => {
    expect((await student.post('/classes', { name: 'X' })).statusCode).toBe(403);
  });
});

describe('flujo académico completo', () => {
  let classId: string;
  let moduleId: string;
  let quizVersionId: string;
  let quizAssignmentId: string;

  it('profesor crea clase, código y el alumno se inscribe', async () => {
    const c = await teacher.post('/classes', { name: 'Ética Profesional 2026', description: 'Grupo A' });
    expect(c.statusCode).toBe(201);
    classId = c.json().id;
    const inv = await teacher.post(`/classes/${classId}/invitation`);
    expect(inv.statusCode).toBe(201);
    const code = inv.json().code;
    // El listado nunca incluye el código.
    expect(JSON.stringify((await teacher.get('/classes')).json())).not.toContain(code);
    const j = await student.post('/classes/join', { code: code.toLowerCase() });
    expect(j.statusCode).toBe(201);
    const again = await student.post('/classes/join', { code });
    expect(again.statusCode).toBe(200);
    expect((await student.get('/classes')).json().total).toBe(1);
  });

  it('recursos ajenos devuelven 404', async () => {
    expect((await other.get(`/classes/${classId}`)).statusCode).toBe(404);
    expect((await student.get(`/classes/${classId}/members`)).statusCode).toBe(403);
    expect((await other.get(`/classes/${randomUUID()}`)).statusCode).toBe(404);
  });

  it('módulos con posición única entre activos', async () => {
    const m = await teacher.post(`/classes/${classId}/modules`, { title: 'Privacidad', position: 1 });
    expect(m.statusCode).toBe(201);
    moduleId = m.json().id;
    expect((await teacher.post(`/classes/${classId}/modules`, { title: 'Dup', position: 1 })).statusCode).toBe(409);
  });

  it('contenido: valida estructura, título único y versiones inmutables', async () => {
    const quiz = {
      type: 'quiz',
      title: 'Cuestionario LFPDPPP',
      body: 'Lea el caso y responda.',
      sources: [src],
      questions: [1, 2, 3].map((n) => ({
        id: `q${n}`, type: 'single_choice', prompt: `Pregunta ${n}`, points: 1,
        options: [{ id: 'a', text: 'Sí' }, { id: 'b', text: 'No' }],
      })),
      answerKeys: [1, 2, 3].map((n) => ({ questionId: `q${n}`, type: 'single_choice', correctOptionId: 'a', explanation: 'Porque sí', source: src })),
    };
    const bad = await teacher.post('/contents', { ...quiz, questions: quiz.questions.slice(0, 2), answerKeys: quiz.answerKeys.slice(0, 2) });
    expect(bad.statusCode).toBe(422);
    const noSrc = await teacher.post('/contents', { ...quiz, sources: [] });
    expect(noSrc.statusCode).toBe(422);
    const c = await teacher.post('/contents', quiz);
    expect(c.statusCode).toBe(201);
    const contentId = c.json().id;
    const dup = await teacher.post('/contents', { ...quiz, title: '  cuestionario   lfpdppp ' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().code).toBe('TITLE_TAKEN');
    // Asignar sin publicar → 409
    const early = await teacher.post(`/classes/${classId}/assignments`, {
      moduleId, contentVersionId: c.json().latestVersionId, position: 1, opensAt: null, dueAt: null,
      policy: { passingScore: 70, maxAttempts: 2, gradeStrategy: 'best', gradingMode: 'automatic', feedbackRelease: 'after_grading', required: true },
    });
    expect(early.statusCode).toBe(409);
    expect((await teacher.patch(`/contents/${contentId}`, { status: 'published' })).statusCode).toBe(200);
    const v2 = await teacher.post(`/contents/${contentId}/versions`, { ...quiz, type: undefined, body: 'Versión 2' });
    expect(v2.statusCode).toBe(201);
    expect(v2.json().version).toBe(2);
    quizVersionId = c.json().latestVersionId; // se asigna la v1 a propósito
    expect((await student.get(`/contents/${contentId}/versions`)).statusCode).toBe(403);
  });

  it('asignación nace en draft y se publica; el alumno nunca ve claves', async () => {
    const a = await teacher.post(`/classes/${classId}/assignments`, {
      moduleId, contentVersionId: quizVersionId, position: 1, opensAt: null, dueAt: null,
      policy: { passingScore: 70, maxAttempts: 2, gradeStrategy: 'best', gradingMode: 'automatic', feedbackRelease: 'after_grading', required: true },
    });
    expect(a.statusCode).toBe(201);
    expect(a.json().status).toBe('draft');
    quizAssignmentId = a.json().id;
    expect((await student.get(`/assignments/${quizAssignmentId}`)).statusCode).toBe(404);
    expect((await teacher.patch(`/assignments/${quizAssignmentId}`, { status: 'published' })).statusCode).toBe(200);
    const view = await student.get(`/assignments/${quizAssignmentId}`);
    expect(view.statusCode).toBe(200);
    expect(view.json().body).toBe('Lea el caso y responda.'); // versión fija v1
    expect(JSON.stringify(view.json())).not.toMatch(/answerKeys|correctOptionId/);
  });

  it('intentos: idempotencia, revisión, envío y corrección automática', async () => {
    const key = randomUUID();
    const s1 = await student.post(`/assignments/${quizAssignmentId}/attempts`, undefined, { 'idempotency-key': key });
    expect(s1.statusCode).toBe(201);
    const s2 = await student.post(`/assignments/${quizAssignmentId}/attempts`, undefined, { 'idempotency-key': key });
    expect(s2.statusCode).toBe(201);
    expect(s2.json().id).toBe(s1.json().id);
    expect(s2.headers['idempotent-replayed']).toBe('true');
    const dupOpen = await student.post(`/assignments/${quizAssignmentId}/attempts`);
    expect(dupOpen.statusCode).toBe(409);
    expect(dupOpen.json().code).toBe('ATTEMPT_OPEN');

    const id = s1.json().id;
    const badOpt = await student.put(`/attempts/${id}/answers`, { revision: 0, answers: [{ questionId: 'q1', optionId: 'zzz' }] });
    expect(badOpt.statusCode).toBe(422);
    const partial = await student.put(`/attempts/${id}/answers`, { revision: 0, answers: [{ questionId: 'q1', optionId: 'a' }] });
    expect(partial.statusCode).toBe(200);
    expect(partial.json().revision).toBe(1);
    const stale = await student.put(`/attempts/${id}/answers`, { revision: 0, answers: [] });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe('REVISION_MISMATCH');
    const incomplete = await student.post(`/attempts/${id}/submit`, { revision: 1 });
    expect(incomplete.statusCode).toBe(422);

    await student.put(`/attempts/${id}/answers`, {
      revision: 1,
      answers: [{ questionId: 'q1', optionId: 'a' }, { questionId: 'q2', optionId: 'a' }, { questionId: 'q3', optionId: 'b' }],
    });
    const sub = await student.post(`/attempts/${id}/submit`, { revision: 2 });
    expect(sub.statusCode).toBe(200);
    expect(sub.json().status).toBe('graded');
    expect(sub.json().score).toBe(66.67);
    expect(sub.json().passed).toBe(false);
    expect(sub.json().feedback).toHaveLength(3);
    expect((await student.put(`/attempts/${id}/answers`, { revision: 3, answers: [] })).statusCode).toBe(409);
    expect((await other.get(`/attempts/${id}`)).statusCode).toBe(404);
    expect((await student.get(`/assignments/${quizAssignmentId}/attempts?studentId=${other.user.id}`)).statusCode).toBe(403);
  });

  it('política congelada tras el primer intento; maxAttempts aplicado', async () => {
    const r = await teacher.patch(`/assignments/${quizAssignmentId}`, {
      policy: { passingScore: 50, maxAttempts: 2, gradeStrategy: 'best', gradingMode: 'automatic', feedbackRelease: 'after_grading', required: true },
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('POLICY_FROZEN');
    expect((await teacher.patch(`/assignments/${quizAssignmentId}`, { position: 2 })).statusCode).toBe(200);

    const a2 = await student.post(`/assignments/${quizAssignmentId}/attempts`);
    expect(a2.statusCode).toBe(201);
    await student.put(`/attempts/${a2.json().id}/answers`, {
      revision: 0, answers: ['q1', 'q2', 'q3'].map((q) => ({ questionId: q, optionId: 'a' })),
    });
    const sub = await student.post(`/attempts/${a2.json().id}/submit`, { revision: 1 });
    expect(sub.json().score).toBe(100);
    const a3 = await student.post(`/assignments/${quizAssignmentId}/attempts`);
    expect(a3.statusCode).toBe(409);
    expect(a3.json().code).toBe('ATTEMPTS_EXHAUSTED');
  });

  let exerciseAssignmentId: string;
  let exerciseAttemptId: string;

  it('ejercicio de privacidad con corrección manual, liberación y revisión', async () => {
    const ex = await teacher.post('/contents', {
      type: 'exercise',
      title: 'Análisis de registro de usuarios',
      body: 'Revise el fragmento.',
      sources: [src],
      questions: [
        { id: 'p1', type: 'privacy_analysis', prompt: '¿Viola la privacidad?', points: 2, language: 'pseudocode', snippet: 'leer correo\nlog(correo)\nguardar', requireLines: true },
        { id: 't1', type: 'short_text', prompt: 'Justifique', points: 1 },
      ],
      answerKeys: [
        { questionId: 'p1', type: 'privacy_analysis', violatesPrivacy: true, vulnerableLines: [2], explanation: 'Registra datos personales', source: src },
        { questionId: 't1', type: 'short_text', explanation: 'Minimización', source: src },
      ],
    });
    expect(ex.statusCode).toBe(201);
    await teacher.patch(`/contents/${ex.json().id}`, { status: 'published' });
    const a = await teacher.post(`/classes/${classId}/assignments`, {
      moduleId, contentVersionId: ex.json().latestVersionId, position: 3, opensAt: null, dueAt: null,
      policy: { passingScore: 60, maxAttempts: null, gradeStrategy: 'latest', gradingMode: 'automatic', feedbackRelease: 'after_grading', required: true },
    });
    exerciseAssignmentId = a.json().id;
    await teacher.patch(`/assignments/${exerciseAssignmentId}`, { status: 'published' });

    const at = await student.post(`/assignments/${exerciseAssignmentId}/attempts`);
    exerciseAttemptId = at.json().id;
    // RF-03: sin postura
    await student.put(`/attempts/${exerciseAttemptId}/answers`, { revision: 0, answers: [{ questionId: 't1', text: 'Porque…' }] });
    const noStance = await student.post(`/attempts/${exerciseAttemptId}/submit`, { revision: 1 });
    expect(noStance.statusCode).toBe(422);
    expect(noStance.json().message).toBe('Debe seleccionar una postura para continuar.');
    await student.put(`/attempts/${exerciseAttemptId}/answers`, {
      revision: 1,
      answers: [{ questionId: 'p1', violatesPrivacy: true, lines: [2] }, { questionId: 't1', text: 'Porque registra el correo' }],
    });
    // short_text fuerza corrección manual aunque el modo sea automático.
    const sub = await student.post(`/attempts/${exerciseAttemptId}/submit`, { revision: 2 });
    expect(sub.json().status).toBe('submitted');
    expect(sub.json().score).toBeNull();

    const dash = await teacher.get('/dashboard');
    expect(dash.json().pendingReviews.map((p: any) => p.attemptId)).toContain(exerciseAttemptId);
    expect((await student.get('/dashboard')).json().pendingReviews).toEqual([]);

    expect((await student.put(`/attempts/${exerciseAttemptId}/grade`, { revision: 3, score: 100, comment: 'x' })).statusCode).toBe(403);
    const g = await teacher.put(`/attempts/${exerciseAttemptId}/grade`, { revision: 3, score: 90, comment: 'Buen análisis' });
    expect(g.statusCode).toBe(200);
    expect(g.json().score).toBe(90);

    const rr = await student.post(`/attempts/${exerciseAttemptId}/review-request`, { reason: 'Revisar la justificación' });
    expect(rr.statusCode).toBe(201);
    expect((await student.post(`/attempts/${exerciseAttemptId}/review-request`, { reason: 'otra' })).statusCode).toBe(409);
    const g2 = await teacher.put(`/attempts/${exerciseAttemptId}/grade`, { revision: 4, score: 95, comment: 'Revisado' });
    expect(g2.json().openReviewRequest).toBe(false);
    const detail = await teacher.get(`/attempts/${exerciseAttemptId}`);
    expect(detail.json().gradeHistory).toHaveLength(2);
  });

  it('lección: finalización idempotente', async () => {
    const l = await teacher.post('/contents', { type: 'lesson', title: 'Lectura breve', body: 'Texto', sources: [src] });
    await teacher.patch(`/contents/${l.json().id}`, { status: 'published' });
    const a = await teacher.post(`/classes/${classId}/assignments`, {
      moduleId, contentVersionId: l.json().latestVersionId, position: 4, opensAt: null, dueAt: null,
      policy: { passingScore: 0, maxAttempts: null, gradeStrategy: 'best', gradingMode: 'automatic', feedbackRelease: 'after_grading', required: true },
    });
    await teacher.patch(`/assignments/${a.json().id}`, { status: 'published' });
    const c1 = await student.post(`/assignments/${a.json().id}/completion`);
    const c2 = await student.post(`/assignments/${a.json().id}/completion`);
    expect(c1.statusCode).toBe(200);
    expect(c2.json().completedAt).toBe(c1.json().completedAt);
    expect((await student.post(`/assignments/${a.json().id}/attempts`)).statusCode).toBe(409);
  });

  it('roadmap, progreso grupal y PDF', async () => {
    const r = await student.get(`/classes/${classId}/progress/${student.user.id}`);
    expect(r.statusCode).toBe(200);
    const items = r.json().modules[0].items;
    expect(items.map((i: any) => i.status).sort()).toEqual(['accredited', 'accredited', 'completed']);
    expect(r.json().completionPercent).toBe(100);
    expect(r.json().accreditationPercent).toBe(100);
    expect((await student.get(`/classes/${classId}/progress/${other.user.id}`)).statusCode).toBe(404);
    const group = await teacher.get(`/classes/${classId}/progress`);
    expect(group.json().items[0].completionPercent).toBe(100);
    const pdf = await student.get(`/classes/${classId}/progress/${student.user.id}/pdf`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('insignias: otorgar una vez, revocar con historial', async () => {
    const b = await teacher.post(`/classes/${classId}/badges`, { name: 'Guardián', description: 'Detecta fugas', iconKey: 'shield' });
    expect(b.statusCode).toBe(201);
    expect((await teacher.post(`/classes/${classId}/badges`, { name: 'X', description: 'Y', iconKey: 'rocket' })).statusCode).toBe(422);
    const w = await teacher.post(`/badges/${b.json().id}/awards`, { studentId: student.user.id, reason: 'Excelente análisis' });
    expect(w.statusCode).toBe(201);
    expect((await teacher.post(`/badges/${b.json().id}/awards`, { studentId: student.user.id, reason: 'otra' })).statusCode).toBe(409);
    expect((await teacher.post(`/badges/${b.json().id}/awards`, { studentId: other.user.id, reason: 'x' })).statusCode).toBe(422);
    expect((await student.get(`/classes/${classId}/awards`)).json().total).toBe(1);
    expect((await teacher.del(`/awards/${w.json().id}`)).statusCode).toBe(204);
    expect((await student.get(`/classes/${classId}/awards`)).json().total).toBe(0);
    expect((await teacher.get(`/classes/${classId}/awards?includeRevoked=true`)).json().total).toBe(1);
  });

  it('retiro de inscripción bloquea al alumno y conserva historial para el profesor', async () => {
    expect((await teacher.del(`/classes/${classId}/members/${student.user.id}`)).statusCode).toBe(204);
    expect((await student.get(`/classes/${classId}`)).statusCode).toBe(404);
    expect((await student.get(`/attempts/${exerciseAttemptId}`)).statusCode).toBe(404);
    expect((await teacher.get(`/attempts/${exerciseAttemptId}`)).statusCode).toBe(200);
    const re = await teacher.post(`/classes/${classId}/members`, { email: 'alumno@ids.upchiapas.edu.mx' });
    expect(re.statusCode).toBe(201);
    expect(re.json().status).toBe('active');
  });

  it('clase archivada es de solo lectura', async () => {
    expect((await teacher.patch(`/classes/${classId}`, { status: 'archived' })).statusCode).toBe(200);
    const m = await teacher.post(`/classes/${classId}/modules`, { title: 'Nuevo', position: 5 });
    expect(m.statusCode).toBe(409);
    expect(m.json().code).toBe('CLASS_ARCHIVED');
    expect((await teacher.patch(`/classes/${classId}`, { status: 'active' })).statusCode).toBe(200);
  });
});

describe('normativas y privacidad', () => {
  it('matriz normativa pública con intersección y resultado vacío', async () => {
    const n = await admin.post('/admin/norms', {
      title: 'LFPDPPP',
      summary: 'Ley de protección de datos.',
      officialUrl: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LFPDPPP.pdf',
      reviewedAt: '2026-11-01T00:00:00Z',
      technicalRoles: ['backend', 'data_ai'],
      projectTypes: ['monolith'],
    });
    expect(n.statusCode).toBe(201);
    expect(n.json().scopes).toHaveLength(2);
    const anon = new Client(env.app);
    expect((await anon.get('/norms?technicalRole=backend&projectType=monolith')).json().total).toBe(1);
    const empty = await anon.get('/norms?technicalRole=architecture&projectType=monolith');
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({ items: [], total: 0 });
    expect((await anon.get(`/norms/${n.json().id}`)).statusCode).toBe(200);
    expect((await anon.get('/norms?technicalRole=frontend')).statusCode).toBe(422);
  });

  it('solicitudes ARCO del titular y atención por admin', async () => {
    const r = await student.post('/me/privacy-requests', { type: 'access', description: 'Quiero una copia de mis datos' });
    expect(r.statusCode).toBe(201);
    expect((await student.get('/me/privacy-requests')).json().total).toBe(1);
    expect((await student.get('/admin/privacy-requests')).statusCode).toBe(403);
    const u = await admin.patch(`/admin/privacy-requests/${r.json().id}`, { status: 'resolved', response: 'Enviada por correo' });
    expect(u.json().status).toBe('resolved');
    expect(u.json().closedAt).not.toBeNull();
  });

  it('nueva versión legal reemplaza la vigente; aceptación idempotente', async () => {
    const d = await admin.post('/admin/legal-documents', { type: 'privacy', version: '2.1', title: 'Aviso', body: 'Texto' });
    expect(d.statusCode).toBe(201);
    const current = (await new Client(env.app).get('/legal-documents')).json().items;
    expect(current.find((x: any) => x.type === 'privacy').version).toBe('2.1');
    const c1 = await student.post('/me/consents', { documentId: d.json().id });
    const c2 = await student.post('/me/consents', { documentId: d.json().id });
    expect(c1.statusCode).toBe(201);
    expect(c2.statusCode).toBe(200);
    expect(c2.json().id).toBe(c1.json().id);
  });

  it('límite de intentos de login → 429 con Retry-After', async () => {
    const c = new Client(env.app);
    let last;
    for (let i = 0; i < 11; i++) last = await c.post('/auth/login', { email: 'victima@gmail.com', password: 'incorrecta-123' });
    expect(last!.statusCode).toBe(429);
    expect(Number(last!.headers['retry-after'])).toBeGreaterThan(0);
  });
});
