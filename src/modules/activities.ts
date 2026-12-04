import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, requireAuth } from '../context.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { assertClassActive, classAccess, assignmentAccess } from '../lib/access.js';
import { idempotent } from '../lib/idempotency.js';
import { autoGrade } from '../lib/grading.js';
import { idParams, nonEmpty, pagination, parse, requireNonEmpty, httpsUrl, isoDate } from '../lib/validation.js';
import { iso, offset, pageOf, titleKey } from '../lib/util.js';
import { isUniqueViolation } from '../db.js';

const OptionIn = z.strictObject({ id: z.string().min(1).max(40), text: nonEmpty(1000) });
const QuestionInSingle = z.strictObject({
  id: z.string().min(1).max(40).optional(),
  type: z.literal('single_choice'),
  prompt: nonEmpty(4000),
  points: z.number().positive().max(100).default(1),
  options: z.array(OptionIn).min(2).max(8),
  correctOptionId: z.string().min(1).max(40),
  hint: z.string().trim().max(2000).optional(),
  explanation: z.string().trim().max(4000).optional(),
});
const QuestionInCode = z.strictObject({
  id: z.string().min(1).max(40).optional(),
  type: z.literal('code_choice'),
  language: z.enum(['code', 'pseudocode']),
  snippet: z.string().min(1).max(20000),
  prompt: nonEmpty(4000),
  points: z.number().positive().max(100).default(1),
  options: z.array(OptionIn).min(2).max(8),
  correctOptionId: z.string().min(1).max(40),
  hint: z.string().trim().max(2000).optional(),
  explanation: z.string().trim().max(4000).optional(),
});
const ActivityInputSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('announcement'),
    title: nonEmpty(200),
    body: z.string().trim().min(1).max(20000),
    links: z.array(z.strictObject({ label: nonEmpty(200), url: httpsUrl })).max(20).optional(),
    status: z.enum(['published', 'draft']).default('published'),
  }),
  z.strictObject({
    type: z.literal('quiz'),
    title: nonEmpty(200),
    description: z.string().trim().max(4000).optional(),
    dueAt: isoDate.nullable().optional(),
    maxAttempts: z.number().int().min(1).max(1000).nullable().optional(),
    passingScore: z.number().min(0).max(100).multipleOf(0.01).default(70),
    status: z.enum(['published', 'draft']).default('published'),
    questions: z.array(z.union([QuestionInSingle, QuestionInCode])).min(1).max(50),
  }),
]);

const AnnouncementUpdateSchema = z.strictObject({
  title: nonEmpty(200).optional(),
  body: z.string().trim().min(1).max(20000).optional(),
  links: z.array(z.strictObject({ label: nonEmpty(200), url: httpsUrl })).max(20).optional(),
  status: z.enum(['draft', 'published', 'archived']).optional(),
});

const QuizUpdateSchema = z.strictObject({
  title: nonEmpty(200).optional(),
  description: z.string().trim().max(4000).optional(),
  dueAt: isoDate.nullable().optional(),
  maxAttempts: z.number().int().min(1).max(1000).nullable().optional(),
  passingScore: z.number().min(0).max(100).multipleOf(0.01).optional(),
  status: z.enum(['draft', 'published', 'archived']).optional(),
  questions: z.array(z.union([QuestionInSingle, QuestionInCode])).min(1).max(50).optional(),
});

const ActivityListQuery = z.strictObject({ ...pagination });

async function ensureDefaultModule(tx: any, classId: string) {
  const existing = await tx.one(`SELECT id FROM module WHERE class_id = $1 AND is_default = true`, [classId]);
  if (existing) return existing.id;
  const mod = await tx.one(
    `INSERT INTO module (class_id, title, description, position, is_default) VALUES ($1,$2,$3,$4,true) RETURNING id`,
    [classId, 'Actividades', 'Modulo por defecto para actividades', 1],
  );
  return mod.id;
}

