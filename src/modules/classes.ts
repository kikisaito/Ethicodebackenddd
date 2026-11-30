import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { INVITE_TTL_MS } from '../config.js';
import { audit, requireAuth } from '../context.js';
import { isUniqueViolation } from '../db.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { assertClassActive, classAccess } from '../lib/access.js';
import { hmac, inviteCode, normalizeInviteCode } from '../lib/crypto.js';
import { email, idParams, nonEmpty, pagination, parse, requireNonEmpty, uuid } from '../lib/validation.js';
import { likePattern, offset, pageOf } from '../lib/util.js';
import { serializeClass, serializeMember, serializeModule } from './serializers.js';

const ClassInput = z.strictObject({ name: nonEmpty(200), description: z.string().trim().max(4000).default('') });
const ClassUpdate = z.strictObject({
  name: nonEmpty(200).optional(),
  description: z.string().trim().max(4000).optional(),
  status: z.enum(['active', 'archived']).optional(),
});
const JoinClass = z.strictObject({ code: z.string().trim().min(6).max(32) });
const MemberInput = z
  .strictObject({ studentId: uuid.optional(), email: email.optional() })
  .refine((v) => (v.studentId ? 1 : 0) + (v.email ? 1 : 0) === 1, { message: 'Indique studentId o email (solo uno)' });
const ModuleInput = z.strictObject({
  title: nonEmpty(200),
  description: z.string().trim().max(4000).default(''),
  position: z.number().int().min(1).max(10000),
});
const ModuleUpdate = z.strictObject({
  title: nonEmpty(200).optional(),
  description: z.string().trim().max(4000).optional(),
  position: z.number().int().min(1).max(10000).optional(),
  status: z.enum(['active', 'archived']).optional(),
});
const ListClasses = z.strictObject({ ...pagination, status: z.enum(['active', 'archived']).optional() });
const ListMembers = z.strictObject({
  ...pagination,
  q: z.string().trim().min(1).max(200).optional(),
  status: z.enum(['active', 'removed']).optional(),
});
const ListModules = z.strictObject({ ...pagination, status: z.enum(['active', 'archived']).optional() });

const CLASS_SELECT = `
  SELECT c.*, u.name AS teacher_name,
         (SELECT count(*) FROM enrollment e WHERE e.class_id = c.id AND e.status = 'active') AS active_students
    FROM classroom c JOIN app_user u ON u.id = c.teacher_id`;

