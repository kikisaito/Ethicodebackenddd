import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, requireAuth } from '../context.js';
import { isUniqueViolation } from '../db.js';
import { conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { assertClassActive, classAccess } from '../lib/access.js';
import { idParams, nonEmpty, pagination, parse, uuid } from '../lib/validation.js';
import { offset, pageOf } from '../lib/util.js';
import { serializeAward, serializeBadge } from './serializers.js';

const ICONS = ['book', 'shield', 'star', 'code', 'trophy'] as const;
const BadgeInput = z.strictObject({ name: nonEmpty(200), description: nonEmpty(2000), iconKey: z.enum(ICONS) });
const AwardInput = z.strictObject({ studentId: uuid, reason: nonEmpty(2000) });
const BadgeList = z.strictObject({ ...pagination, status: z.enum(['active', 'archived']).optional() });
const AwardList = z.strictObject({ ...pagination, studentId: uuid.optional(), includeRevoked: z.enum(['true', 'false']).optional() });

const AWARD_SELECT = `
  SELECT w.*, b.name AS badge_name, b.icon_key, u.name AS student_name
    FROM badge_award w JOIN badge b ON b.id = w.badge_id JOIN app_user u ON u.id = w.student_id`;

export default async function badgeRoutes(app: FastifyInstance) {
  const ctx = app.ctx;

  async function badgeForManager(tx: any, req: any, u: any, badgeId: string) {
    const b = await tx.one(`SELECT * FROM badge WHERE id = $1 FOR UPDATE`, [badgeId]);
    if (!b) throw notFound();
    const acc = await classAccess(tx, req, u, b.class_id, 'manage');
    return { b, ...acc };
  }

  app.get('/classes/:classId/badges', async (req) => {
    const u = requireAuth(req);
    const { classId } = parse(idParams('classId'), req.params);
    const q = parse(BadgeList, req.query);
    const acc = await classAccess(ctx.db, req, u, classId, 'member');
    const status = acc.canManage ? q.status : 'active';
    const params: unknown[] = [classId];
    let where = `class_id = $1`;
    if (status) {
      params.push(status);
      where += ` AND status = $2`;
    }
    const total = await ctx.db.one(`SELECT count(*) AS n FROM badge WHERE ${where}`, params);
    const rows = await ctx.db.query(
      `SELECT * FROM badge WHERE ${where} ORDER BY created_at DESC, id LIMIT ${q.pageSize} OFFSET ${offset(q.page, q.pageSize)}`,
      params,
    );
    return pageOf(rows.map(serializeBadge), total.n, q.page, q.pageSize);
  });

  app.post('/classes/:classId/badges', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { classId } = parse(idParams('classId'), req.params);
    const input = parse(BadgeInput, req.body);
    const row = await ctx.db.tx(async (tx) => {
      const { cls } = await classAccess(tx, req, u, classId, 'manage', { lock: true });
      assertClassActive(cls);
      return tx.one(`INSERT INTO badge (class_id, name, description, icon_key) VALUES ($1,$2,$3,$4) RETURNING *`, [
        classId,
        input.name,
        input.description,
        input.iconKey,
      ]);
    });
    return reply.status(201).send(serializeBadge(row));
  });

  app.delete('/badges/:badgeId', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { badgeId } = parse(idParams('badgeId'), req.params);
    await ctx.db.tx(async (tx) => {
      const { b, cls } = await badgeForManager(tx, req, u, badgeId);
      assertClassActive(cls);
      if (b.status === 'archived') return;
      // Baja lógica: los premios anteriores se conservan.
      await tx.query(`UPDATE badge SET status = 'archived' WHERE id = $1`, [badgeId]);
      await audit(tx, req, 'badge_archive', 'badge', badgeId);
    });
    return reply.status(204).send();
  });

  app.post('/badges/:badgeId/awards', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { badgeId } = parse(idParams('badgeId'), req.params);
    const input = parse(AwardInput, req.body);
    const row = await ctx.db.tx(async (tx) => {
      const { b, cls } = await badgeForManager(tx, req, u, badgeId);
      assertClassActive(cls);
      if (b.status !== 'active') throw conflict('BADGE_ARCHIVED', 'La insignia está archivada.');
      const enr = await tx.one(`SELECT status FROM enrollment WHERE class_id = $1 AND student_id = $2`, [b.class_id, input.studentId]);
      if (enr?.status !== 'active') {
        throw unprocessable('El alumno no tiene inscripción activa en la clase.', [{ field: 'studentId', issue: 'No inscrito' }]);
      }
      let w;
      try {
        w = await tx.savepoint(() =>
          tx.one(
            `INSERT INTO badge_award (badge_id, class_id, student_id, awarded_by, reason) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
            [badgeId, b.class_id, input.studentId, u.id, input.reason],
          ),
        );
      } catch (err) {
        if (isUniqueViolation(err, 'badge_award_one_active_idx')) {
          throw conflict('AWARD_EXISTS', 'El alumno ya tiene esta insignia activa.');
        }
        throw err;
      }
      await audit(tx, req, 'badge_award', 'badge_award', w!.id);
      return tx.one(`${AWARD_SELECT} WHERE w.id = $1`, [w!.id]);
    });
    return reply.status(201).send(serializeAward(row));
  });

  app.get('/classes/:classId/awards', async (req) => {
    const u = requireAuth(req);
    const { classId } = parse(idParams('classId'), req.params);
    const q = parse(AwardList, req.query);
    const acc = await classAccess(ctx.db, req, u, classId, 'member');
    if (!acc.canManage && q.studentId && q.studentId !== u.id) {
      throw forbidden('No puede consultar insignias de otros alumnos.', 'FILTER_FORBIDDEN');
    }
    const params: unknown[] = [classId];
    let where = `w.class_id = $1`;
    const studentId = acc.canManage ? q.studentId : u.id;
    if (studentId) {
      params.push(studentId);
      where += ` AND w.student_id = $${params.length}`;
    }
    if (!acc.canManage || q.includeRevoked !== 'true') where += ` AND w.revoked_at IS NULL`;
    const total = await ctx.db.one(`SELECT count(*) AS n FROM badge_award w WHERE ${where}`, params);
    const rows = await ctx.db.query(
      `${AWARD_SELECT} WHERE ${where} ORDER BY w.awarded_at DESC, w.id LIMIT ${q.pageSize} OFFSET ${offset(q.page, q.pageSize)}`,
      params,
    );
    return pageOf(rows.map(serializeAward), total.n, q.page, q.pageSize);
  });

  app.delete('/awards/:awardId', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { awardId } = parse(idParams('awardId'), req.params);
    await ctx.db.tx(async (tx) => {
      const w = await tx.one(`SELECT * FROM badge_award WHERE id = $1 FOR UPDATE`, [awardId]);
      if (!w) throw notFound();
      const { cls } = await classAccess(tx, req, u, w.class_id, 'manage');
      assertClassActive(cls);
      if (w.revoked_at) return;
      await tx.query(`UPDATE badge_award SET revoked_at = now() WHERE id = $1`, [awardId]);
      await audit(tx, req, 'badge_revoke', 'badge_award', awardId);
    });
    return reply.status(204).send();
  });
}