function mapQuizQuestionsToContent(questions: any[]) {
  const qs = questions.map((q: any, idx: number) => ({
    id: q.id || `q${idx + 1}`,
    type: q.type,
    prompt: q.prompt,
    points: q.points ?? 1,
    ...(q.type === 'code_choice' ? { language: q.language, snippet: q.snippet } : {}),
    options: q.options,
    ...(q.hint ? { hint: q.hint } : {}),
    ...(q.explanation ? { explanation: q.explanation } : {}),
  }));
  const keys = questions.map((q: any, idx: number) => {
    const qid = q.id || `q${idx + 1}`;
    return {
      questionId: qid,
      type: q.type,
      correctOptionId: q.correctOptionId,
      explanation: q.explanation || '',
      source: { label: 'Profesor', url: 'https://example.com' },
    };
  });
  return { qs, keys };
}

function parseAnnouncementBody(raw: string): { text: string; links: any[] } {
  try {
    const payload = JSON.parse(raw || '{}');
    return {
      text: typeof payload.text === 'string' ? payload.text : '',
      links: Array.isArray(payload.links) ? payload.links : [],
    };
  } catch {
    return { text: raw || '', links: [] };
  }
}

function publicQuizQuestions(questions: any[]) {
  return questions.map((q: any) => {
    const base: any = {
      id: q.id,
      type: q.type,
      prompt: q.prompt,
      points: q.points,
      hint: q.hint,
    };
    if (q.type === 'code_choice') {
      base.language = q.language;
      base.snippet = q.snippet;
    }
    base.options = q.options;
    return base;
  });
}

function serializeActivity(a: any, cv: any) {
  if (a.content_type === 'announcement') {
    const payload = parseAnnouncementBody(cv.body);
    return {
      id: a.id,
      classId: a.class_id,
      type: 'announcement',
      title: cv.title,
      body: payload.text,
      links: payload.links,
      status: a.status,
      createdAt: iso(a.created_at),
    };
  }
  return {
    id: a.id,
    classId: a.class_id,
    type: 'quiz',
    title: cv.title,
    description: cv.body || '',
    dueAt: iso(a.due_at),
    maxAttempts: a.max_attempts,
    passingScore: a.passing_score,
    status: a.status,
    questions: publicQuizQuestions(Array.isArray(cv.questions) ? cv.questions : []),
  };
}

