import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, requireAuth } from '../context.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { assertClassActive, assignmentAccess, classAccess } from '../lib/access.js';
import { idParams, isoDate, pagination, parse, requireNonEmpty, uuid } from '../lib/validation.js';
import { iso, offset, pageOf } from '../lib/util.js';
import { serializePolicy } from './serializers.js';

const Policy = z.strictObject({
  passingScore: z.number().min(0).max(100).multipleOf(0.01),
  maxAttempts: z.number().int().min(1).max(1000).nullable(),
  gradeStrategy: z.enum(['best', 'latest']),
  gradingMode: z.enum(['automatic', 'manual']),
  feedbackRelease: z.enum(['after_grading', 'after_close']),
  required: z.boolean(),
});
const AssignmentInput = z.strictObject({
  moduleId: uuid,
  contentVersionId: uuid,
  position: z.number().int().min(1).max(10000),
  opensAt: isoDate.nullable(),
  dueAt: isoDate.nullable(),
  policy: Policy,
});
const AssignmentUpdate = z.strictObject({
  position: z.number().int().min(1).max(10000).optional(),
  opensAt: isoDate.nullable().optional(),
  dueAt: isoDate.nullable().optional(),
  policy: Policy.optional(),
  status: z.enum(['draft', 'published', 'archived']).optional(),
});
const ListQuery = z.strictObject({
  ...pagination,
  moduleId: uuid.optional(),
  status: z.enum(['draft', 'published', 'archived']).optional(),
});

function checkDates(opensAt: Date | null, dueAt: Date | null, feedbackRelease: string) {
  if (opensAt && dueAt && dueAt <= opensAt) {
    throw unprocessable('La fecha de cierre debe ser posterior a la apertura.', [{ field: 'dueAt', issue: 'Debe ser posterior a opensAt' }]);
  }
  if (feedbackRelease === 'after_close' && !dueAt) {
    throw unprocessable('after_close requiere fecha de cierre.', [{ field: 'dueAt', issue: 'Obligatorio con after_close' }]);
  }
}

export function serializeAssignment(a: any, extra: Record<string, unknown> = {}) {
  return {
    id: a.id,
    classId: a.class_id,
    moduleId: a.module_id,
    contentVersionId: a.content_version_id,
    content: { id: a.content_id, type: a.content_type, title: a.content_title, version: a.content_version },
    position: a.position,
    status: a.status,
    opensAt: iso(a.opens_at),
    dueAt: iso(a.due_at),
    policy: serializePolicy(a),
    createdAt: iso(a.created_at),
    ...extra,
  };
}

const ASSIGNMENT_SELECT = `
  SELECT a.*, c.type AS content_type, cv.title AS content_title, cv.version AS content_version, cv.content_id
    FROM assignment a
    JOIN content_version cv ON cv.id = a.content_version_id
    JOIN content c ON c.id = cv.content_id`;

/** Hay trabajo iniciado: la política y las fechas quedan congeladas. */
async function isFrozen(db: { one: Function }, assignmentId: string): Promise<boolean> {
  const r = await (db as any).one(
    `SELECT EXISTS (SELECT 1 FROM attempt WHERE assignment_id = $1)
         OR EXISTS (SELECT 1 FROM lesson_completion WHERE assignment_id = $1) AS frozen`,
    [assignmentId],
  );
  return r.frozen;
}

export function windowState(a: { opens_at: Date | null; due_at: Date | null }, now = new Date()) {
  if (a.opens_at && now < new Date(a.opens_at)) return 'not_open' as const;
  if (a.due_at && now >= new Date(a.due_at)) return 'closed' as const;
  return 'open' as const;
}

