import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Client } from '../helpers.js';
import { makeUser, makeWorld, percentile, setupReal, SRC, type RealEnv } from './realdb.js';

/**
 * Carga sostenida sobre PostgreSQL real. Meta heredada del contrato: respuesta media < 2 s.
 * Los tiempos incluyen Argon2id en el login y la generación de PDF.
 */
const STUDENTS = Number(process.env.LOAD_STUDENTS ?? 60);
let env: RealEnv;
const samples = new Map<string, number[]>();
const statuses = new Map<number, number>();

async function timed<T extends { statusCode: number }>(label: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  const r = await fn();
  const ms = performance.now() - t0;
  (samples.get(label) ?? samples.set(label, []).get(label)!).push(ms);
  statuses.set(r.statusCode, (statuses.get(r.statusCode) ?? 0) + 1);
  return r;
}

beforeAll(async () => {
  env = await setupReal({ poolMax: 20 });
}, 180_000);

afterAll(async () => {
  const report = [...samples.entries()].map(([op, v]) => ({
    op,
    n: v.length,
    mean: Math.round(v.reduce((a, b) => a + b, 0) / v.length),
    p50: Math.round(percentile(v, 50)),
    p95: Math.round(percentile(v, 95)),
    max: Math.round(Math.max(...v)),
  }));
  mkdirSync(join(import.meta.dirname, '..', '..', 'reports'), { recursive: true });
  writeFileSync(
    join(import.meta.dirname, '..', '..', 'reports', 'load-report.json'),
    JSON.stringify({ students: STUDENTS, statuses: Object.fromEntries(statuses), operations: report }, null, 2),
  );
  console.table(report);
  await env?.close();
}, 60_000);

describe(`carga: ${STUDENTS} alumnos simultáneos completando un cuestionario`, () => {
  it('flujo completo concurrente sin errores 5xx y con media < 2 s', async () => {
    const w = await makeWorld(env, STUDENTS, { passingScore: 70, maxAttempts: null, gradeStrategy: 'best', gradingMode: 'automatic', feedbackRelease: 'after_grading', required: true });
    const answers = ['q1', 'q2', 'q3'].map((q) => ({ questionId: q, optionId: 'a' }));

    const journey = async (s: Client) => {
      await timed('GET /dashboard', () => s.get('/dashboard'));
      await timed('GET /classes', () => s.get('/classes'));
      await timed('GET /classes/:id/assignments', () => s.get(`/classes/${w.classId}/assignments`));
      await timed('GET /assignments/:id', () => s.get(`/assignments/${w.assignmentId}`));
      for (let round = 0; round < 2; round++) {
        const at = await timed('POST attempts (iniciar)', () => s.post(`/assignments/${w.assignmentId}/attempts`, undefined, { 'idempotency-key': crypto.randomUUID() }));
        if (at.statusCode !== 201) throw new Error(`start ${at.statusCode} ${at.body}`);
        const id = at.json().id;
        await timed('PUT answers', () => s.put(`/attempts/${id}/answers`, { revision: 0, answers }));
        const sub = await timed('POST submit', () => s.post(`/attempts/${id}/submit`, { revision: 1 }, { 'idempotency-key': crypto.randomUUID() }));
        if (sub.json().score !== 100) throw new Error(`score ${sub.body}`);
      }
      await timed('GET progress (roadmap)', () => s.get(`/classes/${w.classId}/progress/${s.user.id}`));
      await timed('GET progress PDF', () => s.get(`/classes/${w.classId}/progress/${s.user.id}/pdf`));
    };

    await Promise.all(w.students.map(journey));
    // Mientras tanto el profesor consulta la bandeja y el progreso grupal.
    await Promise.all(Array.from({ length: 20 }, () => timed('GET progress grupal', () => w.teacher.get(`/classes/${w.classId}/progress?pageSize=100`))));

    expect(statuses.get(500)).toBeUndefined();
    const all = [...samples.values()].flat();
    expect(all.reduce((a, b) => a + b, 0) / all.length).toBeLessThan(2000);
    const n = await env.db.one(`SELECT count(*) AS n FROM ethicode.attempt WHERE assignment_id = $1 AND status = 'graded'`, [w.assignmentId]);
    expect(n.n).toBe(STUDENTS * 2);
  }, 300_000);

  it('ráfaga de lecturas públicas: 2000 consultas a la matriz normativa', async () => {
    const admin = await makeUser(env, 'admin');
    for (let i = 0; i < 30; i++) {
      await admin.post('/admin/norms', {
        title: `Norma ${i}`, summary: 'Resumen', officialUrl: SRC.url, reviewedAt: '2026-11-01T00:00:00Z',
        technicalRoles: i % 2 ? ['backend'] : ['data_ai', 'architecture'], projectTypes: ['monolith', 'cloud_microservices'],
      });
    }
    const { Client } = await import('../helpers.js');
    const anon = new Client(env.app);
    const qs = ['', '?technicalRole=backend', '?projectType=monolith&technicalRole=data_ai', '?q=Norma%201', '?page=2&pageSize=5'];
    const batch = 100;
    for (let i = 0; i < 2000; i += batch) {
      await Promise.all(Array.from({ length: batch }, (_, j) => timed('GET /norms', () => anon.get(`/norms${qs[(i + j) % qs.length]}`))));
    }
    expect(statuses.get(500)).toBeUndefined();
    expect(percentile(samples.get('GET /norms')!, 95)).toBeLessThan(2000);
  }, 300_000);

  it('ráfaga de logins concurrentes (Argon2id) no degrada a errores', async () => {
    const users = await Promise.all(Array.from({ length: 40 }, () => makeUser(env, 'student')));
    const { Client } = await import('../helpers.js');
    const res = await Promise.all(users.map((u) => timed('POST /auth/login', () => new Client(env.app).post('/auth/login', { email: u.user.email, password: 'contraseña-segura-123' }))));
    expect(res.every((r) => r.statusCode === 200)).toBe(true);
  }, 300_000);
});