export default async function activityRoutes(app: FastifyInstance) {
  const ctx = app.ctx;

  app.get('/classes/:classId/activities', async (req) => {
    const u = requireAuth(req);
    const { classId } = parse(idParams('classId'), req.params);
    const q = parse(ActivityListQuery, req.query);
    const acc = await classAccess(ctx.db, req, u, classId, 'member');
    const params: unknown[] = [classId];
    let where = `a.class_id = $1 AND c.type IN ('quiz','announcement')`;
    if (!acc.canManage) where += ` AND a.status = 'published'`;
    const total = await ctx.db.one(
      `SELECT count(*) AS n FROM assignment a JOIN content_version cv ON cv.id = a.content_version_id JOIN content c ON c.id = cv.content_id WHERE ${where}`,
      params,
    );
    const rows = await ctx.db.query(
      `SELECT a.*, c.type AS content_type, cv.title AS content_title, cv.version AS content_version, cv.content_id
         FROM assignment a
         JOIN content_version cv ON cv.id = a.content_version_id
         JOIN content c ON c.id = cv.content_id
        WHERE ${where}
        ORDER BY a.created_at DESC, a.id
        LIMIT ${q.pageSize} OFFSET ${offset(q.page, q.pageSize)}`,
      params,
    );
    const items = rows.map((a: any) => ({
      id: a.id,
      classId: a.class_id,
      type: a.content_type,
      title: a.content_title,
      status: a.status,
      createdAt: iso(a.created_at),
      dueAt: iso(a.due_at),
    }));
    return pageOf(items, total.n, q.page, q.pageSize);
  });

  app.post('/classes/:classId/activities', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { classId } = parse(idParams('classId'), req.params);
    const input = parse(ActivityInputSchema, req.body);

    const row = await ctx.db.tx(async (tx: any) => {
      const { cls } = await classAccess(tx, req, u, classId, 'manage', { lock: true });
      assertClassActive(cls);
      const defaultModuleId = await ensureDefaultModule(tx, classId);

      if (input.type === 'announcement') {
        const links = input.links ?? [];
        const body = JSON.stringify({ text: input.body, links });
        let c;
        try {
          c = await tx.savepoint(() =>
            tx.one(`INSERT INTO content (owner_id, type, title, title_key, status) VALUES ($1,$2,$3,$4,$5) RETURNING *`, [
              u.id,
              'announcement',
              input.title,
              titleKey(input.title),
              input.status === 'published' ? 'published' : 'draft',
            ]),
          );
        } catch (err) {
          if (isUniqueViolation(err, 'content_owner_title_idx')) throw conflict('TITLE_TAKEN', 'Ya tiene un contenido con ese titulo.');
          throw err;
        }
        const v = await tx.one(
          `INSERT INTO content_version (content_id, version, title, body, source_urls, questions, answer_keys)
           VALUES ($1,1,$2,$3,$4,$5,$6) RETURNING *`,
          [c.id, input.title, body, JSON.stringify([]), JSON.stringify([]), JSON.stringify([])],
        );
        const a = await tx.one(
          `INSERT INTO assignment (class_id, module_id, content_version_id, position, opens_at, due_at, passing_score, max_attempts, grade_strategy, grading_mode, feedback_release, required, status)
           VALUES ($1,$2,$3,$4,NULL,NULL,0,NULL,'best','automatic','after_grading',false,$5) RETURNING id`,
          [classId, defaultModuleId, v.id, 1, input.status === 'published' ? 'published' : 'draft'],
        );
        await audit(tx, req, 'activity_create', 'assignment', a.id);
        return { id: a.id, type: 'announcement', title: input.title, status: input.status, createdAt: new Date().toISOString() };
      }

      const { qs, keys } = mapQuizQuestionsToContent(input.questions);
      const body = input.description ?? '';
      let c;
      try {
        c = await tx.savepoint(() =>
          tx.one(`INSERT INTO content (owner_id, type, title, title_key, status) VALUES ($1,$2,$3,$4,$5) RETURNING *`, [
            u.id,
            'quiz',
            input.title,
            titleKey(input.title),
            input.status === 'published' ? 'published' : 'draft',
          ]),
        );
      } catch (err) {
        if (isUniqueViolation(err, 'content_owner_title_idx')) throw conflict('TITLE_TAKEN', 'Ya tiene un contenido con ese titulo.');
        throw err;
      }
      const v = await tx.one(
        `INSERT INTO content_version (content_id, version, title, body, source_urls, questions, answer_keys)
         VALUES ($1,1,$2,$3,$4,$5,$6) RETURNING *`,
        [c.id, input.title, body, JSON.stringify([]), JSON.stringify(qs), JSON.stringify(keys)],
      );
      const a = await tx.one(
        `INSERT INTO assignment (class_id, module_id, content_version_id, position, opens_at, due_at, passing_score, max_attempts, grade_strategy, grading_mode, feedback_release, required, status)
         VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,'best','automatic','after_grading',false,$8) RETURNING id`,
        [
          classId,
          defaultModuleId,
          v.id,
          1,
          input.dueAt ?? null,
          input.passingScore ?? 70,
          input.maxAttempts ?? null,
          input.status === 'published' ? 'published' : 'draft',
        ],
      );
      await audit(tx, req, 'activity_create', 'assignment', a.id);
      return { id: a.id, type: 'quiz', title: input.title, status: input.status, createdAt: new Date().toISOString() };
    });

    return reply.status(201).send(row);
  });

  app.patch('/activities/:activityId', async (req) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { activityId } = parse(idParams('activityId'), req.params);

    const row = await ctx.db.tx(async (tx: any) => {
      const { a, cls } = await assignmentAccess(tx, req, u, activityId, 'manage', { lock: true });
      assertClassActive(cls);
      if (a.content_type !== 'quiz' && a.content_type !== 'announcement') throw notFound();

      const isAnnouncement = a.content_type === 'announcement';
      const input: any = parse(isAnnouncement ? AnnouncementUpdateSchema : QuizUpdateSchema, req.body);
      requireNonEmpty(input);

      const cv = await tx.one(`SELECT * FROM content_version WHERE id = $1`, [a.content_version_id]);
      if (!cv) throw notFound();

      const frozen = isAnnouncement
        ? false
        : !!(await tx.one(`SELECT EXISTS (SELECT 1 FROM attempt WHERE assignment_id = $1) AS frozen`, [activityId])).frozen;
      if (frozen) {
        const touchesFrozen = input.questions !== undefined || input.dueAt !== undefined || input.maxAttempts !== undefined || input.passingScore !== undefined;
        if (touchesFrozen) {
          throw conflict('POLICY_FROZEN', 'La politica, las fechas y las preguntas quedan congeladas tras el primer intento; cree una nueva actividad.');
        }
        if (input.status === 'draft' && a.status !== 'draft') {
          throw conflict('POLICY_FROZEN', 'No se puede retirar la publicacion de una actividad con trabajo iniciado.');
        }
      }

      const status = input.status ?? a.status;
      let dueAt = a.due_at;
      let maxAttempts = a.max_attempts;
      let passingScore = a.passing_score;
      if (!isAnnouncement) {
        if (input.dueAt !== undefined) dueAt = input.dueAt;
        if (input.maxAttempts !== undefined) maxAttempts = input.maxAttempts;
        if (input.passingScore !== undefined) passingScore = input.passingScore;
      }

      if (status === 'published' && a.status !== 'published') {
        const mod = await tx.one(`SELECT status FROM module WHERE id = $1`, [a.module_id]);
        if (mod.status !== 'active') throw conflict('MODULE_ARCHIVED', 'El modulo esta archivado.');
        if (dueAt && new Date(dueAt) <= new Date()) {
          throw unprocessable('No se puede publicar una actividad ya vencida.', [{ field: 'dueAt', issue: 'En el pasado' }]);
        }
      } else if (a.status === 'archived' && status !== 'archived') {
        const mod = await tx.one(`SELECT status FROM module WHERE id = $1`, [a.module_id]);
        if (mod.status !== 'active') throw conflict('MODULE_ARCHIVED', 'El modulo esta archivado.');
      }

      let title = cv.title;
      let body = cv.body;
      let questions = cv.questions;
      let keys = cv.answer_keys;
      let contentChanged = false;

      if (isAnnouncement) {
        if (input.title !== undefined) {
          title = input.title;
          contentChanged = true;
        }
        if (input.body !== undefined || input.links !== undefined) {
          const current = parseAnnouncementBody(cv.body);
          body = JSON.stringify({
            text: input.body ?? current.text,
            links: input.links ?? current.links,
          });
          contentChanged = true;
        }
      } else {
        if (input.title !== undefined) {
          title = input.title;
          contentChanged = true;
        }
        if (input.description !== undefined) {
          body = input.description;
          contentChanged = true;
        }
        if (input.questions !== undefined) {
          const mapped = mapQuizQuestionsToContent(input.questions);
          questions = mapped.qs;
          keys = mapped.keys;
          contentChanged = true;
        }
      }

      let contentVersionId = a.content_version_id;
      if (contentChanged) {
        const version = await tx.one(
          `INSERT INTO content_version (content_id, version, title, body, source_urls, questions, answer_keys)
           SELECT $1, COALESCE(max(version), 0) + 1, $2, $3, $4, $5, $6 FROM content_version WHERE content_id = $1
           RETURNING id`,
          [a.content_id, title, body, JSON.stringify(cv.source_urls ?? []), JSON.stringify(questions), JSON.stringify(keys)],
        );
        contentVersionId = version.id;
      }

      const titleChanged = input.title !== undefined && input.title !== cv.title;
      const contentStatus = input.status ?? null;
      if (titleChanged || contentStatus !== null) {
        try {
          if (titleChanged && contentStatus !== null) {
            await tx.savepoint(() =>
              tx.query(`UPDATE content SET title = $2, title_key = $3, status = $4 WHERE id = $1`, [
                a.content_id,
                title,
                titleKey(title),
                contentStatus,
              ]),
            );
          } else if (titleChanged) {
            await tx.savepoint(() =>
              tx.query(`UPDATE content SET title = $2, title_key = $3 WHERE id = $1`, [a.content_id, title, titleKey(title)]),
            );
          } else {
            await tx.savepoint(() => tx.query(`UPDATE content SET status = $2 WHERE id = $1`, [a.content_id, contentStatus]));
          }
        } catch (err) {
          if (isUniqueViolation(err, 'content_owner_title_idx')) throw conflict('TITLE_TAKEN', 'Ya tiene un contenido con ese titulo.');
          throw err;
        }
      }

      await tx.query(
        `UPDATE assignment SET content_version_id = $2, due_at = $3, max_attempts = $4, passing_score = $5, status = $6 WHERE id = $1`,
        [activityId, contentVersionId, dueAt ?? null, maxAttempts ?? null, passingScore ?? 0, status],
      );
      if (status !== a.status) await audit(tx, req, `assignment_${status}`, 'assignment', activityId);
      await audit(tx, req, 'activity_update', 'assignment', activityId);

      const updated = await tx.one(`SELECT * FROM content_version WHERE id = $1`, [contentVersionId]);
      return serializeActivity({ ...a, content_version_id: contentVersionId, due_at: dueAt, max_attempts: maxAttempts, passing_score: passingScore, status }, updated);
    });

    return row;
  });

  app.delete('/activities/:activityId', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { activityId } = parse(idParams('activityId'), req.params);
    await ctx.db.tx(async (tx: any) => {
      const { a, cls } = await assignmentAccess(tx, req, u, activityId, 'manage', { lock: true });
      assertClassActive(cls);
      if (a.content_type !== 'quiz' && a.content_type !== 'announcement') throw notFound();
      await tx.query(`UPDATE assignment SET status = 'archived' WHERE id = $1`, [activityId]);
      await tx.query(`UPDATE content SET status = 'archived' WHERE id = $1`, [a.content_id]);
      await audit(tx, req, 'activity_delete', 'assignment', activityId);
    });
    return reply.status(204).send();
  });

  app.get('/activities/:activityId', async (req) => {
    const u = requireAuth(req);
    const { activityId } = parse(idParams('activityId'), req.params);
    const { a } = await assignmentAccess(ctx.db, req, u, activityId, 'member');
    const cv = await ctx.db.one(`SELECT * FROM content_version WHERE id = $1`, [a.content_version_id]);
    if (!cv) throw notFound();
    return serializeActivity(a, cv);
  });

  app.post('/activities/:activityId/read', async (req, reply) => {
    const u = requireAuth(req, ['student']);
    const { activityId } = parse(idParams('activityId'), req.params);
    const { a } = await assignmentAccess(ctx.db, req, u, activityId, 'member');
    if (a.content_type !== 'announcement') throw unprocessable('Solo anuncios pueden marcarse como leidos.');
    return reply.status(200).send({ activityId, readAt: new Date().toISOString() });
  });

  app.post('/activities/:activityId/check-answer', async (req) => {
    const u = requireAuth(req, ['student']);
    const { activityId } = parse(idParams('activityId'), req.params);
    const body = parse(z.strictObject({ questionId: z.string().min(1), optionId: z.string().min(1) }), req.body);
    const { a } = await assignmentAccess(ctx.db, req, u, activityId, 'member');
    if (a.content_type !== 'quiz') throw unprocessable('Solo cuestionarios soportan verificacion de respuesta.');
    const cv = await ctx.db.one(`SELECT * FROM content_version WHERE id = $1`, [a.content_version_id]);
    const keys = Array.isArray(cv.answer_keys) ? cv.answer_keys : [];
    const key = keys.find((k: any) => k.questionId === body.questionId);
    if (!key) throw notFound('Pregunta no encontrada.');
    const correct = key.correctOptionId === body.optionId;
    return { questionId: body.questionId, correct, correctOptionId: key.correctOptionId, explanation: key.explanation || undefined };
  });

  app.post('/activities/:activityId/submit', async (req, reply) => {
    const u = requireAuth(req, ['student']);
    const { activityId } = parse(idParams('activityId'), req.params);
    const body = parse(z.strictObject({ answers: z.array(z.strictObject({ questionId: z.string().min(1), optionId: z.string().min(1) })).min(1) }), req.body);

    return idempotent(req, reply, u.id, async (tx: any) => {
      const access = await assignmentAccess(tx, req, u, activityId, 'member');
      const a = access.a;
      if (a.content_type !== 'quiz') throw unprocessable('Solo cuestionarios pueden enviarse.');
      assertClassActive(access.cls);
      const existingOpen = await tx.one(`SELECT id FROM attempt WHERE assignment_id = $1 AND student_id = $2 AND status = 'in_progress'`, [activityId, u.id]);
      let attemptId = existingOpen?.id;
      if (!attemptId) {
        const count = await tx.one(`SELECT count(*) AS c FROM attempt WHERE assignment_id = $1 AND student_id = $2`, [activityId, u.id]);
        const num = Number(count.c) + 1;
        const ins = await tx.one(`INSERT INTO attempt (assignment_id, class_id, student_id, number, answers, status, submitted_at) VALUES ($1,$2,$3,$4,$5,'submitted',now()) RETURNING id`, [activityId, a.class_id, u.id, num, JSON.stringify(body.answers)]);
        attemptId = ins.id;
      } else {
        await tx.query(`UPDATE attempt SET answers = $2, status = 'submitted', submitted_at = now() WHERE id = $1`, [attemptId, JSON.stringify(body.answers)]);
      }

      const cv = await tx.one(`SELECT * FROM content_version WHERE id = $1`, [a.content_version_id]);
      const questions = Array.isArray(cv.questions) ? cv.questions : [];
      const keys = Array.isArray(cv.answer_keys) ? cv.answer_keys : [];
      const answersForGrade = body.answers.map((x: any) => ({ questionId: x.questionId, optionId: x.optionId }));
      const graded = autoGrade(questions as any[], keys as any[], answersForGrade as any[]);
      await tx.query(`UPDATE attempt SET status = 'graded', score = $2, feedback = $3, graded_at = now() WHERE id = $1`, [attemptId, graded.score, JSON.stringify(graded.feedback)]);

      const attemptRow = await tx.one(`SELECT * FROM attempt WHERE id = $1`, [attemptId]);
      const student = await tx.one(`SELECT id, name FROM app_user WHERE id = $1`, [u.id]);
      return {
        status: 201,
        body: {
          id: attemptRow.id,
          activityId,
          student: { id: student.id, name: student.name },
          score: attemptRow.score,
          passed: attemptRow.score >= (a.passing_score ?? 0),
          submittedAt: iso(attemptRow.graded_at || attemptRow.submitted_at),
          feedback: graded.feedback,
        },
      };
    });
  });

  app.get('/activities/:activityId/results', async (req) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { activityId } = parse(idParams('activityId'), req.params);
    const { a } = await assignmentAccess(ctx.db, req, u, activityId, 'manage');
    const rows = await ctx.db.query(
      `SELECT t.*, u.name AS student_name FROM attempt t JOIN app_user u ON u.id = t.student_id WHERE t.assignment_id = $1 AND t.status = 'graded' ORDER BY t.graded_at DESC`,
      [activityId],
    );
    const items = rows.map((r: any) => ({
      attemptId: r.id,
      student: { id: r.student_id, name: r.student_name },
      score: r.score,
      submittedAt: iso(r.graded_at || r.submitted_at),
    }));
    return { items, page: 1, pageSize: items.length, total: items.length };
  });

  app.get('/activities/:activityId/my-result', async (req) => {
    const u = requireAuth(req, ['student']);
    const { activityId } = parse(idParams('activityId'), req.params);
    const { a } = await assignmentAccess(ctx.db, req, u, activityId, 'member');
    const row = await ctx.db.one(`SELECT * FROM attempt WHERE assignment_id = $1 AND student_id = $2 AND status = 'graded' ORDER BY graded_at DESC LIMIT 1`, [activityId, u.id]);
    if (!row) return null;
    const student = await ctx.db.one(`SELECT id, name FROM app_user WHERE id = $1`, [u.id]);
    return {
      id: row.id,
      activityId,
      student: { id: student.id, name: student.name },
      score: row.score,
      passed: row.score >= (a.passing_score ?? 0),
      submittedAt: iso(row.graded_at),
      feedback: row.feedback ?? [],
    };
  });
}