export default async function assignmentRoutes(app: FastifyInstance) {
  const ctx = app.ctx;

  app.get('/classes/:classId/assignments', async (req) => {
    const u = requireAuth(req);
    const { classId } = parse(idParams('classId'), req.params);
    const q = parse(ListQuery, req.query);
    const acc = await classAccess(ctx.db, req, u, classId, 'member');
    const params: unknown[] = [classId];
    let where = `a.class_id = $1`;
    const status = acc.canManage ? q.status : 'published';
    if (status) {
      params.push(status);
      where += ` AND a.status = $${params.length}`;
    }
    if (q.moduleId) {
      params.push(q.moduleId);
      where += ` AND a.module_id = $${params.length}`;
    }
    const total = await ctx.db.one(`SELECT count(*) AS n FROM assignment a WHERE ${where}`, params);
    const rows = await ctx.db.query(
      `${ASSIGNMENT_SELECT} JOIN module m ON m.id = a.module_id
        WHERE ${where} ORDER BY m.position, m.id, a.position, a.id LIMIT ${q.pageSize} OFFSET ${offset(q.page, q.pageSize)}`,
      params,
    );
    // Solo metadatos: nunca cuerpo, preguntas ni soluciones en el listado.
    const now = new Date();
    return pageOf(rows.map((a) => serializeAssignment(a, { window: windowState(a, now) })), total.n, q.page, q.pageSize);
  });

  app.post('/classes/:classId/assignments', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { classId } = parse(idParams('classId'), req.params);
    const input = parse(AssignmentInput, req.body);
    checkDates(input.opensAt, input.dueAt, input.policy.feedbackRelease);
    const row = await ctx.db.tx(async (tx) => {
      const { cls } = await classAccess(tx, req, u, classId, 'manage', { lock: true });
      assertClassActive(cls);
      const mod = await tx.one(`SELECT id FROM module WHERE id = $1 AND class_id = $2 AND status = 'active'`, [input.moduleId, classId]);
      if (!mod) throw unprocessable('El módulo no pertenece a la clase o está archivado.', [{ field: 'moduleId', issue: 'Inválido' }]);
      // Profesor solo asigna contenido propio publicado (admin: cualquiera publicado).
      const cv = await tx.one(
        `SELECT cv.id, c.owner_id, c.status FROM content_version cv JOIN content c ON c.id = cv.content_id WHERE cv.id = $1 FOR SHARE OF c`,
        [input.contentVersionId],
      );
      if (!cv || (u.role !== 'admin' && cv.owner_id !== u.id)) {
        throw unprocessable('Versión de contenido no disponible.', [{ field: 'contentVersionId', issue: 'Inexistente o ajena' }]);
      }
      if (cv.status !== 'published') {
        throw conflict('CONTENT_NOT_PUBLISHED', 'Solo se puede asignar contenido publicado.', [{ field: 'contentVersionId', issue: 'No publicado' }]);
      }
      const p = input.policy;
      const a = await tx.one(
        `INSERT INTO assignment (class_id, module_id, content_version_id, position, opens_at, due_at,
                                 passing_score, max_attempts, grade_strategy, grading_mode, feedback_release, required)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [classId, input.moduleId, input.contentVersionId, input.position, input.opensAt, input.dueAt,
         p.passingScore, p.maxAttempts, p.gradeStrategy, p.gradingMode, p.feedbackRelease, p.required],
      );
      await audit(tx, req, 'assignment_create', 'assignment', a.id);
      return tx.one(`${ASSIGNMENT_SELECT} WHERE a.id = $1`, [a.id]);
    });
    return reply.status(201).send(serializeAssignment(row));
  });

  app.patch('/assignments/:assignmentId', async (req) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { assignmentId } = parse(idParams('assignmentId'), req.params);
    const input = parse(AssignmentUpdate, req.body);
    requireNonEmpty(input);
    const row = await ctx.db.tx(async (tx) => {
      const { a, cls } = await assignmentAccess(tx, req, u, assignmentId, 'manage', { lock: true });
      assertClassActive(cls);
      const touchesPolicy = input.policy !== undefined || input.opensAt !== undefined || input.dueAt !== undefined;
      if (touchesPolicy && (await isFrozen(tx, assignmentId))) {
        throw conflict('POLICY_FROZEN', 'La política y las fechas quedan congeladas tras el primer intento o finalización; cree una nueva asignación.');
      }
      if (input.status === 'draft' && a.status !== 'draft' && (await isFrozen(tx, assignmentId))) {
        throw conflict('POLICY_FROZEN', 'No se puede retirar la publicación de una actividad con trabajo iniciado.');
      }
      if (a.status === 'archived' && input.status && input.status !== 'archived') {
        const mod = await tx.one(`SELECT status FROM module WHERE id = $1`, [a.module_id]);
        if (mod.status !== 'active') throw conflict('MODULE_ARCHIVED', 'El módulo está archivado.');
      }
      const opensAt = input.opensAt !== undefined ? input.opensAt : a.opens_at;
      const dueAt = input.dueAt !== undefined ? input.dueAt : a.due_at;
      const p = input.policy ?? {
        passingScore: a.passing_score,
        maxAttempts: a.max_attempts,
        gradeStrategy: a.grade_strategy,
        gradingMode: a.grading_mode,
        feedbackRelease: a.feedback_release,
        required: a.required,
      };
      checkDates(opensAt, dueAt, p.feedbackRelease);
      const status = input.status ?? a.status;
      if (status === 'published' && a.status !== 'published') {
        const mod = await tx.one(`SELECT status FROM module WHERE id = $1`, [a.module_id]);
        if (mod.status !== 'active') throw conflict('MODULE_ARCHIVED', 'El módulo está archivado.');
        if (dueAt && new Date(dueAt) <= new Date()) {
          throw unprocessable('No se puede publicar una actividad ya vencida.', [{ field: 'dueAt', issue: 'En el pasado' }]);
        }
      }
      await tx.query(
        `UPDATE assignment SET position = $2, opens_at = $3, due_at = $4, passing_score = $5, max_attempts = $6,
                grade_strategy = $7, grading_mode = $8, feedback_release = $9, required = $10, status = $11
          WHERE id = $1`,
        [assignmentId, input.position ?? a.position, opensAt, dueAt, p.passingScore, p.maxAttempts,
         p.gradeStrategy, p.gradingMode, p.feedbackRelease, p.required, status],
      );
      if (status !== a.status) await audit(tx, req, `assignment_${status}`, 'assignment', assignmentId);
      return tx.one(`${ASSIGNMENT_SELECT} WHERE a.id = $1`, [assignmentId]);
    });
    return serializeAssignment(row);
  });

  app.get('/assignments/:assignmentId', async (req) => {
    const u = requireAuth(req);
    const { assignmentId } = parse(idParams('assignmentId'), req.params);
    const { a, canManage } = await assignmentAccess(ctx.db, req, u, assignmentId, 'member');
    const now = new Date();
    const win = windowState(a, now);
    // Estudiante: requiere publicación y apertura.
    if (!canManage && win === 'not_open') throw notFound();
    const v = await ctx.db.one(`SELECT title, body, source_urls, questions FROM content_version WHERE id = $1`, [a.content_version_id]);
    const extra: Record<string, unknown> = {
      window: win,
      body: v.body,
      sources: v.source_urls,
      // Proyección pública: preguntas sin answerKeys ni respuestas correctas.
      questions: v.questions,
    };
    if (!canManage) {
      if (a.content_type === 'lesson') {
        const c = await ctx.db.one(`SELECT completed_at FROM lesson_completion WHERE assignment_id = $1 AND student_id = $2`, [assignmentId, u.id]);
        extra.completedAt = iso(c?.completed_at);
      } else {
        const st = await ctx.db.one(
          `SELECT count(*) AS used, (SELECT id FROM attempt WHERE assignment_id = $1 AND student_id = $2 AND status = 'in_progress') AS open_attempt_id
             FROM attempt WHERE assignment_id = $1 AND student_id = $2`,
          [assignmentId, u.id],
        );
        extra.attemptsUsed = st.used;
        extra.openAttemptId = st.open_attempt_id;
      }
    }
    return serializeAssignment(a, extra);
  });

  app.post('/assignments/:assignmentId/completion', async (req) => {
    const u = requireAuth(req, ['student']);
    const { assignmentId } = parse(idParams('assignmentId'), req.params);
    return ctx.db.tx(async (tx) => {
      const { a, cls } = await assignmentAccess(tx, req, u, assignmentId, 'member');
      if (a.content_type !== 'lesson') throw conflict('NOT_A_LESSON', 'Solo las lecciones se completan; use intentos para evaluaciones.');
      const existing = await tx.one(`SELECT completed_at FROM lesson_completion WHERE assignment_id = $1 AND student_id = $2`, [assignmentId, u.id]);
      if (existing) return { assignmentId, completedAt: iso(existing.completed_at) }; // idempotente
      assertClassActive(cls);
      if (windowState(a) !== 'open') throw conflict('WINDOW_CLOSED', 'La actividad no está abierta.');
      const row = await tx.one(
        `INSERT INTO lesson_completion (assignment_id, class_id, student_id) VALUES ($1,$2,$3)
         ON CONFLICT (assignment_id, student_id) DO UPDATE SET completed_at = lesson_completion.completed_at
         RETURNING completed_at`,
        [assignmentId, a.class_id, u.id],
      );
      return { assignmentId, completedAt: iso(row.completed_at) };
    });
  });
}
