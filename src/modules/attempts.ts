import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit, requireAuth, type AuthUser } from '../context.js';
import { isUniqueViolation, type DbLike } from '../db.js';
import { conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { assertClassActive, assignmentAccess, classAccess } from '../lib/access.js';
import { Answer, validateAnswers, type AnswerKeyT, type QuestionT } from '../lib/contentSchema.js';
import {
  autoGrade,
  isReleased,
  manualFeedbackTemplate,
  requiresManual,
  unansweredQuestions,
} from '../lib/grading.js';
import { idempotent } from '../lib/idempotency.js';
import { httpsUrl, idParams, nonEmpty, pagination, parse, uuid } from '../lib/validation.js';
import { iso, offset, pageOf } from '../lib/util.js';
import { windowState } from './assignments.js';

const SaveAnswers = z.strictObject({ revision: z.number().int().min(0), answers: z.array(Answer).max(50) });
const Submit = z.strictObject({ revision: z.number().int().min(0) });
const FeedbackItem = z.strictObject({
  questionId: z.string().min(1).max(40),
  correct: z.boolean().nullable(),
  pointsEarned: z.number().min(0),
  pointsPossible: z.number().positive(),
  explanation: nonEmpty(4000),
  source: z.strictObject({ label: nonEmpty(300), url: httpsUrl }),
});
const Grade = z.strictObject({
  revision: z.number().int().min(0),
  score: z.number().min(0).max(100).multipleOf(0.01),
  comment: nonEmpty(4000),
  feedback: z.array(FeedbackItem).max(50).optional(),
});
const ReviewRequest = z.strictObject({ reason: nonEmpty(2000) });
const ListQuery = z.strictObject({
  ...pagination,
  studentId: uuid.optional(),
  status: z.enum(['in_progress', 'submitted', 'graded']).optional(),
});

/** Proyección de intento; para el alumno oculta nota y feedback hasta su liberación. */
export function serializeAttempt(at: any, a: any, opts: { canManage: boolean; withAnswers: boolean }, now = new Date()) {
  const released = isReleased(at, a, now);
  const visible = opts.canManage || released;
  return {
    id: at.id,
    assignmentId: at.assignment_id,
    classId: at.class_id,
    student: { id: at.student_id, name: at.student_name },
    number: at.number,
    status: at.status,
    revision: at.revision,
    ...(opts.withAnswers ? { answers: at.answers } : {}),
    feedbackReleased: released,
    score: visible ? at.score : null,
    passed: visible && at.score !== null ? at.score >= a.passing_score : null,
    teacherComment: visible ? at.teacher_comment : null,
    ...(opts.withAnswers ? { feedback: visible ? at.feedback : [] } : {}),
    openReviewRequest: at.open_review_request ?? false,
    startedAt: iso(at.started_at),
    submittedAt: iso(at.submitted_at),
    gradedAt: iso(at.graded_at),
  };
}

const ATTEMPT_SELECT = `
  SELECT t.*, u.name AS student_name,
         EXISTS (SELECT 1 FROM review_request r WHERE r.attempt_id = t.id AND r.resolved_at IS NULL) AS open_review_request
    FROM attempt t JOIN app_user u ON u.id = t.student_id`;

/** Resuelve intento → actividad → clase. El alumno solo ve los suyos con inscripción activa. */
async function attemptAccess(db: DbLike, req: FastifyRequest, u: AuthUser, attemptId: string, opts: { lock?: boolean } = {}) {
  const at = await db.one(`${ATTEMPT_SELECT} WHERE t.id = $1 ${opts.lock ? 'FOR UPDATE OF t' : ''}`, [attemptId]);
  if (!at) throw notFound();
  if (u.role === 'student' && at.student_id !== u.id) throw notFound();
  const access = await classAccess(db, req, u, at.class_id, 'member');
  if (!access.canManage && at.student_id !== u.id) throw notFound();
  const a = await db.one(
    `SELECT a.*, c.type AS content_type, cv.questions, cv.answer_keys
       FROM assignment a JOIN content_version cv ON cv.id = a.content_version_id JOIN content c ON c.id = cv.content_id
      WHERE a.id = $1`,
    [at.assignment_id],
  );
  return { at, a, ...access };
}

function revisionConflict(current: number) {
  return conflict('REVISION_MISMATCH', 'El intento fue modificado en otra sesión; recargue antes de continuar.', [
    { field: 'revision', issue: `Revisión actual: ${current}` },
  ]);
}

export default async function attemptRoutes(app: FastifyInstance) {
  const ctx = app.ctx;

  app.post('/assignments/:assignmentId/attempts', async (req, reply) => {
    const u = requireAuth(req, ['student']);
    const { assignmentId } = parse(idParams('assignmentId'), req.params);
    return idempotent(req, reply, u.id, async (tx) => {
      const { a, cls } = await assignmentAccess(tx, req, u, assignmentId, 'member');
      if (a.content_type === 'lesson') throw conflict('NOT_AN_EVALUATION', 'Las lecciones no tienen intentos.');
      assertClassActive(cls);
      // Bloqueo por inscripción y actividad para aplicar maxAttempts sin carreras.
      const enr = await tx.one(`SELECT status FROM enrollment WHERE class_id = $1 AND student_id = $2 FOR UPDATE`, [a.class_id, u.id]);
      if (enr?.status !== 'active') throw notFound();
      const locked = await tx.one(`SELECT status, max_attempts, opens_at, due_at FROM assignment WHERE id = $1 FOR SHARE`, [assignmentId]);
      if (locked.status !== 'published') throw notFound();
      if (windowState(locked) !== 'open') throw conflict('WINDOW_CLOSED', 'La actividad no admite nuevos intentos fuera de su ventana.');
      const stats = await tx.one(
        `SELECT count(*) AS used, (SELECT id FROM attempt WHERE assignment_id = $1 AND student_id = $2 AND status = 'in_progress') AS open_id
           FROM attempt WHERE assignment_id = $1 AND student_id = $2`,
        [assignmentId, u.id],
      );
      if (stats.open_id) {
        throw conflict('ATTEMPT_OPEN', 'Ya tiene un intento abierto; retómelo desde el listado.', [{ field: 'attemptId', issue: stats.open_id }]);
      }
      if (locked.max_attempts !== null && stats.used >= locked.max_attempts) {
        throw conflict('ATTEMPTS_EXHAUSTED', 'Ha agotado el número de intentos permitido.');
      }
      let row;
      try {
        row = await tx.savepoint(() =>
          tx.one(
            `INSERT INTO attempt (assignment_id, class_id, student_id, number) VALUES ($1,$2,$3,$4) RETURNING id`,
            [assignmentId, a.class_id, u.id, stats.used + 1],
          ),
        );
      } catch (err) {
        if (isUniqueViolation(err)) throw conflict('ATTEMPT_OPEN', 'Ya existe un intento abierto o concurrente.');
        throw err;
      }
      const at = await tx.one(`${ATTEMPT_SELECT} WHERE t.id = $1`, [row!.id]);
      return { status: 201, body: serializeAttempt(at, a, { canManage: false, withAnswers: true }) };
    });
  });

  app.get('/assignments/:assignmentId/attempts', async (req) => {
    const u = requireAuth(req);
    const { assignmentId } = parse(idParams('assignmentId'), req.params);
    const q = parse(ListQuery, req.query);
    const { a, canManage } = await assignmentAccess(ctx.db, req, u, assignmentId, 'member');
    if (!canManage && q.studentId && q.studentId !== u.id) {
      throw forbidden('No puede consultar intentos de otros alumnos.', 'FILTER_FORBIDDEN');
    }
    const params: unknown[] = [assignmentId];
    let where = `t.assignment_id = $1`;
    const studentId = canManage ? q.studentId : u.id;
    if (studentId) {
      params.push(studentId);
      where += ` AND t.student_id = $${params.length}`;
    }
    if (q.status) {
      params.push(q.status);
      where += ` AND t.status = $${params.length}`;
    }
    // Bandeja de revisión: entregas más antiguas primero.
    const order = q.status === 'submitted' ? 't.submitted_at ASC, t.id' : 't.started_at DESC, t.id';
    const total = await ctx.db.one(`SELECT count(*) AS n FROM attempt t WHERE ${where}`, params);
    const rows = await ctx.db.query(
      `${ATTEMPT_SELECT} WHERE ${where} ORDER BY ${order} LIMIT ${q.pageSize} OFFSET ${offset(q.page, q.pageSize)}`,
      params,
    );
    const now = new Date();
    return pageOf(rows.map((at) => serializeAttempt(at, a, { canManage, withAnswers: false }, now)), total.n, q.page, q.pageSize);
  });

  app.get('/attempts/:attemptId', async (req) => {
    const u = requireAuth(req);
    const { attemptId } = parse(idParams('attemptId'), req.params);
    const { at, a, canManage } = await attemptAccess(ctx.db, req, u, attemptId);
    const history = canManage
      ? await ctx.db.query(
          `SELECT id, grader_id, score, comment, created_at FROM grade_revision WHERE attempt_id = $1 ORDER BY created_at, id`,
          [attemptId],
        )
      : [];
    return {
      ...serializeAttempt(at, a, { canManage, withAnswers: true }),
      ...(canManage
        ? { gradeHistory: history.map((h) => ({ id: h.id, graderId: h.grader_id, score: h.score, comment: h.comment, createdAt: iso(h.created_at) })) }
        : {}),
    };
  });

  app.put('/attempts/:attemptId/answers', async (req) => {
    const u = requireAuth(req, ['student']);
    const { attemptId } = parse(idParams('attemptId'), req.params);
    const input = parse(SaveAnswers, req.body);
    return ctx.db.tx(async (tx) => {
      const { at, a, cls } = await attemptAccess(tx, req, u, attemptId, { lock: true });
      if (at.student_id !== u.id) throw notFound();
      if (at.status !== 'in_progress') throw conflict('ATTEMPT_CLOSED', 'El intento ya fue enviado; las respuestas no cambian.');
      assertClassActive(cls);
      if (windowState(a) !== 'open') throw conflict('WINDOW_CLOSED', 'La actividad está fuera de su ventana.');
      if (input.revision !== at.revision) throw revisionConflict(at.revision);
      validateAnswers(a.questions as QuestionT[], input.answers);
      await tx.query(`UPDATE attempt SET answers = $2, revision = revision + 1 WHERE id = $1`, [attemptId, JSON.stringify(input.answers)]);
      const updated = await tx.one(`${ATTEMPT_SELECT} WHERE t.id = $1`, [attemptId]);
      return serializeAttempt(updated, a, { canManage: false, withAnswers: true });
    });
  });

  app.post('/attempts/:attemptId/submit', async (req, reply) => {
    const u = requireAuth(req, ['student']);
    const { attemptId } = parse(idParams('attemptId'), req.params);
    // La comprobación de repetición (idempotencia) precede a la validación de revision.
    return idempotent(req, reply, u.id, async (tx) => {
      const input = parse(Submit, req.body);
      const { at, a, cls } = await attemptAccess(tx, req, u, attemptId, { lock: true });
      if (at.student_id !== u.id) throw notFound();
      if (at.status !== 'in_progress') throw conflict('ATTEMPT_CLOSED', 'El intento ya fue enviado.');
      assertClassActive(cls);
      // v1: sin autoenvío; vencido → 409.
      if (windowState(a) !== 'open') throw conflict('WINDOW_CLOSED', 'La fecha de cierre ya pasó; el intento no puede enviarse.');
      if (input.revision !== at.revision) throw revisionConflict(at.revision);

      const questions = a.questions as QuestionT[];
      const keys = a.answer_keys as AnswerKeyT[];
      const missing = unansweredQuestions(questions, at.answers);
      if (missing.length) {
        const privacy = missing.find((q) => q.type === 'privacy_analysis');
        throw unprocessable(
          privacy ? 'Debe seleccionar una postura para continuar.' : 'Responda todas las preguntas antes de enviar.',
          missing.map((q) => ({ field: `answers.${q.id}`, issue: 'Sin respuesta' })),
          'ANSWERS_INCOMPLETE',
        );
      }
      const auto = a.grading_mode === 'automatic' && !requiresManual(questions);
      if (auto) {
        // Envío y corrección automática en la misma transacción.
        const { score, feedback } = autoGrade(questions, keys, at.answers);
        await tx.query(
          `UPDATE attempt SET status = 'graded', score = $2, feedback = $3, submitted_at = now(), graded_at = now(), revision = revision + 1
            WHERE id = $1`,
          [attemptId, score, JSON.stringify(feedback)],
        );
        await tx.query(`INSERT INTO grade_revision (attempt_id, grader_id, score, comment, feedback) VALUES ($1, NULL, $2, $3, $4)`, [
          attemptId,
          score,
          'Calificación automática',
          JSON.stringify(feedback),
        ]);
      } else {
        await tx.query(`UPDATE attempt SET status = 'submitted', submitted_at = now(), revision = revision + 1 WHERE id = $1`, [attemptId]);
      }
      const updated = await tx.one(`${ATTEMPT_SELECT} WHERE t.id = $1`, [attemptId]);
      return { status: 200, body: serializeAttempt(updated, a, { canManage: false, withAnswers: true }) };
    });
  });

  app.put('/attempts/:attemptId/grade', async (req) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { attemptId } = parse(idParams('attemptId'), req.params);
    const input = parse(Grade, req.body);
    return ctx.db.tx(async (tx) => {
      const { at, a, canManage, cls } = await attemptAccess(tx, req, u, attemptId, { lock: true });
      if (!canManage) throw notFound();
      assertClassActive(cls);
      if (at.status === 'in_progress') throw conflict('ATTEMPT_NOT_SUBMITTED', 'Solo se califican intentos enviados.');
      if (input.revision !== at.revision) throw revisionConflict(at.revision);
      const questions = a.questions as QuestionT[];
      let feedback = input.feedback;
      if (feedback) {
        const ids = new Set(questions.map((q) => q.id));
        const bad = feedback.findIndex((f) => !ids.has(f.questionId));
        if (bad >= 0) throw unprocessable('Feedback con pregunta inexistente.', [{ field: `feedback.${bad}.questionId`, issue: 'Inexistente' }]);
      } else {
        feedback = at.feedback?.length ? at.feedback : manualFeedbackTemplate(questions, a.answer_keys as AnswerKeyT[]);
      }
      await tx.query(
        `UPDATE attempt SET status = 'graded', score = $2, teacher_comment = $3, feedback = $4, graded_at = now(), revision = revision + 1
          WHERE id = $1`,
        [attemptId, input.score, input.comment, JSON.stringify(feedback)],
      );
      await tx.query(`INSERT INTO grade_revision (attempt_id, grader_id, score, comment, feedback) VALUES ($1,$2,$3,$4,$5)`, [
        attemptId,
        u.id,
        input.score,
        input.comment,
        JSON.stringify(feedback),
      ]);
      // Publicar una revisión resuelve la solicitud pendiente.
      await tx.query(`UPDATE review_request SET resolved_at = now() WHERE attempt_id = $1 AND resolved_at IS NULL`, [attemptId]);
      await audit(tx, req, 'grade_publish', 'attempt', attemptId);
      const updated = await tx.one(`${ATTEMPT_SELECT} WHERE t.id = $1`, [attemptId]);
      return serializeAttempt(updated, a, { canManage: true, withAnswers: true });
    });
  });

  app.post('/attempts/:attemptId/review-request', async (req, reply) => {
    const u = requireAuth(req, ['student']);
    const { attemptId } = parse(idParams('attemptId'), req.params);
    const { reason } = parse(ReviewRequest, req.body);
    const row = await ctx.db.tx(async (tx) => {
      const { at, a, cls } = await attemptAccess(tx, req, u, attemptId, { lock: true });
      if (at.student_id !== u.id) throw notFound();
      assertClassActive(cls);
      if (!isReleased(at, a)) throw conflict('ATTEMPT_NOT_GRADED', 'Solo se puede solicitar revisión de una calificación publicada.');
      try {
        return await tx.savepoint(() =>
          tx.one(`INSERT INTO review_request (attempt_id, reason) VALUES ($1,$2) RETURNING *`, [attemptId, reason]),
        );
      } catch (err) {
        if (isUniqueViolation(err, 'review_request_one_open_idx')) {
          throw conflict('REVIEW_ALREADY_OPEN', 'Ya existe una solicitud de revisión abierta para este intento.');
        }
        throw err;
      }
    });
    return reply.status(201).send({ id: row.id, attemptId, reason: row.reason, resolvedAt: null, createdAt: iso(row.created_at) });
  });
}