export default async function classRoutes(app: FastifyInstance) {
  const ctx = app.ctx;

  app.get('/classes', async (req) => {
    const u = requireAuth(req);
    const q = parse(ListClasses, req.query);
    const params: unknown[] = [u.id];
    let where: string;
    if (u.role === 'student') {
      where = `EXISTS (SELECT 1 FROM enrollment e WHERE e.class_id = c.id AND e.student_id = $1 AND e.status = 'active')`;
    } else if (u.role === 'teacher') {
      where = `c.teacher_id = $1`;
    } else {
      where = `($1::uuid IS NOT NULL)`; // admin: supervisa todas
    }
    if (q.status) {
      params.push(q.status);
      where += ` AND c.status = $${params.length}`;
    }
    const total = await ctx.db.one(`SELECT count(*) AS n FROM classroom c WHERE ${where}`, params);
    const rows = await ctx.db.query(
      `${CLASS_SELECT} WHERE ${where} ORDER BY c.created_at DESC, c.id LIMIT ${q.pageSize} OFFSET ${offset(q.page, q.pageSize)}`,
      params,
    );
    return pageOf(
      rows.map((c) => serializeClass(c, { includeOwnerFields: u.role !== 'student' })),
      total.n,
      q.page,
      q.pageSize,
    );
  });

  app.post('/classes', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const input = parse(ClassInput, req.body);
    const row = await ctx.db.tx(async (tx) => {
      const c = await tx.one(`INSERT INTO classroom (teacher_id, name, description) VALUES ($1,$2,$3) RETURNING id`, [
        u.id,
        input.name,
        input.description,
      ]);
      await audit(tx, req, 'class_create', 'classroom', c.id);
      return tx.one(`${CLASS_SELECT} WHERE c.id = $1`, [c.id]);
    });
    return reply.status(201).send(serializeClass(row, { includeOwnerFields: true }));
  });

  app.post('/classes/join', async (req, reply) => {
    const u = requireAuth(req, ['student']);
    const { code } = parse(JoinClass, req.body);
    const hash = hmac(ctx.config.TOKEN_SECRET, 'invite', normalizeInviteCode(code));
    const result = await ctx.db.tx(async (tx) => {
      const cls = await tx.one(
        `SELECT id, status FROM classroom WHERE invite_hash = $1 AND invite_expires_at > now() AND status = 'active' FOR SHARE`,
        [hash],
      );
      if (!cls) return { error: 'invalid' as const };
      const existing = await tx.one(`SELECT status, joined_at FROM enrollment WHERE class_id = $1 AND student_id = $2 FOR UPDATE`, [
        cls.id,
        u.id,
      ]);
      if (existing?.status === 'removed') return { error: 'removed' as const };
      if (existing) return { classId: cls.id, joinedAt: existing.joined_at, created: false };
      const ins = await tx.one(
        `INSERT INTO enrollment (class_id, student_id) VALUES ($1,$2)
         ON CONFLICT (class_id, student_id) DO NOTHING RETURNING joined_at`,
        [cls.id, u.id],
      );
      if (!ins) {
        const again = await tx.one(`SELECT status, joined_at FROM enrollment WHERE class_id = $1 AND student_id = $2`, [cls.id, u.id]);
        if (again.status === 'removed') return { error: 'removed' as const };
        return { classId: cls.id, joinedAt: again.joined_at, created: false };
      }
      return { classId: cls.id, joinedAt: ins.joined_at, created: true };
    });
    if ('error' in result) {
      if (result.error === 'removed') {
        throw conflict('ENROLLMENT_REMOVED', 'Su inscripción fue retirada; solicite al profesor que lo vuelva a inscribir.');
      }
      throw unprocessable('El código de ingreso es inválido o ha vencido.', [{ field: 'code', issue: 'Inválido o vencido' }], 'INVITE_INVALID');
    }
    return reply.status(result.created ? 201 : 200).send({
      classId: result.classId,
      studentId: u.id,
      status: 'active',
      joinedAt: result.joinedAt.toISOString(),
    });
  });

  app.get('/classes/:classId', async (req) => {
    const u = requireAuth(req);
    const { classId } = parse(idParams('classId'), req.params);
    const acc = await classAccess(ctx.db, req, u, classId, 'member');
    const row = await ctx.db.one(`${CLASS_SELECT} WHERE c.id = $1`, [classId]);
    return serializeClass(row, { includeOwnerFields: acc.canManage });
  });

  app.patch('/classes/:classId', async (req) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { classId } = parse(idParams('classId'), req.params);
    const input = parse(ClassUpdate, req.body);
    requireNonEmpty(input);
    const row = await ctx.db.tx(async (tx) => {
      const { cls } = await classAccess(tx, req, u, classId, 'manage', { lock: true });
      // Archivada: solo se permite reactivar.
      if (cls.status === 'archived' && (input.name !== undefined || input.description !== undefined) && input.status !== 'active') {
        assertClassActive(cls);
      }
      await tx.query(
        `UPDATE classroom SET name = COALESCE($2, name), description = COALESCE($3, description), status = COALESCE($4, status),
                invite_hash = CASE WHEN $4 = 'archived' THEN NULL ELSE invite_hash END,
                invite_expires_at = CASE WHEN $4 = 'archived' THEN NULL ELSE invite_expires_at END
          WHERE id = $1`,
        [classId, input.name ?? null, input.description ?? null, input.status ?? null],
      );
      if (input.status && input.status !== cls.status) await audit(tx, req, `class_${input.status}`, 'classroom', classId);
      return tx.one(`${CLASS_SELECT} WHERE c.id = $1`, [classId]);
    });
    return serializeClass(row, { includeOwnerFields: true });
  });

  app.post('/classes/:classId/invitation', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { classId } = parse(idParams('classId'), req.params);
    const code = inviteCode();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    await ctx.db.tx(async (tx) => {
      const { cls } = await classAccess(tx, req, u, classId, 'manage', { lock: true });
      assertClassActive(cls);
      await tx.query(`UPDATE classroom SET invite_hash = $2, invite_expires_at = $3 WHERE id = $1`, [
        classId,
        hmac(ctx.config.TOKEN_SECRET, 'invite', code),
        expiresAt,
      ]);
      await audit(tx, req, 'invite_rotate', 'classroom', classId);
    });
    // El código en claro solo se devuelve aquí, una vez.
    return reply.status(201).send({ code, expiresAt: expiresAt.toISOString() });
  });

  // ------------------------------------------------------------ miembros
  app.get('/classes/:classId/members', async (req) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { classId } = parse(idParams('classId'), req.params);
    const q = parse(ListMembers, req.query);
    await classAccess(ctx.db, req, u, classId, 'manage');
    const params: unknown[] = [classId];
    let where = `e.class_id = $1`;
    if (q.status) {
      params.push(q.status);
      where += ` AND e.status = $${params.length}`;
    }
    if (q.q) {
      // Nombre o correo por coincidencia parcial; matrícula solo exacta.
      params.push(likePattern(q.q), q.q);
      where += ` AND (u.name ILIKE $${params.length - 1} OR u.email ILIKE $${params.length - 1} OR u.student_number = $${params.length})`;
    }
    const total = await ctx.db.one(`SELECT count(*) AS n FROM enrollment e JOIN app_user u ON u.id = e.student_id WHERE ${where}`, params);
    const rows = await ctx.db.query(
      `SELECT e.*, u.name, u.email, u.student_number FROM enrollment e JOIN app_user u ON u.id = e.student_id
        WHERE ${where} ORDER BY e.joined_at DESC, e.student_id LIMIT ${q.pageSize} OFFSET ${offset(q.page, q.pageSize)}`,
      params,
    );
    return pageOf(rows.map(serializeMember), total.n, q.page, q.pageSize);
  });

  app.post('/classes/:classId/members', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { classId } = parse(idParams('classId'), req.params);
    const input = parse(MemberInput, req.body);
    const out = await ctx.db.tx(async (tx) => {
      const { cls } = await classAccess(tx, req, u, classId, 'manage', { lock: true });
      assertClassActive(cls);
      const student = await tx.one(
        `SELECT id FROM app_user WHERE ${input.studentId ? 'id' : 'email'} = $1
           AND role = 'student' AND status = 'active' AND email_verified_at IS NOT NULL`,
        [input.studentId ?? input.email],
      );
      if (!student) throw notFound('No existe una cuenta de estudiante verificada con esos datos.');
      // Reactiva una inscripción retirada sin borrar historial.
      const row = await tx.one(
        `INSERT INTO enrollment (class_id, student_id) VALUES ($1,$2)
         ON CONFLICT (class_id, student_id) DO UPDATE SET status = 'active', removed_at = NULL
         RETURNING *`,
        [classId, student.id],
      );
      await audit(tx, req, 'enrollment_add', 'app_user', student.id);
      return tx.one(
        `SELECT e.*, u.name, u.email, u.student_number FROM enrollment e JOIN app_user u ON u.id = e.student_id
          WHERE e.class_id = $1 AND e.student_id = $2`,
        [row.class_id, row.student_id],
      );
    });
    return reply.status(201).send(serializeMember(out));
  });

  app.delete('/classes/:classId/members/:studentId', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { classId, studentId } = parse(idParams('classId', 'studentId'), req.params);
    await ctx.db.tx(async (tx) => {
      const { cls } = await classAccess(tx, req, u, classId, 'manage', { lock: true });
      assertClassActive(cls);
      const row = await tx.one(
        `UPDATE enrollment SET status = 'removed', removed_at = now()
          WHERE class_id = $1 AND student_id = $2 AND status = 'active' RETURNING student_id`,
        [classId, studentId],
      );
      if (!row) throw notFound();
      await audit(tx, req, 'enrollment_remove', 'app_user', studentId);
    });
    return reply.status(204).send();
  });

  // ------------------------------------------------------------ módulos
  app.get('/classes/:classId/modules', async (req) => {
    const u = requireAuth(req);
    const { classId } = parse(idParams('classId'), req.params);
    const q = parse(ListModules, req.query);
    const acc = await classAccess(ctx.db, req, u, classId, 'member');
    const params: unknown[] = [classId];
    let where = `class_id = $1`;
    const status = acc.canManage ? q.status : 'active';
    if (status) {
      params.push(status);
      where += ` AND status = $2`;
    }
    const total = await ctx.db.one(`SELECT count(*) AS n FROM module WHERE ${where}`, params);
    const rows = await ctx.db.query(
      `SELECT * FROM module WHERE ${where} ORDER BY position, id LIMIT ${q.pageSize} OFFSET ${offset(q.page, q.pageSize)}`,
      params,
    );
    return pageOf(rows.map(serializeModule), total.n, q.page, q.pageSize);
  });

  app.post('/classes/:classId/modules', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { classId } = parse(idParams('classId'), req.params);
    const input = parse(ModuleInput, req.body);
    const row = await ctx.db.tx(async (tx) => {
      const { cls } = await classAccess(tx, req, u, classId, 'manage', { lock: true });
      assertClassActive(cls);
      try {
        return await tx.one(`INSERT INTO module (class_id, title, description, position) VALUES ($1,$2,$3,$4) RETURNING *`, [
          classId,
          input.title,
          input.description,
          input.position,
        ]);
      } catch (err) {
        if (isUniqueViolation(err, 'module_active_position_idx')) throw positionConflict();
        throw err;
      }
    });
    return reply.status(201).send(serializeModule(row));
  });

  app.patch('/classes/:classId/modules/:moduleId', async (req) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { classId, moduleId } = parse(idParams('classId', 'moduleId'), req.params);
    const input = parse(ModuleUpdate, req.body);
    requireNonEmpty(input);
    const row = await ctx.db.tx(async (tx) => {
      const { cls } = await classAccess(tx, req, u, classId, 'manage', { lock: true });
      assertClassActive(cls);
      const mod = await tx.one(`SELECT * FROM module WHERE id = $1 AND class_id = $2 FOR UPDATE`, [moduleId, classId]);
      if (!mod) throw notFound();
      let updated;
      try {
        updated = await tx.one(
          `UPDATE module SET title = COALESCE($2, title), description = COALESCE($3, description),
                  position = COALESCE($4, position), status = COALESCE($5, status)
            WHERE id = $1 RETURNING *`,
          [moduleId, input.title ?? null, input.description ?? null, input.position ?? null, input.status ?? null],
        );
      } catch (err) {
        if (isUniqueViolation(err, 'module_active_position_idx')) throw positionConflict();
        throw err;
      }
      if (input.status === 'archived' && mod.status !== 'archived') {
        // Archivar módulo archiva sus asignaciones en la misma transacción.
        await tx.query(`UPDATE assignment SET status = 'archived' WHERE module_id = $1 AND status <> 'archived'`, [moduleId]);
        await audit(tx, req, 'module_archive', 'module', moduleId);
      }
      return updated;
    });
    return serializeModule(row);
  });
}

function positionConflict() {
  return conflict('POSITION_TAKEN', 'Ya existe un módulo activo en esa posición.', [{ field: 'position', issue: 'Duplicada' }]);
}
