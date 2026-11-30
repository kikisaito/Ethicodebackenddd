import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { Db } from '../../src/db.js';
import { MemoryMailer } from '../../src/lib/mailer.js';
import { createLimiters } from '../../src/lib/rateLimit.js';
import { migrate } from '../../scripts/migrate.js';
import { Client, createUserDirect, ORIGIN } from '../helpers.js';

export const PW = 'contraseña-segura-123';
export const SRC = { label: 'LFPDPPP (DOF)', url: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LFPDPPP.pdf' };

/**
 * PostgreSQL 16 real (binarios embebidos) para que la concurrencia sea real:
 * varias conexiones, bloqueos de fila e índices únicos compitiendo de verdad.
 */
export async function setupReal(opts: { poolMax?: number; limiterScale?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ethicode-pg-'));
  const port = 55000 + Math.floor(Math.random() * 5000);
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: 'postgres', port, persistent: false, initdbFlags: ['--encoding=UTF8', '--no-locale'], onLog: () => {}, onError: () => {} });
  await pg.initialise();
  await pg.start();
  const url = `postgres://postgres:postgres@127.0.0.1:${port}/postgres`;
  await migrate(url, () => {});
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: url,
    APP_ORIGIN: ORIGIN,
    TOKEN_SECRET: 'stress-secret-stress-secret-stress-1234',
    LOG_LEVEL: 'silent',
  } as any);
  const db = new Db({ connectionString: url, ssl: false, max: opts.poolMax ?? 20 });
  const mailer = new MemoryMailer();
  const app = await buildApp({ config, db, mailer, limiters: createLimiters(opts.limiterScale ?? 1000) });
  await app.ready();
  return {
    app,
    db,
    mailer,
    async close() {
      await app.close();
      await db.close();
      await pg.stop().catch(() => undefined);
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* Windows puede retener archivos un momento */
      }
    },
  };
}
export type RealEnv = Awaited<ReturnType<typeof setupReal>>;

let seq = 0;
export async function makeUser(env: RealEnv, role: 'student' | 'teacher' | 'admin', prefix = role) {
  const email = `${prefix}${++seq}-${Date.now()}@stress.test`;
  await createUserDirect(env.db, { email, name: `${prefix} ${seq}`, role, password: PW });
  return new Client(env.app).login(email, PW);
}

export function quizBody(title: string, n = 3) {
  const ids = Array.from({ length: n }, (_, i) => `q${i + 1}`);
  return {
    type: 'quiz',
    title,
    body: 'Caso de estudio.',
    sources: [SRC],
    questions: ids.map((id) => ({ id, type: 'single_choice', prompt: `Pregunta ${id}`, points: 1, options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }] })),
    answerKeys: ids.map((id) => ({ questionId: id, type: 'single_choice', correctOptionId: 'a', explanation: 'Explicación', source: SRC })),
  };
}

export const POLICY = { passingScore: 70, maxAttempts: 3, gradeStrategy: 'best', gradingMode: 'automatic', feedbackRelease: 'after_grading', required: true };

/** Clase con módulo, cuestionario publicado y asignación publicada, más N alumnos inscritos. */
export async function makeWorld(env: RealEnv, students: number, policy: Record<string, unknown> = POLICY) {
  const teacher = await makeUser(env, 'teacher');
  const cls = (await teacher.post('/classes', { name: `Clase ${seq}` })).json();
  const mod = (await teacher.post(`/classes/${cls.id}/modules`, { title: 'Módulo 1', position: 1 })).json();
  const content = (await teacher.post('/contents', quizBody(`Quiz ${seq}-${Math.random()}`))).json();
  await teacher.patch(`/contents/${content.id}`, { status: 'published' });
  const asg = (
    await teacher.post(`/classes/${cls.id}/assignments`, {
      moduleId: mod.id,
      contentVersionId: content.latestVersionId,
      position: 1,
      opensAt: null,
      dueAt: null,
      policy,
    })
  ).json();
  await teacher.patch(`/assignments/${asg.id}`, { status: 'published' });
  const code = (await teacher.post(`/classes/${cls.id}/invitation`)).json().code;
  const studs: Client[] = [];
  for (let i = 0; i < students; i++) {
    const s = await makeUser(env, 'student');
    const j = await s.post('/classes/join', { code });
    if (j.statusCode !== 201) throw new Error(`join ${j.statusCode} ${j.body}`);
    studs.push(s);
  }
  return { teacher, classId: cls.id as string, moduleId: mod.id as string, contentId: content.id as string, versionId: content.latestVersionId as string, assignmentId: asg.id as string, code, students: studs };
}

export function statusCounts(results: { statusCode: number }[]) {
  return results.reduce<Record<number, number>>((acc, r) => ((acc[r.statusCode] = (acc[r.statusCode] ?? 0) + 1), acc), {});
}

export function percentile(values: number[], p: number) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}
